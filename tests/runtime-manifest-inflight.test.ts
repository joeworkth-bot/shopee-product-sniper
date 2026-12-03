import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,cpSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {computeRuntimeSourceHash} from '../src/runtime/launcher.js';

// The installed runtime identity must cover the in-flight classifier, which the queue and failure-order code import.
test('runtime source identity covers the Meta in-flight classifier module',()=>{
 const root=mkdtempSync(join(tmpdir(),'v2-inflight-manifest-'));
 try{
  for(const dir of ['src','ui/src','ui/public','scripts']){mkdirSync(dirname(join(root,dir)),{recursive:true});cpSync(dir,join(root,dir),{recursive:true});}
  for(const file of ['package.json','package-lock.json','tsconfig.json','ui/index.html','ui/vite.config.ts','experiments/collector-extension/build.mjs','experiments/collector-extension/manifest.json','experiments/collector-extension/service-worker.js','experiments/collector-extension/options.html','experiments/collector-extension/options.js','experiments/collector-extension/options.css','experiments/collector-extension/window-lifecycle.js']){mkdirSync(dirname(join(root,file)),{recursive:true});cpSync(file,join(root,file));}
  const expected=computeRuntimeSourceHash(root);
  for(const name of ['src/content/production-requeue.ts','ui/src/content/ProductionRequeue.tsx','src/analytics/system.ts','src/analytics/health.ts','src/analytics/exports.ts','ui/src/analytics/print-report.ts','src/analytics/storage.ts','src/analytics/storage-sampler.ts','src/analytics/products.ts','src/analytics/events.ts','src/analytics/comparison.ts','src/analytics/collector-pauses.ts','src/analytics/capacity-history.ts','src/analytics/production.ts','src/analytics/contracts.ts','src/analytics/overview.ts','src/analytics/service.ts','src/analytics/routes.ts','src/analytics/uploads.ts','src/analytics/worker.ts','src/analytics/lite-types.ts','src/analytics/lite.ts','ui/src/analytics/analytics-model.ts','ui/src/analytics/AnalyticsPage.tsx','ui/src/analytics/TrendChart.tsx','ui/src/analytics/analytics.css','src/content/failed-media.ts','src/content/recovery.ts','src/content/meta-inflight.ts','src/content/product-retirement.ts','ui/src/components/RetiredProducts.tsx','src/content/library-retention.ts','ui/src/content/ComputerStorageSettings.tsx']){
   const file=join(root,name),original=readFileSync(file);
   writeFileSync(file,Buffer.concat([original,Buffer.from('\n// changed\n')]));
   assert.notEqual(computeRuntimeSourceHash(root),expected,'changed identity input '+name);
   writeFileSync(file,original);assert.equal(computeRuntimeSourceHash(root),expected);
   rmSync(file);assert.throws(()=>computeRuntimeSourceHash(root),'missing identity input '+name);writeFileSync(file,original);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
});
