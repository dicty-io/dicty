# -*- mode: python ; coding: utf-8 -*-
import glob
import os
import sys
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_dynamic_libs

# Ensure optional runtime config file exists so PyInstaller packaging does not fail on clean checkouts
if not os.path.exists('telemetry_config.json'):
    with open('telemetry_config.json', 'w', encoding='utf-8') as f:
        f.write('{}\n')

# Dynamically resolve whisper-cli and whisper-server binaries across Windows and macOS/Linux
whisper_datas = []
for binary_name in ('whisper-cli', 'whisper-server'):
    candidates = [
        # Windows MSVC multiconfig layout
        os.path.join('bin', 'whisper.cpp', 'build', 'bin', 'Release', f'{binary_name}.exe'),
        # Windows single-config layout
        os.path.join('bin', 'whisper.cpp', 'build', 'bin', f'{binary_name}.exe'),
        os.path.join('bin', f'{binary_name}.exe'),
        f'{binary_name}.exe',
        # macOS / Linux layout
        os.path.join('bin', 'whisper.cpp', 'build', 'bin', binary_name),
        os.path.join('whisper.cpp', 'build', 'bin', binary_name),
        os.path.join('bin', binary_name),
        binary_name,
    ]
    resolved = None
    for cand in candidates:
        if os.path.isfile(cand):
            resolved = cand
            break
    if resolved:
        whisper_datas.append((resolved, 'bin'))
    else:
        # Fallback to default expected path for current OS
        if sys.platform == 'win32':
            whisper_datas.append((os.path.join('bin', 'whisper.cpp', 'build', 'bin', 'Release', f'{binary_name}.exe'), 'bin'))
        else:
            whisper_datas.append((os.path.join('bin', 'whisper.cpp', 'build', 'bin', binary_name), 'bin'))

datas = whisper_datas + [('models_config.json', '.'), ('telemetry_config.json', '.'), ('.env.example', '.env')]
binaries = []
hiddenimports = ['passlib.handlers.bcrypt', 'uvicorn.logging', 'uvicorn.loops', 'uvicorn.loops.auto', 'uvicorn.protocols', 'uvicorn.protocols.http', 'uvicorn.protocols.http.auto', 'uvicorn.protocols.websockets', 'uvicorn.protocols.websockets.auto', 'websockets', 'websockets.legacy.client', 'cloud_streaming', 'local_streaming', 'gigaam', 'transcript_join', 'dicty_paths', 'engine_auth', 'uvicorn.lifespan', 'uvicorn.lifespan.on', 'uvicorn.lifespan.off', 'fastapi', 'starlette', 'anyio', 'pydantic', 'pydantic.fields', 'pydantic.main', 'multipart', 'email_validator', 'passlib.handlers.bcrypt', 'scipy', 'scipy.signal', 'prompts', 'llm_service', 'transcribe_service', 'model_manager', 'audio_recorder', 'agent_service', 'notion_service', 'queue_manager', 'pending_manager', 'auth', 'update_manager', 'telemetry_service', 'db', 'git_service', 'github_service', 'gitlab_service', 'bitbucket_service', 'linear_service', 'confluence_service', 'obsidian_service', 'hub_service', 'tts_service', 'silero_service', 'piper_service', 'dictation_metrics', 'local_whisper', 'local_llm', 'snippet_service', 'meeting_dialogue', 'modes_service', 'style_rules', 'local_corrections', 'typing_extensions', 'pickletools', '_compat_pickle', 'app_rules', 'app_rules_defaults']
# The speech detection model. Without it every transcription with faster-whisper fails.
# Only the Windows requirements install faster-whisper; elsewhere this is empty.
datas += collect_data_files('faster_whisper')
# What turns sound into the input of GigaAM. Only the Windows requirements install it.
datas += collect_data_files('onnx_asr')
# Loaded by name when the graphics card is used.
binaries += collect_dynamic_libs('ctranslate2')
# How words are pronounced. Without it Piper ends the whole engine at the first word.
for package in ('piper_tts', 'piper'):  # its new and its old name
    datas += collect_data_files(package, subdir='espeak-ng-data')
if sys.platform == 'win32':
    # The NVIDIA libraries for speech recognition on the graphics card. The folder has to
    # stay the same, so that an update replaces the files of the version before.
    cublas = [os.path.join(folder, 'nvidia', 'cublas') for folder in sys.path
              if os.path.isdir(os.path.join(folder, 'nvidia', 'cublas', 'bin'))][:1]
    for folder in cublas:
        for name in ('cublas64_12.dll', 'cublasLt64_12.dll'):
            binaries += [(path, 'nvidia/cublas/bin') for path in glob.glob(os.path.join(folder, 'bin', name))]
        licenses = os.path.join(folder, '..', '..', 'nvidia_cublas_cu12-*.dist-info', 'licenses', '*')
        datas += [(path, 'nvidia/cublas') for path in glob.glob(licenses)]
    # PyInstaller only warns about missing files, and the engine then fails on the user's PC.
    sys.path.insert(0, os.path.join(SPECPATH, 'scripts', 'windows'))
    from packed_programs import missing_libraries
    for program, _ in whisper_datas:
        if not os.path.isfile(program):
            raise SystemExit(f"[-] Not found: {program}. Run scripts\\windows\\compile_whisper.bat first.")
        needed = missing_libraries(program)
        if needed:
            raise SystemExit(f"[-] {program} needs {', '.join(needed)}, which not every PC has. Build it with scripts\\windows\\compile_whisper.bat.")
    packed = {os.path.basename(entry[0]) for entry in datas + binaries}
    missing = {'silero_vad_v6.onnx', 'gigaam_v4.onnx', 'phontab', 'cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll'} - packed
    if missing:
        raise SystemExit(f"[-] Not found: {', '.join(sorted(missing))}. Install requirements-windows.txt first.")
tmp_ret = collect_all('onnxruntime')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('kokoro_onnx')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('espeakng_loader')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('phonemizer')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('certifi')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('numpy')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]


a = Analysis(
    ['dicty_engine.py'],
    pathex=['.', 'services', 'integrations'],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['torch', 'torchvision', 'torchaudio'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='dicty_engine',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=['cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll'],
    name='dicty_engine',
)
