import { createHash, randomUUID } from 'node:crypto';

/**
 * DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY. A repeatable smoke test of the whole stack over HTTP:
 * token -> create -> upload one small synthetic JPEG -> finalize -> receipt. Prints PASS or FAIL per step and
 * never prints a token. No dependency (Node's fetch).
 *
 *   npx --no-install ts-node --transpile-only test/dev-harness/smoke.ts      (CAPTURE_DEV_URL, CAPTURE_DEV_USER optional)
 */
export interface SmokeStep {
  name: string;
  pass: boolean;
  detail: string;
}

/** A tiny synthetic "JPEG": the JPEG start marker followed by filler. Not a real photo. */
export function syntheticJpeg(size = 4096): Buffer {
  const bytes = Buffer.alloc(size, 0x5a);
  bytes[0] = 0xff; bytes[1] = 0xd8; bytes[2] = 0xff; bytes[3] = 0xe0;
  bytes.write(randomUUID(), 8);
  return bytes;
}

export async function runSmoke(baseUrl: string, user = 'dev-user-1', log: (line: string) => void = console.log): Promise<SmokeStep[]> {
  const steps: SmokeStep[] = [];
  const record = (name: string, pass: boolean, detail: string) => {
    steps.push({ name, pass, detail });
    log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
    return pass;
  };
  const call = async (method: string, path: string, headers: Record<string, string>, body?: string | Buffer) => {
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body: body as BodyInit | undefined });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
    return { status: res.status, json };
  };

  const tokenRes = await call('POST', '/dev/token', { 'Content-Type': 'application/json' }, JSON.stringify({ user }));
  if (!record('token', tokenRes.status === 200 && typeof tokenRes.json.accessToken === 'string', `status ${tokenRes.status}`)) return steps;
  const auth = `Bearer ${tokenRes.json.accessToken as string}`; // never printed
  const estateId = tokenRes.json.estateId as string;
  const divisionId = tokenRes.json.divisionId as string;

  const bytes = syntheticJpeg();
  const clientId = randomUUID();
  const clientImageId = randomUUID();
  const base = `/api/v1/pending-submissions/${clientId}`;
  const json = { Authorization: auth, 'Content-Type': 'application/json' };

  const create = await call('PUT', base, { ...json, 'Idempotency-Key': randomUUID() }, JSON.stringify({
    estateId, divisionId,
    capturedAt: new Date().toISOString(),
    location: { lat: 6.9271, lng: 79.8612, accuracyMeters: 8.5, source: 'device' },
    catalogVersion: 'dev-catalog', suspectedDiseaseId: 'dev-disease', symptomIds: ['dev-symptom'], severity: 'dev-severity',
    images: [{ clientImageId, contentType: 'image/jpeg', sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }],
  }));
  if (!record('create', create.status === 201 && create.json.state === 'evidence_pending', `status ${create.status} state ${String(create.json.state ?? create.json.code)}`)) return steps;

  const upload = await call('PUT', `${base}/images/${clientImageId}`, {
    Authorization: auth, 'Content-Type': 'image/jpeg', 'Idempotency-Key': randomUUID(),
    'X-Generation': String(create.json.generation), 'X-Manifest-Version': String(create.json.manifestVersion),
  }, bytes);
  if (!record('upload', upload.status === 200 && upload.json.status === 'validated', `status ${upload.status} ${String(upload.json.status ?? upload.json.code)}`)) return steps;

  const finalize = await call('POST', `${base}/finalize`, { ...json, 'Idempotency-Key': randomUUID() }, JSON.stringify({
    generation: create.json.generation, manifestVersion: create.json.manifestVersion, submissionVersion: create.json.submissionVersion,
  }));
  if (!record('finalize', finalize.status === 201 && finalize.json.state === 'finalized', `status ${finalize.status} ${String(finalize.json.observationId ?? finalize.json.code)}`)) return steps;

  const receipt = await call('GET', base, { Authorization: auth });
  record(
    'receipt',
    receipt.status === 200 && receipt.json.state === 'finalized' && receipt.json.observationId === finalize.json.observationId,
    `status ${receipt.status} state ${String(receipt.json.state ?? receipt.json.code)}`,
  );
  return steps;
}

async function main(): Promise<void> {
  const steps = await runSmoke(process.env.CAPTURE_DEV_URL ?? 'http://127.0.0.1:3002', process.env.CAPTURE_DEV_USER ?? 'dev-user-1');
  const ok = steps.length === 5 && steps.every((s) => s.pass);
  console.log(ok ? 'SMOKE PASS' : 'SMOKE FAIL');
  process.exit(ok ? 0 : 1);
}

if (require.main === module) {
  main().catch(() => {
    console.log('FAIL  the harness is not reachable (is it running?)');
    process.exit(1);
  });
}
