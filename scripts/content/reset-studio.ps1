param([switch]$Apply,[switch]$ManifestOnly,[string]$ContentRoot='E:\ShopeeSniperV2',[string]$ExpectedManifestHash)
$ErrorActionPreference='Stop'
$taskWorkspace=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$taskContentRoot=[IO.Path]::GetFullPath($ContentRoot).TrimEnd('\')
$taskProductionRoot=[IO.Path]::GetFullPath('E:\ShopeeSniperV2').TrimEnd('\')
$taskReportDir=Join-Path $taskWorkspace 'data\operations\meta-direct-20261007'
Set-Location -LiteralPath $taskWorkspace
if ($Apply -and $ManifestOnly) { throw 'ManifestOnly cannot apply a reset' }
if (!$ManifestOnly -and $taskContentRoot -ne $taskProductionRoot) { throw 'Apply/operational reset must use the exact production Content root' }
function Assert-Stopped {
 $taskRuntime=(& node dist/src/runtime/launcher.js status data/runtime | ConvertFrom-Json)
 if ($LASTEXITCODE -ne 0 -or $taskRuntime.supervisorPid -or $taskRuntime.hostPid -or $taskRuntime.autostart.task.enabled -or $taskRuntime.maintenance -or $taskRuntime.pendingRestore -or $taskRuntime.restoreClaimed -or !$taskRuntime.stopped) { throw 'Supported disable/stop and owner drain required before resetting Studio' }
 if (Test-Path -LiteralPath (Join-Path $taskContentRoot 'state\.meta-main-owner.json')) { throw 'Resolve the Meta account owner before resetting' }
}
function Assert-Unlinked([string]$Path) {
 $taskAncestor=[IO.Path]::GetFullPath($Path)
 while ($taskAncestor) {
  if (Test-Path -LiteralPath $taskAncestor) { $taskNode=Get-Item -LiteralPath $taskAncestor -Force; if (($taskNode.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw ('Linked/reparse path rejected: '+$taskAncestor) } }
  $taskParent=[IO.Directory]::GetParent($taskAncestor); if (!$taskParent) { break }; $taskAncestor=$taskParent.FullName
 }
}
function Get-NativeFileSha([string]$Path) {
 $taskStream=[IO.File]::OpenRead($Path);$taskSha=[Security.Cryptography.SHA256]::Create()
 try { return ([BitConverter]::ToString($taskSha.ComputeHash($taskStream))).Replace('-','').ToLowerInvariant() } finally { $taskSha.Dispose();$taskStream.Dispose() }
}
function Get-TargetFiles([string]$Path) {
 Assert-Unlinked $Path
 if (!(Test-Path -LiteralPath $Path)) { return @() }
 $taskNode=Get-Item -LiteralPath $Path -Force
 if (!$taskNode.PSIsContainer) { return @($taskNode) }
 $taskQueue=New-Object 'System.Collections.Generic.Queue[string]'; $taskQueue.Enqueue($Path)
 $taskFiles=New-Object 'System.Collections.Generic.List[object]'
 while ($taskQueue.Count) {
  $taskDirectory=$taskQueue.Dequeue()
  foreach ($taskChild in @(Get-ChildItem -LiteralPath $taskDirectory -Force)) {
   if (($taskChild.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw ('Linked/reparse descendant rejected: '+$taskChild.FullName) }
   if ($taskChild.PSIsContainer) { $taskQueue.Enqueue($taskChild.FullName) } else { $taskFiles.Add($taskChild) }
  }
 }
 return @($taskFiles | Sort-Object FullName)
}
if (!$ManifestOnly) { Assert-Stopped }
Assert-Unlinked $taskContentRoot
$taskInspection=@'
import Database from 'better-sqlite3';
import fs from 'node:fs';import {join} from 'node:path';import {createHash} from 'node:crypto';
import {persistAccountQuarantine,readAccountQuarantine,quarantineRequestSchema} from './dist/src/content/account-quarantine.js';
const root=process.argv[2],action=process.argv[3];const file=join(root,'state','content.sqlite');let counts={},records=[];
if(fs.existsSync(file)){const db=new Database(file,{readonly:true,fileMustExist:true});try{const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name);for(const name of tables)counts[name]=db.prepare('SELECT count(*) n FROM "'+name.replaceAll('"','""')+'"').get().n;
 const rows=tables.includes('meta_requests')?db.prepare('SELECT json FROM meta_requests').all().map(r=>JSON.parse(r.json)):[];
 records=rows.filter(r=>['SUBMITTING','SUBMITTED','WAITING'].includes(r.status)||r.status==='RESERVED'&&r.checkpoint?.sendAttempted).map(r=>quarantineRequestSchema.parse({requestId:r.id,jobId:r.jobId,stage:r.stage,promptHash:r.promptHash,accountRef:'meta-main',sendAttempted:!!r.checkpoint?.sendAttempted,state:'unknown',createdAt:r.createdAt}));
 const jobs=tables.includes('jobs')?db.prepare('SELECT json FROM jobs').all().map(r=>JSON.parse(r.json)):[];
 for(const job of jobs)if(['SUBMITTING','SUBMITTED','WAITING'].includes(job.state)&&!rows.some(r=>r.id===job.operationId))throw Error('Job uncertainty has no ledger identity; manual inspection required');
}finally{db.close();}}
if(action==='persist'){if(records.length||readAccountQuarantine(root))throw Error('Resolve all uncertain Meta results before reset; no deletion performed');}
console.log(JSON.stringify({counts,unknownRequests:records.length,unknownFingerprint:createHash('sha256').update(JSON.stringify(records)).digest('hex')}));
'@
$taskInventory=($taskInspection | node --input-type=module - $taskContentRoot inspect | ConvertFrom-Json)
if ($LASTEXITCODE -ne 0) { throw 'Content reset inventory failed; no deletion performed' }
$taskTargets=@((Join-Path $taskContentRoot 'state\content.sqlite'),(Join-Path $taskContentRoot 'state\content.sqlite-wal'),(Join-Path $taskContentRoot 'state\content.sqlite-shm'),(Join-Path $taskContentRoot 'assets'),(Join-Path $taskContentRoot 'channels'),(Join-Path $taskContentRoot 'private\openai.bin'))
# Exact old Content-only payload files. Mixed Collector baselines/build/runtime/test evidence remain.
$taskOldFiles=@{
 'daily-content-studio-20261006'=@('content-before-install.json','installed-content-status.private.json','installed-mobile.png','installed-production.png','installed-settings.png','production-desktop.png','production-mobile.png','review-desktop.png','settings-desktop.png','settings-mobile.png')
 'meta-shopee-shoes-prompts-20261006'=@('installed-settings-desktop.png','installed-settings-mobile.png','prompts-mobile.png','settings-desktop.png')
 'studio-readiness-20261007'=@('blocked-mobile.png','installed-ready.png','ready-settings.png','live-start-result.json','live-progress.json','live-final-checkpoint.json','live-quality-findings.json','live-start-intent.json')
 'meta-result-recovery-20261007'=@('accepted.json','inspection.private.json','original.private.json','installed-review.png','recovery-events.private.json','recovery.log')
 'meta-credentials-form-20261007'=@('credentials-fixture-desktop.png','installed-form.png')
 'meta-only-studio-20261005'=@('installed-prepare-desktop.png','installed-settings-desktop.png','prepare-desktop.png','prepare-mobile.png','queue-desktop.png','queue-mobile.png','review-desktop.png','review-mobile.png','settings-desktop.png','settings-mobile.png')
 'meta-attachment-repair-20261005'=@('command-diagnostic.json','encoding-proof.json','existing-analysis-response.png','existing-copy-response.txt','existing-copy-search.json','existing-copy-search-run.log','existing-copy-user-dom.json','find-request.py','fit-selected-draft.mjs','inspect-response.py','inspect-sdk.py','installed-studio-repaired.jpg','live-recovery-verification.json','prove-encoding.py','recover.mjs','recovery-command.json','recovery-status.json','resolve-copy.mjs','resolved-copy.json','resolved-preflight.json','resolve-preflight.mjs','response-dom.json','response-inspection.log','sdk-after-upload.png','sdk-before-upload.png','sdk-controls.json','sdk-inspection.log','selected-draft-fit.json','verify-recovery.mjs')
 'meta-copy-quality-20261005'=@('checkpoint-blocked.py','existing-third-search.json','finalize.mjs','find-existing.py','implement.py','installed-channel-2-copy.jpg','installed-channel-2-fields.jpg','installed-channel-2.jpg','partial-verification.json','partial-verification.log','preparation-command.json','selected-baseline.json','selected.mjs','selected-status.json','verify-partial.mjs')
}
if ($taskContentRoot -eq $taskProductionRoot) { foreach ($taskDirectory in @($taskOldFiles.Keys | Sort-Object)) { foreach ($taskName in $taskOldFiles[$taskDirectory]) { $taskTargets+=(Join-Path $taskWorkspace ('data\operations\'+$taskDirectory+'\'+$taskName)) } } }
$taskAllowlist=@($taskTargets | ForEach-Object {[IO.Path]::GetFullPath($_)})
$taskEntries=@()
foreach ($taskPath in $taskAllowlist) {
 if (Test-Path -LiteralPath $taskPath) {
  $taskFiles=@(Get-TargetFiles $taskPath);$taskFileRecords=@($taskFiles | ForEach-Object {[ordered]@{path=$_.FullName;bytes=$_.Length;sha256=(Get-NativeFileSha $_.FullName)}})
  $taskEntries+=([ordered]@{path=$taskPath;files=$taskFiles.Count;bytes=($taskFiles | Measure-Object Length -Sum).Sum;fileRecords=$taskFileRecords})
 }
}
$taskPayload=[ordered]@{contentRoot=$taskContentRoot;unknownRequests=$taskInventory.unknownRequests;unknownFingerprint=$taskInventory.unknownFingerprint;targets=$taskEntries}
$taskPayloadJson=$taskPayload | ConvertTo-Json -Depth 8
$taskHasher=[Security.Cryptography.SHA256]::Create();try{$taskManifestHash=([BitConverter]::ToString($taskHasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($taskPayloadJson)))).Replace('-','').ToLowerInvariant()}finally{$taskHasher.Dispose()}
$taskResult=[ordered]@{apply=[bool]$Apply;manifestHash=$taskManifestHash;contentRoot=$taskContentRoot;unknownRequests=$taskInventory.unknownRequests;targets=$taskEntries;retained=@('Collector/V1','Meta credentials/session/tools','original ZIPs','mixed Collector/build/runtime evidence','minimum account quarantine');backupCreated=$false}
if ($ManifestOnly) { $taskResult | ConvertTo-Json -Depth 8; return }
New-Item -ItemType Directory -Path $taskReportDir -Force | Out-Null
if (!$Apply) { $taskResult | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $taskReportDir 'cleanup-manifest.json') -Encoding utf8; $taskResult | ConvertTo-Json -Depth 8; return }
if (!$ExpectedManifestHash -or $ExpectedManifestHash -ne $taskManifestHash) { throw 'Reset manifest changed or was not reviewed; no deletion performed' }
Assert-Stopped
$taskPersistence=($taskInspection | node --input-type=module - $taskContentRoot persist | ConvertFrom-Json)
if ($LASTEXITCODE -ne 0 -or $taskPersistence.unknownFingerprint -ne $taskInventory.unknownFingerprint) { throw 'Account quarantine/ledger changed; no deletion performed' }
foreach ($taskEntry in $taskEntries) {
 $taskFull=[IO.Path]::GetFullPath($taskEntry.path)
 if ($taskAllowlist -notcontains $taskFull) { throw 'Reset target outside exact allowlist' }
 $taskCurrent=@(Get-TargetFiles $taskFull);$taskRecords=@($taskCurrent | ForEach-Object {[ordered]@{path=$_.FullName;bytes=$_.Length;sha256=(Get-NativeFileSha $_.FullName)}})
 if (($taskRecords | ConvertTo-Json -Depth 4 -Compress) -ne ($taskEntry.fileRecords | ConvertTo-Json -Depth 4 -Compress)) { throw ('Target changed after manifest: '+$taskFull) }
 if (Test-Path -LiteralPath $taskFull) { Remove-Item -LiteralPath $taskFull -Recurse -Force }
}
$taskRemaining=@($taskAllowlist | Where-Object {Test-Path -LiteralPath $_})
if ($taskRemaining.Count) { throw 'Reset left targets; inspect exact manifest and stopped checkpoint' }
$taskResult | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $taskReportDir 'cleanup-applied.json') -Encoding utf8
[ordered]@{reset=$true;deletedTargets=$taskEntries.Count;unknownRequests=$taskInventory.unknownRequests;accountFencePreserved=$true;collectorRetained=$true;backupCreated=$false} | ConvertTo-Json -Compress
