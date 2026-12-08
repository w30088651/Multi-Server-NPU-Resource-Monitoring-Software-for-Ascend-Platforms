from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
archive = ROOT / "deliverables" / "Compute-Dashboard-v2-Windows-Portable.zip"
verify_root = Path(tempfile.mkdtemp(prefix=".dashboard-zip-verify-", dir=ROOT / "deliverables"))
try:
    with ZipFile(archive) as source:
        source.extractall(verify_root)
    package = verify_root / "Compute-Dashboard-v2-Portable"
    subprocess.run([sys.executable, str(ROOT / "launcher" / "validate_launcher.py"), str(package)], check=True)
    print("Distribution ZIP startup and shutdown verification: PASS")
finally:
    shutil.rmtree(verify_root, ignore_errors=True)
