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
- MPLAB X, Code Composer Studio and STM32CubeMX/CubeIDE project importers that generate a ready-to-use VS Code cortex-debug setup (`.vscode/launch.json`, `tasks.json`, per-project OpenOCD configs)
- “Make pin configurator project”: the pin setup of an imported project (`.ioc`, MCC/init code, SysConfig, C2000 GPIO code) written as a pin_configurator project
- “Open in VS Code” with a readiness check of the cortex-debug fork and its four extensions, build + install of the local `.vsix` files (downloading their build dependencies when missing), then `code <folder>`
- “Scan and identify chips” (Session Setup): which chip is connected to each probe, read-only (no halt, no reset), and the interface + target filled in
- embeddyn Renode sessions for imported projects (`--renode`), a build task per project (MPLAB X XC16, CCS C2000, STM32 CMake/CubeIDE), and project buttons that say why OpenOCD did not start

## Crash page

For a Cortex-M that stopped in a fault handler: halts the core, reads the fault status registers, finds the registers
the processor saved (on the main or the process stack) and says in words what happened. It only reads. Cortex-M0, M0+
and M23 have no fault status registers; there it tells only where the core stopped.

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

`starter.bat` / `starter.sh` next to this README launch the same app with less ceremony: dependencies are installed (`npm ci`) and the project rebuilt (`npm run build`) only when missing or stale. `starter --check` verifies the setup without launching, `starter --browser` runs the bundled `dist-electron/server.mjs` on `OPENOCD_GUI_PORT` (default 4500) and opens the page in a browser, and `--rebuild` forces a rebuild.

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

## Project importers (VS Code setup generation)

The **Project** page imports firmware projects and generates a complete VS Code
debugging setup under `<workspace>/.vscode/`:

- `launch.json` — cortex-debug `launch` and `attach` configurations per project
- `tasks.json` — “Flash …” tasks that run plain OpenOCD `program` + verify
- `openocd/<name>-debug.cfg` / `<name>-program.cfg` (MPLAB X) or `<name>-target.cfg` (CCS, STM32)
- `renode/<name>.resc` (+ `<name>-img/*.bin` for dsPIC) — embeddyn Renode sessions, opt-in

### embeddyn Renode sessions (`--renode` / “Renode” checkbox)

Both importers can additionally generate a Renode-based debug session per
supported device — no probe required, firmware runs in the embeddyn Renode
build (`externals/renode/output/embeddyn-renode/renode` on Linux and macOS,
`renode.exe` on Windows; override with `EMBEDDYN_RENODE`):

- `renode/<name>.resc` — machine + platform description + firmware load +
  `machine StartGdbServer <port>` (ports start at 3334).
- A cortex-debug **attach** configuration (`servertype: "external"`,
  `gdbTarget: localhost:<port>`) merged into `launch.json`.
- A `Renode: <name>` task in `tasks.json` that starts headless Renode.

Device→platform/loader mapping reuses embeddyn's mcu_emu profiles
(`embeddyn/agents/mcu_emu/profiles/*.json`): TI parts load the ELF with
`cpu LoadTIProgram`, Cortex-M parts with `sysbus LoadELF`, and dsPIC33F parts
get their Intel HEX converted into `sysbus LoadBinary` bus images (the
generator parses the HEX itself — no Python needed at Renode time). Devices
without a profile produce a warning, not a failure.

### MPLAB X (`.X` projects)

Scans an MPLAB X workspace for `nbproject` configurations and makefiles, reads
the target device and build artifacts, and generates configs for the Microchip
RI4 (`mchp_ri4`) debug layer — dsPIC33FJ128MC802 is fully supported; other
devices produce warnings. Requires the PICkit 4 / ICD 4 debug pack firmware
under `~/.mchp_packs` (debug executive + scripts catalog are resolved
automatically) and a `pic30-elf-gdb` built via `tools/gdb-mcu/build.sh`.

### Code Composer Studio (`.cproject`/`.ccsproject`/`.ccxml`)

Scans a folder for Eclipse-style CCS projects (classic and Theia layouts),
reads the `.ccxml` target configuration (probe, device, transport, speed) and
the `.cproject` build configurations, classifies the device into an OpenOCD
target family, and generates the matching interface/target cfg:

- **ARM Cortex-M** (MSPM0, TMS570, Sitara, …): `targetCore: "cortex-m"`,
  `arm-none-eabi-gdb`, SWD/JTAG from the ccxml.
- **C2000/C28x** (TMS320F28xxx): `targetCore: "c2000"`, `c28x-elf-gdb`,
  JTAG with the C28x ICEPick reset workaround; flashing goes through a
  hex2000 `.out` → `.hex` conversion task when `hex2000.exe` is found.
- **MSP430 / unknown**: reported but not generated (no target cfgs ship here).

### STM32 (STM32CubeMX `.ioc`, STM32CubeIDE `.project`/`.cproject`)

