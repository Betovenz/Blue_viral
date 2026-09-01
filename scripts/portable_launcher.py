from __future__ import annotations

import asyncio  # Collected for the dynamically loaded Flow backend.
import base64  # Collected for the dynamically loaded Flow backend.
import dataclasses  # Collected for the dynamically loaded Flow backend.
import datetime  # Collected for the dynamically loaded Flow backend.
import hashlib
import json
import logging  # Collected for the dynamically loaded Flow backend.
import os
import runpy
import secrets  # Collected for the dynamically loaded Flow backend.
import shutil
import socket
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid  # Collected for the dynamically loaded Flow backend.
import zipfile
from pathlib import Path

# Imported explicitly so PyInstaller collects the HTTP stack used by the
# dynamically loaded Google Flow Python modules.
import httpx  # noqa: F401

# Imported explicitly so PyInstaller collects the pywebview/WebView2 stack used
# for the one visible native app window.
import webview  # noqa: F401


APP_NAME = "Blue Viral"
RUNTIME_VERSION = "0.1.0-portable-1"
APP_PORT = int(os.environ.get("BLUE_VIRAL_PORTABLE_APP_PORT", "3000"))
BRIDGE_PORT = int(os.environ.get("BLUE_VIRAL_PORTABLE_BRIDGE_PORT", "22222"))
ADB_BRIDGE_PORT = int(os.environ.get("BLUE_VIRAL_PORTABLE_ADB_BRIDGE_PORT", "23480"))
APPIUM_BASE_PORT = int(os.environ.get("BLUE_VIRAL_PORTABLE_APPIUM_BASE_PORT", "4723"))
UI2_SYSTEM_PORT_BASE = int(os.environ.get("BLUE_VIRAL_PORTABLE_UI2_SYSTEM_PORT_BASE", "30000"))
UI2_MJPEG_PORT_BASE = int(os.environ.get("BLUE_VIRAL_PORTABLE_UI2_MJPEG_PORT_BASE", "31000"))
APP_URL = f"http://127.0.0.1:{APP_PORT}"
BRIDGE_URL = f"http://127.0.0.1:{BRIDGE_PORT}/api/health"
ADB_BRIDGE_URL = f"http://127.0.0.1:{ADB_BRIDGE_PORT}/health"
INSTANCE_ID = f"portable-{uuid.uuid4().hex}"


def resource_root() -> Path:
    return Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1]))


