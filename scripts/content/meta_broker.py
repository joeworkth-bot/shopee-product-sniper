"""Single-account, single-context JSONL broker. No second SDK worker or session copying."""
import json
import hashlib
import os
from pathlib import Path
import sys
import traceback
import uuid
import meta_worker as worker


class _SubmissionCancelled(BaseException):
    def __init__(self, event):
        self.event = event


class Broker:
    def __init__(self, emit=None, read=None, session_factory=None, run_operation=None):
        self.emit_line = emit or (lambda event: print(json.dumps(event, ensure_ascii=False), flush=True))
        self.read_line = read or sys.stdin.readline
        self.session_factory = session_factory or worker.create_owned_session
        self.run_operation = run_operation or worker.run
        self.session = None
        self.configuration = None
        self.requests = {}
        self.fenced = False

    def execute(self, source):
        command = dict(source)
        request_id = command['requestId']
        old = self.requests.get(request_id)
        if self.fenced:
            raise RuntimeError('Meta account needs manual action')
        identity = (command['jobId'], command['stage'], command['prompt'], command['references'], command.get('videoOnly') is True, command.get('analysisRepair') is True, command.get('parentRequestId'), command.get('parentPrompt'), command.get('nativePlan') is True)
        if old and old['identity'] != identity:
            raise RuntimeError('Request identity changed')
        if command['operation'] == 'generate':
            if old and old['checkpoint'].get('sendAttempted') or (command.get('checkpoint') or {}).get('sendAttempted'):
                raise RuntimeError('Original request cannot be submitted again')
            if any(r['checkpoint'].get('sendAttempted') and (not worker.conversation_url(r['checkpoint'].get('conversationUrl')) or not r['checkpoint'].get('identityBound')) for r in self.requests.values()):
                raise RuntimeError('Unknown submission blocks new admission')
        elif command['operation'] != 'resume' or not (command.get('checkpoint') or (old or {}).get('checkpoint') or {}).get('sendAttempted'):
            raise RuntimeError('Resume requires an original checkpoint')
        configuration = (command['credentials'], command['headed'])
        if self.configuration is not None and self.configuration != configuration:
            raise RuntimeError('Account session changed; drain before restart')
        if self.session is None:
            self.configuration = configuration
            self.session = self.session_factory(command)
        pages = self.session.get('pages') if isinstance(self.session, dict) else None
        if isinstance(pages, dict):
            limit = 8 if request_id in pages else 7
            if request_id in pages:
                pages[request_id] = pages.pop(request_id)
            for stale_id in list(pages):
                if len(pages) <= limit:
                    break
                if stale_id == request_id:
                    continue
                stale_cp = (self.requests.get(stale_id) or {}).get('checkpoint') or {}
                attempted = stale_cp.get('sendAttempted')
                bound = attempted is True and stale_cp.get('identityBound') is True and worker.conversation_url(stale_cp.get('conversationUrl'))
                if attempted is False or bound:
                    worker.release_request_page(self.session, stale_id)
        record = old or {'identity': identity, 'checkpoint': command.get('checkpoint') or {}}
        self.requests[request_id] = record
        excluded = set(command.get('excludedConversationUrls') or [])
        excluded.update(r['checkpoint']['conversationUrl'] for key, r in self.requests.items()
                        if key != request_id and r['identity'][0] != command['jobId'] and worker.conversation_url(r['checkpoint'].get('conversationUrl')))
        command['excludedConversationUrls'] = list(excluded)
        # Submission returns only when bound or its bounded identity wait expires.
        # Polling visits one already-owned tab for a short slice and never presses Enter.
        command['yieldAfterBinding'] = command['operation'] == 'generate'
        if command['operation'] == 'resume':
            # Bound result polling stays short. Unbound original requests need a
            # bounded native-history navigation/hydration window before identity
            # can be recovered; this still never generates or submits a prompt.
            checkpoint = command.get('checkpoint') or record['checkpoint']
            bound = worker.conversation_url(checkpoint.get('conversationUrl'))
            # A saved video still waiting for its POST_TEXT needs enough time for the text to be observed stable (8s) in a fresh process.
            settling = bool(bound and (checkpoint.get('videoSaved') and command.get('videoOnly') is not True or command.get('stage') in ('analysis', 'caption') or command.get('parentRequestId')) and not checkpoint.get('completed'))
            command['waitSeconds'] = min(command['waitSeconds'], (12 if settling else 2) if bound else 30)
        previous_emit = worker.emit

        def emit(kind, **values):
            prior_checkpoint = dict(record['checkpoint'])
            checkpoint = values.get('checkpoint')
            if checkpoint:
                if (checkpoint.get('jobId'), checkpoint.get('requestId'), checkpoint.get('stage')) != (command['jobId'], request_id, command['stage']):
                    raise RuntimeError('Checkpoint identity conflict')
                if checkpoint.get('sendAttempted') and checkpoint.get('prompt') != command['prompt']:
                    raise RuntimeError('Full prompt identity conflict')
                url = checkpoint.get('conversationUrl')
                if url and (not worker.conversation_url(url) or url in excluded):
                    raise RuntimeError('Conversation belongs to another request')
                record['checkpoint'] = dict(checkpoint)
            if values.get('code') in ('META_LIMIT', 'META_SESSION'):
                self.fenced = True
            event = {'type': kind, **values, 'requestId': request_id, 'jobId': command['jobId'], 'stage': command['stage']}
            if checkpoint:
                event['ack'] = str(uuid.uuid4())
            self.emit_line(event)
            if checkpoint:
                # No provider action occurs after this checkpoint until SQLite ACK.
                reply = self.read_line()
                if not reply:
                    self.fenced = True
                    raise RuntimeError('Checkpoint ACK missing; original request retained')
                ack = json.loads(reply)
                if ack.get('operation') == 'reject-before-submit':
                    if command['operation'] != 'generate' or kind != 'submitting' or prior_checkpoint.get('sendAttempted') is not False or checkpoint.get('sendAttempted') is not True:
                        raise RuntimeError('Cancellation is only valid before the first submission ACK')
                    token = event['ack']
                    if ack != {'operation':'reject-before-submit','requestId':request_id,'token':token,'pendingSha256':ack.get('pendingSha256'),'reason':'PRODUCT_DATA_WAIT'}:
                        raise RuntimeError('Cancellation identity conflict')
                    folder = Path(command['output'])
                    checkpoint_path = folder / (command['stage'] + '-checkpoint.json')
                    raw = checkpoint_path.read_bytes()
                    digest = hashlib.sha256(raw).hexdigest()
                    if digest != ack['pendingSha256'] or json.loads(raw) != checkpoint:
                        raise RuntimeError('Pending checkpoint changed before cancellation')
                    intent = json.loads((folder / (command['stage'] + '-rejection-' + token + '.json')).read_text(encoding='utf-8'))
                    expected = {'requestId':request_id,'jobId':command['jobId'],'stage':command['stage'],'token':token,'pendingSha256':digest,'reason':'PRODUCT_DATA_WAIT'}
                    if intent != expected:
                        raise RuntimeError('Durable rejection intent conflict')
                    archive = folder / (command['stage'] + '-pending-' + token + '.json')
                    with archive.open('xb') as stream:
                        stream.write(raw)
                        stream.flush()
                        os.fsync(stream.fileno())
                    cancelled = {**checkpoint,'sendAttempted':False,'submissionCancellation':{'token':token,'pendingSha256':digest}}
                    receipt = {**expected,'pendingCheckpoint':checkpoint,'checkpoint':cancelled}
                    worker.atomic_json(folder / (command['stage'] + '-cancellation-' + token + '.json'), receipt)
                    worker.atomic_json(checkpoint_path, cancelled)
                    record['checkpoint'] = cancelled
                    raise _SubmissionCancelled({'type':'submission_cancelled','checkpoint':cancelled,'beforeSubmission':True,'reason':values.get('reason') or 'PRODUCT_DATA_WAIT'})
                if ack != {'operation': 'ack', 'requestId': request_id, 'token': event['ack']}:
                    self.fenced = True
                    raise RuntimeError('Checkpoint ACK identity conflict')

        try:
            worker.emit = emit
            self.run_operation(command, self.session)
            self.emit_line({'type': 'operation_end', 'requestId': request_id, 'jobId': command['jobId'], 'stage': command['stage']})
        except _SubmissionCancelled as cancelled:
            # This private sentinel bypasses worker.run's generic uncertainty handler.
            # The parent must commit and ACK the exact durable cancellation receipt.
            try:
                emit(cancelled.event['type'], **{k:v for k,v in cancelled.event.items() if k != 'type'})
                worker.release_request_page(self.session, request_id)
                self.emit_line({'type':'operation_end','requestId':request_id,'jobId':command['jobId'],'stage':command['stage']})
            except BaseException:
                self.fenced = True
                raise
        except Exception:
            self.fenced = True
            raise
        finally:
            worker.emit = previous_emit
            if self.session and self.session.get('broken'):
                self.close()

    def close(self):
        if self.session:
            try:
                self.session['ai'].close()
            except Exception:
                pass
            self.session = None


def main():
    process_tree = worker.own_process_tree()
    broker = Broker()
    try:
        while True:
            line = sys.stdin.readline()
            if not line:
                break
            command = json.loads(line)
            if command.get('operation') == 'close':
                break
            broker.execute(command)
    finally:
        broker.close()


if __name__ == '__main__':
    sys.stdin.reconfigure(encoding='utf-8', errors='strict')
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        main()
    except Exception:
        # Close, do not restart/replay an uncertain send. Parent reconciles the checkpoint.
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)
