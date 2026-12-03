"""One owned Meta operation. JSONL stdout is a protocol; never print credentials."""
import base64
import ctypes
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.request
from urllib.parse import urlparse

logging.disable(logging.CRITICAL)
ASSISTANT_SELECTOR = '[data-testid="assistant-message"]'
COPY_SELECTOR = 'button[aria-label*="Copy" i], button[aria-label*="คัดลอก"], [data-testid="copy-message"]'


def own_process_tree():
    """Windows closes the owned browser tree even if the worker is terminated."""
    if sys.platform != 'win32':
        raise RuntimeError('Owned Windows worker required')
    from ctypes import wintypes
    class Basic(ctypes.Structure):
        _fields_=[('process_time',ctypes.c_longlong),('job_time',ctypes.c_longlong),('flags',wintypes.DWORD),
                  ('min_working',ctypes.c_size_t),('max_working',ctypes.c_size_t),('process_limit',wintypes.DWORD),
                  ('affinity',ctypes.c_size_t),('priority',wintypes.DWORD),('scheduling',wintypes.DWORD)]
    class Extended(ctypes.Structure):
        _fields_=[('basic',Basic),('io',ctypes.c_ulonglong*6),('process_memory',ctypes.c_size_t),
                  ('job_memory',ctypes.c_size_t),('peak_process',ctypes.c_size_t),('peak_job',ctypes.c_size_t)]
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    kernel.CreateJobObjectW.argtypes=[ctypes.c_void_p,wintypes.LPCWSTR];kernel.CreateJobObjectW.restype=wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes=[wintypes.HANDLE,ctypes.c_int,ctypes.c_void_p,wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes=[wintypes.HANDLE,wintypes.HANDLE]
    kernel.GetCurrentProcess.restype=wintypes.HANDLE
    handle=kernel.CreateJobObjectW(None,None)
    limits=Extended();limits.basic.flags=0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not handle or not kernel.SetInformationJobObject(handle,9,ctypes.byref(limits),ctypes.sizeof(limits)) or not kernel.AssignProcessToJobObject(handle,kernel.GetCurrentProcess()):
        raise RuntimeError('Cannot establish worker process ownership')
    # Non-inheritable handle stays open for this worker's entire lifetime.
    return handle


def emit(kind, **values):
    print(json.dumps({"type": kind, **values}, ensure_ascii=False), flush=True)


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix('.pending')
    with temp.open('w', encoding='utf-8') as stream:
        json.dump(value, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)


class Blob(ctypes.Structure):
    _fields_ = [('size', ctypes.c_ulong), ('data', ctypes.POINTER(ctypes.c_ubyte))]


def protect(data, decrypt=False):
    if sys.platform != 'win32':
        raise RuntimeError('Windows DPAPI required')
    buf = ctypes.create_string_buffer(data)
    source = Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte)))
    target = Blob()
    fn = ctypes.windll.crypt32.CryptUnprotectData if decrypt else ctypes.windll.crypt32.CryptProtectData
    if not fn(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)):
        raise RuntimeError('DPAPI operation failed')
    try:
        return ctypes.string_at(target.data, target.size)
    finally:
        local_free = ctypes.windll.kernel32.LocalFree
        local_free.argtypes = [ctypes.c_void_p]
        local_free.restype = ctypes.c_void_p
        local_free(target.data)


def conversation_url(url):
    return isinstance(url,str) and bool(re.fullmatch(r'https://www\.meta\.ai/prompt/[A-Za-z0-9_-]+/?', url))


def same_conversation(url, expected):
    return conversation_url(url) and conversation_url(expected) and url.rstrip('/') == expected.rstrip('/')


def account_limit_visible(page, response_start=None):
    # Read visible provider UI, excluding user text, navigation and old replies.
    texts = page.locator('body').evaluate('''(body,start)=>{
        const replies=[...body.querySelectorAll('[data-testid="assistant-message"]')];
        return [...body.querySelectorAll('*')].filter(el=>{
            if(el.children.length||!el.getClientRects().length||getComputedStyle(el).visibility==='hidden')return false;
            if(el.closest('[class~="group/user-message"],nav,aside,textarea,[contenteditable="true"]'))return false;
            const reply=el.closest('[data-testid="assistant-message"]');
            return !reply||(start!==null&&replies.indexOf(reply)>=start);
        }).map(el=>el.textContent||'');
    }''', response_start)
    return any(re.search(r"^\s*(?:you(?:'|’)ve reached your limit|you reached your limit|upgrade to do more|(?:you(?:'|’)ve |you have )?(?:run out of|used all (?:of )?your) (?:video |media |generation )?credits|ถึงขีดจำกัดการสร้าง(?:วิดีโอ|สื่อ)|โควตา(?:สร้างวิดีโอ|สร้างสื่อ)หมด)[.!\s]*$", text, re.I) for text in texts)


def emit_account_limit(page, checkpoint, checkpoint_path, before_submission=False):
    # Capture only an exact matched conversation, never a stale parent/chat URL.
    if checkpoint.get('sendAttempted') and not checkpoint.get('parentRequestId') and conversation_url(page.url) and user_prompt_matches(page, checkpoint['prompt'], latest=True):
        checkpoint['conversationUrl'] = page.url
    checkpoint['blockedCode'] = 'META_LIMIT'
    atomic_json(checkpoint_path, checkpoint)
    emit('blocked', code='META_LIMIT', reason='Meta AI ติด limit — พักคิวแล้ว กรุณาอัปเกรดแผนหรือรอโควตากลับมา', checkpoint=checkpoint, beforeSubmission=before_submission)


def reference_manifest(refs):
    result = []
    for ref in refs:
        path = Path(ref['path']).resolve(strict=True)
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != ref['sha256']:
            raise RuntimeError('Reference hash mismatch')
        result.append({'path': str(path), 'role': ref['role'], 'sha256': actual})
    if not result:
        raise RuntimeError('References are required')
    return result


def downloaded_result(checkpoint, folder, job_id, stage, request_id=None):
    if checkpoint and (checkpoint.get('jobId') != job_id or checkpoint.get('stage') != stage):
        raise RuntimeError('Checkpoint identity conflict')
    if request_id and checkpoint.get('requestId') != request_id:
        raise RuntimeError('Checkpoint request identity conflict')
    if not checkpoint.get('downloadedPath'):
        return None
    path = Path(checkpoint['downloadedPath']).resolve(strict=True)
    if (not checkpoint.get('completed') and not (stage == 'ugc' and checkpoint.get('videoSaved'))) or not path.is_relative_to(folder.resolve()) or hashlib.sha256(path.read_bytes()).hexdigest() != checkpoint.get('downloadedSha256'):
        raise RuntimeError('Downloaded file identity conflict')
    return str(path) if checkpoint.get('completed') else None


def media_type(data):
    if data.startswith(b'\x89PNG\r\n\x1a\n') or data.startswith(b'\xff\xd8\xff') or (data[:4] == b'RIFF' and data[8:12] == b'WEBP'):
        return 'image'
    if len(data) >= 12 and data[4:8] == b'ftyp':
        return 'video'
    return 'unknown'


def cover_extension(data):
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'png'
    if data.startswith(b'\xff\xd8\xff'):
        return 'jpg'
    return None