def app_root() -> Path:
    configured = Path(os.environ.get("BLUE_VIRAL_RUNTIME_ROOT", "")).resolve() if os.environ.get("BLUE_VIRAL_RUNTIME_ROOT") else None
    if configured is not None and (configured / "dist").is_dir():
        return configured
    direct = resource_root() / "app"
    if (direct / "dist").is_dir():
        return direct
    source_root = resource_root()
    if (source_root / "dist").is_dir():
        return source_root
    # A build without -CreateZipDistribution ships the runtime already unpacked in an
    # "app" folder next to the EXE (not inside PyInstaller's own onefile temp dir) so
    # there is never a first-launch extraction wait, even on a brand new build.
    exe_adjacent = Path(sys.executable).resolve().parent / "app"
    if (exe_adjacent / "dist").is_dir():
        return exe_adjacent

    archive_candidates = [
        source_root / "blue-viral-runtime.zip",
        Path(sys.executable).resolve().parent / "blue-viral-runtime.zip",
    ]
    archive = next((path for path in archive_candidates if path.is_file()), None)
    if archive is None:
        raise RuntimeError("The embedded Blue Viral runtime is missing")
    archive_hash = hashlib.sha256()
    with archive.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            archive_hash.update(chunk)
    archive_digest = archive_hash.hexdigest()
    expected_marker = f"{RUNTIME_VERSION}:{archive_digest}"
    # A fresh build can be started while an older portable build is still
    # running. Keep each immutable runtime in its own content-addressed folder
    # so Windows never has to delete files that Node/workerd currently lock.
    target = local_data_root() / "runtime" / f"{RUNTIME_VERSION}-{archive_digest[:16]}"
    marker = target / ".ready"
    if marker.is_file() and marker.read_text(encoding="utf-8", errors="replace").strip() == expected_marker:
        return target

    startup_notice = show_runtime_preparing_notice()

    runtime_parent = target.parent
    runtime_parent.mkdir(parents=True, exist_ok=True)
    completed_staging = next(
        (
            staged
            for staged in sorted(runtime_parent.glob(f"{target.name}.extracting-*"), key=lambda path: path.stat().st_mtime, reverse=True)
            if (staged / ".ready").is_file()
            and (staged / ".ready").read_text(encoding="utf-8", errors="replace").strip() == expected_marker
        ),
        None,
    )
    temporary = completed_staging or target.with_name(f"{target.name}.extracting-{os.getpid()}")
    if temporary.exists():
        if completed_staging is None:
            shutil.rmtree(temporary)
    else:
        temporary.mkdir(parents=True)
    if completed_staging is None:
        with zipfile.ZipFile(archive) as bundle:
            base = temporary.resolve()
            members = bundle.infolist()
            total_members = len(members)
            for index, member in enumerate(members, start=1):
                destination = (temporary / member.filename).resolve()
                if destination != base and base not in destination.parents:
                    raise RuntimeError("The embedded runtime contains an unsafe path")
                bundle.extract(member, temporary)
                if startup_notice is not None and (index % 25 == 0 or index == total_members):
                    startup_notice.update_progress(index, total_members)
        (temporary / ".ready").write_text(expected_marker, encoding="utf-8")
    last_error = None
    for _ in range(120):
        # Another launcher for the same build may have completed extraction
        # while this process was preparing its own staging directory.
        if marker.is_file() and marker.read_text(encoding="utf-8", errors="replace").strip() == expected_marker:
            if temporary.exists() and temporary != target:
                try:
                    shutil.rmtree(temporary)
                except OSError:
                    pass
            close_runtime_preparing_notice(startup_notice)
            return target
        try:
            temporary.replace(target)
            last_error = None
            break
        except (FileExistsError, PermissionError) as exc:
            last_error = exc
            time.sleep(0.5)
    if last_error is not None:
        close_runtime_preparing_notice(startup_notice)
        raise RuntimeError("Windows kept the updated runtime locked for more than 60 seconds") from last_error
    close_runtime_preparing_notice(startup_notice)
    return target


def local_data_root() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
    root = base / APP_NAME
    root.mkdir(parents=True, exist_ok=True)
    return root


class RuntimeProgressWindow:
    """A small always-on-top window showing real extraction progress.

    Runs on the same thread as the extraction loop (Tk is not thread-safe
    to drive from a background thread); update_progress() pumps the Tk
    event loop itself, so no separate UI thread or window-handle polling
    is needed.
    """

    def __init__(self) -> None:
        self.root = None
        self._percent_var = None
        self._status_var = None
        self._progress = None
        try:
            import tkinter as tk
            from tkinter import ttk

            root = tk.Tk()
            root.title(f"{APP_NAME} - กำลังเตรียมโปรแกรม")
            root.configure(bg="#0a1e33")
            root.resizable(False, False)
            root.attributes("-topmost", True)
            width, height = 320, 246
            screen_w = root.winfo_screenwidth()
            screen_h = root.winfo_screenheight()
            root.geometry(f"{width}x{height}+{(screen_w - width) // 2}+{(screen_h - height) // 2}")

            style = ttk.Style(root)
            try:
                style.theme_use("clam")
            except Exception:
                pass
            style.configure(
                "BlueViral.Horizontal.TProgressbar",
                troughcolor="#16324d",
                background="#0867f7",
                bordercolor="#0a1e33",
                lightcolor="#0867f7",
                darkcolor="#0867f7",
                thickness=6,
            )

            tk.Label(root, text="▶ Blue Viral", font=("Segoe UI", 13, "bold"), fg="#f2f5fa", bg="#0a1e33").pack(pady=(20, 4))
            percent_var = tk.StringVar(value="0%")
            tk.Label(root, textvariable=percent_var, font=("Segoe UI", 26, "bold"), fg="#f2f5fa", bg="#0a1e33").pack(pady=(4, 2))
            tk.Label(root, text="กำลังเตรียม Blue Viral เฉพาะครั้งแรก", font=("Segoe UI", 9), fg="#aeb8c6", bg="#0a1e33").pack(pady=(0, 14))

            progress = ttk.Progressbar(
                root,
                style="BlueViral.Horizontal.TProgressbar",
                orient="horizontal",
                mode="determinate",
                length=260,
                maximum=100,
            )
            progress.pack(padx=30)

            status_var = tk.StringVar(value="กำลังแตกไฟล์ 0 / 0")
            tk.Label(root, textvariable=status_var, font=("Segoe UI", 9), fg="#aeb8c6", bg="#0a1e33").pack(pady=(6, 0))

            tk.Label(
                root,
                text="เสร็จแล้วหน้าต่างนี้จะปิดเอง แล้วโปรแกรมจะเปิดขึ้นเองได้เลย",
                font=("Segoe UI", 8),
                fg="#5b8ba8",
                bg="#0a1e33",
                wraplength=280,
                justify="center",
            ).pack(pady=(10, 0))

            root.update_idletasks()
            root.update()

            self.root = root
            self._percent_var = percent_var
            self._status_var = status_var
            self._progress = progress
        except Exception:
            self.root = None

    def update_progress(self, done: int, total: int) -> None:
        if self.root is None:
            return
        try:
            percent = int((done / total) * 100) if total else 0
            self._percent_var.set(f"{percent}%")
            self._progress["value"] = percent
            self._status_var.set(f"กำลังแตกไฟล์ {done:,} / {total:,}")
            self.root.update_idletasks()
            self.root.update()
        except Exception:
            self.root = None

    def close(self) -> None:
        if self.root is None:
            return
        try:
            self.root.destroy()
        except Exception:
            pass
        self.root = None


