import type { ContentPackage } from './contracts.js';

/** Future adapters must never infer publication from transfer or an uncertain UI response. */
export type PublicationState = 'READY' | 'TRANSFERRING' | 'ON_DEVICE' | 'UPLOADING' | 'PRODUCT_ATTACHED' | 'PUBLISHING' | 'PUBLISHED_VERIFIED' | 'BLOCKED' | 'UNCERTAIN';
export interface DeviceBinding { channelId: string; serial: string; accountId: string }
export interface DeliveryReceipt { packageId: string; serial: string; remotePath: string; sha256: string; verifiedAt: string }
export interface PublicationReceipt { publicationKey: string; packageId: string; channelId: string; accountId: string;
  shopId: string; itemId: string; postId: string; postUrl: string; evidence: string[]; verifiedAt: string }
export interface SubmissionReceipt {publicationKey:string;packageId:string;channelId:string;accountId:string;serial:string;shopId:string;itemId:string;attemptId:string;status:'SENT';sentAt:string;evidence:string[]}
export interface AndroidUsbTransport { transfer(content: ContentPackage, target: DeviceBinding): Promise<DeliveryReceipt>; reconcile(packageId: string, target: DeviceBinding): Promise<DeliveryReceipt | null> }
export interface ShopeeVideoPublisher { publish(content: ContentPackage, delivery: DeliveryReceipt, target: DeviceBinding): Promise<PublicationReceipt>; reconcile(publicationKey: string, target: DeviceBinding): Promise<PublicationReceipt | null> }
export function assertDelivery(content: ContentPackage, binding: DeviceBinding, receipt: DeliveryReceipt): void {
  if (content.status !== 'READY' || content.channelId !== binding.channelId || !binding.serial || !binding.accountId
    || receipt.packageId !== content.id || receipt.serial !== binding.serial || receipt.sha256 !== content.video.sha256) throw new Error('Delivery identity conflict');
}
export const AUTOMATION_POLICY = Object.freeze({batchStart:'human',release:'automatic-completed-clip',deviceDelivery:false,publishing:false});
