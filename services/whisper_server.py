import gigaam
import local_whisper
import os
import platform
import subprocess
import threading
from services.state import model_manager

whisper_server_process = None
keep_model_loaded = model_manager.get_keep_model_loaded()

def get_whisper_server_cmd():
    from transcribe_service import TranscribeService
    from model_manager import ModelManager, MODELS_DIR
    import platform
    
    ts = TranscribeService()
    whisper_cli_path = ts._ensure_whisper_cpp_binary()
    if not whisper_cli_path:
        return None
    whisper_server_path = whisper_cli_path.replace("whisper-cli", "whisper-server")
    
    mm = ModelManager()
    active_model_id = mm.get_active_model()
    if active_model_id == gigaam.MODEL_ID:
        return None
    models = mm.get_available_models()
    active_model_dict = next((m for m in models if m["id"] == active_model_id), None)
    is_cloud_model = bool((active_model_dict and active_model_dict.get("is_cloud", False)) or ("/" in active_model_id) or active_model_id in ["whisper-1", "deepgram/nova-3"])
    if is_cloud_model:
        # A cloud model that can run needs no local server. One that cannot (not
        # signed in / no key) falls back to the local model on every dictation:
        # keep that one loaded so the fallback is not a cold start each time.
        from transcribe_service import cloud_unavailable_reason, local_fallback_model
        if not cloud_unavailable_reason(active_model_id):
            return None
        _, whisper_model_path = local_fallback_model(mm)
        if not whisper_model_path:
            return None
    else:
        if platform.system() == "Windows" and _runs_with_faster_whisper(mm, active_model_id):
            return None
        whisper_model_path = mm.get_model_file_path(active_model_id)
    if not whisper_model_path or not os.path.exists(whisper_model_path):
        whisper_model_path = os.path.abspath(os.path.join(MODELS_DIR, f"ggml-{active_model_id}.bin"))
        if not os.path.exists(whisper_model_path):
            cand_gguf = os.path.abspath(os.path.join(MODELS_DIR, f"ggml-{active_model_id}.gguf"))
            if os.path.exists(cand_gguf):
                whisper_model_path = cand_gguf
            else:
                downloaded = mm.get_downloaded_models()
                multi = [d for d in downloaded if not d.replace('.bin', '').replace('.gguf', '').endswith('.en')]
                cand_list = multi if multi else downloaded
                if cand_list:
                    whisper_model_path = os.path.abspath(os.path.join(MODELS_DIR, cand_list[0]))
    
    if not os.path.exists(whisper_server_path) or not os.path.exists(whisper_model_path):
        return None

        
    cmd = [
        whisper_server_path,
        "-m", whisper_model_path,
        "--port", str(local_whisper.PORT),
        "--host", "127.0.0.1",
        "-t", str(_whisper_thread_count()),
    ]
    
    # -ng = no gpu (fixes Intel Iris GPU timeout crashes and hallucinations)
    if platform.machine().lower() not in ["arm64", "aarch64"]:
        cmd.append("-ng")
        
    return cmd

def _runs_with_faster_whisper(mm, model_id: str) -> bool:
    """On Windows faster-whisper comes first, so a server would only hold memory."""
    import importlib.util
    from transcribe_service import resolve_faster_whisper_model_name
    return (importlib.util.find_spec("faster_whisper") is not None
            and mm._is_hf_cached(resolve_faster_whisper_model_name(model_id)))

def _whisper_thread_count() -> int:
    """Use performance cores on Apple Silicon (whisper.cpp default is only 4)."""
    try:
        if platform.system() == "Darwin":
            out = subprocess.run(["sysctl", "-n", "hw.perflevel0.physicalcpu"],
                                 capture_output=True, text=True, timeout=1).stdout.strip()
            if out.isdigit() and int(out) > 0:
                return min(int(out), 8)
    except Exception:
        pass
    return max(4, min((os.cpu_count() or 4) // 2, 8))

def start_whisper_server():
    global whisper_server_process
    if whisper_server_process is not None:
        if whisper_server_process.poll() is None:
            return
        whisper_server_process = None

    # Clean up only a whisper-server that a previous Dicty run started (tracked by pidfile)
    local_whisper.kill_orphaned_server()
        
    cmd = get_whisper_server_cmd()
    if not cmd:
        print("[*] No whisper-server: another engine runs the selected model, or no model file is there.")
        return
        
    print(f"[*] Starting whisper-server on port {local_whisper.PORT}...")
    try:
        whisper_server_process = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        local_whisper.write_pid(whisper_server_process.pid)
        
        # Whisper Metal backend often hallucinates dashes or punctuation on the very first 
        # inference due to uninitialized GPU KV cache. We run a silent warmup inference to eat the glitch.
        def _warmup(process=whisper_server_process):
            import time, requests
            for _ in range(20):
                if process.poll() is not None:
                    print(f"[-] whisper-server ended at once (code {process.returncode & 0xFFFFFFFF:#x}).")
                    return
                try:
                    if requests.get(local_whisper.HEALTH_URL, timeout=1.0).status_code == 200:
                        break
                except: pass
                time.sleep(0.5)
            if os.path.exists("dummy.wav"):
                print("[*] Warming up Whisper GPU tensors...")
                try:
                    with open("dummy.wav", "rb") as f:
                        requests.post(local_whisper.INFERENCE_URL, files={"file": ("dummy.wav", f, "audio/wav")}, data={"response_format": "json"}, timeout=15.0)
                    print("[*] Whisper GPU warmup complete.")
                except: pass
                
        threading.Thread(target=_warmup, daemon=True).start()
    except Exception as e:
        print(f"[-] Failed to start whisper-server: {e}")

def stop_whisper_server():
    global whisper_server_process
    if whisper_server_process is not None:
        print("[*] Stopping whisper-server...")
        whisper_server_process.terminate()
        try:
            whisper_server_process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            whisper_server_process.kill()
        whisper_server_process = None
        local_whisper.clear_pid()
    try:
        local_whisper.kill_orphaned_server()
    except Exception:
        pass
