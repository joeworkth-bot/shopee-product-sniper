import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchProductImage,originalProductImageUrl} from '../src/content/media.js';
import {fixturePng} from './content-fixtures.js';

const original='https://down-th.img.susercontent.com/file/cn-11134207-820l4-mtwintgndp8gad';
const thumbnail=original+'@resize_w320_nl.webp';
test('product fetch uses original file ID and preserves complete original bytes',async()=>{
 const saved=globalThis.fetch,calls:string[]=[];
 globalThis.fetch=async input=>{calls.push(String(input));return new Response(new Uint8Array(fixturePng));};
 try{assert.equal(originalProductImageUrl(thumbnail),original);assert.equal(originalProductImageUrl(original),original);assert.equal(originalProductImageUrl(thumbnail+'?signed=value'),original+'?signed=value');assert.deepEqual(await fetchProductImage(thumbnail),fixturePng);assert.deepEqual(calls,[original]);}finally{globalThis.fetch=saved;}
});
test('original fetch never falls back to thumbnail; redirect, host and payload guards remain',async()=>{
 const saved=globalThis.fetch,calls:string[]=[];
 try{
  globalThis.fetch=async input=>{calls.push(String(input));return new Response('missing',{status:404});};await assert.rejects(fetchProductImage(thumbnail),/ต้นฉบับ/);assert.deepEqual(calls,[original]);
  for(const url of ['http://down-th.img.susercontent.com/file/a','https://down-th.img.susercontent.com.evil.test/file/a','https://user:secret@down-th.img.susercontent.com/file/a','https://down-th.img.susercontent.com:444/file/a'])assert.throws(()=>originalProductImageUrl(url),/Unsupported/);
  globalThis.fetch=async()=>new Response(null,{status:302,headers:{location:'http://127.0.0.1/private'}});await assert.rejects(fetchProductImage(thumbnail),/Unsupported/);
  globalThis.fetch=async()=>new Response(null,{status:302});await assert.rejects(fetchProductImage(thumbnail),/redirect missing/);
  globalThis.fetch=async()=>new Response('<html>error</html>');await assert.rejects(fetchProductImage(thumbnail),/PNG, JPEG or WebP/);
  globalThis.fetch=async()=>new Response(new Uint8Array(12*1024*1024+1));await assert.rejects(fetchProductImage(thumbnail),/too large/);
 }finally{globalThis.fetch=saved;}
});
