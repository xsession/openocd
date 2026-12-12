# AVR 8-bit support (megaAVR, tinyAVR)

The `avr8` target lets `avr-gdb` debug and program 8-bit AVR parts through OpenOCD.

!!! warning "Not hardware-verified"
    No AVR board or probe has been used with this code. It was tested in software only, see
    [Software test](#software-test). The virtual probe was written from the same sources as the driver, so a
    misread of the protocol would not show in the test. Expect to find problems on the first real probe.

| Link | Probe | Interfaces | Debug | Programming |
|---|---|---|---|---|
| `edbg-hid` | Atmel-ICE, Power Debugger, JTAGICE3 (firmware 3), EDBG/mEDBG/nEDBG boards, PICkit 4 and Snap in **AVR mode** | debugWIRE, megaAVR JTAG, UPDI | yes | yes |
| `edbg-tcp` | the same protocol over TCP (virtual probe) | same | yes | yes |
| `serialupdi` | any USB-UART with TX and RX joined | UPDI | **no** | yes |
| none | PICkit 4, ICD 4, Snap in **PIC (MPLAB) mode** | - | no | no, [see below](#pickit-4-in-pic-mode) |

Parts: the ATtiny and ATmega device packs (213 devices; `avr8 devices` prints them once the target exists). Parts
that only have TPI (ATtiny4/5/9/10/20/40/102/104) cannot be debugged by any tool. ISP is not implemented, so it
cannot set the DWEN fuse: enable debugWIRE with another tool first. AVR Dx/Ex parts and XMEGA are not covered.

## Use

```sh
openocd -f interface/microchip/avr8-edbg.cfg -c "set AVR8_DEVICE ATmega328P" -f target/microchip/avr8.cfg
avr-gdb app.elf -ex "target extended-remote :3333" -ex "monitor reset halt" -ex load -ex "break main" -ex continue
```

Interface files, all in `tcl/interface/microchip/`:

- `avr8-edbg.cfg`: USB probe, Atmel-ICE by default. `set AVR8_PID 0x2175` for a Curiosity Nano; the file lists the
  others. `AVR8_SERIAL` selects one of several.
- `avr8-edbg-tcp.cfg`: `AVR8_HOST`, `AVR8_PORT`.
- `avr8-serialupdi.cfg`: `AVR8_TTY`, `AVR8_BAUD`.

`target/microchip/avr8.cfg` needs `AVR8_DEVICE`; `AVR8_INTERFACE` (`debugwire`, `jtag`, `updi`) and `AVR8_CLOCK`
(kHz) are optional. Use a current `avr-gdb` (tested: 15); the 7.8 of the Arduino tools was not tested here.

GDB sees the usual AVR address map, also usable from OpenOCD commands:

| Address | Memory | Writable |
|---|---|---|
| `0x000000` | flash | whole pages, through a one-page cache |
| `0x800000` | data space | yes |
| `0x810000` | EEPROM | yes |
| `0x820000`, `0x830000` | fuses, lock bits | UPDI and JTAG |
| `0x840000` | signature | no |
| `0x850000` | user row | UPDI |

The last flash page is written when the core is resumed, stepped or reset. After `load_image`, run `avr8 flush`.
`avr8 erase` does a chip erase (not over debugWIRE).

### Limits

- One hardware breakpoint (`hbreak`). `break` uses the probe's software breakpoints, which rewrite flash.
- No watchpoints: the codes of the data-breakpoint modes are not in the public sources used.
- On debugWIRE, fuses and lock bits cannot be written (a property of the interface).
- After programming over UPDI or JTAG the core restarts from reset; GDB's `load` sets the PC after that.
- A locked UPDI part is reported, not unlocked.

### VS Code (cortex-debug)

`examples/microchip/avr8-cortex-debug.launch.json` uses `"targetCore": "custom"`. It has not been run in VS Code.

## Serial UPDI

Wiring: UART RX to the UPDI pin, UART TX to the UPDI pin through a resistor (about 470 ohm to 1 kohm), common ground.

```sh
openocd -c "set AVR8_TTY /dev/ttyUSB0; set AVR8_DEVICE ATtiny1614" -f interface/microchip/avr8-serialupdi.cfg \
    -f target/microchip/avr8.cfg -c init -c "load_image app.elf" -c "avr8 flush" -c "verify_image app.elf" -c shutdown
```

This link programs flash, EEPROM, fuses and the user row and reads memory. **It cannot halt, step or set
breakpoints.** The UPDI chapter of the data sheets describes programming and memory access, but not the on-chip debug
module, and Microchip's `pymcuprog` reaches that module only through an EDBG probe. GDB can connect and `load`; the
registers read as 0 and `continue` is refused. The part runs when OpenOCD exits.

Only NVM controller version 0 (tinyAVR 0/1/2-series, megaAVR 0-series) is supported; other versions are refused.
Not implemented on Windows.

## PICkit 4 in PIC mode

A PICkit 4 has two firmware modes. In AVR mode (USB `03eb:2177`) it is an EDBG probe, so `avr8-edbg.cfg` with
`AVR8_PID 0x2177` is the intended way. In PIC (MPLAB) mode (USB `04d8:9012`) it speaks RI4, the protocol behind this
fork's [`mchp_ri4` target](microchip_dspic_support.md), and **AVR debugging in that mode is not implemented**.

What was found, from files that MPLAB X installs as data (PICkit4_TP 2.0.1722; no program code was examined and no
probe was used):

- The tool pack's `scripts.xml` has script sets for AVR parts. Debug scripts exist for UPDI (`EnterDebugMode_UPDI`,
  `Halt_UPDI`, `Run_UPDI`, `SingleStep_UPDI`, `GetPC_UPDI`, `SetPC_UPDI`, `SetHWBP_UPDI`, `GetHaltStatus_UPDI`,
  `ReadMem8_UPDI`), debugWIRE (`..._dW`, plus `GetCoreRegs_dW`) and megaAVR JTAG (`..._JTAG`).
- `mchp_ri4` can load and run named scripts and has a `-script-suffix` option, so the transport is in place.

What is missing, because no public document gives it:

1. The meaning, number and units of each script's parameters (PC in words or bytes, breakpoint slot, memory length).
2. The format of the replies: `GetHaltStatus`, `GetPC`, `GetCoreRegs`.
3. Registers on UPDI: there is no `GetCoreRegs_UPDI`, so they must come from memory reads of an undocumented module.
4. The order of calls: which entry script, when the speed is set, how flash programming and debugging alternate.
5. Software breakpoints: there is no script for them. The JTAG set has partial-flash scripts
   (`WriteOcdProgmemPreOne_JTAG` and so on) whose use is not described.

These could be worked out by observing a PICkit 4 with a real AVR board, which was outside this work.

## Software test

`contrib/avr8/` holds the tests; no USB device is opened.

```sh
export OPENOCD=build/openocd AVR_GDB=avr-gdb RENODE="dotnet Renode.dll" PLATFORMS=<renode>/platforms/cpus/microchip
python3 contrib/avr8/test_avr8_renode.py atmega328p=a.elf atmega1284p=b.elf atmega4809=c.elf attiny1614=d.elf
python3 contrib/avr8/test_avr8_updi.py
```

- `test_avr8_renode.py`: avr-gdb, OpenOCD, `virtual_edbg.py` (EDBG probe over TCP) and Renode's AVR model with empty
  flash. Checks `load` and `compare-sections`, breakpoints in `main` and in a timer interrupt, `stepi`, register,
  SRAM and EEPROM access, `hbreak` and its limit, run and halt. Passes for debugWIRE (ATmega328P, ATtiny85), JTAG
  (ATmega1284P) and UPDI (ATmega4809, ATtiny1614). Needs a Renode with AVR support.
- `test_avr8_updi.py`: the serial link against `fake_updi.py`, a UPDI device on a pseudo-terminal. Checks flash,
  EEPROM, fuse, signature, start by BREAK, and that a wrong device is refused.

Not covered by any test: the USB HID transport, real timing, chip erase, lock bits, the user row, parts with more than
64 KB of flash over UPDI, and fuse writes through an EDBG probe.

## Sources

The EDBG protocol and the UPDI sequences follow Microchip's MIT-licensed
[pyedbglib](https://pypi.org/project/pyedbglib/) and [pymcuprog](https://pypi.org/project/pymcuprog/); no code was
copied. `src/target/avr8_devices.inc` is generated by `contrib/avr8/gen_avr8_devices.py` from the ATDF files of
Microchip's ATtiny and ATmega device packs (Apache-2.0).

Points the sources leave open, to check first on hardware: whether breakpoint addresses are in bytes (assumed) or
words, the boot-section field of the debugWIRE/JTAG device descriptor, EEPROM writes over UPDI while debugging, and
page erase before each page write on JTAG and UPDI.
