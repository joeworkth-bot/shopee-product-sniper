import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { configSchema, type Observation } from '../../src/contracts.js';
import { openDatabase } from '../../src/storage/database.js';
import { createRepositories } from '../../src/storage/repositories.js';
import type { RuntimeIdentity } from '../../src/runtime/jobs.js';

/** All P01 system fixtures live under a fresh OS temp root and own their DB. */
export function systemHarness() {
  const directory = mkdtempSync(join(tmpdir(), 'v2-system-regression-'));
  const filename = join(directory, 'runtime.sqlite');
  const db = openDatabase(filename);
  const repos = createRepositories(db);
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [
    { key: 'fixture-store', name: 'Fixture Store', url: 'https://shopee.co.th/fixture-store', shopId: '123', limit: 3, traits: [] },
  ] });
  const identity: RuntimeIdentity = { configHash: 'fixture-config', candidateId: 'fixture-candidate', sourceHash: 'fixture-source',
    buildHash: 'b'.repeat(64), policyHash: 'fixture-policy', accountRef: 'fixture-account', profileRef: 'fixture-profile',
    sessionEpoch: 'fixture-epoch' };
  repos.stores.create({ ...config.stores[0]!, shopId: '123' });
  const token = 's'.repeat(64);
  return { directory, filename, db, repos, config, identity, token,
    writeWorker(name: string, source: string) { const path = join(directory, name); writeFileSync(path, source); return path; },
    cleanup() { if (db.open) db.close(); rmSync(directory, {recursive: true, force: true}); },
  };
}

export function fixtureObservation(itemId: string, at: string,
  precision: 'exact' | 'rounded' | 'unknown' = 'unknown'): Observation {
  const sales: Observation['sales'] = precision === 'exact' ? { value: 7, raw: '7', precision, metric: 'displayed', source: 'dom' }
    : precision === 'rounded' ? { value: 2000, raw: '2k+', precision, metric: 'displayed', source: 'dom' }
      : { value: null, raw: null, precision, metric: 'unknown', source: 'none' };
  return { shopId: '123', itemId, title: `Fixture item ${itemId}`, imageUrl: null,
    productUrl: `https://shopee.co.th/product/123/${itemId}`, observedAt: at, postedAt: null, price: null, rating: null,
    sales, extraComm: true, identityEvidence: 'configured-shop', evidence: { adapterVersion: 'shopee-v2-poc-1', pageIndex: 0,
      cardText: `Fixture item ${itemId}`, badge: 'ExtraCOMM', source: 'dom', rawCtime: null,
      historicalSold: null, periodSold: null } };
}

export function runtimeEnvelope(roundId: string, jobId: string, attemptId: string, token: string, generation: number,
  sequence: number, event: unknown) {
  return { schemaVersion: 1, type: 'event', roundId, jobId, attemptId, generation, token, sequence, event };
}

export function newAttempt() { return { attemptId: randomUUID(), token: randomUUID() }; }

/** A real IPC child; generation 1 can crash after ACK and generation 2 replays. */
export function workerProgram(mode: 'complete' | 'crash-then-complete'): string {
  return `const mode = ${JSON.stringify(mode)};
let command, sequence = 0, step = 0;
const at = new Date().toISOString();
const observation = {shopId:'123',itemId:'42',title:'System worker item',imageUrl:null,
  productUrl:'https://shopee.co.th/product/123/42',observedAt:at,postedAt:null,price:null,rating:null,
  sales:{value:null,raw:null,precision:'unknown',metric:'unknown',source:'none'},extraComm:true,
  identityEvidence:'configured-shop',evidence:{adapterVersion:'shopee-v2-poc-1',pageIndex:0,
    cardText:'System worker item',badge:'ExtraCOMM',source:'dom',rawCtime:null,historicalSold:null,periodSold:null}};
function events(){const first=[
  {type:'handshake',at,handshake:{extensionId:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',buildHash:'b'.repeat(64),candidateId:'fixture-candidate',receivedAt:at}},
  {type:'page',storeKey:'fixture-store',at,pageIndex:0,cardCount:1,fingerprint:'fixture-page',sortConfirmed:true,
    observations:[observation],roundedCards:0,screenshot:null}];
  return mode==='crash-then-complete' && command.generation===1 ? first : [...first,
    {type:'store-end',storeKey:'fixture-store',at,status:'complete',reason:'end-of-results',count:1,pages:1,detail:'',screenshot:null,runComplete:true},
    {type:'round-end',at,paused:false}];}
function send(){const event=events()[step];if(!event)process.exit(mode==='crash-then-complete'&&command.generation===1?1:0);
  process.send({schemaVersion:1,type:'event',roundId:command.roundId,jobId:command.jobId,
    attemptId:command.attemptId,generation:command.generation,token:command.token,sequence:++sequence,event});}
process.on('message',message=>{if(message.type==='start'){command=message;send();}
  else if(message.type==='ack'&&message.sequence===sequence){step++;send();}});`;
}
