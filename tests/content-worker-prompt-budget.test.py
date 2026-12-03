"""Cross-language Prompt admission; no provider, credentials or browser required."""
import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('budget_worker', ROOT / 'scripts/content/meta_worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class Admitted(Exception):
    pass


class PromptBudget(unittest.TestCase):
    def admit(self, text, accepted, stage='ugc'):
        # Stop at the first statement after the real admission guard, before I/O.
        with patch.object(worker, 'Path', side_effect=Admitted):
            expected = Admitted if accepted else RuntimeError
            with self.assertRaises(expected) as caught:
                worker.run({'stage': stage, 'prompt': text, 'output': 'unused'})
            if not accepted:
                self.assertIn('Prompt exceeds direct workflow bounds', str(caught.exception))

    def test_actual_typescript_template_with_rendered_product(self):
        source = (ROOT / 'src/content/production-prompt-20261013.ts').read_text(encoding='utf-8')
        template = json.loads(source.split('export const SHARED_PRODUCTION_PROMPT=', 1)[1].strip().removesuffix(';'))
        self.assertIn('{product_name_from_system}', template)
        self.assertGreater(len(template), 24000)
        self.assertGreater(len(template.encode('utf-8')), 65536)
        self.admit(template.replace('{product_name_from_system}', 'รองเท้าแฟชั่นสำหรับผู้หญิง ' * 40), True)

    def test_matches_typescript_limits_and_checks_both_stages(self):
        source = (ROOT / 'src/content/prompt-presets.ts').read_text(encoding='utf-8')
        self.assertRegex(source, r'MAX_PRODUCTION_PROMPT_CODE_POINTS=60000;')
        self.assertRegex(source, r'MAX_PRODUCTION_PROMPT_BYTES=160\*1024;')
        for stage in ('ugc', 'caption'):
            for text, accepted in [('a' * 60000, True), ('a' * 60001, False),
                                   ('ก' * 54613 + 'a', True), ('ก' * 54613 + 'ab', False),
                                   ('😀' * 40960, True), ('😀' * 40961, False)]:
                with self.subTest(stage=stage, chars=len(text), bytes=len(text.encode('utf-8'))):
                    self.admit(text, accepted, stage)


if __name__ == '__main__':
    unittest.main()
