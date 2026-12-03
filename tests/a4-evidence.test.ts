import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

test('A4 records submitted success even when optional publication receipts are empty',async()=>{
 const {uploadReceipts}=await import(pathToFileURL(resolve('scripts/a4-evidence.mjs')).href);
 const submitted={packageId:'clip',serial:'phone',sentAt:'2026-10-23T13:34:00.000Z'};
 assert.deepEqual(uploadReceipts({receipts:[],submissions:[submitted]}),[submitted]);
 assert.deepEqual(uploadReceipts({receipts:[{packageId:'published-only'}],submissions:[]}),[]);
 assert.throws(()=>uploadReceipts({receipts:[]}),/submission/i,'missing coverage is unknown, not zero');
});
