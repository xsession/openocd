# OpenOCD Studio

OpenOCD Studio is a professional TypeScript/React control surface for OpenOCD. It is designed as a local debugging workstation rather than a simple command terminal: the frontend exposes structured workflows for the major OpenOCD subsystems, while a local TypeScript bridge provides TCP access to the OpenOCD Tcl server, process management, repository configuration discovery, file loading, and diagnostics streaming.

## First session

The Overview lists three steps and marks the next one: choose the probe and the target, start
OpenOCD, connect to its Tcl service. Session Setup shows the probes on the USB bus with the strings
and serial numbers they report (read from sysfs on Linux). When several probes share one USB ID
(the FT2232 of a Basys 3 and of a Tang Nano both are 0403:6010), its Use button also adds
`adapter serial` and the product name that probe reports, so the interface file cannot pick another
board or reject this one for its name. FPGA and CPLD configurations (`cpld/`, `fpga/`) are offered as
targets. Launch says what is missing instead of starting a command that cannot work, and the last
`Error:` line of a stopped OpenOCD is shown next to it. A session without a CPU shows its JTAG chain
on the Overview, and the run-control buttons are off.

## Feature coverage

- Session setup with board, interface+target, or custom script composition, including an explicit `-s` script search path for repository-local builds
- Automatic discovery of `tcl/interface`, `tcl/target`, and `tcl/board` configuration files
- USB programmer/debug-probe detection with suggested interface configurations and one-click session selection
- OpenOCD process launch/restart/stop, command-line preview, stdout/stderr streaming, and version detection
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
- Exact process/Tcl command auditing (`PROCESS TX`, `TCL TX`, and responses) in the filterable/exportable diagnostics log
- Persistent user settings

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

`npm run build` performs TypeScript validation, builds the web frontend into `dist/`, and bundles the Electron main process plus bridge into `dist-electron/`.

## Electron desktop app

Development mode starts Vite and Electron together:

```sh
npm run electron:dev
```

Production mode uses the compiled frontend and an embedded automatically selected loopback bridge port:

```sh
npm run electron
```

The Electron main process starts the bridge as a child process, injects its dynamic WebSocket URL into the renderer, and terminates the bridge when the application exits. The browser-oriented settings storage intentionally keeps the default bridge URL instead of persisting this temporary desktop port.

### Package the desktop app

```sh
npm run pack
```

This creates an unpacked Windows application in `release/win-unpacked`, which is useful for fast validation.

To create distribution artifacts:

```sh
npm run dist:win
```

This currently produces a portable Windows executable in `release/` using electron-builder. The OpenOCD `tcl/` directory is included as an application resource so configuration discovery remains available when the app is run outside the repository checkout.

If Electron is launched from an environment where `ELECTRON_RUN_AS_NODE` is set globally, the provided launcher scripts remove that variable so the desktop runtime starts correctly.

## Notes

- Command availability depends on the configured target, adapter, architecture, and OpenOCD build. The GUI surfaces command templates and reports OpenOCD's actual error output when a target does not support an operation.
- Paths used for images, dumps, SVD files, and the OpenOCD executable are interpreted on the machine running the bridge.
- For repository-local sessions, `.` as the working directory means the OpenOCD repository root.

## Embedding and links

After `npm run build`, `node dist-electron/server.mjs` serves the page and the bridge on one port (`OPENOCD_GUI_PORT`, default 4500; `/api/health` answers). `OPENOCD_GUI_EMBED_ORIGINS` lists the origins that may show the page in a frame (none by default); `OPENOCD_GUI_PUBLIC` points at another built page folder. Links: `?target=`, `?interface=`, `?board=` (a `.cfg` name), `?page=`, `?ws=`, `?embed=1` (no brand block).
