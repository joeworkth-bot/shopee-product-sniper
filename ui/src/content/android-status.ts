import type {UploadRecovery} from '../../../src/android/recovery';
import type {AndroidPolicy,AndroidDevice,AndroidBinding,QueueItem} from '../../../src/android/contracts';
import type {AndroidInspection} from '../../../src/android/inspection';
import type {AccountProof} from '../../../src/android/accounts';
import type {AndroidOperation} from '../../../src/android/management';
import type {AndroidNotice} from '../../../src/android/notifications';
import type {ChannelControl} from '../../../src/content/lifecycle';
import type {PublicationReceipt,SubmissionReceipt} from '../../../src/content/delivery';
import type {Channel,ContentPackage} from './api';
export interface ChannelQueueSummary {ready:number;verified:number;uncertain:number;active:boolean;verifiedItems:Array<Pick<QueueItem,'packageId'|'localDate'|'shopId'|'itemId'|'cleanup'>>}
export interface AndroidStatus {galleryPolicy?:{revision:number;value:{afterPost:boolean}};recovery?:ReturnType<UploadRecovery['status']>;productUsage?:Record<string,{cycles:number;reuseCycles:number;sentCount:number;lastUsedAt:string|null}>;policy:{revision:number;value:AndroidPolicy};connectionRevision:number;resultRevision:number;credentialRevision:number;receipts:PublicationReceipt[];submissions?:SubmissionReceipt[];submissionCounts?:Record<string,number>;channelQueue?:Record<string,ChannelQueueSummary>;backlog:ContentPackage[];notificationSettings:{revision:number;value:{enabled:boolean;dailySummary:boolean}};notificationError:string|null;toolsRevision:number;tools:{adbPath:string;appiumEndpoint:string};devices:{revision:number;value:AndroidDevice;usb?:{state:string;checkedAt:string|null;error:string|null};inspection:{inspection:AndroidInspection;proof:AccountProof}|null;busy:boolean;queueState:{currentChannel:string|null;nextEligibleAt:string|null;lease:unknown}}[];channels:{channel:Channel;control:ChannelControl;binding:{revision:number;value:AndroidBinding}|null;ready:boolean;missing:string[]}[];queue:QueueItem[];operations:AndroidOperation[];notices:AndroidNotice[]}
