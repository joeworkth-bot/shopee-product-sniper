import json
import re
import sys

from pythainlp.corpus.common import thai_syllables
from pythainlp.tokenize import syllable_tokenize

request = json.loads(sys.stdin.buffer.read().decode('utf-8-sig'))
text = request['text']
if not isinstance(text, str) or not text.strip() or len(text) > 500:
    raise ValueError('Invalid Thai speech')
parts = syllable_tokenize(text, engine='dict', keep_whitespace=False)
known = thai_syllables()
words = [p for p in parts if not re.fullmatch(r'\W+', p)]
unknown = [p for p in words if p not in known]
print(json.dumps({'count': len(words), 'unknown': unknown}, ensure_ascii=True))
