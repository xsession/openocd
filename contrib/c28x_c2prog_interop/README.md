# C28x / C2Prog interoperability project

This directory is an editable reverse-engineering and validation workspace for
making OpenOCD's C28x backend interoperate with CodeSkin C2Prog's `c2p-gdb`
client and, where useful, with the GDB remote serial protocol (RSP) behavior of
`c2p-gdb-server`.

The immediate target is the TMS320F28069 on an XDS100v2, but the protocol facts
here apply to most classic C28x parts.

## Provenance and redistribution boundary

C2Prog is proprietary CodeSkin software.  The extracted installer, shared Lua
recipes, manual text, target definitions, flash kernels, DLLs, and executables
are **not** copied into this repository.  The material in this directory is an
independently written interoperability description based on documented behavior
and observed RSP traffic.  Do not upstream extracted C2Prog assets.

Local extraction/test artifacts used during this work are under `.build/` and
are intentionally not part of the editable project:

- `.build/c2prog_win/` - extracted Windows C2Prog 2.5.2 tree
- `.build/c2prog_extract/` - extracted Linux package tree
- `.build/c2p-*` - captured client/server test output
- `.build/*tap*.log` - raw RSP proxy logs

## Current validation status

Validated against the live TMS320F28069/XDS100v2 hardware through OpenOCD:

- `c2p-gdb` connects to OpenOCD's RSP server on port 3333.
- Register reads and writes work, including PC, RPC, ACC, SP, and XAR registers.
- C28x word-addressed memory reads and writes work in byte-stream RSP packets.
- Long memory reads preserve word order.
- `gdb.run_to()` works using a software ESTOP0 breakpoint in RAM.
- `gdb.step()` advances the C28x PC correctly.
- The RAM test restores memory and registers afterward.
- `gdb.status()` works when OpenOCD provides the `status-json` monitor command.
- Hardware breakpoints through `Z1` halt at the requested C28x word address and
  return `T05`.
- Write/read watchpoints through `Z2`/`Z3` return `T05watch:...;` and
  `T05rwatch:...;` stop replies.
- The shipped `status_28x.lua` recipe runs against live OpenOCD: it identifies
  the F2806x family, reads PARTID/CLASSID/REVID, and reports the CSM lock
  state.  OpenOCD reports the configuration as `28069,67,66_JTAG`.

Validated against C2Prog's built-in simulator (`sim`):

- The reference server target XML is `tms320c28xx` with 20 GDB registers.
- PC and RPC are architectural 24-bit values transferred as 32-bit registers.
- The reference server exposes a memory map for F28069 flash.
- The reference server uses legacy `c`/`s`; it does not advertise `vCont`.
- `run_to` is implemented by the client as `Z0`, `c`, `z0`; Ctrl-C interrupts
  an outstanding continue.
- Watchpoints use standard `Z2`/`z2` packets for write watchpoints.

## Experimental Cortex-Debug compatibility shim

`scripts/c28x_gdb_rsp_proxy.py` is an experimental RSP proxy that presents a
small RV32-shaped register model to stock `gdb-multiarch` while forwarding the
real operations to OpenOCD's C28x server.  It exists only because mainstream
GDB has no TMS320C28x architecture support and cannot consume TI COFF `.out`
files.  RV32 is the default compatibility shape because it avoids ARM's
odd-address Thumb-bit problem and is less fragile than i386 prologue analysis
when GDB reads foreign C28x instruction bytes.

The shim supports run control, memory, register access, monitor flash commands,
and hardware breakpoints.  Software breakpoint requests are rewritten to
hardware breakpoint requests because flash cannot be patched.  Only the two
classic analysis units exist.  `start_cortex_debug_servers.py` starts OpenOCD
and the proxy when needed for the manual/external setup.

### TI COFF `.out` symbols, DWARF, and source breakpoints

Although mainstream GDB cannot read TI C28x COFF directly, linked TI `.out`
files often contain standard DWARF sections.  Use
`scripts/c28x_coff_to_gdb_debug_elf.py` to transplant those sections and the
linker symbols into a synthetic RV32 ELF accepted by `gdb-multiarch` and
Cortex-Debug:

```sh
python contrib/c28x_c2prog_interop/scripts/c28x_coff_to_gdb_debug_elf.py   path/to/bootloader.out   path/to/bootloader_riscv32_dwarf.elf
```