Scans a folder for `.ioc` files and CubeIDE projects (a multi-core CubeIDE
sub-project inherits the `.ioc` of its parent). From the `.ioc` it reads
`Mcu.UserName`/`Mcu.Name`/`Mcu.Package`, every pin (signal, `GPIO_Label`,
mode, pull, speed, locked), `Mcu.IP*` and the `RCC.*` clock settings; from the
project the device (`target_mcu`), the startup file, the linker scripts and the
ELF/HEX under `Debug`, `Release` or `build`. It generates:

- `openocd/<name>-target.cfg` — `interface/stlink.cfg`, SWD,
  `target/stm32<series>x.cfg` (`stm32l0.cfg`, `stm32wbx.cfg`, … where the name
  differs), `reset_config srst_only srst_nogate`, and the probe chosen by
  `STLINK_SERIAL` (`adapter serial`), as in `examples/st/`.
- `launch.json` — cortex-debug launch (runs to `main`), attach, and attach to an
  OpenOCD already running on :3333. With an ST-LINK serial set, it goes into
  `openOCDPreConfigLaunchCommands` as `set STLINK_SERIAL …` (cortex-debug does
  not hand its `serialNumber` to OpenOCD). `svdFile` comes from `STM32_SVD_DIR`
  when that folder has the part's SVD.
- `tasks.json` — “Flash …”: `program <elf> verify reset exit`.

GDB is `arm-none-eabi-gdb` (`ARM_GDB_BIN`, else `ARM_GCC_BIN`, else the path).

### Pin configurator project (“Make pin configurator project”)

For every import kind the Project page scans the pin setup of the selected
projects and writes `pin_config.zpinproj` into the project folder, the
documented project format of pin_configurator (`version 1`, `board_id`,
`pin_states`, `periph_states`; the import details stay in
`tabs.project_import`). Sources:

| Kind | Read from |
|---|---|
| STM32 | the `.ioc` (pins, labels, modes, pulls, open drain, IPs, RCC) |
| MPLAB X | MCC/Melody `pin_manager.c/.h` (`TRIS`/`LAT`/`ODC`/`ANSEL`/`CNPU`, PPS `RPOR`/`RPINR`, `_SetHigh` labels), plain init code (bit and register writes, `AD1PCFG`), `#pragma config` / `_FOSC(...)`, drivers in use from MCC file names or registers |
| CCS | SysConfig `.syscfg` (MSPM0: GPIO names/direction/pulls, `$assign` pins and `ball.N`); C2000 without SysConfig: `GpioCtrlRegs` mux/dir/pull-up and `GPIO_setPinConfig` |

Each pin is shown as **exact** (the same function exists on that board pin),
**approximate** (kept as a GPIO or name, e.g. analog or oscillator pins, EXTI
lines, fixed pins of a dsPIC30F peripheral inferred from the driver in use) or
**unmatched**. The device and package are matched against pin_configurator's
boards (`stm32l476_lqfp64`, `lp_mspm0g3507`, `dspic33fj128mc802`, …); a device
or package it does not have is reported with what would be needed (a board
package for that part), and nothing is written. “Open pin configurator” starts
its web server (or uses `PIN_CONFIGURATOR_URL`); load the file with *Load
Project File*.

pin_configurator is found at `PIN_CONFIGURATOR_HOME` (default: the
`pin_configurator` checkout next to the openocd repository) and run with
`PIN_CONFIGURATOR_PYTHON` (default: its `.venv`, else `python3`). The board
data is read through `server/pinconfig_bridge.py`, which imports
pin_configurator's own modules; `check <file>` there loads a project file the
way pin_configurator does.

## Open in VS Code

The Project page's **Open in VS Code** panel opens `code <imported folder>`
after checking the five extensions the setup needs — only the forks from this
repository's `externals/` (publisher `xsession`) count:

| Extension | Source |
|---|---|
| `xsession.debug-tracker-vscode` | `externals/debug-tracker-vscode` |
| `xsession.memory-view` | `externals/memview` |
| `xsession.rtos-views` | `externals/rtos-views` |
| `xsession.peripheral-viewer` | `externals/peripheral-viewer` |
| `xsession.cortex-debug` | `externals/cortex-debug` |

For each it shows the source version and git commit, the newest local `.vsix`
(`<id>-<version>-<commit7>.vsix` with a `.vsix.json` sidecar), and what
`code --list-extensions --show-versions` and the extensions folder report.
Upstream `marus25.*` / `mcu-debug.*` builds are only listed: they never count
as installed, and the fork is installed next to them.

When one of the five is missing or older than the local build, **Open in VS
Code** builds and installs all five in dependency order, cortex-debug last
(`code --install-extension <vsix> --force`), logs every change as
`old -> new (commit)`, checks again and then opens VS Code. The checkbox turns
the automatic install off (also `OPENOCD_STUDIO_VSCODE_AUTO_INSTALL=0`).
A build first builds the shared `debug-tracker-vscode/lib`, downloads the
fork's build dependencies when its `node_modules` is missing (`npm ci`, or
yarn 1 for peripheral-viewer, through `npx yarn@1` when yarn is not
installed), runs its `vscode:prepublish` and packages it with `vsce`
(`npx @vscode/vsce` when vsce is not installed). Only Node.js (npm) has to be
there; when it is not, the panel says so and VS Code still opens.

