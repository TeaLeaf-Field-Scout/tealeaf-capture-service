import { randomUUID } from 'node:crypto';

/**
 * Makes a new opaque object key. It takes no arguments on purpose: a key can never be
 * derived from user input, a file name or EXIF.
 */
export type ObjectKeyGenerator = () => string;

export const randomObjectKey: ObjectKeyGenerator = () => randomUUID();
