import {createHash} from 'node:crypto';
/** Version is diagnostic provenance. Only the verified structural protocol grants a capability. */
export function diagnosticVersion(version:string):void {if(!version||version.length>100||/[\s\x00-\x1f]/u.test(version))throw Error('Shopee version unavailable');}
export const ACCOUNT_PROFILE='native-account-menu-profile-v2';
export const ACCOUNT_RULES_HASH=createHash('sha256').update('v2:accountSwitchMenu:unique-native-usernames:current-row:stable-target-bounds:no-destructive-overlap:selected-profile-exact:real-transition').digest('hex');
export interface SwitchingCapability {profile:typeof ACCOUNT_PROFILE;rulesHash:string;fromAccount:string;menuAccounts:string[]}
export interface SwitchingEvidence {version:2;serial:string;accountId:string;profile:string;rulesHash:string;bindingHash:string;verifiedAt:string;appVersion:string|null;fromAccount:string;menuAccounts:string[]}
export function bindingFingerprint(bindings:readonly {channelId:string;channelRevision:number;serial:string;accountId:string}[],serial:string):string {
 return createHash('sha256').update(JSON.stringify(bindings.filter(b=>b.serial===serial).map(b=>[b.channelId,b.channelRevision,b.serial,b.accountId]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))))).digest('hex');
}
const username=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_.-]{1,100}$/.test(value);
export function validSwitchCapability(value:unknown,accountId:string):value is SwitchingCapability {
 if(!value||typeof value!=='object'||Array.isArray(value)||!username(accountId))return false;
 const c=value as Record<string,unknown>,menu=c.menuAccounts;
 return c.profile===ACCOUNT_PROFILE&&c.rulesHash===ACCOUNT_RULES_HASH&&username(c.fromAccount)&&c.fromAccount!==accountId&&Array.isArray(menu)&&menu.length>=2&&menu.length<=100&&menu.every(username)&&menu.includes(accountId)&&menu.includes(c.fromAccount)&&new Set(menu).size===menu.length;
}
export function validSwitchEvidence(value:unknown,serial:string,accountId:string,bindingHash:string):value is SwitchingEvidence {
 if(!validSwitchCapability(value,accountId))return false;const e=value as unknown as Record<string,unknown>;
 const at=e.verifiedAt;
 return e.version===2&&e.serial===serial&&e.accountId===accountId&&e.bindingHash===bindingHash&&typeof e.appVersion==='string'&&e.appVersion.length>0&&e.appVersion.length<=100&&!/[\s\x00-\x1f]/u.test(e.appVersion)&&typeof at==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)&&Number.isFinite(Date.parse(at))&&new Date(at).toISOString()===at&&Date.parse(at)<=Date.now();
}
