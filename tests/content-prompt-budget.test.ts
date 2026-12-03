import test from 'node:test';
import assert from 'node:assert/strict';
import {renderProductionPrompt,validateDirectPrompt} from '../src/content/direct.js';
import {presetById} from '../src/content/prompt-presets.js';
import {PRODUCT_NAME_SLOT} from '../src/content/production-prompt-20261013.js';

const instructions=(text:string)=>text.replace(/\r\n?/g,'\n').split('\n').map(line=>line.trim()).filter(line=>line&&!/^[=*-]{4,}$/.test(line));
test('supplied full Prompt plus long product name fits without losing any instruction or changing the saved preset',()=>{
 const raw=presetById('fashion-ugc').prompt,title='รองเท้าแฟชั่นสำหรับผู้หญิง '.repeat(40),before=raw;
 const sent=renderProductionPrompt(title,raw);validateDirectPrompt(sent);
 assert.ok(sent.includes('PRODUCT_NAME: '+title));assert.equal(raw,before);
 for(const line of instructions(raw.replace(PRODUCT_NAME_SLOT,title)))assert.ok(sent.includes(line),line);
 assert.ok(sent.includes('CHARACTER_REFERENCE:'));assert.ok(sent.includes('PRODUCT_REFERENCE:'));
 assert.equal(sent,raw.replace(PRODUCT_NAME_SLOT,title));
 assert.equal(renderProductionPrompt(title,raw),sent);
});
test('short enough transmitted Prompt stays byte-for-byte unchanged',()=>{
 const raw='ใช้สินค้าตามรูปอ้างอิงและพูดภาษาไทยอย่างตรงไปตรงมา\n'.repeat(5);
 const sent=renderProductionPrompt('สินค้า',raw);
 assert.ok(sent.includes('\n\n'+raw+'\n\n'));validateDirectPrompt(sent);
});
test('formatting compaction handles UTF-8 overflow and preserves Thai and supplementary Unicode',()=>{
 const raw=('รายละเอียดสินค้า ก😀\n\n'+'='.repeat(50)+'\n\n').repeat(260);
 const sent=renderProductionPrompt('ก'.repeat(9500),raw);validateDirectPrompt(sent);
 for(const line of instructions(raw))assert.ok(sent.includes(line));assert.ok(!sent.includes('\uFFFD'));
});
test('substantive over-budget text fails safely without clipping product or instructions or raising the transport bounds',()=>{
 const raw='x'.repeat(59900);assert.throws(()=>renderProductionPrompt('ชื่อสินค้า'.repeat(50),raw),/60,000/);
 assert.throws(()=>validateDirectPrompt('x'.repeat(60001)),/60,000/);
 assert.throws(()=>validateDirectPrompt('ก'.repeat(55000)),/160 KiB/);
});
