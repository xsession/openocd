# TI C2000 / C28x support

This repository now contains two C2000 support layers:

1. `target/ti/c2000-icepick-scan.cfg` for the visible TI ICEPick-C router TAP.
2. `src/target/c28x.c` / `src/target/c28x.h` for a real OpenOCD `c28x` target type.

The target files for `tms320f28069`, `tms320f280049`, and `tms320f28m35x`
source the ICEPick helper and create a C28x target instance:

```text
target/ti/tms320f28069.cfg
target/ti/tms320f280049.cfg
target/ti/tms320f28m35x.cfg
```

Convenience board files are also provided:

```text
board/ti/launchxl-f28069m-xds100v2.cfg
board/ti/tms320f280049-xds100v2.cfg
board/ti/tms320f280049-xds100v3.cfg
board/ti/tms320f28069-xds100v2.cfg
board/ti/tms320f28069-xds100v3.cfg
board/ti/tms320f28m35x-xds100v2.cfg
board/ti/tms320f28m35x-xds100v3.cfg
board/ti/tms320f28m35x-dual-core-xds100v2.cfg
board/ti/tms320f28m35x-dual-core-xds100v3.cfg
board/ti/tms320f28069-xds110.cfg
board/ti/tms320f280049-xds110.cfg
board/ti/tms320f28m35x-xds110.cfg
```

The XDS100 board files select JTAG, validate the chain through TRST/SRST, and
create the target.  The F28069 XDS100v2 board files default to the
hardware-validated 6 MHz adapter clock; set `C28X_XDS100_ADAPTER_SPEED` before
sourcing the board file when a lower speed is needed for a different wiring
setup.  The F28069 target file also defines a native flash bank.  No automatic
erase/program/security operation is performed at startup.

## Implemented C28x backend features

The `c28x` backend implements the normal OpenOCD target interface:

- target registration as `-type c28x`
- target creation, initialization, examination, and teardown
- architecture state reporting
- poll, halt, resume, and single-step entry points, including asynchronous
  halted events needed for RSP `continue`, `vCont`, and Ctrl-C stop replies
- reset, reset-halt, and soft-reset-halt entry points
- GDB architecture hook, defaulting to `tms320c28xx`
- GDB register-list hook exposing the 20-register TI/C2Prog-compatible layout:
  PC, SP, ACC, P, XT, ST0, ST1, XAR0-XAR7, IER, IFR, DP, DBGIER, and RPC
  (PC/RPC are transferred as 32-bit values; RPTC remains monitor-visible but is
  not in the GDB layout)
- register get/set dispatch through the target transport layer
- GDB target XML using the `org.gnu.gdb.tms320c28xx` feature names and register
  widths expected by C2Prog `c2p-gdb`
- memory access using C28x word addresses; RSP memory payloads are byte streams
  with each 16-bit word encoded little-endian
- software breakpoints in writable memory using the C28x `ESTOP0` instruction
- hardware breakpoints using the two classic C28x analysis units, including
  asynchronous RSP stop reporting and monitor-mode breakpoint step-over
- write and read watchpoints using the same two analysis units, including
  standard RSP `Z2`/`Z3` packets and `watch`/`rwatch` stop reasons
- address/data bit reporting: 32-bit addresses, 16-bit target data bus
- a `status-json` monitor command in the machine-readable format used by
  CodeSkin `c2p-gdb`
- low-level Tcl commands for transport bring-up and JTAG investigation

The command group is available after `init`:

```text
c28x info
c28x device [name]
c28x gel_file [path]
c28x procid [value]
c28x icepick_port [port]
c28x xds110 [memread memwrite]
c28x regids [core|debug|mapped|all]
c28x transport enable|disable
c28x ir <name> [value]
c28x status_format <bits> <halt-mask> <run-mask>
c28x raw_ir <value>
c28x raw_dr <bits> [value]
c28x idcode
c28x status
c28x gdb_arch [arch]
c28x analysis_program <slot> <reference> <mask> <control>
c28x analysis_read <slot> <offset>
```

Supported `c28x ir` names:

```text
idcode status halt resume step reg_read reg_write mem_read16 mem_write16
bp_write wp_write bypass
```

