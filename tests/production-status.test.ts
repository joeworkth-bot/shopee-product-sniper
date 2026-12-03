import test from 'node:test';
import assert from 'node:assert/strict';
import {productionPublicStatus,productionStatusLabels,productionStatusFilterMatches,releasedProductionJobSql} from '../src/content/production-status.js';
import {contentFixture} from './content-fixtures.js';
import Database from 'better-sqlite3';
import {join} from 'node:path';
import {openContentDatabase} from '../src/content/database.js';

test('shared released proof uses scalar indexes without hydrating job payloads and retains every evidence guard',()=>{
 const f=contentFixture(),j=f.service.createBatch('released-proof-read').jobs[0]!,sha='a'.repeat(64);let reads=0,db:Database.Database|undefined;
 try{
  j.state='APPROVED';j.videoAssetId='proof-video';j.technical={technicalPass:true,sha256:sha};j.plan.videoPrompt='large snapshot '.repeat(10000);f.store.putJob(j);
  f.store.putAsset({id:'proof-video',jobId:j.id,role:'video',mime:'video/mp4',path:'fixture',bytes:1,sha256:sha});
  const pkg={jobId:j.id,revision:j.revision,channelId:j.channelId,product:{shopId:j.product.shopId,itemId:j.product.itemId},video:{sha256:sha},release:{kind:'automatic'},status:'READY'};
  f.contentDb.prepare('INSERT INTO packages VALUES(?,?,?)').run('proof-package',j.id,JSON.stringify(pkg));
  db=openContentDatabase(f.root);
  db.function('proof_payload_read',(json:unknown)=>{reads++;return String(json);});
  const query=db.prepare(`SELECT ${releasedProductionJobSql('candidate')} released FROM (SELECT id,revision,channel_id,product_id,proof_payload_read(json) json FROM jobs) candidate WHERE candidate.id=?`);
  assert.deepEqual(query.get(j.id),{released:1});assert.equal(reads,0,'Shared proof must not hydrate the full frozen job snapshot');
  const canonical=`SELECT ${releasedProductionJobSql('j')} FROM jobs j WHERE id=?`,code=db.prepare('EXPLAIN '+canonical).all(j.id) as Array<{opcode:string;p1:number;p2:number}>,root=(db.prepare("SELECT rootpage FROM sqlite_master WHERE name='jobs'").get() as {rootpage:number}).rootpage,cursors=new Set(code.filter(op=>op.opcode==='OpenRead'&&op.p2===root).map(op=>op.p1));
  assert.equal(code.filter(op=>op.opcode==='Column'&&cursors.has(op.p1)&&op.p2===6).length,0,'SQLite must read scalar evidence from its covering index, not jobs.json');
  for(const alias of ['j','candidate','release_job','released_package','released_asset','j_release_proof'])assert.deepEqual(db.prepare(`SELECT ${releasedProductionJobSql(alias)} released FROM jobs ${alias} WHERE ${alias}.id=?`).get(j.id),{released:1},alias);
  db.exec('SAVEPOINT no_package');try{db.prepare('DELETE FROM packages WHERE job_id=?').run(j.id);reads=0;assert.deepEqual(query.get(j.id),{released:0});assert.equal(reads,0,'A job with no package must not hydrate its large release proof');}finally{db.exec('ROLLBACK TO no_package; RELEASE no_package');}
  const changes:[string,string,unknown][]=[['packages','$.jobId','other'],['packages','$.revision',j.revision+1],['packages','$.channelId','other'],['packages','$.product.shopId','other'],['packages','$.product.itemId','other'],['packages','$.release.kind','unknown'],['packages','$.status','FAILED'],['packages','$.video.sha256','wrong'],['assets','$.role','product'],['assets','$.mime','image/png'],['assets','$.jobId','other'],['assets','$.sha256','wrong'],['jobs','$.technical.technicalPass',0],['jobs','$.technical.sha256','wrong'],['jobs','$.videoAssetId','missing']];
  for(const [table,path,value] of changes){db.exec('SAVEPOINT proof_case');try{const id=table==='jobs'?j.id:table==='assets'?'proof-video':'proof-package';db.prepare(`UPDATE ${table} SET json=json_set(json,?,?) WHERE id=?`).run(path,value,id);reads=0;assert.deepEqual(query.get(j.id),{released:0},table+path);if(table==='packages'&&path!=='$.video.sha256')assert.equal(reads,0,'Reject unqualified package before reading job proof');}finally{db.exec('ROLLBACK TO proof_case; RELEASE proof_case');}}
  for(const path of ['$.videoAssetId','$.technical.technicalPass','$.technical.sha256'])for(const remove of [false,true]){db.exec('SAVEPOINT proof_null');try{db.prepare(remove?'UPDATE jobs SET json=json_remove(json,?) WHERE id=?':'UPDATE jobs SET json=json_set(json,?,NULL) WHERE id=?').run(path,j.id);assert.deepEqual(query.get(j.id),{released:0},path+(remove?'missing':'null'));}finally{db.exec('ROLLBACK TO proof_null; RELEASE proof_null');}}
  for(const [value,expected] of [["'true'",0],["'1'",0],['true',1],['1.0',1],['false',0]] as const){db.exec('SAVEPOINT proof_type');try{db.prepare(`UPDATE jobs SET json=json_set(json,'$.technical.technicalPass',json(?)) WHERE id=?`).run(value.startsWith("'")?JSON.stringify(value.slice(1,-1)):value,j.id);assert.deepEqual(query.get(j.id),{released:expected},'technicalPass type '+value);}finally{db.exec('ROLLBACK TO proof_type; RELEASE proof_type');}}
  db.prepare("UPDATE packages SET json=json_set(json,'$.status','SUPERSEDED','$.release.kind','human')").run();assert.deepEqual(query.get(j.id),{released:1});
  db.exec('DROP INDEX content_job_read_evidence');
  const readonly=new Database(join(f.root,'state','content.sqlite'),{readonly:true,fileMustExist:true});try{assert.deepEqual(readonly.prepare(`SELECT ${releasedProductionJobSql('j')} released FROM jobs j WHERE id=?`).get(j.id),{released:1},'Older read-only snapshots without the derived index retain identical proof');}finally{readonly.close();}
  assert.throws(()=>releasedProductionJobSql('unsafe; DROP TABLE jobs'));
 }finally{db?.close();f.close();}
});

