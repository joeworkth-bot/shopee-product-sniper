import { randomUUID } from 'node:crypto';
import { inTransaction, type SqliteDatabase } from '../storage/database.js';
import type { Repositories, ShortlistRecord } from '../storage/repositories.js';

export function createShortlistService(db: SqliteDatabase, repos: Repositories) {
  return {
    save(observationId: string, note: string | null = null): ShortlistRecord {
      if (note !== null && note.length > 1000) throw new Error('Shortlist note too long');
      return inTransaction(db, () => {
        const observation = repos.observations.get(observationId);
        if (!observation) throw new Error('Observation missing');
        const round = repos.rounds.get(observation.roundId);
        if (!repos.observations.isQualified(observationId)) throw new Error('Shortlist requires normal observation');
        const existing = repos.shortlists.get(observation.shopId, observation.itemId);
        const record: ShortlistRecord = { shortlistId: existing?.shortlistId ?? randomUUID(), observationId,
          shopId: observation.shopId, itemId: observation.itemId, note, status: 'active' };
        if (existing) repos.shortlists.save(record); else repos.shortlists.create(record);
        return record;
      });
    },
    list(limit = 100) {
      return repos.shortlists.list(limit).map(entry => {
        const latest = repos.observations.latestForProduct(entry.shopId, entry.itemId);
        return { ...entry, latestObservationId: latest?.observationId ?? null,
          lastSeenAt: latest?.observedAt ?? null };
      });
    },
  };
}
