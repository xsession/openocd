#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Fake UPDI device on a pseudo-terminal, for testing OpenOCD's avr8 serial UPDI link without hardware.

    fake_updi.py --part attiny1614|atmega4809 --link /tmp/updi --dump state.json [--needs-break]

--link is a symbolic link to the pty, to be given to OpenOCD as AVR8_TTY. The device echoes every byte (TX and RX
share the UPDI wire) and implements the UPDI instructions, the NVMPROG key and reset handshake, and NVM controller
version 0 with its page buffer, following the tinyAVR 0/1-series data sheet. It is strict where a wrong driver
would damage real data: flash accepts whole-word writes only, erase/write commits only the page buffer, and the NVM
is out of reach without the key. On exit (end of file or SIGTERM) the memories and the protocol errors seen are
written to --dump. No timing, no locked devices, no on-chip debug.
"""
import argparse
import json
import os
import pty
import signal
import sys
import termios
import tty

# signature, flash size, page, prog base, eeprom page, user row size
PARTS = {'attiny1614': ((0x1E, 0x94, 0x22), 0x4000, 0x40, 0x8000, 0x20, b'tinyAVR P:0D:0-3'),
         'atmega4809': ((0x1E, 0x96, 0x51), 0xC000, 0x80, 0x4000, 0x40, b'megaAVR P:0D:1-3')}
SIGROW, NVMCTRL, EEPROM, FUSES = 0x1100, 0x1000, 0x1400, 0x1280
KEY_NVMPROG = b'NVMProg '


class Device:
    def __init__(self, part, needs_break):
        sig, self.flash_size, self.page, self.prog, self.eepage, self.sib = PARTS[part]
        self.mem = bytearray(0x10000)
        self.mem[SIGROW:SIGROW + 3] = bytes(sig)
        self.mem[self.prog:self.prog + self.flash_size] = b'\xff' * self.flash_size
        self.mem[EEPROM:EEPROM + 256] = b'\xff' * 256
        self.buffer = {}
        self.cs = {0: 0x30, 2: 0, 3: 0}
        self.key = self.in_reset = self.nvmprog = False
        self.awake = not needs_break
        self.errors = []
        self.ptr = 0
        self.repeat = 0
        self.breaks = self.pages = 0
        self.parser = self.run()
        next(self.parser)

    def error(self, text):
        self.errors.append(text)
        print('fake_updi: ' + text, file=sys.stderr, flush=True)

    def on_break(self):
        self.breaks += 1
        self.awake = True
        self.repeat = 0
        self.parser = self.run()
        next(self.parser)

    def is_flash(self, a):
        return self.prog <= a < self.prog + self.flash_size

    def store(self, a, data):
        if self.is_flash(a) or EEPROM <= a < EEPROM + 256:
            if not self.nvmprog:
                return self.error('NVM write at 0x%04x without the NVMPROG key' % a)
            if self.is_flash(a) and len(data) != 2:
                return self.error('byte write to flash at 0x%04x' % a)
            size = self.page if self.is_flash(a) else self.eepage
            for i, b in enumerate(data):
                if self.buffer and (a + i) // size != next(iter(self.buffer)) // size:
                    self.error('page buffer crosses a page at 0x%04x' % (a + i))
                self.buffer[a + i] = b
            return None
        self.mem[a:a + len(data)] = data
        if a == NVMCTRL:
            self.nvm(data[0])
        return None

    def nvm(self, cmd):
        if not self.nvmprog:
            return self.error('NVM command %d without the NVMPROG key' % cmd)
        if cmd == 4:                    # PBC: page buffer clear
            self.buffer.clear()
        elif cmd == 3:                  # ERWP: erase and write page
            if self.buffer:
                first = next(iter(self.buffer))
                if self.is_flash(first):
                    start = first - first % self.page
                    self.mem[start:start + self.page] = b'\xff' * self.page
                    self.pages += 1
            for a, b in self.buffer.items():
                self.mem[a] = b
            self.buffer.clear()
        elif cmd == 5:                  # CHER: chip erase
            self.mem[self.prog:self.prog + self.flash_size] = b'\xff' * self.flash_size
            self.mem[EEPROM:EEPROM + 256] = b'\xff' * 256
        elif cmd == 7:                  # WFU: write fuse
            a = self.mem[NVMCTRL + 8] | self.mem[NVMCTRL + 9] << 8
            if FUSES <= a <= FUSES + 0x0A:
                self.mem[a] = self.mem[NVMCTRL + 6]
            else:
                self.error('fuse write at 0x%04x' % a)
        elif cmd:
            self.error('unexpected NVM command %d' % cmd)
        return None

    def ldcs(self, r):
        if r == 7:
            return 0x10 if self.key else 0
        if r == 0x0B:
            return (0x20 if self.in_reset else 0) | (0x08 if self.nvmprog else 0)
        return self.cs.get(r, 0)

    def stcs(self, r, v):
        if r == 8:
            if v == 0x59:
                self.in_reset = True
            elif v == 0 and self.in_reset:      # released: the key takes effect, or programming ends
                self.in_reset = False
                self.nvmprog, self.key = self.key, False
        elif r == 3 and v & 0x04:               # UPDIDIS
            self.awake = False
            self.nvmprog = self.key = False
        else:
            self.cs[r] = v

    def run(self):
        """Instruction decoder: yields the bytes to send, receives one byte at a time."""
        out = b''
        while True:
            b = yield out
            out = b''
            if b != 0x55:
                self.error('expected SYNC, got 0x%02x' % b)
                continue
            op = yield b''
            kind = op & 0xE0
            if kind in (0x00, 0x40):            # LDS, STS
                a = yield b''
                a |= (yield b'') << 8
                if (op & 0x0C) != 0x04:
                    self.error('address size of opcode 0x%02x' % op)
                n = (op & 3) + 1
                if kind == 0:
                    out = bytes(self.mem[a:a + n])
                else:
                    data = bytes([(yield b'\x40')])
                    for _ in range(n - 1):
                        data += bytes([(yield b'')])
                    self.store(a, data)
                    out = b'\x40'
            elif kind in (0x20, 0x60):          # LD, ST through the pointer
                n, mode = (op & 3) + 1, op & 0x0C
                count, self.repeat = self.repeat + 1, 0
                if kind == 0x60 and mode == 0x08:
                    lo = yield b''
                    self.ptr = lo | (yield b'') << 8
                    out = b'\x40'
                elif kind == 0x20:
                    for _ in range(count):
                        out += bytes(self.mem[self.ptr:self.ptr + n])
                        self.ptr += n if mode == 4 else 0
                else:
                    ack = b''
                    for _ in range(count):
                        data = b''
                        for _ in range(n):
                            data += bytes([(yield ack)])
                            ack = b''
                        self.store(self.ptr, data)
                        self.ptr += n if mode == 4 else 0
                        ack = b'' if self.cs[2] & 0x08 else b'\x40'
                    out = ack
            elif kind == 0x80:
                out = bytes([self.ldcs(op & 0x0F)])
            elif kind == 0xC0:
                self.stcs(op & 0x0F, (yield b''))
            elif kind == 0xA0:
                self.repeat = yield b''
            elif op & 0x04:                     # SIB
                out = self.sib.ljust(8 << (op & 3), b' ')
            else:                               # KEY, sent last byte first
                key = b''
                for _ in range(8 << (op & 3)):
                    key = bytes([(yield b'')]) + key
                if key == KEY_NVMPROG:
                    self.key = True
                else:
                    self.error('unknown key %r' % key)

    def feed(self, b):
        return self.parser.send(b) if self.awake else b''


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n', maxsplit=1)[0])
    ap.add_argument('--part', choices=sorted(PARTS), required=True)
    ap.add_argument('--link', required=True)
    ap.add_argument('--dump')
    ap.add_argument('--needs-break', action='store_true', help='stay silent until a BREAK arrives')
    args = ap.parse_args()
    dev = Device(args.part, args.needs_break)
    master, slave = pty.openpty()
    tty.setraw(slave)
    if os.path.islink(args.link):
        os.unlink(args.link)
    os.symlink(os.ttyname(slave), args.link)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    print('fake_updi: %s on %s' % (args.part, args.link), flush=True)
    try:
        while True:
            data = os.read(master, 4096)
            slow = termios.tcgetattr(slave)[5] == termios.B300
            for b in data:
                if slow and b == 0:     # 0x00 at 300 baud is a BREAK to the device
                    dev.on_break()
                    os.write(master, b'\0')
                else:
                    os.write(master, bytes([b]) + dev.feed(b))
    finally:
        os.unlink(args.link)
        if args.dump:
            with open(args.dump, 'w', encoding='ascii') as f:
                json.dump(dict(flash=dev.mem[dev.prog:dev.prog + dev.flash_size].hex(),
                               eeprom=dev.mem[EEPROM:EEPROM + 256].hex(), fuses=dev.mem[FUSES:FUSES + 11].hex(),
                               nvmprog=dev.nvmprog, breaks=dev.breaks, pages=dev.pages, errors=dev.errors), f)


if __name__ == '__main__':
    main()