## Hardware breakpoints and watchpoints

Classic C28x devices provide two analysis units.  OpenOCD programs their
memory-mapped analysis registers through the JTAG memory-unit transport and
shares the two units between hardware breakpoints and watchpoints.  WP0 is at
data addresses `0x848..0x84f`; WP1 is at `0x828..0x82f`.

A hardware breakpoint watches the program address bus and halts before the
breakpointed instruction executes.  It works in RAM or flash and does not patch
memory:

```tcl
bp 0x400 2 hw
resume
rbp 0x400
```

Write and read watchpoints use standard OpenOCD/RSP watchpoint behavior.  The
length is a host-byte count, so one C28x word is length 2.  Ranges must be a
power-of-two number of words and naturally aligned:

```tcl
wp 0x500 2 w
wp 0x500 2 r
rwp 0x500
```

Over RSP these are `Z1` hardware breakpoints and `Z2`/`Z3` write/read
watchpoints.  Hardware validation on F28069 produced `T05` for a hardware
breakpoint in RAM, an exact high-address flash hit at `_c_int00` word address
`0x3f4000`, `T05watch:00000500;` for a write watchpoint, and
`T05rwatch:00000500;` for a read watchpoint.  Combined access watchpoints
(`Z4`) and address+data-qualified watchpoints are not currently implemented.
The direct `c28x analysis_program` and `c28x analysis_read` monitor commands
remain available for silicon-level experimentation.

## F28069 native flash programming

The F28069 target configuration now defines a real OpenOCD flash bank:

```text
#0 : tms320f28069.flash (c28x_f28069) at 0x003d8000, size 0x00020000
```

C28x addresses count 16-bit words.  Consequently the bank base, size, sector
offsets, memory-map addresses, and GDB packet addresses are word addresses,
while file/RSP payloads are ordinary host-byte streams containing little-endian
16-bit words.  The F28069 geometry is 128 Ki words (256 Ki host bytes) in eight
16 Ki-word sectors.  Bank sector indices are ordered by increasing address:

| Bank index | TI sector | Word-address range |
| --- | --- | --- |
| 0 | H | `0x3d8000-0x3dbfff` |
| 1 | G | `0x3dc000-0x3dffff` |
| 2 | F | `0x3e0000-0x3e3fff` |
| 3 | E | `0x3e4000-0x3e7fff` |
| 4 | D | `0x3e8000-0x3ebfff` |
| 5 | C | `0x3ec000-0x3effff` |
| 6 | B | `0x3f0000-0x3f3fff` |
| 7 | A | `0x3f4000-0x3f7fff` |

The driver uses the validated RAM-resident F28069 flash kernel and TI's
recommended software flash API.  It does not use SCI boot mode, UART, C2Prog,
or a Python host at program time.  OpenOCD reloads the kernel into RAM for each
erase/write operation, synchronizes through the mailbox/`ESTOP0` protocol, and
leaves the CPU halted in the kernel when finished.

### Raw binary programming through OpenOCD monitor commands

Start OpenOCD as usual:

```sh
openocd -s tcl -f board/ti/tms320f28069-xds100v2.cfg -c init -c "halt 3000"
```

Then use the telnet monitor.  For a raw little-endian-word binary image, pass
its absolute C28x word address as the image base.  For example, sector F starts
at word address `0x3e0000` and is bank sector index 2:

```tcl
flash banks
flash write_image erase .build/image.bin 0x3e0000 bin
flash erase_sector 0 2 2
```

The write path programs and verifies every chunk inside the on-target kernel.
The binary image itself has no entry-point or boot-format metadata; producing a
bootable application image remains a linker/hex-format concern.  A raw flash
payload must match how the application was linked.

### GDB/c2p-gdb vFlash programming

Because a real flash bank exists, OpenOCD advertises
`qXfer:memory-map:read+` and accepts the standard
`vFlashErase`/`vFlashWrite`/`vFlashDone` sequence.  The generated memory map is:

```xml
<memory type="flash" start="0x003d8000" length="0x20000">
<property name="blocksize">0x4000</property>
</memory>
```

