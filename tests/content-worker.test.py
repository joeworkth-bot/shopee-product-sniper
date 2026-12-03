import importlib.util
from pathlib import Path
import tempfile
import unittest
import hashlib

spec = importlib.util.spec_from_file_location('meta_worker', Path(__file__).parents[1] / 'scripts/content/meta_worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WorkerSafety(unittest.TestCase):
    def test_composer_readback_never_gates_verified_attachments(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                page.set_content('<div contenteditable="true">text normalized by Meta</div><img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22%3E%3C/svg%3E">')
                page.wait_for_function('document.querySelector("img").complete&&document.querySelector("img").naturalWidth>0')
                sources=set(page.locator('img').evaluate_all('(xs)=>xs.map(x=>x.currentSrc)'))
                worker.verify_submission_inputs(page,page.locator('[contenteditable]'),'frozen original',sources)
                page.locator('img').evaluate('(el)=>el.remove()')
                with self.assertRaises(worker.PreSubmitInputError):worker.verify_submission_inputs(page,page.locator('[contenteditable]'),'frozen original',sources)
            finally:browser.close()

    def test_input_safety_errors_remain_distinct_from_ordinary_composer_failures(self):
        from types import SimpleNamespace
        composer=SimpleNamespace(evaluate=lambda _: 'TEXTAREA',input_value=lambda: 'changed input')
        with self.assertRaises(worker.PreSubmitInputError):
            worker.verify_submission_inputs(SimpleNamespace(locator=lambda _:SimpleNamespace(evaluate_all=lambda _:[])),composer,'frozen original',set())
        self.assertIsInstance(worker.PreSubmitInputError('input mismatch'),worker.PreSubmitAdapterError)
        self.assertNotIsInstance(worker.PreSubmitAdapterError('composer temporarily unavailable'),worker.PreSubmitInputError)

    def test_pre_send_input_holds_are_structured_and_never_send(self):
        import json
        from types import SimpleNamespace
        from unittest.mock import patch
        for fault in ('prompt','parent','parent-final','analysis-parent','thumbnails','ordinary'):
            with self.subTest(fault=fault),tempfile.TemporaryDirectory() as root:
                photo=Path(root)/'reference.png';photo.write_bytes(b'fixture');clock=[0.0];events=[];sent=[]
                stage='analysis' if fault=='analysis-parent' else 'caption' if fault.startswith('parent') else 'ugc'
                class Page:
                    url='https://www.meta.ai/prompt/original'
                    def is_closed(self):return False
                    def goto(self,*args,**kwargs):pass
                    def locator(self,*args):return SimpleNamespace(inner_text=lambda:'',evaluate_all=lambda *_:[])
                    def wait_for_timeout(self,ms):clock[0]+=ms/1000
                page=Page();refs=[{'path':str(photo),'role':role,'sha256':hashlib.sha256(b'fixture').hexdigest()} for role in ('presenter','product')]
                checkpoint={'jobId':'j','requestId':'r','stage':stage,'prompt':'original','sendAttempted':False}
                command={'output':root,'stage':stage,'jobId':'j','requestId':'r','prompt':'original','parentPrompt':'parent','conversationUrl':page.url,'references':refs,'checkpoint':checkpoint,'operation':'generate','waitSeconds':1}
                if fault=='analysis-parent': command['analysisRepair']=True
                session={'backend':SimpleNamespace(),'ai':object(),'pages':{'r':page},'poll_state':{}}
                files=SimpleNamespace(set_input_files=lambda *_:None);composer=SimpleNamespace(fill=lambda *_:None,press=lambda *_:sent.append(True))
                error=worker.PreSubmitInputError('frozen input mismatch') if fault=='prompt' else worker.PreSubmitAdapterError('composer unavailable') if fault=='ordinary' else None
                with patch.object(worker,'account_limit_visible',return_value=False),patch.object(worker,'ready_composer',return_value=(files,composer)),patch.object(worker,'wait_for_parent_prompt',return_value=fault not in ('parent','analysis-parent')) as parent_wait,patch.object(worker,'user_prompt_matches',return_value=False),patch.object(worker,'verify_submission_inputs',side_effect=error),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):
                    if fault in ('prompt','ordinary'):
                        command['stage']=checkpoint['stage']='caption'
                    worker.run(command,session)
                    if fault=='analysis-parent': parent_wait.assert_called_once()
                self.assertFalse(sent);self.assertEqual(events[-1][0],'blocked')
                if fault=='ordinary':self.assertNotIn('code',events[-1][1])
                else:
                    self.assertEqual(events[-1][1]['code'],'META_INPUT');self.assertTrue(events[-1][1]['beforeSubmission'])
                    saved=json.loads((Path(root)/(command['stage']+'-checkpoint.json')).read_text());self.assertEqual(saved['blockedCode'],'META_INPUT');self.assertFalse(saved['sendAttempted'])

    def test_visible_quota_excludes_user_history_hidden_and_navigation(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                page.set_content('''<nav>You reached your limit.</nav><div class="group/user-message"><span>You reached your limit.</span></div><div data-testid="assistant-message"><span>You reached your limit.</span></div><div style="display:none">Upgrade to do more</div><div data-testid="assistant-message"><span>Here is your caption about limits.</span></div>''')
                self.assertFalse(worker.account_limit_visible(page,1))
                self.assertFalse(worker.account_limit_visible(page,None))
                for message in ('You reached your limit.','Upgrade to do more','You’ve run out of credits','โควตาสร้างวิดีโอหมด'):
                    page.locator('[data-testid="assistant-message"]').nth(1).locator('span').evaluate('(el,text)=>el.textContent=text',message)
                    self.assertTrue(worker.account_limit_visible(page,1),message)
            finally:
                browser.close()

    def test_p63_a1_session_changes_fence_before_dispatch(self):
        from types import SimpleNamespace
        from unittest.mock import patch

        for fault, expected in [('captcha', 'META_SESSION'), ('captcha-with-composer', 'META_SESSION'),
                                ('redirect', 'META_SESSION'), ('quota', 'META_LIMIT'),
                                ('attachment-challenge', 'META_SESSION')]:
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as root:
                clock, events, actions = [0.0], [], []

                class Page:
                    url = 'https://www.meta.ai/'
                    screenshot = None
                    visits = 0
                    submitted_attachment = False

                    def goto(self, *_args, **_kwargs):
                        self.visits += 1
                        if self.visits > 1 and fault == 'redirect':
                            self.url = 'https://fixture.invalid/'

                    def wait_for_timeout(self, milliseconds):
                        clock[0] += milliseconds / 1000

                    def locator(self, selector):
                        if selector == 'body':
                            challenged = ((self.visits > 1 and fault.startswith('captcha')) or
                                          (self.submitted_attachment and fault == 'attachment-challenge'))
                            return SimpleNamespace(inner_text=lambda: 'Verify you are human' if challenged else '')
                        return self

                    def filter(self, **_kwargs): return self
                    def count(self): return int(fault == 'attachment-challenge' or self.visits > 1 and fault != 'captcha')
                    def is_enabled(self): return True
                    def is_closed(self): return False
                    def close(self): actions.append('close')
                    def fill(self, *_args): actions.append('fill')
                    def press(self, key): actions.append(key)
                    def evaluate_all(self, *_args): return ['image'] if self.submitted_attachment else []
                    def set_input_files(self, *_args): self.submitted_attachment = True

                page = Page()
                session = {'backend': SimpleNamespace(), 'ai': object(), 'pages': {'request': page}, 'poll_state': {}}
                checkpoint = {'jobId': 'job', 'requestId': 'request', 'stage': 'copy', 'sendAttempted': False}
                ref = Path(root) / 'reference.png'
                ref.write_bytes(b'fixture')
                command = {'jobId': 'job', 'requestId': 'request', 'stage': 'copy', 'prompt': 'original',
                           'operation': 'generate', 'waitSeconds': 1, 'output': root,
                           'references': [{'path': str(ref), 'role': 'product', 'sha256': hashlib.sha256(b'fixture').hexdigest()}],
                           'checkpoint': checkpoint}
                with patch.object(worker, 'account_limit_visible', side_effect=lambda *_: fault == 'quota' and page.visits > 1), \
                     patch.object(worker, 'verify_submission_inputs'), \
                     patch.object(worker.time, 'monotonic', side_effect=lambda: clock[0]), \
                     patch.object(worker, 'emit', side_effect=lambda kind, **values: events.append((kind, values))):
                    worker.run(command, session)
                self.assertEqual([kind for kind, _ in events], ['blocked'])
                self.assertEqual(events[0][1]['code'], expected)
                self.assertTrue(events[0][1]['beforeSubmission'])
                self.assertIs(events[0][1]['checkpoint']['sendAttempted'], False)
                self.assertEqual(actions, ['fill', 'close'] if fault == 'attachment-challenge' else ['close'])
                self.assertFalse(session.get('broken'))

    def test_p63_a1_broker_evicts_only_proven_safe_peers(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        with patch.dict(sys.modules, {'meta_worker': worker}):
            spec = importlib.util.spec_from_file_location('p63_review_broker', Path(worker.__file__).with_name('meta_broker.py'))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
        names = ['unknown', 'missing-marker', 'bound-1', 'unsent', *[f'bound-{n}' for n in range(2, 6)]]
        closed = []
        pages = {name: SimpleNamespace(is_closed=lambda: False, close=lambda n=name: closed.append(n)) for name in names}
        session = {'pages': pages, 'poll_state': {name: {} for name in names}}

        def run(command, owned):
            self.assertEqual(command['operation'], 'resume')
            owned['pages'][command['requestId']] = SimpleNamespace()

        broker = module.Broker(emit=lambda *_: None, session_factory=lambda _: session, run_operation=run)
        for name in names:
            checkpoint = {'sendAttempted': True, 'identityBound': True, 'conversationUrl': f'https://www.meta.ai/prompt/{name}'}
            if name == 'unknown': checkpoint = {'sendAttempted': True}
            if name == 'missing-marker': checkpoint = {}
            if name == 'unsent': checkpoint = {'sendAttempted': False}
            broker.requests[name] = {'identity': (name,), 'checkpoint': checkpoint}
        proof = dict(broker.requests['bound-1']['checkpoint'])
        broker.execute({'requestId': 'resume', 'jobId': 'resume', 'stage': 'copy', 'prompt': 'original',
                        'references': [], 'operation': 'resume', 'credentials': 'fixture', 'headed': False,
                        'waitSeconds': 1, 'checkpoint': {'sendAttempted': True}})
        self.assertEqual(len(pages), 8)
        self.assertEqual(closed, ['bound-1'])
        self.assertNotIn('bound-1', session['poll_state'])
        self.assertEqual(broker.requests['bound-1']['checkpoint'], proof)
        self.assertTrue({'unknown', 'missing-marker', 'resume'} <= pages.keys())

    def test_quota_checkpoint_preserves_identity_and_only_exact_conversation(self):
        from unittest.mock import patch
        from types import SimpleNamespace
        import json
        for matches in (True,False):
            with tempfile.TemporaryDirectory() as root:
                cp={'jobId':'j','requestId':'r','stage':'ugc','prompt':'original','sendAttempted':True,'downloadedPath':'preserved.mp4'}
                path=Path(root)/'ugc-checkpoint.json';events=[]
                with patch.object(worker,'user_prompt_matches',return_value=matches),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):
                    worker.emit_account_limit(SimpleNamespace(url='https://www.meta.ai/prompt/exact'),cp,path)
                saved=json.loads(path.read_text(encoding='utf-8'))
                self.assertEqual(saved['blockedCode'],'META_LIMIT');self.assertEqual(saved['downloadedPath'],'preserved.mp4')
                self.assertEqual(saved.get('conversationUrl'),'https://www.meta.ai/prompt/exact' if matches else None)
                self.assertEqual(events[0][1]['code'],'META_LIMIT')

    def test_caption_parent_waits_for_hydration_and_rejects_timeout(self):
        from unittest.mock import patch
        from types import SimpleNamespace
        for hydrated in (True, False):
            clock=[0.0]
            page=SimpleNamespace(wait_for_timeout=lambda ms:clock.__setitem__(0,clock[0]+ms/1000))
            with patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]),patch.object(worker,'user_prompt_matches',side_effect=lambda p,prompt,latest:hydrated and clock[0]>=2):
                self.assertEqual(worker.wait_for_parent_prompt(page,'original',timeout_seconds=3),hydrated)
                self.assertGreaterEqual(clock[0],2)
                self.assertLessEqual(clock[0],3)

    def test_cover_commits_parent_and_baseline_before_entering_original_chat(self):
        import json
        from playwright.sync_api import sync_playwright
        from types import SimpleNamespace
        from unittest.mock import patch
        with sync_playwright() as p, tempfile.TemporaryDirectory() as root:
            browser = p.chromium.launch(headless=True)
            try:
                url = 'https://www.meta.ai/prompt/original'
                real = browser.new_page()
                folder = Path(root)
                reference = folder / 'reference.png'
                reference.write_bytes(b'ref')
                refs = worker.reference_manifest([{'path':str(reference),'role':role,'sha256':hashlib.sha256(b'ref').hexdigest()}
                                                  for role in ('presenter','product')])
                history = ('<div class="group/user-message"><span class="line-clamp-5">plan</span></div>'
                           '<div data-testid="assistant-message"><img src="blob:prior"></div>')
                next_user = '<div class="group/user-message"><span class="line-clamp-5">cover</span></div>'
                sent, events = [], []
                page = SimpleNamespace(url=url, is_closed=lambda:False, locator=real.locator,
                                       goto=lambda *_args, **_kwargs:real.set_content(history))
                command = {'output':root,'stage':'cover','jobId':'j','requestId':'r','operation':'generate',
                           'prompt':'cover','conversationUrl':url,'parentRequestId':'plan-id','parentPrompt':'plan',
                           'references':refs,'waitSeconds':2,'yieldAfterBinding':True}
                checkpoint_path = folder / 'cover-checkpoint.json'
                command['checkpoint'] = {'jobId':'j','requestId':'r','stage':'cover','sendAttempted':False}
                session = {'backend':object(),'ai':object(),'pages':{'r':page},'poll_state':{}}

                def enter(key):
                    self.assertEqual(key, 'Enter')
                    self.assertEqual(events[-1], 'submitting')
                    receipt = json.loads(checkpoint_path.read_text(encoding='utf-8'))
                    self.assertEqual(receipt['parentRequestId'], 'plan-id')
                    self.assertEqual(receipt['conversationUrl'], url)
                    self.assertEqual(receipt['responseCount'], 1)
                    self.assertIn('blob:prior', receipt['baseline'])
                    self.assertTrue(receipt['sendAttempted'])
                    sent.append(key)
                    real.set_content(history + next_user)

                composer = SimpleNamespace(fill=lambda _prompt:None, press=enter)
                with patch.object(worker,'ready_composer',return_value=(None,composer)), patch.object(worker,'emit',side_effect=lambda kind,**_values:events.append(kind)):
                    worker.run(command,session)
                self.assertEqual(sent, ['Enter'])
                self.assertEqual(events[-1], 'waiting')
                self.assertTrue(json.loads(checkpoint_path.read_text(encoding='utf-8'))['identityBound'])
                with self.assertRaisesRegex(RuntimeError, 'continuation identity'):
                    worker.run({**command,'operation':'resume','parentRequestId':'wrong'},session)
                with self.assertRaisesRegex(RuntimeError, 'exceeds direct workflow bounds'):
                    worker.run({'output':root,'stage':'analysis','nativePlan':True,'jobId':'j','requestId':'r-big','operation':'generate','prompt':'x'*60001,'references':refs,'waitSeconds':1},session)
            finally:
                browser.close()

    def test_real_dom_adapter_receives_video_and_caption_in_either_order_without_send(self):
        from playwright.sync_api import sync_playwright
        from unittest.mock import patch
        from types import SimpleNamespace
        import json, base64
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                for order in ('text-first','video-first','video-only-terminal','video-only-waiting','later-user'):
                    with self.subTest(order=order),tempfile.TemporaryDirectory(prefix='sniper-direct-dom-') as root:
                        folder=Path(root);photo=folder/'p.png';photo.write_bytes(b'fixture');credential=folder/'c.bin';credential.write_bytes(b'fixture')
                        real=browser.new_page();clock=[0.0];events=[];url='https://www.meta.ai/prompt/fixture'
                        class Page:
                            @property
                            def url(self):return url
                            def locator(self,selector):return real.locator(selector)
                            def goto(self,*_args,**_kwargs):self.render()
                            def render(self):
                                text='[POST_TEXT]แคปชั่น #รองเท้า #แฟชั่น #แต่งตัว[/POST_TEXT]' if order=='text-first' or order=='video-first' and clock[0]>=20 else ''
                                media='<video src="blob:fixture"></video>' if order!='text-first' or clock[0]>=20 else ''
                                terminal=' data-status="completed"' if order=='video-only-terminal' and clock[0]>=20 else ''
                                later='<div class="group/user-message"><span class="line-clamp-5">someone else</span></div>' if order=='later-user' else ''
                                real.set_content('<div class="group/user-message"><span class="line-clamp-5">original</span></div>'+later+'<div data-testid="assistant-message"'+terminal+'><div class="markdown-content">'+text+'</div><button aria-label="Copy"></button>'+media+'</div>')
                            def wait_for_timeout(self,ms):clock[0]+=ms/1000;self.render()
                            def evaluate(self,js,arg):return base64.b64encode(b'\x00\x00\x00\x18ftypmp42fixture').decode()
                        class Backend:
                            def __init__(self,**_kwargs):self._page=Page()
                            def setup(self):pass
                            def close(self):pass
                        class AI:
                            def __init__(self,**_kwargs):pass
                            def close(self):pass
                        command={'output':root,'stage':'ugc','jobId':'j','requestId':'r','operation':'resume','prompt':'original','credentials':str(credential),'references':[{'path':str(photo),'role':role,'sha256':hashlib.sha256(b'fixture').hexdigest()} for role in ('presenter','product')],'headed':False,'waitSeconds':40,'checkpoint':{'jobId':'j','requestId':'r','stage':'ugc','prompt':'original','sendAttempted':True,'conversationUrl':url,'responseCount':0,'baseline':[]}}
                        with patch('importlib.metadata.version',return_value='5.3.0'),patch('metaai_api.MetaAI',AI),patch('metaai_api.playwright_backend.PlaywrightBackend',Backend),patch.object(worker,'protect',return_value=json.dumps({'datr':'f','ecto_1_sess':'f'}).encode()),patch.object(worker,'time',SimpleNamespace(monotonic=lambda:clock[0],time=lambda:0)),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):worker.run(command)
                        self.assertNotIn('submitting',[e[0] for e in events])
                        if order in ('video-only-waiting','later-user'):
                            self.assertEqual(events[-1][0],'waiting')
                            self.assertEqual((folder/'video.mp4').exists(),order=='video-only-waiting')
                        else:
                            self.assertEqual(events[-1][0],'result',events)
                            self.assertGreaterEqual(clock[0],20)
                            self.assertEqual(sum(e[0]=='video_saved' for e in events),1)
                            self.assertEqual((folder/'response.txt').read_text(encoding='utf-8')!='',order!='video-only-terminal')
                        real.close()
            finally:browser.close()

    def test_owned_inline_result_without_conversation_url_is_read_immediately(self):
        from playwright.sync_api import sync_playwright
        from unittest.mock import patch
        from types import SimpleNamespace
        import json,base64
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                with tempfile.TemporaryDirectory() as root:
                    real=browser.new_page();clock=[0.0];events=[];photo=Path(root)/'p.png';photo.write_bytes(b'fixture');credentials=Path(root)/'c.bin';credentials.write_bytes(b'fixture')
                    def render():real.set_content('<div class="group/user-message"><span class="line-clamp-5">original</span></div><div data-testid="assistant-message"><div class="markdown-content">[POST_TEXT]caption #shoe #style[/POST_TEXT]</div><video src="blob:fixture"></video></div>')
                    class Page:
                        url='https://www.meta.ai/'
                        context=SimpleNamespace(pages=[])
                        def locator(self,selector):return real.locator(selector)
                        def goto(self,*a,**kw):real.set_content('')
                        def is_closed(self):return False
                        def wait_for_timeout(self,ms):clock[0]+=ms/1000
                        def evaluate(self,js,arg):return base64.b64encode(b'\x00\x00\x00\x18ftypmp42fixture').decode()
                    class Backend:
                        def __init__(self,**kw):self._page=Page()
                        def setup(self):pass
                        def close(self):pass
                    class AI:
                        def __init__(self,**kw):pass
                        def close(self):pass
                    def press_with_durable_intent(key):
                        pending=json.loads((Path(root)/'ugc-checkpoint.json').read_text())
                        self.assertTrue(pending.get('sendAttempted'))
                        self.assertNotIn('dispatchCompletedAt',pending,'pre-Enter intent is not dispatch proof')
                        render()
                    composer=SimpleNamespace(fill=lambda text:None,press=press_with_durable_intent)
                    command={'output':root,'stage':'ugc','jobId':'j','requestId':'r','operation':'generate','prompt':'original','credentials':str(credentials),'references':[{'path':str(photo),'role':role,'sha256':hashlib.sha256(b'fixture').hexdigest()} for role in ('presenter','product')],'headed':False,'waitSeconds':180,'checkpoint':None}
                    def upload(paths):
                        real.set_content('<img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22%3E%3C/svg%3E#one"><img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%222%22 height=%222%22%3E%3C/svg%3E#two">')
                    files=SimpleNamespace(set_input_files=upload)
                    # Upload controls are covered separately; this exercises the real result DOM without navigation.
                    with patch('importlib.metadata.version',return_value='5.3.0'),patch('metaai_api.MetaAI',AI),patch('metaai_api.playwright_backend.PlaywrightBackend',Backend),patch.object(worker,'ready_composer',return_value=(files,composer)),patch.object(worker,'verify_submission_inputs'),patch.object(worker,'protect',return_value=b'{}'),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]),patch.object(worker.time,'time',return_value=0),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):worker.run(command)
                    self.assertEqual(events[-1][0],'result',events)
                    self.assertIn('dispatchCompletedAt',json.loads((Path(root)/'ugc-checkpoint.json').read_text()),'dispatch proof is persisted after Enter returns')
                    self.assertLess(clock[0],180)
                    self.assertEqual(sum(kind=='submitting' for kind,_ in events),1)
                    failed_folder=Path(root)/'failed-enter'
                    failed_command={**command,'output':str(failed_folder),'requestId':'failed-enter'}
                    def fail_press(key):raise RuntimeError('fixture Enter failed')
                    failed_composer=SimpleNamespace(fill=lambda text:None,press=fail_press)
                    with patch('importlib.metadata.version',return_value='5.3.0'),patch('metaai_api.MetaAI',AI),patch('metaai_api.playwright_backend.PlaywrightBackend',Backend),patch.object(worker,'ready_composer',return_value=(files,failed_composer)),patch.object(worker,'verify_submission_inputs'),patch.object(worker,'protect',return_value=b'{}'),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]),patch.object(worker.time,'time',return_value=0),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):worker.run(failed_command)
                    failed_checkpoint=json.loads((failed_folder/'ugc-checkpoint.json').read_text())
                    self.assertTrue(failed_checkpoint.get('sendAttempted'),'failed Enter retains original unknown intent')
                    self.assertNotIn('dispatchCompletedAt',failed_checkpoint,'failed Enter never gets dispatch proof')
                    real.close()
            finally:browser.close()

    def test_unbound_resume_reads_only_and_pauses_on_session_challenge(self):
        from unittest.mock import patch
        from types import SimpleNamespace
        for body in ('','Verify you are human'):
            with self.subTest(body=body),tempfile.TemporaryDirectory() as root:
                clock=[0.0];events=[];credentials=Path(root)/'c.bin';credentials.write_bytes(b'fixture')
                class Locator:
                    def inner_text(self):return body
                    def evaluate_all(self,*a):return []
                class Page:
                    url='https://www.meta.ai/'
                    context=SimpleNamespace(pages=[])
                    def locator(self,*a):return Locator()
                    def is_closed(self):return False
                    def wait_for_timeout(self,ms):clock[0]+=ms/1000
                class Backend:
                    def __init__(self,**kw):self._page=Page()
                    def setup(self):pass
                class AI:
                    def __init__(self,**kw):pass
                    def close(self):pass
                cp={'jobId':'j','requestId':'r','stage':'ugc','prompt':'original','sendAttempted':True,'blockedCode':'META_SESSION','conversationUrl':None}
                cmd={'output':root,'stage':'ugc','jobId':'j','requestId':'r','operation':'resume','prompt':'original','credentials':str(credentials),'references':[],'headed':False,'waitSeconds':30,'checkpoint':cp}
                with patch('importlib.metadata.version',return_value='5.3.0'),patch('metaai_api.MetaAI',AI),patch('metaai_api.playwright_backend.PlaywrightBackend',Backend),patch.object(worker,'reference_manifest',return_value=[{'role':'presenter'},{'role':'product'}]),patch.object(worker,'ready_composer',side_effect=AssertionError('Resume must never open composer')) as composer,patch.object(worker,'protect',return_value=b'{}'),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):worker.run(cmd)
                composer.assert_not_called();self.assertEqual(sum(k=='submitting' for k,_ in events),0)
                self.assertEqual(events[-1][0],'blocked' if body else 'waiting')
                if body:self.assertEqual(events[-1][1]['code'],'META_SESSION');self.assertEqual(cp['blockedCode'],'META_SESSION')
                else:
                    import json
                    self.assertNotIn('blockedCode',cp)
                    self.assertNotIn('blockedCode',json.loads((Path(root)/'ugc-checkpoint.json').read_text(encoding='utf-8')))

    def test_null_or_non_string_conversation_url_is_unbound(self):
        for value in (None,False,12,{},[], ''):
            self.assertFalse(worker.conversation_url(value))

    def test_latest_prompt_must_also_be_unique(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                message='<div class="group/user-message"><span class="line-clamp-5">original</span></div>'
                page.set_content(message)
                self.assertTrue(worker.user_prompt_matches(page,'original',latest=True))
                page.set_content(message+message)
                self.assertFalse(worker.user_prompt_matches(page,'original',latest=True))
                page.set_content(message+'<div class="group/user-message"><span class="line-clamp-5">later</span></div>')
                self.assertFalse(worker.user_prompt_matches(page,'original',latest=True))
            finally:browser.close()

    def test_partial_video_waits_for_text_or_explicit_terminal(self):
        self.assertFalse(worker.direct_result_ready(True,'working',False,False,30))
        self.assertFalse(worker.direct_result_ready(False,'[POST_TEXT]caption[/POST_TEXT]',False,True,30))
        self.assertTrue(worker.direct_result_ready(True,'[POST_TEXT]caption[/POST_TEXT]',False,False,8))
        self.assertFalse(worker.direct_result_ready(True,'[POST_TEXT]caption[/POST_TEXT]',True,True,30))
        self.assertTrue(worker.direct_result_ready(True,'',False,True,8))

    def test_caption_skips_attachment_requirement_without_prompt_readback(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page();page.set_content('<textarea>แก้ข้อความ</textarea>')
                worker.verify_submission_inputs(page,page.locator('textarea'),'แก้ข้อความ',set(),require_attachments=False)
                worker.verify_submission_inputs(page,page.locator('textarea'),'ผิด',set(),require_attachments=False)
                with self.assertRaises(worker.PreSubmitAdapterError):worker.verify_submission_inputs(page,page.locator('textarea'),'แก้ข้อความ',set())
            finally:browser.close()

    def test_checkpoint_storage_failure_proves_no_enter_and_keeps_pre_send_state(self):
        import json
        from unittest.mock import patch
        events=[]
        class Locator:
            def __init__(self,selector=''):self.selector=selector;self.pressed=0
            def inner_text(self):return 'ไทย' if self.selector=='composer' else ''
            def evaluate(self,_js,*_args):return [] if self.selector=='body' else 'DIV'
            def evaluate_all(self,_js):return ['blob:attached'] if self.selector=='img' and 'filter' in _js else []
            def count(self):return 0
            def set_input_files(self,_paths):events.append('attach')
            def fill(self,_text):events.append('fill')
            def press(self,_key):self.pressed+=1
        class Page:
            url='https://www.meta.ai/'
            def goto(self,*_args,**_kwargs):pass
            def locator(self,selector):return Locator(selector)
            def wait_for_timeout(self,_ms):pass
        class Backend:
            def __init__(self,**_kwargs):self._page=Page()
            def setup(self):pass
            def close(self):pass
        class AI:
            def __init__(self,**_kwargs):pass
            def close(self):self._browser.close()
        with tempfile.TemporaryDirectory(prefix='sniper-worker-disk-') as root:
            folder=Path(root);photo=folder/'photo.png';photo.write_bytes(b'fixture');credential=folder/'private.bin';credential.write_bytes(b'fixture')
            command={'output':root,'stage':'analysis','jobId':'j','requestId':'r','operation':'generate','prompt':'ไทย','credentials':str(credential),'references':[{'path':str(photo),'role':'product','sha256':hashlib.sha256(b'fixture').hexdigest()}],'headed':False,'waitSeconds':1}
            composer=Locator('composer')
            with patch('importlib.metadata.version',return_value='5.3.0'),patch('metaai_api.MetaAI',AI),patch('metaai_api.playwright_backend.PlaywrightBackend',Backend),patch.object(worker,'protect',return_value=json.dumps({'datr':'fixture','ecto_1_sess':'fixture'}).encode()),patch.object(worker,'ready_composer',return_value=(Locator(),composer)),patch.object(worker,'atomic_json',side_effect=OSError('disk unavailable')) as atomic,patch.object(worker,'emit') as emit:
                worker.run(command)
                atomic.assert_called_once()
                self.assertEqual(events,['fill','attach'])
                self.assertEqual(composer.pressed,0);self.assertEqual(emit.call_args.args[0],'blocked');self.assertTrue(emit.call_args.kwargs['beforeSubmission']);self.assertEqual(emit.call_args.kwargs['checkpoint'],{})

    def test_utf8_jsonl_process_preserves_non_ascii_input_paths_and_credentials(self):
        import json, subprocess, sys
        with tempfile.TemporaryDirectory(prefix='sniper-worker-utf8-') as root:
            folder=Path(root);datr=folder/'ทดสอบ-datr.txt';ecto=folder/'ทดสอบ-session.txt';target=folder/'private.bin'
            datr.write_text('ไทย中文→',encoding='utf-8');ecto.write_text('fixture-session',encoding='utf-8')
            command={'operation':'import-credentials','datr':str(datr),'ecto_1_sess':str(ecto),'destination':str(target)}
            result=subprocess.run([sys.executable,'-u',worker.__file__],input=(json.dumps(command,ensure_ascii=False)+'\n').encode('utf-8'),capture_output=True,timeout=15)
            self.assertEqual(result.returncode,0,result.stdout.decode('utf-8'));self.assertEqual(json.loads(result.stdout)['type'],'imported')
            self.assertEqual(json.loads(worker.protect(target.read_bytes(),True))['datr'],'ไทย中文→')

    def test_direct_credentials_are_values_encrypted_and_invalid_input_preserves_previous(self):
        import json, subprocess, sys
        with tempfile.TemporaryDirectory(prefix='sniper-worker-direct-') as root:
            folder=Path(root);target=folder/'private.bin';looks_like_path=folder/'session.txt'
            looks_like_path.write_text('must-not-read-this-file',encoding='utf-8')
            def save(datr,session):
                command={'operation':'save-credentials','datr':datr,'ecto_1_sess':session,'destination':str(target)}
                return subprocess.run([sys.executable,'-u',worker.__file__],input=(json.dumps(command,ensure_ascii=False)+'\n').encode('utf-8'),capture_output=True,timeout=15)
            result=save('  fixture-direct-datr  ',str(looks_like_path))
            self.assertEqual(result.returncode,0)
            self.assertEqual(json.loads(result.stdout)['type'],'imported')
            saved=target.read_bytes()
            self.assertNotIn(b'fixture-direct-datr',saved)
            self.assertNotIn(b'fixture-direct-datr',result.stdout+result.stderr)
            self.assertEqual(json.loads(worker.protect(saved,True)),{'datr':'fixture-direct-datr','ecto_1_sess':str(looks_like_path)})
            for datr,session in [('  ','session'),('datr','bad\nsession'),('datr',42),('datr','x'*16385)]:
                failed=save(datr,session)
                self.assertNotEqual(failed.returncode,0)
                self.assertEqual(target.read_bytes(),saved)

    def test_delayed_hydration_waits_for_unique_controls_without_sending(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                page.set_content('''<script>window.sent=0;setTimeout(()=>{document.body.innerHTML='<input type="file"><input type="file" id="transient"><div data-testid="composer-input" role="textbox" contenteditable="true"></div>';document.querySelector('[role=textbox]').onkeydown=()=>window.sent++;setTimeout(()=>document.querySelector('#transient').remove(),300);},200);</script>''')
                files,composer=worker.ready_composer(page,timeout_seconds=3,stable_seconds=.3)
                self.assertEqual(files.count(),1);self.assertEqual(composer.count(),1);self.assertEqual(page.evaluate('window.sent'),0)
                page.set_content('''<div data-testid="assistant-message"><div class="markdown-content"><div data-testid="thinking-status">Show thinking</div></div><div class="markdown-content"><p>{"visible":"pink shoe"}</p></div><div class="group/assistant-message-actions"><button aria-label="Copy">Copy</button></div></div>''')
                responses=page.locator(worker.ASSISTANT_SELECTOR);self.assertEqual(responses.count(),1);self.assertEqual(worker.authored_text(responses),' {"visible":"pink shoe"}'.strip())
                page.set_content('<div data-testid="assistant-message"><div class="markdown-content">A</div><div class="markdown-content">B</div></div>')
                self.assertEqual(worker.authored_text(page.locator(worker.ASSISTANT_SELECTOR)),'')
                page.set_content('<div role="textbox" contenteditable="true">ไทย</div><img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22%3E%3C/svg%3E">');page.locator('img').wait_for()
                page.wait_for_function('document.querySelector("img").complete&&document.querySelector("img").naturalWidth>0')
                composer=page.locator('[role=textbox]');sources=set(page.locator('img').evaluate_all('(xs)=>xs.map(x=>x.currentSrc)'))
                worker.verify_submission_inputs(page,composer,'ไทย',sources)
                composer.fill('changed')
                worker.verify_submission_inputs(page,composer,'ไทย',sources)
                composer.fill('ไทย');page.locator('img').evaluate('(x)=>x.remove()')
                with self.assertRaises(worker.PreSubmitAdapterError):worker.verify_submission_inputs(page,composer,'ไทย',sources)
                page.set_content('<div class="group/user-message"><div class="line-clamp-5">A\nB</div><button>More</button><span data-slot="tooltip-trigger"><span data-slot="text" class="text-caption-1 cursor-default">Today</span></span></div><div data-testid="assistant-message">other</div>')
                self.assertTrue(worker.user_prompt_matches(page,'A B'));self.assertFalse(worker.user_prompt_matches(page,'other'))
                page.set_content('<div data-testid="assistant-message">A B</div>')
                self.assertFalse(worker.user_prompt_matches(page,'A B'))
                for html in ('<div class="group/user-message"><div class="line-clamp-5"><div>A B</div><div>additional user instructions</div></div></div>','<div class="group/user-message"><div class="line-clamp-5">A B</div><div>additional user instructions</div></div>','<div class="group/user-message"><div class="line-clamp-5">A B</div><div class="line-clamp-5">A B</div></div>'):
                    page.set_content(html);self.assertFalse(worker.user_prompt_matches(page,'A B'))
            finally:browser.close()

    def test_discovery_excludes_baseline_and_waits_on_unknown_or_duplicate_matches(self):
        from unittest.mock import patch
        prefix='https://www.meta.ai/prompt/'
        class Locator:
            def inner_text(self):return ''
            def count(self):return 1  # Another user message can render before the target hydrates.
        class Lookup:
            closed=False;url=''
            def goto(self,url,**_kwargs):self.url=url
            def locator(self,_selector):return Locator()
            def wait_for_timeout(self,_ms):pass
            def close(self):self.closed=True
        class Context:
            pages=[]
            def new_page(self):self.lookup=Lookup();return self.lookup
        class Page:
            context=Context()
            def is_closed(self):return False
        page=Page();cp={'prompt':'exact','conversationBaseline':[prefix+'old']}
        with patch.object(worker,'conversation_links',return_value=[prefix+'old',prefix+'new']),patch.object(worker,'user_prompt_matches',return_value=True):
            inspected={};self.assertEqual(worker.discover_existing_conversation(page,cp,inspected),prefix+'new');self.assertTrue(page.context.lookup.closed)
            self.assertEqual(inspected,{prefix+'new':True})
        with patch.object(worker,'conversation_links',return_value=[prefix+'a',prefix+'b']):
            with self.assertRaisesRegex(RuntimeError,'Multiple'):worker.discover_existing_conversation(page,cp,{prefix+'a':True,prefix+'b':True})
        with patch.object(worker,'conversation_links',return_value=[prefix+'a',prefix+'unknown']),patch.object(worker,'user_prompt_matches',return_value=False),patch.object(worker.time,'monotonic',side_effect=[0,0,0,11,11]):
            inspected={prefix+'a':True};self.assertIsNone(worker.discover_existing_conversation(page,cp,inspected));self.assertNotIn(prefix+'unknown',inspected)
        with patch.object(worker,'conversation_links',return_value=[prefix+str(i) for i in range(5)]):
            with self.assertRaisesRegex(RuntimeError,'ambiguous'):worker.discover_existing_conversation(page,cp,{})

    def test_discovery_excludes_peer_results_and_requires_original_reference_ids(self):
        from unittest.mock import patch
        prefix='https://www.meta.ai/prompt/'
        class Locator:
            def inner_text(self):return ''
            def count(self):return 1
        class Lookup:
            def goto(self,*a,**kw):pass
            def locator(self,*a):return Locator()
            def close(self):pass
        class Context:
            pages=[]
            def new_page(self):return Lookup()
        class Page:
            context=Context()
            def is_closed(self):return False
        cp={'prompt':'same','referenceIds':['original']}
        with patch.object(worker,'conversation_links',return_value=[prefix+'peer',prefix+'target']),patch.object(worker,'user_prompt_matches',return_value=True),patch.object(worker,'user_reference_ids',return_value=['other']):
            self.assertIsNone(worker.discover_existing_conversation(Page(),cp,{},[prefix+'peer'],True))
        with patch.object(worker,'conversation_links',return_value=[prefix+'peer',prefix+'target']),patch.object(worker,'user_prompt_matches',return_value=True),patch.object(worker,'user_reference_ids',return_value=['original']):
            self.assertEqual(worker.discover_existing_conversation(Page(),cp,{},[prefix+'peer'],True),prefix+'target')
        with patch.object(worker,'conversation_links',return_value=[prefix+'target']),patch.object(worker,'user_prompt_matches',return_value=True),patch.object(worker,'user_reference_ids',return_value=['original']):
            self.assertIsNone(worker.discover_existing_conversation(Page(),{'prompt':'same'},{},[],True))

    def test_inline_reference_prompt_matches_only_complete_unique_user_message(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                message='<div data-message-type="user" class="group/user-message"><span data-slot="text" class="text-response">Exact Thai บทพูด<button data-inline-image-id="ref" aria-label="Open reference"><img alt="reference.webp"></button></span><span data-slot="tooltip-trigger"><span data-slot="text" class="text-caption-1 cursor-default">Today</span></span><button>Copy response</button></div>'
                page.set_content(message+'<div data-testid="assistant-message"><video src="https://example.test/result.mp4"></video></div>')
                self.assertTrue(worker.user_prompt_matches(page,'Exact Thai บทพูด'))
                self.assertFalse(worker.user_prompt_matches(page,'Exact Thai'))
                page.set_content(message+message)
                self.assertFalse(worker.user_prompt_matches(page,'Exact Thai บทพูด'))
                for invalid in (message.replace('</span><span data-slot="tooltip-trigger">','</span><div>extra instructions</div><span data-slot="tooltip-trigger">'),message.replace('Exact Thai บทพูด','Exact Thai บทพูด extra'),message.replace('class="group/user-message"','class="assistant"'),message.replace('</span><span data-slot="tooltip-trigger">','</span><span data-slot="text" class="text-response">extra</span><span data-slot="tooltip-trigger">')):
                    page.set_content(invalid)
                    self.assertFalse(worker.user_prompt_matches(page,'Exact Thai บทพูด'))
            finally:browser.close()

    def test_discovery_recovers_reference_filenames_and_waits_for_hydration(self):
        from playwright.sync_api import sync_playwright
        from unittest.mock import patch
        from types import SimpleNamespace
        prefix='https://www.meta.ai/prompt/'
        names=['11111111-1111-4111-8111-111111111111.png','22222222-2222-4222-8222-222222222222.webp']
        with tempfile.TemporaryDirectory() as root,sync_playwright() as p:
            refs=[]
            for role,name in zip(('presenter','product'),names):
                path=Path(root)/name;path.write_bytes(role.encode())
                refs.append({'path':str(path),'role':role,'sha256':hashlib.sha256(role.encode()).hexdigest()})
            browser=p.chromium.launch(headless=True)
            try:
                real=browser.new_page();clock=[0.0]
                def message(filenames):
                    buttons=''.join('<button data-inline-image-id="remote-'+str(i)+'" aria-label="Open '+name+'"><img alt="'+name+'"></button>' for i,name in enumerate(filenames))
                    return '<div class="group/user-message"><span data-slot="text" class="text-response">exact Thai ⚡\ufe0f บทพูด'+buttons+'</span></div>'
                class Lookup:
                    def goto(self,url,**kw):
                        self.url=url;self.started=clock[0];self.render()
                    def render(self):
                        # A user group exists before its text and attachments hydrate.
                        ready=clock[0]-self.started>=1
                        real.set_content(message(names if self.url.endswith('target') else [names[1],names[0]]) if ready else '<div class="group/user-message"></div>')
                    def locator(self,selector):return real.locator(selector)
                    def wait_for_timeout(self,ms):clock[0]+=ms/1000;self.render()
                    def close(self):pass
                page=SimpleNamespace(context=SimpleNamespace(pages=[],new_page=lambda:Lookup()),is_closed=lambda:False)
                cp={'stage':'ugc','prompt':'exact Thai ⚡ บทพูด','references':refs}
                with patch.object(worker,'conversation_links',return_value=[prefix+'peer',prefix+'target']),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]):
                    inspected={}
                    self.assertEqual(worker.discover_existing_conversation(page,cp,inspected,require_refs=True),prefix+'target')
                    self.assertEqual(inspected,{prefix+'peer':False,prefix+'target':True})
                    self.assertGreaterEqual(clock[0],2)
                real.set_content(message(names))
                self.assertTrue(worker.reference_identity_matches(real,cp))
                native_cp={**cp,'stage':'analysis','nativePlan':True}
                self.assertTrue(worker.reference_identity_matches(real,native_cp))
                self.assertIsNot(worker.reference_identity_matches(real,{**native_cp,'referenceIds':['remote-0']}),True)
                real.set_content(message(names[::-1]))
                self.assertFalse(worker.reference_identity_matches(real,native_cp))
                real.set_content(message(names))
                # Stored provider IDs are authoritative, even if filenames match.
                self.assertFalse(worker.reference_identity_matches(real,{**cp,'referenceIds':['other-0','other-1']}))
                self.assertTrue(worker.reference_identity_matches(real,{**cp,'referenceIds':['remote-0','remote-1']}))
                for filenames in (names[::-1],[names[0],names[0]],names+['extra.png'],['other.png',names[1]]):
                    real.set_content(message(filenames));self.assertIsNot(worker.reference_identity_matches(real,cp),True)
                real.set_content(message(names).replace('Open '+names[0],'Open different.png'))
                self.assertIsNot(worker.reference_identity_matches(real,cp),True)
                real.set_content(message(names).replace('exact Thai ⚡\ufe0f บทพูด','partial'))
                self.assertFalse(worker.user_prompt_matches(real,cp['prompt'],latest=True))
                real.set_content(message(names)+message(names))
                self.assertFalse(worker.user_prompt_matches(real,cp['prompt'],latest=True))
                real.set_content(message(names))
                # Planner requests attach only the product. The same-prompt peer has a different image.
                analysis_cp={**cp,'stage':'analysis','references':refs[1:]}
                class AnalysisLookup(Lookup):
                    def render(self):
                        ready=clock[0]-self.started>=1
                        filenames=[names[1] if self.url.endswith('target') else names[0]]
                        real.set_content(message(filenames) if ready else '<div class="group/user-message"></div>')
                with patch.object(page.context,'new_page',AnalysisLookup),patch.object(worker,'conversation_links',return_value=[prefix+'peer',prefix+'target']),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]):
                    inspected={}
                    self.assertEqual(worker.discover_existing_conversation(page,analysis_cp,inspected,require_refs=True),prefix+'target')
                    self.assertEqual(inspected,{prefix+'peer':False,prefix+'target':True})
                real.set_content(message([]))
                self.assertIsNone(worker.reference_identity_matches(real,analysis_cp))
                real.set_content(message(names))
                self.assertFalse(worker.reference_identity_matches(real,analysis_cp))
                real.set_content(message([names[1]]))
                self.assertFalse(worker.reference_identity_matches(real,{**analysis_cp,'referenceIds':['different-id']}))

                real.set_content(message(names))
                Path(refs[0]['path']).write_bytes(b'tampered')
                with self.assertRaises(RuntimeError):worker.reference_identity_matches(real,cp)
            finally:browser.close()

    def test_discovery_partial_user_message_stays_unknown_instead_of_cached_rejection(self):
        from unittest.mock import patch
        from types import SimpleNamespace
        clock=[0.0];url='https://www.meta.ai/prompt/loading'
        locator=SimpleNamespace(inner_text=lambda:'',count=lambda:1)
        lookup=SimpleNamespace(goto=lambda *a,**kw:None,locator=lambda s:locator,close=lambda:None,wait_for_timeout=lambda ms:clock.__setitem__(0,clock[0]+ms/1000))
        page=SimpleNamespace(context=SimpleNamespace(pages=[],new_page=lambda:lookup),is_closed=lambda:False)
        with patch.object(worker,'conversation_links',return_value=[url]),patch.object(worker,'user_prompt_matches',return_value=False),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]):
            inspected={};self.assertIsNone(worker.discover_existing_conversation(page,{'prompt':'full'},inspected))
            self.assertNotIn(url,inspected)

    def test_direct_response_joins_prose_fragments_and_excludes_thinking_and_media_controls(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                page.set_content('<div data-testid="assistant-message"><div class="markdown-content"><div data-testid="thinking-status">Show thinking</div></div><div class="markdown-content"><div class="ur-markdown">วิดีโอเสร็จแล้ว</div></div><div class="markdown-content"><video src="blob:fixture"></video><span>0:00</span><button>Download</button></div><div class="markdown-content"><div class="ur-markdown">[POST_TEXT]แคปชั่น #รองเท้า #แฟชั่น[/POST_TEXT]<button>Copy</button><div data-testid="subagent-cot-list">hidden reasoning</div></div></div></div>')
                response=page.locator(worker.ASSISTANT_SELECTOR)
                self.assertEqual(worker.authored_text(response),'')
                self.assertEqual(worker.authored_text(response,allow_fragments=True),'วิดีโอเสร็จแล้ว\n[POST_TEXT]แคปชั่น #รองเท้า #แฟชั่น[/POST_TEXT]')
                page.set_content('<div data-testid="assistant-message"><div class="markdown-content">[POST_TEXT]ข้อความแรก</div><div class="markdown-content">ข้อความต่อ[/POST_TEXT]</div></div>')
                self.assertEqual(worker.authored_text(page.locator(worker.ASSISTANT_SELECTOR),allow_fragments=True),'[POST_TEXT]ข้อความแรก\nข้อความต่อ[/POST_TEXT]')
            finally:browser.close()

    def test_emoji_presentation_does_not_change_original_prompt_identity(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                prompt='PRODUCT_NAME: ⚡ MAGO BAMBO JOB_INDEX: 2234'
                def message(text):
                    return '<div class="group/user-message"><div class="line-clamp-5"><span data-slot="text" class="text-response">'+text+'</span></div></div>'
                for rendered in (prompt, prompt.replace('⚡','⚡\ufe0f'), prompt.replace('⚡','⚡\ufe0e')):
                    page.set_content(message(rendered))
                    self.assertTrue(worker.user_prompt_matches(page,prompt,latest=True))
                for rendered in (prompt.replace('2234','2235'),prompt+' extra',prompt.replace('MAGO','MAGO\ufe0f'),prompt.replace('⚡','🔥')):
                    page.set_content(message(rendered))
                    self.assertFalse(worker.user_prompt_matches(page,prompt,latest=True))
                page.set_content(message(prompt)+message(prompt.replace('⚡','⚡\ufe0f')))
                self.assertFalse(worker.user_prompt_matches(page,prompt,latest=True))
                page.set_content(message(prompt.replace('⚡','⚡\ufe0f'))+message('different latest request'))
                self.assertFalse(worker.user_prompt_matches(page,prompt,latest=True))
            finally:browser.close()

    def test_nested_prompt_body_is_one_body_without_accepting_siblings_or_extra_text(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                body='<div class="line-clamp-5"><span data-slot="text" class="text-response">Exact Thai บทพูด<button data-inline-image-id="ref"><img alt="reference.webp"></button></span></div>'
                message='<div class="group/user-message">'+body+'<button>Show more</button><span data-slot="tooltip-trigger"><span data-slot="text" class="text-caption-1 cursor-default">Today</span></span></div>'
                page.set_content(message)
                self.assertTrue(worker.user_prompt_matches(page,'Exact Thai บทพูด',latest=True))
                self.assertFalse(worker.user_prompt_matches(page,'Exact Thai',latest=True))
                for invalid in (message+message,message.replace(body,body+body),message.replace(body,body+'<span data-slot="text" class="text-response">extra</span>'),message.replace('</span></div>','</span>extra</div>'),message.replace('Exact Thai บทพูด','Exact Thai บทพูด extra'),message+'<div class="group/user-message"><span class="line-clamp-5">later</span></div>'):
                    page.set_content(invalid)
                    self.assertFalse(worker.user_prompt_matches(page,'Exact Thai บทพูด',latest=True))
            finally:browser.close()

    def test_missing_or_ambiguous_controls_block_before_submission(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                page=browser.new_page()
                for html in ('<div role="textbox" contenteditable="true"></div>','<input type="file"><input type="file"><div role="textbox" contenteditable="true"></div>','<input type="file"><div role="textbox" contenteditable="true"></div><div role="textbox" contenteditable="true"></div>'):
                    page.set_content(html)
                    with self.assertRaises(worker.PreSubmitAdapterError):worker.ready_composer(page,timeout_seconds=.6,stable_seconds=.2)
            finally:browser.close()

    def test_owned_browser_children_exit_when_worker_is_killed(self):
        import sys, subprocess, ctypes
        if sys.platform != 'win32':return
        script="import importlib.util,subprocess,sys,time; s=importlib.util.spec_from_file_location('w',sys.argv[1]); w=importlib.util.module_from_spec(s);s.loader.exec_module(w);handle=w.own_process_tree();p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)']);print(p.pid,flush=True);time.sleep(30)"
        proc=subprocess.Popen([sys.executable,'-u','-c',script,str(Path(worker.__file__))],stdout=subprocess.PIPE,text=True)
        pid_line=proc.stdout.readline().strip()
        if not pid_line:
            proc.wait(timeout=5)
            self.fail('Worker ownership did not initialize')
        kernel=ctypes.windll.kernel32;kernel.OpenProcess.restype=ctypes.c_void_p
        handle=kernel.OpenProcess(0x100000,False,int(pid_line));self.assertTrue(handle)
        try:
            proc.kill();proc.wait(timeout=5)
            kernel.WaitForSingleObject.argtypes=[ctypes.c_void_p,ctypes.c_ulong]
            self.assertEqual(kernel.WaitForSingleObject(handle,5000),0)
        finally:
            kernel.CloseHandle.argtypes=[ctypes.c_void_p];kernel.CloseHandle(handle);proc.stdout.close()

    def test_dpapi_roundtrip_and_durable_download_identity(self):
        import sys
        if sys.platform == 'win32':
            self.assertEqual(worker.protect(worker.protect(b'fixture-secret'), True), b'fixture-secret')
        with tempfile.TemporaryDirectory(prefix='sniper-content-worker-') as root:
            path=Path(root)/'video.mp4';path.write_bytes(b'fixture')
            cp={'jobId':'j','stage':'video','completed':True,'downloadedPath':str(path),'downloadedSha256':hashlib.sha256(b'fixture').hexdigest()}
            self.assertEqual(worker.downloaded_result(cp,Path(root),'j','video'),str(path.resolve()))
            with self.assertRaises(RuntimeError):worker.downloaded_result(cp,Path(root),'other','video')
            path.write_bytes(b'changed')
            with self.assertRaises(RuntimeError):worker.downloaded_result(cp,Path(root),'j','video')

    def test_conversation_identity(self):
        self.assertTrue(worker.conversation_url('https://www.meta.ai/prompt/abc-123'))
        self.assertFalse(worker.conversation_url('https://www.meta.ai.evil.example/prompt/abc'))
        self.assertFalse(worker.conversation_url('https://www.meta.ai/'))

    def test_reference_hash_and_durable_checkpoint(self):
        with tempfile.TemporaryDirectory(prefix='sniper-content-worker-') as root:
            path = Path(root)/'photo.png'; path.write_bytes(b'fixture')
            refs = [{'path':str(path),'role':'product','sha256':hashlib.sha256(b'fixture').hexdigest()}]
            self.assertEqual(worker.reference_manifest(refs)[0]['role'],'product')
            checkpoint = Path(root)/'checkpoint.json'
            worker.atomic_json(checkpoint,{'sendAttempted':True})
            self.assertIn('true',checkpoint.read_text())
            path.write_bytes(b'changed')
            with self.assertRaises(RuntimeError):
                worker.reference_manifest(refs)

    def test_completed_text_requires_request_completion_and_hash(self):
        with tempfile.TemporaryDirectory(prefix='sniper-content-worker-') as root:
            folder=Path(root)
            path,checksum=worker.save_result(folder,'response.txt',b'{"visible":"shoe"}')
            cp={'jobId':'j','requestId':'r','stage':'analysis','completed':True,'textPath':path,'textSha256':checksum}
            self.assertEqual(worker.completed_text_result(cp,folder,'j','analysis','r'),str(Path(path).resolve()))
            for bad in ({**cp,'completed':False},{**cp,'requestId':'other'},{**cp,'textSha256':'wrong'}):
                with self.assertRaises(RuntimeError):worker.completed_text_result(bad,folder,'j','analysis','r')
            Path(path).write_bytes(b'x'*65537)
            with self.assertRaises(RuntimeError):worker.completed_text_result(cp,folder,'j','analysis','r')

    def test_resume_completed_result_never_connects_or_sends(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory(prefix='sniper-content-worker-') as root:
            folder=Path(root);path,checksum=worker.save_result(folder,'response.txt',b'{}')
            cp={'jobId':'j','requestId':'r','stage':'copy','sendAttempted':True,'completed':True,'textPath':path,'textSha256':checksum}
            command={'output':root,'stage':'copy','jobId':'j','requestId':'r','checkpoint':cp,'operation':'resume'}
            with patch.object(worker,'emit') as emit:
                worker.run(command)
                self.assertEqual(emit.call_args.args[0],'text')
            command['checkpoint']={'jobId':'j','requestId':'r','stage':'copy','completedInvalid':True}
            with patch.object(worker,'emit') as emit:
                worker.run(command)
                self.assertEqual(emit.call_args.args[0],'invalid')

    def test_original_resume_loads_history_before_search_without_sending(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        clock=[0.0]; visited=[]; searched=[]; events=[]
        class Page:
            url='about:blank'
            def is_closed(self):return False
            def goto(self,url,**kwargs):visited.append(url);self.url=url
            def locator(self,_selector):return SimpleNamespace(inner_text=lambda:'History')
            def wait_for_timeout(self,ms):clock[0]+=ms/1000
        page=Page()
        context=SimpleNamespace(new_page=lambda:page)
        session={'backend':SimpleNamespace(_page=SimpleNamespace(context=context)), 'ai':object(), 'pages':{}, 'poll_state':{}}
        def search(p,*args):searched.append(p.url);return None
        with tempfile.TemporaryDirectory() as folder:
            reference=Path(folder)/'reference.png';reference.write_bytes(b'original frozen reference')
            refs=[{'path':str(reference.resolve()),'sha256':hashlib.sha256(reference.read_bytes()).hexdigest(),'role':'product'}]
            cp={'jobId':'job-original','requestId':'request-original','stage':'copy','prompt':'frozen full prompt','references':refs,'sendAttempted':True,'conversationUrl':None}
            command={'output':folder,'stage':'copy','jobId':cp['jobId'],'requestId':cp['requestId'],'prompt':cp['prompt'],'references':refs,'checkpoint':cp,'operation':'resume','waitSeconds':1}
            with patch.object(worker,'discover_existing_conversation',side_effect=search),patch.object(worker,'emit',side_effect=lambda kind,**values:events.append((kind,values))),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]):
                worker.run(command,session)
            self.assertEqual(visited,['https://www.meta.ai/'])
            self.assertEqual(searched,['https://www.meta.ai/'])
            self.assertEqual([e[0] for e in events],['waiting'])
            self.assertTrue(cp['sendAttempted']);self.assertIsNone(cp['conversationUrl'])
            self.assertEqual(session['pages']['request-original'],page)

    def test_broker_unbound_resume_has_identity_budget_but_bound_poll_stays_short(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch
        with patch.dict(sys.modules,{'meta_worker':worker}):
            spec=importlib.util.spec_from_file_location('recovery_test_broker',Path(__file__).parents[1]/'scripts/content/meta_broker.py')
            module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        budgets=[];sessions=[]
        def session(_command):
            value={'ai':SimpleNamespace(close=lambda:None)};sessions.append(value);return value
        def operation(command,owned):
            self.assertIs(owned,sessions[0]);budgets.append(command['waitSeconds'])
        broker=module.Broker(emit=lambda event:None,session_factory=session,run_operation=operation)
        for i,(url,timeout) in enumerate([(None,180),('https://www.meta.ai/prompt/bound',180),(None,10)]):
            command={'requestId':str(i),'jobId':'job-'+str(i),'stage':'ugc','prompt':'immutable '+str(i),'references':[], 'operation':'resume','waitSeconds':timeout,'credentials':'never-read','headed':False,'checkpoint':{'sendAttempted':True,'conversationUrl':url}}
            broker.execute(command)
        self.assertEqual(budgets,[30,2,10]);self.assertEqual(len(sessions),1)
        broker.close()

    def test_broker_bound_resume_with_a_saved_video_waits_long_enough_for_the_caption_to_settle(self):
        # direct_result_ready needs the text stable for 8s; a fresh broker process has no earlier observation,
        # so a 2s slice could never accept a clip whose video is saved and whose POST_TEXT is on screen.
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch
        with patch.dict(sys.modules,{'meta_worker':worker}):
            spec=importlib.util.spec_from_file_location('recovery_test_broker_saved',Path(__file__).parents[1]/'scripts/content/meta_broker.py')
            module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        budgets=[]
        def session(_command):return {'ai':SimpleNamespace(close=lambda:None)}
        def operation(command,owned):budgets.append(command['waitSeconds'])
        broker=module.Broker(emit=lambda event:None,session_factory=session,run_operation=operation)
        cases=[('bound',{'sendAttempted':True,'conversationUrl':'https://www.meta.ai/prompt/a'},180),
               ('saved',{'sendAttempted':True,'conversationUrl':'https://www.meta.ai/prompt/b','videoSaved':True,'completed':False},180),
               ('saved-short',{'sendAttempted':True,'conversationUrl':'https://www.meta.ai/prompt/c','videoSaved':True},5),
               ('caption',{'sendAttempted':True,'conversationUrl':'https://www.meta.ai/prompt/caption'},180),
               ('done',{'sendAttempted':True,'conversationUrl':'https://www.meta.ai/prompt/d','videoSaved':True,'completed':True},180)]
        for i,(name,cp,timeout) in enumerate(cases):
            broker.execute({'requestId':name,'jobId':'job-'+name,'stage':'caption' if name=='caption' else 'ugc','prompt':'immutable '+name,'references':[],'operation':'resume','waitSeconds':timeout,'credentials':'never-read','headed':False,'checkpoint':cp})
        self.assertEqual(budgets,[2,12,5,12,2])
        broker.close()

    def bound_resume(self, render, *, identity_bound, wait_seconds=2, poll=None, rounds=1, download_seconds=0, saved_video=False, stage="ugc", video_only=False, prompt="original", video_state=None, parent_prompt=None, media_baseline=()):
        """Poll an already identity-bound ugc request through an owned broker page (never sends)."""
        from playwright.sync_api import sync_playwright
        from unittest.mock import patch
        from types import SimpleNamespace
        import base64
        url='https://www.meta.ai/prompt/fixture'
        with sync_playwright() as p,tempfile.TemporaryDirectory(prefix='sniper-bound-') as root:
            browser=p.chromium.launch(headless=True)
            try:
                folder=Path(root);photo=folder/'p.png';photo.write_bytes(b'fixture')
                real=browser.new_page();clock=[0.0];runs=[]
                class Page:
                    @property
                    def url(self):return url
                    def is_closed(self):return False
                    def locator(self,selector):return real.locator(selector)
                    def goto(self,*_a,**_k):self.draw()
                    def draw(self):
                        real.set_content(render(clock[0]))
                        if video_state:
                            real.locator('video').evaluate_all('(xs,s)=>xs.filter(v=>!v.hasAttribute("data-unready")).forEach(v=>Object.defineProperties(v,{readyState:{get:()=>s.readyState},duration:{get:()=>s.duration},videoWidth:{get:()=>s.width},videoHeight:{get:()=>s.height}}))',video_state)
                        if stage == 'cover':
                            real.locator('img').evaluate_all('xs=>xs.forEach(img=>Object.defineProperties(img,{complete:{get:()=>true},naturalWidth:{get:()=>720},naturalHeight:{get:()=>1280}}))')
                    def wait_for_timeout(self,ms):clock[0]+=ms/1000;self.draw()
                    def evaluate(self,_js,_arg):
                        clock[0]+=download_seconds
                        data = b'\x89PNG\r\n\x1a\nfixture' if stage == 'cover' else b'\x00\x00\x00\x18ftypmp42fixture'
                        return base64.b64encode(data).decode()
                page=Page();page.draw()
                session={'backend':SimpleNamespace(_page=SimpleNamespace(context=SimpleNamespace(new_page=lambda:page))),'ai':SimpleNamespace(close=lambda:None),'pages':{'r':page},'poll_state':{'r':dict(poll or {})}}
                refs=worker.reference_manifest([{'path':str(photo),'role':role,'sha256':hashlib.sha256(b'fixture').hexdigest()} for role in (('product',) if stage=='analysis' else ('presenter','product'))])
                checkpoint={'jobId':'j','requestId':'r','stage':stage,'prompt':prompt,'sendAttempted':True,'conversationUrl':url,'responseCount':0,'baseline':[],'references':refs}
                if identity_bound:checkpoint['identityBound']=True
                if video_only:checkpoint['videoOnly']=True
                if saved_video:
                    (folder/'video.mp4').write_bytes(b'\x00\x00\x00\x18ftypmp42fixture');checkpoint.update({'videoSaved':True,'downloadedPath':str(folder/'video.mp4'),'downloadedSha256':hashlib.sha256((folder/'video.mp4').read_bytes()).hexdigest()})
                command={'output':root,'stage':stage,'jobId':'j','requestId':'r','operation':'resume','prompt':prompt,'references':refs,'waitSeconds':wait_seconds,'checkpoint':checkpoint}
                if video_only:command['videoOnly']=True
                if parent_prompt:
                    command.update({'conversationUrl':url,'parentRequestId':'parent','parentPrompt':parent_prompt})
                    checkpoint.update({'parentRequestId':'parent','responseCount':1,'baseline':list(media_baseline)})
                for _ in range(rounds):
                    events=[]
                    with patch.object(worker,'time',SimpleNamespace(monotonic=lambda:clock[0],time=lambda:1000+clock[0])),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):
                        worker.run(command,session)
                    runs.append(events)
                    command['checkpoint']=None
                return runs,(folder/'video.mp4').exists()
            finally:browser.close()

    def test_planner_reads_fragmented_json_from_bound_chat(self):
        html = self.USER + ('<div data-testid="assistant-message">'
                            '<div class="markdown-content"><div class="ur-markdown">{"version":2,</div></div>'
                            '<div class="markdown-content"><div class="ur-markdown">"conflict":false}</div></div>'
                            '<button aria-label="Copy response"></button></div>')
        runs, _ = self.bound_resume(lambda _t: html, identity_bound=True, wait_seconds=12,
                                    stage='analysis', prompt='Planner {"version":2,')
        kind, values = runs[0][-1]
        self.assertEqual(kind, 'text')
        self.assertTrue(values['checkpoint']['completed'])

    def test_video_only_receipt_completes_without_caption(self):
        html = self.USER + '<div data-testid="assistant-message"><video src="blob:fixture"></video><div data-testid="generation-complete"></div></div>'
        runs, saved = self.bound_resume(lambda _t: html, identity_bound=True, video_only=True)
        self.assertTrue(saved, runs[0])
        kind, values = runs[0][-1]
        self.assertEqual(kind, 'downloaded')
        self.assertTrue(values['checkpoint']['completed'])
        self.assertNotIn('textPath', values['checkpoint'])

    def test_video_only_waits_through_first_frame_before_accepting_video(self):
        def response(t):
            if t < 2:
                media = '<img src="data:image/png;base64,AAAA">'
            elif t < 6:
                media = '<video src="blob:fixture"></video><button aria-label="Stop"></button>'
            else:
                media = '<video src="blob:fixture"></video><div data-testid="generation-complete"></div>'
            return self.USER + '<div data-testid="assistant-message">' + media + '</div>'
        runs, saved = self.bound_resume(response, identity_bound=True, video_only=True, wait_seconds=8)
        self.assertTrue(saved)
        self.assertEqual(runs[0][-1][0], 'downloaded')
        self.assertNotIn('invalid', [kind for kind,_ in runs[0]])

    def test_video_only_does_not_accept_media_while_meta_is_still_generating(self):
        html = self.USER + '<div data-testid="assistant-message"><video src="blob:fixture"></video><button aria-label="Stop"></button></div>'
        runs, saved = self.bound_resume(lambda _t: html, identity_bound=True, video_only=True, wait_seconds=6)
        self.assertFalse(saved)
        self.assertEqual(runs[0][-1][0], 'waiting')
        self.assertNotIn('downloaded', [kind for kind,_ in runs[0]])

    def test_video_only_requires_explicit_terminal_even_if_copy_control_appears(self):
        html = self.USER + '<div data-testid="assistant-message"><video src="blob:fixture"></video><button aria-label="Copy response"></button></div>'
        runs, saved = self.bound_resume(lambda _t: html, identity_bound=True, video_only=True, wait_seconds=6)
        self.assertFalse(saved)
        self.assertEqual(runs[0][-1][0], 'waiting')
        self.assertNotIn('downloaded', [kind for kind,_ in runs[0]])

    def test_video_only_accepts_stable_playable_video_without_meta_terminal_marker(self):
        media = '<video src="blob:fixture"></video><button aria-label="Copy response"></button>'
        runs, saved = self.bound_resume(lambda _t: self.USER + '<div data-testid="assistant-message">' + media + '</div>',
                                        identity_bound=True, video_only=True, wait_seconds=12,
                                        video_state={'readyState':4,'duration':7,'width':720,'height':1280})
        self.assertTrue(saved, runs[0])
        self.assertEqual(runs[0][-1][0], 'downloaded')
        self.assertTrue(runs[0][-1][1]['checkpoint']['completed'])

    def test_video_only_still_waits_when_a_playable_video_has_a_stop_control(self):
        media = '<video src="blob:fixture"></video><button aria-label="Stop"></button>'
        runs, saved = self.bound_resume(lambda _t: self.USER + '<div data-testid="assistant-message">' + media + '</div>',
                                        identity_bound=True, video_only=True, wait_seconds=12,
                                        video_state={'readyState':4,'duration':7,'width':720,'height':1280})
        self.assertFalse(saved)
        self.assertEqual(runs[0][-1][0], 'waiting')
        self.assertNotIn('downloaded', [kind for kind,_ in runs[0]])

    def test_first_frame_only_never_completes_video_request(self):
        html = self.USER + '<div data-testid="assistant-message"><img src="data:image/png;base64,AAAA"><button aria-label="Copy response"></button></div>'
        runs, saved = self.bound_resume(lambda _t: html, identity_bound=True, video_only=True, wait_seconds=6)
        self.assertFalse(saved)
        self.assertEqual(runs[0][-1][0], 'waiting')
        self.assertNotIn('invalid', [kind for kind,_ in runs[0]])

    def test_cover_resume_ignores_prior_and_reused_media_and_waits_through_stop(self):
        parent = '<div class="group/user-message"><span class="line-clamp-5">plan</span></div>'
        old = '<div data-testid="assistant-message"><img src="blob:old"></div>'

        def render(t):
            media = '<img src="blob:old">' if t < 2 else '<img src="blob:new">'
            status = '<button aria-label="Stop"></button>' if t < 4 else '<div data-testid="generation-complete"></div>'
            return parent + old + self.USER + '<div data-testid="assistant-message">' + media + status + '</div>'

        runs, _ = self.bound_resume(render, identity_bound=True, stage='cover', wait_seconds=2,
                                    rounds=4, parent_prompt='plan', media_baseline=['blob:old'])
        self.assertEqual([events[-1][0] for events in runs[:3]], ['waiting', 'waiting', 'downloaded'])
        receipt = runs[2][-1][1]['checkpoint']
        self.assertEqual(receipt['sourceUrl'], 'blob:new')
        self.assertEqual(Path(receipt['downloadedPath']).name, 'cover.png')
        self.assertEqual(receipt['parentRequestId'], 'parent')
        self.assertEqual(runs[3][-1][0], 'downloaded')
        self.assertFalse(any(kind == 'submitting' for events in runs for kind, _ in events))

    def test_continuation_ignores_late_hydration_of_a_preceding_reply(self):
        parent = '<div class="group/user-message"><span class="line-clamp-5">plan</span></div>'
        old = '<div data-testid="assistant-message"></div><div data-testid="assistant-message" data-status="complete"><img src="blob:prior"></div>'
        runs, _ = self.bound_resume(lambda _t: parent + old + self.USER, identity_bound=True,
                                    stage='cover', parent_prompt='plan')
        self.assertEqual(runs[0][-1][0], 'waiting')
        self.assertEqual(runs[0][-1][1]['observation'], 'history_unreadable')

    def test_cover_without_media_reports_absence_only_after_completion(self):
        parent = '<div class="group/user-message"><span class="line-clamp-5">plan</span></div>'
        old = '<div data-testid="assistant-message"></div>'
        for status, expected in [('', 'response_in_progress'), (' data-status="complete"', 'no_cover')]:
            with self.subTest(expected=expected):
                runs, _ = self.bound_resume(lambda _t: parent + old + self.USER + '<div data-testid="assistant-message"' + status + '></div>',
                                            identity_bound=True, stage='cover', parent_prompt='plan')
                self.assertEqual(runs[0][-1][0], 'waiting')
                self.assertEqual(runs[0][-1][1]['observation'], expected)

    def test_cover_ignores_historical_thinking_after_visible_progress_ends(self):
        parent = '<div class="group/user-message"><span class="line-clamp-5">plan</span></div>'
        old = '<div data-testid="assistant-message"></div>'

        def render(t):
            active = '<div role="progressbar">Generating</div>' if t < 4 else ''
            return (parent + old + self.USER + '<div data-testid="assistant-message">' + active
                    + '<div role="progressbar" hidden></div><div data-testid="thinking-status">'
                    + '<div data-testid="subagent-cot-list">Previous steps</div></div>'
                    + '<img data-testid="ur-image-tile" src="blob:new"><button aria-label="Copy response"></button></div>')

        runs, _ = self.bound_resume(render, identity_bound=True, stage='cover', wait_seconds=12,
                                    rounds=2, parent_prompt='plan')
        self.assertEqual([events[-1][0] for events in runs], ['waiting', 'downloaded'])
        self.assertEqual(runs[-1][-1][1]['checkpoint']['sourceUrl'], 'blob:new')
        self.assertFalse(any(kind == 'submitting' for events in runs for kind, _ in events))

    def test_same_chat_video_accepts_the_source_that_actually_settled(self):
        parent = '<div class="group/user-message"><span class="line-clamp-5">cover</span></div>'
        old = '<div data-testid="assistant-message" data-status="complete"><img src="blob:cover"><video src="blob:old"></video></div>'
        current = '<div data-testid="assistant-message"><img src="blob:first"><video data-unready src="blob:preview"></video><video src="blob:final"></video></div>'
        runs, saved = self.bound_resume(lambda _t: parent + old + self.USER + current, identity_bound=True,
                                        video_only=True, parent_prompt='cover', wait_seconds=12, media_baseline=['blob:old'],
                                        video_state={'readyState':4,'duration':10,'width':720,'height':1280})
        self.assertTrue(saved, runs)
        self.assertEqual(runs[0][-1][1]['checkpoint']['sourceUrl'], 'blob:final')

    def test_caption_resume_gets_a_complete_stable_response_in_one_fresh_session(self):
        html=lambda _t:self.USER+'<div data-testid="assistant-message">'+self.TEXT+'<button aria-label="Copy response"></button></div>'
        runs,_=self.bound_resume(html,identity_bound=True,wait_seconds=12,rounds=1,stage='caption')
        self.assertEqual(runs[0][-1][0],'text',runs)
        self.assertNotIn('submitting',[kind for kind,_ in runs[0]])

    USER='<div class="group/user-message"><span class="line-clamp-5">original</span></div>'
    TEXT='<div class="markdown-content">[POST_TEXT]แคปชั่น #รองเท้า #แฟชั่น #แต่งตัว[/POST_TEXT]</div>'

    def test_waiting_names_the_gate_that_blocked_instead_of_a_silent_timeout(self):
        cases={
            'prompt':('<div class="group/user-message"><span class="line-clamp-5">someone else</span></div>','prompt'),
            'response':(self.USER,'คำตอบ'),
            'video':(self.USER+'<div data-testid="assistant-message"><div class="markdown-content">กำลังสร้าง</div></div>','วิดีโอ'),
            'text':(self.USER+'<div data-testid="assistant-message"><div class="markdown-content">เสร็จแล้ว</div><video src="blob:fixture"></video></div>','POST_TEXT'),
        }
        for name,(html,needle) in cases.items():
            with self.subTest(gate=name):
                runs,_=self.bound_resume(lambda _t,html=html:html,identity_bound=True,poll={'text':'เสร็จแล้ว','since':-100} if name=='text' else None,rounds=1)
                kind,values=runs[0][-1]
                self.assertEqual(kind,'waiting')
                self.assertIn(needle,values.get('reason',''),runs[0])
                self.assertNotIn('submitting',[e[0] for e in runs[0]])

    def test_text_gate_diagnostic_names_why_the_caption_was_not_accepted(self):
        from unittest.mock import patch
        captured=[]
        real=worker.write_wait_diagnostic
        def spy(folder,stage,page,gate,detail=None):
            captured.append(detail);return real(folder,stage,page,gate,detail)
        page=lambda _t:self.USER+'<div data-testid="assistant-message"><div class="markdown-content">เสร็จแล้ว</div><video src="blob:fixture"></video></div>'
        with patch.object(worker,'write_wait_diagnostic',spy):
            self.bound_resume(page,identity_bound=True,poll={'text':'เสร็จแล้ว','since':-100},rounds=1)
        detail=[d for d in captured if d][-1]
        self.assertEqual(detail['hasPostText'],False);self.assertEqual(detail['stopping'],False)
        self.assertGreater(detail['textChars'],0);self.assertGreaterEqual(detail['stableSeconds'],8)

    def test_complete_caption_needs_only_a_short_stable_read_but_an_unmarked_finish_still_needs_the_long_one(self):
        text='[POST_TEXT]caption #a[/POST_TEXT]'
        self.assertTrue(worker.direct_result_ready(True,text,False,False,4))
        self.assertFalse(worker.direct_result_ready(True,text,False,False,3.9))
        self.assertFalse(worker.direct_result_ready(True,'[POST_TEXT]caption still typing',False,False,30))
        self.assertFalse(worker.direct_result_ready(True,text,True,False,30))
        self.assertFalse(worker.direct_result_ready(False,text,False,False,30))
        self.assertFalse(worker.direct_result_ready(True,'',False,True,4))
        self.assertTrue(worker.direct_result_ready(True,'',False,True,8))

    VIDEO_AND_TEXT=lambda self,_t:self.USER+'<div data-testid="assistant-message">'+self.TEXT+'<video src="blob:fixture"></video></div>'

    def test_a_clip_whose_video_downloads_inside_the_check_is_accepted_in_that_same_check(self):
        # The download uses most of the 12s slice; the caption must still be settled and accepted in this check,
        # not left for a second check 180s later.
        runs,saved=self.bound_resume(self.VIDEO_AND_TEXT,identity_bound=True,wait_seconds=12,download_seconds=10,rounds=1)
        kinds=[e[0] for e in runs[0]]
        self.assertTrue(saved)
        self.assertIn('video_saved',kinds)
        self.assertEqual(kinds[-1],'result',kinds)

    def test_a_later_check_accepts_the_caption_for_a_video_that_was_already_saved_without_downloading_again(self):
        downloads=[]
        runs,_=self.bound_resume(self.VIDEO_AND_TEXT,identity_bound=True,wait_seconds=12,saved_video=True,rounds=1)
        kinds=[e[0] for e in runs[0]]
        self.assertNotIn('video_saved',kinds)
        self.assertEqual(kinds[-1],'result',kinds)

    def test_a_caption_that_keeps_changing_or_is_unfinished_is_not_accepted_after_the_settle_window(self):
        moving=lambda t:self.USER+'<div data-testid="assistant-message"><div class="markdown-content">[POST_TEXT]caption '+str(int(t))+'[/POST_TEXT]</div><video src="blob:fixture"></video></div>'
        unfinished=lambda _t:self.USER+'<div data-testid="assistant-message"><div class="markdown-content">[POST_TEXT]caption still typing</div><video src="blob:fixture"></video></div>'
        for name,page in (('moving',moving),('unfinished',unfinished)):
            with self.subTest(name):
                runs,saved=self.bound_resume(page,identity_bound=True,wait_seconds=12,download_seconds=10,rounds=1)
                kinds=[e[0] for e in runs[0]]
                self.assertTrue(saved)
                self.assertNotIn('result',kinds)
                self.assertEqual(kinds[-1],'waiting',kinds)

    def test_the_check_records_when_the_video_and_caption_were_first_seen_and_accepted(self):
        runs,_=self.bound_resume(self.VIDEO_AND_TEXT,identity_bound=True,wait_seconds=12,download_seconds=10,rounds=1)
        checkpoint=runs[0][-1][1]['checkpoint']
        timing=checkpoint['timing']
        for key in ('firstVideoSeenAt','videoSavedAt','firstPostTextAt','resultAcceptedAt'):
            self.assertIsInstance(timing[key],(int,float),key)
        self.assertLessEqual(timing['firstVideoSeenAt'],timing['videoSavedAt'])
        self.assertLessEqual(timing['videoSavedAt'],timing['resultAcceptedAt'])
        self.assertLessEqual(timing['firstPostTextAt'],timing['resultAcceptedAt'])
        self.assertEqual(len(timing['checkStartedAt']),1)

    def test_timing_is_recorded_once_and_survives_a_waiting_check(self):
        unfinished=lambda _t:self.USER+'<div data-testid="assistant-message"><div class="markdown-content">[POST_TEXT]caption still typing</div><video src="blob:fixture"></video></div>'
        runs,_=self.bound_resume(unfinished,identity_bound=True,wait_seconds=12,download_seconds=10,rounds=2)
        first=runs[0][-1][1]['checkpoint']['timing'];second=runs[1][-1][1]['checkpoint']['timing']
        self.assertEqual(second['firstVideoSeenAt'],first['firstVideoSeenAt'])
        self.assertEqual(second['videoSavedAt'],first['videoSavedAt'])
        self.assertNotIn('resultAcceptedAt',second)
        self.assertEqual(len(second['checkStartedAt']),2)

    def test_unmatched_references_are_reported_when_identity_was_never_bound(self):
        runs,_=self.bound_resume(lambda _t:self.USER+'<div data-testid="assistant-message">'+self.TEXT+'<video src="blob:fixture"></video></div>',identity_bound=False)
        kind,values=runs[-1][-1]
        self.assertEqual(kind,'waiting');self.assertIn('รูปอ้างอิง',values.get('reason',''))

    def test_persisted_identity_binding_is_not_recomputed_from_the_reopened_dom(self):
        # The reopened page cannot prove reference filenames, but binding was durably proven before.
        page=lambda _t:self.USER+'<div data-testid="assistant-message">'+self.TEXT+'<video src="blob:fixture"></video></div>'
        runs,saved=self.bound_resume(page,identity_bound=True,poll={'text':'[POST_TEXT]แคปชั่น #รองเท้า #แฟชั่น #แต่งตัว[/POST_TEXT]','since':-100},rounds=1)
        self.assertIn('video_saved',[e[0] for e in runs[0]])
        self.assertEqual(runs[0][-1][0],'result',runs)  # the caption settles inside the same check as the video download
        self.assertTrue(saved)

    def test_bound_poll_slice_starts_after_the_reopened_conversation_renders(self):
        # Meta renders history after DOMContentLoaded; a 2s slice must not be spent on a blank page.
        page=lambda t:(self.USER+'<div data-testid="assistant-message">'+self.TEXT+'<video src="blob:fixture"></video></div>') if t>=4 else ''
        runs,saved=self.bound_resume(page,identity_bound=True,poll={'text':'[POST_TEXT]แคปชั่น #รองเท้า #แฟชั่น #แต่งตัว[/POST_TEXT]','since':-100})
        self.assertIn('video_saved',[e[0] for e in runs[0]],runs)
        self.assertTrue(saved)

    def test_blank_conversation_is_reported_as_not_rendered_after_a_bounded_wait(self):
        runs,_=self.bound_resume(lambda _t:'',identity_bound=True)
        kind,values=runs[0][-1]
        self.assertEqual(kind,'waiting');self.assertIn('ยังอ่านประวัติแชท',values.get('reason',''))


    def test_request_tab_and_poll_state_are_released_when_the_request_reaches_a_terminal_event(self):
        from unittest.mock import patch
        from types import SimpleNamespace
        import json
        for kind in ('text','downloaded','invalid'):
            with self.subTest(kind=kind),tempfile.TemporaryDirectory(prefix='sniper-tab-release-') as root:
                folder=Path(root);closed=[]
                class Page:
                    def close(self):closed.append(True)
                    def is_closed(self):return bool(closed)
                cp={'jobId':'j','requestId':'r','stage':'copy','sendAttempted':True}
                if kind=='text':
                    path,checksum=worker.save_result(folder,'response.txt',b'{}');cp.update({'completed':True,'textPath':path,'textSha256':checksum})
                elif kind=='downloaded':
                    path,checksum=worker.save_result(folder,'scene.bin',bytes.fromhex('89504e470d0a1a0a')+b'0'*10);cp.update({'completed':True,'downloadedPath':path,'downloadedSha256':checksum})
                else:
                    cp.update({'completedInvalid':True})
                page=Page();session={'backend':SimpleNamespace(),'ai':object(),'pages':{'r':page,'other':Page()},'poll_state':{'r':{'text':'x'},'other':{}}}
                command={'output':root,'stage':'copy','jobId':'j','requestId':'r','checkpoint':cp,'operation':'resume'}
                events=[]
                with patch.object(worker,'emit',side_effect=lambda k,**v:events.append(k)):
                    worker.run(command,session)
                self.assertEqual(events[-1],kind)
                self.assertEqual(closed,[True],'the finished request tab is closed')
                self.assertNotIn('r',session['pages']);self.assertNotIn('r',session['poll_state'])
                self.assertIn('other',session['pages'],'another request tab is untouched');self.assertIn('other',session['poll_state'])

    def test_unowned_run_without_a_session_has_nothing_to_release(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory(prefix='sniper-tab-none-') as root:
            folder=Path(root);path,checksum=worker.save_result(folder,'response.txt',b'{}')
            cp={'jobId':'j','requestId':'r','stage':'copy','sendAttempted':True,'completed':True,'textPath':path,'textSha256':checksum}
            events=[]
            with patch.object(worker,'emit',side_effect=lambda k,**v:events.append(k)):
                worker.run({'output':root,'stage':'copy','jobId':'j','requestId':'r','checkpoint':cp,'operation':'resume'})
            self.assertEqual(events,['text'])

    def test_owned_generate_binds_through_native_history_when_the_tab_never_navigates(self):
        # Meta sometimes leaves the sending tab at the root URL with no messages. The broker session must then find the
        # exact conversation through the same native-history discovery that resume uses, instead of waiting for the full
        # result wait (which keeps the single submit lane blocked for minutes).
        from playwright.sync_api import sync_playwright
        from unittest.mock import patch
        from types import SimpleNamespace
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                with tempfile.TemporaryDirectory() as root:
                    real=browser.new_page();clock=[0.0];events=[];discoveries=[]
                    photo=Path(root)/'p.png';photo.write_bytes(b'fixture')
                    found='https://www.meta.ai/prompt/discovered1'
                    conversation='<div class="group/user-message"><span class="line-clamp-5">original</span></div><div data-testid="assistant-message"><div class="markdown-content">working</div></div>'
                    class Page:
                        context=SimpleNamespace(pages=[])
                        def __init__(self):self.url='https://www.meta.ai/'
                        def locator(self,selector):return real.locator(selector)
                        def goto(self,url,**kw):
                            self.url=url
                            real.set_content(conversation if url==found else '')
                        def is_closed(self):return False
                        def wait_for_timeout(self,ms):clock[0]+=ms/1000
                    page=Page()
                    def discover(pg,checkpoint,inspected,excluded=(),require_refs=False):
                        discoveries.append(clock[0])
                        return found if clock[0]>=25 else None
                    def upload(paths):
                        real.set_content('<img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22%3E%3C/svg%3E#one"><img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%222%22 height=%222%22%3E%3C/svg%3E#two">')
                    files=SimpleNamespace(set_input_files=upload)
                    composer=SimpleNamespace(fill=lambda text:None,press=lambda key:None)
                    session={'backend':SimpleNamespace(_page=page),'ai':object(),'pages':{'r':page},'poll_state':{}}
                    refs=[{'path':str(photo),'role':role,'sha256':hashlib.sha256(b'fixture').hexdigest()} for role in ('presenter','product')]
                    command={'output':root,'stage':'ugc','jobId':'j','requestId':'r','operation':'generate','prompt':'original','references':refs,'headed':False,'waitSeconds':180,'checkpoint':None,'yieldAfterBinding':True}
                    with patch.object(worker,'ready_composer',return_value=(files,composer)),patch.object(worker,'verify_submission_inputs'),patch.object(worker,'reference_identity_matches',return_value=False),patch.object(worker,'discover_existing_conversation',side_effect=discover),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]),patch.object(worker.time,'time',return_value=0),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):
                        worker.run(command,session)
                    kinds=[kind for kind,_ in events]
                    self.assertEqual(kinds.count('submitting'),1,'exactly one Enter')
                    self.assertEqual(events[-1][0],'waiting',events)
                    checkpoint=events[-1][1]['checkpoint']
                    self.assertTrue(checkpoint.get('identityBound'),'bound through discovery plus the usual prompt/reference checks')
                    self.assertEqual(checkpoint['conversationUrl'],found)
                    self.assertEqual(checkpoint.get('conversationDiscovery'),'exact-user-prompt/native-history')
                    self.assertIn('submitted',kinds)
                    self.assertLess(clock[0],90,'binding must not wait for the full result window')
                    self.assertGreaterEqual(len(discoveries),2)
                    resume_events=[]
                    root2=Path(root)/'resume';root2.mkdir()
                    page.url='https://www.meta.ai/';session['pages']['r2']=page
                    unbound_cp={'jobId':'j','requestId':'r2','stage':'ugc','prompt':'original','references':worker.reference_manifest(refs),'sendAttempted':True,'identityBound':False}
                    resume_cmd={**command,'output':str(root2),'requestId':'r2','operation':'resume','checkpoint':unbound_cp,'waitSeconds':5}
                    with patch.object(worker,'reference_identity_matches',return_value=False),patch.object(worker,'discover_existing_conversation',return_value=found),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]),patch.object(worker.time,'time',return_value=0),patch.object(worker,'emit',side_effect=lambda kind,**kw:resume_events.append((kind,kw))):
                        worker.run(resume_cmd,session)
                    self.assertTrue(resume_events[-1][1]['checkpoint'].get('identityBound'),'unbound resume latches via native-history discovery with 2 references even without referenceIds')
                    self.assertEqual(resume_events[-1][1]['checkpoint'].get('conversationDiscovery'),'exact-user-prompt/native-history')
                    real.close()
            finally:browser.close()

    def test_owned_generate_keeps_waiting_for_the_tab_when_discovery_finds_nothing(self):
        from playwright.sync_api import sync_playwright
        from unittest.mock import patch
        from types import SimpleNamespace
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True)
            try:
                with tempfile.TemporaryDirectory() as root:
                    real=browser.new_page();clock=[0.0];events=[]
                    photo=Path(root)/'p.png';photo.write_bytes(b'fixture')
                    class Page:
                        context=SimpleNamespace(pages=[])
                        def __init__(self):self.url='https://www.meta.ai/'
                        def locator(self,selector):return real.locator(selector)
                        def goto(self,url,**kw):
                            self.url=url
                            real.set_content('')
                        def is_closed(self):return False
                        def wait_for_timeout(self,ms):clock[0]+=ms/1000
                    page=Page()
                    def upload(paths):
                        real.set_content('<img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22%3E%3C/svg%3E#one"><img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%222%22 height=%222%22%3E%3C/svg%3E#two">')
                    files=SimpleNamespace(set_input_files=upload)
                    composer=SimpleNamespace(fill=lambda text:None,press=lambda key:None)
                    session={'backend':SimpleNamespace(_page=page),'ai':object(),'pages':{'r':page},'poll_state':{}}
                    refs=[{'path':str(photo),'role':role,'sha256':hashlib.sha256(b'fixture').hexdigest()} for role in ('presenter','product')]
                    command={'output':root,'stage':'ugc','jobId':'j','requestId':'r','operation':'generate','prompt':'original','references':refs,'headed':False,'waitSeconds':60,'checkpoint':None,'yieldAfterBinding':True}
                    with patch.object(worker,'ready_composer',return_value=(files,composer)),patch.object(worker,'verify_submission_inputs'),patch.object(worker,'discover_existing_conversation',return_value=None),patch.object(worker.time,'monotonic',side_effect=lambda:clock[0]),patch.object(worker.time,'time',return_value=0),patch.object(worker,'emit',side_effect=lambda kind,**kw:events.append((kind,kw))):
                        worker.run(command,session)
                    kinds=[kind for kind,_ in events]
                    self.assertEqual(kinds.count('submitting'),1)
                    self.assertEqual(events[-1][0],'waiting')
                    self.assertFalse(events[-1][1]['checkpoint'].get('identityBound'))
                    self.assertIsNone(events[-1][1]['checkpoint'].get('conversationUrl'))
                    self.assertGreaterEqual(clock[0],60,'it still waits the full window when nothing is found')
                    real.close()
            finally:browser.close()

    def test_media_magic_does_not_confuse_video_thumbnail_with_video(self):
        self.assertEqual(worker.media_type(b'\x89PNG\r\n\x1a\n' + b'0'*10),'image')
        self.assertEqual(worker.media_type(b'\x00\x00\x00\x18ftypmp42'),'video')
        self.assertEqual(worker.media_type(b'<html>still waiting</html>'),'unknown')
        class Response:
            def __init__(self,state=None):self.state=state
            def get_attribute(self,_key):return self.state
            def locator(self,_selector):return self
            def count(self):return 0
        self.assertFalse(worker.explicit_finished(Response()))
        self.assertTrue(worker.explicit_finished(Response('completed')))