test('content read-index preparation rejects a conflicting definition without rewriting job evidence',()=>{
 const f=contentFixture();try{const before=f.contentDb.prepare('SELECT * FROM jobs ORDER BY id').all();f.contentDb.exec('DROP INDEX IF EXISTS content_job_read_evidence; CREATE INDEX content_job_read_evidence ON jobs(id)');assert.throws(()=>{const reopened=openContentDatabase(f.root);reopened.close();},/Content read evidence index definition mismatch/);assert.deepEqual(f.contentDb.prepare('SELECT * FROM jobs ORDER BY id').all(),before);}finally{f.close();}
});

test('generic needs-action filter includes exhausted failures while explicit failure filter stays exact',()=>{
 assert.equal(productionStatusFilterMatches('FAILED','ACTION_REQUIRED'),true);
 assert.equal(productionStatusFilterMatches('ATTENTION','action_required'),true);
 assert.equal(productionStatusFilterMatches('FAILED','ATTENTION'),false);
 assert.equal(productionStatusFilterMatches('ATTENTION','attention'),true);
 assert.equal(productionStatusFilterMatches('ATTENTION','FAILED'),false);
 assert.equal(productionStatusFilterMatches('WAITING_META','ATTENTION'),false);
 assert.equal(productionStatusFilterMatches('CHECKING','ATTENTION'),false);
 assert.equal(productionStatusFilterMatches('CANCELLED','ATTENTION'),false);
 assert.equal(productionStatusFilterMatches('WAITING_META','ACTION_REQUIRED'),false);
 assert.equal(productionStatusFilterMatches('CANCELLED','ACTION_REQUIRED'),false);
});
test('exhausted production failure is distinct from an uncertain original request',()=>{
 assert.equal(productionPublicStatus({state:'NEEDS_FIX',error:'Meta ตอบเสร็จแล้วแต่ไม่มีวิดีโอในคำตอบ'},{failureFinal:true}),'FAILED');
 assert.equal(productionStatusLabels.FAILED,'ผลิตล้มเหลว');
 assert.equal(productionPublicStatus({state:'DEFERRED',error:'ยังไม่พบวิดีโอ'}),'ATTENTION');
 assert.equal(productionPublicStatus({state:'NEEDS_FIX'},{retryPending:true,activeClaim:true}),'PRODUCING');
 assert.equal(productionPublicStatus({state:'FAILED',error:'Phone layout unknown or ambiguous'},{released:true}),'SENT_TO_LIBRARY');
 assert.equal(productionPublicStatus({state:'CANCELLED',error:'Phone layout unknown or ambiguous'},{released:true}),'SENT_TO_LIBRARY');
 assert.equal(productionPublicStatus({state:'FAILED',error:'Meta broker stopped'},{released:false}),'FAILED');
 assert.equal(productionPublicStatus({state:'FAILED',error:'Meta broker stopped'},{released:true,failureFinal:true}),'FAILED');
});
