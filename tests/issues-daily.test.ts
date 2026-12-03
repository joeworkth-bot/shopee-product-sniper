import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {closedHeldJobSql,issueHistory} from '../src/core/important-issues.js';
import {dailyIssues,issueDay} from '../ui/src/content/issues-model.js';
import type {ActionableIssue} from '../src/core/workspace-summary.js';
const issue=(id:string,at?:string):ActionableIssue=>({id,title:id,reason:'fixture',href:'#issues',...(at?{production:{at}}:{})});
test('daily issues use Bangkok instant not batch date and never hide unknown or outside unresolved work',()=>{
 const a=issue('a','2026-10-24T16:59:59Z'),b={...issue('b','2026-10-24T17:00:00Z'),production:{at:'2026-10-24T17:00:00Z',batchDate:'2026-10-22'}},unknown=issue('c');
 assert.equal(issueDay(a),'2026-10-24');assert.equal(issueDay(b),'2026-10-25');assert.equal(issueDay(unknown),null);assert.equal(issueDay(issue('d','bad')),null);
 assert.deepEqual(dailyIssues([a,b,unknown],'2026-10-25'),{current:[b],outside:[a,unknown]});assert.deepEqual(dailyIssues([a,b,unknown],'all'),{current:[a,b,unknown],outside:[]});
});
test('retained history is bounded read-only and acknowledgment never claims resolution',()=>{
 const f=contentFixture();try{f.contentDb.exec('CREATE TABLE IF NOT EXISTS android_notices(id TEXT PRIMARY KEY,json TEXT NOT NULL)');for(let i=0;i<55;i++)f.contentDb.prepare('INSERT INTO android_notices VALUES(?,?)').run('n'+String(i).padStart(2,'0'),JSON.stringify({at:'2026-10-24T17:00:00Z',message:'เหตุเดิม',kind:'action',acknowledged:true}));
 f.contentDb.prepare('INSERT INTO android_notices VALUES(?,?)').run('open',JSON.stringify({at:'2026-10-24T17:00:00Z',message:'ยังไม่รับทราบ',kind:'action',acknowledged:false}));
 const before=f.contentDb.prepare('SELECT total_changes() n').get();const one=issueHistory(f.store,{day:'2026-10-25'});assert.equal(one.items.length,25);assert(one.nextCursor);assert(one.items.every(i=>i.outcome==='acknowledged'&&i.closedAt===null));const two=issueHistory(f.store,{day:'2026-10-25',cursor:one.nextCursor});assert.equal(two.items.length,25);assert(!two.items.some(i=>one.items.some(p=>p.id===i.id)));assert.equal(issueHistory(f.store,{day:'2026-10-24'}).items.length,0);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 assert.throws(()=>issueHistory(f.store,{day:'2026-02-30'}));assert.throws(()=>issueHistory(f.store,{limit:51}));assert.throws(()=>issueHistory(f.store,{cursor:'bad'}));assert.throws(()=>issueHistory(f.store,{day:'all',cursor:one.nextCursor}));
 }finally{f.close();}
});
test('only explicitly closed production incidents appear in history, never a vanished active problem',()=>{
 const f=contentFixture();try{f.contentDb.exec('CREATE TABLE IF NOT EXISTS android_notices(id TEXT PRIMARY KEY,json TEXT NOT NULL)');const issue={jobId:'original',at:'2026-10-24T23:00:00+07:00',resolvedAt:'2026-10-25T01:00:00+07:00',productTitle:'สินค้าเดิม',channelName:'ช่องเดิม',reason:'เหตุเดิม',batchDate:'2026-10-20',retriesUsed:1,maxRetries:1};f.store.cache('production-recovery:chain:closed',{issue});f.store.cache('production-recovery:chain:open',{issue:{...issue,jobId:'open',resolvedAt:null}});const rows=issueHistory(f.store,{day:'2026-10-24',category:'content',search:'ช่องเดิม'}).items;assert.equal(rows.length,1);assert.equal(rows[0]!.outcome,'closed');assert.equal(rows[0]!.closedAt,issue.resolvedAt);assert.equal(rows[0]!.production?.batchDate,'2026-10-20');assert.equal(issueHistory(f.store,{day:'2026-10-25'}).items.length,0,'history date means original event/status date, not closing or production date');}finally{f.close();}
});
test('history reads only the indexed recovery key range, never unrelated rich cache JSON',()=>{
 const f=contentFixture();try{f.contentDb.exec('CREATE TABLE IF NOT EXISTS android_notices(id TEXT PRIMARY KEY,json TEXT NOT NULL)');f.contentDb.prepare('INSERT INTO meta_cache(key,json) VALUES(?,?)').run('unrelated-rich-provider-cache','not-json');assert.deepEqual(issueHistory(f.store,{}),{items:[],nextCursor:null});const plan=f.contentDb.prepare("EXPLAIN QUERY PLAN SELECT json FROM meta_cache WHERE key>='production-recovery:chain:' AND key<'production-recovery:chain;' AND json_extract(json,'$.issue.resolvedAt') IS NOT NULL").all() as {detail:string}[];assert(plan.some(r=>r.detail.includes('SEARCH meta_cache USING INDEX')));}finally{f.close();}
});
test('operator-closed and rolled-over held jobs become history without hiding unproven holds',()=>{
 const f=contentFixture();try{
  f.contentDb.exec('CREATE TABLE IF NOT EXISTS android_notices(id TEXT PRIMARY KEY,json TEXT NOT NULL)');
  const [closed,moved,unproven,successor]=f.service.createBatch('issue-audited-close').jobs;assert.ok(closed&&moved&&unproven&&successor);
  for(const j of [closed,moved,unproven]){
   j.state=j===closed?'FAILED':j===moved?'CANCELLED':'BLOCKED';j.error='เก็บหลักฐานเดิม';f.service.saveJob(j);
   f.store.cache('production-recovery:job:'+j.id,j.id);
   f.store.cache('production-recovery:chain:'+j.id,{state:'cancelled',activeJobId:j.id,holdReason:'unknown',issue:null});
  }
  const closedAt='2026-10-27T17:02:29.504Z';
  f.store.cache('permanent-failure:'+closed.channelId+':'+closed.product.shopId+':'+closed.product.itemId,{jobId:closed.id,source:'production',previousChainState:'active',at:closedAt});
  f.contentDb.prepare("UPDATE jobs SET json=json_set(json,'$.updatedAt',?) WHERE id=?").run('2026-10-29T12:00:00Z',closed.id);
  f.contentDb.prepare('UPDATE jobs SET channel_id=?,product_id=?,revision=2 WHERE id=?').run(moved.channelId,moved.product.shopId+':'+moved.product.itemId,successor.id);
  f.store.cache('production-rollover:job:'+moved.id,{date:'2026-10-28',newJobId:successor.id,original:{id:moved.id}});
  f.store.cache('production-recovery:chain:orphan',{state:'cancelled',activeJobId:closed.id,holdReason:'unknown',issue:null});
  const isClosed=f.contentDb.prepare('SELECT '+closedHeldJobSql('j')+' closed FROM jobs j WHERE j.id=?');
  assert.deepEqual([closed,moved,unproven].map(j=>(isClosed.get(j.id) as {closed:number}).closed),[1,1,0]);
  const before=f.contentDb.prepare('SELECT total_changes() n').get();const history=issueHistory(f.store,{category:'content',limit:50}).items;
  assert(history.some(x=>x.id==='job:'+closed.id&&x.outcome==='closed'&&x.closure==='operator'));assert(history.some(x=>x.id==='job:'+moved.id&&x.outcome==='closed'&&x.closure==='rollover'));
  assert.equal(history.filter(x=>x.id==='job:'+closed.id).length,1,'orphan chain cannot duplicate history');assert.equal(history.find(x=>x.id==='job:'+closed.id)?.closedAt,closedAt);assert.equal(history.find(x=>x.id==='job:'+moved.id)?.closedAt,null,'unknown rollover timestamp is never invented');
  assert.equal(history.find(x=>x.id==='job:'+moved.id)?.production?.channelName,moved.channel.name,'known metadata survives unknown closure time');
  assert(issueHistory(f.store,{day:'2026-10-28',category:'content',limit:50}).items.some(x=>x.id==='job:'+closed.id),'closure date uses Bangkok time');
  assert(!history.some(x=>x.id==='job:'+unproven.id));assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
  f.store.cache('production-recovery:chain:'+closed.id,{state:'cancelled',activeJobId:unproven.id,holdReason:'unknown',issue:null});assert.equal((isClosed.get(closed.id) as {closed:number}).closed,0,'another active chain member is not proof');
  f.store.cache('production-recovery:chain:'+closed.id,{state:'cancelled',activeJobId:closed.id,holdReason:'unknown',issue:{resolvedAt:null}});assert.equal((isClosed.get(closed.id) as {closed:number}).closed,0,'unresolved failure issue remains active');
  f.store.cache('production-recovery:chain:'+closed.id,{state:'active',activeJobId:closed.id,holdReason:'unknown',issue:null});assert.equal((isClosed.get(closed.id) as {closed:number}).closed,0,'active unknown hold is never archived');
  f.store.cache('production-rollover:2026-10-28',{at:closedAt,result:[{oldId:moved.id,newId:successor.id}]});assert.equal(issueHistory(f.store,{day:'2026-10-28',category:'content'}).items.find(x=>x.id==='job:'+moved.id)?.closedAt,closedAt);
  f.contentDb.prepare('UPDATE jobs SET channel_id=? WHERE id=?').run('other-channel',successor.id);assert.equal((isClosed.get(moved.id) as {closed:number}).closed,0,'conflicting successor must remain visible');
  f.contentDb.prepare('DELETE FROM jobs WHERE id=?').run(successor.id);assert.equal((isClosed.get(moved.id) as {closed:number}).closed,1,'durable day audit preserves closure without successor row');
  f.store.cache('production-rollover:job:'+moved.id,{date:'2026-10-28',newJobId:moved.id,original:{id:moved.id}});assert.equal((isClosed.get(moved.id) as {closed:number}).closed,0,'self-mapping is not a rollover');
  f.store.cache('production-rollover:job:'+moved.id,{newJobId:'missing',original:{id:moved.id}});assert.equal((isClosed.get(moved.id) as {closed:number}).closed,0,'missing successor is never presumed closed');
 }finally{f.close();}
});
