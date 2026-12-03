import {readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';

// Incremental TypeScript output can retain tests whose source was removed.
// Tests that bind a fixed port must run alone to avoid EADDRINUSE collisions.
const exclusivePort=new Set(['collector-extension-browser.test.ts']);
const all=readdirSync('tests').filter(name=>name.endsWith('.test.ts')).sort();
const concurrent=all.filter(name=>!exclusivePort.has(name)).map(name=>'dist/tests/'+name.replace(/\.ts$/,'.js'));
const sequential=all.filter(name=>exclusivePort.has(name)).map(name=>'dist/tests/'+name.replace(/\.ts$/,'.js'));
if(!concurrent.length&&!sequential.length)throw new Error('No current test sources found');
let code=0;
if(concurrent.length){const r=spawnSync(process.execPath,['--test','--test-concurrency=4',...process.argv.slice(2),...concurrent],{stdio:'inherit',windowsHide:true});if(r.error)throw r.error;code=r.status??1;}
if(sequential.length){const r=spawnSync(process.execPath,['--test','--test-concurrency=1',...process.argv.slice(2),...sequential],{stdio:'inherit',windowsHide:true});if(r.error)throw r.error;if(r.status)code=r.status;}
process.exitCode=code;
