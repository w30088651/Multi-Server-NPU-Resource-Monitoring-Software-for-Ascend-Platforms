from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "deliverables" / "Compute-Dashboard-v2-Portable"
CSC = Path(r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe")
SOURCE = ROOT / "launcher" / "DashboardLauncher.cs"
OUTPUT = PACKAGE / "Dashboard.exe"

if not CSC.is_file():
    raise SystemExit(f"C# compiler not found: {CSC}")
subprocess.run([
    str(CSC), "/nologo", "/target:winexe", "/platform:anycpu", "/optimize+",
    "/codepage:65001", "/utf8output", "/out:" + str(OUTPUT),
    "/reference:System.dll", "/reference:System.Core.dll",
    "/reference:System.Drawing.dll", "/reference:System.Windows.Forms.dll",
    "/reference:System.Web.Extensions.dll",
    str(SOURCE),
], check=True)
shutil.copy2(OUTPUT, PACKAGE / "启动看板.exe")
obsolete_stop = PACKAGE / "关闭看板.exe"
if obsolete_stop.exists():
    obsolete_stop.unlink()
for name in ("Dashboard.exe", "启动看板.exe"):
    path = PACKAGE / name
    print(f"{name}: {path.stat().st_size} bytes")
