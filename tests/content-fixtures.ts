import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories,type ObservationRecord } from '../src/storage/repositories.js';
import { createSelectionService } from '../src/core/selection-service.js';
import { ContentStore,openContentDatabase } from '../src/content/database.js';
import { ContentService } from '../src/content/service.js';
import type { ContentJob } from '../src/content/contracts.js';
import { saveImage } from '../src/content/media.js';
import { seedPlan,DEFAULT_INFERENCE } from '../src/content/creative-plan.js';
import { compilePlan } from '../src/content/compiler.js';
import { productBinding,type Grounding } from '../src/content/grounding.js';
import { copyReviewHash } from '../src/content/copy-review.js';
export function fixtureProduct(repos:ReturnType<typeof createRepositories>,id:string,at=new Date().toISOString()):ObservationRecord {
  const o:ObservationRecord={observationId:`r-${id}`,roundId:'r',storeKey:'s',shopId:'1',itemId:id,title:`Product ${id}`,imageUrl:null,productUrl:`https://shopee.co.th/product/1/${id}`,observedAt:at,postedAt:at,
    price:null,rating:null,salesValue:null,salesRaw:null,salesPrecision:'unknown',salesMetric:'displayed',salesSource:'dom',extraComm:true,identityEvidence:'configured-shop',adapterVersion:'v4',pageIndex:0,cardText:'product',badge:'ExtraCOMM',evidenceSource:'react',rawCtime:1,historicalSold:null,periodSold:null,dateStatus:'valid',dateSource:'react',dateCandidates:[],dateIncomplete:false};repos.observations.insert(o);return o;
}
export function fixtureSource(repos:ReturnType<typeof createRepositories>,count=20,at=new Date().toISOString()):void {
  repos.stores.create({key:'s',name:'Store',url:'https://shopee.co.th/shop',shopId:'1',limit:100,traits:[]});
  repos.rounds.create({roundId:'r',slot:'fixture',purpose:'normal',status:'complete',startedAt:at,finishedAt:at,configHash:null,candidateId:null,sourceHash:null,buildHash:null,policyHash:null,accountRef:null,profileRef:null,sessionEpoch:null});
  for(let i=1;i<=count;i++)fixtureProduct(repos,String(i),at);
}
export function contentFixture(){const root=mkdtempSync(join(tmpdir(),'sniper-content-')),db=openDatabase(':memory:'),repos=createRepositories(db);fixtureSource(repos);const selection=createSelectionService(db,repos);selection.refresh();const contentDb=openContentDatabase(root),store=new ContentStore(contentDb),service=new ContentService(root,store,repos,selection);return {root,db,repos,selection,contentDb,store,service,close(){contentDb.close();db.close();assert.ok(root.startsWith(join(tmpdir(),'sniper-content-')));rmSync(root,{recursive:true,force:true});}};}

// Synthetic provenance for fault tests only; never used as live Meta evidence.
export const fixturePng=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082','hex');
export async function fixtureCopy(f:ReturnType<typeof contentFixture>,job:ContentJob,approve=true):Promise<ContentJob>{
  // Explicit legacy semantic fixture, retained to exercise old snapshot/recovery compatibility.
  delete job.promptTemplates;delete job.promptDraft;
  const image=await saveImage(f.root,f.store,fixturePng,'product'),presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
  job.product.productAssetId=image.id;job.channel.presenterAssetId=presenter.id;
  const analysis={spokenName:'รองเท้า',observations:[{id:'visual-1',text:'มีรองเท้าในภาพ'}],titleLabels:[],unknowns:['ไม่ทราบวัสดุ'],conflicts:[]};
  job.analysis={data:analysis,requestId:'fixture-analysis',imageSha256:image.sha256};
  const semantic=seedPlan(job.product,job.channel),index=Number(job.channelId.slice(-2))-1;
  for(const segment of semantic.segments)segment.dialogue.forEach((unit,i)=>{unit.intent=i===segment.dialogue.length-1&&semantic.creative.cta!=='none'?'cta':i===0&&segment.index===1?'hook':'detail';});
  if(semantic.segments[0]!.dialogue[0])semantic.segments[0]!.dialogue[0]!.text=['มาดูดีไซน์คู่นี้กัน','ดีไซน์นี้น่าสนใจ','ลองดูรายละเอียดกัน'][index]!;
  semantic.social.caption.text='ดูดีไซน์รองเท้า ช่อง '+(index+1);
  const grounding:Grounding={version:2,provider:'meta',binding:productBinding(job.product,job.channel,image.sha256),analysis,analysisRequestId:'fixture-analysis',requestId:'fixture-copy',model:null,usage:{inputTokens:null,outputTokens:null,costMicros:null},review:{state:'pending',hash:null,at:null}};
  job.plan=compilePlan(semantic,job.product,job.channel,'fixture-meta',{attempts:1,failures:[],fallback:false,inference:DEFAULT_INFERENCE},grounding);
  job.state='DRAFT';job.stage='image';job.planLocked=false;f.service.saveJob(job);
  if(approve){const approved=f.service.approveCopy(job.id,copyReviewHash(job.plan),{image:true,claims:true,config:true});Object.assign(job,approved);return approved;}
  return f.service.getJob(job.id);
}
