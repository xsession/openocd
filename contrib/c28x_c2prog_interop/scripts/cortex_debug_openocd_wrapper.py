#!/usr/bin/env python3
"""Cortex-Debug OpenOCD wrapper for the C28x compatibility proxy.

Cortex-Debug launches this script instead of OpenOCD.  The script starts real
OpenOCD on a private upstream GDB port, embeds the GDB-shaped C28x RSP proxy
on the port Cortex-Debug allocated, rewrites the readiness output, and copies
the F28069 SVD into the workspace.
"""
import ctypes
import importlib.util
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[3]
OPENOCD = Path(os.environ.get('C28X_OPENOCD')
               or ROOT / '.build' / 'cmake-native' / ('openocd.exe' if os.name == 'nt' else 'openocd'))
PROXY = ROOT / 'contrib' / 'c28x_c2prog_interop' / 'scripts' / 'c28x_gdb_rsp_proxy.py'
SVD = ROOT / 'svd' / 'ti' / 'tms320f28069.svd'


def log(msg):
    print('Info : c28x-cortex-wrapper: ' + msg, flush=True)


def strip_wrapper_args(args):
    out = []
    workspace = None
    i = 0
    while i < len(args):
        if args[i] == '--workspace' and i + 1 < len(args):
            workspace = args[i + 1]
            i += 2
        elif args[i] == '--profile' and i + 1 < len(args):
            os.environ['C28X_GDB_PROFILE'] = args[i + 1]
            i += 2
        else:
            out.append(args[i])
            i += 1
    return out, workspace


def parse_c_port(args, name, default):
    needle = name + ' '
    for i in range(len(args) - 1):
        if args[i] == '-c' and args[i + 1].startswith(needle):
            try:
                return int(args[i + 1][len(needle):].split()[0]), i + 1
            except ValueError:
                pass
    return default, -1


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_port(port, timeout=8):
    end = time.time() + timeout
    while time.time() < end:
        try:
            s = socket.create_connection(('127.0.0.1', port), timeout=0.25)
            s.close()
            return True
        except OSError:
            time.sleep(0.1)
    return False


def copy_svd(workspace):
    if not workspace or not SVD.exists():
        return
    dest_dir = Path(workspace) / '.vscode'
    try:
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = dest_dir / 'tms320f28069.svd'
        if not dest.exists() or dest.read_bytes() != SVD.read_bytes():
            shutil.copyfile(SVD, dest)
            log('installed SVD ' + str(dest))
    except OSError as e:
        log('warning: could not install SVD: ' + str(e))


class KillOnCloseJob:
    """Best-effort Windows job object so a terminated wrapper kills OpenOCD."""
    def __init__(self):
        self.handle = None
        if os.name != 'nt':
            return
        try:
            class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
                _fields_ = [
                    ('PerProcessUserTimeLimit', ctypes.c_int64),
                    ('PerJobUserTimeLimit', ctypes.c_int64),
                    ('LimitFlags', ctypes.c_uint32),
                    ('MinimumWorkingSetSize', ctypes.c_size_t),
                    ('MaximumWorkingSetSize', ctypes.c_size_t),
                    ('ActiveProcessLimit', ctypes.c_uint32),
                    ('Affinity', ctypes.c_size_t),
                    ('PriorityClass', ctypes.c_uint32),
                    ('SchedulingClass', ctypes.c_uint32),
                ]
            class IO_COUNTERS(ctypes.Structure):
                _fields_ = [(x, ctypes.c_uint64) for x in (
                    'ReadOperationCount', 'WriteOperationCount', 'OtherOperationCount',
                    'ReadTransferCount', 'WriteTransferCount', 'OtherTransferCount')]
            class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
                _fields_ = [
                    ('BasicLimitInformation', JOBOBJECT_BASIC_LIMIT_INFORMATION),
                    ('IoInfo', IO_COUNTERS),
                    ('ProcessMemoryLimit', ctypes.c_size_t),
                    ('JobMemoryLimit', ctypes.c_size_t),
                    ('PeakProcessMemoryUsed', ctypes.c_size_t),
                    ('PeakJobMemoryUsed', ctypes.c_size_t),
                ]
            k32 = ctypes.windll.kernel32
            job = k32.CreateJobObjectW(None, None)
            if not job:
                return
            info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
                k32.CloseHandle(job)
                return
            self.handle = job
            self.k32 = k32
        except Exception:
            self.handle = None

    def assign(self, popen):
        if not self.handle:
            return
        try:
            self.k32.AssignProcessToJobObject(self.handle, int(popen._handle))
        except Exception:
            pass


