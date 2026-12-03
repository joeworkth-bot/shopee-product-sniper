import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import type {SubmissionReceipt} from '../src/content/delivery.js';
import {AdbClient} from '../src/android/adb.js';
import {UsbTransport} from '../src/android/transport.js';
import {androidFixture} from './helpers/android-fixture.js';

type Fixture=ReturnType<typeof androidFixture>;
function submitted(f:Fixture):SubmissionReceipt{return {publicationKey:f.pkg.publicationKey,packageId:f.pkg.id,
  channelId:f.target.channelId,accountId:f.target.accountId,serial:f.target.serial,shopId:f.pkg.product.shopId,
  itemId:f.pkg.product.itemId,attemptId:'attempt-ack-01',status:'SENT',sentAt:new Date().toISOString(),evidence:['owned post-command screenshot']};}
function journal(f:Fixture):{cleanupRequested:boolean;deleted:boolean}{
  const file=readdirSync(f.state).find(name=>name.endsWith('.json')&&!name.endsWith('.owner.json'));
  assert.ok(file);return JSON.parse(readFileSync(join(f.state,file),'utf8')) as {cleanupRequested:boolean;deleted:boolean};
}
function exact(receipt:SubmissionReceipt):(value:SubmissionReceipt)=>boolean {
  const committed=JSON.stringify(receipt);return value=>JSON.stringify(value)===committed;
}

test('a committed acknowledged submission deletes only its owned phone copy without a published URL and journals intent first',async()=>{
  const f=androidFixture();try{
    const original=readFileSync(f.video),transport=new UsbTransport(f.adb,f.root,f.state,true),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);
    const other='/sdcard/Movies/unrelated.mp4';f.files.set(other,Buffer.from('other phone clip'));
    const guarded=new AdbClient(async args=>{if(args[3]==='rm'){assert.equal(args[5],delivered.remotePath);assert.equal(journal(f).cleanupRequested,true);assert.equal(journal(f).deleted,false);}return f.adb.executor(args);});
    await new UsbTransport(guarded,f.root,f.state,true).cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt));
    assert.equal(f.files.has(delivered.remotePath),false);assert.equal(f.files.has(other),true);assert.deepEqual(readFileSync(f.video),original);
    assert.equal(journal(f).cleanupRequested,true);assert.equal(journal(f).deleted,true);
    assert.equal('postUrl' in receipt,false);assert.equal('postId' in receipt,false);assert.equal(f.calls.filter(call=>call[3]==='rm').length,1);
  }finally{f.close();}
});

test('no committed receipt or a receipt for a different attempt cannot authorize deletion',async()=>{
  const f=androidFixture();try{
    const transport=new UsbTransport(f.adb,f.root,f.state),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);
    await assert.rejects(transport.cleanupSubmitted(f.pkg,f.target,receipt,()=>false),/Committed matching submission receipt/);
    await assert.rejects(transport.cleanupSubmitted(f.pkg,f.target,{...receipt,attemptId:'another-attempt'},exact(receipt)),/Committed matching submission receipt/);
    assert.equal(f.files.has(delivered.remotePath),true);assert.equal(journal(f).cleanupRequested,false);assert.equal(f.calls.some(call=>call[3]==='rm'),false);
  }finally{f.close();}
});

test('submission package, publication, device, channel, account and product identities must all match the delivered package',async()=>{
  const f=androidFixture();try{
    const transport=new UsbTransport(f.adb,f.root,f.state),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);
    const conflicts:Partial<SubmissionReceipt>[]=[{packageId:'different-package'},{publicationKey:'different-publication'},
      {serial:'POCO01'},{channelId:'different-channel'},{accountId:'different-account'},{shopId:'999'},{itemId:'999'}];
    for(const conflict of conflicts)await assert.rejects(transport.cleanupSubmitted(f.pkg,f.target,{...receipt,...conflict},()=>true),/Submission identity/);
    assert.equal(f.files.has(delivered.remotePath),true);assert.equal(journal(f).cleanupRequested,false);assert.equal(f.calls.some(call=>call[3]==='rm'),false);
  }finally{f.close();}
});

test('future, malformed or incomplete submission receipts fail closed before requesting cleanup',async()=>{
  const f=androidFixture();try{
    const transport=new UsbTransport(f.adb,f.root,f.state),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);
    const invalid:unknown[]=[{...receipt,sentAt:new Date(Date.now()+60000).toISOString()},
      {...receipt,sentAt:'invalid'},{...receipt,status:'UNCERTAIN'},{...receipt,evidence:[]},{...receipt,evidence:[' ']},
      {...receipt,attemptId:' '},{...receipt,postUrl:'https://shopee.co.th/video/fabricated'}];
    for(const value of invalid)await assert.rejects(transport.cleanupSubmitted(f.pkg,f.target,value as SubmissionReceipt,()=>true));
    assert.equal(f.files.has(delivered.remotePath),true);assert.equal(journal(f).cleanupRequested,false);assert.equal(f.calls.some(call=>call[3]==='rm'),false);
  }finally{f.close();}
});

