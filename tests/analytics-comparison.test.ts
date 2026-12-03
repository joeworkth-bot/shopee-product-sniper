import {AnalyticsExports} from '../src/analytics/exports.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {sampleHealth} from '../src/analytics/health.js';
import {AnalyticsService} from '../src/analytics/service.js';

test('comparison uses identical observed offsets and percentage points with same elapsed Bangkok cutoff',()=>{
 const f=contentFixture();try{
  for(const [at,ready] of [['2026-10-19T17:00:00.000Z',true],['2026-10-19T17:01:00.000Z',true],['2026-10-19T17:02:00.000Z',false],['2026-10-20T17:00:00.000Z',true],['2026-10-20T17:01:00.000Z',true],['2026-10-20T17:02:00.000Z',true]] as const)sampleHealth(f.store.db,f.db,ready,at);
  const before=f.store.db.prepare('SELECT total_changes() n').get(),r=new AnalyticsService(f.db,f.store.db,()=>new Date('2026-10-20T17:02:00.000Z')).system({period:'today'}).comparison;
  assert.equal(r.available,true);assert.equal(r.currentStart,'2026-10-20T17:00:00.000Z');assert.equal(r.priorEnd,'2026-10-19T17:02:00.000Z');assert.equal(r.matchedMinutes,2);assert.equal(r.commonCoveragePercent,100);
  assert.deepEqual(r.rows.filter(row=>row.available).map(row=>[row.id,row.current,row.prior,row.difference,row.changePercent]),[['content-ready-minutes',2,1,1,100],['content-ready-rate',100,50,50,null]]);
  assert.equal(r.rows.find(row=>row.id==='U01')!.available,false);
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('comparison excludes gaps, malformed and legacy samples and has no infinite prior-zero growth',()=>{
 const f=contentFixture();try{
  for(const [at,ready] of [['2026-10-19T17:00:00.000Z',false],['2026-10-19T17:01:00.000Z',false],['2026-10-20T17:00:00.000Z',true],['2026-10-20T17:01:00.000Z',true]] as const)sampleHealth(f.store.db,f.db,ready,at);
  const service=new AnalyticsService(f.db,f.store.db,()=>new Date('2026-10-20T17:10:00.000Z'));let r=service.system({period:'today'}).comparison;
  assert.equal(r.matchedMinutes,1);assert.equal(r.commonCoveragePercent,10);assert.equal(r.rows.find(v=>v.id==='content-ready-minutes')!.changePercent,null);assert.match(r.rows.find(v=>v.id==='content-ready-minutes')!.reason,/ไม่มีฐานเปรียบเทียบ/);assert.equal(r.rows.find(v=>v.id==='content-ready-rate')!.difference,100);
  const at='2026-10-20T17:00:30.000Z';f.store.db.prepare('INSERT INTO analytics_health_samples VALUES(?,?,?)').run(at,at,'{broken');r=service.system({period:'today'}).comparison;assert.equal(r.available,false);assert.equal(r.matchedMinutes,null);
  assert.equal(service.system({period:'all'}).comparison.priorEnd,null);assert.equal(service.system({period:'all'}).comparison.available,false);
 }finally{f.close();}
});

test('historical range shifts exact calendar duration and old unversioned samples remain incompatible',()=>{
 const f=contentFixture();try{
  const service=new AnalyticsService(f.db,f.store.db,()=>new Date('2026-10-21T03:00:00.000Z')),r=service.system({period:'custom',from:'2026-10-19',to:'2026-10-20'}).comparison;
  assert.equal(r.currentStart,'2026-10-18T17:00:00.000Z');assert.equal(r.currentEnd,'2026-10-20T17:00:00.000Z');assert.equal(r.priorStart,'2026-10-16T17:00:00.000Z');assert.equal(r.priorEnd,'2026-10-18T17:00:00.000Z');
  for(const at of ['2026-10-19T17:00:00.000Z','2026-10-19T17:01:00.000Z','2026-10-20T17:00:00.000Z','2026-10-20T17:01:00.000Z'])f.store.db.prepare('INSERT INTO analytics_health_samples VALUES(?,?,?)').run(at,at,JSON.stringify({at,contentReady:true,scanEnabled:true,productionEnabled:true,uploadEnabled:true}));
  const old=service.system({period:'today'}).comparison;assert.equal(old.available,false);assert.equal(old.matchedMinutes,null);assert.equal(old.invalidSamples,4);
 }finally{f.close();}
});

test('prepared system comparison CSV and print sections freeze the exact matched population',async()=>{
 const f=contentFixture();try{
  for(const at of ['2026-10-19T17:00:00.000Z','2026-10-19T17:01:00.000Z','2026-10-20T17:00:00.000Z','2026-10-20T17:01:00.000Z'])sampleHealth(f.store.db,f.db,true,at);
  const exports=new AnalyticsExports(f.db,f.store.db,()=>new Date('2026-10-20T17:01:00.000Z')),p=exports.prepare('system',{period:'today'});
  const row=p.sections.find(s=>s.title==='ผลเทียบช่วงก่อน')!.rows.find(r=>r[0]==='content-ready-rate')!;assert.deepEqual(row.slice(4,9),[100,100,0,'จุดเปอร์เซ็นต์',null]);
  const read=async()=>{let result='';for await(const chunk of exports.stream(p.id))result+=chunk;return result;};const csv=await read();assert.match(csv,/content-ready-rate/);assert.match(csv,/จุดเปอร์เซ็นต์/);
  sampleHealth(f.store.db,f.db,false,'2026-10-20T17:02:00.000Z');assert.equal(await read(),csv);
 }finally{f.close();}
});


test('only intersecting offsets enter either denominator, not the two separate observed totals',()=>{
 const f=contentFixture();try{
  sampleHealth(f.store.db,f.db,true,'2026-10-20T17:00:00.000Z');sampleHealth(f.store.db,f.db,true,'2026-10-20T17:01:00.000Z');sampleHealth(f.store.db,f.db,false,'2026-10-19T17:00:30.000Z');sampleHealth(f.store.db,f.db,false,'2026-10-19T17:01:30.000Z');
  const r=new AnalyticsService(f.db,f.store.db,()=>new Date('2026-10-20T17:01:30.000Z')).system({period:'today'}).comparison;
  assert.equal(r.matchedMinutes,.5);assert.equal(r.segments[0]!.currentStart,'2026-10-20T17:00:30.000Z');assert.equal(r.segments[0]!.priorEnd,'2026-10-19T17:01:00.000Z');assert.equal(r.rows.find(v=>v.id==='content-ready-minutes')!.current,.5);assert.equal(r.rows.find(v=>v.id==='content-ready-rate')!.difference,100);
 }finally{f.close();}
});
