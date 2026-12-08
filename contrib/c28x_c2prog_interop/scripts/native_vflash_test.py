#!/usr/bin/env python3
"""Validate OpenOCD's native C28x vFlash path.

Safe mode only inspects qSupported and the memory map.  Roundtrip mode is
intentionally destructive to the selected F28069 sector, but first captures the
complete sector and restores it through the same vFlash path before exiting.
Prefer a sector independently known to be blank when validating destructive
write behavior.
"""
import argparse
import socket
import sys
from pathlib import Path

SECTOR_BASES = {
    "H": 0x3D8000, "G": 0x3DC000, "F": 0x3E0000, "E": 0x3E4000,
    "D": 0x3E8000, "C": 0x3EC000, "B": 0x3F0000, "A": 0x3F4000,
}
SECTOR_WORDS = 0x4000
SECTOR_BYTES = SECTOR_WORDS * 2


def checksum(data: bytes) -> int:
    return sum(data) & 0xFF


class RSP:
    def __init__(self, host='127.0.0.1', port=3333, timeout=30.0):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        self.buf = bytearray()

    def close(self):
        self.sock.close()

    def _read_exactly_one(self):
        b = self.sock.recv(1)
        if not b:
            raise RuntimeError('RSP connection closed')
        return b

    def tx(self, payload: bytes) -> bytes:
        frame = b'$' + payload + b'#' + bytes('%02x' % checksum(payload), 'ascii')
        self.sock.sendall(frame)
        return self.rx()

    def rx(self) -> bytes:
        # Accept and ignore '+' ACK characters preceding the packet.
        skipped = bytearray()
        while True:
            b = self._read_exactly_one()
            if b == b'$':
                break
            if b != b'+':
                skipped.extend(b)
                if len(skipped) > 80:
                    raise RuntimeError('unexpected RSP bytes before packet: %r' % bytes(skipped))
        payload = bytearray()
        while True:
            b = self._read_exactly_one()
            if b == b'#':
                break
            if b == b'}':
                esc = self._read_exactly_one()[0]
                payload.append(esc ^ 0x20)
            else:
                payload.extend(b)
        csum = self.sock.recv(2)
        if len(csum) != 2:
            raise RuntimeError('truncated RSP checksum')
        self.sock.sendall(b'+')
        return bytes(payload)


def rsp_escape_binary(data: bytes) -> bytes:
    out = bytearray()
    for b in data:
        if b in (ord('$'), ord('#'), ord('}'), ord('*')):
            out.append(ord('}'))
            out.append(b ^ 0x20)
        else:
            out.append(b)
    return bytes(out)


def unhex(response: bytes) -> bytes:
    try:
        return bytes.fromhex(response.decode('ascii'))
    except Exception as exc:
        raise RuntimeError('bad hex memory response %r' % response[:80]) from exc


def read_mem(rsp: RSP, addr: int, length: int, chunk=0x400) -> bytes:
    out = bytearray()
    while len(out) < length:
        n = min(chunk, length - len(out))
        # C28x RSP addresses are word addresses; lengths are host bytes.
        word_addr = addr + len(out) // 2
        resp = rsp.tx(('m%x,%x' % (word_addr, n)).encode('ascii'))
        data = unhex(resp)
        if len(data) != n:
            raise RuntimeError('short memory read at %#x: got %d of %d' % (word_addr, len(data), n))
        out.extend(data)
    return bytes(out)


def expect_ok(resp: bytes, what: str):
    if resp != b'OK':
        raise RuntimeError('%s failed: %r' % (what, resp[:200]))


def qxfer_memory_map(rsp: RSP) -> str:
    parts = []
    offset = 0
    while True:
        resp = rsp.tx(('qXfer:memory-map:read::%x,1000' % offset).encode('ascii'))
        if not resp:
            raise RuntimeError('empty qXfer memory-map response')
        if resp.startswith(b'm'):
            parts.append(resp[1:])
            offset += len(resp) - 1
            continue
        if resp.startswith(b'l'):
            parts.append(resp[1:])
            break
        raise RuntimeError('unexpected qXfer response %r' % resp[:80])
    return b''.join(parts).decode('utf-8', 'replace')


