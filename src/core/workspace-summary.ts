export interface ProductionIssueDetails {at?:string;batchDate?:string;batchId?:string;productId?:string;channelName?:string;deviceId?:string|null;deviceName?:string|null;accountId?:string|null;retriesUsed?:number;maxRetries?:number;reason?:string;failedJobIds?:string[]}
export interface ActionableIssue {id:string;title:string;reason:string;href:string;originalReason?:string;production?:ProductionIssueDetails;priority?:'urgent'|'action';actionLabel?:string;nextAction?:string}
interface ProductionFailure extends ProductionIssueDetails {at:string;jobId:string;productTitle:string;channelName:string;reason:string;resolvedAt?:string|null}
interface ProductionStop {id:string;at:string;reason:string;failedJobIds:string[]}
interface Sources {currentIssues?:ActionableIssue[];productionFailures?:ProductionFailure[];productionStop?:ProductionStop|null;scan?:{roundId:string;status:string;failureReason?:string|null}|null;
 scouts?:Array<{scoutId:string;label:string;status:string;captchaStoreKey?:string|null;captchaReason?:string|null;captchaAt?:string|null}>;
 scoutAlerts?:Array<{alertId:string;kind:string;severity:string;scoutId?:string|null;title:string;message:string;acknowledged:boolean;createdAt:string}>;
 jobs?:Array<{id:string;state:string;error:string|null;held?:boolean;resultCheckPending?:boolean|number;product:{title:string};channel:{name:string}}>;
 notices?:Array<{jobId:string;title:string;reason:string;exhausted:boolean;scope:string;nextCheckAt:string|null}>;android?:Array<{id:string;message:string;kind:string;acknowledged:boolean;at?:string}>;recoveryError?:string|null}
