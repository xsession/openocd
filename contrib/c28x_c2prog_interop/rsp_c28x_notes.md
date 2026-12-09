# C2Prog C28x RSP interoperability notes

These notes are independently written from C2Prog 2.5.2 documentation, packet
captures, and live interoperability tests.  They are intended to guide OpenOCD
implementation work without copying C2Prog implementation assets.

## 1. Relevant C2Prog components

The Windows installer contains these useful components:

- `c2p-gdb.exe` - Lua-scriptable GDB/RSP client
- `c2p-gdb-server.exe` - reference GDB/RSP server using TI EmuPack or `sim`
- `targets/gdb/c28xx.xml` - reference C28x target description
- `scripts/*.lua` - diagnostic recipes using the `gdb.*` Lua API
- `c2p-agent-share/reference/_corpus/sections/*.md` - indexed manual sections
- `targets/flasher*_emu.hex` - proprietary JTAG/emu flash kernels, useful as
  behavioral references but not redistributable

Useful reference-server command:

```sh
c2p-gdb-server.exe --ccs-base-path=. --server-port 3334 --non-intrusive \
  "28069,67,66_JTAG" sim
```

The built-in simulator needs no probe or EmuPack.  The ready record includes
`"lau_size":2`, meaning the C28x least addressable unit is two bytes.

## 2. Addressing model

C28x memory is 16-bit word-addressed:

- RSP memory addresses count 16-bit words, not bytes.
- `m`/`M` packet lengths still count bytes in the packet payload.
- Each 16-bit word is little-endian in the byte stream.
- A 32-bit value occupies two consecutive word addresses.

Observed example:

```text
C>S $m00000400,00000008#a5
S>C $34127856bc9a0000#c3
```

This reads four words at word addresses `0x400..0x403`, returned as eight bytes.
The first word is `0x1234` (`34 12` on the wire).

The Lua API mirrors this:

```lua
gdb.read_memory(addr, 1, 2)  -- one 16-bit word
gdb.read_memory(addr, 1, 4)  -- one 32-bit value spanning two words
```

This exactly matches the current OpenOCD C28x backend choice: target memory
addresses are C28x word addresses while target memory access sizes/counts are
byte-stream quantities.

## 3. Reference target description

The reference C28x XML has:

```xml
<architecture>tms320c28xx</architecture>
```

and 20 registers in the `g`/`G` layout:

| Number | Name | XML width | Notes |
|---:|---|---:|---|
| 0 | PC | 32 | architectural width 24, transferred as 32 |
| 1 | SP | 16 | |
| 2 | ACC | 32 | |
| 3 | P | 32 | |
| 4 | XT | 32 | |
| 5 | ST0 | 16 | |
| 6 | ST1 | 16 | |
| 7-14 | XAR0-XAR7 | 32 | |
| 15 | IER | 16 | |
| 16 | IFR | 16 | |
| 17 | DP | 16 | |
| 18 | DBGIER | 16 | |
| 19 | RPC | 32 | architectural width 24, transferred as 32 |

RPTC is not part of the reference GDB layout.  The feature names are:

- `org.gnu.gdb.tms320c28xx.data` for ACC/P/XT
- `org.gnu.gdb.tms320c28xx.address` for XAR0-XAR7
- `org.gnu.gdb.tms320c28xx.control` for the control registers

The total `g` packet payload is 66 bytes (132 hex characters).

Reference PC write/read packets use four bytes:

```text
C>S $P00000000=00040000#...
S>C $OK#...
C>S $p00000000#...
S>C $00040000#...
```

`00040000` is little-endian 32-bit `0x00000400`.

## 4. Reference qSupported behavior

C2Prog server 2.5.2 advertised:

```text
PacketSize=4000;qXfer:features:read+;QStartNoAckMode+;qXfer:memory-map:read+
```

Notably absent in the reference server capture:

- `vContSupported+`
- `qXfer:threads:read+`

OpenOCD currently advertises both `vContSupported+` and thread transfer.  The
C2Prog client accepts that superset and falls back to ordinary legacy packets
where appropriate.

## 5. Run control packet behavior

