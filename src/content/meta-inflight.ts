import type {ContentJob,MetaRequest} from './contracts.js';
import {identifiedMetaRequest,legacyScopedMetaWait} from './recovery.js';
import {dataWaiting} from './product-data.js';
export type MetaSlotState='sending'|'awaiting'|'stalled'|'post-result'|'released';
export interface SlotInput {claim:{releasedAt?:string};job:ContentJob|undefined;request:MetaRequest|undefined}
export interface SlotSummary {sending:number;awaiting:number;stalled:number;inFlight:number}
const PENDING=new Set(['SUBMITTING','SUBMITTED','WAITING']);
const TERMINAL=new Set(['APPROVED','NEEDS_REVIEW','NEEDS_FIX','CANCELLED','BLOCKED','FAILED']);
export function originalReadActive(request:MetaRequest|undefined):boolean {return !!request?.recovery?.originalRead&&['scheduled','checking'].includes(request.recovery.originalRead.state);}
/** A pending original request bound to its conversation whose result checks are exhausted (job scope, not being checked by hand). An account-scope request was fenced by a session/limit event and keeps counting until the owner resolves it. */
export function stalledRequest(request:MetaRequest|undefined):boolean {return !!request&&PENDING.has(request.status)&&identifiedMetaRequest(request)&&request.recovery?.scope==='job'&&!!request.recovery.exhausted&&!request.recovery.manual&&!originalReadActive(request);}
/**
 * Where a queue claim stands against the Meta account. Derived only from durable rows (claim, job, request):
 * sending/awaiting count toward the cap; stalled (bound but result checks exhausted), post-result and released do not.
 */
export function classifySlot({claim,job,request}:SlotInput):MetaSlotState {
 if(claim.releasedAt||!job)return 'released';
 if(job.state==='BLOCKED'&&!job.submissions&&!job.checkpoint?.sendAttempted&&(dataWaiting(job)||job.error==='Submission paused before Enter; original checkpoint retained'&&request?.status==='RESERVED'))return 'released';
 if(!request)return TERMINAL.has(job.state)?'post-result':'sending';
 if(PENDING.has(request.status)){
  if(!identifiedMetaRequest(request))return legacyScopedMetaWait(request)?'stalled':'sending';
  return stalledRequest(request)?'stalled':'awaiting';
 }
 return request.status==='RESERVED'?'sending':'post-result';
}
export function summarizeSlots(inputs:SlotInput[]):SlotSummary {
 const out={sending:0,awaiting:0,stalled:0,inFlight:0};
 for(const input of inputs){const state=classifySlot(input);if(state==='sending'||state==='awaiting'||state==='stalled')out[state]++;}
 out.inFlight=out.sending+out.awaiting;
 return out;
}
