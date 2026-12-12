# xsession OpenOCD unified fork

**Unified release:** `2026.07.17`

This repository is a single coherent OpenOCD source tree containing the
cross-platform deployment work and the additional target, adapter, and
programmer support developed for the `xsession/openocd` fork.

## Included feature sets

### Texas Instruments

- TMS320/C2000 target-family definitions, generated device configurations, and
  generic scan helpers.
- C28x target/backend integration carried by the custom fork.
- Device presets for:
  - TMS320F28M35x
  - TMS320F28069
  - TMS320F280049
- XDS100v2 and XDS100v3 FTDI adapter configurations, including an experimental
  XDS100v2 SWD resistor-wiring configuration.
- Existing XDS110 support retained.
- MSPM0C1103 and MSPM0C1104 target configurations, with MSPM0C1103
  XDS110/CMSIS-DAP board files and an experimental MSPM0C1104 XDS100v2
  launch path.

See:

- [`docs/targets/ti_tms320_family_support.md`](docs/targets/ti_tms320_family_support.md)
- [`docs/targets/ti_c2000_support.md`](docs/targets/ti_c2000_support.md)
- [`docs/targets/ti_mspm0c1103.md`](docs/targets/ti_mspm0c1103.md)
- [`docs/targets/ti_mspm0c1104.md`](docs/targets/ti_mspm0c1104.md)

### Microchip programmers

OpenOCD Tcl commands and presets are included for:

- PICkit 2 through `pk2cmd`
- PICkit 3 through MPLAB IPECMD or legacy `pk2cmd`
- PICkit 4 through MPLAB IPECMD, with a separate CMSIS-DAP interface preset
- MPLAB ICD 4 through MPLAB IPECMD, with a separate CMSIS-DAP interface preset

The proprietary PIC/dsPIC ICSP algorithms and device databases are not copied
into this repository. The integration invokes an installed programming
backend while presenting one consistent OpenOCD command surface.

See [`docs/programmers/microchip_pickit_icd.md`](docs/programmers/microchip_pickit_icd.md).

### Build and deployment

- Native Linux and macOS build helpers.
- Docker-based Linux packages.
- Docker/MinGW Windows cross-packages.
- Docker Compose runtime support.
- GitHub Actions workflows.
- Udev rules covering the added TI and Microchip probes.
- VS Code and Cortex-Debug examples retained from the custom fork.

See [`docs/index.md`](docs/index.md) for the custom documentation index.
The source-grounded C4 model starts at
[`docs/architecture/index.md`](docs/architecture/index.md).
The rendered documentation is published at
<https://xsession.github.io/openocd/>.

## Clone and build

```console
git clone --recursive https://github.com/xsession/openocd.git
cd openocd
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel
ctest --test-dir build
```

Do not use a narrow `--enable-targets=` configuration when the additional
target backends are required.

## Cross-platform package build

The repository-level Docker and script helpers produce Linux and Windows
archives under `artifacts/`.

```console
docker compose -f docker/compose.yaml up --build
```

Or build all configured Docker targets:

```console
docker buildx bake -f docker/docker-bake.hcl all
```

Native macOS packaging is provided by:

```console
./docker/scripts/build-macos-package.sh
```

## Example: TI C2000 with XDS100v2

```console
openocd   -f interface/ftdi/xds100v2.cfg   -f target/ti/tms320f28069.cfg
```

Use `interface/ftdi/xds100v3.cfg` for an XDS100v3 probe.

## Example: PICkit 4 programming a dsPIC

```console
openocd   -f programmer/microchip/pickit4.cfg   -c "microchip device dsPIC33EP128GM604"   -c "microchip executable /opt/microchip/mplabx/mplab_platform/mplab_ipe/ipecmd.sh"   -c "microchip vdd external"   -c "microchip program build/firmware.hex"   -c shutdown
```

For most PIC and dsPIC parts the PICkit/ICD presets are programming bridges.
dsPIC30F parts are the exception: OpenOCD loads Microchip's debug executive over
a PICkit 4 or ICD 4 itself and serves GDB (`pic30-elf-gdb`) with halt, step,
breakpoints, registers and memory. See
[`docs/development/dspic30_debug.md`](docs/development/dspic30_debug.md) and
`examples/microchip/dspic30f5011-pickit4-debug.cfg`.
dsPIC33FJ parts use the same layer (`examples/microchip/dspic33fj128mc802-pickit4-debug.cfg`);
run, step, breakpoints, registers and memory work there (link with the device `.gld`, see the debug notes), also from VS Code with cortex-debug, including Live Watch while the program runs (`mchp_ri4 live_access`).

## Repository map

- `src/` and `tcl/` contain the OpenOCD implementation and installed runtime
  scripts.
- `examples/` contains copy-paste configurations and VS Code launch examples.
- `support/` contains curated hardware metadata and its validators.
- `testing/` contains regression harnesses; `tools/` contains maintainer and
  vendor integration tooling.
- `docker/` and `.github/workflows/` contain reproducible packaging and CI.

See [`docs/development/repository_layout.md`](docs/development/repository_layout.md)
before adding a new file or directory.

## Validation

The unified package is checked for:

- source-tree merge conflicts;
- missing feature files;
- Python tests for all Microchip programmer presets;
- CMake configure/build;
- OpenOCD compilation when the build environment provides all dependencies;
- archive checksums.

See [`docs/development/merge_manifest.md`](docs/development/merge_manifest.md) for the exact merge contents and
validation status.
