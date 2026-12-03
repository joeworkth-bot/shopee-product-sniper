import {StoreManager} from './StoreManager';
import type {LocalApi,Round,Store} from '../api';

export function StoreSettings({api,onChanged,storeKey,addOnly=false}:{api:LocalApi;stores:Store[];round:Round|null;onChanged:()=>Promise<void>;hideTarget?:boolean;storeKey?:string;addOnly?:boolean}){
 return <section className="scan-store-settings" aria-label="ร้านและการตั้งค่า"><p className="muted">รอบปกติ 00:00 น. · เวลาไทย</p><StoreManager api={api} onChanged={onChanged} {...(storeKey?{storeKey}:{})} addOnly={addOnly}/></section>;
}
