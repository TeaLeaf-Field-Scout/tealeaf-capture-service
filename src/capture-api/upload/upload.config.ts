/**
 * Route 3 settings. ALL PROVISIONAL, in this one place, pending security and operational validation (open item 9 of
 * the proposal, open point 3 of the DTOs). No document defines the content-type allow-list, the photo size limit or
 * the technique of the content check; these are the Capture owner's provisional decision of 22 Dec 2026.
 */
export interface UploadConfig {
  /** Content types a photo may be uploaded as. Provisional: image/jpeg only. */
  allowedContentTypes: readonly string[];
  /** Hard cap on the bytes of one photo (the request is refused before reading, and the stream aborts above it). Provisional: 15 MiB. */
  maxPhotoBytes: number;
}

export const DEFAULT_UPLOAD_CONFIG: Readonly<UploadConfig> = Object.freeze({
  allowedContentTypes: Object.freeze(['image/jpeg']),
  maxPhotoBytes: 15 * 1024 * 1024,
});

/**
 * The content check, provisional: the declared content type must match the leading bytes of the file. A deeper
 * decode (a real image, damaged file, unsafe content) needs a dependency review and is an OPEN ITEM.
 */
const SIGNATURES: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'image/jpeg': Object.freeze([0xff, 0xd8, 0xff]),
});

/** How many leading bytes the content check needs. */
export const CONTENT_CHECK_HEAD_BYTES = 16;

export function contentMatchesType(contentType: string, head: Uint8Array): boolean {
  const signature = SIGNATURES[contentType];
  if (!signature) return false; // a type without a known signature cannot pass
  return signature.every((byte, index) => head[index] === byte);
}