`gdb.run_to(addr, timeout)` uses a simple software-breakpoint sequence:

```text
C>S $Z0,403,2#...
S>C $OK#...
C>S $c#...
S>C $T05...
C>S $z0,403,2#...
S>C $OK#...
```

For a timeout, the client sends the interrupt character outside packet framing
while `c` is outstanding:

```text
C>S $c#...
C>S <CTRL-C>
S>C $T02thread:00000001;#...
```

Reference stop replies carry a thread suffix, for example
`T05thread:00000001;` or `T02thread:00000001;`.  OpenOCD currently sends plain
`T05`/`T02`; the client accepts this.

`gdb.step()` uses legacy `s`, not `vCont;s`.

Live F28069 validation through OpenOCD produced:

- hit at decimal word address 1027 (`0x403`)
- step to decimal word address 1028 (`0x404`)
- ACC changed from 5 to 2 at the breakpoint and to 1 after stepping the final
  `SUBB ACC,#1` test instruction

## 6. Breakpoints and watchpoints

Documented C2Prog F28x behavior:

- `Z0` patches ESTOP0 (`0x7625`) over the target instruction.
- The original instruction is restored when cleared, when the session ends, and
  when the server shuts down.
- Reference-server memory reads report the original instruction at a breakpoint
  address rather than the patched ESTOP0.
- If a trap patch cannot be used in flash, the server may fall back to a
  hardware comparator where available.

OpenOCD status after the F28069 analysis-unit work:

- ESTOP0 patching works in RAM, and external memory reads hide the patched
  `0x7625` word by substituting the saved original instruction.
- Hardware breakpoints are programmed into the two classic analysis units and
  work in RAM or flash without patching memory.
- If a trap patch cannot be used in flash, the hardware-unit path is the
  appropriate fallback, although automatic fallback policy is still a larger
  OpenOCD integration question.

Watchpoint packet mapping is standard RSP:

| Packet type | Meaning |
|---|---|
| `Z2`/`z2` | write watchpoint |
| `Z3`/`z3` | read watchpoint |
| `Z4`/`z4` | access watchpoint |

C2Prog documentation primarily exposes watchpoints through ERAD-equipped C28x
devices.  The classic analysis units nonetheless support write and read address
watchpoints, and OpenOCD now implements those on F28069 through `Z2`/`Z3`.
Ranges must be power-of-two-sized and naturally aligned in addressable units.
The packet length is still bytes, so C28x lengths are even.  Combined access
watchpoints (`Z4`) and address+data-qualified watchpoints remain unimplemented.

## 7. `status-json` monitor command

`c2p-gdb` issues `qRcmd,7374617475732d6a736f6e`, hex-encoded `status-json`.

Reference-server response shape:

```json
{
  "report": "c2p-gdb-status",
  "report_version": 1,
  "state": "running",
  "sessions": 1,
  "non_intrusive": true,
  "thread": 1,
  "breakpoints": 0,
  "target": "c280",
  "configuration": "28069,67,66_JTAG",
  "target_description": true,
  "memory_map": true,
  "registers": 20,
  "software_breakpoints": true,
  "hardware_breakpoints_supported": true,
  "hardware_breakpoints_used": 0,
  "hardware_breakpoints": 2,
  "hardware_breakpoints_free": 2,
  "watchpoint_kinds": ["write", "read", "access"],
  "watchpoint_comparators": {"write": 1, "read": 1, "access": 2},
  "watchpoints_used": 0,
  "watchpoint_comparators_total": 2,
  "watchpoint_comparators_free": 2,
  "watchpoint_comparators_shared": true
}
```

The OpenOCD F28069 implementation reports the classic analysis-unit subset as
`watchpoint_kinds:["write","read"]` and `watchpoint_comparators` values of 1
for each kind; it does not claim `access` support.

Important wire detail: the reference server sends the JSON as console `O` output
followed by `OK`.  OpenOCD's generic `qRcmd` implementation normally returns a
bare hex output packet, which is valid RSP but is not what the C2Prog client
expects for this command.  The C28x `status-json` implementation therefore uses
the OpenOCD log-output path so the client receives `O` output plus `OK`.

