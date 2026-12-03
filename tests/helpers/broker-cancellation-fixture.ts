/** Synthetic provider boundary; uses the real Python broker and physical checkpoints. */
export const cancellationBrokerFixture=String.raw`
import sys,json,os
sys.stdin.reconfigure(encoding='utf-8',errors='strict')
sys.stdout.reconfigure(encoding='utf-8')
from pathlib import Path
sys.path.insert(0,str(Path.cwd()/'scripts/content'))
import meta_broker as module
import meta_worker as worker
from types import SimpleNamespace
base=Path(__file__).parent
def session(command):
    with (base/'sessions.log').open('a') as f:f.write(str(os.getpid())+'\n')
    return {'ai':SimpleNamespace(close=lambda:None)}
def operation(c,s):
    cp={'jobId':c['jobId'],'requestId':c['requestId'],'stage':c['stage'],'sendAttempted':True,'prompt':c['prompt'],'references':c['references'],'conversationUrl':None}
    folder=Path(c['output']);folder.mkdir(parents=True,exist_ok=True)
    worker.atomic_json(folder/(c['stage']+'-checkpoint.json'),cp)
    original=worker.atomic_json
    def write(path,value):
        name=str(path)
        if 'FAIL_PROOF' in (c['prompt']+' '+c.get('fixtureMode','')) and '-cancellation-' in name:raise OSError('fixture proof write failure')
        if 'FAIL_FALSE' in (c['prompt']+' '+c.get('fixtureMode','')) and name.endswith('-checkpoint.json') and value.get('submissionCancellation'):raise OSError('fixture false checkpoint failure')
        original(path,value)
        if 'FAIL_AFTER_FALSE' in (c['prompt']+' '+c.get('fixtureMode','')) and name.endswith('-checkpoint.json') and value.get('submissionCancellation'):raise OSError('fixture crash after false checkpoint')
    worker.atomic_json=write
    try:
        worker.emit('submitting',checkpoint=cp)
        with (base/'enter.log').open('a') as f:f.write(c['requestId']+'\n')
        worker.emit('waiting',checkpoint=cp)
    finally:worker.atomic_json=original
active={}
def output(event):
    prompt=active.get('prompt','')+' '+active.get('fixtureMode','')
    if event['type']=='submission_cancelled':
        if 'CORRUPT_' in prompt:
            cp=event['checkpoint'];token=cp['submissionCancellation']['token'];folder=Path(active['output'])
            if 'CORRUPT_PROMPT' in prompt:cp['prompt']='corrupted prompt'
            if 'CORRUPT_REF' in prompt:cp['references']=[]
            if 'CORRUPT_COMPLETED' in prompt:cp['completed']=True;cp['downloadedPath']='foreign-result'
            receipt_path=folder/(active['stage']+'-cancellation-'+token+'.json')
            receipt=json.loads(receipt_path.read_text(encoding='utf-8'));receipt['checkpoint']=cp
            worker.atomic_json(receipt_path,receipt);worker.atomic_json(folder/(active['stage']+'-checkpoint.json'),cp)
            if 'CORRUPT_INTENT' in prompt:worker.atomic_json(folder/(active['stage']+'-rejection-'+token+'.json'),{})
        if 'WRONG_SEQUENCE' in prompt:event={**event,'type':'waiting'}
    print(json.dumps(event,ensure_ascii=False),flush=True)
def read():
    line=sys.stdin.readline()
    if line:
        value=json.loads(line)
        if value.get('operation')=='reject-before-submit':
            if 'FAIL_ARCHIVE' in (active.get('prompt','')+' '+active.get('fixtureMode','')):
                (Path(active['output'])/(active['stage']+'-pending-'+value['token']+'.json')).write_text('prior evidence',encoding='utf-8')
            if 'WRONG_TOKEN' in (active.get('prompt','')+' '+active.get('fixtureMode','')):value['token']='wrong-token'
            if 'WRONG_HASH' in (active.get('prompt','')+' '+active.get('fixtureMode','')):value['pendingSha256']='0'*64
            line=json.dumps(value)
        elif value.get('operation')=='ack' and 'FAIL_ACK' in (active.get('prompt','')+' '+active.get('fixtureMode','')):
            raise OSError('fixture cancellation ACK loss')
    return line
b=module.Broker(output,read,session_factory=session,run_operation=operation)
try:
    for line in sys.stdin:
        active=json.loads(line)
        b.execute(active)
finally:b.close()
`;
