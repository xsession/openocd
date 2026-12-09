# TI XDS100v2 And XDS100v3 Programmer Support

This page records the support status for TI XDS100v2 and XDS100v3 probes in
this fork.

## Support Status

| Item | Status |
| --- | --- |
| Backend | Existing OpenOCD `ftdi` adapter driver |
| Transport | JTAG; experimental SWD with XDS100v2 resistor wiring |
| XDS100v2 config | `interface/ti/xds100v2.cfg` |
| XDS100v2 experimental SWD config | `interface/ti/xds100v2-swd.cfg` |
| XDS100v3 config | `interface/ti/xds100v3.cfg` |
| Auto config | `interface/ti/xds100.cfg` |
| Windows package helpers | `openocd-xds100v2.cmd`, `openocd-xds100v3.cmd` |
| Linux permissions | `contrib/99-openocd-xds100.rules` |

XDS100v2 and XDS100v3 are FTDI/MPSSE probes.  OpenOCD claims FTDI interface
`MI_00` for debug and leaves `MI_01` available for UART/auxiliary use.

## Experimental XDS100v2 SWD

`interface/ti/xds100v2-swd.cfg` uses the FTDI/MPSSE SWD backend through the
XDS100v2 TCK/TDI/TDO paths. It requires external target-side wiring: TCK to
SWCLK, TDO directly to SWDIO, and TDI through a 220-470 ohm series resistor to
SWDIO. TMS is not used. This is an experimental electrical workaround, not a
TI-supported XDS100v2 operating mode.

The first user of this path is MSPM0C1104:

```text
board/ti/mspm0c1104-xds100v2.cfg
```

See [MSPM0C1104 support](../targets/ti_mspm0c1104.md) for the full wiring,
LaunchPad isolation, validation, and troubleshooting notes.

## Windows Driver Binding

The Windows package includes libwdi/Zadig tools and wrapper scripts.  The
wrapper runs OpenOCD once, detects the common FTDI/libusb open failure, launches
the WinUSB installer as Administrator for `MI_00`, and then asks the user to
reconnect the probe.

Use:

```powershell
.\openocd-xds100v2.cmd -f board/ti/tms320f28069-xds100v2.cfg -c "init; shutdown"
.\openocd-xds100v3.cmd -f board/ti/tms320f28m35x-xds100v3.cfg -c "init; shutdown"
```

The wrapper also accepts OpenOCD-style `-s`:

```powershell
.\openocd-xds100v3.cmd -s .\share\openocd\scripts -f board/ti/tms320f28m35x-xds100v3.cfg -c "init; shutdown"
```

Expected driver-boundary error before WinUSB is installed:

```text
TI XDS100 on Windows needs a libusb-compatible driver on FTDI interface MI_00 only.
For XDS100v3, bind VID_0403&PID_A6D1&MI_00 to WinUSB; packaged helper: openocd-xds100v3.cmd
Leave MI_01 on the vendor/VCP driver if you use the probe's UART channel.
```

## C2000 Board Files

Discovery-only board files are available for the active C2000 lane:

```text
board/ti/tms320f280049-xds100v2.cfg
board/ti/tms320f280049-xds100v3.cfg
board/ti/tms320f28069-xds100v2.cfg
board/ti/tms320f28069-xds100v3.cfg
board/ti/tms320f28m35x-xds100v2.cfg
board/ti/tms320f28m35x-xds100v3.cfg
```

They are intentionally non-destructive at startup.  They do not erase,
program, unlock, or modify device security state merely by connecting.  The
TMS320F28069 target configuration now defines a native flash bank, so explicit
`flash write_image`, `flash erase_sector`, or GDB vFlash commands can erase
and program flash when the user requests them.

The TMS320F28069 XDS100v2 board files use TRST+SRST during JTAG startup.  The
direct C28x ICEMaker TAP otherwise preserves debug-scan state from the previous
OpenOCD session and subsequent chain validation can read an SSR-like value
instead of the device IDCODE.

## Tested Commands

Validated on Windows on July 21, 2026 with:

```text
OpenOCD 0.12.0+dev-snapshot (2026-07-21-10:49)
```

Package validation:

```powershell
.\artifacts\windows\openocd-windows-x86_64\bin\openocd.exe `
  -s .\artifacts\windows\openocd-windows-x86_64\share\openocd\scripts `
  -c "adapter ti list" `
  -c shutdown
```

Result: XDS100v2, XDS100v3, and XDS110 report `built=yes`.

Board validation:

```powershell
.\artifacts\windows\openocd-windows-x86_64\bin\openocd.exe `
  -s .\artifacts\windows\openocd-windows-x86_64\share\openocd\scripts `
  -f board/ti/tms320f28m35x-xds100v3.cfg `
  -c shutdown
```

Result: config load passed.

## Known Limits

- Real XDS100v2/v3 hardware attach was not completed in this validation run.
- The observed Windows boundary is driver binding: OpenOCD reaches FTDI/libusb
  and reports `LIBUSB_ERROR_NOT_FOUND` when `MI_00` is not bound to WinUSB.
- C2000 CPU debug control and native F28069 flash programming have been
  validated on XDS100v2 hardware.  Other C2000 devices and XDS100v3/XDS110
  probe combinations still need independent hardware validation.
