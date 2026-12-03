import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
test('runtime source identity includes the persistent job-index module',()=>{assert.ok(readFileSync('src/runtime/launcher.ts','utf8').includes("'src/content/job-index.ts'"));});