Observed states include `halted`, `breakpoint`, `running`, `free-running`,
`disconnected`, `error`, and `unknown`.  Optional stop details include
`stop_reason`, `watch_kind`, `watch_address`, and on some devices `watch_pc`.

## 8. Memory map and vFlash observations

The reference F28069 simulator memory map is:

```xml
<memory-map>
  <memory type="flash" start="0x3d7800" length="0x400">
    <property name="blocksize">0x2</property>
  </memory>
  <memory type="flash" start="0x3d8000" length="0x20000">
    <property name="blocksize">0x2</property>
  </memory>
</memory-map>
```

The addresses and lengths are in C28x word-address units.  Do not interpret the
`blocksize` value as the hardware flash-sector size; real sectors are much
larger.  It is recorded here exactly as observed and needs further analysis
before copying semantics into OpenOCD.

`gdb.flash_erase(addr, n)` emits the arguments without client-side LAU
conversion:

```text
vFlashErase:003d8000,00000100
```

`gdb.flash_write(addr, byte_table)` emits standard binary `vFlashWrite` data:

```text
vFlashWrite:003d8000:<binary bytes>
```

The client API takes byte values, not 16-bit word values.  For a C28x word
`0x1234`, the Lua table contains `{0x34, 0x12}`.

C2Prog documentation explicitly says the `gdb.flash_*` methods require a server
implementing vFlash packets, "such as OpenOCD"; `c2p-gdb-server` itself does
not implement them.  This makes vFlash a deliberate interoperability point for
OpenOCD.

## 9. OpenOCD integration map

### Already aligned / validated

- C28x word addresses with byte-stream payloads
- little-endian 16-bit words in memory packets
- software ESTOP0 breakpoints in RAM
- legacy `c` and `s` run control
- Ctrl-C interruption of an outstanding continue
- target XML accepted by `c2p-gdb`
- 32-bit transfer width for PC/RPC
- 20-register GDB layout
- `status-json` monitor compatibility for basic state and breakpoint counts

### High-value remaining work

1. Flash driver status: implemented.  `src/flash/nor/c28x_f28069.c` exposes a
   native flash bank using the validated F28069 JTAG RAM kernel.  The generated
   memory map uses word units (`0x003d8000`, length `0x20000`, blocksize
   `0x4000`), and hardware validation passed for multi-packet contiguous
   `vFlashWrite` data plus erase/restore of a blank sector.  OpenOCD's flash
   core now accounts for the C28x two-host-byte addressable unit when merging
   image sections and padding erase runs.
2. Hardware breakpoint status: implemented for the two classic analysis units.
   `Z1` programming uses the memory-mapped AU registers, and live validation
   halts at the requested word address with a `T05` stop reply.  Write/read
   watchpoints through `Z2`/`Z3` are likewise implemented and validated.
3. Implement ERAD watchpoints/breakpoints on ERAD-equipped parts, combined
   access watchpoints, and address+data-qualified watchpoints.
4. Add regression scripts comparing live OpenOCD behavior with the simulator
   reference.  Packet captures should use `scripts/rsp_tap_proxy.py`.
5. Validate ELF/COFF symbol and source-line methods (`gdb.run_to_line`,
   `gdb.where`, `gdb.backtrace`) using a C28x executable with debug information.
6. Optimize native flash data transfer further.  The validated reliability-
   oriented memory-unit write loop programs a full 32 Ki-host-byte sector at
   about 6.2 KiB/s, including erase, transfer, programming, and verify.
   Patched software breakpoint bytes are already hidden from external memory
   reads and preserved when writes overlap an active breakpoint.

## 10. Live non-destructive test method

`scripts/c2p_live_test.lua`:

1. Saves four words at RAM `0x400..0x403`, PC, and ACC.
2. Writes four `SUBB ACC,#1` instructions (`0x1901`).
3. Sets ACC to 5 and PC to `0x400`.
4. Uses `gdb.run_to(0x403, 2000)`.
5. Single-steps one more instruction.
6. Restores memory, PC, and ACC even when the test body raises an error.

It validates register access, memory access, software breakpoints, continue,
stop reporting, and stepping without touching flash.
