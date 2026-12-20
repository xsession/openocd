# dsPIC30F debugging over PICkit 4 (RI4)

OpenOCD debugs dsPIC30F parts on its own through a PICkit 4 (or ICD 4), using
Microchip's debug executive (DE). GDB is `pic30-elf-gdb` from embeddyn
`tools/gdb-dspic`. VS Code drives it through cortex-debug.

Status (2026-12-07): verified on a dsPIC30F5011 with a PICkit 4 supplying 5 V:
- ICSP programming with verify, including the configuration words;
- the debug executive load;
- halt, step, run, registers, data and program memory;
- software breakpoints, and a GDB session;
- the cortex-debug adapter: launch (programs the chip), breakpoint, scopes,
  watch, next, step out, pause, disconnect.

Re-checked on 2026-12-08 with a production application (about 40 C files,
CANopen stack, XC16 v2.10 `-g -O1`, ELF of 0.7 MB) through
`board/microchip/dspic30f5011-pickit4.cfg`:
- pic30-elf-gdb: ICSP program and verify, reset halt, break at `main`,
  breakpoints in a task function and in a leaf function (hit again on
  continue), next, step, finish, backtrace, locals and arguments, globals
  and struct members, writing a global, disassembly;
- cortex-debug `"targetCore": "dspic"` (launch, OpenOCD started by the
  adapter): run to `main`, source breakpoint, stack, scopes, watch,
  disassembly in 4-byte words, next, step in, step out, continue, pause,
  disconnect; with the default launch commands (`monitor reset halt`,
  `load`) and with an ICSP `overrideLaunchCommands`.

Large ELF files needed two GDB fixes (in embeddyn's binutils-gdb patches):
XC16 marks its DWARF sections SHT_NOTE with one padding byte per byte, which
BFD read past the end of the file while creating sections (the file then
opened as generic `elf32-little`, without symbols), and GDB mapped sections
over 16 KiB straight from the file, skipping the de-padding. C symbols carry
XC16's leading underscore, now declared to BFD, so GDB finds `_name` for
`name`.

Breakpoints are restored to flash when GDB lets go of a running target (for
example GDB killed while the program runs): the layer pauses the core,
writes the original instruction back and resumes it. Before, the BREAK
stayed in flash and the next session reported a duplicate breakpoint.

The same tools also work against the Renode dsPIC30F5011 model; see
[dsPIC in VS Code](../usage/vscode_dspic_cortex_debug_tools.md) for a
walkthrough with screenshots.

### Interrupt handlers

Checked on 2026-12-08 with the same application. A breakpoint inside the
Timer1 handler (`_T1Interrupt`, 250 µs period) stopped there 10 times out of
10, at IPL 2. `bt` shows the code the interrupt broke into, and `stepi`
over `retfie` lands on exactly that frame. `finish` out of the handler
stops there too. This needed a fix to the pic30 unwinder: XC16 saves
RCOUNT with `push 0x36` in an interrupt prologue, and the handler ends with
`pop 0x36` and `retfie`. Before the fix, the unwinder stopped reading the
prologue at that push and reported a bogus caller frame.

Known limitation: do not put a breakpoint on the instruction after a
`REPEAT`. This includes `finish` out of a handler that interrupted a
`REPEAT` loop, for example `repeat w0; nop` in `__delay32`. `finish`
stops on the repeated instruction. Continuing from there reset the chip
once; another time it hung the probe, which then dropped off USB. Delete the
breakpoint and use `stepi` past the loop, or set the breakpoint after it.

The other handlers in that application never ran during the test. Their
enable bits were off (IEC0 = 0x0088: only T1IE and T3IE were set, and
T3CON had TON clear). The CAN handler needs traffic on the bus.

## Files

- `src/target/mchp_ri4_dspic30.c/.h`: the DE protocol, register and memory
  access, and ICSP image programming.
- `src/target/mchp_ri4_bridge.c`: dispatches to the dsPIC30F layer when the
  family is `DSPIC30F` or the processor name starts with `dsPIC30F`.
- `tcl/target/dspic30f-ri4.cfg`: any dsPIC30F, PICkit 4 or ICD 4;
  `tcl/board/microchip/dspic30f5011-pickit4.cfg` and `-icd4.cfg`.
- `examples/microchip/dspic30f5011-pickit4-debug.cfg`: OpenOCD config
  (sources the PICkit 4 board file).
- `examples/microchip/dspic30f5011-cortex-debug.launch.json`: VS Code,
  with cortex-debug `"targetCore": "dspic"`.

## Protocol

The protocol follows MPLAB X's RI4 controller (`Debugger33FJ`,
`Programmer33FJ`, `Programmer30F`). All operations use the device's scripts
from the PICkit 4 catalog.

