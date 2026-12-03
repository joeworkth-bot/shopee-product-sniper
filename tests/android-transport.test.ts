import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {androidFixture} from './helpers/android-fixture.js';
import {UsbTransport} from '../src/android/transport.js';
import type {PublicationReceipt} from '../src/content/delivery.js';
import {AdbClient} from '../src/android/adb.js';

test('transfer verifies bytes and restart reconciliation does not push twice',async()=>{
  const f=androidFixture();try{const t=new UsbTransport(f.adb,f.root,f.state),r=await t.transfer(f.pkg,f.target);
    assert.equal(r.sha256,f.pkg.video.sha256);assert.ok(r.remotePath.startsWith('/sdcard/Movies/ShopeeSniperV2/'));
    assert.deepEqual(await new UsbTransport(f.adb,f.root,f.state).reconcile(f.pkg.id,f.target),r);
    await t.transfer(f.pkg,f.target);assert.equal(f.calls.filter(c=>c[2]==='push').length,1);
    f.files.set(r.remotePath,Buffer.from('foreign changed bytes'));
    await assert.rejects(t.reconcile(f.pkg.id,f.target),/hash|checksum/i);
  }finally{f.close();}
});
test('publisher media is isolated in an exact job album and cannot collide with another ready clip',async()=>{const f=androidFixture();try{const receipt=await new UsbTransport(f.adb,f.root,f.state,true).transfer(f.pkg,f.target);assert.match(receipt.remotePath,/\/sv[a-f0-9]{12}\/job-01_r1_[a-f0-9]+\.mp4$/);assert.deepEqual(await new UsbTransport(f.adb,f.root,f.state,true).reconcile(f.pkg.id,f.target),receipt);assert.equal(f.calls.filter(c=>c[2]==='push').length,1);}finally{f.close();}});
test('wrong binding, local tampering and remote path redirection prevent delivery',async()=>{
  const f=androidFixture();try{const t=new UsbTransport(f.adb,f.root,f.state);
    await assert.rejects(t.transfer(f.pkg,{...f.target,accountId:'wrong'}),/binding|target/i);
    writeFileSync(f.video,'tampered');await assert.rejects(t.transfer(f.pkg,f.target),/hash|checksum/i);
    assert.equal(f.calls.filter(c=>c[2]==='push').length,0);
  }finally{f.close();}
  const g=androidFixture();try{g.setCanonical('/storage/emulated/0/PRIVATE');await assert.rejects(new UsbTransport(g.adb,g.root,g.state).transfer(g.pkg,g.target),/path/i);assert.equal(g.calls.filter(c=>c[2]==='push').length,0);}finally{g.close();}
});
test('disconnected transfer remains reserved and can reconcile without claiming delivery',async()=>{
  const f=androidFixture();try{f.failPush();const t=new UsbTransport(f.adb,f.root,f.state);
    await assert.rejects(t.transfer(f.pkg,f.target),/Disconnected/);
    assert.equal(await t.reconcile(f.pkg.id,f.target),null);
  }finally{f.close();}
});
test('binding object key order does not change ownership or the receipt on restart',async()=>{
  const f=androidFixture();try{const t=new UsbTransport(f.adb,f.root,f.state),r=await t.transfer(f.pkg,f.target);
    const reordered={serial:f.target.serial,accountId:f.target.accountId,channelId:f.target.channelId};
    assert.deepEqual(await new UsbTransport(f.adb,f.root,f.state).reconcile(f.pkg.id,reordered),r);
    await t.transfer(f.pkg,reordered);assert.equal(f.calls.filter(c=>c[2]==='push').length,1);
  }finally{f.close();}
});
test('cleanup requires committed exact publication proof and does not change post result',async()=>{
  const f=androidFixture();try{const t=new UsbTransport(f.adb,f.root,f.state),r=await t.transfer(f.pkg,f.target);
    const proof:PublicationReceipt={publicationKey:f.pkg.publicationKey,packageId:f.pkg.id,channelId:f.pkg.channelId,accountId:f.target.accountId,shopId:'1',itemId:'2',postId:'post-1',postUrl:'https://shopee.co.th/video/post-1',evidence:['private verified proof'],verifiedAt:new Date().toISOString()};
    await assert.rejects(t.cleanupVerified(f.pkg,f.target,proof,()=>false),/verified|receipt/i);
    await assert.rejects(t.cleanupVerified(f.pkg,f.target,{...proof,accountId:'wrong'},()=>true),/identity|binding/i);
    assert.ok(f.files.has(r.remotePath));
    await t.cleanupVerified(f.pkg,f.target,proof,()=>true);assert.ok(!f.files.has(r.remotePath));
    await t.cleanupVerified(f.pkg,f.target,proof,()=>true);
    assert.equal(f.calls.filter(c=>c[3]==='rm').length,1);
  }finally{f.close();}
});
test('lost delete acknowledgement never permits retransferring the published file',async()=>{
  const f=androidFixture();try{
    const flaky=new AdbClient(async args=>{const r=await f.adb.executor(args);if(args[3]==='rm')throw new Error('Delete acknowledgement lost');return r;});
    const t=new UsbTransport(flaky,f.root,f.state),r=await t.transfer(f.pkg,f.target);
    const proof:PublicationReceipt={publicationKey:f.pkg.publicationKey,packageId:f.pkg.id,channelId:f.pkg.channelId,accountId:f.target.accountId,shopId:'1',itemId:'2',postId:'post-1',postUrl:'https://shopee.co.th/video/post-1',evidence:['committed proof fixture'],verifiedAt:new Date().toISOString()};
    await assert.rejects(t.cleanupVerified(f.pkg,f.target,proof,()=>true),/acknowledgement/);
    assert.equal(f.files.has(r.remotePath),false);
    const recovered=new UsbTransport(f.adb,f.root,f.state);
    await assert.rejects(recovered.transfer(f.pkg,f.target),/cleanup|deleted/i);
    await recovered.cleanupVerified(f.pkg,f.target,proof,()=>true);
    assert.equal(f.calls.filter(c=>c[2]==='push').length,1);
  }finally{f.close();}
});
test('caller changes during discovery cannot change the locked transfer identity',async()=>{
  const f=androidFixture();try{
    let release!:()=>void;let entered!:()=>void;const waiting=new Promise<void>(r=>{release=r;});const seen=new Promise<void>(r=>{entered=r;});
    const delayed=new AdbClient(async args=>{if(args[0]==='devices'){entered();await waiting;}return f.adb.executor(args);});
    const task=new UsbTransport(delayed,f.root,f.state).transfer(f.pkg,f.target);
    await seen;f.target.channelId='channel-other';f.target.accountId='account-other';f.pkg.target.accountId='changed';release();
    const receipt=await task;assert.equal(receipt.serial,'REDMI01');
    assert.deepEqual(await new UsbTransport(f.adb,f.root,f.state).reconcile(f.pkg.id,{channelId:'channel-01',serial:'REDMI01',accountId:'account-01'}),receipt);
  }finally{f.close();}
});
test('destination appearing before rename is never overwritten or certified',async()=>{
  const f=androidFixture();try{let foreignPath='';
    const racing=new AdbClient(async args=>{if(args[3]==='mv'){foreignPath=args[7]!;f.files.set(foreignPath,Buffer.from('foreign video'));}return f.adb.executor(args);});
    await assert.rejects(new UsbTransport(racing,f.root,f.state).transfer(f.pkg,f.target),/checksum/i);
    assert.equal(f.files.get(foreignPath)?.toString(),'foreign video');
  }finally{f.close();}
});


