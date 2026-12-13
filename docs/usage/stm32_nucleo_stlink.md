# STM32 Nucleo boards over the on-board ST-LINK

NUCLEO-G071RB (STM32G071RB, Cortex-M0+) and NUCLEO-L476RG (STM32L476RG,
Cortex-M4) debug with OpenOCD's native support: the `hla`/`dapdirect` ST-LINK
driver, the Cortex-M target and the `stm32g0x` / `stm32l4x` flash drivers. No
vendor GDB server (ST-LINK_gdbserver, STM32CubeIDE) is involved.

Verified on hardware (ST-LINK/V2-1 firmware V2J31M21 and V2J41M27), with
`arm-none-eabi-gdb` 16.3 and with cortex-debug, both boards at once:

| | NUCLEO-G071RB | NUCLEO-L476RG |
| --- | --- | --- |
| Detected | Cortex-M0+ r0p1, 4 bkpt / 2 wpt, 128 KiB single bank | Cortex-M4 r0p1, 6 bkpt / 4 wpt, 1 MiB dual bank |
| GDB `load` (flash) | ok | ok |
| Break in `main`, functions, `SysTick_Handler` (backtrace through `<signal handler called>`) | ok | ok |
| `next`, `step`, `stepi`, `finish`, data watchpoint, `set var` | ok | ok |
| Memory reads while running (`monitor mdw`, cortex-debug Live Watch) | ok | ok |
| VS Code compound launch, one OpenOCD per probe | ok | ok |

## Files

| File | Purpose |
| --- | --- |
| `examples/st/nucleo-g071rb-stlink.cfg` | `board/st_nucleo_g0.cfg` plus probe selection by serial |
| `examples/st/nucleo-l476rg-stlink.cfg` | `board/st_nucleo_l4.cfg` plus probe selection by serial |
| `examples/st/nucleo-stm32-cortex-debug.launch.json` | cortex-debug launch, attach and compound configurations |
| `examples/st/fw/` | Register-level SysTick + LED (PA5) demo for both boards, `build.sh` |

## Several ST-LINKs on one host

Every Nucleo's ST-LINK has the same VID:PID (0483:374b), so OpenOCD takes the
first one it finds unless told otherwise. The example configs read the serial
from the Tcl variable or the environment variable `STLINK_SERIAL` and pass it
to `adapter serial`. Find the serials with:

```bash
ls /dev/serial/by-id/ | grep STLink
```

The serial is the hex string after `STM32_STLink_`.

## Command line

Build the demo (any `arm-none-eabi-gcc`; it needs no libc):

```bash
ARM_GCC_BIN=/path/to/arm-none-eabi/bin examples/st/fw/build.sh
```

Start one OpenOCD per board. Give each its own ports when both run:

```bash
openocd -s tcl -c "set STLINK_SERIAL <G071 serial>" -c "gdb port 3340" -c "telnet port 4450" -c "tcl port disabled" -f examples/st/nucleo-g071rb-stlink.cfg
```

```bash
STLINK_SERIAL=<L476 serial> openocd -s tcl -c "gdb port 3341" -c "telnet port 4451" -c "tcl port disabled" -f examples/st/nucleo-l476rg-stlink.cfg
```

Then debug:

```bash
arm-none-eabi-gdb examples/st/fw/build/nucleo-l476rg.elf -ex "target extended-remote :3341" -ex "monitor reset halt" -ex load -ex "monitor reset halt" -ex "break main" -ex continue
```

Programming without GDB:

```bash
openocd -s tcl -c "set STLINK_SERIAL <serial>" -f examples/st/nucleo-g071rb-stlink.cfg -c "program examples/st/fw/build/nucleo-g071rb.elf verify reset exit"
```

## VS Code (cortex-debug)

Copy `examples/st/nucleo-stm32-cortex-debug.launch.json` into
`.vscode/launch.json` and fill in the paths and the two serials. Notes:

- cortex-debug's `serialNumber` setting is not forwarded to OpenOCD (only to
  J-Link, ST-LINK gdbserver and st-util). The examples therefore set
  `STLINK_SERIAL` through `openOCDPreConfigLaunchCommands`.
- The compound "Both NUCLEO boards" starts two OpenOCD processes, one per
  probe; cortex-debug picks free GDB/telnet/Tcl ports for each.
- cortex-debug allows Live Watch in one session at a time; the second session
  of the compound shows an error toast and runs without it.
- SVD files are not bundled. Take `STM32G071.svd` and `STM32L4x6.svd` from
  ST's device packs and set `svdFile` for the peripheral view.

## Notes

- `board/st_nucleo_l4.cfg` uses `srst_only srst_nogate`; after reset the
  L476 runs from MSI 4 MHz and OpenOCD drops SWD to 480 kHz, so flashing is
  slower than on the G071 (1.8 MHz).
- The ST-LINK/V2-1 firmware here reports API v2; OpenOCD warns
  `Unable to match requested speed`, which is harmless.
