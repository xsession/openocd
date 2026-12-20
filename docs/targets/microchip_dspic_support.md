# Microchip dsPIC support

dsPIC support follows the same plan as the TI C2000 work: OpenOCD owns the
probe and the core, GDB talks to OpenOCD, and cortex-debug is the VS Code
frontend with a non-Cortex core profile. The difference is that dsPIC needs no
GDB proxy: OpenOCD serves `pic30-elf-gdb` (embeddyn `tools/gdb-dspic`), which
knows the real register set, so disassembly, unwinding and variables work.

| | TI C2000 / C28x | Microchip dsPIC30F |
| --- | --- | --- |
| Probe | XDS100v2/v3, XDS110 (JTAG) | PICkit 4, ICD 4 (native RI4 USB) |
| OpenOCD target | `c28x` | `mchp_ri4_bridge`, family `DSPIC30F` (`src/target/mchp_ri4_dspic30.c`) |
| Target config | `target/ti/tms320f*.cfg` | `target/dspic30f-ri4.cfg` |
| Board configs | `board/ti/*.cfg` | `board/microchip/dspic30f5011-pickit4.cfg`, `-icd4.cfg` |
| GDB | `gdb-multiarch` through the RV32 proxy | `pic30-elf-gdb`, direct |
| cortex-debug | `"targetCore": "c2000"` | `"targetCore": "dspic"` |
| `memoryAddressUnitBytes` | 1 (C28x word addresses) | 1 (GDB addresses bytes) |
| SVD | `svd/ti/tms320f*.svd` | `svd/microchip/dspic*.svd` |

## Status

Debugging is verified on a dsPIC30F5011 with a PICkit 4 (2026-12-07): ICSP
programming, debug executive load, run control, registers, data and program
memory, software breakpoints, and a cortex-debug launch session. On
2026-12-08 a full production application was debugged the same way with
`"targetCore": "dspic"`, both from pic30-elf-gdb and from cortex-debug. ICD 4 uses
the same code but has not been tried. dsPIC33 and PIC24 parts are programmed
through `target/dspic33-ri4.cfg`; their debug executive is not implemented
yet. Protocol details are in [dsPIC30F debugging](../development/dspic30_debug.md).

## OpenOCD

```bash
openocd -s tcl \
  -c "set MCHP_RI4_SCRIPTS /path/to/PICkit4_TP/<ver>/firmware/scripts.xml" \
  -c "set MCHP_RI4_DEBUG_EXEC /path/to/PICkit4_TP/<ver>/firmware/RIDE_02_020106.hex" \
  -c "set MCHP_RI4_VDD 5.0" \
  -f board/microchip/dspic30f5011-pickit4.cfg
```

For another dsPIC30F, set `MCHP_RI4_PROCESSOR` (the device name used in the
scripts catalog) and `MCHP_RI4_PROGRAMMER` (`pickit4` or `icd4`), then source
`target/dspic30f-ri4.cfg`.

## cortex-debug

`"targetCore": "dspic"` in the xsession cortex-debug fork
(`externals/cortex-debug`):

- defaults `toolchainPrefix` to `pic30-elf`;
- sends `monitor reset halt` on launch and reset and `monitor halt` on attach
  (the dsPIC target implements both), without the Cortex-M
  `gdb_sync`/`stepi` workaround;
- turns SWO and RTT off unless `"allowCortexOnlyFeatures": true`;
- disassembles in 4-byte instruction words.

Use `servertype: "openocd"` to let cortex-debug start OpenOCD, or
`servertype: "external"` to attach to a running one. Examples:

- `examples/microchip/dspic30f5011-cortex-debug.launch.json` (PICkit 4 and
  the embeddyn Renode model);
- `externals/cortex-debug/support/openocd-mcu-launch-examples.json`;
- the snippets "Cortex Debug: OpenOCD dsPIC PICkit4 (launch)" and
  "Cortex Debug: OpenOCD PIC/dsPIC PICkit4".

`load` writes flash through the debug executive but skips configuration
words. To program the whole image, including them, override the launch:

```json
"overrideLaunchCommands": [
    "monitor mchp_ri4 program mchp.cpu ${workspaceFolder}/build/app.hex verify",
    "monitor reset halt"
]
```

## Limits

- The debug executive only works while the core is halted, so Live Watch
  and RTT cannot read memory while the program runs.
- Two hardware breakpoints exist on the chip but are not implemented;
  breakpoints are written into flash.
- cortex-debug gives OpenOCD 10 s to start listening; loading the debug
  executive the first time fits within that.
