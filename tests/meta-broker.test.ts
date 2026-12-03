import test from 'node:test';
import assert from 'node:assert/strict';
import {createMetaBrokerRunner,type MetaBrokerTransport} from '../src/content/meta-broker.js';
import type {MetaCommand,MetaEvent} from '../src/content/meta-runner.js';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';

const signal=()=>new AbortController().signal;
const command=(id:string,operation:MetaCommand['operation']='generate'):MetaCommand=>({operation,jobId:'job-'+id,requestId:id,stage:'ugc',prompt:'immutable full prompt '+id,references:[{id:'image',role:'product',sha256:'hash',path:'/fixture/image',mime:'image/png',bytes:4,jobId:null}],checkpoint:null,conversationUrl:null,credentials:'/fixture/private',output:'/fixture/out/'+id,headed:false,waitSeconds:30,pythonPath:'fixture'});
const checkpoint=(c:MetaCommand,url:string|null)=>({jobId:c.jobId,requestId:c.requestId,stage:c.stage,prompt:c.prompt,references:c.references.map(r=>({path:r.path,sha256:r.sha256,role:r.role})),sendAttempted:true,identityBound:!!url,conversationUrl:url});
const capability={maxConcurrency:2,verified:true,reason:'injected verified fixture only'};

test('the broker exposes no capability proof: the in-flight cap is the owner-chosen queue setting (recorded expectation change)',()=>{
 const transport:MetaBrokerTransport={async run(){return {type:'waiting'};},async close(){}};
 const broker=createMetaBrokerRunner({transport});assert.equal('capability' in broker,false);
});
test('one transport serializes send/binding while two independent provider jobs wait and finish out of order',async()=>{
 const submitted=new Set<string>(),received:string[]=[],persisted:string[]=[],calls:string[]=[];let active=0,maxActive=0;
 const transport:MetaBrokerTransport={async run(c,emit){active++;maxActive=Math.max(active,maxActive);calls.push(c.requestId+':'+c.operation);const cp=checkpoint(c,'https://www.meta.ai/prompt/'+c.requestId);
  if(c.operation==='generate'){await emit({type:'submitting',checkpoint:{...cp,conversationUrl:null}});assert.ok(persisted.includes(c.requestId+':submitting'),'durable callback must run before simulated Enter');submitted.add(c.requestId);await emit({type:'submitted',checkpoint:cp});active--;return {type:'waiting',checkpoint:cp};}
  assert.equal(submitted.size,2,'both jobs must have been sent before any result');active--;return {type:'result',checkpoint:{...cp,completed:true,textPath:'/fixture/'+c.requestId}};
 },async close(){}};
 const broker=createMetaBrokerRunner({transport,capability});const save=(c:MetaCommand)=>(e:MetaEvent)=>persisted.push(c.requestId+':'+e.type);
 const a=command('a'),b=command('b');await Promise.all([broker(a,save(a),signal()),broker(b,save(b),signal())]);assert.equal(maxActive,1);assert.equal(submitted.size,2);
 for(const c of [b,a]){const result=await broker({...c,operation:'resume',checkpoint:checkpoint(c,'https://www.meta.ai/prompt/'+c.requestId)},save(c),signal());received.push(String(result.checkpoint?.requestId));}
 assert.deepEqual(received,['b','a']);assert.deepEqual(calls,['a:generate','b:generate','b:resume','a:resume']);await broker.close();
});
test('unknown submission blocks later sends; resume never sends the same request again',async()=>{
 let sends=0;const transport:MetaBrokerTransport={async run(c,emit){if(c.operation==='generate')sends++;const cp=checkpoint(c,null);await emit({type:'submitting',checkpoint:cp});return {type:'waiting',checkpoint:cp};},async close(){}};
 const broker=createMetaBrokerRunner({transport,capability}),a=command('a');await broker(a,()=>{},signal());await assert.rejects(broker(command('b'),()=>{},signal()),/Unknown submission/);await assert.rejects(broker(a,()=>{},signal()),/already submitted/);assert.equal(sends,1);await broker.close();
});
test('stale, cross-job, duplicate-conversation and changed prompt/reference receipts fail before ACK',async()=>{
 for(const mutation of [(cp:Record<string,unknown>)=>({...cp,requestId:'other'}),(cp:Record<string,unknown>)=>({...cp,prompt:'truncated'}),(cp:Record<string,unknown>)=>({...cp,references:[]})]){
  let acknowledged=false;const transport:MetaBrokerTransport={async run(c,emit){await emit({type:'submitting',checkpoint:mutation(checkpoint(c,null))});acknowledged=true;return {type:'waiting'};},async close(){}};
  const broker=createMetaBrokerRunner({transport,capability});await assert.rejects(broker(command('a'),()=>{},signal()),/identity|prompt|reference/i);assert.equal(acknowledged,false);await broker.close();
 }
 const transport:MetaBrokerTransport={async run(c,emit){const cp=checkpoint(c,'https://www.meta.ai/prompt/shared');await emit({type:'submitted',checkpoint:cp});return {type:'waiting',checkpoint:cp};},async close(){}};
 const broker=createMetaBrokerRunner({transport,capability});await broker(command('a'),()=>{},signal());await assert.rejects(broker(command('b'),()=>{},signal()),/Conversation/);await broker.close();
});
test('CAPTCHA/limit and failed durable checkpoint fence account admission; abort closes owned transport',async()=>{
 for(const code of ['META_LIMIT','META_SESSION'] as const){const transport:MetaBrokerTransport={async run(c){return {type:'blocked',code,beforeSubmission:true};},async close(){}};const broker=createMetaBrokerRunner({transport,capability});await broker(command('a'),()=>{},signal());await assert.rejects(broker(command('b'),()=>{},signal()),/manual action/);await broker.close();}
 let closed=0;const transport:MetaBrokerTransport={async run(c,emit){await emit({type:'submitting',checkpoint:checkpoint(c,null)});return {type:'waiting'};},async close(){closed++;}};
 const broker=createMetaBrokerRunner({transport,capability});await assert.rejects(broker(command('a'),()=>{throw Error('durable commit failed');},signal()),/durable commit/);await assert.rejects(broker(command('b'),()=>{},signal()),/manual action/);await broker.close();assert.ok(closed>=1);
 const stopped=new AbortController();stopped.abort();await assert.rejects(broker(command('c'),()=>{},stopped.signal),/stopped|closed/i);
});
test('Python broker reuses one owned session and serial ACKs across scoped requests without opening SDK/browser',()=>{
 const python=['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p))??'python';
 const script=String.raw`
import sys, json
sys.path.insert(0, 'scripts/content')
import meta_broker as broker_module
import meta_worker as worker
from types import SimpleNamespace
events,acks,calls,closed=[],[],[],[]
sessions=[]
def session(command):
    value={'ai':SimpleNamespace(close=lambda:closed.append(True))}
    sessions.append(value)
    return value
def output(event):
    events.append(event)
    if event.get('ack'):acks.append(json.dumps({'operation':'ack','requestId':event['requestId'],'token':event['ack']}))
def operation(command,owned):
    assert owned is sessions[0]
    calls.append((command['requestId'],command['operation']))
    cp={'jobId':command['jobId'],'requestId':command['requestId'],'stage':command['stage'],'prompt':command['prompt'],'references':command['references'],'sendAttempted':True,'identityBound':True,'conversationUrl':'https://www.meta.ai/prompt/'+command['requestId']}
    if command['operation']=='generate':
        worker.emit('submitting',checkpoint={**cp,'conversationUrl':None})
        assert not acks, 'Enter must follow consumed durable ACK'
        worker.emit('submitted',checkpoint=cp)
        assert command['yieldAfterBinding'] is True
    else:
        assert command['yieldAfterBinding'] is False and command['waitSeconds']==2
    worker.emit('waiting',checkpoint=cp)
b=broker_module.Broker(output,lambda:acks.pop(0),session,operation)
def command(key,mode='generate'):
    cp={'sendAttempted':True,'conversationUrl':'https://www.meta.ai/prompt/'+key} if mode=='resume' else None
    return dict(operation=mode,jobId='job-'+key,requestId=key,stage='ugc',prompt='full original '+key,references=[dict(path='fixture',sha256='frozen',role='product')],credentials='never-read-fixture',headed=False,waitSeconds=180,checkpoint=cp)
b.execute(command('a'));b.execute(command('b'));b.execute(command('b','resume'));b.execute(command('a','resume'))
assert len(sessions)==1 and calls==[('a','generate'),('b','generate'),('b','resume'),('a','resume')]
try:b.execute(command('a'))
except RuntimeError:pass
else:raise AssertionError('duplicate request resent')
b.close();assert len(closed)==1
events.clear();acks.clear()
def unknown(c,s):worker.emit('waiting',checkpoint={'jobId':c['jobId'],'requestId':c['requestId'],'stage':c['stage'],'prompt':c['prompt'],'sendAttempted':True,'conversationUrl':None})
u=broker_module.Broker(output,lambda:acks.pop(0),session,unknown);u.execute(command('unknown'))
try:u.execute(command('next'))
except RuntimeError:pass
else:raise AssertionError('unknown submission admitted next job')
u.close()
print('single-session ACK and no-resend fixture PASS')
`;
 assert.match(execFileSync(python,['-c',script],{encoding:'utf8',windowsHide:true,timeout:10000}),/fixture PASS/);
});
test('shared Python worker polls two scoped DOM fixtures out of order without navigation, Enter or SDK sessions',()=>{
 const python=['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p))??'python';
 const script=String.raw`
import sys, tempfile, hashlib, base64
sys.path.insert(0, 'scripts/content')
import meta_worker as worker
from pathlib import Path
from types import SimpleNamespace
from playwright.sync_api import sync_playwright
from unittest.mock import patch
with tempfile.TemporaryDirectory(prefix='broker-dom-fixture-') as root, sync_playwright() as p:
    browser=p.chromium.launch(headless=True)
    try:
        asset=Path(root)/'fixture.png';asset.write_bytes(b'frozen fixture bytes')
        refs=[{'path':str(asset),'sha256':hashlib.sha256(asset.read_bytes()).hexdigest(),'role':role} for role in ['presenter','product']]
        session={'ai':SimpleNamespace(close=lambda:None),'backend':SimpleNamespace(),'pages':{},'poll_state':{}}
        clocks,events={},[]
        class Page:
            def __init__(self,key):
                self.key=key;self.real=browser.new_page();self.context=self.real.context
                self.real.set_content('<div class="group/user-message"><span class="line-clamp-5">full prompt '+key+'</span><button data-inline-image-id="123"></button><button data-inline-image-id="456"></button></div><div data-testid="assistant-message" data-status="completed"><div class="markdown-content">[POST_TEXT]fixture caption '+key+'[/POST_TEXT]</div><video src="blob:fixture-'+key+'"></video></div>')
            @property
            def url(self):return 'https://www.meta.ai/prompt/'+self.key
            def locator(self,*args):return self.real.locator(*args)
            def is_closed(self):return self.real.is_closed()
            def goto(self,*args,**kwargs):raise AssertionError('scoped result poll must not navigate')
            def wait_for_timeout(self,ms):clocks[self.key]+=ms/1000
            def evaluate(self,js,arg):return base64.b64encode(b'\x00\x00\x00\x18ftypmp42fixture').decode()
        for key in ['a','b']:
            clocks[key]=0.0;session['pages'][key]=Page(key)
        def command(key):
            cp={'jobId':'job-'+key,'requestId':key,'stage':'ugc','prompt':'full prompt '+key,'references':worker.reference_manifest(refs),'referenceIds':['123','456'],'sendAttempted':True,'identityBound':True,'conversationUrl':'https://www.meta.ai/prompt/'+key,'responseCount':0,'baseline':[]}
            return {'operation':'resume','jobId':'job-'+key,'requestId':key,'stage':'ugc','prompt':'full prompt '+key,'references':refs,'checkpoint':cp,'credentials':'never-read','headed':False,'waitSeconds':2,'output':str(Path(root)/key)}
        commands={key:command(key) for key in ['a','b']}
        with patch.object(worker,'create_owned_session',side_effect=AssertionError('cannot create another SDK/browser session')),patch.object(worker,'ready_composer',side_effect=AssertionError('cannot submit during polling')):
            for key in ['b','a']:
                for i in range(7):
                    with patch.object(worker,'time',SimpleNamespace(monotonic=lambda:clocks[key],time=lambda:0)),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((key,kind,kw))):
                        worker.run(commands[key],session)
                    if events[-1][1] in ('result','text'):break
                assert events[-1][1] in ('result','text'),events[-1]
                assert events[-1][2]['checkpoint']['requestId']==key
        completed=[key for key,kind,_ in events if kind=='result']
        assert completed==['b','a'],completed
        assert all(kind!='submitting' for _,kind,_ in events)
        print('scoped DOM out-of-order receipt fixture PASS')
    finally:browser.close()
`;
 assert.match(execFileSync(python,['-c',script],{encoding:'utf8',windowsHide:true,timeout:30000}),/fixture PASS/);
});
