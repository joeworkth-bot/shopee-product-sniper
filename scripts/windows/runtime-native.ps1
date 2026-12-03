param([ValidateSet('Rpc','Build')][string]$Mode='Rpc')
$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$env:PSModulePath=Join-Path $PSHOME 'Modules'
$nativePath=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../dist/windows/runtime-guardian.exe'))
if ($Mode -eq 'Build') {
$nativeSource=@'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Diagnostics;
using System.Globalization;
using System.Web.Script.Serialization;
public static class V2Native {
  public static int Main(string[] args) {
    try {
      var json=new JavaScriptSerializer(); Dictionary<string,object> request;
      if(args.Length==1&&args[0]=="--owner") {
        Console.WriteLine(json.Serialize(OwnerTransaction(json))); return 0;
      }
      if(args.Length==2&&args[0]=="--identity") {
        int pid; if(!Int32.TryParse(args[1],out pid)||pid<=0)return 2;
        try {
          using(var p=Process.GetProcessById(pid)) {
            var start=p.StartTime.ToUniversalTime();
            Console.WriteLine(json.Serialize(p.HasExited ? (object)new {state="dead"} :
              new {state="alive",generation=start.Ticks.ToString(CultureInfo.InvariantCulture),startedAt=start.ToString("o",CultureInfo.InvariantCulture)}));
          }
        } catch(ArgumentException) { Console.WriteLine("{\"state\":\"dead\"}"); }
          catch { Console.WriteLine("{\"state\":\"unknown\"}"); }
        return 0;
      }
      if(args.Length==2&&args[0]=="--task") {
        var settings=json.Deserialize<Dictionary<string,object>>(File.ReadAllText(Path.Combine(args[1],"autostart.local.json")));
        request=new Dictionary<string,object>(); request["executable"]=settings["nodePath"]; request["cwd"]=settings["rootDir"];
        request["stateDir"]=args[1]; request["args"]=new object[]{settings["entryPath"],"serve-autostart",args[1]};
      } else if(args.Length==2&&args[0]=="--launch") {
        request=json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(Convert.FromBase64String(args[1])));
      } else return 2;
      var rawArgs=(System.Collections.IEnumerable)request["args"]; var argv=new List<string>();
      foreach(var arg in rawArgs)argv.Add(Convert.ToString(arg));
      var name="Local\\V2Runtime-"+Guid.NewGuid().ToString("N"); Environment.SetEnvironmentVariable("V2_RUNTIME_JOB",name);
      using(var runtime=Begin((string)request["executable"],argv.ToArray(),(string)request["cwd"],name)) {
        var clock=Stopwatch.StartNew(); var watch=new HeartbeatWatch(runtime.Pid);
        var heartbeat=Path.Combine((string)request["stateDir"],"autostart-status.local.json");
        while(WaitForSingleObject(runtime.Process,1000)!=0) {
          if(watch.Check(heartbeat,clock.ElapsedMilliseconds,DateTime.UtcNow)!=null) {
            TerminateJobObject(runtime.Job,1); break;
          }
        }
        uint code=1; GetExitCodeProcess(runtime.Process,out code); return code==0?0:1;
      }
    } catch { return 1; } // Never print raw request/environment/credentials.
  }
  // Heartbeat is ephemeral and published in place. Share write/delete access
  static object OwnerTransaction(JavaScriptSerializer json) {
    try {
      var request=json.Deserialize<Dictionary<string,object>>(Console.In.ReadToEnd());
      string path=Path.GetFullPath((string)request["path"]),token=(string)request["token"],action=(string)request["action"];
      Guid parsed; if(!Guid.TryParse(token,out parsed))return new {ok=false,reason="invalid"};
      int pid=Convert.ToInt32(request["pid"]); if(pid<=0)return new {ok=false,reason="invalid"};
      string key;
      using(var sha=System.Security.Cryptography.SHA256.Create())key=BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(path.ToUpperInvariant()))).Replace("-","");
      using(var mutex=new System.Threading.Mutex(false,"Global\\V2Owner-"+key)) {
        bool held=false;
        try {
          try { held=mutex.WaitOne(1000); } catch(System.Threading.AbandonedMutexException) { held=true; }
          if(!held)return new {ok=false,reason="busy"};
          using(var caller=Process.GetProcessById(pid)) {
            string generation=caller.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
            if(caller.HasExited)return new {ok=false,reason="invalid"};
            if(action=="release") {
              if(File.Exists(path)) {
                var old=json.Deserialize<Dictionary<string,object>>(File.ReadAllText(path));
                if(old.ContainsKey("token")&&Convert.ToString(old["token"])==token&&old.ContainsKey("processGeneration")&&Convert.ToString(old["processGeneration"])==generation)
                  File.Delete(path);
              }
              return new {ok=true};
            }
            if(action!="acquire")return new {ok=false,reason="invalid"};
            if(File.Exists(path)) {
              var bytes=File.ReadAllText(path); var old=json.Deserialize<Dictionary<string,object>>(bytes);
              // Generation records are written completely under this same mutex.
              // Preserve legacy writers' grace, but reclaim a proven dead new owner immediately.
              if(!old.ContainsKey("processGeneration")&&(DateTime.UtcNow-File.GetLastWriteTimeUtc(path)).TotalMilliseconds<2000)return new {ok=false,reason="busy"};
              if(!OwnerStale(old))return new {ok=false,reason="occupied"};
              if(File.ReadAllText(path)!=bytes)return new {ok=false,reason="busy"};
              File.Delete(path);
            }
            var record=new {pid=pid,token=token,createdAt=DateTime.UtcNow.ToString("o",CultureInfo.InvariantCulture),processGeneration=generation};
            using(var stream=new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.Read)) {
              var bytes=Encoding.UTF8.GetBytes(json.Serialize(record)); stream.Write(bytes,0,bytes.Length); stream.Flush(true);
            }
            return new {ok=true};
          }
        } finally { if(held)mutex.ReleaseMutex(); }
      }
    } catch { return new {ok=false,reason="unverifiable"}; }
  }
  static bool OwnerStale(Dictionary<string,object> owner) {
    try {
      int pid; if(!owner.ContainsKey("pid")||!Int32.TryParse(Convert.ToString(owner["pid"]),out pid)||pid<=0)return false;
      string expected=null;
      if(owner.ContainsKey("processGeneration")) {
        expected=owner["processGeneration"] as string;
        if(expected==null||!System.Text.RegularExpressions.Regex.IsMatch(expected,"^[0-9]{15,20}$"))return false;
      }
      try {
        using(var p=Process.GetProcessById(pid)) {
          var start=p.StartTime.ToUniversalTime();
          if(p.HasExited)return true;
          if(expected!=null)return expected!=start.Ticks.ToString(CultureInfo.InvariantCulture);
          DateTime created;
          return owner.ContainsKey("createdAt")&&DateTime.TryParse(Convert.ToString(owner["createdAt"]),CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind,out created)
            &&start.Ticks/10000>created.ToUniversalTime().Ticks/10000;
        }
      } catch(ArgumentException) { return true; }
    } catch { }
    return false;
  }
  // and close promptly; bounded parsing grace handles an overlapping write.
  public static FileStream OpenHeartbeat(string path) {
    return new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete);
  }
  public class HeartbeatWatch {
    readonly uint owner;
    long previous=0,graceUntil=120000,lastReadable=0;
    public HeartbeatWatch(uint pid) { owner=pid; }
    public string Check(string path,long tick,DateTime now) {
      if(tick-previous>10000)graceUntil=tick+120000;
      previous=tick;
      string failure=null;
      try {
        Dictionary<string,object> status;
        using(var stream=OpenHeartbeat(path))
        using(var reader=new StreamReader(stream,Encoding.UTF8))
          status=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(reader.ReadToEnd());
        if(Convert.ToUInt32(status["supervisorPid"])!=owner)failure="heartbeat-owner-mismatch";
        else {
          var at=DateTime.Parse((string)status["supervisorHeartbeatAt"],CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind).ToUniversalTime();
          var age=(now.ToUniversalTime()-at).TotalSeconds;
          if(age>60||age< -5)failure="heartbeat-timeout";
          else lastReadable=tick;
        }
      } catch { failure="heartbeat-unreadable"; }
      if(tick<graceUntil)return null;
      // A transient sharing/replace/parse failure is not a dead supervisor.
      // Repeated failures cannot renew the existing 60-second deadline.
      if(failure=="heartbeat-unreadable"&&tick-lastReadable<=60000)return null;
      return failure;
    }
  }
  [StructLayout(LayoutKind.Sequential)] public struct BasicLimits {
    public long ProcessUserTime, JobUserTime; public uint Flags; public UIntPtr Minimum, Maximum;
    public uint Active; public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] public struct IoCounters { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] public struct ExtendedLimits {
    public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] public struct StartupInfo {
    public uint cb; public string reserved, desktop, title; public uint x,y,xs,ys,xc,yc,fill,flags;
    public ushort show, reserved2; public IntPtr reservedPtr, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)] public struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr security,string name);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr OpenJobObjectW(uint access,bool inherit,string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int info,ref ExtendedLimits data,uint len);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int info,IntPtr data,uint len,IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateJobObject(IntPtr job,uint exitCode);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint exitCode);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool value);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetExitCodeProcess(IntPtr handle,out uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError=true,CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref StartupInfo si,out ProcessInfo pi);
  static void Check(bool ok) { if(!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static string Quote(string value) {
    var b=new StringBuilder("\""); int slashes=0;
    foreach(char c in value) { if(c=='\\') { slashes++; continue; }
      if(c=='"') { b.Append('\\',slashes*2+1); b.Append(c); slashes=0; }
      else { b.Append('\\',slashes); slashes=0; b.Append(c); }
    } b.Append('\\',slashes*2); b.Append('"'); return b.ToString();
  }
  static ProcessInfo Spawn(string app,string[] args,string cwd,uint flags) {
    var cmd=new StringBuilder(Quote(app)); foreach(string arg in args) cmd.Append(" "+Quote(arg));
    var si=new StartupInfo(); si.cb=(uint)Marshal.SizeOf(si); ProcessInfo pi;
    Check(CreateProcessW(app,cmd,IntPtr.Zero,IntPtr.Zero,false,flags,IntPtr.Zero,cwd,ref si,out pi)); return pi;
  }
  public class Runtime : IDisposable {
    public IntPtr Job, Process; public uint Pid;
    public void Dispose() { if(Job!=IntPtr.Zero) { TerminateJobObject(Job,1); CloseHandle(Job); Job=IntPtr.Zero; }
      if(Process!=IntPtr.Zero) { WaitForSingleObject(Process,10000); CloseHandle(Process); Process=IntPtr.Zero; } }
  }
  public static Runtime Begin(string app,string[] args,string cwd,string name) {
    var r=new Runtime(); IntPtr thread=IntPtr.Zero;
    try {
      r.Job=CreateJobObjectW(IntPtr.Zero,name); Check(r.Job!=IntPtr.Zero);
      var limits=new ExtendedLimits(); limits.Basic.Flags=0x2000|0x800; // KILL_ON_CLOSE, explicit BREAKAWAY_OK
      Check(SetInformationJobObject(r.Job,9,ref limits,(uint)Marshal.SizeOf(limits)));
      var p=Spawn(app,args,cwd,0x4|0x08000000); r.Process=p.process; r.Pid=p.pid; thread=p.thread;
      Check(AssignProcessToJobObject(r.Job,r.Process)); Check(ResumeThread(thread)!=0xffffffff); return r;
    } catch { if(r.Process!=IntPtr.Zero) TerminateProcess(r.Process,1); r.Dispose(); throw; }
    finally { if(thread!=IntPtr.Zero) CloseHandle(thread); }
  }
  public static uint Outside(string app,string[] args,string cwd) {
    var p=Spawn(app,args,cwd,0x01000000|0x08000000); CloseHandle(p.thread); CloseHandle(p.process); return p.pid;
  }
  static int[] Pids(IntPtr job) {
    IntPtr buffer=Marshal.AllocHGlobal(65536);
    try { Check(QueryInformationJobObject(job,3,buffer,65536,IntPtr.Zero)); int count=Marshal.ReadInt32(buffer,4);
      if(count<0||count>4000) throw new Exception("Job process bound exceeded");
      var ids=new int[count]; for(int i=0;i<count;i++) ids[i]=(int)Marshal.ReadIntPtr(buffer,8+i*IntPtr.Size); return ids;
    } finally { Marshal.FreeHGlobal(buffer); }
  }
  public static void Fence(string name,int supervisorPid,int helperPid) {
    IntPtr job=OpenJobObjectW(0x4|0x8,false,name); Check(job!=IntPtr.Zero);
    var handles=new List<IntPtr>();
    try {
      var pids=Pids(job); if(Array.IndexOf(pids,supervisorPid)<0||Array.IndexOf(pids,helperPid)<0) throw new Exception("Caller not in owned Job");
      foreach(int pid in pids) { if(pid==supervisorPid||pid==helperPid)continue;
        var h=OpenProcess(0x1|0x1000|0x100000,false,pid); if(h==IntPtr.Zero)continue;
        bool member; Check(IsProcessInJob(h,job,out member)); if(!member) { CloseHandle(h); throw new Exception("Process left Job"); }
        handles.Add(h); Check(TerminateProcess(h,1));
      }
      foreach(var h in handles) if(WaitForSingleObject(h,10000)!=0) throw new Exception("Owned child did not exit");
      foreach(int pid in Pids(job)) if(pid!=supervisorPid&&pid!=helperPid) throw new Exception("Owned descendants still active");
    } finally { foreach(var h in handles)CloseHandle(h); CloseHandle(job); }
  }
}
'@
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($nativePath)) | Out-Null
  if ([IO.File]::Exists($nativePath)) { [IO.File]::Delete($nativePath) }
  Add-Type -TypeDefinition $nativeSource -ReferencedAssemblies 'System.dll','System.Core.dll','System.Web.Extensions.dll' -OutputAssembly $nativePath -OutputType WindowsApplication
  Write-Output 'Prepared native runtime guardian'; exit 0
}
if (-not [IO.File]::Exists($nativePath)) { throw 'Prepared native runtime guardian missing; build before setup' }
[Reflection.Assembly]::LoadFile($nativePath) | Out-Null
$request=[Console]::In.ReadToEnd() | ConvertFrom-Json
switch ($request.action) {
  'outside' { @{pid=[V2Native]::Outside($request.executable,[string[]]$request.args,$request.cwd)} | ConvertTo-Json -Compress }
  'fence' { [V2Native]::Fence($request.job,[int]$request.supervisorPid,$PID); '{"fenced":true}' }
  default { throw 'Unknown native request' }
}
