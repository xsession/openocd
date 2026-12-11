# Practical guide: adding native non-ARM debug and flash support to OpenOCD

This guide uses the TMS320F28M35x/C28x port as a concrete example, but the same
method applies to other proprietary cores such as TI C2000/C29x, Microchip AVR
or PIC/dsPIC-style debug interfaces, and other scan-chain controlled CPUs.

The important principle is that a usable port is not just a TAP scanner.  It is
a contract between four layers:

1. physical scan-chain routing and TAP selection,
2. the core execution-control state machine,
3. memory/register access rules while running and halted,
4. reset, GDB, and flash-driver integration.

Most failures come from violating that contract rather than from incorrect
register constants.

## 1. Start from the vendor database, not from a minimal cfg file

Collect and preserve these inputs before writing C code:

- silicon TRM and emulation/debug specification;
- ICEPick or scan-router documentation;
- vendor target database files (`targetdb`, `.ccxml`, GEL, device XML);
- vendor flash-algorithm documentation and, if permitted, algorithm binaries;
- a known-good vendor debugger or vendor-specific debug trace;
- board power/reset topology: which core owns reset, which core is released by
  which reset line, and whether resetting one core cascades into another.

For Concerto/F28M35x the critical facts were:

- ICEPick routes to separate C28x and Cortex-M3 TAPs;
- the M3 is the master subsystem and its SYSRESETREQ can reset the C28x;
- both cores share a flash pump owned through a semaphore;
- the C28x is not memory-mapped like a Cortex-M: addresses are 16-bit-word
  addresses, while debugger payloads are byte streams;
- RAM must be initialized before use;
- flash security registers require exact unlock sequencing.

Do not hide these facts in a Python experiment.  Move them into the target cfg,
C target implementation, or flash driver once proven.

## 2. Bring up scan-chain routing first

Implement only enough target configuration to answer these questions:

```
scan_chain
targets
c28x status          # target-specific equivalent
```

For an ICEPick device, verify:

- ICEPick IDCODE;
- secondary TAP insertion;
- IR lengths;
- whether the TAP is directly connected or behind an ICEPick debug port;
- whether a debugger-connect strobe is acknowledged.

Useful implementation pattern:

- keep raw scan commands available (`raw_ir`, `raw_dr`, `idcode`, `status`);
- log unknown IR lengths but do not reject them prematurely;
- make status reads deterministic: if capture depends on the previous IR,
  perform a synchronization scan first;
- expose the decoded status in a target-specific Tcl command.  This saves
  hours compared with rebuilding just to print debug state.

Only after scan routing is stable should execution control be attempted.

## 3. Model the vendor execution state machine exactly

Do not map every vendor interface directly onto OpenOCD's simple
running/halted model without reading the manual.  For C28x, SPRUF82 defines an
execution-control run-state machine:

- `EXE_HALT`: do not execute;
- `EXE_STEP`: execute one instruction/interrupt;
- `EXE_COND`: execute until a debug stop request;
- `EXE_CONT`: execute as if no emulator is connected.

These are not interchangeable:

- use `EXE_COND` for debugger resume;
- `EXE_CONT` can ignore ESTOPs and synthesize synchronization loss;
- entering halt or step changes the commanded state;
- reset and `EXE_CONT` can latch synchronization loss;
- debug events can be blocked by CPU debug-mask state such as DBGM;
- status bits may be split across different scan results (for example SSR and
  MSR on C28x).

Implement small primitives first:

```
execute_directive(EXE_HALT)
scan status until commanded state is EXE_HALT
clear synchronization loss in a separate write
execute_directive(EXE_COND)
```

Practical rules learned on hardware:

- do not combine a sync-loss clear with the execution-control payload in one
  write if the vendor documentation or traces say they are separate;
- preserve the pre-connect execution state during examination.  If the CPU was
  running before attach, resume it after synchronization;
- do not use unrelated mode bits as a "stopped" flag.  On C28x, MSR bit 1 is
  STOPPED; MSR bit 2 is RTMODE on this revision.  RSM may already be
  `EXE_HALT` while MSR STOPPED is not set, so choose the least strict test
  that is architecturally correct for the operation;
- verify start and stop using the vendor's documented indications
  (`STARTED`/stopped acknowledgements or their SSR equivalents), not only by
  the fact that a scan command returned success.

A good target must distinguish:

1. command accepted by JTAG,
2. run-state machine changed,
3. CPU pipeline actually suspended,
4. memory unit ready.

Those are four different states.

## 4. Treat memory access as a separate hardware unit

