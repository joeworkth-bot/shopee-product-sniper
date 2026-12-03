import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {waitForCollectorProfile,type AutostartSettings} from '../src/runtime/autostart.js';
import {ExtensionHandshakeTimeout} from '../src/extension-transport.js';
const extensionId='a'.repeat(32),stateDir=resolve('synthetic-state');
const handshake={extensionId,buildHash:'b'.repeat(64),candidateId:'fixture',receivedAt:new Date().toISOString()};
const settings={extensionId,stateDir,chromePath:'synthetic-chrome.exe',chromeDataDir:resolve('synthetic-chrome')} as AutostartSettings;
function fixture(){
 const calls:string[]=[],waits:number[]=[];
 const transport={extensionId,handshake:null as typeof handshake|null,handshakeRejection:null as string|null,
  waitForHandshake:async(timeout:number)=>{waits.push(timeout);if(waits.length===1)throw new ExtensionHandshakeTimeout('closed');return handshake;}};
 const services={readSettings:()=>{calls.push('settings');return settings;},checkMapping:()=>{calls.push('mapping');},launch:async(exe:string,args:string[])=>{calls.push('launch');assert.equal(exe,settings.chromePath);assert.deepEqual(args,['--user-data-dir='+settings.chromeDataDir,'--profile-directory=Profile 2','--no-startup-window']);return 123;}};
 return {calls,waits,transport,services};
}
test('already connected Extension never reads installation or launches Chrome',async()=>{const f=fixture();f.transport.waitForHandshake=async()=>handshake;assert.deepEqual(await waitForCollectorProfile(f.transport,stateDir,f.services),handshake);assert.deepEqual(f.calls,[]);});
test('closed profile validates original mapping, launches once quietly, then waits for signed readiness',async()=>{const f=fixture();assert.deepEqual(await waitForCollectorProfile(f.transport,stateDir,f.services),handshake);assert.deepEqual(f.calls,['settings','mapping','launch']);assert.deepEqual(f.waits,[5000,45000]);});
test('non-timeout and authenticated build rejection never trigger launch',async()=>{
 const f=fixture();f.transport.waitForHandshake=async()=>{throw new Error('permission denied');};await assert.rejects(waitForCollectorProfile(f.transport,stateDir,f.services),/permission denied/);assert.deepEqual(f.calls,[]);
 const g=fixture();g.transport.handshakeRejection='Extension build mismatch';await assert.rejects(waitForCollectorProfile(g.transport,stateDir,g.services),/build mismatch/);assert.deepEqual(g.calls,[]);
});
test('missing settings, changed profile mapping and foreign installation fail without Chrome launch',async()=>{
 for(const failure of ['missing','mapping','identity']){const f=fixture();if(failure==='missing')f.services.readSettings=()=>{throw new Error('missing setup');};if(failure==='mapping')f.services.checkMapping=()=>{throw new Error('mapping mismatch');};if(failure==='identity')f.services.readSettings=()=>({...settings,extensionId:'c'.repeat(32)});await assert.rejects(waitForCollectorProfile(f.transport,stateDir,f.services),/missing setup|mapping mismatch|identity mismatch/);assert.ok(!f.calls.includes('launch'));}
});
test('launch permission failure is preserved and no second readiness/launch is attempted',async()=>{const f=fixture();f.services.launch=async()=>{f.calls.push('launch');throw new Error('EACCES');};await assert.rejects(waitForCollectorProfile(f.transport,stateDir,f.services),/EACCES/);assert.deepEqual(f.waits,[5000]);assert.equal(f.calls.filter(v=>v==='launch').length,1);});
test('launch handshake deadline never starts another browser',async()=>{const f=fixture();f.transport.waitForHandshake=async(ms)=>{f.waits.push(ms);throw new ExtensionHandshakeTimeout('deadline');};await assert.rejects(waitForCollectorProfile(f.transport,stateDir,f.services),/deadline/);assert.deepEqual(f.waits,[5000,45000]);assert.equal(f.calls.filter(v=>v==='launch').length,1);});
test('a late signed handshake during mapping validation avoids an unnecessary launch',async()=>{const f=fixture();f.services.checkMapping=()=>{f.transport.handshake=handshake;};assert.deepEqual(await waitForCollectorProfile(f.transport,stateDir,f.services),handshake);assert.ok(!f.calls.includes('launch'));});
