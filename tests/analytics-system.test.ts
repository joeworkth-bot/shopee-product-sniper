import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {sampleHealth} from '../src/analytics/health.js';
import {AnalyticsService} from '../src/analytics/service.js';
test('observed availability excludes gaps and separates content readiness; report reads never create samples',()=>{
 const f=contentFixture();try{
  const times=['2026-10-19T01:00:00.000Z','2026-10-19T01:01:00.000Z','2026-10-19T01:10:00.000Z','2026-10-19T01:11:00.000Z'];for(const [i,at] of times.entries())sampleHealth(f.contentDb,f.db,i<2,at);sampleHealth(f.contentDb,f.db,false,times[3]);
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-19T01:12:00.000Z')),before=f.contentDb.prepare('SELECT total_changes() n').get(),report=service.system({period:'all'});
  assert.equal(report.available,true);assert.equal(report.observedMinutes,2);assert.equal(report.contentReadyMinutes,1);assert.equal(report.contentUnreadyMinutes,1);assert.equal(report.unobservedMinutes,10);assert.equal(report.contentReadyRate,50);assert.equal(report.observationCoverage,2/12*100);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

import {createHash} from 'node:crypto';
import {appendAnalyticsEvent} from '../src/analytics/events.js';
test('applied safety intervals union within scope, clip old openings and keep parallel phones separate',()=>{
 const f=contentFixture();try{
  f.contentDb.prepare('UPDATE analytics_capture SET started_at=?').run('2026-10-19T00:00:00.000Z');
  const stop=(id:string,start:string,end?:string)=>{appendAnalyticsEvent(f.contentDb,id,'production.stop_applied','production',null,id,{actor:'automatic'},start);if(end)appendAnalyticsEvent(f.contentDb,id,'production.stop_cleared','production',null,id,{},end);};
  const hold=(id:string,serial:string,start:string,end?:string)=>{appendAnalyticsEvent(f.contentDb,id,'upload.hold_applied','upload',null,serial,{serial,actor:'automatic'},start);if(end){const open=createHash('sha256').update('upload.hold_applied:'+id).digest('hex');appendAnalyticsEvent(f.contentDb,open,'upload.hold_cleared','upload',null,serial,{serial},end);}};
  stop('old','2026-10-19T16:00:00.000Z','2026-10-19T18:00:00.000Z');stop('overlap','2026-10-19T17:30:00.000Z','2026-10-19T19:00:00.000Z');
  hold('a1','phone-a','2026-10-19T18:00:00.000Z','2026-10-19T20:00:00.000Z');hold('a2','phone-a','2026-10-19T19:00:00.000Z','2026-10-19T22:00:00.000Z');hold('b','phone-b','2026-10-19T18:30:00.000Z','2026-10-19T21:00:00.000Z');hold('c','phone-c','2026-10-19T18:00:00.000Z','2026-10-20T04:00:00.000Z');
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),r=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-20T03:00:00.000Z')).system({period:'today'}).safety;
  assert.equal(r.available,true);assert.equal(r.windowStart,'2026-10-19T17:00:00.000Z');assert.equal(r.windowEnd,'2026-10-20T03:00:00.000Z');assert.equal(r.capturedOpenings,6);assert.equal(r.groups.length,4);
  assert.equal(r.groups.find(g=>g.scope==='production')!.minutes,120);assert.equal(r.groups.find(g=>g.serial==='phone-a')!.minutes,240);assert.equal(r.groups.find(g=>g.serial==='phone-b')!.minutes,150);assert.equal(r.groups.find(g=>g.serial==='phone-c')!.minutes,540);assert.equal(r.details.find(i=>i.serial==='phone-c')!.open,true);const previous=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-20T03:00:00.000Z')).system({period:'yesterday'}).safety;assert.equal(previous.groups[0]!.minutes,60);assert.equal(previous.details[0]!.open,false,'close after selected day is still observed before asOf');assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

test('stop report rejects invalid endpoints, pairs repeated holds by durable opening ID, and reports absent source as unknown',()=>{
 const f=contentFixture();try{
  f.contentDb.prepare('UPDATE analytics_capture SET started_at=?').run('2026-10-20T00:00:00.000Z');
  appendAnalyticsEvent(f.contentDb,'first','upload.hold_applied','upload',null,'same-phone',{},'2026-10-20T00:00:00.000Z');
  appendAnalyticsEvent(f.contentDb,'second','upload.hold_applied','upload',null,'same-phone',{},'2026-10-20T01:00:00.000Z');
  const second=createHash('sha256').update('upload.hold_applied:second').digest('hex');
  appendAnalyticsEvent(f.contentDb,second,'upload.hold_cleared','upload',null,'same-phone',{},'2026-10-20T02:00:00.000Z');
  appendAnalyticsEvent(f.contentDb,'bad','production.stop_applied','production',null,'bad',{},'2026-10-20T01:00:00.000Z');
  appendAnalyticsEvent(f.contentDb,'bad','production.stop_cleared','production',null,'bad',{},'2026-10-20T00:59:00.000Z');
  appendAnalyticsEvent(f.contentDb,'date','production.stop_applied','production',null,'date',{},'2026-02-30T01:00:00.000Z');
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-20T03:00:00.000Z')),r=service.system({period:'today'}).safety;
  assert.equal(r.available,true);assert.equal(r.preCaptureMinutes,420);assert.equal(r.invalidIntervals,2);assert.equal(r.groups.length,1);assert.equal(r.groups[0]!.minutes,180);assert.equal(r.groups[0]!.unknownMinutes,180);assert.equal(r.groups[0]!.openIntervals,1);assert.equal(r.details.find(i=>i.start==='2026-10-20T01:00:00.000Z')!.minutes,60);
  f.contentDb.exec('DROP TABLE analytics_events');const missing=service.system({period:'today'}).safety;assert.equal(missing.available,false);assert.equal(missing.capturedOpenings,null);assert.deepEqual(missing.groups,[]);
 }finally{f.close();}
});

test('known empty stop history is distinct from unavailable and ended-before-window intervals',()=>{
 const f=contentFixture();try{
  f.contentDb.prepare('UPDATE analytics_capture SET started_at=?').run('2026-10-19T00:00:00.000Z');
  appendAnalyticsEvent(f.contentDb,'ended','production.stop_applied','production',null,'ended',{},'2026-10-19T01:00:00.000Z');appendAnalyticsEvent(f.contentDb,'ended','production.stop_cleared','production',null,'ended',{},'2026-10-19T02:00:00.000Z');
  const r=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-20T03:00:00.000Z')).system({period:'today'}).safety;assert.equal(r.available,true);assert.equal(r.capturedOpenings,1);assert.equal(r.invalidIntervals,0);assert.deepEqual(r.groups,[]);assert.equal(r.preCaptureMinutes,0);
 }finally{f.close();}
});

test('stop report bounds distinct scopes and contributor preview independently',()=>{
 const f=contentFixture();try{
  f.contentDb.prepare('UPDATE analytics_capture SET started_at=?').run('2026-10-19T00:00:00.000Z');
  for(let i=0;i<101;i++)appendAnalyticsEvent(f.contentDb,'scope-'+i,'upload.hold_applied','upload',null,'serial-'+i,{serial:'serial-'+i,actor:'automatic'},'2026-10-20T01:00:00.000Z');
  const r=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-20T03:00:00.000Z')).system({period:'today'}).safety;assert.equal(r.groups.length,100);assert.equal(r.groupsTruncated,true);assert.equal(r.details.length,100);assert.equal(r.detailsTruncated,true);assert.equal(r.truncated,false);assert.equal(r.groups[0]!.minutes,120);
 }finally{f.close();}
});
