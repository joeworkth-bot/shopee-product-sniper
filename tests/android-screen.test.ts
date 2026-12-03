import test from 'node:test';
import assert from 'node:assert/strict';
import {nodes,requireSafeScreen} from '../src/android/screen.js';
import {isVideoAccountProfile} from '../src/android/accounts.js';
test('profile + entry accepts the bound full pinned username only on the mapped account profile',()=>{const xml='<node text="quantumbuyhub" bounds="[229,90][490,134]"/>'+['click to get back','click to share','click to see more options','click to post video'].map(d=>'<node content-desc="'+d+'"/>').join('');assert.equal(isVideoAccountProfile(nodes(xml),'quantumbuyhub'),true);assert.equal(isVideoAccountProfile(nodes(xml),'quantumbuyhub.other'),false);assert.equal(isVideoAccountProfile(nodes(xml.replace('click to see more options','feed')),'quantumbuyhub'),false);assert.equal(isVideoAccountProfile(nodes(xml.replace('[229,90][490,134]','[229,500][490,544]')),'quantumbuyhub'),false);});
test('Android native XML tags preserve full username and decode text',()=>{const result=nodes('<hierarchy><android.widget.TextView text="ชื่อผู้ใช้: account.01" resource-id="labelUserName" bounds="[2,3][9,10]"/><node text="A &amp; B"/></hierarchy>');assert.equal(result.find(n=>n.id==='labelUserName')?.text,'ชื่อผู้ใช้: account.01');assert.ok(result.some(n=>n.text==='A & B'));});
test('native text decodes numeric emoji references once without interpreting escaped literal entities',()=>{
 const result=nodes('<node text="&#128525; &#x1F44D; &amp;#128525; &amp;quot; &quot; &apos; &lt; &gt;"/>');
 assert.equal(result[0]?.text,'😍 👍 &#128525; &quot; " \' < >');
 assert.throws(()=>nodes('<node text="&#xD800;"/>'),/character reference/);
 assert.throws(()=>nodes('<node text="&#1114112;"/>'),/character reference/);
});
test('challenges, entities and oversized XML fail closed without a retry',()=>{assert.throws(()=>requireSafeScreen({xml:'<node text="CAPTCHA"/>',png:Buffer.alloc(0)}));assert.throws(()=>nodes('<!DOCTYPE foo [<!ENTITY a SYSTEM "file:///secret">]><node/>'));assert.throws(()=>nodes('x'.repeat(5*1024*1024)));});
test('a failed UI hierarchy dump is not accepted as a safe screen',()=>{assert.throws(()=>requireSafeScreen({xml:'ERROR: could not get idle state.',png:Buffer.alloc(0)}),/hierarchy/i);});