def normalize_cover_bytes(data):
    if cover_extension(data) or media_type(data) != 'image':
        return data
    kwargs = {'input': data, 'capture_output': True, 'timeout': 30}
    if sys.platform == 'win32':
        kwargs['creationflags'] = subprocess.CREATE_NO_WINDOW
    try:
        proc = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-q:v', '2', '-f', 'image2', '-vcodec', 'mjpeg', 'pipe:1'], **kwargs)
    except Exception:
        return data
    return proc.stdout if proc.returncode == 0 and cover_extension(proc.stdout) == 'jpg' else data


def completed_text_result(checkpoint, folder, job_id, stage, request_id):
    if checkpoint and (checkpoint.get('jobId') != job_id or checkpoint.get('stage') != stage or checkpoint.get('requestId') != request_id):
        raise RuntimeError('Checkpoint identity conflict')
    if not checkpoint.get('textPath'):
        return None
    path = Path(checkpoint['textPath']).resolve(strict=True)
    if not checkpoint.get('completed') or not path.is_relative_to(folder.resolve()) or path.stat().st_size > 65536 or hashlib.sha256(path.read_bytes()).hexdigest() != checkpoint.get('textSha256'):
        raise RuntimeError('Completed text identity conflict')
    return str(path)


def save_result(folder, name, data):
    target = folder / name
    partial = target.with_suffix('.partial')
    with partial.open('wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(partial, target)
    return str(target), hashlib.sha256(data).hexdigest()


def explicit_finished(response):
    # A loaded image/thumbnail or a quiet composer does not prove video generation finished.
    return response.get_attribute('data-status') in ('complete', 'completed') or response.get_attribute('data-state') in ('complete', 'completed') or response.locator('[data-testid="generation-complete"]').count() == 1


def stable_playable_video(responses, poll_state, now, stopping, baseline):
    videos = [video for response in responses for video in response.locator('video').evaluate_all('''xs=>xs.map(v=>({
      source:v.currentSrc||v.getAttribute('src')||'',readyState:v.readyState,duration:Number.isFinite(v.duration)?v.duration:null,
      width:v.videoWidth,height:v.videoHeight,visible:!!(v.isConnected&&v.getBoundingClientRect().width&&v.getBoundingClientRect().height)
    }))''')]
    video = next((v for v in reversed(videos) if v['visible'] and v['source'] and v['source'] not in baseline and v['readyState'] >= 2
                  and isinstance(v['duration'], (int, float)) and 0 < v['duration'] <= 120
                  and v['width'] >= 320 and v['height'] >= 320), None)
    if stopping or not video:
        poll_state.pop('videoTerminal', None)
        return None
    signature = (video['source'], round(video['duration'], 2), video['width'], video['height'])
    prior = poll_state.get('videoTerminal')
    if not prior or prior['signature'] != signature:
        poll_state['videoTerminal'] = {'signature': signature, 'since': now}
        return None
    return video['source'] if now - prior['since'] >= FINISH_STABLE_SECONDS else None


def cover_sources(response, baseline):
    sources = response.locator('img').evaluate_all('''xs=>xs.filter(x=>x.complete&&x.getClientRects().length
        &&x.naturalWidth>=480&&x.naturalHeight>=480
        &&!x.closest('video,button[data-inline-image-id]')).map(x=>x.currentSrc||x.src).filter(Boolean)''')
    return [source for source in sources if source not in baseline]


def stable_cover(source, poll_state, now, stopping, generating, terminal):
    if not source or stopping or generating:
        poll_state.pop('coverTerminal', None)
        return None
    if terminal:
        return source
    prior = poll_state.get('coverTerminal')
    if not prior or prior['source'] != source:
        poll_state['coverTerminal'] = {'source': source, 'since': now}
        return None
    return source if now - prior['since'] >= FINISH_STABLE_SECONDS else None


POST_TEXT_BLOCK = re.compile(r'\[POST_TEXT\][\s\S]*?\[/POST_TEXT\]')
POST_TEXT_STABLE_SECONDS = 4
FINISH_STABLE_SECONDS = 8
SETTLE_AFTER_VIDEO_SECONDS = 12
REFUSAL_TEXT_PATTERN = re.compile(
    r'(?:(?:สร้าง|ทำ|เจน)(?:ภาพ|รูป|ปก|ภาพหน้าปก|วิดีโอ|คลิป|สื่อ).*?(?:แบบนี้|ตรงตามที่ขอ|นี้|ให้).*?ไม่ได้|'
    r'ภาพปกแบบนี้ทำไม่ได้|'
    r'(?:ขออภัย|เสียใจด้วย).*?ไม่สามารถ(?:สร้าง|ทำ|เจน)(?:ภาพ|รูป|ปก|ภาพหน้าปก|วิดีโอ|คลิป|สื่อ)|'
    r'ไม่สามารถ(?:สร้าง|ทำ|เจน|นำภาพ)(?:ภาพ|รูป|ปก|ภาพหน้าปก|วิดีโอ|คลิป|สื่อ).*?(?:คนจริง|ใบหน้า|ลิขสิทธิ์|เครื่องหมายการค้า|ทรัพย์สินทางปัญญา|ตามที่ขอ|ได้)|'
    r'ไม่(?:สามารถ)?(?:สร้าง|ทำ|นำภาพ)(?:ภาพ|ปก|วิดีโอ|คลิป)?.*?(?:คนจริง|ใบหน้า)|'
    r'because it would recreate .*?person\'?s face|real,?\s*identifiable person|'
    r'I(?:\'m| am) (?:sorry,?\s*)?(?:not able|unable) to (?:make|create|generate) (?:a |an |this |that |the )?(?:one|image|cover|video|videos|media)|'
    r'(?:sorry,?\s*)?I can\'?t (?:make|create|generate) (?:a |an |this |that |the )?(?:one|image|cover|video|videos|media)(?: as requested|\b)|'
    r'cannot (?:make|create|generate) .*?(?:real person|identifiable face|specific person|copyright|trademark))',
    re.I | re.S,
)


def is_generation_refusal_text(text):
    cleaned = (text or '').strip()
    if len(cleaned) < 20:
        return False
    return bool(REFUSAL_TEXT_PATTERN.search(cleaned))


def direct_result_ready(video_saved, text, stopping, explicit_terminal, stable_seconds):
    # A quiet composer/copy button cannot certify a missing caption is finished. A complete, closed POST_TEXT block that
    # stays unchanged needs only a short read; a finish signal without the block still needs the long one.
    if not video_saved or stopping:
        return False
    if POST_TEXT_BLOCK.search(text):
        return stable_seconds >= POST_TEXT_STABLE_SECONDS
    return bool(explicit_terminal) and stable_seconds >= FINISH_STABLE_SECONDS


def note_timing(checkpoint, key, append=False):
    """Wall-clock milestones of one request (first seen / saved / accepted) so the flow can be tuned from evidence."""
    timing = checkpoint.setdefault('timing', {})
    now = time.time()
    if append:
        timing[key] = (list(timing.get(key, [])) + [now])[-12:]
    else:
        timing.setdefault(key, now)


class PreSubmitAdapterError(RuntimeError):
    pass


class PreSubmitInputError(PreSubmitAdapterError):
    pass


class AccountLimitReached(RuntimeError):
    pass


def assert_preparation_session(page):
    if not page.url.startswith('https://www.meta.ai/') or re.search(
        r'captcha|verify you are human|ยืนยันว่าคุณเป็นมนุษย์|try again later', page.locator('body').inner_text(), re.I
    ):
        raise SessionActionRequired('Account requires manual session action')
    if account_limit_visible(page):
        raise AccountLimitReached()


def ready_composer(page, timeout_seconds=30, stable_seconds=1, allow_self_heal=False, allow_reload=False):
    """Hydration can temporarily expose zero/duplicate controls; prefer canonical composer before generic textboxes."""
    files = page.locator('input[type=file]')
    primary = page.locator('textarea[data-testid="composer-input"], div[data-testid="composer-input"][contenteditable="true"], div[data-testid="composer-input"] [contenteditable="true"]').filter(visible=True)
    fallback = page.locator('[role="textbox"]').filter(visible=True)
    started = time.monotonic()
    deadline, stable_since, healed = started + timeout_seconds, None, False
    used_primary = None
    while time.monotonic() < deadline:
        use_primary = primary.count() > 0
        if use_primary != used_primary:
            stable_since = None
            used_primary = use_primary
        composer = primary if use_primary else fallback
        if files.count() == 1 and composer.count() == 1 and composer.is_enabled() and files.is_enabled():
            if stable_since is None:
                stable_since = time.monotonic()
            if time.monotonic() - stable_since >= stable_seconds:
                return files, composer
        else:
            stable_since = None
            if allow_self_heal and not healed and timeout_seconds >= 15 and time.monotonic() - started >= timeout_seconds / 2:
                healed = True
                assert_preparation_session(page)
                try:
                    if hasattr(page, 'keyboard'):
                        page.keyboard.press('Escape')
                    if allow_reload:
                        page.goto(page.url if conversation_url(page.url) else 'https://www.meta.ai/', wait_until='domcontentloaded', timeout=15000)
                except Exception:
                    pass
                assert_preparation_session(page)
        page.wait_for_timeout(200)
    raise PreSubmitAdapterError('Meta upload/composer controls did not become uniquely ready; no prompt was sent')


def authored_text(response, allow_fragments=False):
    bodies = response.locator('.markdown-content:not(:has([data-testid="thinking-status"]))')
    if allow_fragments:
        # Direct responses can split prose, video controls and POST_TEXT across
        # separate fragments within the already matched assistant message.
        return bodies.evaluate_all('''xs=>xs.filter(el=>!xs.some(other=>other!==el&&other.contains(el))).map(el=>{
            const copy=el.cloneNode(true);
            copy.querySelectorAll('button,[data-testid="thinking-status"],[data-testid="subagent-cot-list"]').forEach(x=>x.remove());
            const prose=[...copy.querySelectorAll('.ur-markdown')];
            const roots=prose.filter(part=>!prose.some(other=>other!==part&&other.contains(part)));
            if(roots.length)return roots.map(x=>(x.textContent||'').trim()).filter(Boolean).join('\\n');
            if(copy.querySelector('video,audio'))return '';
            return (copy.textContent||'').trim();
        }).filter(Boolean).join('\\n')''')
    if bodies.count() != 1:
        return ''
    return bodies.evaluate('''el=>{const copy=el.cloneNode(true);copy.querySelectorAll('button,[data-testid="thinking-status"],[data-testid="subagent-cot-list"]').forEach(x=>x.remove());return (copy.textContent||'').trim();}''')


def verify_submission_inputs(page, composer, prompt, attachment_sources, require_attachments=True):
    visible = set(page.locator('img').evaluate_all('(xs)=>xs.filter(x=>!x.closest(\'[class~="group/user-message"],[data-testid="assistant-message"]\')&&x.complete&&x.naturalWidth>0&&x.getClientRects().length).map(x=>x.currentSrc).filter(Boolean)'))
    if (require_attachments and not attachment_sources) or not attachment_sources.issubset(visible):
        raise PreSubmitInputError('Attached references disappeared before submission; no prompt was sent')


def user_prompt_matches(page, prompt, latest=False, offset=0):
    # Meta uses text-response spans for messages containing inline references;
    # older messages use line-clamp-5. Require the complete, unique user body.
    return page.locator('[class~="group/user-message"]').evaluate_all('''(xs,{prompt,latest,offset})=>{
        // Meta adds emoji presentation selectors (e.g. lightning); retain every semantic character.
        const normalize=s=>s.replace(/(\\p{Extended_Pictographic})[\\uFE0E\\uFE0F]/gu,'$1').replace(/\\s+/g,' ').trim();
        const bodySelector='.line-clamp-5,span[data-slot="text"].text-response';
        const matches=xs.filter(message=>{
            // A clamped wrapper can contain the text-response span. Count that
            // nested representation once, while keeping separate bodies ambiguous.
            const candidates=[...message.querySelectorAll(bodySelector)];
            const bodies=candidates.filter(body=>!candidates.some(other=>other!==body&&other.contains(body)));
            if(bodies.length!==1)return false;
            const body=bodies[0].cloneNode(true);
            body.querySelectorAll('button[data-inline-image-id]').forEach(x=>x.remove());
            if(normalize(body.textContent||'')!==normalize(prompt))return false;
            const rest=message.cloneNode(true);
            rest.querySelectorAll('button,'+bodySelector+',span[data-slot="tooltip-trigger"]>span[data-slot="text"].text-caption-1.cursor-default').forEach(x=>x.remove());
            return normalize(rest.textContent||'')==='';
        });
        return matches.length===1&&(!latest||matches[0]===xs[xs.length-1-offset]);
    }''',{'prompt':prompt,'latest':latest,'offset':offset})


def release_request_page(session, request_id):
    """Close and forget the tab and poll state of a request that reached a terminal event.

    Only terminal events call this, and those are always bound requests: an unbound request's tab may still
    hold the original inline submission and is never closed here."""
    if not session:
        return
    page = session.get('pages', {}).pop(request_id, None)
    session.get('poll_state', {}).pop(request_id, None)
    if page is not None:
        try:
            if not page.is_closed():
                page.close()
        except Exception:
            pass


def wait_for_conversation_render(page, timeout_seconds=10):
    # DOMContentLoaded precedes Meta's client-rendered history. Spend this wait before a short
    # result-poll slice starts, so a reopened tab is not judged while still blank.
    deadline = time.monotonic() + timeout_seconds
    while True:
        if page.locator('[class~="group/user-message"]').count() > 0:
            return True
        if time.monotonic() >= deadline:
            return False
        page.wait_for_timeout(500)


def write_wait_diagnostic(folder, stage, page, gate, detail=None):
    """Best-effort counters only (no page text) naming what a timed-out poll was waiting for."""
    try:
        counts = {name: page.locator(selector).count() for name, selector in (('userMessages', '[class~="group/user-message"]'), ('assistantMessages', ASSISTANT_SELECTOR), ('videos', 'video,video source'))}
        atomic_json(folder / (stage + '-last-wait.json'), {'gate': gate, 'counts': counts, 'url': page.url, 'at': time.time(), **({'detail': detail} if detail else {})})
    except Exception:
        pass


def wait_for_parent_prompt(page, prompt, timeout_seconds=25):
    # DOMContentLoaded precedes Meta's client-rendered conversation history.
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if user_prompt_matches(page, prompt, latest=True):
            return True
        page.wait_for_timeout(250)
    return False


def current_turn_responses(responses, previous_count):
    # The count alone can include an older reply which hydrated after navigation.
    indices, count = responses.evaluate_all('''xs=>{
        const user=[...document.querySelectorAll('[class~="group/user-message"]')].at(-1);
        const indices=user ? xs.flatMap((reply,i)=>user.compareDocumentPosition(reply)&Node.DOCUMENT_POSITION_FOLLOWING?[i]:[]) : [];
        return [indices,xs.length];
    }''')
    if count < previous_count or indices != list(range(previous_count, count)):
        return None
    return [responses.nth(i) for i in indices]


def conversation_links(page):
    return list(dict.fromkeys(url for url in page.locator('a[href*="/prompt/"]').evaluate_all('(xs)=>xs.map(x=>x.href)') if conversation_url(url)))


class SessionActionRequired(RuntimeError):
    pass


def user_reference_ids(page):
    return page.locator('[class~="group/user-message"]').evaluate_all('''xs=>{
        const message=xs[xs.length-1];if(!message)return [];
        return [...message.querySelectorAll('button[data-inline-image-id]')].map(x=>x.getAttribute('data-inline-image-id')).filter(Boolean);
    }''')


def reference_identity_matches(page, checkpoint):
    """None means attachments are still loading; filenames prove provenance, not CDN bytes."""
    expected_ids = checkpoint.get('referenceIds', [])
    if expected_ids:
        if (checkpoint.get('nativePlan') is True or checkpoint.get('stage') == 'ugc') and len(expected_ids) != 2:
            return None
        observed = user_reference_ids(page)
        if len(observed) < len(expected_ids):
            return None
        return observed == expected_ids
    references = checkpoint.get('references', [])
    expected_roles = (['presenter', 'product'] if checkpoint.get('stage') == 'analysis' and checkpoint.get('nativePlan') is True
                      else {'analysis': ['product'], 'ugc': ['presenter', 'product']}.get(checkpoint.get('stage')))
    if [r.get('role') for r in references] != expected_roles:
        return False
    # Only frozen UUID asset names can identify a send without provider IDs.
    # Recheck the checkpoint files rather than trusting a display title or URL order.
    references = reference_manifest(references)
    names = [Path(r['path']).name for r in references]
    count = len(names)
    if len(set(names)) != count or not all(re.fullmatch(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.(?:png|jpg|jpeg|webp)', n) for n in names):
        return False
    observed = page.locator('[class~="group/user-message"]').evaluate_all('''xs=>{
        const message=xs[xs.length-1];if(!message)return {images:0,refs:[]};
        return {images:message.querySelectorAll('img').length,
            refs:[...message.querySelectorAll('button[data-inline-image-id]')].map(button=>{
                const images=button.querySelectorAll('img');
                return {count:images.length,name:images[0]?.getAttribute('alt'),label:button.getAttribute('aria-label')};
            })};
    }''')
    if observed['images'] < count or len(observed['refs']) < count:
        return None
    return (observed['images'] == count and len(observed['refs']) == count and
            all(ref['count'] == 1 and ref['name'] == name and ref['label'] == 'Open ' + name
                for ref, name in zip(observed['refs'], names)))


def discover_existing_conversation(page, checkpoint, inspected, excluded=(), require_refs=False):
    """Read native history; require unique complete prompt and frozen reference identity."""
    baseline = set(checkpoint.get('conversationBaseline', [])) | set(excluded)
    urls = [p.url for p in page.context.pages if conversation_url(p.url)]
    if not page.is_closed():
        urls += conversation_links(page)
    candidates = [url for url in dict.fromkeys(urls) if url not in baseline]
    if not candidates:
        return None
    if len(candidates) > 4:
        raise RuntimeError('Conversation discovery is ambiguous; inspect the existing request')
    lookup = page.context.new_page()
    discovery_deadline = time.monotonic() + 12
    try:
        for url in candidates:
            if url in inspected:
                continue
            remaining = discovery_deadline - time.monotonic()
            if remaining <= 0:break
            lookup.goto(url,wait_until='domcontentloaded',timeout=max(1,int(remaining*1000)))
            end = min(time.monotonic() + 10,discovery_deadline)
            while time.monotonic() < end:
                if re.search(r'captcha|verify you are human|ยืนยันว่าคุณเป็นมนุษย์|try again later|reached.*limit',lookup.locator('body').inner_text(),re.I):
                    raise SessionActionRequired('Account requires manual session action')
                if user_prompt_matches(lookup,checkpoint['prompt']):
                    # The reference reader examines the latest user message only.
                    if user_prompt_matches(lookup,checkpoint['prompt'],latest=True):
                        identity = reference_identity_matches(lookup,checkpoint) if require_refs or checkpoint.get('referenceIds') or checkpoint.get('references') else True
                        if identity is not None:
                            inspected[url] = identity
                            break
                # A user wrapper/partial body is not a confirmed non-match. Keep it
                # unknown so a later hydration pass can discover the original send.
                lookup.wait_for_timeout(500)
    finally:
        lookup.close()
    # Do not adopt a result while another candidate is still unhydrated/unknown.
    if any(url not in inspected for url in candidates):
        return None
    matches = [url for url in candidates if inspected[url]]
    if len(matches) > 1:
        raise RuntimeError('Multiple conversations match this prompt; inspect the existing request')
    return matches[0] if len(matches) == 1 else None


def create_owned_session(command):
    """Create exactly one SDK/browser backend for an account broker's lifetime."""
    from importlib.metadata import version
    if version('metaai-sdk') != '5.3.0':
        raise RuntimeError('Adapter requires metaai-sdk 5.3.0')
    from metaai_api import MetaAI
    from metaai_api.playwright_backend import PlaywrightBackend

    class OwnedBackend(PlaywrightBackend):
        def _dismiss_overlays(self):
            pass

    credentials = json.loads(protect(Path(command['credentials']).read_bytes(), True))
    ai = MetaAI(cookies=credentials, headed=command['headed'], session_name='sniper-meta-main')
    backend = OwnedBackend(cookies=credentials, headed=command['headed'], session_name='sniper-meta-main')
    ai._browser = backend
    try:
        backend.setup()
    except Exception:
        ai.close()
        raise
    return {'ai': ai, 'backend': backend, 'pages': {}, 'poll_state': {}}


def run(command, owned_session=None):
    video_only = command.get('videoOnly') is True
    analysis_repair = command.get('analysisRepair') is True
    native_plan = command.get('nativePlan') is True
    cover = command['stage'] == 'cover'
    parent_request_id = command.get('parentRequestId')
    continuation = parent_request_id is not None
    parent_url = command.get('conversationUrl')
    if cover and not continuation:
        raise RuntimeError('Cover requires an original conversation')
    if continuation and (not isinstance(parent_request_id, str) or not parent_request_id or
                         parent_request_id == command['requestId'] or not conversation_url(parent_url) or
                         not command.get('parentPrompt') or not (cover or video_only or analysis_repair)):
        raise RuntimeError('Continuation requires an exact predecessor and conversation')
    if native_plan and command['stage'] != 'analysis':
        raise RuntimeError('Native planner requires analysis stage')
    if analysis_repair and command['stage'] != 'analysis':
        raise RuntimeError('Analysis repair requires analysis stage')
    follow_up = command['stage'] == 'caption' or analysis_repair or continuation
    attach_references = not follow_up or (continuation and command['stage'] == 'ugc')
    if video_only and command['stage'] != 'ugc':
        raise RuntimeError('Video-only result requires UGC stage')
    waits_for_caption = command['stage'] == 'ugc' and not video_only
    # Keep aligned with prompt-presets.ts; cross-language admission tests cover both limits.
    if (command['stage'] in ('ugc', 'caption', 'cover') or native_plan or analysis_repair) and (len(command['prompt']) > 60000 or len(command['prompt'].encode('utf-8')) > 160 * 1024):
        raise RuntimeError('Prompt exceeds direct workflow bounds')
    folder = Path(command['output']).resolve()
    folder.mkdir(parents=True, exist_ok=True)
    checkpoint_path = folder / (command['stage'] + '-checkpoint.json')
    checkpoint = command.get('checkpoint') or {}
    if checkpoint_path.exists():
        checkpoint = json.loads(checkpoint_path.read_text(encoding='utf-8'))
    checkpoint.pop('_video_seen_monotonic', None)
    if checkpoint.get('sendAttempted'):
        response_count = checkpoint.get('responseCount')
        if checkpoint.get('parentRequestId') != parent_request_id or continuation and (
                not same_conversation(checkpoint.get('conversationUrl'), parent_url) or
                type(response_count) is not int or response_count < 1 or not isinstance(checkpoint.get('baseline'), list)):
            raise RuntimeError('Original continuation identity changed')
    if checkpoint:
        if bool(checkpoint.get('videoOnly')) != video_only:
            raise RuntimeError('Original result contract changed')
        if checkpoint.get('sendAttempted') and bool(checkpoint.get('analysisRepair')) != analysis_repair:
            raise RuntimeError('Original analysis repair contract changed')
        if checkpoint.get('sendAttempted') and bool(checkpoint.get('nativePlan')) != native_plan:
            raise RuntimeError('Original native planner contract changed')
        text_result = completed_text_result(checkpoint, folder, command['jobId'], command['stage'], command['requestId'])
        if text_result:
            emit('text', path=text_result, checkpoint=checkpoint)
            release_request_page(owned_session, command['requestId'])
            return
        downloaded = downloaded_result(checkpoint, folder, command['jobId'], command['stage'], command['requestId'])
        if downloaded:
            emit('downloaded', path=downloaded, checkpoint=checkpoint)
            release_request_page(owned_session, command['requestId'])
            return
        if checkpoint.get('completedInvalid'):
            emit('invalid', reason='Completed result has the wrong media type', checkpoint=checkpoint)
            release_request_page(owned_session, command['requestId'])
            return
    refs = reference_manifest(command['references'])
    if (command['stage'] in ('ugc', 'caption', 'cover') or native_plan) and [r['role'] for r in refs] != ['presenter', 'product']:
        raise RuntimeError('Direct references must be presenter then product')
    resume = command['operation'] == 'resume' or checkpoint.get('sendAttempted', False)
    unbound_resume = resume and not conversation_url(checkpoint.get('conversationUrl', ''))
    if owned_session and checkpoint.get('sendAttempted') and (checkpoint.get('prompt') != command['prompt'] or checkpoint.get('references') != refs):
        raise RuntimeError('Original request prompt/reference identity changed')
    session = owned_session or create_owned_session(command)
    backend, ai = session['backend'], session['ai']
    response_selector = ASSISTANT_SELECTOR
    try:
        if owned_session:
            page = session['pages'].get(command['requestId'])
            if page is None or page.is_closed():
                page = backend._page.context.new_page()
                session['pages'][command['requestId']] = page
        else:
            page = backend._page
        owned_inline=False
        if unbound_resume:
            # Reopen/read native history only. An uncertain submission never presses Enter.
            inspected={}
            end=time.monotonic()+min(command['waitSeconds'],30)
            # A reopened owned request tab starts blank after the broker releases
            # its previous session. Load native history before querying its links.
            # Keep an existing Meta page intact: it may still contain the original
            # inline submission while its conversation URL is being hydrated.
            if page.url == 'about:blank':
                page.goto('https://www.meta.ai/',wait_until='domcontentloaded',timeout=max(1,int((end-time.monotonic())*1000)))
            elif not page.url.startswith('https://www.meta.ai/'):
                raise SessionActionRequired('Original request tab is outside the Meta session')
            discovered=None
            while time.monotonic()<end:
                if re.search(r'captcha|verify you are human|ยืนยันว่าคุณเป็นมนุษย์|try again later',page.locator('body').inner_text(),re.I):
                    raise SessionActionRequired('Account requires manual session action')
                checkpoint.pop('blockedCode',None)
                discovered=discover_existing_conversation(page,checkpoint,inspected,command.get('excludedConversationUrls',[]),command.get('requireReferenceIdentity',False))
                if discovered:break
                page.wait_for_timeout(2000)
            if not discovered:
                atomic_json(checkpoint_path,checkpoint)
                emit('waiting',reason='ไม่พบแชทที่ยืนยันว่าเป็นคำขอเดิม จะตรวจอีกครั้งโดยไม่ส่งซ้ำ',checkpoint=checkpoint)
                return
            checkpoint['conversationUrl']=discovered
            checkpoint['conversationDiscovery']='exact-user-prompt/native-history'
            atomic_json(checkpoint_path,checkpoint)
            emit('submitted',checkpoint=checkpoint)
        if resume:
            if checkpoint['conversationUrl'] in command.get('excludedConversationUrls',[]):
                raise RuntimeError('Conversation already belongs to another request')
            if page.url != checkpoint['conversationUrl']:
                page.goto(checkpoint['conversationUrl'], wait_until='domcontentloaded', timeout=30000)
        elif command.get('conversationUrl'):
            if not conversation_url(command['conversationUrl']):
                raise RuntimeError('Invalid conversation URL')
            page.goto(command['conversationUrl'], wait_until='domcontentloaded')
        else:
            page.goto('https://www.meta.ai/', wait_until='domcontentloaded')
        rendered = wait_for_conversation_render(page) if resume else True
        if resume and continuation and not same_conversation(page.url, parent_url):
            raise SessionActionRequired('Original continuation left its verified conversation')
        if account_limit_visible(page, checkpoint.get('responseCount', 0) if resume else None):
            emit_account_limit(page, checkpoint, checkpoint_path, before_submission=not resume)
            if not resume and not checkpoint.get('sendAttempted'):
                release_request_page(owned_session, command['requestId'])
            return
        if re.search(r'captcha|verify you are human|ยืนยันว่าคุณเป็นมนุษย์|try again later', page.locator('body').inner_text(), re.I):
            raise SessionActionRequired('Account requires manual session action')
        checkpoint.pop('blockedCode',None)
        if not rendered:
            gate = 'ยังอ่านประวัติแชทของ Meta ไม่ได้หลังรอ 10 วินาที'
            atomic_json(checkpoint_path, checkpoint)
            write_wait_diagnostic(folder, command['stage'], page, gate)
            emit('waiting', checkpoint=checkpoint, reason=gate, observation='history_unreadable')
            return
        if not resume:
            if follow_up and (not command.get('parentPrompt') or not command.get('conversationUrl') or not wait_for_parent_prompt(page, command['parentPrompt'])):
                write_wait_diagnostic(folder, command['stage'], page, 'Original conversation changed; no correction sent')
                raise PreSubmitInputError('Original conversation changed; no correction sent')
            file_input, composer = ready_composer(page, allow_self_heal=True, allow_reload=not follow_up)
            assert_preparation_session(page)
            composer.fill(command['prompt'])
            attachment_sources = set()
            if attach_references:
                before_thumbs = set(page.locator('img').evaluate_all('(xs)=>xs.flatMap(x=>x.closest(\'[class~="group/user-message"],[data-testid="assistant-message"]\')||!x.currentSrc?[]:[x.currentSrc])'))
                file_input.set_input_files([r['path'] for r in refs])
                end = time.monotonic() + 30
                while time.monotonic() < end:
                    visible = page.locator('img').evaluate_all('(xs)=>xs.filter(x=>!x.closest(\'[class~="group/user-message"],[data-testid="assistant-message"]\')&&x.complete&&x.naturalWidth>0&&x.getClientRects().length).map(x=>x.currentSrc).filter(Boolean)')
                    if len(set(visible) - before_thumbs) >= len(refs):
                        attachment_sources = set(visible) - before_thumbs
                        break
                    page.wait_for_timeout(500)
                else:
                    raise PreSubmitInputError('Attached product/reference thumbnails were not verified')
            file_input, composer = ready_composer(page)
            verify_submission_inputs(page, composer, command['prompt'], attachment_sources, require_attachments=attach_references)
            if follow_up and (not user_prompt_matches(page, command['parentPrompt'], latest=True) or
                              continuation and (not same_conversation(page.url, parent_url) or
                                                not page.locator(response_selector).count() or
                                                user_prompt_matches(page, command['prompt']))):
                raise PreSubmitInputError('Original conversation changed before send; no correction sent')
            baseline = page.locator('img,video,source').evaluate_all('(xs)=>xs.map(x=>x.currentSrc||x.src)')
            response_count = page.locator(response_selector).count()
            pending_checkpoint = {'jobId':command['jobId'], 'requestId':command['requestId'], 'stage':command['stage'], 'sendAttempted':True, 'prompt':command['prompt'], 'conversationUrl':page.url if conversation_url(page.url) else None, 'conversationBaseline':conversation_links(page), 'baseline':baseline, 'responseCount':response_count, 'references':refs, 'submittedAt':time.time()}
            if continuation:
                pending_checkpoint.update({'parentRequestId':parent_request_id,'conversationUrl':parent_url})
            if analysis_repair:
                pending_checkpoint['analysisRepair'] = True
            if native_plan:
                pending_checkpoint['nativePlan'] = True
            if video_only:
                pending_checkpoint['videoOnly'] = True
            assert_preparation_session(page)
            atomic_json(checkpoint_path, pending_checkpoint)
            checkpoint = pending_checkpoint
            emit('submitting', checkpoint=checkpoint)
            composer.press('Enter')
            checkpoint['dispatchCompletedAt'] = time.time()
            atomic_json(checkpoint_path, checkpoint)
            emit('checkpoint', checkpoint=checkpoint)
            owned_inline=True
        deadline = time.monotonic() + command['waitSeconds']
        note_timing(checkpoint, 'checkStartedAt', append=True)
        baseline = set(checkpoint.get('baseline', []))
        poll_state = session['poll_state'].setdefault(command['requestId'], {})
        stable_text, stable_since = poll_state.get('text'), poll_state.get('since', time.monotonic())
        inspected, next_discovery = {}, time.monotonic() + 20
        text_stage = command['stage'] in ('analysis', 'copy', 'caption')
        gate = None
        wait_detail = None
        result_observation = 'unclassified'
        while time.monotonic() < deadline:
            gate = None
            result_observation = 'unclassified'
            body_text = page.locator('body').inner_text()
            if account_limit_visible(page, checkpoint.get('responseCount', 0)):
                emit_account_limit(page, checkpoint, checkpoint_path)
                return
            if re.search(r'captcha|verify you are human|ยืนยันว่าคุณเป็นมนุษย์|try again later', body_text, re.I):
                raise SessionActionRequired('Account requires manual session action')
            matching=(not continuation and command['stage'] not in ('ugc','caption') and not analysis_repair and not native_plan
                      or user_prompt_matches(page,command['prompt'],latest=True))
            continuation_matches = not continuation or (same_conversation(page.url, parent_url) and
                user_prompt_matches(page, command['parentPrompt'], latest=True, offset=1))
            if (owned_inline or (continuation and continuation_matches and attach_references)) and matching and not checkpoint.get('referenceIds'):
                reference_ids = user_reference_ids(page)
                expected_ref_count = len(checkpoint.get('references', []))
                if (expected_ref_count and len(reference_ids) == expected_ref_count and
                        len(set(reference_ids)) == expected_ref_count and
                        all(re.fullmatch(r'\d+', x) for x in reference_ids)):
                    checkpoint['referenceIds'] = reference_ids
                    atomic_json(checkpoint_path, checkpoint)
                    emit('checkpoint', checkpoint=checkpoint)
            if not continuation and conversation_url(page.url) and matching and page.url not in command.get('excludedConversationUrls',[]) and checkpoint.get('conversationUrl') != page.url:
                checkpoint['conversationUrl'] = page.url
                atomic_json(checkpoint_path, checkpoint)
                emit('submitted', checkpoint=checkpoint)
            conversation_ok = conversation_url(checkpoint.get('conversationUrl'))
            # Reference filenames were proven when the request was bound. A reopened page may render
            # them differently, so a durable binding on this exact conversation is not recomputed.
            latched = (checkpoint.get('identityBound') is True or (checkpoint.get('conversationDiscovery') == 'exact-user-prompt/native-history' and (len(checkpoint.get('referenceIds', [])) == 2 or len(checkpoint.get('references', [])) == 2))) and conversation_ok and page.url.rstrip('/') == checkpoint['conversationUrl'].rstrip('/')
            references_ok = command['stage'] != 'ugc' and (continuation or not native_plan or analysis_repair) or latched or (conversation_ok and matching and reference_identity_matches(page, checkpoint) is True)
            bound = conversation_ok and matching and references_ok and continuation_matches
            if not bound:
                gate = ('ยังไม่มี URL แชทที่ผูกกับคำขอเดิม' if not conversation_ok else
                        'ข้อความ prompt ในแชทไม่ตรงกับคำขอเดิม (ต้องมีข้อความผู้ใช้ล่าสุดที่ตรงทั้งหมดเพียงข้อความเดียว)' if not matching else
                        'ข้อความก่อนหน้าในแชทเดิมไม่ตรงกับคำขอต่อเนื่อง' if not continuation_matches else
                        'รูปอ้างอิงในแชทยังไม่ตรงหรือยังโหลดไม่ครบ')
            if owned_session and bound and not checkpoint.get('identityBound'):
                checkpoint['identityBound'] = True
                atomic_json(checkpoint_path, checkpoint)
                emit('checkpoint', checkpoint=checkpoint)
            if command.get('yieldAfterBinding') and checkpoint.get('identityBound') and bound:
                # The request is now durably bound; another scoped tab may submit.
                atomic_json(checkpoint_path, checkpoint)
                emit('waiting', checkpoint=checkpoint)
                return
            if owned_inline and owned_session and not bound and not conversation_ok and not conversation_url(page.url) and time.monotonic() >= next_discovery:
                # Meta sometimes leaves the sending tab at the root URL with no messages. Find the exact conversation in
                # native history (exact prompt, reference identity, baseline and peer exclusions: the same discovery the
                # resume path uses) instead of holding the single submit lane for the whole result window. The usual
                # prompt/reference checks below still decide whether the request is bound.
                next_discovery = time.monotonic() + 20
                try:
                    discovered = discover_existing_conversation(page, checkpoint, inspected, command.get('excludedConversationUrls', []), command.get('requireReferenceIdentity', False))
                except SessionActionRequired:
                    raise
                except RuntimeError:
                    discovered = None
                if discovered:
                    checkpoint['conversationUrl'] = discovered
                    checkpoint['conversationDiscovery'] = 'exact-user-prompt/native-history'
                    atomic_json(checkpoint_path, checkpoint)
                    emit('submitted', checkpoint=checkpoint)
                    page.goto(discovered, wait_until='domcontentloaded')
                    continue
            if (owned_session or continuation) and not bound:
                page.wait_for_timeout(2000)
                continue
            if not conversation_url(page.url) and not (owned_inline and matching):
                gate = 'ยังหาแชทของคำขอเดิมไม่พบ'
                if time.monotonic() >= next_discovery:
                    discovered = discover_existing_conversation(page,checkpoint,inspected,command.get('excludedConversationUrls',[]),command.get('requireReferenceIdentity',False))
                    next_discovery = time.monotonic() + 20
                    if discovered:
                        checkpoint['conversationUrl'] = discovered
                        checkpoint['conversationDiscovery'] = 'exact-user-prompt/native-history'
                        atomic_json(checkpoint_path,checkpoint)
                        emit('submitted',checkpoint=checkpoint)
                        page.goto(discovered,wait_until='domcontentloaded')
                page.wait_for_timeout(2000)
                continue
            responses = page.locator(response_selector)
            if (command['stage'] in ('ugc', 'caption') or analysis_repair) and not user_prompt_matches(page, command['prompt'], latest=True):
                gate = 'ข้อความ prompt ล่าสุดในแชทไม่ตรงกับคำขอเดิม'
                page.wait_for_timeout(2000)
                continue
            result_observation = 'no_response'
            response_count = checkpoint.get('responseCount', 0)
            gate = 'ยังไม่พบคำตอบจาก Meta ในแชทนี้ (พบ %d ข้อความ ต้องมากกว่า %d)' % (responses.count(), response_count)
            if continuation:
                group = current_turn_responses(responses, response_count)
                if group is None:
                    result_observation = 'history_unreadable'
                    gate = 'ขอบเขตข้อความตอบกลับไม่ตรงกับประวัติแชทก่อนส่ง'
            else:
                count = responses.count()
                group = [responses.nth(i) for i in range(response_count, count)] if count == response_count + 1 or (
                    (command['stage'] in ('ugc', 'caption') or analysis_repair) and count > response_count) else []
            if group:
                response = group[0]
                # Meta renders the planner JSON code block in multiple markdown containers.
                planner_json = command['stage'] == 'analysis' and ('{"version":2,' in command['prompt'] or '"input_conflict"' in command['prompt'] or analysis_repair)
                combined_text = '\n'.join(authored_text(r, allow_fragments=planner_json or command['stage'] in ('cover', 'ugc', 'caption')) for r in group).strip()
                stopping = page.locator('button[aria-label*="Stop" i], button[aria-label*="หยุด"]').filter(visible=True).count() > 0
                terminal = any(explicit_finished(r) for r in group)
                finished = terminal or any(r.locator(COPY_SELECTOR).count() > 0 for r in group)
                if combined_text != stable_text:
                    stable_text, stable_since = combined_text, time.monotonic()
                    poll_state.update({'text': stable_text, 'since': stable_since})
                if text_stage:
                    text = combined_text
                    stopping = page.locator('button[aria-label*="Stop" i], button[aria-label*="หยุด"]').filter(visible=True).count() > 0
                    result_observation = 'response_in_progress'
                    gate = 'ข้อความจาก Meta ยังสร้างอยู่ ยังไม่นิ่ง หรือยังไม่มีสัญญาณว่าเสร็จ'
                    if text and not stopping and finished and time.monotonic() - stable_since >= 8:
                        data = text.encode('utf-8')
                        if len(data) > 65536:
                            checkpoint['completedInvalid'] = True
                            atomic_json(checkpoint_path, checkpoint)
                            emit('invalid', reason='Completed text is too large', checkpoint=checkpoint)
                            release_request_page(owned_session, command['requestId'])
                            return
                        path, checksum = save_result(folder, 'response.txt', data)
                        checkpoint.update({'textPath':path,'textSha256':checksum,'completed':True})
                        atomic_json(checkpoint_path, checkpoint)
                        emit('text', path=path, checkpoint=checkpoint)
                        release_request_page(owned_session, command['requestId'])
                        return
                else:
                    expected_media = 'video' if command['stage'] in ('video', 'ugc') else 'image'
                    selector = 'video,video source' if expected_media == 'video' else 'img'
                    candidates = [u for r in group for u in r.locator(selector).evaluate_all('(xs)=>xs.filter(x=>x.tagName!=="IMG"||(x.complete&&x.naturalWidth>=512)).map(x=>x.currentSrc||x.src).filter(Boolean)')] if not cover else []
                    media = next((u for u in candidates if u not in baseline), None)
                    if video_only:
                        media = (media if terminal and not continuation else
                                 stable_playable_video(group, poll_state, time.monotonic(), stopping, baseline))
                        terminal = media is not None
                    if cover:
                        covers = [(source, r) for r in group for source in cover_sources(r, baseline)]
                        source, cover_response = covers[-1] if covers else (None, None)
                        cover_terminal = cover_response is not None and explicit_finished(cover_response)
                        # Meta keeps the thinking summary after the image finishes.
                        cover_generating = cover_response is not None and cover_response.locator('[role="progressbar"], [aria-busy="true"]').filter(visible=True).count() > 0
                        media = stable_cover(source, poll_state, time.monotonic(), stopping, cover_generating, cover_terminal)
                    if media and command['stage'] == 'ugc':
                        note_timing(checkpoint, 'firstVideoSeenAt')
                    if waits_for_caption:
                        if POST_TEXT_BLOCK.search(combined_text):
                            note_timing(checkpoint, 'firstPostTextAt')
                        wait_detail = {'textChars': len(combined_text), 'hasPostText': bool(POST_TEXT_BLOCK.search(combined_text)), 'stopping': stopping, 'explicitFinished': explicit_finished(group[-1]), 'stableSeconds': round(time.monotonic()-stable_since, 1)}
                        if direct_result_ready(checkpoint.get('videoSaved'), combined_text, stopping, explicit_finished(group[-1]), time.monotonic()-stable_since):
                            data = combined_text.encode('utf-8')
                            if len(data) > 65536:
                                emit('blocked', reason='Direct text exceeds receipt bound', checkpoint=checkpoint)
                                return
                            path, checksum = save_result(folder, 'response.txt', data)
                            checkpoint.update({'textPath':path,'textSha256':checksum,'completed':True})
                            checkpoint.pop('_video_seen_monotonic', None)
                            note_timing(checkpoint, 'resultAcceptedAt')
                            atomic_json(checkpoint_path, checkpoint)
                            emit('result', checkpoint=checkpoint)
                            release_request_page(owned_session, command['requestId'])
                            return
                        if checkpoint.get('videoSaved'):
                            gate = 'บันทึกวิดีโอแล้ว รอข้อความ POST_TEXT หรือสถานะเสร็จจาก Meta'
                            checkpoint.setdefault('_video_seen_monotonic', time.monotonic())
                            page.wait_for_timeout(2000)
                            continue
                    result_observation = ('no_cover' if explicit_finished(group[-1]) and not stopping and not covers else 'response_in_progress') if cover else (
                        'response_in_progress' if continuation and video_only and (stopping or any(u not in baseline for u in candidates)) else
                        'no_video' if expected_media == 'video' else 'unclassified')
                    gate = 'ยังไม่พบวิดีโอในคำตอบของ Meta' if expected_media == 'video' else 'ยังไม่พบรูปในคำตอบของ Meta'
                    if media:
                        if video_only and (stopping or not terminal):
                            gate = 'พบวิดีโอแล้ว แต่ Meta ยังไม่ยืนยันว่าการสร้างเสร็จ'
                            page.wait_for_timeout(2000)
                            continue
                        if media.startswith('blob:'):
                            encoded = page.evaluate('async (u)=>{const b=await(await fetch(u)).blob();if(b.size>134217728)throw Error("large media");return await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(",")[1]);r.onerror=reject;r.readAsDataURL(b);});}', media)
                            data = base64.b64decode(encoded)
                        else:
                            parsed = urlparse(media)
                            if parsed.scheme != 'https' or not re.search(r'(^|\.)(fbcdn\.net|meta\.ai)$', parsed.hostname or ''):
                                emit('blocked', reason='Media origin needs verification', checkpoint=checkpoint)
                                return
                            with urllib.request.urlopen(media, timeout=60) as stream:
                                data = stream.read(134217729)
                            if len(data) > 134217728:
                                raise RuntimeError('Media too large')
                        if cover and media_type(data) == 'image' and not cover_extension(data):
                            data = normalize_cover_bytes(data)
                        extension = cover_extension(data) if cover else None
                        if media_type(data) != expected_media or cover and not extension:
                            if not terminal and not cover:
                                page.wait_for_timeout(2000)
                                continue
                            checkpoint['completedInvalid'] = True
                            atomic_json(checkpoint_path, checkpoint)
                            emit('invalid', reason='Completed download has the wrong media type', checkpoint=checkpoint)
                            release_request_page(owned_session, command['requestId'])
                            return
                        name = 'cover.' + extension if cover else 'video.mp4' if expected_media == 'video' else 'scene.bin'
                        path, checksum = save_result(folder, name, data)
                        checkpoint.update({'downloadedPath':path,'downloadedSha256':checksum,'sourceUrl':media,'completed':not waits_for_caption})
                        if waits_for_caption:
                            checkpoint['videoSaved'] = True
                            checkpoint['_video_seen_monotonic'] = time.monotonic()
                            note_timing(checkpoint, 'videoSavedAt')
                            # The download may have used the whole slice: give the caption its own settle window from the save.
                            deadline = max(deadline, time.monotonic() + SETTLE_AFTER_VIDEO_SECONDS)
                        atomic_json(checkpoint_path, checkpoint)
                        if waits_for_caption:
                            gate = 'บันทึกวิดีโอแล้ว รอข้อความ POST_TEXT หรือสถานะเสร็จจาก Meta'
                            emit('video_saved', path=path, checkpoint=checkpoint)
                            page.wait_for_timeout(2000)
                            continue
                        emit('downloaded', path=path, checkpoint=checkpoint)
                        release_request_page(owned_session, command['requestId'])
                        return
                    if command['stage']=='ugc' and '[INPUT_CONFLICT]' in combined_text and finished and not stopping and time.monotonic()-stable_since>=8:
                        checkpoint.update({'completedInvalid':True,'inputConflict':combined_text})
                        atomic_json(checkpoint_path, checkpoint)
                        emit('invalid', reason='ชื่อสินค้าและภาพขัดแย้ง: '+combined_text[:1000], checkpoint=checkpoint)
                        release_request_page(owned_session, command['requestId'])
                        return
                    has_pending_media = bool((cover and covers) or (not cover and any(u not in baseline for u in candidates)))
                    if (cover or video_only) and not has_pending_media and not stopping and finished and time.monotonic()-stable_since>=FINISH_STABLE_SECONDS and is_generation_refusal_text(combined_text):
                        checkpoint['completedInvalid'] = True
                        atomic_json(checkpoint_path, checkpoint)
                        emit('invalid', reason='Meta refused media generation with text: ' + combined_text[:1000], checkpoint=checkpoint)
                        release_request_page(owned_session, command['requestId'])
                        return
                    if command['stage']!='ugc' and not cover and explicit_finished(response):
                        checkpoint['completedInvalid'] = True
                        atomic_json(checkpoint_path, checkpoint)
                        emit('invalid', reason='Generation explicitly completed without the requested media', checkpoint=checkpoint)
                        release_request_page(owned_session, command['requestId'])
                        return
            page.wait_for_timeout(2000)
        atomic_json(checkpoint_path, checkpoint)
        gate = gate or 'หมดเวลาตรวจรอบนี้ ยังไม่พบเงื่อนไขที่ยืนยันว่าเสร็จ'
        write_wait_diagnostic(folder, command['stage'], page, gate, wait_detail)
        emit('waiting', checkpoint=checkpoint, reason=gate, observation=result_observation)
    except AccountLimitReached:
        emit_account_limit(page, checkpoint, checkpoint_path, before_submission=True)
        release_request_page(owned_session, command['requestId'])
    except Exception as error:
        if isinstance(error,PreSubmitInputError) and not checkpoint.get('sendAttempted'):
            checkpoint['blockedCode']='META_INPUT'
            atomic_json(checkpoint_path,checkpoint)
            emit('blocked',code='META_INPUT',reason=str(error),checkpoint=checkpoint,beforeSubmission=True)
            release_request_page(owned_session, command['requestId'])
            return
        if isinstance(error,SessionActionRequired):
            checkpoint['blockedCode']='META_SESSION'
            atomic_json(checkpoint_path,checkpoint)
            emit('blocked',code='META_SESSION',reason=str(error),checkpoint=checkpoint,beforeSubmission=not checkpoint.get('sendAttempted',False))
            if not checkpoint.get('sendAttempted'):
                release_request_page(owned_session, command['requestId'])
            return
        if owned_session and not isinstance(error, PreSubmitInputError):
            owned_session['broken'] = True
        if checkpoint.get('sendAttempted'):
            atomic_json(checkpoint_path, checkpoint)
            emit('waiting', checkpoint=checkpoint, reason='SDK/browser interrupted after possible submission; recover the existing request')
        else:
            reason=str(error) if isinstance(error, PreSubmitAdapterError) else 'Meta connection or UI operation failed before submission ('+type(error).__name__+')'
            emit('blocked', checkpoint=checkpoint, beforeSubmission=True, reason=reason)
            release_request_page(owned_session, command['requestId'])
    finally:
        if not owned_session:
            ai.close()


def main():
    command = json.loads(sys.stdin.readline())
    if command['operation'] in ['import-credentials','save-credentials']:
        cookies={}
        for key,limit in [('datr',4096),('ecto_1_sess',16384)]:
            value=command[key]
            if command['operation']=='import-credentials':
                value=Path(value).read_text(encoding='utf-8-sig')
            if not isinstance(value,str):
                raise RuntimeError('Invalid credentials')
            value=value.strip()
            if not value or len(value)>limit or any(ord(char)<32 or ord(char)==127 for char in value):
                raise RuntimeError('Invalid credentials')
            cookies[key]=value
        dest=Path(command['destination']);dest.parent.mkdir(parents=True,exist_ok=True)
        temp=dest.with_suffix('.pending');temp.write_bytes(protect(json.dumps(cookies).encode('utf-8')));os.replace(temp,dest)
        emit('imported')
    else:
        process_tree = own_process_tree()
        run(command)


if __name__ == '__main__':
    sys.stdin.reconfigure(encoding='utf-8',errors='strict')
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        main()
    except Exception as error:
        emit('blocked',reason='Worker failed ('+type(error).__name__+')')
        sys.exit(1)
