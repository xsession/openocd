# OpenOCD documentation

OpenOCD is the program between your debugger and your chip: it drives a JTAG or SWD probe, flashes
firmware, and serves GDB. This is the `xsession/openocd` fork. It is for embedded developers who need the
probes and chips below, or who want a graphical front end instead of typed commands.

What the fork adds to upstream OpenOCD:

- **OpenOCD Studio**: a graphical front end (browser or desktop window) that finds your probe, identifies
  the chip, launches OpenOCD, and flashes and debugs with buttons.
- **TI**: C2000 (C28x) targets, the dual-core F28M35x, MSPM0C1103/C1104, XDS100v2/v3 probes.
- **Microchip**: PICkit 2/3/4 and ICD 4 programming, native dsPIC30F debugging, AVR8 targets.
- **SVD files** for the added chips, and importers that write a VS Code debug setup for MPLAB X, Code
  Composer Studio and STM32 projects.
- **Packages** for Linux, Windows and macOS, built with Docker and CI.

Licence: GPL-2.0-or-later (see `COPYING`).

## Start here

1. [From probe to debug with OpenOCD Studio](studio/getting_started.md): plug in a probe, flash, halt and
   step, in ten minutes.
2. [Studio pages and files](studio/pages.md): what every page does, start commands, ports, links.
3. [Troubleshooting a debug session](studio/troubleshooting.md): the error messages and their fixes.
4. [First session on the command line](usage/first_session.md): the same without the Studio.

To build OpenOCD itself, see [Getting started](getting_started/overview.md). The authoritative OpenOCD
command and protocol manual remains the upstream-compatible [Texinfo manual](reference/legacy_manual.md).

## Build and deployment

- [Prerequisites](getting_started/prerequisites.md)
- [Quick start](getting_started/quickstart.md)
- [Docker packaging](deployment/docker_packaging.md)
- [Build troubleshooting](deployment/troubleshooting.md)
- [CI](deployment/ci.md)

## Embedded development

- [Configuration model](usage/configuration.md)
- [First session](usage/first_session.md)
- [Debuggers](usage/debuggers.md)
- [Support matrix](reference/support_matrix.md)

## Architecture and maintenance

- [C4 architecture overview](architecture/index.md)
- [Source map for contributors](architecture/source_map.md)
- [Build and release architecture](architecture/build_and_release.md)
- [Repository layout](development/repository_layout.md)
- [Adding a vendor, MCU, or programmer](development/adding_new_vendor_mcu_programmer.md)
- [Native non-ARM debug/flash porting guide](usage/native_debug_porting_guide.md)

## TI targets and probes

- [TMS320 family support](targets/ti_tms320_family_support.md)
- [C2000 support](targets/ti_c2000_support.md)
- [MSPM0C1103 support](targets/ti_mspm0c1103.md)
- [MSPM0C1104 support](targets/ti_mspm0c1104.md)
- [TI XDS100 programmer support](programmers/ti_xds100.md)
- [TI debug adapter support](development/ti_debug_adapters.md)
- [TI XDS110 usage](usage/xds110.md)
- [VS Code dual-core F28M35x debugging](usage/vscode_f28m35x_dual_core.md)
- [TMS320F28M35x debug findings](usage/tms320f28m35x_debug_findings.md)
- [Repo debug-server wrappers](development/debug_server_wrappers.md)
- [TI C2000 toolchain source](development/source_catalog.md)

## Microchip programmers
- [dsPIC support](targets/microchip_dspic_support.md)
- [AVR support](targets/microchip_avr_support.md)

- [PICkit 2/3/4 and ICD 4 integration](programmers/microchip_pickit_icd.md)
- [Microchip MDB GDB facade](usage/microchip_mdb_gdb_facade.md)
- [AVRDUDE programmer bridge](programmers/avrdude.md)
- [Microchip feature base](development/microchip_feature_base.md)

## Repository merge

- [Repository layout and ownership](development/repository_layout.md)
- [OpenOCD university course](openocd_course/readme.md)
- [Source catalog](development/source_catalog.md)
- [Adding a new vendor, MCU, and programmer](development/adding_new_vendor_mcu_programmer.md)
- [Zephyr-style support organization](development/zephyr_style_support_organization.md)
- [Vendor audit phased checklist](development/vendor_audit_phased_checklist.md)
- [TI vendor audit phase 1 triage](development/vendor_audit_phase1_ti_triage.md)
- [TI vendor audit phase 2 config result](development/vendor_audit_phase2_ti_config.md)
- [TI vendor audit phase 3 programmer result](development/vendor_audit_phase3_ti_programmer.md)
- [TI vendor audit phase 4 target attach result](development/vendor_audit_phase4_ti_target_attach.md)
- [TI vendor audit phase 5 flash result](development/vendor_audit_phase5_ti_flash_support.md)
- [TI vendor audit phase 6 board examples result](development/vendor_audit_phase6_ti_board_examples.md)
- [TI vendor audit phase 7 build regression result](development/vendor_audit_phase7_ti_build_regression.md)
- [TI vendor audit phase 8 documentation status](development/vendor_audit_phase8_ti_documentation_status.md)
- [Vendor audit phase 9 AVRDUDE and support index](development/vendor_audit_phase9_avrdude_support_index.md)
- [Vendor audit phase 10 backend and hardware queue](development/vendor_audit_phase10_backend_hardware_queue.md)
- [Vendor audit phase 11 support validation tooling](development/vendor_audit_phase11_support_validation_tooling.md)
- [AVRDUDE integration audit](development/avrdude_integration_audit.md)
- [OpenOCD vendor fork audit](development/openocd_vendor_fork_audit.md)
- [Unified feature manifest](development/merge_manifest.md)

## Development records

- [OpenOCD integration chat record - 2026-07-17](development/chat_record_2026_07_17.md)
- [XDS100v2 / LAUNCHXL-F28069M chat record - 2026-07-21](development/chat_record_2026_07_21.md)
