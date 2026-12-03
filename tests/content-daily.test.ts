import test from 'node:test';
import {bangkokDate} from '../src/core/use-events.js';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng,fixtureProduct} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily,dailyStatus} from '../src/content/daily.js';
import {prepareDirect} from '../src/content/direct.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {ContentStore,openContentDatabase} from '../src/content/database.js';
import {ContentService} from '../src/content/service.js';
import {mkdirSync,writeFileSync,readFileSync,existsSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {sha256} from '../src/content/copy-review.js';
import type {MetaRunner} from '../src/content/meta-runner.js';

export async function configure(f:ReturnType<typeof contentFixture>){const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:presenter.id,publishingAccountId:'account-'+id});}return presenter;}

test('normal partial source admits only committed complete-shop products to production without calling Meta',async()=>{
 const f=contentFixture();try{await configure(f);const at=new Date().toISOString();
 f.db.prepare("UPDATE rounds SET status='partial',candidate_id='c',source_hash='s',build_hash='b',config_hash='cfg',policy_hash='p',account_ref='a',profile_ref='profile',session_epoch='e' WHERE round_id='r'").run();
 f.repos.jobs.create({jobId:'passed-s',roundId:'r',storeKey:'s',status:'complete',scheduledAt:at});f.repos.runtime.saveStoreEnd('passed-s',1,{status:'complete',reason:'end-of-results',count:20,pages:1,runComplete:true});
 f.repos.stores.create({key:'failed-shop',name:'Failed',url:'https://shopee.co.th/failed',shopId:'2',limit:20,traits:[]});f.repos.jobs.create({jobId:'failed-s',roundId:'r',storeKey:'failed-shop',status:'partial',scheduledAt:at,failureReason:'dom-changed'});
 f.repos.settings.set({key:'scan-ledger:failed-s',value:{firstUsed:true,autoUsed:true,manualGrant:0,manualConsumed:0}});
 assert.equal(f.selection.read(at).readiness.state,'partial-ready');
 const batch=startDaily(f.service,'partial-source-production',at,['1:1']);assert.equal(batch.jobs.filter(j=>j.state==='PREPARING').length,3);assert.equal(f.store.requests().length,0);assert.equal(f.repos.rounds.get('r')?.status,'partial');
 f.repos.runtime.setJobStatus('passed-s','partial',at,'dom-changed');assert.throws(()=>startDaily(f.service,'reject-unproven-source',at,['1:2']),/complete/);
 }finally{f.close();}
});
test('manual one-product proof uses the daily snapshot, then full start queues remaining jobs once',async()=>{
 const f=contentFixture();try{await configure(f);const first=startDaily(f.service,'manual-one',new Date().toISOString(),['1:1']);assert.equal(first.jobs.filter(j=>j.state==='PREPARING').length,3);assert.equal(first.jobs.filter(j=>j.state==='DRAFT').length,57);assert.throws(()=>startDaily(f.service,'manual-one',new Date().toISOString(),['1:2']),/conflict/);const full=startDaily(f.service,'full-after-proof');assert.equal(full.jobs.length,60);assert.equal(full.jobs.filter(j=>j.state==='PREPARING').length,60);assert.equal(f.store.runs().length,2);startDaily(f.service,'repeat-full');assert.equal(f.store.runs().length,2);}finally{f.close();}
});
test('daily partial set, once-only event and command, frozen snapshot, durable restart',async()=>{
 const f=contentFixture();try{await configure(f);const daily=f.selection.read(new Date().toISOString());for(const i of daily.items.slice(1))f.repos.dailyItems.removeSelected(i.dailyItemId,'fixture',new Date().toISOString());
 const a=f.selection.arrange('r'),b=f.selection.arrange('r');assert.equal(a.selectionRevisionId,b.selectionRevisionId);
 const batch=startDaily(f.service,'daily-one');assert.equal(batch.jobs.length,3);assert.equal(startDaily(f.service,'daily-one').id,batch.id);assert.equal(startDaily(f.service,'daily-two').id,batch.id);assert.equal(f.store.runs().length,1);
 const c=f.store.channels()[0]!,{id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,name:'Changed'});assert.equal(f.service.getJob(batch.jobs[0]!.id).channel.name,c.name);
 const reopened=openContentDatabase(f.root);try{const service=new ContentService(f.root,new ContentStore(reopened),f.repos,f.selection);service.recoverInterrupted();assert.equal(startDaily(service,'after-restart').id,batch.id);assert.equal(service.getBatch(batch.id).jobs.length,3);}finally{reopened.close();}
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM use_events').get()&&(f.db.prepare('SELECT COUNT(*) n FROM use_events').get() as {n:number}).n,0);
 }finally{f.close();}
});
test('failed or missing today never uses yesterday; zero products is an explicit empty set',()=>{
 const f=contentFixture();try{const tomorrow=new Date(Date.now()+86400000).toISOString();assert.equal(f.selection.arrange('r',tomorrow).status,'missing');assert.throws(()=>startDaily(f.service,'no-yesterday',tomorrow),/รอสแกน/);
 const round=f.repos.rounds.get('r')!;f.repos.rounds.create({...round,roundId:'empty',slot:bangkokDate(tomorrow)+'-00',startedAt:tomorrow,finishedAt:tomorrow});const empty=f.selection.arrange('empty',tomorrow);assert.equal(empty.selectedCount,0);assert.equal(empty.sourceRoundId,'empty');assert.throws(()=>startDaily(f.service,'empty-day',tomorrow),/ไม่มีงาน/);
 }finally{f.close();}
});
test('backlog prevents a second daily production without an age-based scan gate',async()=>{
 const f=contentFixture();try{await configure(f);const batch=startDaily(f.service,'old-day');const tomorrow=new Date(Date.now()+86400000).toISOString(),round=f.repos.rounds.get('r')!;
 f.repos.rounds.create({...round,roundId:'next',slot:bangkokDate(tomorrow)+'-00',startedAt:tomorrow,finishedAt:tomorrow});for(const j of batch.jobs.filter(j=>j.channelId==='channel-01')){const o=f.repos.observations.get(j.product.observationId)!;f.repos.observations.insert({...o,observationId:'next-'+o.itemId,roundId:'next',observedAt:tomorrow});}
 f.selection.arrange('next',tomorrow);assert.equal(dailyStatus(f.service,tomorrow).carriedProducts.length,20);assert.throws(()=>startDaily(f.service,'new-day',tomorrow),/ไม่มีงาน/);
 }finally{f.close();}
});
