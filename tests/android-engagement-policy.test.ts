import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {disableBetweenUploads,readEngagementPolicy,writeEngagementPolicy} from '../src/android/engagement-policy.js';

test('engagement policy provides 100 editable defaults and rejects invalid timing',()=>{
 const f=contentFixture();
 try{
  new AndroidQueue(f.store);
  const initial=readEngagementPolicy(f.store);
  assert.equal(initial.value.mode,'off');
  assert.equal(initial.value.endTime,'23:00');
  assert.equal(initial.value.comments.length,100);
  assert.equal(new Set(initial.value.comments).size,100);
  initial.value.comments.pop();
  assert.equal(readEngagementPolicy(f.store).value.comments.length,100);
  assert.throws(()=>writeEngagementPolicy(f.store,1,{...initial.value,minSeconds:121,maxSeconds:120}));
  assert.throws(()=>writeEngagementPolicy(f.store,1,{...initial.value,startTime:'23:00',endTime:'22:00'}));
  const saved=writeEngagementPolicy(f.store,1,{...initial.value,mode:'scheduled',comments:['ซ้ำได้','ซ้ำได้']});
  assert.deepEqual(saved.value.comments,['ซ้ำได้','ซ้ำได้']);
  assert.equal(readEngagementPolicy(f.store).revision,2);
  assert.throws(()=>writeEngagementPolicy(f.store,1,initial.value),/เปลี่ยนแล้ว/);
 }finally{f.close();}
});

test('continuous uploads disable between-upload mode without clearing settings',()=>{
 const f=contentFixture();
 try{
  const queue=new AndroidQueue(f.store);
  const initial=readEngagementPolicy(f.store);
  const enabled=writeEngagementPolicy(f.store,1,{...initial.value,mode:'betweenUploads'});
  queue.setWorkDelay(1,0,0);
  const disabled=readEngagementPolicy(f.store);
  assert.equal(disabled.value.mode,'off');
  assert.equal(disabled.revision,enabled.revision+1);
  assert.deepEqual(disabled.value.comments,enabled.value.comments);
  assert.throws(()=>writeEngagementPolicy(f.store,disabled.revision,enabled.value),/ทำต่อเนื่อง/);
  const scheduled=writeEngagementPolicy(f.store,disabled.revision,{...disabled.value,mode:'scheduled'});
  disableBetweenUploads(f.store);
  assert.deepEqual(readEngagementPolicy(f.store),scheduled);
  queue.setWorkDelay(2,60,300);
  const between=writeEngagementPolicy(f.store,scheduled.revision,{...scheduled.value,mode:'betweenUploads'});
  queue.setPolicy(3,{...queue.policy().value,minDelaySeconds:0,maxDelaySeconds:0});
  assert.equal(readEngagementPolicy(f.store).value.mode,'off');
  assert.equal(readEngagementPolicy(f.store).revision,between.revision+1);
 }finally{f.close();}
});

test('engagement policy defaults legacy records to minutes mode and validates dailyUploads and customClips options',()=>{
 const f=contentFixture();
 try{
  new AndroidQueue(f.store);
  f.store.cache('android-engagement:policy',{
   revision:4,
   value:{mode:'scheduled',startMode:'fixed',startTime:'05:00',endTime:'23:00',minSeconds:30,maxSeconds:60,channelMinutes:45,comments:['ทดสอบ']},
  });
  const legacy=readEngagementPolicy(f.store);
  assert.equal(legacy.revision,4);
  assert.equal(legacy.value.channelLimitMode,'minutes');
  assert.equal(legacy.value.channelMaxClips,10);
  const dailyUploads=writeEngagementPolicy(f.store,4,{...legacy.value,channelLimitMode:'dailyUploads'});
  assert.equal(dailyUploads.value.channelLimitMode,'dailyUploads');
  const customClips=writeEngagementPolicy(f.store,5,{...dailyUploads.value,channelLimitMode:'customClips',channelMaxClips:15});
  assert.equal(customClips.value.channelLimitMode,'customClips');
  assert.equal(customClips.value.channelMaxClips,15);
  assert.throws(()=>writeEngagementPolicy(f.store,6,{...customClips.value,channelMaxClips:0}));
  assert.throws(()=>writeEngagementPolicy(f.store,6,{...customClips.value,channelMaxClips:1001}));
 }finally{f.close();}
});
