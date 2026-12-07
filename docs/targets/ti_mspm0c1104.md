# TI MSPM0C1104

`target/ti/mspm0c1104.cfg` is a thin device wrapper around OpenOCD's generic
`target/ti/mspm0.cfg` support.

The MSPM0C1104 has a Cortex-M0+ CPU, 16 KiB of flash and 1 KiB of SRAM. The
wrapper limits the OpenOCD work area to the available 1 KiB SRAM. Flash
geometry is not hard-coded because the MSPM0 flash driver reads the device and
factory information registers at probe time. The wrapper also selects the
MSPM0C1104 DPv2 SWD ID, `0x6ba02477`.

## XDS100v2 SWD status

`board/ti/mspm0c1104-xds100v2.cfg` is **experimental** and is not the stock
XDS100v2 JTAG operating mode. The XDS100v2 hardware was designed as a JTAG
probe, while MSPM0 devices support only SWD. This configuration uses OpenOCD's
FTDI/MPSSE SWD implementation through the XDS100v2 TCK/TDI/TDO signal paths.

The combination is config-load validated in this repository, but it still
requires real-probe/real-target validation. A native SWD probe such as XDS110
or CMSIS-DAP remains the recommended option.

## Required XDS100v2 wiring

Use the logical target-connector signals. Connector pin numbers differ between
XDS100v2 products and adapter cables, so identify the signals rather than
copying pin numbers blindly.

| XDS100v2 signal | MSPM0C1104 signal | Notes |
| --- | --- | --- |
| TCK | SWCLK | Required |
| TDO | SWDIO | Required; connect directly |
| TDI | SWDIO | Required; connect through a 220-470 ohm series resistor |
| nSRST | NRST | Optional, strongly recommended |
| TVD/VTREF | Target VDD | Required target-voltage sense; it is not a probe power output |
| TDIS | GND | Required target-presence input; connect directly to target GND, not through a pull-down resistor |
| GND | GND | Required |

Do **not** connect XDS100v2 TMS to SWDIO for this configuration. Although
SWDIO is the TMS pin on many native ARM probes, the FTDI MPSSE SWD backend
uses the TDI pin as its output data path and the TDO pin as its input data
path. The series resistor is required because the XDS100v2 target-side TDI
driver is not tri-stated during SWD read turnaround.

Leave nTRST, RTCK, EMU0, and EMU1 unconnected unless the target board design
explicitly uses them.

### LP-MSPM0C1104 note

LP-MSPM0C1104 already contains an onboard XDS110. If an external probe is
attached at the J101 isolation area, open the XDS110-side SWDIO, SWCLK, and
NRST jumpers first and connect only to the target side. Do not let the onboard
XDS110 and external XDS100v2 drive the SWD lines simultaneously. Consult the
LaunchPad schematic for the exact J101 target-side positions.

## Smoke test

```console
openocd -s ./tcl -f board/ti/mspm0c1104-xds100v2.cfg \
  -c init \
  -c "reset halt" \
  -c "flash probe 0" \
  -c "flash info 0" \
  -c shutdown
```

Expected minimum result: Cortex-M0+ identification, a successful halt, and a
16 KiB main-flash bank reported by the MSPM0 flash driver.

If the DAP does not respond or every SWD read returns junk, first lower the
clock:

```console
openocd -s ./tcl -f board/ti/mspm0c1104-xds100v2.cfg \
  -c "adapter speed 100" \
  -c init \
  -c "reset halt" \
  -c shutdown
```

Programming uses the normal OpenOCD form after the smoke test passes:

```console
openocd -s ./tcl -f board/ti/mspm0c1104-xds100v2.cfg \
  -c "program firmware.elf verify reset exit"
```

## Other probes

The target file is probe-independent. For example, an XDS110 or CMSIS-DAP
probe can use it directly:

```console
openocd -s ./tcl -f interface/xds110.cfg -f target/ti/mspm0c1104.cfg
openocd -s ./tcl -f interface/cmsis-dap.cfg -f target/ti/mspm0c1104.cfg
```

## Known limits

- XDS100v2 SWD is an electrical workaround, not a TI-supported XDS100v2 mode.
- Some XDS100v2-compatible clones modify the CPLD or buffering and may not pass
  the TCK/TDI/TDO paths in the same way as the TI reference design.
- The MSPM0C1104 application can reassign or disable the SWD pins. Keep an
  early boot delay in firmware during development or use NRST-based recovery.
- Windows still requires the XDS100v2 FTDI debug interface, normally `MI_00`,
  to be bound to the libusb-compatible driver described in
  [TI XDS100 programmer support](../programmers/ti_xds100.md).