| Step | Scripts |
|---|---|
| Load the DE (only if it differs) | `EnterTMOD_HV`, `ReadProgmem(0x800000, 0x900)`, `EraseTestmemRange(0x800000, 0x900)`, `WriteProgmem(0x800000, 0x900)`, read back, `ExitTMOD` |
| Start debugging, or reset | `EnterDebugMode`, `GetVersionDE` |
| Run control | `Halt`, `Run`, `SingleStep`, `GetHaltStatus` (`0xaaaaaaaa` = halted) |
| PC | `GetPC` (3 bytes, PC units); set with `WriteRAM(0x2e, 4)` |
| Data memory | `ReadRAM`/`WriteRAM(addr, len)` |
| Program memory | `ReadProgmemDE(pc, bytes)` in 4-word granules, never across a 64K-PC boundary; writes are 32-word panels: read, modify, `WriteProgmemDE(panel_pc)` |
| EEPROM (read) | `ReadEEDataDE(pc, bytes)` |
| Image programming | `EnterTMOD_HV`, `EraseChip(0)`, `WriteProgmem` in row runs, `WriteDataEEmem`, `WriteConfigmem`, `ExitTMOD`, then the DE starts again. `EraseChip` leaves executive memory (the DE) alone. |

Details:

- **Packed program data.** On dsPIC30F, every `*Progmem*` script carries 3
  bytes per word, two words packed as `lo0 mid0 hi0 hi1 lo1 mid1`. Lengths
  are in packed bytes; addresses are PCs.
- **Executive memory.** The DE hex is linked at PC 0 and goes to PC
  0x800000–0x8005ff. The user IDs at 0x8005c0–0x8005ff lie inside the erased
  range, so they are read first and written back with the DE image.
- **Registers the halted DE borrows.** The user's values sit in the DE save
  area:
  - W0–W5 at 0x808–0x813
  - W12, W13 at 0x814, 0x816
  - W15 at 0x818
  - SPLIM, TBLPAG, SR at 0x81a, 0x81c, 0x81e
  - NVMADRU, NVMADR at 0x820, 0x822

  Data reads and writes redirect these addresses.
- **Breakpoints.** Software only: BREAK (`0xda4000`) is written into flash.
  When the target halts on one, the PC is one word past it. The layer moves
  the PC back and reports a breakpoint. The part's two hardware breakpoints
  (emulation registers at 0xfd0000) are not implemented.
- **Configuration words** are not written in debug mode. `load` skips them
  with a warning; `mchp_ri4 program` writes them, one 16-bit little-endian
  word each. It clears FICD BKBUG (bit 15), as MPLAB does for a debug build:
  with BKBUG = 1 `EnterDebugMode` fails (script status 0xa00). Unimplemented
  bits read back as 0, so the verify accepts a read-back whose 1 bits are a
  subset of the written word.
- **Power and VPP.** dsPIC30F has no low-voltage ICSP: `EnterTMOD_HV` needs
  9–13.25 V on MCLR. The example config sets `MCHP_RI4_VPP 12.0` (the
  `-vpp` option); with VPP = VDD every ICSP read returns zeros. After
  powering up, OpenOCD reads the probe's measured voltages and stops if the
  target VDD is not there.

## Memory map seen by GDB

- `0x0000`–`0xffff`: data memory.
- `0x01000000 + 2 * PC`: program flash. PC 0–0xafff can be read and written;
  EEPROM PC 0x7ffc00–0x7fffff can be read.

## Use

```bash
openocd -s externals/openocd/tcl \
  -c "set MCHP_RI4_SCRIPTS .../PICkit4_TP/<ver>/firmware/scripts.xml" \
  -c "set MCHP_RI4_DEBUG_EXEC .../PICkit4_TP/<ver>/firmware/RIDE_02_020106.hex" \
  -c "set MCHP_RI4_VDD 5.0" \
  -c "set MCHP_RI4_VPP 12.0" \
  -f externals/openocd/examples/microchip/dspic30f5011-pickit4-debug.cfg
```

```text
pic30-elf-gdb app.elf
(gdb) target extended-remote :3333
(gdb) monitor mchp_ri4 program mchp.cpu app.hex verify
(gdb) monitor reset halt
(gdb) break main
(gdb) continue
```

Requirements on the firmware:

- Build it for debugging (`-g`), with the DE's RAM reserved (MPLAB "Debug"
  build or `-Wl,--defsym=__ICD2RAM=1`).
- Its ICS configuration bits must select the PGC/PGD pair PICkit 4 is wired
  to.

## Troubleshooting

- `mchp_ri4 script <target> <name> [upload <bytes>] [params...]` runs one
  script of the catalog and prints its reply, e.g.
  `mchp_ri4 script mchp.cpu EnterTMOD_HV`, then
  `mchp_ri4 script mchp.cpu GetDeviceID upload 4` (dsPIC30F5011:
  `03 10 80 00`), then `mchp_ri4 script mchp.cpu ExitTMOD`.