## Which chip is on the probe

**Scan and identify chips** (Session Setup, *Detected programming interfaces*)
lists the USB probes and then asks each one which chip is connected, with one
short OpenOCD run per probe (`adapter serial` picks it). The run is read-only:
a `mem_ap` target (no core control), `reset_config none`, and only ID
registers are read: the SWD DPIDR, the CPUID, the ROM table's designer and
part, and then the device-ID register of that designer only (STM32
DBGMCU_IDCODE, Nordic FICR, TI MSPM0 DEVICEID, TI TM4C DID). JTAG-only probes
report the IDCODEs of the chain. When exactly one chip names one target
configuration, the interface, the target and (for probes sharing a USB ID) the
serial are filled in; otherwise every probe gets **Use <interface> + <target>**
buttons. PIC/dsPIC probes are not asked: reading their device ID needs ICSP
programming mode, which resets the chip. A probe held by a running OpenOCD
cannot be asked until that one is stopped.

| Variable | Meaning |
|---|---|
| `OPENOCD_STUDIO_CODE` | the `code` executable (default: the path, then the usual Linux/Windows/macOS install folders) |
| `OPENOCD_STUDIO_VSCODE_ARGS` | extra arguments for every `code` call |
| `OPENOCD_STUDIO_VSCODE_USER_DATA_DIR` | `--user-data-dir` (a separate VS Code profile, e.g. for tests) |
| `OPENOCD_STUDIO_VSCODE_EXTENSIONS_DIR` | `--extensions-dir` |
| `OPENOCD_STUDIO_VSCODE_AUTO_INSTALL` | `0` turns the automatic install off by default |
| `OPENOCD_STUDIO_VSIX_DIR` | where `.vsix` builds are kept (default `build/vscode-extensions`) |
| `OPENOCD_STUDIO_EXTENSIONS_SRC` | folder with the five extension sources (default `externals/`) |
| `OPENOCD_STUDIO_VSCE` | the `vsce` script (default: the extension's or the GUI's `node_modules`, the path, the npx cache) |
| `PIN_CONFIGURATOR_HOME`, `PIN_CONFIGURATOR_PYTHON`, `PIN_CONFIGURATOR_URL` | pin_configurator checkout, its Python, an already running instance |
| `STM32_SVD_DIR` | folder with ST's SVD files for the STM32 launch configurations |

Tests use a stand-in `code` script and throwaway folders, never the real VS
Code profile.

The MPLAB X and CCS importers can also be driven from the CLI:

```sh
npm run mplabx -- import <folder>
npm run mplabx -- generate <folder> [--tool pk4|icd4] [--project <name>]... [--dry-run] [--renode]
npm run ccs -- import <folder>
npm run ccs -- generate <folder> [--project <name>]... [--ccxml <file>] [--build-config <name>] [--dry-run] [--renode]
```

## Notes

- Command availability depends on the configured target, adapter, architecture, and OpenOCD build. The GUI surfaces command templates and reports OpenOCD's actual error output when a target does not support an operation.
- Paths used for images, dumps, SVD files, and the OpenOCD executable are interpreted on the machine running the bridge.
- For repository-local sessions, `.` as the working directory means the OpenOCD repository root.

## Choosing files and folders

Every field that takes a path has a **Browse…** button (`src/components/PathInput.tsx`): the OpenOCD executable and
working folder in Session Setup, the image file on the Flash and Memory pages, the dump file, the SVD file of
Peripherals, the MPLAB X / CCS project folder, and the NAND image, bitstream, SVF and XSVF files on the Advanced page. The panel under the field lists folders of the
computer the bridge runs on, so the chosen path is one OpenOCD can open, also when the page is shown in another
browser or framed by the embeddyn Lab.

- **↑** goes up, **⌂** to the home folder, **Drive** (Windows) to another drive; a click on a folder opens it, a
  click on a file takes it.
- A field that expects certain files (`.elf .hex .bin`, `.svd`, `.svf` ...) lists only those; **all files** shows
  every file.
- Relative paths start in the session's working folder (`.` is the OpenOCD tree for repository-local sessions).
- The dump file is a folder plus the name typed in the field (**Save here**); a folder field lists folders only
  (**Use this folder**).

![Browse beside the image field of the Flash page](docs/images/path-browse.png)

The listing travels over the bridge's WebSocket as a `listDir` message (`server/fileBrowser.ts`; at most 5,000
entries a folder, dot-files only when asked). `npm test` runs `tests/path-fields.test.ts`, which fails when a field
labelled as a file, folder, directory, executable or path is a bare `<input>` instead of a `PathInput`.

## Embedding and links

After `npm run build`, `node dist-electron/server.mjs` serves the page and the bridge on one port (`OPENOCD_GUI_PORT`, default 4500; `/api/health` answers). `OPENOCD_GUI_EMBED_ORIGINS` lists the origins that may show the page in a frame (none by default); `OPENOCD_GUI_PUBLIC` points at another built page folder. Links: `?target=`, `?interface=`, `?board=` (a `.cfg` name), `?page=`, `?ws=`, `?embed=1` (no brand block).