The vFlash validation used multiple contiguous binary packets covering a full
sector and passed end-to-end on hardware.  This is the interoperability point
needed by ordinary GDB flash downloads and C2Prog `gdb.flash_*` scripts.  As
with other C28x RSP memory operations, addresses are word units and payload
bytes encode little-endian 16-bit words.

### SCI8 boot-image monitor command

The previously validated embedded-kernel monitor command remains available and
is the most direct way to program a TI SCI8 boot image while preserving its
entry point:

```tcl
c28x f28069_program_sci8 E:/path/to/application.sci8.txt run
```

`run` starts the boot image entry point after programming; `allow_csm` permits
nonzero writes to the CSM password words and is dangerous.  Successful
completion prints `C28X-F28069-FLASH-PROGRAM-PASS`.

The Python host in `contrib/loaders/flash/c28x_f28069/` remains useful for
standalone protocol testing, but it is no longer required for programming.

### Safety and current limitations

- Flash erase/write operations are destructive.  Sector A contains the CSM
  password words at `0x3f7ff8-0x3f7fff`; do not write nonzero passwords unless
  deliberately securing the device.
- The native monitor/vFlash validation was performed only in sector F after
  independently confirming that the sector was already blank.  The test wrote a
  full-sector deterministic pattern and erased it back to blank.
- With the validated 6 MHz XDS100v2 clock and the reliability-oriented
  memory-unit drain protocol, a full 16 Ki-word sector (32 Ki host bytes)
  programmed through `flash write_image erase` in 5.148 s, reported as
  6.216 KiB/s including erase, data transfer, programming, and on-target
  verify.  Erasing the sector back to blank took 1.632 s.  The batched JTAG
  memory paths measured about 23 KiB/s for 1 KiB RAM writes and 22 KiB/s for
  1 KiB RAM reads.
- The CPU is left halted in the flash kernel after a flash operation.  Reset or
  explicitly resume at the application entry point as appropriate.
- TI `.out` files on this target may be COFF rather than ELF.  OpenOCD's generic
  image loader does not magically understand all TI executable/linker variants;
  raw binary and SCI8 paths above are the validated native workflows.

## C2Prog `c2p-gdb` interoperability

The independently documented interoperability notes and validation scripts are in:

```text
contrib/c28x_c2prog_interop/
```

The Windows C2Prog 2.5.2 `c2p-gdb` client has been validated against live
OpenOCD/F28069 hardware for register access, C28x word-addressed memory access,
software breakpoints, run-to-address, single-step, Ctrl-C stop behavior, and
`gdb.status()`.  The shipped read-only `status_28x.lua` recipe also runs against
OpenOCD and reports the F2806x PARTID/CLASSID/REVID and CSM lock state.  The
C2Prog client uses legacy RSP `c`/`s` packets, ESTOP0 software breakpoints, and
`qRcmd` monitor `status-json`; it does not require a C28x-aware mainstream GDB.

Native flash-bank/vFlash support, classic analysis-unit hardware breakpoints,
read/write watchpoints, hiding of patched breakpoint opcodes, and an
experimental Cortex-Debug/RV32 compatibility workflow are implemented and
hardware-validated.  The compatibility workflow converts TI COFF DWARF into a
synthetic RV32 ELF and has stopped at real source lines on F28069 hardware,
but it is not native C28x disassembly, variable-location, or stack-unwind
support.  Remaining interoperability work is validation against additional
C28x family variants, ERAD-equipped parts, access/address+data watchpoints,
and more complete native debugger support.

## CCS-derived metadata

The C28x register cache and diagnostic register table are derived from TI CCS
`ccs_base/common/targetdb/cpus/c28xx.xml` and
`ccs_base/common/targetdb/drivers/TI_reg_ids/TMS320C28XX_regids.xml`.  The
three supplied target files also annotate each target with CCS targetdb metadata:

| Target file | CCS device | C28x ProcID | ICEPick-C C28x port | GEL file |
| --- | --- | --- | --- | --- |
| `tms320f28069.cfg` | `TMS320F28069` | `0x5000A3F8` | direct/unset in CCS XML | `../../emulation/gel/f28069.gel` |
| `tms320f280049.cfg` | `TMS320F280049` | `0x5000A3F8` | `0x10` | `../../emulation/gel/f280049.gel` |
| `tms320f28m35x.cfg` | `F28M35x-C28x` | `0x5000A3F8` | `0x11` | `../../emulation/gel/f28m35h52c1_c28.gel` |

