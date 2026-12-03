/** Shared runtime/UI policy. Persist the version before a new request is sent. */
export const ADAPTIVE_RECEIVE_POLICY = {version:'adaptive-v1',deadlineSeconds:600} as const;
export type AdaptiveReceivePolicy = typeof ADAPTIVE_RECEIVE_POLICY;
export const RESULT_POLL_PHASES = [
 {from:0,to:180,every:10},
 {from:180,to:540,every:20},
 {from:540,to:600,every:30},
] as const;

/** Stable <=1s stagger; skip missed boundaries instead of replaying a burst. */
export function nextAdaptiveResultCheck(start:number,now:number,requestId:string):number {
 let hash=0;for(const char of requestId)hash=(hash*31+char.charCodeAt(0))>>>0;
 const stagger=hash%1001,deadline=start+600000;
 for(const phase of RESULT_POLL_PHASES){
  for(let second=phase.from+phase.every;second<=phase.to;second+=phase.every){
   const at=Math.min(start+second*1000+stagger,deadline);
   if(at>now)return at;
  }
 }
 return deadline;
}
