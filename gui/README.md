# OpenOCD Studio

OpenOCD Studio is a professional TypeScript/React control surface for OpenOCD. It is designed as a local debugging workstation rather than a simple command terminal: the frontend exposes structured workflows for the major OpenOCD subsystems, while a local TypeScript bridge provides TCP access to the OpenOCD Tcl server, process management, repository configuration discovery, file loading, and diagnostics streaming.

## Feature coverage

- Session setup with board, interface+target, or custom script composition, including an explicit `-s` script search path for repository-local builds
- Automatic discovery of `tcl/interface`, `tcl/target`, and `tcl/board` configuration files
- OpenOCD process launch/stop, command-line preview, stdout/stderr streaming, and version detection
- Direct Tcl console with command history and a grouped command template library
- Target inventory, selection, polling, reset/examine helpers, and target event installation
- Run control, reset control, adapter speed, GDB/server endpoint helpers, breakpoints, and watchpoints
- Memory read/write for bytes, halfwords, and words, including physical-memory variants
- Image load, verify, and memory dump workflows
- Architectural register inspection, filtering, decoding, and editing
- NOR flash bank inventory, probing, erase, protection, image programming, and verification
- RTT setup, channel inspection, polling, TCP streaming, semihosting, and trace command helpers
- CMSIS-SVD peripheral/register/field explorer with live memory reads
- NAND flash, RTOS awareness, PLD bitstream loading, and SVF/XSVF boundary-scan playback
- Filterable/exportable diagnostics log and persistent user settings

## Architecture

```text
React frontend (Vite, TypeScript)
        │ WebSocket JSON protocol
        ▼
Local bridge (Node.js, TypeScript)
        ├─ spawn/stop openocd and stream process output
        ├─ scan repository Tcl configuration files
        ├─ read local SVD files for the peripheral explorer
        └─ TCP client for the OpenOCD Tcl service (default port 6666)
```

The bridge listens only on `127.0.0.1` because it can launch local processes and read local files. Browser WebSocket origins are restricted to loopback frontends. Do not expose it to untrusted networks.

## Run

```sh
npm install
npm run dev
```

Open the printed Vite URL, normally <http://127.0.0.1:5173>. The development command starts both:

- the local bridge on `127.0.0.1:4500`
- the web UI on `127.0.0.1:5173`

Set `OPENOCD_GUI_PORT` to change the bridge port.

## Production build

```sh
npm run build
npm run preview
```

The built frontend is static, but the TypeScript bridge must still run locally for real OpenOCD connectivity:

```sh
npm start
```

## Notes

- Command availability depends on the configured target, adapter, architecture, and OpenOCD build. The GUI surfaces command templates and reports OpenOCD's actual error output when a target does not support an operation.
- Paths used for images, dumps, SVD files, and the OpenOCD executable are interpreted on the machine running the bridge.
- For repository-local sessions, `.` as the working directory means the OpenOCD repository root.