The opt-in `target/ti/tms320f28m35x-dual-core.cfg` adds the Cortex-M3 endpoint
on ICEPick port `0x10` with ARM CoreSight TAP ID `0x4ba00477`, then creates the
C28x target on port `0x11`. With default OpenOCD GDB port allocation, M3 uses
`3333` and C28x uses `3334`. The M3 TAP route is not auto-enabled by default;
set `F28M35X_M3_AUTO_ENABLE=1` before sourcing the config when actively testing
the M3 DAP route.

The XDS110 binary driver also contains C28x memory command names and command
IDs.  Disassembly of `ccs_base/common/uscif/jscxds110.dll` shows
`C28X_MEMREAD = 0x33` and `C28X_MEMWRITE = 0x34`; the backend stores these
for diagnostics with `c28x xds110`.

## Transport boundary

The F28069 debug transport is implemented natively in the backend using the
C28x ICEMaker scan operations documented in SPRUF82 and validated on XDS100v2
hardware.  Halt, resume, step, registers, memory, software breakpoints,
analysis-unit hardware breakpoints, and watchpoints do not require CCS,
C2Prog, or another debug server.

The low-level `c28x ir`, `c28x raw_ir`, `c28x raw_dr`, and
`c28x status_format` commands remain available for silicon investigation and
for bring-up of additional family variants.  They are diagnostic escape hatches
rather than part of the normal F28069 workflow.  C2000 flash, security, and
emulation-register mistakes can lock or disturb real devices, so new scan or
analysis-register sequences should still be validated on non-production
hardware before being enabled in target configuration files.

## ICEPick-C discovery commands

The ICEPick helper still exposes the router-level commands:

```text
c2000_icepick_connect
c2000_icepick_read_idcode
c2000_icepick_read_code
c2000_icepick_router_read <register>
c2000_icepick_router_write <register> <24-bit-value>
c2000_icepick_scan_sdtaps
c2000_icepick_scan_tsttaps
c2000_support_status
```

Use those commands first on unknown hardware to discover the visible router and
secondary TAP topology.

## Build validation performed

The Phase 7 validation built the full native executable locally with:

```text
../configure --enable-internal-jimtcl --disable-werror --disable-doxygen-html --disable-doxygen-pdf --disable-buspirate
make -j4
```

`--disable-buspirate` was used only to avoid an unrelated MinGW `termios.h`
build failure in the Bus Pirate serial adapter.  FTDI/MPSSE, XDS110, and dummy
adapter support remained enabled.

Smoke tests loaded the C2000 target configs, all six XDS100 board files, all six
XDS100 examples, and selected unrelated board configs.

## Remaining hardware validation

Live F28069 halt/resume/step, register, memory, software-breakpoint,
analysis-unit hardware-breakpoint, read/write-watchpoint, RSP, native flash,
and flash-kernel operations have been validated on XDS100v2 hardware.  The
native flash implementation is currently F28069-specific, although OpenOCD's
generic flash core now understands the C28x two-host-byte addressable unit.
ERAD watchpoints, access/address+data watchpoints, multi-core validation beyond
the initial F28M35x bring-up, and additional C28x family coverage remain open.

## CCS-native GTI/TRG metadata

The C28x backend includes CCS-derived native operation metadata recovered from the user-supplied CCS package. The values are exposed for inspection with:

```tcl
c28x gti all
```

Recovered operation IDs include register read/write (`0x05`/`0x06`), run/step/halt (`0x0d`/`0x0e`/`0x0f`), block memory read/write (`0x41`/`0x42`), and status/preflight (`0x5a`). XDS110 C28x memory command IDs are recorded as `C28X_MEMREAD=0x33` and `C28X_MEMWRITE=0x34`.

See `contrib/ti-c2000/ccs-native-gti-recovery.md` for the sanitized recovery notes and provenance.
