#!/bin/sh
# Linux/macOS launcher for cortex_debug_openocd_wrapper.py: use this file as
# Cortex-Debug's "serverpath" (the .py has CRLF line endings, so its own
# shebang line does not work on POSIX systems).
exec python3 "$(dirname "$0")/cortex_debug_openocd_wrapper.py" "$@"