- "the debug executive did not start": the flash image has BKBUG = 1 (a
  release build) or another ICS pair. Program a debug build with
  `mchp_ri4 program`; it works without the debug executive running.

## Not yet exercised on hardware

- `WriteDataEEmem` (EEPROM data in the image): assumed 16-bit little-endian,
  like the configuration words, and verified by reading back.
- Writing changed program memory from GDB (`load`, `set {int}`): uses
  `WriteProgmemDE` panels, the same path as software breakpoints. `load` of
  an image that matches the flash ran on hardware; unchanged panels are
  skipped.

## dsPIC33F

The same layer serves dsPIC33FJ parts (`dspic_is_supported()` accepts
`dsPIC30F*` and `dsPIC33FJ*`). The family differences live in
`struct dspic_family` in `src/target/mchp_ri4_dspic30.c`:

| | dsPIC30F | dsPIC33F |
|---|---|---|
| executive | `RIDE_02_*.hex` | `PK3DE_01_A_*.hex` (what MPLAB's PICkit 4 tool mediator assigns to the 33FJ…MC80x/GP80x parts) |
| executive words erased/written | 0x300 | 0x400 |
| data EEPROM | yes | none |
| FICD / BKBUG | 0xf8000c / bit 15 | 0xf8000e / bit 7 |
| erase page / write row | 32 / 32 words | 512 / 64 words |
| extra remap | – | OSCCON 0x742 -> 0x83c |

Words of the executive range that the hex file does not cover keep what the
chip already holds. Program memory ends at the size in the part name (for
example 128 KB -> PC 0x15800). Example: `examples/microchip/dspic33fj128mc802-pickit4-debug.cfg`
(3.3 V from the probe, low-voltage ICSP).

Verified on a dsPIC33FJ128MC804 (DEVID 0x062B) with a PICkit 4: device ID,
full flash/config read-back, executive programming, image programming with
BKBUG cleared, EnterDebugMode, executive version 0x00020101, halt, run,
single step, software breakpoints, PC read and write, register and RAM
read/write, emulation register reads
(`mchp_ri4 script mchp.cpu ReadEmu upload 64 0xfd0000 64`), and a
`pic30-elf-gdb` session (break, bt, finish, next, stepi, print and set var).

**Link with the device linker script.** On dsPIC33F, PC 0x100-0x1FF is the
reserved word and the alternate vector table. Code placed there (for
example by linking without `p33FJ*.gld`, which falls back to a dsPIC30-style
layout with code from PC 0x100) takes an address-error trap
(INTTREG 0x0D02) as soon as the executive resumes it, so run and step look
broken while the chip is fine. Build with
`-Wl,--script=p33FJ128MC804.gld,--defsym=__ICD2RAM=1` (or the matching part)
and check that `__reset` is at PC 0x200 or above.

### VS Code (cortex-debug)

`examples/microchip/dspic33fj128mc802-cortex-debug.launch.json` drives the
chip from the cortex-debug fork (`"targetCore": "dspic"`) and its companion
views. Checked on the MC804 on 2026-12-12 with VS Code 1.147: run to `main`,
breakpoints (also set while the program runs), step over/into/out, pause,
reset device, restart, Variables and Registers, Watch, writes from the Debug
Console (`set var`), Memory view, Disassembly, XPeripherals from the SVD file,
RTOS Views ("no RTOS"), Live Watch and its plots.

- The launch programs the image from `openOCDLaunchCommands`, before GDB
  attaches. When the chip holds an image with BKBUG = 1 the executive does
  not start, examination fails and OpenOCD refuses GDB, so programming from
  GDB (`overrideLaunchCommands`) cannot get there.
- `mchp.cpu configure -gdb-max-connections 2` must come before the explicit
  `init`; cortex-debug's own Live Watch set-up runs after it and is too late.

### Memory access while the program runs

The debug executive only answers while the core is halted. A memory read or
write while the program runs fails with "target not halted", unless
`mchp_ri4 live_access <target> on` is set: then OpenOCD halts the core for
the access and starts it again, without telling GDB (it still sees a running
target). That gives continuous Live Watch values and plots, like the
continuous refresh of debuggers without background memory access. Each
access stops the program for a few milliseconds (Halt, ReadRAM, Run over
the probe), so leave it off for timing-critical code. A core that has
already stopped on a breakpoint stays stopped.

Before 2026-12-12 such a read went to the executive anyway; the probe never
got an answer and OpenOCD hung until the PICkit 4 re-enumerated.

`mchp_ri4 program <target> <image> [verify] [nodebug]` clears FICD BKBUG by
default so that the part can be debugged; `nodebug` writes the image's own
config words instead (for restoring a production image) and leaves the
target out of debug mode. Config words the part does not implement must not
be in the image.

`mchp_ri4 script <target> <name> download <hexbytes> [param ...]` runs a
catalog script with a download payload, which helps with executive
experiments.
