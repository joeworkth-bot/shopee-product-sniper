import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,cpSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,dirname} from 'node:path';import {computeRuntimeSourceHash} from '../src/runtime/launcher.js';
test('runtime source identity changes when rollover logic changes',()=>{
 const root=mkdtempSync(join(tmpdir(),'v2-rollover-manifest-'));try{
  for(const dir of ['src','ui/src','ui/public','scripts']){mkdirSync(dirname(join(root,dir)),{recursive:true});cpSync(dir,join(root,dir),{recursive:true});}
  for(const file of ['package.json','package-lock.json','tsconfig.json','ui/index.html','ui/vite.config.ts','experiments/collector-extension/build.mjs','experiments/collector-extension/manifest.json','experiments/collector-extension/service-worker.js','experiments/collector-extension/options.html','experiments/collector-extension/options.js','experiments/collector-extension/options.css','experiments/collector-extension/window-lifecycle.js']){mkdirSync(dirname(join(root,file)),{recursive:true});cpSync(file,join(root,file));}
  const before=computeRuntimeSourceHash(root),file=join(root,'src/content/daily-rollover.ts'),original=readFileSync(file);writeFileSync(file,Buffer.concat([original,Buffer.from('\n// changed\n')]));assert.notEqual(computeRuntimeSourceHash(root),before);writeFileSync(file,original);assert.equal(computeRuntimeSourceHash(root),before);rmSync(file);assert.throws(()=>computeRuntimeSourceHash(root),/daily-rollover\.ts/);
 }finally{rmSync(root,{recursive:true,force:true});}
});
