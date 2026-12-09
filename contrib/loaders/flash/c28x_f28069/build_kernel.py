#!/usr/bin/env python3
"""Build the C28x F28069 JTAG flash kernel with TI's C2000 toolchain."""
import os
import pathlib
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent
OUT = pathlib.Path(os.environ.get("C28X_KERNEL_BUILD", "E:/GIT/openocd/.build/c28x_jtag_flash_kernel"))
CGT = pathlib.Path(os.environ.get("C2000_CGT", "C:/ti/ccs2040/ccs/tools/compiler/ti-cgt-c2000_22.6.3.LTS"))
C2000WARE = pathlib.Path(os.environ.get("C2000WARE", "C:/ti/c2000/C2000Ware_5_04_00_00"))
F2806X = C2000WARE / "device_support/f2806x"
KERNEL_EXAMPLE = F2806X / "examples/c28/f28069_sci_flash_kernel"

CL = CGT / "bin/cl2000.exe"
HEX = CGT / "bin/hex2000.exe"

CFLAGS = [
    "-v28", "-ml", "-mt", "--float_support=fpu32", "--cla_support=cla0",
    "--vcu_support=vcu0", "-g", "-O0", "--diag_warning=225",
    "--display_error_number", "--diag_suppress=10063",
    f"-I{CGT / 'include'}",
    f"-I{F2806X / 'headers/include'}",
    f"-I{F2806X / 'common/include'}",
    f"-I{KERNEL_EXAMPLE}",
]

C_SOURCES = [
    ROOT / "c28x_jtag_flash_kernel.c",
    F2806X / "headers/source/F2806x_GlobalVariableDefs.c",
    F2806X / "common/source/F2806x_SysCtrl.c",
]
ASM_SOURCES = [
    KERNEL_EXAMPLE / "Exit_Boot.asm",
    F2806X / "common/source/F2806x_usDelay.asm",
]


def run(cmd, cwd):
    print("+", " ".join(str(x) for x in cmd), flush=True)
    subprocess.run([str(x) for x in cmd], cwd=str(cwd), check=True)


def main():
    if not CL.exists():
        raise SystemExit(f"TI C2000 compiler not found: {CL}")
    OUT.mkdir(parents=True, exist_ok=True)
    objects = []
    for src in C_SOURCES + ASM_SOURCES:
        obj = OUT / (src.stem + ".obj")
        run([CL, *CFLAGS, "-c", src, f"--output_file={obj}"], OUT)
        objects.append(obj)

    shutil.copy2(C2000WARE / "libraries/flash_api/f2806x/lib/Flash2806x_API_wFPU_Library.lib", OUT / "Flash2806x_API_wFPU_Library.lib")

    out = OUT / "c28x_jtag_flash_kernel.out"
    mapfile = OUT / "c28x_jtag_flash_kernel.map"
    cmd = [
        CL, "-v28", "-ml", "-mt", "--float_support=fpu32", "-z",
        *objects,
        ROOT / "28069_jtag_flash_kernel_lnk.cmd",
        F2806X / "headers/cmd/F2806x_Headers_nonBIOS.cmd",
        f"-i{C2000WARE / 'libraries/flash_api/f2806x/lib'}",
        "--entry_point=_InitBoot",
        "--stack_size=0x300",
        f"--output_file={out}",
        f"--map_file={mapfile}",
        f"-i{CGT / 'lib'}",
        "-lFlash2806x_API_wFPU_Library.lib",
        "-lrts2800_fpu32.lib",
    ]
    run(cmd, OUT)
    txt = OUT / "c28x_jtag_flash_kernel.txt"
    run([HEX, out, "-boot", "-sci8", "-a", "-o", txt], OUT)
    print(txt)


if __name__ == "__main__":
    main()
