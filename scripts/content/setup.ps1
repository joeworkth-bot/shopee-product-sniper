param([string]$PythonPath='C:\Data\ShopeeSniper\python-venv\Scripts\python.exe')
$ErrorActionPreference='Stop'
if (!(Test-Path -LiteralPath $PythonPath -PathType Leaf)) { throw 'Set PythonPath to the prepared Meta SDK environment.' }
& $PythonPath -c "from importlib.metadata import version; assert version('metaai-sdk') == '5.3.0'; assert version('playwright') == '1.63.0'; assert version('pythainlp') == '5.4.0'; print('Meta SDK and Thai syllable tokenizer verified')"
if ($LASTEXITCODE -ne 0) { throw 'Meta SDK version mismatch. See requirements.txt; do not silently upgrade.' }
foreach ($command in @('ffprobe','ffmpeg')) { if (!(Get-Command $command -ErrorAction SilentlyContinue)) { throw "$command is required for media verification" } }
Write-Output 'Meta and verification dependencies ready. No account import or generation performed.'
