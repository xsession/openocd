#!/bin/sh
# Build the NUCLEO debug demo for both boards into ./build.
# ARM_GCC_BIN: directory holding arm-none-eabi-gcc (default: from PATH).
set -e
cd "$(dirname "$0")"
CC=${ARM_GCC_BIN:+$ARM_GCC_BIN/}arm-none-eabi-gcc
OBJCOPY=${ARM_GCC_BIN:+$ARM_GCC_BIN/}arm-none-eabi-objcopy
CFLAGS="-mthumb -g3 -O0 -ffreestanding -fno-common -Wall -Wextra"
LDFLAGS="-nostdlib -nostartfiles -Wl,--gc-sections -L."
mkdir -p build
$CC $CFLAGS -mcpu=cortex-m0plus -DSTM32G0 startup.c main.c -T g071.ld $LDFLAGS -o build/nucleo-g071rb.elf
$CC $CFLAGS -mcpu=cortex-m4 -mfloat-abi=soft -DSTM32L4 startup.c main.c -T l476.ld $LDFLAGS -o build/nucleo-l476rg.elf
for e in build/*.elf; do $OBJCOPY -O ihex "$e" "${e%.elf}.hex"; done
ls -l build