export function actionableIssues(s:Sources):ActionableIssue[]{
 const issues=new Map<string,ActionableIssue>();
 if(s.scan&&(s.scan.status==='failed'||s.scan.status==='paused'&&!['operator-pause','restore-maintenance'].includes(s.scan.failureReason??'')))issues.set('scan:'+s.scan.roundId,{id:'scan:'+s.scan.roundId,title:'ตรวจรอบสแกน',reason:s.scan.failureReason==='all-scouts-exhausted'?'บัญชีสแกนทั้งหมดไม่พร้อมใช้งาน (ติด CAPTCHA หรือหมดอายุ) — กรุณาแก้ CAPTCHA อย่างน้อย 1 บัญชีแล้วกดทำต่อ':s.scan.failureReason??'สแกนหยุด รอตรวจ session หรือสาเหตุต้นทาง',href:s.scan.failureReason==='all-scouts-exhausted'?'#scan/scouts':'#scan'});
 for(const scout of s.scouts??[])if(scout.status==='CAPTCHA_REQUIRED'||scout.status==='EXPIRED'){
  const label=scout.status==='EXPIRED'?'เซสชันหมดอายุ':'ติด CAPTCHA';
  const where=scout.captchaStoreKey?` ที่ร้าน ${scout.captchaStoreKey}`:'';
  issues.set('scout:'+scout.scoutId,{id:'scout:'+scout.scoutId,title:`บัญชีสแกน ${scout.label} ${label}`,reason:`บัญชีสแกน ${scout.label} ${label}${where} — เปิดโปรไฟล์แยกเพื่อแก้ CAPTCHA หรือวาง Cookie ใหม่`,href:'#scan/scouts',priority:'urgent',actionLabel:'เปิดจัดการบัญชีสแกน',nextAction:'เปิดหน้า จัดการบัญชีสแกน เพื่อแก้ CAPTCHA หรืออัปเดต Cookie แล้วกดยืนยันพร้อมใช้งาน',...(scout.captchaAt?{production:{at:scout.captchaAt}}:{})});
 }
 for(const a of s.scoutAlerts??[])if(!a.acknowledged&&a.kind==='all_scouts_exhausted')issues.set('scout-alert:'+a.alertId,{id:'scout-alert:'+a.alertId,title:a.title,reason:a.message,href:'#scan/scouts',priority:'urgent',actionLabel:'เปิดจัดการบัญชีสแกน',nextAction:'แก้ CAPTCHA หรืออัปเดต Cookie บัญชีสแกนอย่างน้อย 1 บัญชี แล้วเริ่มรอบสแกนต่อ',production:{at:a.createdAt}});
 for(const j of s.jobs??[])if(j.held||['NEEDS_FIX','BLOCKED'].includes(j.state)||['WAITING','DEFERRED'].includes(j.state)&&!!j.error&&!j.resultCheckPending)issues.set('job:'+j.id,{id:'job:'+j.id,title:j.product.title+' · '+j.channel.name,reason:j.error??'ตรวจงานและหลักฐานเดิมก่อนทำต่อ',href:'#production/job/'+encodeURIComponent(j.id)});
 for(const n of s.notices??[])if(n.exhausted||n.scope==='account')issues.set('job:'+n.jobId,{id:'job:'+n.jobId,title:n.title,reason:n.reason,href:'#production/job/'+encodeURIComponent(n.jobId)});
 for(const n of s.android??[])if(!n.acknowledged&&n.kind==='action')issues.set('android:'+n.id,{id:'android:'+n.id,title:'โทรศัพท์หรือคิวอัปโหลด',reason:n.message,href:'#upload',...(n.at?{production:{at:n.at}}:{})});
 if(s.recoveryError)issues.set('content-recovery',{id:'content-recovery',title:'ตรวจการกู้คืนคอนเทนต์',reason:s.recoveryError,href:'#production/settings/meta'});
 for(const f of s.productionFailures??[])if(!f.resolvedAt)issues.set('job:'+f.jobId,{id:'job:'+f.jobId,title:f.productTitle+' · '+f.channelName,reason:f.reason,href:'#production/job/'+encodeURIComponent(f.jobId),production:{at:f.at,...(f.batchDate?{batchDate:f.batchDate}:{}),...(f.batchId?{batchId:f.batchId}:{}),...(f.productId?{productId:f.productId}:{}),channelName:f.channelName,deviceId:f.deviceId??null,...(f.deviceName?{deviceName:f.deviceName}:{}),accountId:f.accountId??null,retriesUsed:f.retriesUsed??0,maxRetries:f.maxRetries??0,reason:f.reason}});
 if(s.productionStop){const stop=s.productionStop;issues.set('production-stop:'+stop.id,{id:'production-stop:'+stop.id,title:'พักผลิตคอนเทนต์อัตโนมัติ',reason:stop.reason,href:'#production/settings/recovery',production:{at:stop.at,failedJobIds:stop.failedJobIds,reason:stop.reason}});}
 for(const issue of s.currentIssues??[])issues.set(issue.id,issue);
 return [...issues.values()].map(issue=>{
  const stop=issue.id.startsWith('production-stop:'),waiting=(s.notices??[]).some(n=>'job:'+n.jobId===issue.id)||(s.jobs??[]).some(j=>'job:'+j.id===issue.id&&['WAITING','DEFERRED'].includes(j.state));
  issue={priority:stop||waiting||issue.id==='content-recovery'?'urgent':'action',actionLabel:stop?'ตรวจการหยุดผลิต':waiting?'ตรวจผลเดิม':issue.id.startsWith('job:')?'ตรวจงานผลิต':'เปิดจุดที่ต้องตรวจ',...(stop||waiting||issue.production?.retriesUsed!==undefined?{nextAction:stop?'ตรวจสาเหตุของงานที่ล้มเหลว แล้วเปิดผลิตอีกครั้งเมื่อพร้อม':waiting?'ตรวจคำขอเดิมก่อน งานที่ยังไม่ทราบผลต้องไม่ส่งซ้ำ':'งานนี้ล้มเหลวหลังลองครบ ตรวจสาเหตุและประวัติงาน'}:{}),...issue};
  if(/[\u0E00-\u0E7F]/.test(issue.reason))return issue;
  const reasons:Record<string,string>={
   'Account switch menu identity missing':'ยังยืนยันบัญชีจากเมนูสลับบัญชีไม่ได้ เปิดหน้าโปรไฟล์บนโทรศัพท์แล้วตรวจบัญชีอีกครั้ง',
   'Phone entry screen is not mapped; open account profile manually':'ระบบยังไม่รู้จักหน้าจอนี้ เปิดหน้าโปรไฟล์บัญชีบนโทรศัพท์ด้วยตนเองแล้วตรวจใหม่'
  };
  return {...issue,reason:reasons[issue.reason]??'ระบบต้นทางแจ้งปัญหาที่ต้องตรวจสอบ เปิดรายละเอียดต้นทางและตรวจงานก่อนทำต่อ',originalReason:issue.reason};
 });
}
