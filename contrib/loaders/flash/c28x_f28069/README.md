# TMS320F28069 JTAG flash kernel

This directory contains the editable RAM-resident flash programmer used by
OpenOCD's native TMS320F28069/C28x flash driver.  It uses TI's editable F2806x
flash API, but the transport is JTAG/OpenOCD rather than TI's SCI/UART serial
kernel.

The generated kernel is embedded in `src/target/c28x_f28069_flash_kernel.inc`
and loaded by OpenOCD itself.  End users do not need Python, C2Prog, SCI boot
mode, or a UART connection for normal flash programming.  The Python host in
this directory remains useful for standalone kernel development and regression
testing.

The kernel and host synchronize through a memory mailbox and `ESTOP0` debug
halts.  The host never performs JTAG memory accesses while a flash
erase/program/verify API operation is active.

## Important safety warning

Flash erasing is destructive.  The host infers and erases every sector touched
by the input image.  For the F28069 each sector is 0x4000 sixteen-bit words.
Sector A also contains the boot entry and CSM password locations at the top of
flash.  The host refuses to program nonzero CSM password words unless
`--allow-csm` is explicitly supplied.  Incorrect CSM values can permanently
lock the device.

Always keep a backup before experimenting.  A raw JTAG backup of sector A can
be taken while the CPU is halted.  With the batched memory-read path and the
validated 6 MHz XDS100v2 clock, reading a complete 16 Ki-word sector
(32 Ki host bytes) took about 1.4 s in the validation environment.

## Prerequisites

1. OpenOCD must already be running with a working C28x target, for example:

   ```sh
   .build/cmake-native/openocd.exe -s tcl \
     -f board/ti/tms320f28069-xds100v2.cfg \
     -c init
   ```

   The RSP server must be reachable at `127.0.0.1:3333` (or pass `--host` and
   `--port`).

2. TI's C2000 compiler and C2000Ware must be installed.  The defaults are:

   ```text
   C:\ti\ccs2040\ccs\tools\compiler\ti-cgt-c2000_22.6.3.LTS
   C:\ti\c2000\C2000Ware_5_04_00_00
   ```

   Override with `C2000_CGT` and `C2000WARE` if needed.

## Native OpenOCD usage

With the target configuration's `c28x_f28069` bank, use normal OpenOCD monitor
commands.  C28x addresses are 16-bit word addresses, while binary payloads are
byte streams with two little-endian bytes per word.  For example, sector F
starts at word address `0x3e0000` and is bank sector index 2:

```tcl
flash banks
flash write_image erase .build/image.bin 0x3e0000 bin
flash erase_sector 0 2 2
```

The same bank is exposed through `qXfer:memory-map:read` and the standard GDB
`vFlashErase`/`vFlashWrite`/`vFlashDone` packets.  See
`docs/targets/ti_c2000_support.md` for the complete safety and validation
notes.

## Build the kernel

```sh
py -3 contrib/loaders/flash/c28x_f28069/build_kernel.py
```

The default output is:

```text
.build/c28x_jtag_flash_kernel/c28x_jtag_flash_kernel.txt
```

The kernel links TI's recommended software flash API
(`Flash2806x_API_wFPU_Library.lib`) directly into zero-wait-state SARAM.  Do
not use the older Boot ROM API-table variant on revision-1 silicon: during
hardware validation it entered erase but did not complete, while the software
API completed erase/program/verify successfully.

## Non-destructive smoke test

This loads the kernel and executes only a mailbox ping; it does not erase or
program flash:

```sh
py -3 contrib/loaders/flash/c28x_f28069/c28x_flash_program.py smoke
```

Expected output ends with:

```text
C28X-JTAG-KERNEL-SMOKE-PASS
```


## Native OpenOCD monitor command

The validated kernel is also embedded in the C28x target backend as
`src/target/c28x_f28069_flash_kernel.inc`.  A running OpenOCD built from this
repository can program a TI SCI8 boot image without the Python host script:

```tcl
c28x f28069_program_sci8 E:/path/to/application.sci8.txt run
```

Arguments after the image are optional:

- `run` jumps to the boot image entry point after successful programming;
- `allow_csm` permits nonzero writes to the CSM password words (dangerous).

The command performs the same destructive sector erase as the Python host.
Successful completion prints:

```text
C28X-F28069-FLASH-PROGRAM-PASS
```

Regenerate the embedded kernel include after rebuilding the kernel with:

```sh
py -3 contrib/loaders/flash/c28x_f28069/generate_kernel_include.py
```

## Program an application

The input may be either:

- a TI `.out` executable, converted locally with `hex2000 -boot -sci8 -a`, or
- an already generated SCI8 ASCII boot `.txt` image.

Example:

```sh
py -3 contrib/loaders/flash/c28x_f28069/c28x_flash_program.py \
  program path/to/application.out --run
```

Or with an existing SCI8 image:

```sh
py -3 contrib/loaders/flash/c28x_f28069/c28x_flash_program.py \
  program path/to/application.sci8.txt --run
```

Successful programming ends with:

```text
C28X-FLASH-PROGRAM-PASS
```

Useful options:

```text
--sector-mask 0x01   override the inferred erase mask
--no-verify          skip the kernel-side verify pass
--run                jump to the boot image entry point after programming
--allow-csm          permit nonzero CSM password programming (dangerous)
```

## Validated hardware result

On a live TMS320F28069/XDS100v2 setup, the generated 263-word test application
was programmed into sector A and verified by the kernel.  After a hardware
`reset run`, the application executed directly from flash and repeatedly
updated its RAM counter.  Validation ended with:

```text
C28X-FLASH-PROGRAM-PASS
C28X-FLASH-RUN-PASS
C28X-FLASH-BOOT-PASS
```

## Files

- `c28x_jtag_flash_kernel.c` — RAM kernel and mailbox command loop
- `28069_jtag_flash_kernel_lnk.cmd` — RAM linker layout with software flash API
- `build_kernel.py` — TI toolchain build/hex conversion helper
- `c28x_flash_program.py` — OpenOCD RSP host loader/programmer
- `generate_kernel_include.py` — regenerates the embedded OpenOCD kernel image
