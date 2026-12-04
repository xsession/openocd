#!/usr/bin/env python3
"""Apply MinGW compatibility fixes to the pinned Jim Tcl submodule."""
from pathlib import Path
import sys

if len(sys.argv) != 2:
    raise SystemExit("usage: patch-jimtcl-mingw-aio.py <jimtcl-dir>")

jimtcl_dir = Path(sys.argv[1])
path = jimtcl_dir / "jim-aio.c"
text = path.read_text(encoding="utf-8")

old_variants = (
    "#elif defined (__MINGW32__)\n/* currently mingw32 doesn't support sockets, but has pipe, fdopen */\n#endif",
    "#elif defined(__MINGW32__)\n/* currently mingw32 doesn't support sockets, but has pipe, fdopen */\n#endif",
)
replacement = """#elif defined(__MINGW32__)
/* MinGW provides BSD-style socket APIs through WinSock2. */
#include <winsock2.h>
#include <ws2tcpip.h>
#ifndef SHUT_RD
#define SHUT_RD SD_RECEIVE
#endif
#ifndef SHUT_WR
#define SHUT_WR SD_SEND
#endif
#define HAVE_SOCKETS
#endif"""

if replacement not in text:
    for old in old_variants:
        if old in text:
            text = text.replace(old, replacement, 1)
            print(f"Patched Jim Tcl MinGW AIO support in {path}")
            break
    else:
        raise SystemExit(f"ERROR: expected MinGW socket block not found in {path}")
else:
    print(f"Jim Tcl MinGW AIO patch already present in {path}")

path.write_text(text, encoding="utf-8", newline="\n")

# The Docker build intentionally fetches the pinned Jim Tcl submodule because
# the externals directory is excluded from the build context. Apply the small
# Windows compatibility shims here as well as in the source tree.
win32_path = jimtcl_dir / "jim-win32compat.c"
win32_text = win32_path.read_text(encoding="utf-8")
signal_shim = """/* MinGW builds use the full exec implementation, which references the POSIX
 * signal helper API even though Windows process status does not use POSIX
 * signal semantics. The signal extension itself is not built on Windows. */
const char *Jim_SignalId(int sig)
{
    JIM_NOTUSED(sig);
    return "unknown signal";
}

void Jim_SignalSetIgnored(jim_wide mask)
{
    JIM_NOTUSED(mask);
}

"""
if "const char *Jim_SignalId(int sig)" not in win32_text:
    anchor = "#endif\n\n#ifdef _MSC_VER\n"
    if anchor not in win32_text:
        raise SystemExit(f"ERROR: expected Win32 compatibility insertion point not found in {win32_path}")
    win32_text = win32_text.replace(anchor, "#endif\n\n" + signal_shim + "#ifdef _MSC_VER\n", 1)
    win32_path.write_text(win32_text, encoding="utf-8", newline="\n")
    print(f"Patched Jim Tcl MinGW signal compatibility in {win32_path}")
else:
    print(f"Jim Tcl MinGW signal compatibility already present in {win32_path}")
