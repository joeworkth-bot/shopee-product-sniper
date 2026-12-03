import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import meta_broker  # noqa: E402


class MetaBrokerSettlingWindowTests(unittest.TestCase):
    def _run_resume(self, stage: str, *, bound: bool = True, video_saved: bool = False, completed: bool = False, wait_seconds: int = 120) -> int:
        captured: dict = {}
        events: list = []

        def fake_session_factory(_command):
            return {'ai': object(), 'broken': False}

        def fake_run_operation(command, _session):
            captured.update(command)

        broker = meta_broker.Broker(
            emit=events.append,
            read=lambda: '',
            session_factory=fake_session_factory,
            run_operation=fake_run_operation,
        )
        checkpoint = {
            'jobId': 'job-1',
            'requestId': 'req-1',
            'stage': stage,
            'sendAttempted': True,
            'identityBound': bound,
            'conversationUrl': 'https://www.meta.ai/prompt/conv-123' if bound else None,
            'videoSaved': video_saved,
            'completed': completed,
        }
        broker.execute({
            'jobId': 'job-1',
            'requestId': 'req-1',
            'stage': stage,
            'operation': 'resume',
            'prompt': 'prompt-body',
            'references': ('product-1',),
            'credentials': 'cred-path',
            'headed': False,
            'waitSeconds': wait_seconds,
            'output': 'out-dir',
            'checkpoint': checkpoint,
        })
        return captured['waitSeconds']

    def test_bound_analysis_resume_uses_12s_settling_window(self):
        self.assertEqual(self._run_resume('analysis', bound=True), 12)

    def test_bound_caption_resume_uses_12s_settling_window(self):
        self.assertEqual(self._run_resume('caption', bound=True), 12)

    def test_bound_ugc_without_saved_video_uses_2s_poll_slice(self):
        self.assertEqual(self._run_resume('ugc', bound=True, video_saved=False), 2)

    def test_bound_ugc_with_saved_video_awaiting_post_text_uses_12s_settling_window(self):
        self.assertEqual(self._run_resume('ugc', bound=True, video_saved=True, completed=False), 12)

    def test_completed_analysis_does_not_extend_poll_slice(self):
        self.assertEqual(self._run_resume('analysis', bound=True, completed=True), 2)

    def test_unbound_analysis_uses_30s_history_recovery_window(self):
        self.assertEqual(self._run_resume('analysis', bound=False), 30)

    def test_continuation_parent_request_id_uses_12s_settling_and_enforces_identity(self):
        events = []
        captured = {}
        broker = meta_broker.Broker(
            emit=events.append,
            read=lambda: '',
            session_factory=lambda _c: {'ai': object(), 'broken': False},
            run_operation=lambda cmd, _s: captured.update(cmd),
        )
        base = {
            'jobId': 'job-1',
            'requestId': 'req-cover',
            'stage': 'cover',
            'operation': 'resume',
            'prompt': 'cover-prompt',
            'parentRequestId': 'req-plan-1',
            'parentPrompt': 'plan-prompt',
            'references': ('presenter-1', 'product-1'),
            'credentials': 'cred-path',
            'headed': False,
            'waitSeconds': 120,
            'output': 'out-dir',
            'checkpoint': {
                'jobId': 'job-1',
                'requestId': 'req-cover',
                'stage': 'cover',
                'sendAttempted': True,
                'identityBound': True,
                'conversationUrl': 'https://www.meta.ai/prompt/conv-123',
                'parentRequestId': 'req-plan-1',
                'completed': False,
            },
        }
        broker.execute(base)
        self.assertEqual(captured['waitSeconds'], 12)
        with self.assertRaisesRegex(RuntimeError, 'Request identity changed'):
            broker.execute({**base, 'parentRequestId': 'req-plan-other'})


if __name__ == '__main__':
    unittest.main()
