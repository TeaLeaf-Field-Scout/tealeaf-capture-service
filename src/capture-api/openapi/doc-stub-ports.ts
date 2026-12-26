import type { CaptureApiPorts } from '../capture-api.module';
import type { ObjectStorage } from '../storage/object-storage.port';

/**
 * Inert ports for building the OpenAPI document ONLY. Every method rejects when called: the document builder
 * composes the module so Nest can read the route metadata, and it never serves a request, so nothing here is ever
 * invoked. They open no database connection, no network connection and no file, read no environment value, and
 * are not exported from the Capture module (nothing in AppModule can register them: they live only in this folder,
 * and the isolation spec keeps the application from importing this folder).
 */
const refuse = (port: string) => (): Promise<never> =>
  Promise.reject(new Error(`${port}: the OpenAPI document build never calls its ports`));

export const docStubPorts: CaptureApiPorts = {
  verifier: { verify: refuse('token verifier') },
  evaluator: { evaluate: refuse('authorization evaluator') },
  storedPairs: { resolve: refuse('stored pair resolver') },
  persistence: { db: { connect: refuse('database'), query: refuse('database') } },
  storage: { putObject: refuse('object storage'), deleteObject: refuse('object storage') } as unknown as ObjectStorage,
};
