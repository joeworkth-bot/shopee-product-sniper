import {ACCOUNT_PROFILE,ACCOUNT_RULES_HASH,bindingFingerprint} from '../../src/android/compatibility.js';
import type {ContentStore} from '../../src/content/database.js';
import type {AndroidQueue} from '../../src/android/queue.js';
/** Synthetic local fixture only. Never used by runtime or counted as a live phone inspection. */
export function seedCapabilities(store:ContentStore,queue:AndroidQueue){
 const bindings=queue.bindings().map(b=>b.value);
 for(const b of bindings){const accounts=bindings.filter(v=>v.serial===b.serial).map(v=>v.accountId),fromAccount=accounts.find(a=>a!==b.accountId)??'fixture-other';
  store.cache('android-switch-capability:v2:'+b.serial+':'+b.accountId,{version:2,profile:ACCOUNT_PROFILE,rulesHash:ACCOUNT_RULES_HASH,serial:b.serial,accountId:b.accountId,bindingHash:bindingFingerprint(bindings,b.serial),verifiedAt:new Date().toISOString(),appVersion:'fixture',fromAccount,menuAccounts:[...new Set([...accounts,fromAccount])]});
 }
}