test('revoking the exact committed receipt while checking bytes keeps the phone file and closes transfer admission',async()=>{
  const f=androidFixture();try{
    const transport=new UsbTransport(f.adb,f.root,f.state),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);let committed=true,checks=0;
    const delayed=new AdbClient(async args=>{const result=await f.adb.executor(args);if(args[3]==='sh'&&args[5]?.includes('then sha256sum'))committed=false;return result;});
    await assert.rejects(new UsbTransport(delayed,f.root,f.state).cleanupSubmitted(f.pkg,f.target,receipt,value=>{checks++;return committed&&exact(receipt)(value);}),/Committed matching submission receipt/);
    assert.equal(checks,2);assert.equal(f.files.has(delivered.remotePath),true);assert.equal(f.calls.some(call=>call[3]==='rm'),false);
    assert.equal(journal(f).cleanupRequested,true);assert.equal(await transport.reconcile(f.pkg.id,f.target),null);
    await assert.rejects(transport.transfer(f.pkg,f.target),/pending cleanup/);
  }finally{f.close();}
});

test('turning cleanup OFF during checksum keeps the phone file; opt-in reactivation resumes the same cleanup',async()=>{
  const f=androidFixture();try{
    const transport=new UsbTransport(f.adb,f.root,f.state),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);let enabled=true;
    const delayed=new AdbClient(async args=>{const result=await f.adb.executor(args);if(args[3]==='sh'&&args[5]?.includes('then sha256sum'))enabled=false;return result;});
    await assert.rejects(new UsbTransport(delayed,f.root,f.state).cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt),()=>enabled),/ปิดแล้ว/);
    assert.equal(f.files.has(delivered.remotePath),true);assert.equal(f.calls.some(call=>call[3]==='rm'),false);assert.equal(journal(f).cleanupRequested,true);
    await new UsbTransport(f.adb,f.root,f.state).cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt),()=>true);
    assert.equal(f.files.has(delivered.remotePath),false);assert.equal(f.calls.filter(call=>call[3]==='rm').length,1);
  }finally{f.close();}
});

test('lost delete ACK retains durable intent and a restart completes it without another delete or upload',async()=>{
  const f=androidFixture();try{
    const original=readFileSync(f.video),transport=new UsbTransport(f.adb,f.root,f.state),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);
    const lostAck=new AdbClient(async args=>{const result=await f.adb.executor(args);if(args[3]==='rm')throw Error('Delete ACK lost');return result;});
    await assert.rejects(new UsbTransport(lostAck,f.root,f.state).cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt)),/Delete ACK lost/);
    assert.equal(f.files.has(delivered.remotePath),false);assert.equal(journal(f).cleanupRequested,true);assert.equal(journal(f).deleted,false);
    const restarted=new UsbTransport(f.adb,f.root,f.state);assert.equal(await restarted.reconcile(f.pkg.id,f.target),null);
    await assert.rejects(restarted.transfer(f.pkg,f.target),/pending cleanup/);
    await restarted.cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt));await restarted.cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt));
    assert.equal(journal(f).deleted,true);assert.equal(f.calls.filter(call=>call[3]==='rm').length,1);assert.equal(f.calls.filter(call=>call[2]==='push').length,1);assert.deepEqual(readFileSync(f.video),original);
  }finally{f.close();}
});

test('a failed delete retains the file and restart can retry cleanup without transferring or changing receipt',async()=>{
  const f=androidFixture();try{
    const transport=new UsbTransport(f.adb,f.root,f.state),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);
    const blocked=new AdbClient(async args=>{if(args[3]==='rm')throw Error('USB disconnected before delete');return f.adb.executor(args);});
    await assert.rejects(new UsbTransport(blocked,f.root,f.state).cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt)),/USB disconnected/);
    assert.equal(f.files.has(delivered.remotePath),true);assert.equal(journal(f).cleanupRequested,true);assert.equal(journal(f).deleted,false);
    await new UsbTransport(f.adb,f.root,f.state).cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt));
    assert.equal(f.files.has(delivered.remotePath),false);assert.equal(f.calls.filter(call=>call[3]==='rm').length,1);assert.equal(f.calls.filter(call=>call[2]==='push').length,1);
  }finally{f.close();}
});

test('remote tampering and redirected storage prevent acknowledged submission cleanup',async()=>{
  for(const redirect of [false,true]){const f=androidFixture();try{
    const transport=new UsbTransport(f.adb,f.root,f.state),delivered=await transport.transfer(f.pkg,f.target),receipt=submitted(f);
    if(redirect)f.setCanonical('/storage/emulated/0/foreign');else f.files.set(delivered.remotePath,Buffer.from('unowned replacement'));
    await assert.rejects(transport.cleanupSubmitted(f.pkg,f.target,receipt,exact(receipt)),redirect?/path redirected/:/Cleanup checksum conflict/);
    assert.equal(f.files.has(delivered.remotePath),true);assert.equal(f.calls.some(call=>call[3]==='rm'),false);assert.equal(journal(f).deleted,false);
  }finally{f.close();}}
});
