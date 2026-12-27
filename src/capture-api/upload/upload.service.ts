import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { CaptureHttpError } from '../../common/errors/error-body';
import type { PipelineRuntime } from '../capture-api.tokens';
import type { IdempotencyService, Ownership, StoredAnswerView } from '../persistence/idempotency/idempotency.service';
import type { IdempotentUnitOfWork } from '../persistence/idempotency/idempotent-unit-of-work';
import type { SubmissionStateReader } from '../persistence/pg-submission-state-reader';
import { replayRefusal } from '../pending-submissions/pending-submission.receipt';
import { assertAuthorizationFresh, withFreshAuthorization } from '../pipeline/authorization-freshness';
import { beginIdempotency } from '../pipeline/idempotency-step';
import type { CaptureRequestContext } from '../pipeline/request-context';
import type { SubmissionKey } from '../persistence/repositories/ports';
import type { CaptureStoreConfig } from '../persistence/store.config';
import type { TransactionRunner } from '../persistence/transaction/transaction-runner';
import type { UploadImageReader, UploadStore, UploadTarget } from '../persistence/upload-store';
import { classifyStoragePutFailure } from '../storage/map-storage-failure';
import type { ObjectStorage } from '../storage/object-storage.port';
import { measureStream, UploadTooLargeError } from './measure-stream';
import { failFastRefusal, mediaTypeOf, parseContentLength, refusalError } from './upload.request';
import { contentMatchesType, type UploadConfig } from './upload.config';

const logger = new Logger('UploadService');

export interface UploadReply {
  status: number;
  body: Record<string, unknown>;
}

/** What the controller hands over: the request headers and the raw body stream (never buffered whole). */
export interface UploadInput {
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
}

type Attempt =
  | { kind: 'attached'; reply: UploadReply }
  | { kind: 'quarantined' }
  /** This attempt lost the reservation and the winner's answer is still current: it is returned, nothing attached. */
  | { kind: 'replayed'; reply: UploadReply }
  | { kind: 'refused'; error: CaptureHttpError };

/**
 * Route 3, PUT /pending-submissions/{clientId}/images/{clientImageId}: the raw photo. The pipeline guard did steps 1
 * to 5 (the stored pair only: an unknown clientId is 404 without an Identity call). Then:
 *   shape (Content-Length, 413 before any byte is read; Content-Type, 415) -> fail-fast read -> step 7 (reserve or
 *   replay) -> stream into storage under a fresh random key, hard cap, size and SHA-256 measured on the way ->
 *   compare with the manifest declaration -> content check -> ONE short transaction (lock order, recheck, claim,
 *   attach, stored answer, authorization age check before COMMIT).
 * No storage or Identity call is ever made while a transaction is open (the ports are guarded).
 * An object that is written but not attached gets a deletion claim, so a later cleanup (B5) can remove it.
 */