def show_runtime_preparing_notice() -> "RuntimeProgressWindow | None":
    if os.name != "nt" or "--smoke-test" in sys.argv[1:]:
        return None
    window = RuntimeProgressWindow()
    return window if window.root is not None else None


def close_runtime_preparing_notice(notice: "RuntimeProgressWindow | None") -> None:
    if notice is not None:
        notice.close()


def documents_media_root() -> Path:
    configured = os.environ.get("BLUE_VIRAL_DOCUMENTS_DIR", "").strip()
    documents = Path(configured) if configured else Path.home() / "Documents"
    return documents / APP_NAME / "Generated Media"


def file_sha256(path: Path) -> bytes:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.digest()


def migrate_legacy_media(state: Path) -> Path:
    source = state / "runtime-results"
    target = documents_media_root()
    target.mkdir(parents=True, exist_ok=True)
    if not source.is_dir() or source.resolve() == target.resolve():
        return target

    migration_stamp = time.strftime("%Y%m%d-%H%M%S")
    for source_file in sorted(path for path in source.rglob("*") if path.is_file()):
        relative = source_file.relative_to(source)
        destination = target / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.exists():
            try:
                same_file = source_file.stat().st_size == destination.stat().st_size
                if same_file:
                    same_file = file_sha256(source_file) == file_sha256(destination)
                if same_file:
                    source_file.unlink()
                    continue
            except OSError:
                pass
            destination = destination.with_name(
                f"{destination.stem}-migrated-{migration_stamp}{destination.suffix}"
            )
            counter = 2
            while destination.exists():
                destination = destination.with_name(
                    f"{destination.stem}-{counter}{destination.suffix}"
                )
                counter += 1
        shutil.move(str(source_file), str(destination))

    for directory in sorted((path for path in source.rglob("*") if path.is_dir()), key=lambda path: len(path.parts), reverse=True):
        try:
            directory.rmdir()
        except OSError:
            pass
    try:
        source.rmdir()
    except OSError:
        pass
    return target


