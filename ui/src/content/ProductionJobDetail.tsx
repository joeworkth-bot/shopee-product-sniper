import {ErrorNotice} from '../ErrorNotice';
import {displayDateTime} from '../display-time.js';
import {useEffect,useRef,useState} from 'react';
import {WorkspaceDrawer} from '../components/WorkspaceChrome';
import {useViewState} from '../components/WorkspaceMotion';
import type {ContentApi,ContentJob} from './api';
import type {LibraryEntry} from '../../../src/content/library';
import type {MetaRequest} from '../../../src/content/contracts';
import type {ProductionRetryPreview} from '../../../src/content/production-retry';
import type {RetiredProduct} from '../../../src/content/product-retirement';
import {productionStates,type ProductionRow} from './ProductionBoard';
import {productionStatusLabel,productionResultWaitReason} from './production-model';
import {StudioButton,StudioError,StudioMedia,errorText,stageLabels} from './StudioPrimitives';
import {useReadResource} from '../read-resources';
import {currentMetaConversation} from './meta-conversation-link';
interface Detail {production?:Pick<ProductionRow,'state'|'error'|'publicStatus'|'resultWait'|'recovery'>;retirement?:RetiredProduct|null;prompt?:{text:string;kind:'request'|'preview'|'original';error:string|null};job:ContentJob;entry:LibraryEntry|null;requests?:Array<Pick<MetaRequest,'id'|'stage'|'status'|'createdAt'|'updatedAt'|'recovery'|'receivePolicy'|'resolution'|'checkpoint'>&{attempt?:number}>;history?:Array<{id:string;revision:number;state:string;updatedAt:string;error:string|null}>;refs?:Array<{assetId:string;role:string}>}
const tabs=['จัดการ','Prompt','ภาพอ้างอิง','วิดีโอ','ประวัติ'] as const;
export function ProductionJobDetail({client,id,row,fresh,onClose,onChanged}:{client:ContentApi;id:string;row:ProductionRow|null;fresh:boolean;onClose:()=>void;onChanged:()=>void}){
 const [savedTab,setTab]=useViewState<typeof tabs[number]>('production-detail:'+client.api.base+':'+id,'จัดการ');
 const tab=tabs.includes(savedTab)?savedTab:'จัดการ';
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[retiring,setRetiring]=useState(false),[reason,setReason]=useState('ติดข้อจำกัดด้านลิขสิทธิ์'),[retired,setRetired]=useState(false);
 const pending=useRef(false),alive=useRef(true),command=useRef({body:'',key:''}),retryNeedsRead=useRef(false);
 const [visible,setVisible]=useState(()=>!document.hidden);
 useEffect(()=>{const sync=()=>setVisible(!document.hidden);document.addEventListener('visibilitychange',sync);return()=>document.removeEventListener('visibilitychange',sync);},[]);
 const detailRead=useReadResource<Detail>(client.api,'/api/v1/content/production-workspace/detail/'+encodeURIComponent(id),{core:true,active:v=>['PREPARING','SUBMITTING','SUBMITTED','DOWNLOADED','WAITING','DEFERRED'].includes(v.job.state)}),detail=detailRead.data,job=detail?.job;
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 useEffect(()=>{void detailRead.refresh();},[row?.updatedAt,row?.state]);
 const statusRow=detail?.production??row??{state:job?.state??'DRAFT',error:job?.error??null};
 const isRetired=retired||!!detail?.retirement;
 const [retryRead,setRetryRead]=useState(0),[retryError,setRetryError]=useState(''),[retryCapability,setRetryCapability]=useState<{version:string;checkedAt:number;allowed:boolean;reason:string|null}|null>(null);
 const rowCapability=retryRead===0&&fresh&&row&&job&&Date.parse(row.updatedAt)>=Date.parse(job.updatedAt)?row:null;
 const jobVersion=job?.updatedAt;
 useEffect(()=>{
  if(retryNeedsRead.current)return;
  setRetryCapability(null);setRetryError('');
  if(!jobVersion||!detailRead.ready||rowCapability||isRetired||!visible)return;
  const controller=new AbortController();let current=true;
  // Let an effect cleanup cancel the read before issuing it (including StrictMode replay).
  void Promise.resolve().then(()=>current?client.api.request<ProductionRetryPreview>('/api/v1/content/jobs/'+encodeURIComponent(id)+'/retry-preview',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])}):null).then(preview=>{
   if(!current||!preview)return;const matches=preview.expectedUpdatedAt===jobVersion;
   setRetryCapability({version:jobVersion,checkedAt:Date.now(),allowed:matches&&preview.allowed,reason:matches?preview.reason:'เงื่อนไขไม่ตรงกับฉบับงาน · อ่านเงื่อนไขใหม่'});
  }).catch(e=>{if(current)setRetryError(errorText(e));});
  return()=>{current=false;controller.abort();};
 },[client,id,jobVersion,detailRead.ready,rowCapability?.updatedAt,rowCapability?.canRetry,isRetired,retryRead,visible]);
 const previewCurrent=!!retryCapability&&retryCapability.version===jobVersion&&Date.now()-retryCapability.checkedAt<=45000;
 const canRetry=detailRead.ready&&!isRetired&&!retryNeedsRead.current&&!retryError&&(rowCapability?.canRetry??(previewCurrent&&retryCapability!.allowed));
 const retryReason=isRetired?'สินค้านี้พักใช้ทุกช่องอยู่':!detailRead.ready?'อ่านรายละเอียดล่าสุดก่อนนำกลับเข้าคิว':retryError||(retryNeedsRead.current?'อ่านเงื่อนไขล่าสุดก่อนทำรายการอีกครั้ง':rowCapability?.retryReason||(!rowCapability?(previewCurrent?retryCapability!.reason:retryCapability?'เงื่อนไขอาจเก่า · อ่านเงื่อนไขใหม่':'กำลังอ่านเงื่อนไขนำกลับเข้าคิว…'):null));
 const rereadRetry=!!job&&detailRead.ready&&(retryNeedsRead.current||!!retryError||!rowCapability&&!!retryCapability&&(!previewCurrent||!retryCapability.allowed));
 const prompt=detail?.prompt?.text??job?.plan.videoPrompt??'',refs=detail?.refs??(job?[{assetId:job.product.productAssetId,role:'สินค้า'},{assetId:job.channel.presenterAssetId,role:'ตัวละคร'}].filter((r):r is {assetId:string;role:string}=>!!r.assetId):[]);
 const canResume=detailRead.ready&&!isRetired&&!!job?.operationId&&['WAITING','BLOCKED','DEFERRED','SUBMITTED'].includes(job.state)&&Boolean(job.checkpoint?.sendAttempted||statusRow.resultWait||detail?.requests?.some(r=>r.id===job.operationId&&r.checkpoint?.sendAttempted));
 async function act(kind:'requeue'|'retire'|'resume'){
  if(!job||pending.current||kind==='requeue'&&!canRetry||kind==='resume'&&!canResume)return;if(kind==='requeue')retryNeedsRead.current=true;pending.current=true;setBusy(true);setError('');
  try{
   let body:string,path:string;
   if(kind==='requeue'){
    const preview=await client.api.request<ProductionRetryPreview>('/api/v1/content/jobs/'+encodeURIComponent(id)+'/retry-preview',{signal:AbortSignal.timeout(10000)});
    if(!preview.allowed)throw Error(preview.reason??'ยังนำงานกลับเข้าคิวไม่ได้');
    const latest=!!preview.requiresFreshProduct;
    body=JSON.stringify({expectedUpdatedAt:preview.expectedUpdatedAt,promptSource:latest?'latest':'original',...(latest?{latestFingerprint:preview.latestFingerprint}:{})});path='retry';
   }else if(kind==='resume'){body='{}';path='resume';}else{body=JSON.stringify({expectedUpdatedAt:job.updatedAt,reason:reason.trim()});path='retire-product';}
   const identity=path+body;if(command.current.body!==identity)command.current={body:identity,key:crypto.randomUUID()};
   const result=await client.api.request<{job:ContentJob}|RetiredProduct>('/api/v1/content/jobs/'+encodeURIComponent(id)+'/'+path,{method:'POST',body,headers:{'idempotency-key':command.current.key},signal:AbortSignal.timeout(15000)});
   if(alive.current){const retiredResult=kind==='retire'?result as RetiredProduct:null;setMessage(retiredResult?'พักใช้สินค้านี้ทุกช่องแล้ว · นำออกจากคิวผลิต '+retiredResult.cancelledProduction+' · นำออกจากคิวอัปโหลด '+retiredResult.cancelledUploads+' · กู้คืนได้ที่หน้าสแกนสินค้า':kind==='resume'?'รับคำสั่งลองรับผลคำขอเดิมต่อแล้ว · ระบบจะเปิดแชทเดิมเพื่ออ่านผลโดยไม่ส่งซ้ำ':'รับคำสั่งผลิตใหม่เฉพาะช่องนี้แล้ว · รอคิวตามเงื่อนไข');setRetired(kind==='retire');setRetiring(false);onChanged();void detailRead.refresh();}
  }catch(e){if(alive.current){setError(errorText(e));if(kind==='requeue')setRetryError(errorText(e));}}finally{pending.current=false;if(alive.current)setBusy(false);}
 }
 const metaUrl=currentMetaConversation(job?.operationId,detail?.requests??[]);
 const sourceProduct=location.hash.match(/^#production\/job\/[^?]+\?fromProduct=(\d+)\/(\d+)$/);
 if(!job)return <WorkspaceDrawer title="จัดการงานผลิต" onClose={onClose} wide><div className="production-job-detail">{sourceProduct&&<a href={'#scan/product/'+sourceProduct[1]+'/'+sourceProduct[2]}>กลับไปสินค้าต้นทาง</a>}
  {detailRead.error?<><div role="alert"><h3>{/^Job not found(?: \(409\))?$/.test(detailRead.error)?'ไม่พบงานผลิตนี้':'ยังอ่านรายละเอียดงานไม่ได้'}</h3><p>กลับไปรายการเพื่อตรวจงานที่มีอยู่ หรือลองอ่านรายละเอียดใหม่</p></div><details><summary>รายละเอียดข้อผิดพลาด</summary><p><ErrorNotice message={detailRead.error}/></p></details><div className="studio-actions button-row"><StudioButton disabled={detailRead.loading} onClick={()=>void detailRead.refresh()}>{detailRead.loading?'กำลังอ่านใหม่…':'ลองอ่านรายละเอียดใหม่'}</StudioButton><StudioButton onClick={onClose}>กลับไปรายการผลิต</StudioButton></div></>:<p role="status">กำลังอ่านรายละเอียด…</p>}
 </div></WorkspaceDrawer>;
 return <WorkspaceDrawer title="จัดการงานผลิต" onClose={onClose} busy={busy} wide><div className="production-job-detail">{sourceProduct&&<a href={'#scan/product/'+sourceProduct[1]+'/'+sourceProduct[2]}>กลับไปสินค้าต้นทาง</a>}
 <header className="production-product-header"><StudioMedia api={client.api} id={job?.product.productAssetId??null} fallback={job?.product.imageUrl??row?.product.imageUrl??null} label="ภาพสินค้า"/><div><h3>{row?.product.title??job?.product.title??'กำลังอ่านงาน…'}</h3><p>{row?.channel.name??job?.channel.name??'—'} · {row?.device?.name??job?.channel.deviceId??'—'}</p><small>งานผลิตฉบับที่ {job?.revision??row?.revision??'—'}</small></div></header>
 <div className="studio-actions button-row">{metaUrl?<a className="cs-button" href={metaUrl} target="_blank" rel="noopener noreferrer">เปิดแชท Meta AI (แท็บใหม่)</a>:<><StudioButton disabled>เปิดแชท Meta AI</StudioButton><small>ยังไม่มีลิงก์แชทของคำขอปัจจุบัน</small></>}</div>
 <StudioError message={error||detailRead.error}/>{message&&<p className="production-action-result" role="status">{message}{retired&&<> <a href="#scan/retired">ดูสินค้าที่ถูกพักใช้ →</a></>}</p>}
 <div className="production-detail-tabs" role="tablist" aria-label="จัดการงานผลิต">{tabs.map((name,index)=><button key={name} id={'production-tab-'+index} role="tab" aria-selected={tab===name} aria-controls={'production-panel-'+index} tabIndex={tab===name?0:-1} onClick={()=>setTab(name)} onKeyDown={e=>{if(!['ArrowRight','ArrowLeft','Home','End'].includes(e.key))return;e.preventDefault();const next=e.key==='Home'?0:e.key==='End'?tabs.length-1:(index+(e.key==='ArrowRight'?1:tabs.length-1))%tabs.length;setTab(tabs[next]!);document.getElementById('production-tab-'+next)?.focus();}}>{name}</button>)}</div>
 <section role="tabpanel" id={'production-panel-'+tabs.indexOf(tab)} aria-labelledby={'production-tab-'+tabs.indexOf(tab)}>
 {!job&&<p role="status">กำลังอ่านรายละเอียด…</p>}
 {tab==='จัดการ'&&job&&<>{(statusRow.resultWait||canResume)&&!detail?.requests?.some(request=>request.id===job.operationId&&request.status==='COMPLETED')&&<section aria-label="การรับผลและสิทธิ์ลองใหม่"><h4>{statusRow.resultWait?.exhausted?'หมดเวลารับผลคำขอเดิม':'กำลังรอผลคำขอเดิม'}</h4>{statusRow.resultWait?.windowDeadline&&<p>เส้นตายรับผล {displayDateTime(statusRow.resultWait.windowDeadline,true)}</p>}{statusRow.resultWait&&<p>{statusRow.resultWait.policy==='adaptive-v1'?'ตรวจผลเดิมแล้ว '+statusRow.resultWait.checks+' ครั้ง · ตาราง 10 / 20 / 30 วินาที':'นโยบายเดิม · ช่วงตรวจผลเพิ่มเติม '+statusRow.resultWait.checks+'/'+statusRow.resultWait.maxChecks} · {statusRow.recovery?'สิทธิ์ลองใหม่ที่จองแล้ว '+statusRow.recovery.retriesUsed+'/'+statusRow.recovery.maxRetries:'ยังไม่มีข้อมูลสิทธิ์ลองใหม่'}</p>}{statusRow.resultWait?.nextCheckAt&&!statusRow.resultWait.originalRead&&<p>นัดตรวจครั้งถัดไป {displayDateTime(statusRow.resultWait.nextCheckAt,true)}</p>}{statusRow.resultWait?.originalRead&&<p role="status">กู้คืนการอ่านแชทเดิม {statusRow.resultWait.originalRead.attempts}/{statusRow.resultWait.originalRead.maxAttempts} ครั้ง · {statusRow.resultWait.originalRead.state==='exhausted'?'ครบงบกู้คืนแล้ว · ยังไม่ทราบผลคำขอเดิม':statusRow.resultWait.originalRead.state==='resolved'?'อ่านผลได้แล้ว':job.state==='BLOCKED'?'พักกู้คืน · ตรวจบัญชีหรือ session ก่อนทำต่อ':statusRow.resultWait.nextCheckAt?'ตรวจครั้งถัดไป '+displayDateTime(statusRow.resultWait.nextCheckAt,true):'กำลังตรวจแชทเดิม'} · ไม่นับเป็นการลองผลิตใหม่</p>}{statusRow.resultWait?.blockedReason&&<p role="status">ยังลองใหม่ไม่ได้: {productionResultWaitReason(statusRow.resultWait.blockedReason)}</p>}{canResume&&<div className="studio-actions button-row"><StudioButton primary={!canRetry} disabled={busy} onClick={()=>void act('resume')}>{busy&&!retiring?'กำลังส่งคำสั่ง…':'ลองรับผลคำขอเดิมต่อ'}</StudioButton></div>}</section>}<div className="production-status-summary"><strong>{isRetired?'พักใช้ทุกช่อง':productionStatusLabel(statusRow)}</strong><p><ErrorNotice message={detail?.retirement?.reason??job.error??'ระบบดำเนินงานตามลำดับคิวที่ตั้งไว้'}/></p><small>{stageLabels[job.stage]??job.stage} · อัปเดต {displayDateTime(job.updatedAt, true)}</small></div>
 <div className="production-action-list" aria-label="คำสั่งจัดการสินค้า">
 <section><h4>ผลิตใหม่เฉพาะช่องนี้</h4><p>เริ่มผลิตใหม่สำหรับช่องนี้โดยเริ่มงานใหม่และเก็บประวัติเดิม เก็บเฉพาะประวัติงานที่ล้มเหลว</p><StudioButton primary disabled={busy||!canRetry} onClick={()=>void act('requeue')}>{busy&&!retiring?'กำลังจัดคิว…':'ผลิตใหม่เฉพาะช่องนี้'}</StudioButton>{retryReason&&<small role="status">{retryReason}</small>}{rereadRetry&&!isRetired&&<StudioButton disabled={busy} onClick={()=>{retryNeedsRead.current=false;setRetryError('');setRetryRead(n=>n+1);void detailRead.refresh();}}>อ่านเงื่อนไขใหม่</StudioButton>}</section>
 <section className="production-retire-action"><h4>พักใช้สินค้านี้ทุกช่อง</h4><p>พักใช้สินค้ารหัสเดียวกันทุกช่อง พร้อมถอนงานที่ยังรอออกจากคิวผลิตและคิวอัปโหลดทั้งหมดด้วยเหตุผลเดียวกัน</p><StudioButton disabled={busy||isRetired||!detailRead.ready} onClick={()=>setRetiring(!retiring)}>พักใช้สินค้านี้ทุกช่อง</StudioButton>
 {retiring&&<div className="production-retire-confirm"><label htmlFor="retirement-reason">เหตุผลที่พักใช้<textarea id="retirement-reason" maxLength={500} value={reason} disabled={busy} onChange={e=>setReason(e.target.value)}/></label><p>งานที่ยังไม่ส่งจะถูกถอนออกจากคิวผลิตและคิวอัปโหลดทุกช่องด้วยเหตุผลนี้ · งานที่ส่งแล้วหรือยังไม่ทราบผลและหลักฐานเดิมยังเก็บไว้และไม่ส่งซ้ำ</p><div className="studio-actions button-row"><StudioButton disabled={busy} onClick={()=>setRetiring(false)}>ยกเลิก</StudioButton><StudioButton disabled={busy||!reason.trim()} onClick={()=>void act('retire')}>{busy?'กำลังพักใช้…':'ยืนยันพักใช้ทุกช่อง'}</StudioButton></div></div>}
 </section></div></>}
 {tab==='Prompt'&&<><p>{detail?.prompt?.kind==='preview'?'ตัวอย่างคำสั่งสำหรับงานใหม่ · อ้างอิงคำสั่งร่วมล่าสุด':detail?.prompt?.kind==='original'?'คำสั่งผลิตวิดีโอของงานนี้ · ใช้ต้นฉบับตามที่เลือก':'Prompt จริงของคำขอนี้ · เก็บตรงกับที่ส่ง'}</p><pre className="studio-prompt">{prompt||detail?.prompt?.error||'ไม่มี Prompt ที่บันทึกไว้'}</pre><StudioButton disabled={!prompt||busy} onClick={()=>void navigator.clipboard.writeText(prompt).then(()=>setMessage('คัดลอก Prompt แล้ว')).catch(e=>setError(errorText(e)))}>คัดลอก Prompt</StudioButton><a href='#production/settings/prompt'>แก้คำสั่งร่วมทุกช่อง →</a></>}
 {tab==='ภาพอ้างอิง'&&<div className="production-reference-grid">{job&&!job.product.productAssetId&&job.product.imageUrl&&<figure><StudioMedia api={client.api} id={null} fallback={job.product.imageUrl} label="ภาพสินค้าจากการสแกน"/><figcaption>ภาพจากการสแกน · ยังไม่ได้บันทึกเป็นภาพอ้างอิง</figcaption></figure>}{refs.map(ref=><figure key={ref.role+ref.assetId}><StudioMedia api={client.api} id={ref.assetId} fallback={ref.assetId===job?.product.productAssetId?job?.product.imageUrl??null:null} label={ref.role}/><figcaption>{ref.role} · {ref.assetId}</figcaption></figure>)}{job&&!refs.length&&<p>ไม่มีภาพอ้างอิงที่บันทึกไว้</p>}</div>}
 {tab==='วิดีโอ'&&(detail?.entry?.video?<StudioMedia key={id} api={client.api} id={detail.entry.video.assetId} video label={'วิดีโอ '+job?.product.title}/>:<p>{job?'ยังไม่มีวิดีโอที่เปิดได้':'กำลังอ่านวิดีโอ…'}</p>)}
 {tab==='ประวัติ'&&<><h4>ประวัติฉบับงาน</h4>{detail?.history?.length?<ol className="production-history">{detail.history.map(old=><li key={old.id}><strong>งานผลิตฉบับที่ {old.revision} · {productionStates[old.state]??old.state}</strong><time>{displayDateTime(old.updatedAt, true)}</time>{old.error&&<p><ErrorNotice message={old.error}/></p>}<a href={'#production/job/'+encodeURIComponent(old.id)}>เปิดฉบับงานนี้</a></li>)}</ol>:<p>{job?'ยังไม่มีประวัติฉบับงานอื่นที่อ่านได้':'กำลังอ่านประวัติ…'}</p>}<h4>คำขอ Meta ที่บันทึกไว้</h4>{detail?.requests?.length?<ol className="production-history">{detail.requests.map(r=><li key={r.id}><strong>{stageLabels[r.stage]??r.stage} · {r.resolution?.kind==='result_deadline'?'หมดเวลารับผล — ยังไม่ทราบผลฝั่ง Meta':r.status} · คำขอครั้งที่ {r.attempt??'ไม่ทราบ'}</strong><small>{r.id}</small>{r.recovery&&<p><ErrorNotice message={r.recovery.reason}/> · {r.receivePolicy?.version==='adaptive-v1'?'ตรวจผลเดิมแล้ว '+r.recovery.checks+' ครั้ง · ตาราง 10 / 20 / 30 วินาที':'นโยบายเดิม · ตรวจผลเดิมเพิ่มเติม '+r.recovery.checks+'/'+(r.recovery.maxChecks??'ไม่ทราบเพดาน')+' ครั้ง'}{r.recovery.exhausted?(r.receivePolicy?.version==='adaptive-v1'?' · สิ้นสุดช่วงรับผล':' · ครบจำนวนตรวจแล้ว'):''}</p>}</li>)}</ol>:<p>{job?.operationId?'คำขอ '+job.operationId:'ไม่มีคำขอที่อ่านได้'}</p>}</>}
 </section></div></WorkspaceDrawer>;
}
