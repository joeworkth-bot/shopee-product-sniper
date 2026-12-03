import {firstPassFinished,skippedScanStore} from '../runtime/scan-recovery.js';
import { randomUUID } from 'node:crypto';
import { inTransaction, type SqliteDatabase } from '../storage/database.js';
import type { DailyItemRecord, Repositories } from '../storage/repositories.js';
import { createScoreService } from './score-service.js';
import { rankCandidates, selectionMixTargets, type SelectionCandidate } from './selection.js';
import { bangkokDate } from './use-events.js';
import { createScorePolicyService, isV2Policy } from './score-policy.js';

export interface WithdrawalProof {
  kind: 'product-removed' | 'extra-comm-disappeared';
  verifiedAt: string;
  reference: string;
}

export interface SelectionLockAdapter {
  lockedProducts:(dailySetId:string)=>string[];
  occupiedProducts?:((dailySetId?:string)=>string[])|undefined;
  cancelUnstarted?:((dailySetId:string,productKeys:string[],at?:string)=>number)|undefined;
}

export interface RefreshOptions {
  allowPartialPass?:boolean|undefined;
  forceRerank?:boolean|undefined;
}

export interface ManualSelectionInput {
  shopId:string;
  itemId:string;
  action:'pin'|'unpin'|'include'|'exclude';
}

function active(items: DailyItemRecord[]): number { return items.filter(item => item.status !== 'removed').length; }

