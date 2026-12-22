import { createHash } from 'node:crypto';
import { CONTENT_CHECK_HEAD_BYTES } from './upload.config';

/** The stream went over the hard cap: the write is aborted and nothing stays stored. */
export class UploadTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`upload exceeds ${limit} bytes`);
    this.name = 'UploadTooLargeError';
  }
}

export interface Measured {
  sizeBytes: number;
  /** Lowercase hex SHA-256 of every byte that went through. Valid once the stream was fully consumed. */
  sha256(): string;
  /** The first bytes (for the content check). */
  head(): Uint8Array;
}

/**
 * Wraps a byte stream: counts the bytes, hashes them and keeps the first few, never holding the body in memory,
 * and throws UploadTooLargeError the moment the count passes `maxBytes` (the consumer sees the error and aborts).
 */
export function measureStream(
  source: AsyncIterable<Uint8Array>,
  maxBytes: number,
): { bytes: AsyncIterable<Uint8Array>; measured: Measured } {
  const hash = createHash('sha256');
  const head = Buffer.alloc(CONTENT_CHECK_HEAD_BYTES);
  let headLength = 0;
  let size = 0;
  let digest: string | undefined;
  async function* bytes(): AsyncGenerator<Uint8Array> {
    for await (const chunk of source) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new UploadTooLargeError(maxBytes);
      hash.update(chunk);
      if (headLength < head.length) headLength += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(head, headLength);
      yield chunk;
    }
  }
  return {
    bytes: bytes(),
    measured: {
      get sizeBytes() { return size; },
      sha256: () => (digest ??= hash.digest('hex')),
      head: () => head.subarray(0, headLength),
    },
  };
}
