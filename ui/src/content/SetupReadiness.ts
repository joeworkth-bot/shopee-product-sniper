import type {Channel} from './api';
import {productionPrompt,validateProductionPrompt} from '../../../src/content/prompt-presets';
import {errorText} from './StudioPrimitives';
export interface SetupReadiness {credentials:boolean;python:boolean;accountQuarantined:boolean}
export function setupChecks(channels:Channel[],readiness:SetupReadiness,recoveryError:string|null) {
 const checks=[
  {name:'บัญชี Meta',ok:readiness.credentials,detail:readiness.credentials?'บันทึก datr และ session แล้ว':'ยังไม่ได้บันทึก datr และ session'},
  {name:'Meta Worker',ok:readiness.python,detail:readiness.python?'พบ Python ตามพาธที่บันทึก':'ไม่พบ Python ตามพาธที่บันทึก'},
  {name:'คิว Meta',ok:!readiness.accountQuarantined,detail:readiness.accountQuarantined?'พักอยู่: ต้องตรวจผลคำขอ Meta เดิมใน «จัดการคำขอ Meta เดิม»':'ไม่มีคำขอเดิมที่พักบัญชีไว้'},
 ];

 for(const c of channels){const missing:string[]=[];if(!c.presenterAssetId)missing.push('ยังไม่ได้บันทึกรูปตัวละคร');try{validateProductionPrompt(productionPrompt(c).text);}catch(e){missing.push(errorText(e));}checks.push({name:c.name,ok:!missing.length,detail:missing.join(' · ')||'บันทึกรูปตัวละครและ Prompt พร้อมใช้'});}
 if(recoveryError)checks.push({name:'การกู้คืนคิว',ok:false,detail:recoveryError});
 return checks;
}
