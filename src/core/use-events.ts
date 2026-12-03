import { randomUUID } from 'node:crypto';
import { inTransaction, type SqliteDatabase } from '../storage/database.js';
import type { Repositories, UseEventRecord } from '../storage/repositories.js';

const bangkokCalendar = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' });

export function bangkokDate(at: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid use time');
  const fields = bangkokCalendar.formatToParts(date);
  const part = (type: string) => fields.find(field => field.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function actionId(value: string): void {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(value)) throw new Error('Invalid action id');
}

export function createUseEventService(db: SqliteDatabase, repos: Repositories) {
  return {
    markUsed(observationId: string, idempotencyKey: string, at = new Date().toISOString(), dailySetId?: string): UseEventRecord {
      actionId(idempotencyKey);
      return inTransaction(db, () => {
        if(dailySetId&&!db.prepare('SELECT 1 FROM daily_items WHERE daily_set_id=? AND shop_id=(SELECT shop_id FROM observations WHERE observation_id=?) AND item_id=(SELECT item_id FROM observations WHERE observation_id=?)').get(dailySetId,observationId,observationId))throw Error('Use cohort identity conflict');
        const bind=(event:UseEventRecord)=>{if(dailySetId){const prior=db.prepare('SELECT daily_set_id AS id FROM use_event_cohorts WHERE use_event_id=?').get(event.useEventId) as {id:string}|undefined;if(prior&&prior.id!==dailySetId)throw Error('Use cohort conflict');db.prepare('INSERT OR IGNORE INTO use_event_cohorts VALUES(?,?)').run(event.useEventId,dailySetId);}return event;};
        const existing = repos.useEvents.byAction(idempotencyKey);
        if (existing) {
          if (existing.eventKind !== 'use' || existing.observationId !== observationId) throw new Error('Action id conflict');
          return bind(existing);
        }
        const observation = repos.observations.get(observationId);
        if (!observation) throw new Error('Observation missing');
        const round = repos.rounds.get(observation.roundId);
        if (!repos.observations.isQualified(observationId)) throw new Error('Use requires complete normal observation');
        const record: UseEventRecord = { useEventId: randomUUID(), observationId, shopId: observation.shopId, itemId: observation.itemId,
          eventKind: 'use', idempotencyKey, reversesEventId: null, reason: null, occurredAt: new Date(at).toISOString() };
        repos.useEvents.create(record);
        if(dailySetId)db.prepare("UPDATE daily_items SET status='used' WHERE daily_set_id=? AND shop_id=? AND item_id=? AND status='selected'").run(dailySetId,record.shopId,record.itemId);
        else repos.dailyItems.markProductUsed(bangkokDate(record.occurredAt), record.shopId, record.itemId);
        return bind(record);
      });
    },
    undo(useEventId: string, idempotencyKey: string, reason: string | null = null, at = new Date().toISOString()): UseEventRecord {
      actionId(idempotencyKey);
      return inTransaction(db, () => {
        const existing = repos.useEvents.byAction(idempotencyKey);
        if (existing) {
          if (existing.eventKind !== 'reversal' || existing.reversesEventId !== useEventId) throw new Error('Action id conflict');
          return existing;
        }
        const original = repos.useEvents.get(useEventId);
        if (!original || original.eventKind !== 'use') throw new Error('Invalid reversal target');
        if (repos.useEvents.reversalFor(useEventId)) throw new Error('Use event already reversed');
        const record: UseEventRecord = { useEventId: randomUUID(), observationId: original.observationId,
          shopId: original.shopId, itemId: original.itemId, eventKind: 'reversal', idempotencyKey,
          reversesEventId: original.useEventId, reason, occurredAt: new Date(at).toISOString() };
        repos.useEvents.create(record);
        return record;
      });
    },
    history(shopId: string, itemId: string, limit = 100) {
      return { events: repos.useEvents.listForProduct(shopId, itemId, limit), lastEffectiveUse: repos.useEvents.lastEffectiveUse(shopId, itemId) };
    },
  };
}