On many proprietary cores, memory access is not simply "read/write bus while
halted".  It may use a separate memory-access state machine with:

- program/data memory cycle types;
- word versus byte addressing;
- access-width conversion rules;
- polite/rude access policy;
- sensitivity to DBGM/high-priority interrupt state;
- wedging if accessed while the pipeline is running;
- busy/retry status reported one scan later.

Therefore:

- refuse memory access unless the target is genuinely halted;
- implement a conservative single-word access first;
- only then optimize with batched scans;
- account for pipelined status capture: the status shifted out during scan N
  often describes scan N-1, not scan N;
- write-verify RAM before executing any helper;
- never infer memory-write success merely from `ERROR_OK` if the scan protocol
  is acknowledged later.

For word-addressed CPUs, document and enforce whether APIs use target address
units or bytes.  In the F28M35x implementation, flash bank base/size are C28x
word units while image payloads and flash-driver count arguments are bytes.
The conversion must be explicit.

## 5. Implement register access before GDB

GDB integration should come after direct register access works through Tcl:

```
halt
reg PC
reg PC 0x9000
reg PC
resume
halt
reg PC
```

Important details:

- use the vendor/debug-register numbering, not a guessed ordering;
- ensure writes go to the real core, not just the cached register value;
- when resuming at the current PC, write PC first, then resume with
  `current=true`; do not let resume overwrite it with a stale cached value;
- invalidate the register cache when execution resumes;
- test both even and odd word/byte boundary cases if the architecture has
  unusual addressable units.

Only after this works should a GDB architecture string and register XML be
added.

## 6. Handle reset as a system-level operation

For multicore devices, never assume `reset init` is independent per core.
Document the reset cascade:

- which TAP asserts reset;
- which core boots first;
- whether one core releases another;
- how long boot ROM needs before execution control accepts halt;
- whether reset causes debug synchronization loss.

On Concerto, the M3 reset cascades to the C28x.  The C28x boot ROM needs time
before it can accept a halt.  Consequently, reset-halt must include a boot
delay or retry loop.  Also, `program` performs `reset init` by default; this
can create a second reset even if examination already performed a clean-boot
sequence.

Validate these separately:

```
init
reset init
reset run
```

Do not debug flash failures while reset sequencing is still unproven.

## 7. Use a temporary external flasher as a protocol oracle

Before writing the final flash driver, build a small external script that uses
only OpenOCD primitives:

- telnet for halt/resume/register commands;
- GDB/RSP or `mww/mwh/mwb` for memory access;
- vendor flash algorithms loaded into RAM;
- explicit timeouts and explicit halt after each algorithm time slice.

This oracle is not the final product.  Its purpose is to determine:

- exact unlock order;
- RAM initialization bits and completion status;
- algorithm entry point;
- parameter block layout and endianness;
- program length units;
- clock-frequency/timing parameters;
- erase sector semantics;
- whether algorithms self-halt;
- minimum safe execution time slices.

For the C28x nowFlash implementation the crucial discoveries were:

- `pwrite_en`, `erasew`, and `progw` do not reliably self-halt;
- they must be given a sufficient fixed execution slice and then explicitly halted;
- making the slices too short is as bad as waiting forever: a flash algorithm may not accept a halt in the middle of a controller operation;
- `_pdelay1` is a frequency/clock parameter and incorrect values can produce false-positive or nonpersistent programming;
- flash algorithms can overwrite each other because vendor `.alg` files are linked at the same RAM addresses, so reload each algorithm immediately before use.

## 8. Shared resources must be owned for the whole flash transaction

If two cores share a flash pump, controller, or security block, model it as a transaction-scoped resource.

For Concerto:

- `CPUMPREQUEST` is a shared flash-pump semaphore;
- low bits `00` mean idle and `01` mean C28x ownership;
- claim and release values are keyed;
- writes may require EALLOW/secure privilege and therefore a tiny RAM helper;
- release/reclaim between fragments is unreliable.

Consequences for the OpenOCD driver:

- merge image fragments into one continuous flash transaction where padding is legal;
- claim once before erase/program;
- keep ownership across erase/write;
- release during or after verify;
- never structure the driver as erase fragment -> release -> write fragment -> reclaim.

OpenOCD supports this through `bank->minimal_write_gap` and related padding logic. Use it deliberately rather than fighting the generic image writer.

## 9. Implement the flash driver incrementally

Recommended order:

