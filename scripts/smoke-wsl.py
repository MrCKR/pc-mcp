"""Run a trusted Linux release or unit test binary in a throwaway WSL directory."""
import argparse
import hashlib
import io
from pathlib import Path
import subprocess
import tarfile

parser = argparse.ArgumentParser()
parser.add_argument('distro')
parser.add_argument('binary', type=Path)
parser.add_argument('--unit', action='store_true')
parser.add_argument('--transfer', action='store_true')
parser.add_argument('--readiness', action='store_true')
parser.add_argument('--remote-control', action='store_true')
args = parser.parse_args()
binary = args.binary.read_bytes()
if binary[:4] != b'\x7fELF':
    parser.error('Expected a Linux ELF binary')
payload = io.BytesIO()
with tarfile.open(mode='w', fileobj=payload, format=tarfile.GNU_FORMAT) as archive:
    archive.add(args.binary, arcname='pc-mcp')
    archive.add(Path(__file__).resolve().parents[1] / 'test' / 'native-smoke.py', arcname='smoke.py')
    if args.transfer or args.readiness or args.remote_control:
        root=Path(__file__).resolve().parents[1]
        support = ['test/native-smoke.py']
        if args.transfer:
            support.extend(['test/transfer-smoke.py', 'scripts/transfer.py'])
        if args.readiness:
            support.append('test/public-ready.py')
        if args.remote_control:
            support.append('test/remote-control.py')
        for name in support:
            archive.add(root/name,arcname=name)
script = '''set -eu
d=$(mktemp -d /tmp/pc-mcp-smoke.XXXXXXXX)
case "$d" in /tmp/pc-mcp-smoke.????????) ;; *) exit 99;; esac
cd "$d"
trap 'cd /; rm -rf -- "$d"' EXIT
tar -xf -
echo "%s  pc-mcp" | sha256sum -c -
chmod 700 pc-mcp
export HOME="$d" PC_MCP_DATA_DIR="$d/user" TMPDIR="$d" SHELL=/bin/sh
''' % hashlib.sha256(binary).hexdigest()
script += ('timeout 90 ./pc-mcp --test-threads=2' if args.unit else
           './pc-mcp --version; timeout 90 python3 -I -B smoke.py ./pc-mcp')
if args.transfer and not args.unit:
    script += '\ntimeout 90 python3 -I -B test/transfer-smoke.py ./pc-mcp --large'
if args.readiness and not args.unit:
    script += '\ntimeout 45 python3 -I -B test/public-ready.py ./pc-mcp'
if args.remote_control and not args.unit:
    script += '\ntimeout 45 python3 -I -B test/remote-control.py ./pc-mcp'
process = subprocess.run(['wsl.exe', '-d', args.distro, '--exec', '/bin/sh', '-c', script],
                         input=payload.getvalue(), timeout=115)
raise SystemExit(process.returncode)