`--elf-arch arm` and `--elf-arch i386` remain available for experiments, but
RV32 is the validated default.  `.debug_frame` is omitted by default because
C28x frame register numbers do not map to the compatibility architecture; pass
`--include-frame` only for experiments.

This is real file/line breakpoint support, not just symbols.  The validated
F28069 bootloader flow stopped exactly at `START`/`boot28.asm:187`, then at
`main`/`bl/bl/src/main.c:69` on live hardware.  Cortex-Debug's debug adapter
also received the source stop and returned a stack frame naming the original
`main.c` path.  Memory-mapped variables, global/static data, types, and line
tables are the most dependable parts.

Important limitations remain:

- disassembly is RV32 nonsense, not C28x instructions;
- stack unwinding is generally meaningless because C28x and RV32 call/frame
  conventions differ;
- DWARF register/location expressions do not describe the RV32 compatibility
  registers, so some variable values can be wrong or unavailable;
- set `set print frame-arguments none` in the GDB init file.  Without this,
  implicit frame-argument evaluation in some runtime-library frames can make
  `gdb-multiarch` exit while decoding foreign C28x DWARF locations;
- stepping is instruction-level run control through the proxy, not reliable
  C28x source-statement stepping.

### Managed Cortex-Debug OpenOCD mode

`scripts/cortex_debug_openocd_wrapper.exe` lets Cortex-Debug use its normal
`servertype: "openocd"` flow while still inserting the RV32 compatibility
proxy.  Cortex-Debug launches the wrapper with its allocated `gdb_port`; the
wrapper starts the real OpenOCD on a private upstream port, embeds the proxy on
Cortex-Debug's port, forwards OpenOCD output, and copies
`svd/ti/tms320f28069.svd` into `<workspace>/.vscode/tms320f28069.svd`.

A launch configuration uses this shape:

```json
{
  "servertype": "openocd",
  "targetCore": "c2000",
  "serverpath": "E:/GIT/openocd/contrib/c28x_c2prog_interop/scripts/cortex_debug_openocd_wrapper.exe",
  "configFiles": ["board/ti/tms320f28069-xds100v2.cfg"],
  "searchDir": ["E:/GIT/openocd/tcl"],
  "serverArgs": ["--workspace", "${workspaceFolder}"],
  "openOCDLaunchCommands": ["init", "halt 3000"],
  "memoryAddressUnitBytes": 1,
  "svdFile": "${workspaceFolder}/.vscode/tms320f28069.svd"
}
```

On Linux use `scripts/cortex_debug_openocd_wrapper.sh` as `serverpath`, with `C28X_OPENOCD`
naming the OpenOCD binary (default `.build/cmake-native/openocd`).  With a
native `c28x-elf` GDB, convert the COFF with `scripts/c28x_coff_to_elf.py`
(byte addresses, scaled DWARF, call-frame info) and use `--profile c28x`; see
"Native C28x GDB" in `docs/targets/ti_c2000_support.md`:

```sh
C2000_CGT=/path/to/ti-cgt-c2000_22.6.1.LTS \
  python3 scripts/c28x_coff_to_elf.py app.out app_c28x.elf
```

```json
{
  "servertype": "openocd",
  "targetCore": "c2000",
  "gdbPath": "/path/to/c28x-elf-gdb",
  "executable": "${workspaceFolder}/build/app_c28x.elf",
  "serverpath": "/path/to/openocd/contrib/c28x_c2prog_interop/scripts/cortex_debug_openocd_wrapper.sh",
  "serverArgs": ["--workspace", "${workspaceFolder}", "--profile", "c28x"],
  "searchDir": ["/path/to/openocd/tcl"],
  "configFiles": ["board/ti/launchxl-f28069m-xds100v2.cfg"],
  "overrideLaunchCommands": ["monitor reset halt"],
  "postLaunchCommands": ["set print frame-arguments none"],
  "memoryAddressUnitBytes": 1,
  "svdFile": "${workspaceFolder}/.vscode/tms320f28069.svd",
  "runToEntryPoint": "main"
}
```

To flash on launch, use `"monitor reset halt"`,
`"monitor c28x f28069_program_sci8 <image.sci8.txt>"`, `"monitor reset halt"` and add `"preLaunchCommands": ["set remotetimeout 60"]`
(programming takes about 10 s).