export class UploadService {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly unit: IdempotentUnitOfWork,
    private readonly runner: TransactionRunner,
    private readonly store: UploadStore,
    private readonly states: SubmissionStateReader,
    private readonly images: UploadImageReader,
    private readonly storage: ObjectStorage,
    private readonly upload: UploadConfig,
    private readonly config: Pick<CaptureStoreConfig, 'resourceType'>,
    private readonly runtime: Pick<PipelineRuntime, 'clock' | 'monotonicClock' | 'config'>,
  ) {}

  async put(context: CaptureRequestContext, input: UploadInput): Promise<UploadReply> {
    const { clientId, clientImageId } = context.params;
    const { generation, manifestVersion } = context.headers;
    if (!clientId || !clientImageId || generation === undefined || manifestVersion === undefined) {
      throw new Error('route 3 needs both route parameters and both version headers');
    }

    // Rule 3, before any byte is read: the size (413) and the media type (415).
    const contentLength = parseContentLength(input.headers['content-length']);
    if (contentLength > this.upload.maxPhotoBytes) throw new CaptureHttpError('payload_too_large');
    const contentType = mediaTypeOf(input.headers['content-type']);
    if (contentType === undefined || !this.upload.allowedContentTypes.includes(contentType)) {
      throw new CaptureHttpError('unsupported_media_type');
    }

    const key: SubmissionKey = { userId: context.claims.sub, resourceType: this.config.resourceType, clientId };
    // Fail fast on a plain read: the record rules, before the bytes (the transaction decides again).
    const image = await this.images.find(key, clientImageId);
    const refusal = failFastRefusal(await this.states.current(key), image, { generation, manifestVersion });
    if (refusal) throw refusalError(refusal, clientId, clientImageId);
    if (!image) throw new CaptureHttpError('not_found');
    // The headers must equal the declaration: a different type or length is a declaration mismatch (422), retryable.
    if (contentType !== image.contentType || contentLength !== image.sizeBytes) {
      throw new CaptureHttpError('image_hash_mismatch', { clientImageId });
    }

    // Step 7: reserve or replay. The fingerprint covers the declared type, size and SHA-256 (not the bytes).
    const decision = await beginIdempotency(this.idempotency, context, 'upload', {
      upload: { contentType, sizeBytes: image.sizeBytes, sha256: image.sha256 },
    });
    if (decision.kind === 'replay') return this.replay(context, decision.answer);

    // Stream into storage under a fresh random key, with a hard cap.
    const objectKey = randomBytes(32).toString('hex');
    const target: UploadTarget = {
      key,
      clientImageId,
      generation,
      manifestVersion,
      objectKey,
      contentType,
      sizeBytes: image.sizeBytes,
      sha256: image.sha256,
    };
    const { bytes, measured } = measureStream(input.body, this.upload.maxPhotoBytes);
    try {
      await this.storage.putObject({
        key: objectKey,
        body: Readable.from(bytes),
        contentType,
        contentLength: image.sizeBytes,
      });
    } catch (error) {
      await this.discard(target, false);
      if (error instanceof UploadTooLargeError) throw new CaptureHttpError('payload_too_large');
      // The client dropped the connection before the whole body arrived: a malformed request (nothing was stored).
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE') throw new CaptureHttpError('request_malformed');
      // A storage failure (outage, timeout, refused credentials) is 503 storage.unavailable; anything else is unchanged.
      const failure = classifyStoragePutFailure(error, { clientImageId });
      if (failure.reason !== undefined) logger.warn(`Storage put failed reason=${failure.reason}`);
      throw failure.thrown;
    }

    // Size and SHA-256 against the declaration: a mismatch discards the bytes (422) and quarantines nothing.
    if (measured.sizeBytes !== image.sizeBytes || measured.sha256() !== image.sha256) {
      await this.discard(target, false);
      throw new CaptureHttpError('image_hash_mismatch', { clientImageId });
    }
    const contentOk = contentMatchesType(contentType, measured.head());

    let attempt: Attempt;
    try {
      attempt = await withFreshAuthorization(context.authorization, (authorization) =>
        this.commit(decision.ownership, target, contentOk, authorization),
      );
    } catch (error) {
      await this.discard(target, true); // lost owner, revoked, conflict, failure: the bytes must not stay unreferenced
      throw error;
    }
    if (attempt.kind === 'attached') return attempt.reply;
    // The file of a failed content check stays (kept apart, deletion claim recorded in the transaction).
    if (attempt.kind === 'quarantined') throw new CaptureHttpError('submission_quarantined');
    await this.discard(target, true);
    if (attempt.kind === 'replayed') return attempt.reply;
    throw attempt.error;
  }

  /** The one short transaction (attach, or the quarantine of a failed content check) and the stored answer. */
  private async commit(
    ownership: Ownership,
    target: UploadTarget,
    contentOk: boolean,
    authorization: CaptureRequestContext['authorization'],
  ): Promise<Attempt> {
    assertAuthorizationFresh(authorization, this.runtime); // outside any lock: cheap exit before the transaction
    const result = await this.unit.run<Attempt>(
      ownership,
      async (ctx) => {
        if (!contentOk) {
          const held = await this.store.quarantine(ctx, target);
          if (held.outcome !== 'quarantine_recorded') {
            return { value: { kind: 'refused', error: refusalError(held, target.key.clientId, target.clientImageId) } };
          }
          assertAuthorizationFresh(authorization, this.runtime); // the quarantine is a protected change too
          return { value: { kind: 'quarantined' } }; // nothing is stored under the key (a failure is never stored)
        }
        const attached = await this.store.attach(ctx, target);
        if (attached.outcome !== 'attached') {
          return { value: { kind: 'refused', error: refusalError(attached, target.key.clientId, target.clientImageId) } };
        }
        const body = {
          clientImageId: target.clientImageId,
          status: 'validated',
          sizeBytes: target.sizeBytes,
          sha256: target.sha256,
          generation: attached.generation,
          manifestVersion: attached.manifestVersion,
        };
        return {
          value: { kind: 'attached', reply: { status: 200, body } },
          answer: {
            status: 200,
            body,
            resulting: { generation: attached.generation, manifestVersion: attached.manifestVersion },
          },
        };
      },
      { beforeCommit: () => assertAuthorizationFresh(authorization, this.runtime) },
    );
    if (result.kind === 'replay') {
      // Lost the reservation (a takeover finished first): this attempt attached nothing.
      const refused = replayRefusal(target.key.clientId, 'replace', result.answer.resulting, await this.states.current(target.key));
      return refused
        ? { kind: 'refused', error: refused }
        : { kind: 'replayed', reply: { status: result.answer.status, body: result.answer.body } };
    }
    return result.value;
  }

  /**
   * A written object that is not attached: record a deletion claim for its key (one small transaction), then try to
   * remove the bytes. `claim: false` (the bytes never reached a transaction) records a claim only when the delete
   * itself fails. Never throws: the caller's error is the answer, and an object whose claim could not be written is
   * found by the orphan rule of the cleanup (B5).
   */
  private async discard(target: UploadTarget, claim: boolean): Promise<void> {
    let removed = false;
    if (!claim) {
      try {
        await this.storage.deleteObject(target.objectKey);
        removed = true;
      } catch {
        removed = false;
      }
      if (removed) return;
    }
    try {
      await this.store.recordDeletionClaim(this.runner, target);
    } catch {
      /* the orphan rule of the cleanup handles an object without a claim */
    }
    if (claim) {
      try {
        await this.storage.deleteObject(target.objectKey);
      } catch {
        /* the deletion claim is the durable record */
      }
    }
  }

  /** A replay candidate is returned only while it is still current (generation, manifest version, state). */
  private async replay(context: CaptureRequestContext, answer: StoredAnswerView): Promise<UploadReply> {
    const clientId = context.params.clientId as string;
    const current = await this.states.current({
      userId: context.claims.sub,
      resourceType: this.config.resourceType,
      clientId,
    });
    const refused = replayRefusal(clientId, 'replace', answer.resulting, current);
    if (refused) throw refused;
    return { status: answer.status, body: answer.body };
  }
}
