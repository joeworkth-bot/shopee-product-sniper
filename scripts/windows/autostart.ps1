param([ValidateSet('Rpc')][string]$Mode='Rpc')
$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$request=[Console]::In.ReadToEnd() | ConvertFrom-Json
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$sid=$identity.User.Value
function Assert-PrivateAcl([string]$Path) {
  $acl=Get-Acl -LiteralPath $Path
  if (-not $acl.AreAccessRulesProtected) { throw 'Secret ACL inheritance is enabled' }
  foreach ($rule in $acl.Access) {
    $ruleSid=$rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
    if ($rule.AccessControlType -eq 'Allow' -and $ruleSid -ne $sid -and $ruleSid -ne 'S-1-5-18') { throw 'Secret ACL grants another principal access' }
  }
}
switch ($request.action) {
  'principal' { @{sid=$sid;name=$identity.Name} | ConvertTo-Json -Compress; exit 0 }
  'seal' {
    Add-Type -AssemblyName System.Security
    $path=[IO.Path]::GetFullPath($request.path)
    $acl=New-Object Security.AccessControl.FileSecurity
    $acl.SetOwner($identity.User); $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($identity.User,'FullControl','Allow')))
    # Create with the restricted DACL before any ciphertext is written.
    $stream=New-Object IO.FileStream($path,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::FullControl,[IO.FileShare]::None,4096,[IO.FileOptions]::None,$acl)
    try {
      $plain=[Text.Encoding]::UTF8.GetBytes(($request.environment | ConvertTo-Json -Compress))
      $sealed=[Security.Cryptography.ProtectedData]::Protect($plain,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
      $stream.Write($sealed,0,$sealed.Length); $stream.Flush($true)
      [Array]::Clear($plain,0,$plain.Length)
    } finally { $stream.Dispose() }
    Assert-PrivateAcl $path
    '{"sealed":true}'; exit 0
  }
  'unseal' {
    Add-Type -AssemblyName System.Security
    Assert-PrivateAcl $request.path
    $plain=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($request.path),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    try { [Text.Encoding]::UTF8.GetString($plain) } finally { [Array]::Clear($plain,0,$plain.Length) }
    exit 0
  }
  'acl' { Assert-PrivateAcl $request.path; '{"private":true}'; exit 0 }
}
$service=New-Object -ComObject 'Schedule.Service'; $service.Connect()
$folder=$service.GetFolder('\')
$task=$null
try { $task=$folder.GetTask($request.taskName) } catch {
  if ($_.Exception.HResult -ne -2147024894 -and $_.Exception.HResult -ne -2147024893) { throw }
}
$description='Shopee Sniper V2 installation '+$request.installationId
if ($task -and $task.Definition.RegistrationInfo.Description -ne $description) { throw 'Unrelated Task identity; refusing mutation' }
switch ($request.action) {
  'install' {
    $definition=$service.NewTask(0)
    $definition.RegistrationInfo.Description=$description
    $definition.Principal.UserId=$sid; $definition.Principal.LogonType=3; $definition.Principal.RunLevel=0
    $definition.Settings.Enabled=$false
    $definition.Settings.MultipleInstances=2
    $definition.Settings.ExecutionTimeLimit='PT0S'
    $definition.Settings.DisallowStartIfOnBatteries=$false
    $definition.Settings.StopIfGoingOnBatteries=$false
    $definition.Settings.StartWhenAvailable=$true
    $logon=$definition.Triggers.Create(9); $logon.UserId=$sid; $logon.Delay='PT30S'
    $repeat=$definition.Triggers.Create(1); $repeat.StartBoundary=[DateTime]::Now.AddSeconds(30).ToString('s'); $repeat.Repetition.Interval='PT5M'
    $unlock=$definition.Triggers.Create(11); $unlock.UserId=$sid; $unlock.StateChange=8
    $action=$definition.Actions.Create(0); $action.Path=$request.shellPath; $action.Arguments=$request.arguments; $action.WorkingDirectory=$request.rootDir
    $task=$folder.RegisterTaskDefinition($request.taskName,$definition,6,$sid,$null,3,$null)
    $task.Enabled=$false
  }
  'enable' { if (-not $task) { throw 'Task not installed' }; $task.Enabled=$true }
  'disable' { if ($task) { $task.Enabled=$false } }
  'status' { }
  'run' { if (-not $task -or -not $task.Enabled) { throw 'Task not enabled' }; $task.Run($null) | Out-Null }
  'delete-fixture' {
    if ($request.taskName -notlike 'ShopeeSniperV2-test-*') { throw 'Only isolated test tasks may be removed' }
    if ($task) { $folder.DeleteTask($request.taskName,0) }
    '{"deleted":true}'; exit 0
  }
  default { throw 'Unknown Task operation' }
}
if (-not $task) { '{"exists":false,"enabled":false,"state":"missing"}'; exit 0 }
@{exists=$true;enabled=[bool]$task.Enabled;state=[int]$task.State;lastResult=[int]$task.LastTaskResult;
  executionTimeLimit=$task.Definition.Settings.ExecutionTimeLimit;multipleInstances=[int]$task.Definition.Settings.MultipleInstances;
  logonType=[int]$task.Definition.Principal.LogonType;userId=$task.Definition.Principal.UserId;
  triggerCount=$task.Definition.Triggers.Count;xml=$task.Xml} | ConvertTo-Json -Compress