def prepare_portable_appium_home(root: Path, state: Path) -> Path:
    """Create a movable Appium extension registry outside the read-only release folder."""
    driver_root = root / "appium-home" / "node_modules" / "appium-uiautomator2-driver"
    package_file = driver_root / "package.json"
    metadata = json.loads(package_file.read_text(encoding="utf-8"))
    version = str(metadata.get("version") or "7.0.0")
    appium_version = str((metadata.get("peerDependencies") or {}).get("appium") or "^3.0.0-rc.2")
    appium_home = state / "appium-home"
    registry = appium_home / "node_modules" / ".cache" / "appium" / "extensions.yaml"
    registry.parent.mkdir(parents=True, exist_ok=True)
    # Appium stores installPath as an absolute path. The registry created while building
    # therefore points back to .portable-build and fails as soon as the release is moved.
    # Recreate it on every launch so it always targets the bundled driver beside this EXE.
    install_path = json.dumps(driver_root.as_posix(), ensure_ascii=False)
    registry.write_text(
        "drivers:\n"
        "  uiautomator2:\n"
        "    pkgName: appium-uiautomator2-driver\n"
        f"    version: {version}\n"
        "    installType: npm\n"
        f"    installSpec: appium-uiautomator2-driver@{version}\n"
        f"    installPath: {install_path}\n"
        f"    appiumVersion: {appium_version}\n"
        "    automationName: UiAutomator2\n"
        "    platformNames:\n"
        "      - Android\n"
        "    mainClass: AndroidUiautomator2Driver\n"
        "    scripts:\n"
        "      reset: scripts/reset.js\n"
        "    doctor:\n"
        "      checks:\n"
        "        - ./build/lib/doctor/required-checks.js\n"
        "        - ./build/lib/doctor/optional-checks.js\n"
        "plugins: {}\n"
        "schemaRev: 4\n",
        encoding="utf-8",
    )
    return appium_home


def configure_environment() -> dict[str, str]:
    root = app_root()
    state = local_data_root()
    appium_home = prepare_portable_appium_home(root, state)
    media_dir = Path(os.environ.get("BLUE_VIRAL_MEDIA_DIR") or documents_media_root())
    media_dir.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    portable_path = os.pathsep.join(
        [
            str(root / "runtime"),
            str(root / "platform-tools"),
            str(root / "scrcpy"),
            env.get("PATH", ""),
        ]
    )
    env.update(
        {
            "HOST": "127.0.0.1",
            "PORT": str(APP_PORT),
            "BLUE_VIRAL_APP_URL": APP_URL,
            "BLUE_VIRAL_BRIDGE_PORT": str(BRIDGE_PORT),
            "BLUE_VIRAL_ADB_BRIDGE_PORT": str(ADB_BRIDGE_PORT),
            "BLUE_VIRAL_ADB_MAX_DEVICES": env.get("BLUE_VIRAL_ADB_MAX_DEVICES", "1000"),
            "BLUE_VIRAL_APPIUM_SERVER_POOL_SIZE": env.get("BLUE_VIRAL_APPIUM_SERVER_POOL_SIZE", "10"),
            "BLUE_VIRAL_APPIUM_START_CONCURRENCY": env.get("BLUE_VIRAL_APPIUM_START_CONCURRENCY", "3"),
            "BLUE_VIRAL_APPIUM_BASE_PORT": str(APPIUM_BASE_PORT),
            "BLUE_VIRAL_UI2_SYSTEM_PORT_BASE": str(UI2_SYSTEM_PORT_BASE),
            "BLUE_VIRAL_UI2_MJPEG_PORT_BASE": str(UI2_MJPEG_PORT_BASE),
            "BLUE_VIRAL_UI2_CREATE_CONCURRENCY": env.get("BLUE_VIRAL_UI2_CREATE_CONCURRENCY", "12"),
            "BLUE_VIRAL_ADB_COMMAND_CONCURRENCY": env.get("BLUE_VIRAL_ADB_COMMAND_CONCURRENCY", "32"),
            "BLUE_VIRAL_ADB_COHORT_READY_TIMEOUT_MS": env.get("BLUE_VIRAL_ADB_COHORT_READY_TIMEOUT_MS", "1800000"),
            "BLUE_VIRAL_SCRCPY_PATH": str(root / "scrcpy" / "scrcpy.exe"),
            "BLUE_VIRAL_APPIUM_COMMAND": str(root / "runtime" / "node.exe"),
            "BLUE_VIRAL_APPIUM_ARGS_JSON": json.dumps([str(root / "node_modules" / "appium" / "index.js")]),
            "APPIUM_HOME": str(appium_home),
            "ANDROID_HOME": str(root),
            "ANDROID_SDK_ROOT": str(root),
            "BLUE_VIRAL_RUNTIME_ROOT": str(root),
            "BLUE_VIRAL_INSTANCE_ID": INSTANCE_ID,
            "BLUE_VIRAL_STATE_DIR": str(state),
            "BLUE_VIRAL_D1_STATE_DIR": str(state / "database"),
            "BLUE_VIRAL_MEDIA_DIR": str(media_dir),
            "BLUE_VIRAL_FLOW_REFERENCE_ROOT": str(root / "flow-media-runtime"),
            "BLUE_VIRAL_FLOW_REFERENCE_ROOTS": str(root / "flow-media-runtime" / "reference"),
            "BLUE_VIRAL_FLOW_ADAPTER_EXECUTABLE": sys.executable,
            "BLUE_VIRAL_FLOW_ADAPTER_ARGS_JSON": json.dumps(["--flow-adapter"]),
            "WRANGLER_WRITE_LOGS": "false",
            "WRANGLER_LOG_PATH": str(state / "logs" / "wrangler"),
            "MINIFLARE_REGISTRY_PATH": str(state / "database" / "registry"),
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
            "PATH": portable_path,
        }
    )
    return env


