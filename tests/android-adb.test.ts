import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {AdbClient,assertUsbSerial,executeFile,parseDevices,parseTransportInventory,readAdbTransportInventory} from '../src/android/adb.js';
import {androidCommand} from '../src/android/cli.js';

test('discovery keeps offline and unauthorized devices visible without treating them as ready',()=>{
  assert.deepEqual(parseDevices('List of devices attached\nREDMI01 device product:gale model:23106RN0DA device:gale transport_id:1\nPOCO02 unauthorized transport_id:2\nUSB03 offline\n'),[
    {serial:'REDMI01',state:'device',model:'23106RN0DA',transportId:'1'},
    {serial:'POCO02',state:'unauthorized',model:null,transportId:'2'},
    {serial:'USB03',state:'offline',model:null,transportId:null}
  ]);
});
test('ambiguous/malformed discovery fails closed',()=>{
  assert.throws(()=>parseDevices('List of devices attached\nA device\nA device\n'),/duplicate/i);
  assert.throws(()=>parseDevices('List of devices attached\nnot a valid row\n'),/invalid/i);
});
test('USB serial rejects wireless/emulator/option/shell injection targets',()=>{
  for(const s of ['','-s','127.0.0.1:5555','emulator-5554','A;echo','A B','abc._adb-tls-connect._tcp'])assert.throws(()=>assertUsbSerial(s));
  assert.doesNotThrow(()=>assertUsbSerial('JFLFGIQKNFUSBYJB'));
});
test('device commands always select serial and require physical USB evidence',async()=>{
  const recorded:string[][]=[];
  const client=new AdbClient(async args=>{recorded.push([...args]);return {stdout:args[0]==='devices'?'List of devices attached\nREDMI01 device model:Redmi_13C\n':'usb:1-2\n',stderr:''};});
  await client.requireUsb('REDMI01');await client.forDevice('REDMI01',['shell','getprop','ro.product.model']);
  assert.deepEqual(recorded,[['devices','-l'],['-s','REDMI01','get-devpath'],['-s','REDMI01','shell','getprop','ro.product.model']]);
  const wireless=new AdbClient(async args=>({stdout:args[0]==='devices'?'List of devices attached\nREDMI01 device\n':'tcp:localhost',stderr:''}));
  await assert.rejects(wireless.requireUsb('REDMI01'),/USB/i);
});
test('unauthorized devices cannot run readiness commands',async()=>{
  const client=new AdbClient(async()=>({stdout:'List of devices attached\nREDMI01 unauthorized\n',stderr:''}));
  await assert.rejects(client.requireUsb('REDMI01'),/unauthorized/);
});
test('process execution preserves literal arguments without a shell',async()=>{
  const value='ไทย $(echo should-not-run) `whoami` & <literal>';
  const r=await executeFile(process.execPath,['-e','process.stdout.write(process.argv[1])',value]);
  assert.equal(r.stdout,value);
});
test('hung and excessive-output commands fail within a bounded budget',async()=>{
  await assert.rejects(executeFile(process.execPath,['-e','setInterval(()=>{},1000)'],150),/timeout/i);
  await assert.rejects(executeFile(process.execPath,['-e','process.stdout.write("x".repeat(3*1024*1024))']),/output/i);
});
test('ADB tracking inventory distinguishes USB from sockets even with get-devpath unknown',async()=>{
  assert.deepEqual(parseTransportInventory('device {\nserial: "REDMI01"\nstate: DEVICE\nconnection_type: USB\n}\ndevice {\nserial: "192.168.1.2:5555"\nstate: DEVICE\nconnection_type: SOCKET\n}'),[
    {serial:'REDMI01',state:'DEVICE',connection:'USB'},{serial:'192.168.1.2:5555',state:'DEVICE',connection:'SOCKET'}]);
  assert.throws(()=>parseTransportInventory('device {\nserial: "REDMI01"\nserial: "OTHER"\nstate: DEVICE\n}'));
  const client=new AdbClient(async()=>({stdout:'List of devices attached\nREDMI01 device\n',stderr:''}),async()=>[{serial:'REDMI01',state:'DEVICE',connection:'USB'}]);
  await client.requireUsb('REDMI01');
});
test('tracking protocol handles fragmented frame and never accepts rejected service',async()=>{
  const body='device {\nserial: "REDMI01"\nstate: DEVICE\nconnection_type: USB\n}';
  let rejected=false;
  const server=createServer(socket=>socket.once('data',()=>{if(rejected){socket.end('FAIL0006denied');return;}socket.write('OK');setTimeout(()=>socket.write('AY'+Buffer.byteLength(body).toString(16).padStart(4,'0')+body),5);}));
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const address=server.address();assert.ok(address&&typeof address!=='string');
  try{assert.deepEqual(await readAdbTransportInventory(address.port),[{serial:'REDMI01',state:'DEVICE',connection:'USB'}]);rejected=true;await assert.rejects(readAdbTransportInventory(address.port),/rejected/);}
  finally{await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));}
});
test('inspection keeps unknown Android SDK unknown and never claims publishing readiness',async()=>{
  const client=new AdbClient(async args=>({stdout:args[0]==='devices'?'List of devices attached\nREDMI01 device\n':args[2]==='get-devpath'?'usb:fixture':args.at(-1)==='ro.product.model'?'Redmi':args.at(-1)==='ro.build.version.release'?'15':args.at(-1)==='com.shopee.th'?'versionName=3.83.31':'',stderr:''}));
  const r=await androidCommand(['inspect','REDMI01'],client) as {sdk:number|null;publicationReady:boolean;issues:string[]};
  assert.equal(r.sdk,null);assert.equal(r.publicationReady,false);assert.ok(r.issues.length>0);
  await assert.rejects(androidCommand(['publish','REDMI01'],client),/Usage/);
});
test('transport inventory rejects contradictory device-state fields',()=>{
  assert.throws(()=>parseTransportInventory('device {\nserial: "REDMI01"\nstate: DEVICE\nstate: UNAUTHORIZED\nconnection_type: USB\n}'),/invalid/i);
});
test('tracking inventory has a total deadline even when a server trickles bytes',async()=>{
  const server=createServer(socket=>{socket.on('error',()=>{});socket.once('data',()=>{
    socket.write('OKAY1000');const timer=setInterval(()=>socket.write(' '),15);const stop=setTimeout(()=>socket.end(),900);
    socket.on('close',()=>{clearInterval(timer);clearTimeout(stop);});
  });});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const address=server.address();assert.ok(address&&typeof address!=='string');
  const start=Date.now();try{await assert.rejects(readAdbTransportInventory(address.port,100),/timeout/);assert.ok(Date.now()-start<600,'Total command budget was extended by incoming bytes');}
  finally{await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));}
});
test('tracking inventory falls back to host:devices-l when older ADB rejects track-devices-proto-text',async()=>{
  const fallback='JFLFGIQKNFUSBYJB       device product:gale_global model:23106RN0DA device:gale transport_id:1\n192.168.1.2:5555       offline transport_id:2\nemulator-5554          unauthorized\n';
  const commands:string[]=[];
  const server=createServer(socket=>socket.once('data',buf=>{
    const cmd=buf.toString('utf8').slice(4);commands.push(cmd);
    if(cmd==='host:track-devices-proto-text'){socket.end('FAIL001fADB transport service rejected');return;}
    socket.end('OKAY'+Buffer.byteLength(fallback).toString(16).padStart(4,'0')+fallback);
  }));
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const address=server.address();assert.ok(address&&typeof address!=='string');
  try{
    assert.deepEqual(await readAdbTransportInventory(address.port),[
      {serial:'JFLFGIQKNFUSBYJB',state:'DEVICE',connection:'USB'},
      {serial:'192.168.1.2:5555',state:'OFFLINE',connection:'SOCKET'},
      {serial:'emulator-5554',state:'UNAUTHORIZED',connection:'UNKNOWN'}
    ]);
    assert.deepEqual(commands,['host:track-devices-proto-text','host:devices-l']);
  }finally{await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));}
});

