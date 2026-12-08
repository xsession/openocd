# VS Code Cortex-Debug With OpenOCD MCU Targets

This repository supports Cortex-Debug as a VS Code frontend for OpenOCD-backed
targets beyond classic Cortex-M boards. The reliable pattern is to let OpenOCD
own the probe and target setup, then attach Cortex-Debug through
`servertype: "external"`.

## Supported Shapes

| Target family | Cortex-Debug mode | Required GDB | SVD source |
| --- | --- | --- | --- |
| dsPIC30F through PICkit 4 / ICD 4 RI4 | `targetCore: "dspic"`, managed OpenOCD or external attach | `pic30-elf-gdb` | `svd/microchip/*.svd` |
| AVR through native OpenOCD target support | External attach | `avr-gdb` | Optional or none |
| TI C2000 C28x | Managed OpenOCD wrapper or external attach | `gdb-multiarch` plus the RV32 compatibility proxy | `svd/ti/tms320f*.svd` |
| Mixed or multi-core MCU | One external attach per OpenOCD GDB port | One GDB per core ISA | One SVD per core |

Cortex-Debug's built-in `openocd` server mode is still best for ordinary
Cortex-M boards. Use `external` for PIC, AVR, C2000 and heterogeneous devices
because those sessions need explicit GDB paths, OpenOCD target scripts, and
sometimes non-ARM reset semantics.

A screenshot walkthrough of a dsPIC session with the peripheral, memory and
RTOS views, against the Renode dsPIC30F5011 model, is in
[dsPIC in VS Code](vscode_dspic_cortex_debug_tools.md).

## Start OpenOCD First

Start exactly one OpenOCD process for one physical probe. For multi-core parts,
that one OpenOCD process must create every core target and expose one GDB port
per core.

Examples:

```powershell
.\artifacts\windows\openocd-windows-x86_64\openocd.cmd `
  -f programmer/microchip/pickit4-ri4.cfg `
  -c "init"
```

```powershell
.\artifacts\windows\openocd-windows-x86_64\openocd-xds100v2.cmd `
  -f board/ti/launchxl-f28069m-xds100v2.cfg `
  -c "init"
```

```powershell
.\artifacts\windows\openocd-windows-x86_64\openocd-xds100v3.cmd `
  -f board/ti/tms320f28m35x-xds100v3.cfg `
  -c "init; targets"
```

Then attach VS Code with one of the launch configurations from:

```text
externals/cortex-debug/support/openocd-mcu-launch-examples.json
```

Optional server tasks are available here:

```text
externals/cortex-debug/support/openocd-server-tasks.json
```

## Multi-Core Rule

Use a VS Code compound launch only for the debug frontends. Do not let every
debug configuration start its own OpenOCD process. The safe model is:

```text
one USB/JTAG probe
one OpenOCD process
one OpenOCD target per core
one GDB port per core
one Cortex-Debug attach configuration per GDB port
```

For heterogeneous devices such as F28M35x, the Cortex-M3 session can use
`arm-none-eabi-gdb`; the C28x session cannot use a native C28x GDB because
mainstream GDB does not provide TMS320C28x support. The experimental
`contrib/c28x_c2prog_interop/scripts/c28x_gdb_rsp_proxy.py` therefore sits
between Cortex-Debug and OpenOCD and presents an RV32-shaped register model to
`gdb-multiarch`. This supports run control, memory/register access, monitor
flash commands, hardware breakpoints, and source line information after `set
osabi none`. It does not provide meaningful C28x disassembly or reliable stack
unwinding.

For an F28069-specific experimental setup,
`contrib/c28x_c2prog_interop/scripts/cortex_debug_openocd_wrapper.exe` can be
used as Cortex-Debug's `serverpath` with `servertype: "openocd"`. The wrapper
starts real OpenOCD internally, exposes the compatibility proxy on the GDB port
allocated by Cortex-Debug, and copies the F28069 SVD into the workspace. This
removes the need for a manual OpenOCD/proxy pre-launch task.

Linked TI C28x COFF `.out` files often contain standard DWARF sections. Use
`contrib/c28x_c2prog_interop/scripts/c28x_coff_to_gdb_debug_elf.py` to build a
synthetic RV32 ELF containing those sections plus the linker symbols, then use
that ELF as Cortex-Debug's `executable`. This provides function names, source
line tables, file/line breakpoints, and some variable/type information through
stock `gdb-multiarch`. The validated F28069 bootloader session stopped at
`main.c:69` on real hardware through Cortex-Debug's debug adapter.

The compatibility workflow is still not native C28x debugging:

- disassembly is RV32 nonsense;
- stack unwinding is unreliable;
- variable values depending on C28x register DWARF expressions can be wrong;
- use `set print frame-arguments none` in the C28x GDB init file so GDB does
  not implicitly evaluate incompatible frame-argument locations;
- use LLVM `llvm-objdump`/`llvm-nm` rather than the x86-only msys binutils when
  reading the RV32 compatibility ELF.

A Cortex-Debug source patch for `"targetCore": "c2000"` is maintained in the
`externals/cortex-debug` submodule. It prevents Cortex-M-only defaults such as
automatic `monitor halt`/`reset halt` commands and the `arm-none-eabi` toolchain
assumption from being applied to C2000 sessions, but it does not replace the
required GDB compatibility proxy.

`"targetCore": "dspic"` does the same for Microchip dsPIC, but needs no proxy:
OpenOCD serves `pic30-elf-gdb` directly, so cortex-debug can start OpenOCD
itself (`servertype: "openocd"`) with `board/microchip/dspic30f5011-pickit4.cfg`.
See [dsPIC support](../targets/microchip_dspic_support.md).

## Extension Snippets

The vendored Cortex-Debug package includes OpenOCD snippets for:

- `Cortex Debug: OpenOCD External Generic MCU`
- `Cortex Debug: OpenOCD PIC/dsPIC PICkit4`
- `Cortex Debug: OpenOCD dsPIC PICkit4 (launch)`
- `Cortex Debug: OpenOCD AVR`
- `Cortex Debug: OpenOCD C2000`
- `Cortex Debug: OpenOCD Multi-core attach`

These snippets intentionally use `servertype: "external"` and
`overrideAttachCommands`, so they avoid Cortex-M-only assumptions while still
using Cortex-Debug's register, memory, disassembly and peripheral views when
the selected GDB and SVD support the target.

## Address Units

Set `memoryAddressUnitBytes` in each launch configuration so memory and
peripheral reads use the target architecture's address step:

```json
{
  "memoryAddressUnitBytes": 1
}
```

Use `1` for byte-addressed targets such as ARM Cortex-M and AVR. The correct
setting for a word-addressed target depends on the OpenOCD backend's remote
address convention. The C28x backend accepts C28x word addresses directly in
RSP packets, so use `1` for C28x and keep SVD/map addresses in the word units
printed by the C2000 linker. The dsPIC backend also takes `1`: data memory
is byte-addressed and program memory appears at `0x01000000 + 2 * PC`.
Backends that instead expose a byte-expanded memory model require `2`.

For C28x, memory payload bytes are only a transfer encoding: each pair of
little-endian RSP bytes represents one 16-bit target word. Do not double the
word address before sending an RSP memory or breakpoint packet to OpenOCD.