def die_with_parent():
    """Linux counterpart of the Windows kill-on-close job: OpenOCD gets
    SIGTERM when the wrapper dies, even if the wrapper is killed outright."""
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl(1, 15)  # PR_SET_PDEATHSIG, SIGTERM
    except Exception:
        pass


def load_proxy(listen_port, upstream_port):
    spec = importlib.util.spec_from_file_location('c28x_gdb_rsp_proxy', PROXY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    srv = mod.Server(('127.0.0.1', listen_port), mod.Handler)
    srv.uh = '127.0.0.1'
    srv.up = upstream_port
    srv.verbose = False
    # riscv32 (default) or i386.  gdb-multiarch steps RISC-V by decoding the
    # instruction itself (software single-step), which cannot work on C28x
    # code; i386 makes GDB send real step requests.
    mod.PROFILE = os.environ.get('C28X_GDB_PROFILE', mod.PROFILE)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv


def forward_output(proc, upstream_port):
    for raw in proc.stdout:
        try:
            line = raw.decode(errors='replace').rstrip()
        except Exception:
            continue
        # Do not expose the private upstream OpenOCD GDB port to Cortex-Debug.
        if 'Listening on port' in line and 'for gdb connections' in line:
            continue
        if line:
            print(line, flush=True)


def main():
    args, workspace = strip_wrapper_args(sys.argv[1:])
    gdb_port, gdb_index = parse_c_port(args, 'gdb_port', 3333)
    upstream_port = free_port()
    if gdb_index >= 0:
        parts = args[gdb_index].split()
        parts[-1] = str(upstream_port)
        args[gdb_index] = ' '.join(parts)
    else:
        args = ['-c', 'gdb_port ' + str(upstream_port)] + args

    workspace = workspace or os.getcwd()
    copy_svd(workspace)
    if not OPENOCD.exists():
        print('Error: c28x-cortex-wrapper: missing ' + str(OPENOCD), flush=True)
        return 2

    env = os.environ.copy()
    if os.name == 'nt':
        env['PATH'] = r'C:\msys64\mingw64\bin;' + env.get('PATH', '')
    cmd = [str(OPENOCD), '-s', str(ROOT / 'tcl')] + args
    log('starting OpenOCD upstream gdb port ' + str(upstream_port))
    proc = subprocess.Popen(cmd, cwd=str(ROOT), env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, bufsize=0,
                            preexec_fn=die_with_parent if sys.platform.startswith('linux') else None)
    job = KillOnCloseJob()
    job.assign(proc)
    threading.Thread(target=forward_output, args=(proc, upstream_port), daemon=True).start()

    try:
        proxy = load_proxy(gdb_port, upstream_port)
    except OSError as e:
        log('error: could not listen on Cortex-Debug gdb port ' + str(gdb_port) + ': ' + str(e))
        proc.terminate()
        return 4

    # Cortex-Debug has a fixed 10 second server-start timeout. Advertise the
    # proxy as soon as it is bound; the proxy itself waits/retries until the
    # private upstream OpenOCD GDB port appears. This avoids probing either
    # listener with dummy TCP connections and makes slow JTAG initialization
    # look like a normal GDB connect wait instead of a server-launch timeout.
    print('Info : Listening on port ' + str(gdb_port) + ' for gdb connections', flush=True)
    log('ready; SVD automation workspace=' + str(workspace or 'unspecified'))

    try:
        while proc.poll() is None:
            time.sleep(0.5)
        return proc.returncode or 0
    except KeyboardInterrupt:
        return 0
    finally:
        try:
            proxy.shutdown()
            proxy.server_close()
        except Exception:
            pass
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:

                    pass


if __name__ == '__main__':
    raise SystemExit(main())
