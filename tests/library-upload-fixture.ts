import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage,registerVideo} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {AndroidQueue} from '../src/android/queue.js';
import {createApiServer} from '../src/api/server.js';
import type {QueueState} from '../src/android/contracts.js';

/** Explicitly synthetic local preview. All business flags/devices paused, no provider/native action. */
export async function libraryUploadFixture(origin:string){
 const f=contentFixture(),token='unified-ui-synthetic-token-'.repeat(3),at=new Date().toISOString(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product'),prototype=f.store.channels()[0]!,names=['quantumbuyhub','novaluxmart','stylehavenstore','quickcartdeals','cosmicedgemart','gravitypulsex'],q=new AndroidQueue(f.store,()=>300);
 q.putDevice(0,{serial:'REDMI_DEMO',name:'Redmi Note 12',systemPort:8245,paused:true});q.putDevice(0,{serial:'POCO_DEMO',name:'POCO X5 Pro',systemPort:8246,paused:true});
 for(let i=0;i<6;i++){const id='channel-0'+(i+1),serial=i<3?'REDMI_DEMO':'POCO_DEMO',c={...prototype,id,name:names[i]!,revision:(f.store.channel(id)?.revision??0)+1,deviceId:serial,publishingAccountId:names[i]!,presenterAssetId:presenter.id};f.store.putChannel(c);q.putBinding(0,{channelId:id,channelRevision:c.revision,serial,accountId:c.publishingAccountId,order:i%3+1,enabled:true,paused:false});}
 const batch=startDaily(f.service,'unified-synthetic-batch',at,['1:1']);f.service.pause(batch.id);const base=batch.jobs[0]!,file=join(f.root,'synthetic-preview.mp4');execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=0x172F36:s=180x320:r=12','-f','lavfi','-i','sine=frequency=300:sample_rate=44100','-t','1','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',file],{windowsHide:true,timeout:30000});
 const titles=['รองเท้าผ้าใบ White Sneakers','รองเท้าวิ่ง Running Mesh','รองเท้าแตะ Soft Slide','รองเท้าลำลอง Casual Shoes','รองเท้านักเรียน สีดำ','รองเท้าเดิน Outdoor Sandal'],ids:string[]=[];
 for(let i=0;i<36;i++){
  const id='unified-demo-'+String(i).padStart(2,'0'),c=f.store.channels()[i%6]!,asset=await registerVideo(f.root,f.store,file,id),received=new Date(Date.parse(at)-i*60000).toISOString(),caption='คลิปทดสอบ '+titles[i%6]+' ดูสี รูปทรง และรายละเอียดที่เห็นในภาพ เลือกดูสินค้าเพิ่มเติมได้จากลิงก์ที่แนบ #ShopeeVideoTH #แฟชั่น #รองเท้า';
  const job={...base,id,channelId:c.id,channel:c,revision:1,state:'NEEDS_FIX' as const,product:{...base.product,itemId:String(1000+i),title:titles[i%6]!,productAssetId:product.id},videoAssetId:asset.id,error:null,technical:{technicalPass:true,duration:1,sha256:asset.sha256},plan:{...base.plan,caption,videoPrompt:'Prompt ของคลิปทดสอบ '+i+'\nสินค้าตามภาพ อธิบายดีไซน์อย่างตรงไปตรงมา พูดภาษาไทย และไม่กล่าวอ้างคุณสมบัติที่ไม่มีหลักฐาน'},studio:{version:2 as const,workflow:'meta-direct-v1' as const,sourceRoundId:'r',template:'Synthetic prompt snapshot',templateRevision:1,caption:{text:caption,characters:Array.from(caption).length,status:'valid' as const,revision:1,repairAttempted:false,error:null},videoReceivedAt:received}};
  f.store.putJob(job);const pkg={schemaVersion:1 as const,id,jobId:id,batchId:batch.id,channelId:c.id,revision:1,localDate:batch.localDate,platform:'shopee_video' as const,publicationKey:'synthetic-'+id,video:{file:'video.mp4' as const,sha256:asset.sha256,duration:1},product:{shopId:'1',itemId:job.product.itemId,title:job.product.title,url:job.product.productUrl},caption,release:{kind:'automatic' as const,at:received},target:{deviceId:c.deviceId,accountId:c.publishingAccountId},status:'SUPERSEDED' as const};f.store.putPackage(pkg);
  const item=q.enqueue({packageId:id,sourceHash:'a'.repeat(64),channelId:c.id,channelRevision:c.revision,serial:c.deviceId!,accountId:c.publishingAccountId!,dailySetId:batch.dailySetId,localDate:batch.localDate,shopId:'1',itemId:job.product.itemId,videoSha256:asset.sha256,freshnessAt:at,readyAt:received,rank:i},at);
  const state:QueueState=i===2?'IN_PROGRESS':i===3?'BLOCKED':i===4?'UNCERTAIN':i%4===1?'SENT':'READY';f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(state,JSON.stringify({...item,state,error:state==='BLOCKED'?'ตัวอย่างงานรอตรวจข้อมูล':null,attemptId:['SENT','UNCERTAIN','IN_PROGRESS'].includes(state)?'fixture-attempt-'+id:null}),id);
  if(state==='SENT')f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('fixture-submitted-'+id,id,'submitted',JSON.stringify({publicationKey:'synthetic-'+id,packageId:id,channelId:c.id,accountId:c.publishingAccountId,serial:c.deviceId,shopId:'1',itemId:job.product.itemId,attemptId:'fixture-attempt-'+id,status:'SENT',sentAt:received,evidence:['synthetic-ui-only']}));ids.push(id);
 }
 q.setUploadOrder(1,{batchSize:5});
 for(const d of q.devices()){const current=d.value.serial==='REDMI_DEMO'?'channel-01':'channel-04';f.store.db.prepare('UPDATE android_device_state SET json=? WHERE serial=?').run(JSON.stringify({...q.deviceState(d.value.serial),currentChannel:current,rotationDate:batch.localDate,uploadOrderRevision:2,uploadTurnId:'synthetic-turn-'+d.value.serial,completedInTurn:d.value.serial==='REDMI_DEMO'?3:1,nextEligibleAt:new Date(Date.now()+300000).toISOString()}),d.value.serial);}
 const api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:[origin],commands:{scan:()=>{throw Error('Preview cannot scan');},pause:()=>'',resume:()=>''}});
 return {...f,api,token,ids,q,close:async()=>{await api.close();f.close();}};
}
