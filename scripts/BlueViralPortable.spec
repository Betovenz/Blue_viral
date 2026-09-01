import os
from pathlib import Path

from PyInstaller.utils.hooks import collect_all


project_root = Path(os.environ["BLUE_VIRAL_PROJECT_ROOT"]).resolve()
launcher = project_root / "scripts" / "portable_launcher.py"

httpx_datas, httpx_binaries, httpx_hiddenimports = collect_all("httpx")
httpcore_datas, httpcore_binaries, httpcore_hiddenimports = collect_all("httpcore")
webview_datas, webview_binaries, webview_hiddenimports = collect_all("webview")
pythonnet_datas, pythonnet_binaries, pythonnet_hiddenimports = collect_all("pythonnet")
clrloader_datas, clrloader_binaries, clrloader_hiddenimports = collect_all("clr_loader")

a = Analysis(
    [str(launcher)],
    pathex=[str(project_root)],
    binaries=httpx_binaries + httpcore_binaries + webview_binaries + pythonnet_binaries + clrloader_binaries,
    datas=httpx_datas + httpcore_datas + webview_datas + pythonnet_datas + clrloader_datas,
    hiddenimports=httpx_hiddenimports + httpcore_hiddenimports + webview_hiddenimports + pythonnet_hiddenimports + clrloader_hiddenimports + [
        "webview.platforms.edgechromium",
        "webview.platforms.winforms",
        "clr",
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=1,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="Blue Viral",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=[str(project_root / "Main Extension" / "icons" / "blue-viral-128.png")],
    version=str(project_root / "scripts" / "blue-viral-version.txt"),
)
