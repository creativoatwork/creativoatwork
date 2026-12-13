/**
 * The Firestore event log — the durable store the control plane will use.
 *
 * Deliberately not exported from `src/index.ts`: importing it pulls in the Firestore client SDK,
 * and the local unit suite has no business loading that. Tests and the future control plane import
 * this module directly.
 *
 * Three properties it has to provide, because recovery depends on all three:
 *
 * 1. **Total order.** `seq` is allocated inside a transaction against a counter document, so two
 *    concurrent appends cannot share one.
 * 2. **Idempotency.** The document id is the caller's idempotency key. Appending twice with the same
 *    key returns the stored event and does not advance the counter. That is what makes a retry after
 *    an ambiguous write safe: the write either created the event or finds the one already there.
 * 3. **Ordered reads.** `read()` returns events ordered by `seq`, which is what replay requires.
 *
 * The data written is the event itself — no `undefined` fields, no Timestamp objects (times are ISO
 * strings), and nothing that requires a conversion on the way back out.
 */

import { Firestore, type DocumentData } from '@google-cloud/firestore';
import type { EventLog } from '../ports.ts';
import type { DomainEvent, NewEvent } from '../orchestrator/events.ts';
import { existingOrReject } from '../orchestrator/idempotency.ts';

export interface FirestoreEventLogOptions {
  readonly collection?: string;
  /** Path of the counter document that allocates `seq`. */
  readonly counterPath?: string;
}

export class FirestoreEventLog implements EventLog {
  private readonly collection: string;
  private readonly counterPath: string;

  constructor(
    private readonly db: Firestore,
    options: FirestoreEventLogOptions = {},
  ) {
    this.collection = options.collection ?? 'events';
    this.counterPath = options.counterPath ?? 'meta/eventSeq';
  }

  async append(event: NewEvent, idempotencyKey: string): Promise<DomainEvent> {
    const ref = this.db.collection(this.collection).doc(idempotencyKey);
    const counter = this.db.doc(this.counterPath);

    await this.db.runTransaction(async (transaction) => {
      // All reads first: Firestore transactions require it.
      const existing = await transaction.get(ref);
      if (existing.exists) {
        // Same key, same event: a retry. Same key, different event: a bug worth failing on.
        existingOrReject(toEvent(idempotencyKey, existing.data() ?? {}), event, idempotencyKey);
        return;
      }

      const counterSnapshot = await transaction.get(counter);
      const previous = counterSnapshot.get('seq');
      const seq = (typeof previous === 'number' ? previous : 0) + 1;

      transaction.set(counter, { seq });
      transaction.create(ref, { ...event, id: idempotencyKey, seq });
    });

    const stored = await ref.get();
    if (!stored.exists) {
      throw new Error(`Event ${idempotencyKey} was not persisted.`);
    }
    return toEvent(idempotencyKey, stored.data() ?? {});
  }

  async read(): Promise<readonly DomainEvent[]> {
    const snapshot = await this.db.collection(this.collection).orderBy('seq').get();
    return snapshot.docs.map((doc) => toEvent(doc.id, doc.data()));
  }
}

function toEvent(id: string, data: DocumentData): DomainEvent {
  const { seq, type, at, projectId, taskId, ...rest } = data;
  if (typeof seq !== 'number' || typeof type !== 'string') {
    throw new Error(`Event document ${id} is missing seq or type.`);
  }
  return { id, seq, type, at, projectId, taskId, ...rest } as DomainEvent;
}

/** Connects to the emulator when `FIRESTORE_EMULATOR_HOST` is set; otherwise Application Default. */
export function createFirestore(projectId: string, databaseId?: string): Firestore {
  return new Firestore({
    projectId,
    ...(databaseId ? { databaseId } : {}),
  });
}