def run_flow_adapter() -> int:
    root = app_root()
    os.environ.update(configure_environment())
    # PyInstaller's windowed bootloader initializes standard streams as None.
    # The Bridge launches this mode with real pipes, so restore text wrappers
    # around those inherited handles before the adapter reads/writes `.buffer`.
    if sys.stdin is None:
        sys.stdin = open(0, "r", encoding="utf-8", errors="replace", closefd=False)
    if sys.stdout is None:
        sys.stdout = open(1, "w", encoding="utf-8", errors="replace", closefd=False)
    if sys.stderr is None:
        sys.stderr = open(2, "w", encoding="utf-8", errors="replace", closefd=False)
    runpy.run_path(str(root / "bridge" / "flow-direct-adapter.py"), run_name="__main__")
    return 0


def loading_page_html() -> str:
    """A tiny self-contained loading page, passed to pywebview as inline HTML so the
    window can open and finish its own cold start immediately, in parallel with the
    Node server/DB migration instead of waiting for them. Pages loaded this way get an
    opaque origin under WebView2 (fetch() to http:// origins is blocked outright), so
    unlike the old Chrome data: URL version this page does no polling of its own —
    startup_sequence() polls /api/health on its own background thread instead and
    calls window.load_url() once the app is ready.
    """
    return """<!doctype html><html><head><meta charset="utf-8">
<title>Blue Viral</title>
<style>
  :root{--bg:#020c18;--line:#2b3e52;--muted:#aeb8c6;--text:#f2f5fa;
    --blue:#0867f7;--cyan:#19a7ff;--purple:#a56cff}
  *{box-sizing:border-box}
  html,body{height:100%;margin:0;overflow:hidden;background:var(--bg);color:var(--text);
    font-family:"Noto Sans Thai",Tahoma,Arial,sans-serif}
  .stage{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;
    background:var(--bg);color:var(--text)}
  .center{display:flex;flex-direction:column;align-items:center}
  .badge{width:64px;height:64px;border-radius:18px;
    background:linear-gradient(135deg,var(--blue),var(--purple));display:flex;
    align-items:center;justify-content:center;box-shadow:0 8px 30px rgba(8,103,247,.35);
    animation:pulse 2.2s ease-in-out infinite}
  .icon{width:30px;height:30px;margin-left:3px}
  @keyframes pulse{0%,100%{transform:scale(1);box-shadow:0 8px 30px rgba(8,103,247,.35)}
    50%{transform:scale(1.06);box-shadow:0 8px 44px rgba(8,103,247,.55)}}
  .wordmark{font-size:22px;font-weight:800;letter-spacing:.5px;margin-top:16px}
  .cyan{color:var(--cyan)}
  .line{width:140px;height:2px;background:var(--line);border-radius:2px;margin-top:16px;
    overflow:hidden;position:relative}
  .line::after{content:"";position:absolute;inset:0;width:40%;
    background:linear-gradient(90deg,transparent,var(--cyan),transparent);
    animation:sweep 1.6s ease-in-out infinite}
  @keyframes sweep{0%{transform:translateX(-100%)}100%{transform:translateX(350%)}}
  .status{margin-top:18px;font-size:12.5px;color:var(--muted);display:flex;align-items:center}
  .dots span{animation:dot 1.4s infinite;opacity:.2}.dots span:nth-child(2){animation-delay:.2s}
  .dots span:nth-child(3){animation-delay:.4s}
  @keyframes dot{0%,80%,100%{opacity:.2}40%{opacity:1}}
  @media(prefers-reduced-motion:reduce){.badge,.line::after,.dots span{animation:none}}
</style></head>
<body><div class="stage"><div class="center">
  <div class="badge"><svg class="icon" viewBox="0 0 24 24" fill="white"><path d="M8 5v14l11-7z" /></svg></div>
  <div class="wordmark">BLUE <span class="cyan">VIRAL</span></div>
  <div class="line"></div>
  <div class="status">&#3585;&#3635;&#3621;&#3633;&#3591;&#3648;&#3611;&#3636;&#3604; Blue Viral<span class="dots"><span>.</span><span>.</span><span>.</span></span></div>
</div></div>
</body></html>"""