class DeadlineObservation(unittest.TestCase):
    def test_unrendered_original_chat_wait_has_explicit_history_unreadable_observation(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        events=[]
        class Page:
            url='about:blank'
            def is_closed(self):return False
            def goto(self,url,**kwargs):self.url=url
            def locator(self,_selector):return SimpleNamespace(inner_text=lambda:'History')
        page=Page()
        session={'backend':SimpleNamespace(_page=SimpleNamespace(context=SimpleNamespace(new_page=lambda:page))), 'ai':object(), 'pages':{}, 'poll_state':{}}
        with tempfile.TemporaryDirectory() as folder:
            reference=Path(folder)/'reference.png';reference.write_bytes(b'original reference')
            refs=[{'path':str(reference.resolve()),'sha256':hashlib.sha256(reference.read_bytes()).hexdigest(),'role':'product'}]
            cp={'jobId':'job','requestId':'request','stage':'copy','prompt':'original','references':refs,'sendAttempted':True,'conversationUrl':'https://www.meta.ai/prompt/original'}
            command={'output':folder,'stage':'copy','jobId':'job','requestId':'request','prompt':'original','references':refs,'checkpoint':cp,'operation':'resume','waitSeconds':1}
            with patch.object(worker,'wait_for_conversation_render',return_value=False),patch.object(worker,'account_limit_visible',return_value=False),patch.object(worker,'write_wait_diagnostic'),patch.object(worker,'emit',side_effect=lambda kind,**values:events.append((kind,values))):
                worker.run(command,session)
            self.assertEqual(events[-1][0],'waiting')
            self.assertEqual(events[-1][1].get('observation'),'history_unreadable')
            self.assertIn('10',events[-1][1]['reason'])

    def test_unexpected_browser_error_resets_broker_owned_session(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch
        with patch.dict(sys.modules,{'meta_worker':worker}):
            spec=importlib.util.spec_from_file_location('broken_session_broker',Path(__file__).parents[1]/'scripts/content/meta_broker.py')
            module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        sessions=[];closed=[]
        def factory(_cmd):
            s={'ai':SimpleNamespace(close=lambda:closed.append(len(sessions))),'backend':SimpleNamespace(_page=SimpleNamespace(context=SimpleNamespace(new_page=lambda:(_ for _ in ()).throw(RuntimeError('Target closed'))))),'pages':{},'poll_state':{}}
            sessions.append(s);return s
        with tempfile.TemporaryDirectory() as folder:
            ref=Path(folder)/'r.png';ref.write_bytes(b'ref')
            refs=[{'path':str(ref.resolve()),'sha256':hashlib.sha256(b'ref').hexdigest(),'role':role} for role in ('presenter','product')]
            broker=module.Broker(emit=lambda event:None,read=lambda:'{"operation":"ack","requestId":"r1","token":"t"}\n',session_factory=factory)
            cmd={'requestId':'r1','jobId':'j1','stage':'ugc','prompt':'p','references':refs,'operation':'resume','waitSeconds':1,'credentials':'c','headed':False,'output':folder,'checkpoint':{'jobId':'j1','requestId':'r1','stage':'ugc','prompt':'p','references':refs,'sendAttempted':True,'conversationUrl':'https://www.meta.ai/prompt/abc'}}
            with patch.object(module.uuid,'uuid4',return_value='t'):
                broker.execute(cmd)
            self.assertIsNone(broker.session,'broken browser session is closed and cleared')
            self.assertEqual(closed,[1])

    def test_webp_cover_normalizes_to_jpeg_without_altering_png_jpeg(self):
        import subprocess
        webp=subprocess.run(['ffmpeg','-nostdin','-v','error','-f','lavfi','-i','color=c=red:s=180x320:d=0.1','-frames:v','1','-f','webp','pipe:1'],capture_output=True,check=True).stdout
        self.assertEqual(worker.media_type(webp),'image')
        self.assertIsNone(worker.cover_extension(webp))
        self.assertEqual(webp[:4]+webp[8:12],b'RIFFWEBP')
        converted=worker.normalize_cover_bytes(webp)
        self.assertEqual(worker.cover_extension(converted),'jpg')
        png=b'\x89PNG\r\n\x1a\nraw-png-bytes'
        jpeg=b'\xff\xd8\xff\xe0raw-jpeg-bytes'
        corrupt_webp=b'RIFF\x10\x00\x00\x00WEBPcorrupt'
        self.assertEqual(worker.normalize_cover_bytes(png),png)
        self.assertEqual(worker.normalize_cover_bytes(jpeg),jpeg)
        self.assertEqual(worker.normalize_cover_bytes(corrupt_webp),corrupt_webp)

    def test_same_chat_ugc_turn3_reattaches_character_and_product_without_new_chat(self):
        import json
        from playwright.sync_api import sync_playwright
        from types import SimpleNamespace
        from unittest.mock import patch
        svg1 = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%224%22 height=%224%22%3E%3C/svg%3E#presenter'
        svg2 = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%225%22 height=%225%22%3E%3C/svg%3E#product'
        names = ['11111111-1111-4111-8111-111111111111.png', '22222222-2222-4222-8222-222222222222.webp']
        with sync_playwright() as p, tempfile.TemporaryDirectory() as root:
            browser = p.chromium.launch(headless=True)
            try:
                url = 'https://www.meta.ai/prompt/original'
                real = browser.new_page()
                folder = Path(root)
                refs = []
                for role, name in zip(('presenter', 'product'), names):
                    path = folder / name
                    path.write_bytes(role.encode())
                    refs.append({'path': str(path), 'role': role, 'sha256': hashlib.sha256(role.encode()).hexdigest()})
                refs = worker.reference_manifest(refs)
                # Prior Turn 1 user bubble already uses svg1/svg2 URLs; composer preview reuses the exact same URLs.
                turn1_buttons = (f'<button data-inline-image-id="1001" aria-label="Open {names[0]}"><img src="{svg1}" alt="{names[0]}"></button>'
                                 f'<button data-inline-image-id="1002" aria-label="Open {names[1]}"><img src="{svg2}" alt="{names[1]}"></button>')
                history = (f'<div class="group/user-message"><span data-slot="text" class="text-response">plan{turn1_buttons}</span></div>'
                           '<div data-testid="assistant-message"><div class="markdown-content">{"ok":true}</div></div>'
                           '<div class="group/user-message"><span class="line-clamp-5">cover-turn</span></div>'
                           f'<div data-testid="assistant-message"><img src="{svg1}" alt="cover"></div>')
                visited, uploaded, sent, events, clock = [], [], [], [], [0.0]

                class Page:
                    def __init__(self):
                        self.url = url
                        self.submitted = False
                        self.hydrated = False
                    def is_closed(self):
                        return False
                    def locator(self, selector):
                        return real.locator(selector)
                    def goto(self, target, **_kw):
                        visited.append(target)
                        self.url = target
                        real.set_content(history)
                        real.wait_for_function('Array.from(document.querySelectorAll("img")).every(x=>x.complete&&x.naturalWidth>0)')
                    def wait_for_timeout(self, ms):
                        clock[0] += ms / 1000
                        if self.submitted and not self.hydrated and clock[0] >= 2.0:
                            self.hydrated = True
                            turn3_buttons = (f'<button data-inline-image-id="7001" aria-label="Open {names[0]}"><img src="{svg1}" alt="{names[0]}"></button>'
                                             f'<button data-inline-image-id="7002" aria-label="Open {names[1]}"><img src="{svg2}" alt="{names[1]}"></button>')
                            real.set_content(history + f'<div class="group/user-message"><span data-slot="text" class="text-response">video-turn{turn3_buttons}</span></div>')
                            real.wait_for_function('Array.from(document.querySelectorAll("img")).every(x=>x.complete&&x.naturalWidth>0)')

                page = Page()
                session = {'backend': object(), 'ai': object(), 'pages': {'r-ugc': page}, 'poll_state': {}}
                command = {
                    'output': root, 'stage': 'ugc', 'videoOnly': True, 'jobId': 'j', 'requestId': 'r-ugc',
                    'operation': 'generate', 'prompt': 'video-turn', 'conversationUrl': url,
                    'parentRequestId': 'cover-id', 'parentPrompt': 'cover-turn',
                    'references': refs, 'waitSeconds': 10, 'yieldAfterBinding': True,
                    'checkpoint': {'jobId': 'j', 'requestId': 'r-ugc', 'stage': 'ugc', 'videoOnly': True, 'sendAttempted': False},
                }

                def attach_files(paths):
                    uploaded.append(list(paths))
                    real.set_content(history + f'<div id="composer-preview"><img src="{svg1}"><img src="{svg2}"></div>')
                    real.wait_for_function('Array.from(document.querySelectorAll("img")).every(x=>x.complete&&x.naturalWidth>0)')

                def press_enter(key):
                    self.assertEqual(key, 'Enter')
                    self.assertEqual(len(uploaded), 1, 'presenter and product must be attached before Enter')
                    sent.append(key)
                    page.submitted = True
                    # Message text renders before inline image buttons hydrate; binding must wait for reference hydration.
                    real.set_content(history + '<div class="group/user-message"><span data-slot="text" class="text-response">video-turn</span></div>')

                file_input = SimpleNamespace(set_input_files=attach_files)
                composer = SimpleNamespace(fill=lambda _t: None, press=press_enter)
                with patch.object(worker, 'ready_composer', return_value=(file_input, composer)), \
                     patch.object(worker.time, 'monotonic', side_effect=lambda: clock[0]), \
                     patch.object(worker.time, 'time', side_effect=lambda: 1000 + clock[0]), \
                     patch.object(worker, 'emit', side_effect=lambda kind, **kw: events.append((kind, kw))):
                    page.goto(url)
                    visited.clear()
                    worker.run(command, session)

                self.assertEqual(visited, [url], 'Turn 3 opens the existing conversationUrl directly without opening a new root chat')
                self.assertEqual(uploaded, [[r['path'] for r in refs]])
                self.assertEqual(sent, ['Enter'])
                self.assertEqual(events[-1][0], 'waiting')
                saved = json.loads((folder / 'ugc-checkpoint.json').read_text(encoding='utf-8'))
                self.assertEqual(saved['conversationUrl'], url)
                self.assertEqual(saved['parentRequestId'], 'cover-id')
                self.assertEqual(saved['responseCount'], 2)
                self.assertEqual(saved['referenceIds'], ['7001', '7002'])
                self.assertTrue(saved['identityBound'])

                # Missing composer preview thumbnails in Turn 3 must block with META_INPUT before Enter (history images must not satisfy composer check)
                fail_root = folder / 'missing-thumbs'
                fail_root.mkdir()
                fail_events, fail_sent = [], []
                page2 = Page()
                session2 = {'backend': object(), 'ai': object(), 'pages': {'r-fail': page2}, 'poll_state': {}}
                fail_cmd = {
                    **command, 'output': str(fail_root), 'requestId': 'r-fail',
                    'checkpoint': {'jobId': 'j', 'requestId': 'r-fail', 'stage': 'ugc', 'videoOnly': True, 'sendAttempted': False},
                }
                noop_input = SimpleNamespace(set_input_files=lambda _paths: None)
                fail_composer = SimpleNamespace(fill=lambda _t: None, press=lambda k: fail_sent.append(k))
                with patch.object(worker, 'ready_composer', return_value=(noop_input, fail_composer)), \
                     patch.object(worker.time, 'monotonic', side_effect=lambda: clock[0]), \
                     patch.object(worker, 'emit', side_effect=lambda kind, **kw: fail_events.append((kind, kw))):
                    page2.goto(url)
                    worker.run(fail_cmd, session2)
                self.assertEqual(fail_sent, [], 'must never press Enter when Turn 3 attachments fail to render')
                self.assertEqual(fail_events[-1][0], 'blocked')
                self.assertEqual(fail_events[-1][1].get('code'), 'META_INPUT')
                self.assertTrue(fail_events[-1][1].get('beforeSubmission'))
                fail_saved = json.loads((fail_root / 'ugc-checkpoint.json').read_text(encoding='utf-8'))
                self.assertFalse(fail_saved.get('sendAttempted'))
                # Unlatched Turn 3 resume on reopened DOM (skip-cover: Turn 1 also has 2 inline refs; reopened Turn 3 omits UUID alt/aria-label)
                resume_root = folder / 'resume-unlatched-turn3'
                resume_root.mkdir()
                skip_cover_history = (f'<div class="group/user-message"><span data-slot="text" class="text-response">plan{turn1_buttons}</span></div>'
                                      '<div data-testid="assistant-message"><div class="markdown-content">{"ok":true}</div></div>')
                reopened_temp = skip_cover_history + f'<div class="group/user-message"><span data-slot="text" class="text-response">video-turn<button data-inline-image-id="temp"><img src="{svg1}" alt=""></button><button data-inline-image-id="temp"><img src="{svg2}" alt=""></button></span></div>'
                reopened_ready = skip_cover_history + f'<div class="group/user-message"><span data-slot="text" class="text-response">video-turn<button data-inline-image-id="8001"><img src="{svg1}" alt=""></button><button data-inline-image-id="8002"><img src="{svg2}" alt=""></button></span></div>'
                r_clock, r_events, r_sent = [0.0], [], []

                class ReopenedTurn3Page:
                    def __init__(self):
                        self.url = 'about:blank'
                    def is_closed(self):
                        return False
                    def locator(self, selector):
                        return real.locator(selector)
                    def goto(self, target, **_kw):
                        self.url = target
                        real.set_content(reopened_temp)
                    def wait_for_timeout(self, ms):
                        r_clock[0] += ms / 1000
                        if r_clock[0] >= 2.0:
                            real.set_content(reopened_ready)

                r_page = ReopenedTurn3Page()
                r_session = {'backend': object(), 'ai': object(), 'pages': {'r-resume-t3': r_page}, 'poll_state': {}}
                unlatched_cp = {
                    'jobId': 'j', 'requestId': 'r-resume-t3', 'stage': 'ugc', 'videoOnly': True,
                    'sendAttempted': True, 'prompt': 'video-turn', 'parentRequestId': 'plan-id',
                    'conversationUrl': url, 'baseline': [], 'responseCount': 1, 'references': refs,
                }
                (resume_root / 'ugc-checkpoint.json').write_text(json.dumps(unlatched_cp), encoding='utf-8')
                resume_cmd = {
                    'output': str(resume_root), 'stage': 'ugc', 'videoOnly': True, 'jobId': 'j',
                    'requestId': 'r-resume-t3', 'operation': 'resume', 'prompt': 'video-turn',
                    'conversationUrl': url, 'parentRequestId': 'plan-id', 'parentPrompt': 'plan',
                    'references': refs, 'waitSeconds': 6, 'yieldAfterBinding': True, 'checkpoint': unlatched_cp,
                }
                with patch.object(worker, 'ready_composer', side_effect=AssertionError('resume must not open composer')), \
                     patch.object(worker.time, 'monotonic', side_effect=lambda: r_clock[0]), \
                     patch.object(worker.time, 'time', side_effect=lambda: 2000 + r_clock[0]), \
                     patch.object(worker, 'emit', side_effect=lambda kind, **kw: r_events.append((kind, kw))):
                    worker.run(resume_cmd, r_session)
                self.assertEqual(r_sent, [])
                self.assertEqual(r_events[-1][0], 'waiting')
                resumed_saved = json.loads((resume_root / 'ugc-checkpoint.json').read_text(encoding='utf-8'))
                self.assertEqual(resumed_saved.get('referenceIds'), ['8001', '8002'], 'ignores duplicate non-numeric temp IDs and captures hydrated numeric Turn 3 referenceIds on resume')
                self.assertTrue(resumed_saved.get('identityBound'), 'unlatched Turn 3 resume binds cleanly on reopened Meta DOM without UUID alt attributes')
                real.close()
            finally:
                browser.close()

    def test_cover_and_ugc_refusal_text_fails_fast_and_respects_guards(self):
        from playwright.sync_api import sync_playwright
        from unittest.mock import patch
        from types import SimpleNamespace
        import inspect
        self.assertGreaterEqual(
            inspect.signature(worker.wait_for_parent_prompt).parameters['timeout_seconds'].default,
            25,
            'wait_for_parent_prompt must allow at least 25s for client hydration on follow-up turns',
        )
        self.assertTrue(worker.is_generation_refusal_text('ทำภาพปกแบบนี้ให้ไม่ได้ตรงตามที่ขอไว้ค่ะ เพราะเป็นการนำภาพใบหน้าของคนจริงมาวางคู่กับสินค้า'))
        self.assertTrue(worker.is_generation_refusal_text("I can't make this one as requested, because it would recreate that specific person's face from your reference photo"))
        self.assertFalse(worker.is_generation_refusal_text('Creating your video now... please wait'))

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                for stage, html, video_only in (
                    ('cover', '<div class="group/user-message"><span class="line-clamp-5">plan prompt</span></div><div data-testid="assistant-message"><div class="markdown-content">{"ok":true}</div></div><div class="group/user-message"><span class="line-clamp-5">cover prompt</span></div><div data-testid="assistant-message" data-status="complete"><div class="markdown-content">ภาพปกแบบนี้ทำไม่ได้ค่ะ เพราะต้องใช้ใบหน้าของคนจริงจากภาพอ้างอิง</div></div>', False),
                    ('ugc', '<div class="group/user-message"><span class="line-clamp-5">plan prompt</span></div><div data-testid="assistant-message" data-status="complete"><div class="markdown-content">{"ok":true}</div></div><div class="group/user-message"><span class="line-clamp-5">video prompt</span></div><div data-testid="assistant-message" data-status="complete"><div class="markdown-content">I can\'t make this one as requested, because it would recreate that specific person\'s face as the presenter. Which one should I use?</div></div>', True),
                ):
                    with self.subTest(stage=stage), tempfile.TemporaryDirectory() as root:
                        real = browser.new_page()
                        url = f'https://www.meta.ai/prompt/refusal-{stage}'
                        real.set_content(html)
                        clock = [0.0]
                        events = []
                        goto_calls = []

                        class Page:
                            def __init__(self):
                                self.url = url
                            def locator(self, selector):
                                return real.locator(selector)
                            def goto(self, target, **kw):
                                goto_calls.append(target)
                                self.url = target
                            def is_closed(self):
                                return False
                            def close(self):
                                pass
                            def wait_for_timeout(self, ms):
                                clock[0] += ms / 1000

                        page = Page()
                        p_file = Path(root) / 'ref.png'
                        p_file.write_bytes(b'png')
                        refs = [{'path': str(p_file), 'role': r, 'sha256': hashlib.sha256(b'png').hexdigest()} for r in ('presenter', 'product')]
                        cp_refs = worker.reference_manifest(refs)
                        session = {'backend': SimpleNamespace(_page=page), 'ai': object(), 'pages': {'req-refusal': page}, 'poll_state': {}}
                        cp = {
                            'jobId': 'j-ref', 'requestId': 'req-refusal', 'stage': stage,
                            'sendAttempted': True, 'identityBound': True, 'conversationUrl': url,
                            'parentRequestId': 'p1',
                            'prompt': 'video prompt' if stage == 'ugc' else 'cover prompt',
                            'baseline': [], 'responseCount': 1,
                            'references': cp_refs,
                            **({'videoOnly': True} if stage == 'ugc' else {}),
                        }
                        cmd = {
                            'output': root, 'stage': stage, 'jobId': 'j-ref', 'requestId': 'req-refusal',
                            'operation': 'resume', 'waitSeconds': 20, 'checkpoint': cp,
                            'prompt': cp['prompt'], 'references': refs,
                            'parentRequestId': 'p1', 'parentPrompt': 'plan prompt', 'conversationUrl': url,
                            **({'videoOnly': True} if stage == 'ugc' else {}),
                        }
                        with patch.object(worker.time, 'monotonic', side_effect=lambda: clock[0]), \
                             patch.object(worker.time, 'time', side_effect=lambda: 1000 + clock[0]), \
                             patch.object(worker, 'emit', side_effect=lambda k, **kw: events.append((k, kw))):
                            worker.run(cmd, session)
                        self.assertEqual(events[-1][0], 'invalid', events)
                        self.assertTrue(events[-1][1]['checkpoint'].get('completedInvalid'))
                        self.assertLess(clock[0], 15.0, 'must fail fast around ~8-10s instead of waiting full deadline')

                # Parent prompt hydration waits up to 25s default and succeeds when DOM mounts after 18s
                with tempfile.TemporaryDirectory() as root:
                    real = browser.new_page()
                    real.set_content('<div>hydrating</div>')
                    clock = [0.0]

                    class SlowHydratePage:
                        def __init__(self):
                            self.url = 'https://www.meta.ai/prompt/hydrate-1'
                        def locator(self, selector):
                            return real.locator(selector)
                        def wait_for_timeout(self, ms):
                            clock[0] += ms / 1000
                            if clock[0] >= 18.0:
                                real.set_content('<div class="group/user-message"><span class="line-clamp-5">plan prompt</span></div>')

                    with patch.object(worker.time, 'monotonic', side_effect=lambda: clock[0]):
                        self.assertTrue(worker.wait_for_parent_prompt(SlowHydratePage(), 'plan prompt'))

                # Diagnostic written when wait_for_parent_prompt fails
                with tempfile.TemporaryDirectory() as root:
                    real = browser.new_page()
                    real.set_content('<div>still loading</div>')

                    class MissPage:
                        def __init__(self):
                            self.url = 'https://www.meta.ai/prompt/miss-1'
                        def locator(self, selector):
                            return real.locator(selector)
                        def goto(self, target, **kw):
                            pass
                        def is_closed(self):
                            return False
                        def wait_for_timeout(self, ms):
                            pass

                    p_file = Path(root) / 'diag.png'
                    p_file.write_bytes(b'png')
                    diag_refs = [{'path': str(p_file), 'role': r, 'sha256': hashlib.sha256(b'png').hexdigest()} for r in ('presenter', 'product')]
                    miss_page = MissPage()
                    events = []
                    with patch.object(worker, 'wait_for_parent_prompt', return_value=False), \
                         patch.object(worker, 'emit', side_effect=lambda k, **kw: events.append((k, kw))):
                        worker.run({
                            'output': root, 'stage': 'ugc', 'jobId': 'j-diag', 'requestId': 'req-diag',
                            'operation': 'generate', 'prompt': 'video prompt', 'parentRequestId': 'p1',
                            'parentPrompt': 'plan prompt', 'conversationUrl': 'https://www.meta.ai/prompt/miss-1',
                            'references': diag_refs, 'videoOnly': True, 'waitSeconds': 4,
                        }, {'backend': SimpleNamespace(_page=miss_page), 'ai': object(), 'pages': {'req-diag': miss_page}, 'poll_state': {}})
                    self.assertEqual(events[-1][0], 'blocked')
                    self.assertEqual(events[-1][1].get('code'), 'META_INPUT')
                    self.assertTrue((Path(root) / 'ugc-last-wait.json').exists(), 'must write wait diagnostic on META_INPUT timeout')
            finally:
                browser.close()

    def test_p63_image_only_cover_768x1344_composer_priority_broken_reset_and_copyright_refusal(self):
        from playwright.sync_api import sync_playwright
        from unittest.mock import patch
        from types import SimpleNamespace

        # 1) Expanded copyright/trademark/general refusal patterns without matching normal progress text
        for refusal in (
            'ขออภัยค่ะ ไม่สามารถสร้างวิดีโอที่มีตัวละครลิขสิทธิ์ของ Disney ได้ กรุณาใช้สินค้าอื่นแทน',
            'สร้างวิดีโอนี้ให้ไม่ได้ค่ะ เนื่องจากมีเครื่องหมายการค้าหรือทรัพย์สินทางปัญญาในภาพ',
            "I'm sorry, I'm not able to generate a video featuring copyrighted Disney characters.",
            "Sorry, I can't create videos with trademarked logos or copyrighted artwork.",
        ):
            self.assertTrue(worker.is_generation_refusal_text(refusal), refusal)
        self.assertFalse(worker.is_generation_refusal_text('กำลังสร้างภาพหน้าปกให้ตามสเปกที่วางไว้ค่ะ รอสักครู่นะคะ'))

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                # 2) Image-only 768x1344 cover (no COPY_SELECTOR button, no data-status="complete") is detected & stabilizes in 8s
                page = browser.new_page()
                svg_768x1344 = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22768%22 height=%221344%22%3E%3C/svg%3E#cover768'
                svg_icon = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2232%22 height=%2232%22%3E%3C/svg%3E#icon'
                page.set_content(f'<div data-testid="assistant-message"><img src="{svg_icon}"><img src="{svg_768x1344}"></div>')
                page.wait_for_function('Array.from(document.querySelectorAll("img")).every(x=>x.complete&&x.naturalWidth>0)')
                resp = page.locator(worker.ASSISTANT_SELECTOR).nth(0)
                detected = worker.cover_sources(resp, set())
                self.assertEqual(detected, [svg_768x1344], 'must capture Meta 768x1344 cover image while ignoring small icons')

                poll_state = {}
                self.assertIsNone(worker.stable_cover(svg_768x1344, poll_state, 0.0, True, False, False), 'must wait while Stop button is visible')
                self.assertIsNone(worker.stable_cover(svg_768x1344, poll_state, 1.0, False, True, False), 'must wait while generating indicator is visible')
                self.assertIsNone(worker.stable_cover(svg_768x1344, poll_state, 2.0, False, False, False), 'first observation starts stability clock')
                self.assertIsNone(worker.stable_cover(svg_768x1344, poll_state, 9.5, False, False, False), 'must wait full 8s stability')
                self.assertEqual(worker.stable_cover(svg_768x1344, poll_state, 10.1, False, False, False), svg_768x1344, 'image-only cover without COPY_SELECTOR must stabilize at >=8s')

                # 3) Multi-fragment .markdown-content copyright refusal on cover stage fails fast in <15s
                with tempfile.TemporaryDirectory() as root:
                    multi_refusal_html = (
                        '<div class="group/user-message"><span class="line-clamp-5">plan prompt</span></div>'
                        '<div data-testid="assistant-message"><div class="markdown-content">{"ok":true}</div></div>'
                        '<div class="group/user-message"><span class="line-clamp-5">cover prompt</span></div>'
                        '<div data-testid="assistant-message">'
                        '<div class="markdown-content"><p>ขออภัยค่ะ ไม่สามารถสร้างภาพหน้าปกที่มีตัวละครลิขสิทธิ์ของ Disney ได้</p></div>'
                        '<div class="markdown-content"><p>กรุณาเลือกภาพสินค้าที่ไม่มีลายตัวละครลิขสิทธิ์แทนนะคะ</p></div>'
                        '<button aria-label="Copy"></button>'
                        '</div>'
                    )
                    real_ref = browser.new_page()
                    real_ref.set_content(multi_refusal_html)
                    clock = [0.0]
                    events = []

                    class RefPage:
                        url = 'https://www.meta.ai/prompt/p63-cover-refusal'
                        def locator(self, s): return real_ref.locator(s)
                        def goto(self, target, **kw): self.url = target
                        def is_closed(self): return False
                        def close(self): pass
                        def wait_for_timeout(self, ms): clock[0] += ms / 1000

                    p_file = Path(root) / 'ref.png'
                    p_file.write_bytes(b'png')
                    refs = [{'path': str(p_file), 'role': r, 'sha256': hashlib.sha256(b'png').hexdigest()} for r in ('presenter', 'product')]
                    cp_refs = worker.reference_manifest(refs)
                    rpage = RefPage()
                    session = {'backend': SimpleNamespace(_page=rpage), 'ai': object(), 'pages': {'req-cov-ref': rpage}, 'poll_state': {}}
                    cp = {
                        'jobId': 'j-p63', 'requestId': 'req-cov-ref', 'stage': 'cover',
                        'sendAttempted': True, 'identityBound': True, 'conversationUrl': rpage.url,
                        'parentRequestId': 'p1', 'prompt': 'cover prompt', 'baseline': [], 'responseCount': 1,
                        'references': cp_refs,
                    }
                    cmd = {
                        'output': root, 'stage': 'cover', 'jobId': 'j-p63', 'requestId': 'req-cov-ref',
                        'operation': 'resume', 'waitSeconds': 20, 'checkpoint': cp, 'prompt': 'cover prompt',
                        'references': refs, 'parentRequestId': 'p1', 'parentPrompt': 'plan prompt', 'conversationUrl': rpage.url,
                    }
                    with patch.object(worker.time, 'monotonic', side_effect=lambda: clock[0]), \
                         patch.object(worker.time, 'time', side_effect=lambda: 1000 + clock[0]), \
                         patch.object(worker, 'emit', side_effect=lambda k, **kw: events.append((k, kw))):
                        worker.run(cmd, session)
                    self.assertEqual(events[-1][0], 'invalid', events)
                    self.assertTrue(events[-1][1]['checkpoint'].get('completedInvalid'))
                    self.assertLess(clock[0], 15.0)
                    real_ref.close()

                # 4) ready_composer prioritizes [data-testid="composer-input"] when an extra [role="textbox"] (e.g. search) is visible
                comp_page = browser.new_page()
                comp_page.set_content(
                    '<input type="file">'
                    '<div role="textbox" contenteditable="true" aria-label="Search chats">search</div>'
                    '<div data-testid="composer-input" role="textbox" contenteditable="true"></div>'
                )
                files_loc, comp_loc = worker.ready_composer(comp_page, timeout_seconds=1.5, stable_seconds=0.2)
                self.assertEqual(files_loc.count(), 1)
                self.assertEqual(comp_loc.count(), 1)
                comp_loc.fill('hello composer')
                self.assertEqual(comp_page.locator('[data-testid="composer-input"]').inner_text(), 'hello composer')
                comp_page.close()

                # 5) PreSubmitAdapterError marks owned_session['broken'] = True and closes unsent tab, whereas PreSubmitInputError only closes unsent tab
                with tempfile.TemporaryDirectory() as root:
                    p_file = Path(root) / 'ref2.png'
                    p_file.write_bytes(b'png')
                    refs = [{'path': str(p_file), 'role': r, 'sha256': hashlib.sha256(b'png').hexdigest()} for r in ('presenter', 'product')]

                    class TrackPage:
                        def __init__(self):
                            self.url = 'https://www.meta.ai/'
                            self.closed_count = 0
                        def is_closed(self): return self.closed_count > 0
                        def close(self): self.closed_count += 1
                        def goto(self, u, **kw): self.url = u
                        def locator(self, _s): return SimpleNamespace(inner_text=lambda: '', evaluate_all=lambda *_: [])
                        def wait_for_timeout(self, _ms): pass

                    t_in = TrackPage()
                    sess_in = {'backend': SimpleNamespace(_page=t_in), 'ai': object(), 'pages': {'req-in': t_in}, 'poll_state': {'req-in': {'x': 1}}}
                    ev_in = []
                    with patch.object(worker, 'account_limit_visible', return_value=False), \
                         patch.object(worker, 'wait_for_parent_prompt', return_value=False), \
                         patch.object(worker, 'write_wait_diagnostic'), \
                         patch.object(worker, 'emit', side_effect=lambda k, **kw: ev_in.append((k, kw))):
                        worker.run({
                            'output': root, 'stage': 'ugc', 'videoOnly': True, 'jobId': 'j-in', 'requestId': 'req-in',
                            'operation': 'generate', 'prompt': 'p', 'parentRequestId': 'p1', 'parentPrompt': 'plan',
                            'conversationUrl': 'https://www.meta.ai/prompt/x', 'references': refs, 'waitSeconds': 2,
                        }, sess_in)
                    self.assertEqual(ev_in[-1][1].get('code'), 'META_INPUT')
                    self.assertFalse(sess_in.get('broken'), 'PreSubmitInputError must NOT kill warm session')
                    self.assertNotIn('req-in', sess_in['pages'], 'unsent PreSubmitInputError tab must be closed')
                    self.assertEqual(t_in.closed_count, 1)

                    t_ad = TrackPage()
                    sess_ad = {'backend': SimpleNamespace(_page=t_ad), 'ai': object(), 'pages': {'req-ad': t_ad}, 'poll_state': {'req-ad': {'x': 1}}}
                    ev_ad = []
                    with patch.object(worker, 'account_limit_visible', return_value=False), \
                         patch.object(worker, 'ready_composer', side_effect=worker.PreSubmitAdapterError('Meta upload/composer controls did not become uniquely ready; no prompt was sent')), \
                         patch.object(worker, 'emit', side_effect=lambda k, **kw: ev_ad.append((k, kw))):
                        worker.run({
                            'output': root, 'stage': 'analysis', 'nativePlan': True, 'jobId': 'j-ad', 'requestId': 'req-ad',
                            'operation': 'generate', 'prompt': 'p', 'references': refs, 'waitSeconds': 2,
                        }, sess_ad)
                    self.assertEqual(ev_ad[-1][0], 'blocked')
                    self.assertTrue(sess_ad.get('broken'), 'PreSubmitAdapterError MUST mark owned_session broken so wedged browser resets')
                    self.assertNotIn('req-ad', sess_ad['pages'], 'unsent PreSubmitAdapterError tab must be closed')
                    self.assertEqual(t_ad.closed_count, 1)
                page.close()
            finally:
                browser.close()


if __name__=='__main__':
    unittest.main()
