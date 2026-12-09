#!/usr/bin/env python3
"""Start the OpenOCD F28069 server and GDB-compatible RSP proxy if needed."""
import os, socket, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
OPENOCD = Path(os.environ.get('C28X_OPENOCD')
               or ROOT / '.build' / 'cmake-native' / ('openocd.exe' if os.name == 'nt' else 'openocd'))
PROXY = ROOT / 'contrib' / 'c28x_c2prog_interop' / 'scripts' / 'c28x_gdb_rsp_proxy.py'
BUILD = ROOT / '.build'

def port_open(port):
    s = socket.socket(); s.settimeout(0.25)
    try: s.connect(('127.0.0.1', port)); return True
    except OSError: return False
    finally: s.close()

def detached(cmd, logname, env=None):
    flags = 0
    if os.name == 'nt':
        flags = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0) | getattr(subprocess, 'DETACHED_PROCESS', 0)
    log = open(BUILD / logname, 'ab')
    return subprocess.Popen(cmd, cwd=str(ROOT), stdout=log, stderr=subprocess.STDOUT,
                            creationflags=flags, env=env, close_fds=True)

def wait_port(port, timeout=8):
    end = time.time() + timeout
    while time.time() < end:
        if port_open(port): return True
        time.sleep(0.2)
    return False

def main():
    BUILD.mkdir(exist_ok=True)
    if not port_open(3333):
        if not OPENOCD.exists():
            print('missing OpenOCD executable:', OPENOCD, file=sys.stderr); return 2
        env = os.environ.copy()
        env['PATH'] = r'C:\msys64\mingw64\bin;' + env.get('PATH', '')
        cmd = [str(OPENOCD), '-s', 'tcl', '-f', 'board/ti/tms320f28069-xds100v2.cfg',
               '-c', 'init', '-c', 'halt 3000']
        detached(cmd, 'f28069-cortex-debug-server.log', env)
        if not wait_port(3333):
            print('OpenOCD did not open port 3333; see .build/f28069-cortex-debug-server.log', file=sys.stderr); return 3
    if not port_open(3334):
        cmd = [sys.executable, str(PROXY), '--listen', '127.0.0.1:3334', '--upstream', '127.0.0.1:3333']
        detached(cmd, 'c28x-gdb-rsp-proxy.log')
        if not wait_port(3334):
            print('RSP proxy did not open port 3334; see .build/c28x-gdb-rsp-proxy.log', file=sys.stderr); return 4
    print('F28069 debug servers ready: OpenOCD 3333, compatibility proxy 3334')
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