def port_is_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.4)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def port_is_available(port: int) -> bool:
    """Check whether this process could bind a port without waiting on TCP timeouts."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            sock.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def find_free_port(preferred: int, span: int = 100) -> int:
    for port in range(preferred, preferred + span + 1):
        if not port_is_open(port):
            return port
    raise RuntimeError(f"No free port found near {preferred}")


def find_free_port_block(preferred: int, count: int, search_span: int = 12000) -> int:
    """Find one contiguous loopback block, skipping directly past each occupied port."""
    start = max(1024, preferred)
    limit = min(65535 - count + 1, start + search_span)
    candidate = start
    while candidate <= limit:
        conflict = next(
            (port for port in range(candidate, candidate + count) if not port_is_available(port)),
            None,
        )
        if conflict is None:
            return candidate
        candidate = conflict + 1
    raise RuntimeError(f"No free block of {count} ports found near {preferred}")


def json_health_payload(url: str) -> dict | None:
    try:
        with urllib.request.urlopen(url, timeout=1.5) as response:
            payload = json.loads(response.read(1024 * 1024).decode("utf-8"))
        return payload if isinstance(payload, dict) else None
    except (OSError, ValueError, urllib.error.URLError):
        return None


def json_health(url: str, expected_service: str | None = None, expected_instance: str | None = None) -> bool:
    payload = json_health_payload(url)
    if payload is None:
        return False
    healthy = payload.get("ok") is True or payload.get("status") == "ok"
    return (
        healthy
        and (expected_service is None or payload.get("service") == expected_service)
        and (expected_instance is None or payload.get("instanceId") == expected_instance)
    )


def wait_until(predicate, children: list[subprocess.Popen], seconds: float, label: str) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        for child in children:
            if child.poll() is not None:
                raise RuntimeError(f"{label} stopped unexpectedly (exit {child.returncode})")
        if predicate():
            return
        time.sleep(0.25)
    raise RuntimeError(f"Timed out while waiting for {label}")


def terminate_tree(process: subprocess.Popen | None) -> None:
    if process is None or process.poll() is not None:
        return
    subprocess.run(
        ["taskkill", "/PID", str(process.pid), "/T", "/F"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )


def lifecycle(message: str) -> None:
    log = local_data_root() / "logs" / "portable-lifecycle.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    with log.open("a", encoding="utf-8") as handle:
        handle.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")


def main() -> int:
    if "--flow-adapter" in sys.argv[1:]:
        return run_flow_adapter()

    root = app_root()
    smoke_test = "--smoke-test" in sys.argv[1:]
    lifecycle(f"launcher start smoke={'--smoke-test' in sys.argv[1:]} root={root}")
    state = local_data_root()
    os.environ["BLUE_VIRAL_MEDIA_DIR"] = str(migrate_legacy_media(state))

    # Every visible app owns the services it starts. Never reuse a healthy Bridge
    # from electron.bat or another release: that mixes UI/database/log state and
    # can dispatch one TikTok job twice. Move the complete service set instead.
    global APP_PORT, APP_URL, BRIDGE_PORT, BRIDGE_URL, ADB_BRIDGE_PORT, ADB_BRIDGE_URL
    global APPIUM_BASE_PORT, UI2_SYSTEM_PORT_BASE, UI2_MJPEG_PORT_BASE
    if port_is_open(APP_PORT):
        APP_PORT = find_free_port(APP_PORT + 1)
        APP_URL = f"http://127.0.0.1:{APP_PORT}"
        lifecycle(f"app port busy; switched to {APP_PORT}")
    if port_is_open(BRIDGE_PORT):
        BRIDGE_PORT = find_free_port(BRIDGE_PORT + 1)
        BRIDGE_URL = f"http://127.0.0.1:{BRIDGE_PORT}/api/health"
        lifecycle(f"bridge port busy; switched to {BRIDGE_PORT}")
    if port_is_open(ADB_BRIDGE_PORT):
        ADB_BRIDGE_PORT = find_free_port(ADB_BRIDGE_PORT + 1)
        ADB_BRIDGE_URL = f"http://127.0.0.1:{ADB_BRIDGE_PORT}/health"
        lifecycle(f"adb bridge port busy; switched to {ADB_BRIDGE_PORT}")

    appium_pool_size = max(1, min(32, int(os.environ.get("BLUE_VIRAL_APPIUM_SERVER_POOL_SIZE", "10"))))
    max_device_slots = max(128, min(1000, int(os.environ.get("BLUE_VIRAL_ADB_MAX_DEVICES", "1000"))))
    original_appium_base = APPIUM_BASE_PORT
    APPIUM_BASE_PORT = find_free_port_block(APPIUM_BASE_PORT, appium_pool_size)
    if APPIUM_BASE_PORT != original_appium_base:
        lifecycle(f"appium port block busy; switched to {APPIUM_BASE_PORT}-{APPIUM_BASE_PORT + appium_pool_size - 1}")
    original_system_base = UI2_SYSTEM_PORT_BASE
    UI2_SYSTEM_PORT_BASE = find_free_port_block(UI2_SYSTEM_PORT_BASE, max_device_slots)
    if UI2_SYSTEM_PORT_BASE != original_system_base:
        lifecycle(f"uiautomator2 system port block busy; switched to {UI2_SYSTEM_PORT_BASE}-{UI2_SYSTEM_PORT_BASE + max_device_slots - 1}")
    original_mjpeg_base = UI2_MJPEG_PORT_BASE
    # Keep the two per-device ranges disjoint even when the system range had to move.
    mjpeg_preferred = max(UI2_MJPEG_PORT_BASE, UI2_SYSTEM_PORT_BASE + max_device_slots)
    UI2_MJPEG_PORT_BASE = find_free_port_block(mjpeg_preferred, max_device_slots)
    if UI2_MJPEG_PORT_BASE != original_mjpeg_base:
        lifecycle(f"uiautomator2 mjpeg port block busy; switched to {UI2_MJPEG_PORT_BASE}-{UI2_MJPEG_PORT_BASE + max_device_slots - 1}")

    env = configure_environment()
    node = root / "runtime" / "node.exe"
    vite = root / "node_modules" / "vite" / "bin" / "vite.js"
    wrangler = root / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    bridge = root / "bridge" / "server.mjs"
    adb_bridge = root / "bridge" / "adb-bridge.mjs"
    required = [
        node, vite, wrangler, bridge, adb_bridge, root / "dist", root / "drizzle",
        root / "platform-tools" / "adb.exe",
        root / "scrcpy" / "scrcpy.exe",
        root / "node_modules" / "webdriverio",
        root / "node_modules" / "appium" / "index.js",
        root / "appium-home" / "node_modules" / "appium-uiautomator2-driver",
    ]
    missing = [str(path) for path in required if not path.exists()]
    if missing:
        raise RuntimeError("Portable runtime is incomplete: " + ", ".join(missing))

    children: list[subprocess.Popen] = []
    app_process: subprocess.Popen | None = None
    bridge_process: subprocess.Popen | None = None
    adb_bridge_process: subprocess.Popen | None = None
    window: "webview.Window | None" = None
    log_dir = state / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = open(log_dir / "portable-runtime.log", "a", encoding="utf-8", buffering=1)

    def startup_sequence() -> None:
        nonlocal app_process, bridge_process, adb_bridge_process
        try:
            migration = subprocess.run(
                [
                    str(node),
                    str(wrangler),
                    "d1",
                    "migrations",
                    "apply",
                    "site-creator-d1",
                    "--local",
                    "--persist-to",
                    str(state / "database"),
                ],
                cwd=root,
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                check=False,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            if migration.returncode != 0:
                raise RuntimeError("Database migration failed; see portable-runtime.log")

            app_process = subprocess.Popen(
                [str(node), str(vite), "preview", "--host", "127.0.0.1", "--port", str(APP_PORT)],
                cwd=root,
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            children.append(app_process)

            bridge_process = subprocess.Popen(
                [str(node), str(bridge)],
                cwd=root,
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            children.append(bridge_process)

            adb_bridge_process = subprocess.Popen(
                [str(node), str(adb_bridge)],
                cwd=root,
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            children.append(adb_bridge_process)

            wait_until(lambda: json_health(f"{APP_URL}/api/health", "blue-viral"), children, 75, "Blue Viral app")
            wait_until(lambda: json_health(BRIDGE_URL, "blue-viral", INSTANCE_ID), children, 30, "Blue Viral Bridge")
            wait_until(lambda: json_health(ADB_BRIDGE_URL) and json_health(ADB_BRIDGE_URL, "blue-viral-adb", INSTANCE_ID), children, 30, "Blue Viral ADB Bridge")
            lifecycle("startup sequence complete")
            if window is not None:
                window.load_url(APP_URL)
        except Exception as exc:
            lifecycle(f"startup sequence failed: {exc}")
            if window is not None:
                error_html = (
                    "<!doctype html><html><body style=\"background:#0a1e33;color:#ff8080;"
                    "font-family:'Segoe UI',sans-serif;padding:24px\">"
                    f"<b>Blue Viral could not start</b><p>{str(exc)}</p>"
                    "<p>Log: portable-runtime.log</p></body></html>"
                )
                try:
                    window.load_html(error_html)
                except Exception:
                    pass

    try:
        if smoke_test:
            startup_sequence()
            lifecycle("smoke health checks passed")
            return 0

        # The window opens immediately with a tiny self-polling loading page (inline
        # HTML, no server needed); startup_sequence() runs concurrently on a background
        # thread (migration + spawning app/bridge), so the window's own cold start
        # overlaps with that work instead of waiting for it. The loading page hands off
        # to the real app itself the moment /api/health reports ready.
        window = webview.create_window(
            APP_NAME,
            html=loading_page_html(),
            width=1365,
            height=860,
            x=20,
            y=20,
        )
        icon_path = root / "Main Extension" / "icons" / "blue-viral.ico"
        webview.start(
            func=startup_sequence,
            gui="edgechromium",
            debug=False,
            icon=str(icon_path) if icon_path.is_file() else None,
        )
        return 0
    finally:
        lifecycle("cleanup adb bridge begin")
        terminate_tree(adb_bridge_process)
        lifecycle("cleanup bridge begin")
        terminate_tree(bridge_process)
        lifecycle("cleanup app begin")
        terminate_tree(app_process)
        lifecycle("cleanup log begin")
        log_file.close()
        lifecycle("launcher finished")


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        error_log = local_data_root() / "logs" / "portable-startup-error.log"
        error_log.parent.mkdir(parents=True, exist_ok=True)
        error_log.write_text(traceback.format_exc(), encoding="utf-8")
        if "--flow-adapter" in sys.argv[1:]:
            payload = json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False) + "\n"
            try:
                os.write(1, payload.encode("utf-8"))
            except OSError:
                pass
            raise SystemExit(1)
        message = f"Blue Viral could not start:\n{exc}\n\nLog: {error_log}"
        try:
            import ctypes

            ctypes.windll.user32.MessageBoxW(0, message, APP_NAME, 0x10)
        except Exception:
            print(message, file=sys.stderr)
        raise SystemExit(1)