def write_vflash(rsp: RSP, addr: int, data: bytes, chunk=0x1000):
    if len(data) % 2:
        raise RuntimeError('vFlash data length must be even')
    pos = 0
    while pos < len(data):
        part = data[pos:pos + chunk]
        word_addr = addr + pos // 2
        payload = ('vFlashWrite:%x:' % word_addr).encode('ascii') + rsp_escape_binary(part)
        expect_ok(rsp.tx(payload), 'vFlashWrite at %#x' % word_addr)
        pos += len(part)
    expect_ok(rsp.tx(b'vFlashDone'), 'vFlashDone')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--roundtrip', '--roundtrip-sector-a', dest='roundtrip',
                    action='store_true',
                    help='erase/test/restore the selected sector (destructive but self-restoring)')
    ap.add_argument('--sector', default='A', choices=sorted(SECTOR_BASES),
                    help='flash sector for roundtrip mode')
    ap.add_argument('--backup', default=None)
    args = ap.parse_args()

    rsp = RSP(timeout=60.0)
    try:
        supported = rsp.tx(b'qSupported')
        print('qSupported:', supported.decode('ascii', 'replace'))
        if b'qXfer:memory-map:read+' not in supported:
            raise RuntimeError('memory-map qXfer not advertised')
        mmap = qxfer_memory_map(rsp)
        print('memory-map:')
        print(mmap)
        required = 'type="flash" start="0x003d8000"'
        if required not in mmap:
            raise RuntimeError('native flash bank missing from memory map')
        if '0x4000' not in mmap:
            raise RuntimeError('16 Ki-word flash sector geometry missing')
        print('NATIVE-FLASH-MEMORY-MAP-PASS')

        if not args.roundtrip:
            return 0

        sector = args.sector.upper()
        sector_base = SECTOR_BASES[sector]
        backup_path = args.backup or '.build/f28069_flash_sector%s_native_backup.bin' % sector

        print('backing up current sector %s before erase...' % sector)
        backup = read_mem(rsp, sector_base, SECTOR_BYTES)
        Path(backup_path).write_bytes(backup)
        print('backup written:', backup_path)

        test = bytearray([0xff] * 64)
        pattern = b'\x34\x12\x78\x56\xbc\x9a\xf0\xde' * 8
        test[:len(pattern)] = pattern

        print('erasing sector %s and writing a 32-word test pattern...' % sector)
        expect_ok(rsp.tx(('vFlashErase:%x,%x' % (sector_base, SECTOR_WORDS)).encode('ascii')),
                  'vFlashErase sector %s' % sector)
        write_vflash(rsp, sector_base, bytes(test), chunk=32)
        got = read_mem(rsp, sector_base, len(test))
        if got != bytes(test):
            raise RuntimeError('test pattern verify through RSP failed')
        print('NATIVE-VFLASH-SMALL-WRITE-PASS')

        print('restoring complete sector %s through native vFlash in contiguous chunks...' % sector)
        expect_ok(rsp.tx(('vFlashErase:%x,%x' % (sector_base, SECTOR_WORDS)).encode('ascii')),
                  'vFlashErase restore sector %s' % sector)
        write_vflash(rsp, sector_base, backup, chunk=0x1000)
        got = read_mem(rsp, sector_base, SECTOR_BYTES)
        if got != backup:
            for i, (a, b) in enumerate(zip(got, backup)):
                if a != b:
                    raise RuntimeError('restore mismatch at byte %#x: got %#x expected %#x' % (i, a, b))
            raise RuntimeError('restore length mismatch')
        print('NATIVE-VFLASH-SECTOR-RESTORE-PASS')
        print('NATIVE-VFLASH-ROUNDTRIP-PASS')
        return 0
    finally:
        rsp.close()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        print('NATIVE-VFLASH-TEST-FAIL:', exc)
        sys.exit(1)