test('owned directories are checked in one shell call per phase and any redirected segment fails closed',async()=>{
 const f=androidFixture();try{const t=new UsbTransport(f.adb,f.root,f.state,true);await t.transfer(f.pkg,f.target);const checks=f.calls.filter(c=>c[3]==='sh'&&c[5]?.includes('readlink -f')&&!c[5]?.includes('then sha256sum'));assert.equal(checks.length,3);assert.ok(checks.every(c=>(c[5]!.match(/readlink -f/g)??[]).length>=3));}finally{f.close();}
 const g=androidFixture();try{const bad=new AdbClient(async args=>{const out=await g.adb.executor(args);if(args[3]==='sh'&&args[5]?.includes('readlink -f'))return {...out,stdout:out.stdout.replace('/storage/emulated/0/Movies/ShopeeSniperV2','/outside')};return out;});await assert.rejects(new UsbTransport(bad,g.root,g.state,true).transfer(g.pkg,g.target),/path redirected/);assert.equal(g.calls.some(c=>c[2]==='push'),false);}finally{g.close();}
});


test('source changes after push are rejected before rename and receipt',async()=>{
 const f=androidFixture();try{const racing=new AdbClient(async args=>{const out=await f.adb.executor(args);if(args[2]==='push')writeFileSync(f.video,'changed after push');return out;});await assert.rejects(new UsbTransport(racing,f.root,f.state).transfer(f.pkg,f.target),/Local video changed during transfer/);assert.equal(f.calls.some(c=>c[3]==='mv'),false);}finally{f.close();}
});


test('checksum validates canonical path and hashes in one device call',async()=>{
 const f=androidFixture();try{await new UsbTransport(f.adb,f.root,f.state).transfer(f.pkg,f.target);const hashes=f.calls.filter(c=>c[3]==='sh'&&c[5]?.includes('then sha256sum'));assert.equal(hashes.length,2);assert.ok(hashes.every(c=>c[5]!.includes('readlink -f')&&c[5]!.includes('"$resolved"')));assert.equal(f.calls.some(c=>c[3]==='sha256sum'),false);}finally{f.close();}
});