export function createSelectionService(db: SqliteDatabase, repos: Repositories, lockAdapter?: SelectionLockAdapter, contentRoot?: string) {
  const retired=(shopId:string,itemId:string,at:string)=>!!repos.settings.get('retired-product:'+shopId+':'+itemId)||!!repos.settings.get('restored-product-day:'+bangkokDate(at)+':'+shopId+':'+itemId);
  const scores = createScoreService(db, repos, contentRoot);
  const policies=createScorePolicyService(db,repos);
  const sourceIds=(roundId:string)=>[roundId,...repos.rounds.dailySupplementJobs(roundId).filter(j=>j.status==='complete').map(j=>j.roundId)];
  const pinnedKeys=(dailySetId?:string):string[]=>{
    if(!dailySetId) return [];
    const raw=(repos.settings.get(`daily-pinned:${dailySetId}`)?.value as {keys?:string[]}|undefined)?.keys;
    return Array.isArray(raw)?raw.filter((k):k is string=>typeof k==='string'):[];
  };
  const excludedKeys=(dailySetId?:string):string[]=>{
    if(!dailySetId) return [];
    const raw=(repos.settings.get(`daily-excluded:${dailySetId}`)?.value as {keys?:string[]}|undefined)?.keys;
    return Array.isArray(raw)?raw.filter((k):k is string=>typeof k==='string'):[];
  };
  const productionLockedKeys=(dailySetId?:string,items?:DailyItemRecord[]):string[]=>{
    if(!dailySetId) return [];
    const rows=items??repos.dailyItems.listForSet(dailySetId);
    return [...new Set([
      ...rows.filter(i=>i.status==='used').map(i=>`${i.shopId}:${i.itemId}`),
      ...(lockAdapter?.lockedProducts(dailySetId)??[])
    ])].sort();
  };
  const lockedKeys=(dailySetId?:string,items?:DailyItemRecord[]):string[]=>{
    if(!dailySetId) return [];
    return [...new Set([...productionLockedKeys(dailySetId,items),...pinnedKeys(dailySetId)])].sort();
  };
  const occupiedInventoryKeys=(dailySetId?:string):string[]=>{
    return [...new Set(lockAdapter?.occupiedProducts?.(dailySetId)??[])].sort();
  };
  const ranked = (roundId:string,at:string,policy=policies.active(at),readOnly=false,allowPartialPass=false) => inTransaction(db, () => {
    const round=repos.rounds.get(roundId);
    if(!round||round.purpose!=='normal'||(!allowPartialPass&&!firstPassFinished(repos,roundId))||(/^\d{4}-\d{2}-\d{2}/.exec(round.slot??'')?.[0]??(round.startedAt?bangkokDate(round.startedAt):null))!==bangkokDate(at))return [];
    const context=scores.createReadContext();
    const observed=sourceIds(roundId).flatMap(id=>repos.observations.listForRound(id)).filter(o=>!retired(o.shopId,o.itemId,at)&&repos.stores.isActive(o.storeKey)&&context.qualified(o.observationId));
    for(const o of observed)context.observe(o);
    const v2Mode = isV2Policy(policy);
    const candidates: SelectionCandidate[] = observed.flatMap<SelectionCandidate>(observation => {
      const lastUse = context.lastUse(observation.shopId, observation.itemId);
      if (v2Mode) {
        const evaluated = readOnly ? scores.evaluate(observation.observationId, at, policy, context) : null;
        const projection = evaluated ? null : scores.recompute(observation.observationId, at, policy, context);
        const deltas = evaluated?.deltas ?? projection?.components.deltas as { previous: number | null; current: number | null } | undefined;
        const passesHardGates = evaluated ? (evaluated.v2?.passesHardGates ?? true) : projection?.components.passesHardGates !== false;
        return [{
          observation,
          firstSeenAt: repos.observations.firstSeenAt(observation.shopId, observation.itemId),
          lastEffectiveUseAt: lastUse?.occurredAt ?? null,
          score: evaluated?.score ?? projection?.score ?? 0,
          scoreComplete: (evaluated?.complete ?? projection?.components.complete) === true,
          storePeerCount: 0,
          livePeerCount: 0,
          beforePreviousAt: null,
          previousDelta: deltas?.previous ?? null,
          currentDelta: deltas?.current ?? null,
          hot: (evaluated?.hot ?? projection?.components.hot) === true,
          ...(lastUse ? { useCycles: repos.useEvents.effectiveCount(observation.shopId, observation.itemId) } : {}),
          passesHardGates,
        }];
      }
      if (!lastUse) return [{ observation, firstSeenAt: repos.observations.firstSeenAt(observation.shopId, observation.itemId),
        lastEffectiveUseAt: null, score: 100, scoreComplete: true, storePeerCount: 0, livePeerCount: 0,
        beforePreviousAt: null, previousDelta: null, currentDelta: null, hot: false }];
      const evaluated = readOnly ? scores.evaluate(observation.observationId,at,policy,context) : null;
      const projection = evaluated ? null : scores.recompute(observation.observationId,at,policy,context);
      const history = context.history(observation, 3);
      const deltas = evaluated?.deltas ?? projection?.components.deltas as { previous: number | null; current: number | null } | undefined;
      const quality=evaluated?.quality??projection?.quality;
      return [{ observation, firstSeenAt: repos.observations.firstSeenAt(observation.shopId, observation.itemId),
        lastEffectiveUseAt: lastUse.occurredAt, score: evaluated?.score ?? projection?.score ?? 0, scoreComplete: (evaluated?.complete??projection?.components.complete) === true,
        storePeerCount: Number(quality?.storePeerCount ?? 0), livePeerCount: Number(quality?.livePeerCount ?? 0),
        beforePreviousAt: history[2]?.observedAt ?? null, previousDelta: deltas?.previous ?? null,
        currentDelta: deltas?.current ?? null, hot: (evaluated?.hot??projection?.components.hot) === true,useCycles:repos.useEvents.effectiveCount(observation.shopId,observation.itemId) }];
    });
    return rankCandidates(candidates,at,policy);
  });
  const readiness = (at: string, dailySetId?: string) => {
    const pinned = dailySetId && repos.settings.get(`daily-source:${dailySetId}`)?.value.roundId;
    const round = typeof pinned === 'string' ? repos.rounds.get(pinned) : repos.rounds.latestNormal();
    const sourceDate = round ? /^\d{4}-\d{2}-\d{2}/.exec(round.slot ?? '')?.[0]
      ?? (round.startedAt ? bangkokDate(round.startedAt) : null) : null;
    const jobs = round ? [...repos.jobs.listForRound(round.roundId),...repos.rounds.dailySupplementJobs(round.roundId)] : [];
    const jobDone = (j: typeof jobs[number]) => j.status === 'complete' || skippedScanStore(j.failureReason);
    const state = !round ? 'no-source' : sourceDate !== bangkokDate(at) ? 'wrong-day'
      : round.purpose !== 'normal' || !firstPassFinished(repos,round.roundId) ? 'scan-incomplete' : round.status === 'complete'&&jobs.every(jobDone)&&(!jobs.length||jobs.some(j=>j.status==='complete')) ? 'ready' : jobs.some(j=>j.status==='complete') ? 'partial-ready' : 'scan-incomplete';
    return { state, sourceRoundId: round?.roundId ?? null, sourceDate, roundStatus: round?.status ?? null,
      completedStores: jobs.filter(job => job.status === 'complete').length, totalStores: jobs.length,
      pendingStores: jobs.filter(job => !jobDone(job)).map(job => ({ storeKey: job.storeKey,
        name: repos.stores.get(job.storeKey)?.name ?? job.storeKey, status: job.status, reason: job.failureReason ?? null })) };
  };
  const read = (at: string) => {
    const date = bangkokDate(at);
    const set = repos.dailySets.getByDate(date);
    if (!set) return { localDate: date, targetCount: Number(repos.settings.get('api:daily-target')?.value.count ?? 20), status: 'missing' as const,
      items: [] as DailyItemRecord[], selectedCount: 0, readiness: readiness(at) };
    const items = repos.dailyItems.listForSet(set.dailySetId).filter(i=>!retired(i.shopId,i.itemId,at));
    return { localDate: date, dailySetId: set.dailySetId, sourceRoundId: repos.settings.get(`daily-source:${set.dailySetId}`)?.value.roundId as string | undefined, targetCount: set.targetCount, selectionRevisionId: `${set.dailySetId}:${set.revision ?? 1}`, status: set.status, items,
      selectedCount: active(items), readiness: readiness(at, set.dailySetId) };
  };
  const normalizeRanks = (dailySetId: string, priorityOrder?: string[]) => {
    const maxRank = (db.prepare('SELECT COALESCE(MAX(rank),0) AS m FROM daily_items WHERE daily_set_id=?').get(dailySetId) as { m: number }).m;
    const removedRanks = new Set((db.prepare("SELECT rank FROM daily_items WHERE daily_set_id=? AND status='removed'").all(dailySetId) as { rank: number }[]).map(r => r.rank));
    const priorityMap = priorityOrder ? new Map([...new Set(priorityOrder)].map((k, idx) => [k, idx])) : null;
    const activeRows = db.prepare("SELECT daily_item_id, shop_id, item_id, rank FROM daily_items WHERE daily_set_id=? AND included=1 AND status<>'removed' ORDER BY rank, daily_item_id").all(dailySetId) as { daily_item_id: string; shop_id: string; item_id: string; rank: number }[];
    if (priorityMap) {
      activeRows.sort((a, b) => {
        const pa = priorityMap.get(`${a.shop_id}:${a.item_id}`) ?? (1_000_000 + a.rank);
        const pb = priorityMap.get(`${b.shop_id}:${b.item_id}`) ?? (1_000_000 + b.rank);
        return pa - pb || a.rank - b.rank || a.daily_item_id.localeCompare(b.daily_item_id);
      });
    }
    const activeIds = activeRows.map(r => r.daily_item_id);
    const inactiveIds = (db.prepare("SELECT daily_item_id FROM daily_items WHERE daily_set_id=? AND included=0 AND status<>'removed' ORDER BY rank, daily_item_id").all(dailySetId) as { daily_item_id: string }[]).map(r => r.daily_item_id);
    const allIds = [...activeIds, ...inactiveIds];
    const bump = db.prepare('UPDATE daily_items SET rank=? WHERE daily_item_id=?');
    allIds.forEach((id, idx) => bump.run(maxRank + idx + 1, id));
    let r = 1;
    for (const id of allIds) {
      while (removedRanks.has(r)) r++;
      bump.run(r++, id);
    }
  };
  const refresh = (at = new Date().toISOString(), sourceRoundId?: string, options?: RefreshOptions) => inTransaction(db, () => {
    const allowPartial = options?.allowPartialPass === true;
    const localDate = bangkokDate(at);
    let set = repos.dailySets.getByDate(localDate);
    const policy=set?policies.forSet(set.dailySetId,at):policies.active(at);
    if (set?.status === 'closed') return read(at);
    let items = set ? repos.dailyItems.listForSet(set.dailySetId).filter(i=>!retired(i.shopId,i.itemId,at)) : [];
    const pinnedSource = set && repos.settings.get(`daily-source:${set.dailySetId}`)?.value.roundId;
    const round = sourceRoundId ? repos.rounds.get(sourceRoundId) : typeof pinnedSource === 'string' ? repos.rounds.get(pinnedSource) : repos.rounds.latestNormal();
    // A completed round from yesterday must never silently become today's input.
    const passDone = round ? firstPassFinished(repos, round.roundId) : false;
    if (!round || round.purpose !== 'normal' || (!allowPartial && !passDone)) return read(at);
    const sourceDate = /^\d{4}-\d{2}-\d{2}/.exec(round.slot ?? '')?.[0] ?? (round.startedAt ? bangkokDate(round.startedAt) : null);
    if (sourceDate !== localDate || (pinnedSource && pinnedSource !== round.roundId)) return read(at);
    const sources=sourceIds(round.roundId);
    if (items.some(item => !sources.includes(repos.observations.get(item.observationId)?.roundId??''))) return read(at);
    const currentCoverage = `${passDone ? 'full' : 'partial'}:${[...repos.jobs.listForRound(round.roundId),...repos.rounds.dailySupplementJobs(round.roundId)].filter(j=>j.status==='complete').map(j=>j.storeKey).sort().join(',')}`;
    const savedCoverage = set ? (repos.settings.get(`daily-coverage:${set.dailySetId}`)?.value as {coverage?:string}|undefined)?.coverage : undefined;
    const coverageChanged = savedCoverage !== undefined && savedCoverage !== currentCoverage;
    const shouldRerank = Boolean(set && items.length > 0 && (coverageChanged || options?.forceRerank));
    if (set?.status === 'fixed' && passDone && active(items) >= set.targetCount && !shouldRerank) {
      repos.settings.set({ key: `daily-source:${set.dailySetId}`, value: { roundId: round.roundId, localDate } });
      if (savedCoverage === undefined) repos.settings.set({ key: `daily-coverage:${set.dailySetId}`, value: { coverage: currentCoverage } });
      return read(at);
    }
    const observed = sources.flatMap(id=>repos.observations.listForRound(id)).filter(o=>!retired(o.shopId,o.itemId,at)&&repos.stores.isActive(o.storeKey)&&repos.observations.isQualified(o.observationId));
    if(!observed.length&&round.status!=='complete')return read(at);

    if (!set) {
      const configured = Number(repos.settings.get('api:daily-target')?.value.count ?? 20);
      if (!Number.isInteger(configured) || configured < 1 || configured > 1000) throw new Error('Invalid daily target');
      set = { dailySetId: randomUUID(), localDate, targetCount: configured, status: 'draft' };
      repos.dailySets.create(set);
      policies.pin(set.dailySetId,at);
    }
    repos.settings.set({ key: `daily-source:${set.dailySetId}`, value: { roundId: round.roundId, localDate } });
    const beforeSig = items.map(item => `${item.dailyItemId}:${item.rank}`).join();
    const pinnedSet = new Set(pinnedKeys(set.dailySetId));
    const excludedSet = new Set(excludedKeys(set.dailySetId));
    const prodLockedSet = new Set(productionLockedKeys(set.dailySetId, items));
    const fullLockedSet = new Set([...prodLockedSet, ...pinnedSet]);
    const occupiedSet = new Set(occupiedInventoryKeys(set.dailySetId));
    const unlockedSelected = shouldRerank
      ? items.filter(i => i.status === 'selected' && (!fullLockedSet.has(`${i.shopId}:${i.itemId}`) || ((excludedSet.has(`${i.shopId}:${i.itemId}`) || occupiedSet.has(`${i.shopId}:${i.itemId}`)) && !prodLockedSet.has(`${i.shopId}:${i.itemId}`))))
      : [];
    const allCandidates = ranked(round.roundId, at, policy, false, allowPartial);
    const filteredCandidates = allCandidates.filter(({ candidate }) => {
      const identity = `${candidate.observation.shopId}:${candidate.observation.itemId}`;
      if (excludedSet.has(identity)) return false;
      if (occupiedSet.has(identity) && !prodLockedSet.has(identity)) return false;
      return true;
    });
    if (unlockedSelected.length > 0 && (filteredCandidates.length > 0 || options?.forceRerank)) {
      for (const u of unlockedSelected) {
        db.prepare("UPDATE daily_items SET included=0 WHERE daily_set_id=? AND shop_id=? AND item_id=? AND status='selected'").run(set.dailySetId, u.shopId, u.itemId);
      }
      items = repos.dailyItems.listForSet(set.dailySetId).filter(i=>!retired(i.shopId,i.itemId,at));
    }
    const candidates = [
      ...filteredCandidates.filter(({ candidate }) => pinnedSet.has(`${candidate.observation.shopId}:${candidate.observation.itemId}`)),
      ...filteredCandidates.filter(({ candidate }) => !pinnedSet.has(`${candidate.observation.shopId}:${candidate.observation.itemId}`))
    ];
    const seen = new Set(items.map(item => `${item.shopId}:${item.itemId}`));
    let nextRank = repos.dailyItems.nextRank(set.dailySetId);
    const mix=policy.newProductPercent==null?null:selectionMixTargets(set.targetCount,policy.newProductPercent);
    const upsertSnapshot = db.prepare('INSERT OR REPLACE INTO daily_score_snapshots(daily_item_id,json) VALUES(?,?)');
    // Allocate each group's target first, then fill remaining places in the existing rank order.
    for(const reserved of mix?[mix,null]:[null]) {
      for (const { candidate, group } of candidates) {
        if (active(items) >= set.targetCount) break;
        const identity = `${candidate.observation.shopId}:${candidate.observation.itemId}`;
        if(reserved && !pinnedSet.has(identity)) {
          const isNew=group==='new';
          const existing=items.filter(item=>item.status!=='removed'&&(item.selectionGroup==='new')===isNew).length;
          if(existing>=(isNew?reserved.newTarget:reserved.reuseTarget))continue;
        }
        if (seen.has(identity)) continue;
        if (repos.dailyItems.reactivate(set.dailySetId, candidate.observation.shopId, candidate.observation.itemId, candidate.observation.observationId, unlockedSelected.length > 0 ? nextRank++ : undefined)) {
          items = repos.dailyItems.listForSet(set.dailySetId).filter(i=>!retired(i.shopId,i.itemId,at)); seen.add(identity);
          continue;
        }
        if (repos.dailyItems.contains(set.dailySetId, candidate.observation.shopId, candidate.observation.itemId)) continue;
        const item: DailyItemRecord = { dailyItemId: randomUUID(), dailySetId: set.dailySetId,
          observationId: candidate.observation.observationId, shopId: candidate.observation.shopId,
          itemId: candidate.observation.itemId, rank: nextRank++, selectionGroup: group, status: 'selected' };
        repos.dailyItems.create(item);
        const result=scores.evaluate(item.observationId,at,policy);
        upsertSnapshot.run(item.dailyItemId,JSON.stringify({policy,result,observationId:item.observationId,selectedAt:at}));
        items.push(item); seen.add(identity);
      }
    }
    if (unlockedSelected.length > 0 || options?.forceRerank) {
      const lockedOrder = items.filter(i => i.status !== 'removed' && prodLockedSet.has(`${i.shopId}:${i.itemId}`)).sort((a, b) => a.rank - b.rank).map(i => `${i.shopId}:${i.itemId}`);
      normalizeRanks(set.dailySetId, [...lockedOrder, ...candidates.map(c => `${c.candidate.observation.shopId}:${c.candidate.observation.itemId}`)]);
      items = repos.dailyItems.listForSet(set.dailySetId).filter(i=>!retired(i.shopId,i.itemId,at));
      for (const item of items) {
        if (item.status === 'selected' && !prodLockedSet.has(`${item.shopId}:${item.itemId}`)) {
          const result = scores.evaluate(item.observationId, at, policy);
          upsertSnapshot.run(item.dailyItemId, JSON.stringify({ policy, result, observationId: item.observationId, selectedAt: at }));
        }
      }
      const afterIdentities = new Set(items.filter(i => i.status !== 'removed').map(i => `${i.shopId}:${i.itemId}`));
      const replacedKeys = unlockedSelected.map(i => `${i.shopId}:${i.itemId}`).filter(k => !afterIdentities.has(k));
      if (replacedKeys.length > 0) {
        lockAdapter?.cancelUnstarted?.(set.dailySetId, replacedKeys, at);
      }
    }
    repos.settings.set({ key: `daily-coverage:${set.dailySetId}`, value: { coverage: currentCoverage } });
    if (passDone && active(items) >= set.targetCount && set.status !== 'fixed') repos.dailySets.setStatus(set.dailySetId, 'fixed', at);
    else if ((!passDone || active(items) < set.targetCount) && set.status === 'fixed') db.prepare("UPDATE daily_sets SET status='draft' WHERE daily_set_id=?").run(set.dailySetId);
    if (beforeSig !== items.map(item => `${item.dailyItemId}:${item.rank}`).join()) repos.dailySets.recordRevision(set.dailySetId, 'selection-refresh', at);
    return read(at);
  });
  return {
    read, refresh, ranked,
    lockedKeys,
    pinnedKeys,
    excludedKeys,
    productionLockedKeys,
    occupiedInventoryKeys,
    reapplyPolicy(at = new Date().toISOString()) {
      return inTransaction(db, () => {
        const date = bangkokDate(at);
        const currentPolicy = policies.active(at);
        const set = repos.dailySets.getByDate(date);
        if (set && set.status !== 'closed') {
          repos.settings.set({ key: `daily-policy:${set.dailySetId}`, value: { policy: currentPolicy } });
        }
        return refresh(at, set ? repos.settings.get(`daily-source:${set.dailySetId}`)?.value.roundId as string | undefined : undefined, { allowPartialPass: true, forceRerank: true });
      });
    },
    arrange(roundId: string, at = new Date().toISOString(), options?: RefreshOptions) {
      return inTransaction(db, () => {
        const passDone = firstPassFinished(repos, roundId);
        const coverage = `${passDone ? 'full' : 'partial'}:${[...repos.jobs.listForRound(roundId),...repos.rounds.dailySupplementJobs(roundId)].filter(j=>j.status==='complete').map(j=>j.storeKey).sort().join(',')}`;
        const key = `daily-arranged:${roundId}:${coverage}`;
        if (!options?.forceRerank && repos.settings.get(key)) return read(at);
        const result = refresh(at, roundId, options);
        if (result.dailySetId && result.sourceRoundId === roundId)
          repos.settings.set({ key, value: { dailySetId: result.dailySetId, at } });
        return result;
      });
    },
    manualSelect(input: ManualSelectionInput, at = new Date().toISOString()) {
      return inTransaction(db, () => {
        let current = read(at);
        if (!current.dailySetId) {
          current = refresh(at, undefined, { allowPartialPass: true, forceRerank: true });
        }
        if (!current.dailySetId) throw new Error('ยังไม่มีชุดสินค้าของวันนี้สำหรับปรับรายการ');
        const setId = current.dailySetId;
        const identity = `${input.shopId}:${input.itemId}`;
        const prodLocked = new Set(productionLockedKeys(setId, current.items));
        const pinned = new Set(pinnedKeys(setId));
        const excluded = new Set(excludedKeys(setId));
        const occupied = new Set(occupiedInventoryKeys(setId));
        if (input.action === 'pin' || input.action === 'include') {
          if (occupied.has(identity) && !current.items.some(i => i.status !== 'removed' && `${i.shopId}:${i.itemId}` === identity)) {
            throw new Error('สินค้านี้มีคลิปพร้อมส่งหรืองานผลิตค้างอยู่ในคลังแล้ว ไม่สามารถดึงซ้ำเข้าชุดหลักได้');
          }
          excluded.delete(identity);
          pinned.add(identity);
        } else if (input.action === 'unpin') {
          pinned.delete(identity);
        } else if (input.action === 'exclude') {
          if (prodLocked.has(identity)) {
            throw new Error('สินค้านี้เริ่มกระบวนการผลิตหรือใช้งานแล้ว ไม่สามารถถอดออกจากชุดวันนี้ได้');
          }
          pinned.delete(identity);
          excluded.add(identity);
        }
        repos.settings.set({ key: `daily-pinned:${setId}`, value: { keys: [...pinned] } });
        repos.settings.set({ key: `daily-excluded:${setId}`, value: { keys: [...excluded] } });
        return refresh(at, current.sourceRoundId, { allowPartialPass: true, forceRerank: true });
      });
    },
    withdraw(dailyItemId: string, proof: WithdrawalProof, at = new Date().toISOString()) {
      if (!['product-removed', 'extra-comm-disappeared'].includes(proof.kind) || !proof.reference.trim()
        || !Number.isFinite(Date.parse(proof.verifiedAt)) || Date.parse(proof.verifiedAt) > Date.parse(at))
        throw new Error('Confirmed withdrawal evidence required');
      inTransaction(db, () => {
        const set = repos.dailySets.getByDate(bangkokDate(at));
        const item = set && repos.dailyItems.listForSet(set.dailySetId).find(candidate => candidate.dailyItemId === dailyItemId);
        if (!item || item.status !== 'selected') throw new Error('Daily item not removable');
        repos.dailyItems.removeSelected(dailyItemId, JSON.stringify(proof), at);
        repos.dailySets.recordRevision(set.dailySetId, 'withdrawal', at);
      });
      return refresh(at);
    },
  };
}
