/**
 * Firestore Security Rules for the platform database, against the emulator.
 *
 * The rule set denies every client read and write. That is the whole design: the control plane uses
 * the Admin SDK, which bypasses rules, and every other consumer goes through the API. So the test is
 * not "a specific field is protected" — it is "there is no client path at all", checked by actually
 * issuing an unauthenticated REST request against the emulator with data present.
 *
 * A test on an empty database would pass for the wrong reason, so the first thing this file does is
 * write a document with the Admin SDK and confirm the REST read still fails.
 */

import { describe, expect, it, beforeAll } from 'vitest';
import { createFirestore } from '../../../src/adapters/firestore-log.ts';

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST;
if (!EMULATOR_HOST) {
  throw new Error(
    'FIRESTORE_EMULATOR_HOST is not set. Run `npm run test:emulator`, which starts the emulator.',
  );
}

const PROJECT = 'demo-dam';
const DOC_URL =
  `http://${EMULATOR_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/` +
  'isolation_probe/denied';

beforeAll(async () => {
  // Write with the Admin SDK — which bypasses rules — so the denials below are not vacuous.
  const db = createFirestore(PROJECT);
  await db.doc('isolation_probe/denied').set({ note: 'written by the control plane' });
});

describe('platform database rules', () => {
  it('denies an unauthenticated read', async () => {
    const response = await fetch(DOC_URL);
    expect(response.status).toBe(403);
  });

  it('denies an unauthenticated write', async () => {
    const response = await fetch(DOC_URL, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { note: { stringValue: 'client write' } } }),
    });
    expect(response.status).toBe(403);
  });

  it('denies an unauthenticated collection query', async () => {
    const response = await fetch(
      `http://${EMULATOR_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/isolation_probe`,
    );
    expect(response.status).toBe(403);
  });

  it('still has the document the control plane wrote, so the denials prove something', async () => {
    const db = createFirestore(PROJECT);
    const snapshot = await db.doc('isolation_probe/denied').get();
    expect(snapshot.exists).toBe(true);
    expect(snapshot.get('note')).toBe('written by the control plane');
  });
});