1. `probe`: fixed or detected sector geometry only.
2. RAM helper: prove execution.
3. unlock/security initialization: prove read/write access.
4. erase one sector only.
5. verify erased state by independent memory reads.
6. program one small chunk.
7. read back and byte-compare in the driver.
8. program a complete image.
9. only then test generic `program` / `verify_image` integration.

Expose useful diagnostics in failure paths. A good error says:

- semaphore value;
- PC;
- whether helper bytes reached RAM;
- RAM-init control/status values;
- algorithm status/result words;
- SSR/MSR or equivalent execution state.

A message such as "algorithm failed" without these values is not actionable.

Be careful with generic verification. OpenOCD has both generic target-memory verification and flash-driver verification. On word-addressed or otherwise unusual targets, checksum-only paths can be misleading. Prefer a driver verify operation that reads the exact byte payload back and reports the first mismatch.

## 10. Validate with a fixed test matrix

Use separate tests; do not combine them until each passes.

### Non-destructive

- fresh power-on scan-chain detection;
- examine/attach without disturbing a running core;
- RAM write/readback;
- register write/readback;
- flash read of known contents;
- image parser section report.

### Destructive

- erase one non-boot sector;
- program one chunk;
- erase/program full bootloader;
- driver-level byte verification;
- reset/run and confirm both cores execute from flash.

Record the exact commands. For the F28M35x C28x direct native test the shape is:

```text
openocd -s tcl -f board/ti/tms320f28m35x-dual-core-xds100v2.cfg   -c init   -c 'targets tms320f28m35x.c28x'   -c 'flash write_image erase path/to/image.out'   -c 'flash verify_image path/to/image.out'   -c shutdown
```

Use forward slashes on Windows when paths pass through Tcl.

## 11. Common failure signatures

- Helper bytes present, PC correct, but nothing executes: execution restore/start semantics are wrong; inspect run-state machine and STARTED/DBGM state.
- RSM is halted but the architecture-specific stopped bit is clear: do not confuse unrelated mode bits with stopped state. On this C28x, MSR bit 2 is RTMODE, not STOPPED.
- Memory writes report success but read back zero/old data: CPU was not fully halted or the memory-unit status pipeline was misinterpreted.
- First flash operation works, later ones fail: a shared pump/controller was released and reclaimed, or a watchdog/reset occurred while the other core was halted.
- Scan chain wedges after long operations: check watchdogs and reset cascades. On Concerto the M3 watchdogs must be disabled during controlled flashing.
- Erased data reads correctly after a failed program: check parameter length, clock frequency, and destination address units.
- Behavior differs between power-on and repeated experiments: debug state is sticky. Power-cycle before attributing failure to a new patch.

## 12. Microchip-style ports

The same sequence applies to Microchip-class proprietary interfaces even when details differ:

- identify whether the interface is ICSP-like, UPDI, JTAG, or a scan-chain wrapper around a debug module;
- implement low-level entry/exit sequences separately from target logic;
- model execution control and memory access independently;
- account for configuration words, security bits, and boot-block protection before erase;
- use the vendor programming executive or algorithm timing as an oracle, then embed/load it in the native driver;
- make row/page erase and program boundaries explicit in sector geometry;
- do not use a Cortex-M byte-memory model as a default assumption.

## 13. Acceptance criteria for native support

A port is native and maintainable when:

- no CCS/UniFlash/vendor debug-server process is required;
- scan-chain routing is represented in OpenOCD configuration;
- halt/resume/step/register access use the core's real debug state machine;
- memory access is unit-aware and safe;
- reset behavior is documented and repeatable;
- flash erase/program/verify run inside `openocd.exe`;
- diagnostics identify where a failure occurred;
- a power-cycled board passes the destructive test using only the built binary.

## 14. F28M35x implementation map

Useful files in this tree:

- `src/target/c28x.c` -- C28x scan transport, execution control, register access, memory access, reset, and GDB interface;
- `src/flash/nor/f28m35x_c28x.c` -- native nowFlash erase/program/verify driver;
- `src/flash/nor/f28m35x_nowflash_algs.inc` -- embedded TI algorithm payloads extracted into a build-time form;
- `src/target/image.c` / `image.h` -- TI-COFF image parsing;
- `tcl/target/ti/tms320f28m35x-dual-core.cfg` -- Concerto clean-boot, watchdog, reset, and flash-bank setup;
- `tools/debug-servers/ti/c2000/f28m35x_nowflash_flasher.py` -- external oracle used to prove the algorithm protocol.

When changing this port, keep the oracle and native driver behavior aligned. If the oracle works and the native driver does not, compare halt state, PC setup, execution time slice, memory-write verification, and pump ownership first.
