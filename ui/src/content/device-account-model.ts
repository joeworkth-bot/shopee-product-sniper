import type {AndroidOperation} from '../../../src/android/management.js';
import type {Channel} from '../../../src/content/contracts.js';
import type {AndroidDevice,AndroidBinding} from '../../../src/android/contracts.js';
import type {AndroidInspection} from '../../../src/android/inspection.js';
import type {AccountProof} from '../../../src/android/accounts.js';
import type {ChannelControl} from '../../../src/content/lifecycle.js';
export interface DeviceEntry {revision:number;value:AndroidDevice;usb?:{state:string;checkedAt:string|null;error:string|null};inspection:{inspection:AndroidInspection;proof:AccountProof}|null;busy:boolean}
export interface ChannelEntry {channel:Channel;control:ChannelControl;binding:{revision:number;value:AndroidBinding}|null;ready:boolean;missing:string[]}
export interface OnboardingPreview {expectedChannelRevision:number;expectedControlRevision:number;expectedBindingRevision:number;restore:ChannelEntry['channel']|null;duplicate:boolean;missing:number;deferred:boolean;awaitingScan:boolean;verificationExpiresAt:string}
export const proofFresh=(op:AndroidOperation|null|undefined,serial:string,now=Date.now())=>!!op&&op.serial===serial&&op.state==='COMPLETE'&&!!op.proof&&op.proof.serial===serial&&Number.isFinite(Date.parse(op.proof.verifiedAt))&&now-Date.parse(op.proof.verifiedAt)>=0&&now-Date.parse(op.proof.verifiedAt)<300000;
export function latestPhoneOperation(operations:AndroidOperation[],serial:string){return operations.filter(o=>o.serial===serial&&['onboarding','inspect','finalize'].includes(o.kind)).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))[0]??null;}
export function currentPhoneOperation(local:AndroidOperation|undefined,durable:AndroidOperation|null){if(!local)return durable;if(!durable)return local;if(local.id===durable.id)return Date.parse(durable.updatedAt)>Date.parse(local.updatedAt)?durable:local;return Date.parse(durable.createdAt)>Date.parse(local.createdAt)?durable:local;}
export interface AccountRow {accountId:string;channel:ChannelEntry|null;kind:'registered'|'elsewhere'|'restore'|'new';observed:boolean;current:boolean;canAdd:boolean}
export function phoneAccountRows(channels:ChannelEntry[],serial:string,scan:AndroidOperation|null,now=Date.now()):AccountRow[]{
 const local=channels.filter(c=>c.binding?.value.serial===serial&&c.control.state!=='ARCHIVED').sort((a,b)=>a.binding!.value.order-b.binding!.value.order),valid=scan?.serial===serial&&scan.proof?.serial===serial&&scan.state==='COMPLETE',accounts=valid?scan.proof!.accounts:[],ids=[...new Set([...local.map(c=>c.channel.publishingAccountId).filter((a):a is string=>!!a),...accounts])],fresh=proofFresh(scan,serial,now);
 return ids.map(accountId=>{const channel=channels.find(c=>c.channel.publishingAccountId===accountId&&c.control.state!=='ARCHIVED')??channels.find(c=>c.channel.publishingAccountId===accountId)??null,kind=channel?channel.control.state==='ARCHIVED'?'restore':channel.binding?.value.serial===serial?'registered':'elsewhere':'new';return {accountId,channel,kind,observed:accounts.includes(accountId),current:fresh&&scan!.proof!.accountId===accountId,canAdd:fresh&&accounts.includes(accountId)&&(kind==='new'||kind==='restore')};});
}
