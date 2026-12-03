import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {libraryUploadFixture} from './library-upload-fixture.js';

type AndroidRead = {
  devices: unknown[];
  channels: Array<{channel:Record<string,unknown>;ready:boolean;missing:string[]}>;
  queue: Array<{channelId:string;state:string;packageId:string;localDate:string;shopId:string;itemId:string;cleanup:string}>;
  operations: unknown[];
  receipts: unknown[];
  submissions: Array<{channelId?:string}>;
  backlog: unknown[];
  productUsage:Record<string,unknown>;
  submissionCounts?:Record<string,number>;
  channelQueue?:Record<string,{ready:number;verified:number;uncertain:number;active:boolean;verifiedItems:Array<{packageId:string;localDate:string;shopId:string;itemId:string;cleanup:string}>}>;
};

test('Devices read keeps operational evidence while excluding upload history and rich queue bodies',async t=>{
  const f=await libraryUploadFixture('http://127.0.0.1:5481');
  try{
    const headers={authorization:'Bearer '+f.token};
    const fullUrl='/api/v1/content/android',devicesUrl=fullUrl+'?view=devices';
    const writesBefore=(f.store.db.prepare('SELECT total_changes() n').get() as {n:number}).n;
    for(let i=0;i<5;i++){await f.api.inject({url:fullUrl,headers});await f.api.inject({url:devicesUrl,headers});}
    const samples:Record<'full'|'devices',{elapsed:number[];cpuMicros:number[];rssPeak:number;response?:Awaited<ReturnType<typeof f.api.inject>>}>={full:{elapsed:[],cpuMicros:[],rssPeak:process.memoryUsage().rss},devices:{elapsed:[],cpuMicros:[],rssPeak:process.memoryUsage().rss}};
    const measure=async(kind:'full'|'devices',url:string)=>{const started=performance.now(),cpu=process.cpuUsage();samples[kind].response=await f.api.inject({url,headers});samples[kind].elapsed.push(performance.now()-started);const used=process.cpuUsage(cpu);samples[kind].cpuMicros.push(used.user+used.system);samples[kind].rssPeak=Math.max(samples[kind].rssPeak,process.memoryUsage().rss);};
    for(let i=0;i<30;i++){if(i%2){await measure('devices',devicesUrl);await measure('full',fullUrl);}else{await measure('full',fullUrl);await measure('devices',devicesUrl);}}
    const metric=(kind:'full'|'devices')=>{const elapsed=[...samples[kind].elapsed].sort((a,b)=>a-b),cpu=[...samples[kind].cpuMicros].sort((a,b)=>a-b);return {response:samples[kind].response!,p50Ms:elapsed[14]!,p95Ms:elapsed[28]!,cpuP50Micros:cpu[14]!,rssPeakBytes:samples[kind].rssPeak};};
    const full=metric('full'),devices=metric('devices');
    assert.equal(full.response.statusCode,200,full.response.body);assert.equal(devices.response.statusCode,200,devices.response.body);
    assert.equal((await f.api.inject({url:'/api/v1/content/android?summary=1&view=devices',headers})).statusCode,400,'mixed projections fail closed');
    const rich=full.response.json() as AndroidRead,compact=devices.response.json() as AndroidRead;
    const fullBytes=Buffer.byteLength(full.response.body),deviceBytes=Buffer.byteLength(devices.response.body);
    t.diagnostic(JSON.stringify({samplesPerRoute:30,fullBytes,deviceBytes,fullP50Ms:Number(full.p50Ms.toFixed(3)),fullP95Ms:Number(full.p95Ms.toFixed(3)),deviceP50Ms:Number(devices.p50Ms.toFixed(3)),deviceP95Ms:Number(devices.p95Ms.toFixed(3)),fullCpuP50Micros:full.cpuP50Micros,deviceCpuP50Micros:devices.cpuP50Micros,fullRssPeakBytes:full.rssPeakBytes,deviceRssPeakBytes:devices.rssPeakBytes}));

    assert.deepEqual(compact.devices,rich.devices,'USB/device readiness and revisions stay exact');
    assert.deepEqual(compact.operations,rich.operations,'running and actionable onboarding operations stay exact');
    assert.deepEqual(compact.channels.map(c=>({ready:c.ready,missing:c.missing})),rich.channels.map(c=>({ready:c.ready,missing:c.missing})),'channel readiness stays exact');
    assert.ok(compact.channels.every(c=>!('productionPrompt' in c.channel)&&!('promptOverrides' in c.channel)&&!('creative' in c.channel)),'periodic Devices read omits rich channel creative data');

    const expectedCounts:Record<string,number>={};for(const receipt of rich.submissions)if(receipt.channelId)expectedCounts[receipt.channelId]=(expectedCounts[receipt.channelId]??0)+1;
    assert.deepEqual(compact.submissionCounts,expectedCounts,'history refresh keeps a per-channel durable receipt signal');
    assert.deepEqual(compact.receipts,[]);assert.deepEqual(compact.submissions,[]);assert.deepEqual(compact.backlog,[]);assert.deepEqual(compact.productUsage,{});assert.deepEqual(compact.queue,[]);
    for(const channel of rich.channels){
      const rows=rich.queue.filter(row=>row.channelId===channel.channel.id),summary=compact.channelQueue?.[String(channel.channel.id)];assert.ok(summary,'queue safety summary exists for '+channel.channel.id);
      assert.deepEqual({ready:summary.ready,verified:summary.verified,uncertain:summary.uncertain,active:summary.active},{ready:rows.filter(r=>r.state==='READY').length,verified:rows.filter(r=>r.state==='VERIFIED').length,uncertain:rows.filter(r=>r.state==='UNCERTAIN').length,active:rows.some(r=>['IN_PROGRESS','UNCERTAIN'].includes(r.state))});
      assert.deepEqual(summary.verifiedItems,rows.filter(r=>r.state==='VERIFIED').map(r=>({packageId:r.packageId,localDate:r.localDate,shopId:r.shopId,itemId:r.itemId,cleanup:r.cleanup})));
    }
    assert.ok(deviceBytes<fullBytes/2,'Devices response must be at least 50% smaller: '+JSON.stringify({fullBytes,deviceBytes}));
    assert.equal((f.store.db.prepare('SELECT total_changes() n').get() as {n:number}).n,writesBefore,'read projection writes no business data');
  }finally{await f.close();}
});