The same ELF and GDB debug the firmware in Renode: use `"servertype":
"external"` and `"gdbTarget": "localhost:<renode gdb port>"` instead of the
OpenOCD fields.  With gdb-multiarch, the older `c28x_coff_to_gdb_debug_elf.py`
`--elf-arch i386` and `--profile i386` pair still works for breakpoints and
stepping, but not for 32-bit values, unwinding or disassembly.

The wrapper executable is a small process supervisor for the Python script.
Keeping both in a kill-on-close job prevents orphaned OpenOCD/proxy processes
when VS Code stops the debug session.  Its editable source is
`scripts/cortex_debug_openocd_wrapper_launcher.c`; rebuild it on Windows with
clang, for example:

```sh
"C:/Program Files/LLVM/bin/clang.exe" --target=x86_64-pc-windows-msvc   contrib/c28x_c2prog_interop/scripts/cortex_debug_openocd_wrapper_launcher.c   -o contrib/c28x_c2prog_interop/scripts/cortex_debug_openocd_wrapper.exe
```

The managed mode was validated through Cortex-Debug's debug adapter: it
launched the wrapper, connected `gdb-multiarch` to the allocated proxy port,
programmed/attached, continued, and stopped at the `main.c` source breakpoint
on real hardware.  No manual OpenOCD/proxy pre-launch task is required for this
configuration.

## Layout

- `rsp_c28x_notes.md` - detailed protocol findings and OpenOCD integration map
- `scripts/c2p_live_test.lua` - non-destructive live RAM/run-control test
- `scripts/rsp_tap_proxy.py` - TCP RSP tap proxy for packet captures
- `scripts/dump_rsp_reference.py` - dump qSupported/XML/memory-map/status
- `scripts/query_statusjson.py` - decode `monitor status-json` output
- `scripts/native_vflash_test.py` - memory-map and optional sector roundtrip validator
- `scripts/c28x_gdb_rsp_proxy.py` - experimental GDB-shaped compatibility proxy
- `scripts/start_cortex_debug_servers.py` - start OpenOCD plus the compatibility proxy
- `scripts/cortex_debug_openocd_wrapper.py` - managed Cortex-Debug OpenOCD wrapper/proxy launcher
- `scripts/cortex_debug_openocd_wrapper_launcher.c` - editable source for the small Windows wrapper executable
- `scripts/c28x_coff_to_gdb_debug_elf.py` - convert TI C28x COFF `.out` symbols/DWARF into a synthetic GDB-compatible ELF

## Running the live test

Start OpenOCD for the F28069 board:

```sh
openocd -s tcl -f board/ti/tms320f28069-xds100v2.cfg -c init -c 'halt 3000'
```

Then run the Windows C2Prog client against it:

```sh
c2p-gdb.exe script --port 3333 --timeout 10000 --json \
  contrib/c28x_c2prog_interop/scripts/c2p_live_test.lua
```

Expected high-level result fields include:

```json
{"ok":true,"hit":true,"pc_at_bp":1027,"pc_after_step":1028}
```

`1027` and `1028` are decimal word addresses `0x403` and `0x404`.

To capture packets, put the tap proxy between the client and OpenOCD:

```sh
python scripts/rsp_tap_proxy.py 3335 3333 rsp-openocd.log
c2p-gdb.exe script --port 3335 --json scripts/c2p_live_test.lua
```

## Integration state in this OpenOCD tree

Implemented in `src/target/c28x.c` as part of this work:

- GDB architecture string defaults to `tms320c28xx`.
- GDB register layout follows the C2Prog/TI 20-register description.
- PC and RPC are transferred as 32-bit values.
- RPTC remains a monitor register but is not exposed in the GDB layout because
  no verified scan index exists for it and the reference description omits it.
- A top-level `status-json` monitor command emits the machine-readable status
  object expected by `c2p-gdb`.
- A native `c28x_f28069` flash bank exposes the F28069 memory map and the
  standard `vFlashErase`/`vFlashWrite`/`vFlashDone` programming path.
- Classic analysis-unit hardware breakpoints and read/write watchpoints are
  programmed through the memory-mapped WP0/WP1 analysis registers.
- OpenOCD reports the F28069 configuration as `28069,67,66_JTAG` for the C2Prog
  recipe family selection.

Still open:

- ERAD watchpoint/breakpoint programming on parts that have ERAD
- combined access watchpoints and address+data-qualified watchpoints
- broader validation of the source-level compatibility workflow with additional C28x applications
