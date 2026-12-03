import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { MIGRATION_V1_UP, MIGRATION_V2_UP } from '../src/storage/schema.js';
import { migrateTo } from '../src/storage/migrations.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';
import { createSelectionService } from '../src/core/selection-service.js';
import { createUseEventService } from '../src/core/use-events.js';

import { fixtureSource } from './content-fixtures.js';
test('schema v2 existing fixed70 becomes20 with prior snapshot, use history and repeat safety',()=>{
  const db=new Database(':memory:');db.pragma('foreign_keys=ON');db.exec(MIGRATION_V1_UP);db.exec(MIGRATION_V2_UP);db.pragma('user_version=2');
  const at=new Date().toISOString(),repos=createRepositories(db);fixtureSource(repos,70,at);
  db.prepare("INSERT INTO daily_sets VALUES('d',?,70,'fixed',?,?)").run(at.slice(0,10),at,at);
  for(let i=1;i<=70;i++)db.prepare("INSERT INTO daily_items VALUES(?,?,?,?,?,?,'new',?,NULL,?,NULL)").run(`di${i}`,'d',`r-${i}`,'1',String(i),i,i===65?'used':'selected',at);
  const before=db.prepare('SELECT * FROM observations ORDER BY observation_id').all();
  migrateTo(db,3);const selected=repos.dailyItems.listForSet('d');assert.equal(selected.length,20);assert.equal(repos.dailySets.getByDate(at.slice(0,10))?.targetCount,20);
  const revisions=repos.dailySets.revisions('d') as {snapshot_json:string}[];assert.equal(JSON.parse(revisions[0]!.snapshot_json).length,70);assert.equal(JSON.parse(revisions[1]!.snapshot_json).length,20);
  assert.deepEqual(db.prepare('SELECT * FROM observations ORDER BY observation_id').all(),before);assert.equal(db.prepare("SELECT status FROM daily_items WHERE daily_item_id='di65'").get() && (db.prepare("SELECT status FROM daily_items WHERE daily_item_id='di65'").get() as {status:string}).status,'used');
  migrateTo(db,3);assert.equal(repos.dailySets.revisions('d').length,2);assert.equal(repos.settings.get('api:daily-target')?.value.count,20);
  migrateTo(db,2);assert.equal((db.prepare("SELECT target_count FROM daily_sets WHERE daily_set_id='d'").get() as {target_count:number}).target_count,70);db.close();
});
test('new sets default20; withdrawal refills without exceeding quota and Use/Undo retain membership',()=>{
  const db=new Database(':memory:');migrateTo(db);const repos=createRepositories(db),at=new Date().toISOString();fixtureSource(repos,30,at);const selection=createSelectionService(db,repos);
  const daily=selection.refresh(at);assert.equal(daily.selectedCount,20);assert.equal(daily.targetCount,20);
  const first=daily.items[0]!;const changed=selection.withdraw(first.dailyItemId,{kind:'product-removed',reference:'operator-product-page-check',verifiedAt:at},at);assert.equal(changed.selectedCount,20);assert.notEqual(changed.selectionRevisionId,daily.selectionRevisionId);
  const second=changed.items.find(i=>i.status==='selected')!;const uses=createUseEventService(db,repos);const event=uses.markUsed(second.observationId,'selection_test_use',at);uses.undo(event.useEventId,'selection_test_undo',null,at);assert.equal(selection.refresh(at).selectedCount,20);assert.equal(repos.useEvents.listForProduct(second.shopId,second.itemId,10).length,2);db.close();
});
