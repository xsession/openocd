#!/usr/bin/env python3
"""
Program a TI SCI8 boot image into TMS320F28069 flash through OpenOCD/JTAG.

This script uses the RAM-resident mailbox kernel built by build_kernel.py.
Addresses exposed to OpenOCD/GDB are C28x 16-bit word addresses.  The SCI8
boot image is a byte stream containing two little-endian bytes per word.
"""

import argparse
import os
import pathlib
import re
import socket
import subprocess
import sys

MAILBOX_BASE = 0x10000
MB_MAGIC = 0
MB_VERSION = 1
MB_COMMAND = 2
MB_STATE = 3
MB_RESULT = 4
MB_ADDR_LO = 5
MB_ADDR_HI = 6
MB_LENGTH_LO = 7
MB_LENGTH_HI = 8
MB_AUX = 9
MB_FAIL_ADDR_LO = 10
MB_FAIL_ADDR_HI = 11
MB_EXPECTED = 12
MB_ACTUAL = 13
MB_SEQUENCE = 14
MB_DATA = 0x10

MAILBOX_MAGIC = 0xA55A
MAILBOX_VERSION = 1
DATA_WORDS = 0x1000
CMD_ERASE = 1
CMD_PROGRAM = 2
CMD_VERIFY = 3
CMD_PING = 0x10
STATE_READY = 0
STATE_DONE = 2
STATE_ERROR = 3

# start, end-inclusive, erase bit
F28069_SECTORS = [
    (0x3F4000, 0x3F7FFF, 0x01, "A"),
    (0x3F0000, 0x3F3FFF, 0x02, "B"),
    (0x3EC000, 0x3EFFFF, 0x04, "C"),
    (0x3E8000, 0x3EBFFF, 0x08, "D"),
    (0x3E4000, 0x3E7FFF, 0x10, "E"),
    (0x3E0000, 0x3E3FFF, 0x20, "F"),
    (0x3DC000, 0x3DFFFF, 0x40, "G"),
    (0x3D8000, 0x3DBFFF, 0x80, "H"),
]
CSM_PASSWORD_START = 0x3F7FF8
CSM_PASSWORD_END = 0x3F7FFF


class RSPError(RuntimeError):
    pass


class RSP:
    def __init__(self, host="127.0.0.1", port=3333, timeout=600):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        self.buf = b""

    def _read_pkt(self):
        while True:
            start = self.buf.find(b"$")
            end = self.buf.find(b"#", start) if start >= 0 else -1
            if start >= 0 and end >= 0 and len(self.buf) >= end + 3:
                pkt = self.buf[start + 1:end]
                self.buf = self.buf[end + 3:]
                self.sock.sendall(b"+")
                return pkt
            data = self.sock.recv(4096)
            if not data:
                raise ConnectionError("OpenOCD RSP connection closed")
            self.buf += data

    def cmd(self, command):
        body = command.encode("ascii")
        self.sock.sendall(b"$" + body + b"#%02x" % (sum(body) & 0xff))
        while True:
            pkt = self._read_pkt()
            if pkt.startswith(b"O") and pkt != b"OK":
                continue
            try:
                return pkt.decode("latin1")
            except UnicodeDecodeError:
                raise RSPError(f"non-text RSP reply: {pkt!r}")

    def monitor(self, command):
        return self.cmd("qRcmd," + command.encode().hex())

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


def check_ok(reply, what):
    if reply != "OK":
        raise RSPError(f"{what} failed: {reply!r}")


def lehex(value, nbytes):
    return "".join("%02x" % ((value >> (8 * i)) & 0xff) for i in range(nbytes))


def read_memory(rsp, addr, byte_count):
    out = ""
    remaining = byte_count
    pos = addr
    while remaining:
        n = min(remaining, 512)
        part = rsp.cmd(f"m{pos:x},{n:x}")
        if len(part) != n * 2 or not re.fullmatch(r"[0-9a-fA-F]+", part):
            raise RSPError(f"bad memory read at 0x{pos:x}: {part!r}")
        out += part
        pos += n // 2
        remaining -= n
    return bytes.fromhex(out)


def write_memory(rsp, addr, data):
    pos = addr
    offset = 0
    while offset < len(data):
        chunk = data[offset:offset + 512]
        check_ok(rsp.cmd(f"M{pos:x},{len(chunk):x}:{chunk.hex()}"),
                 f"memory write at 0x{pos:x}")
        pos += len(chunk) // 2
        offset += len(chunk)


def read_words(rsp, addr, count):
    data = read_memory(rsp, addr, count * 2)
    return [data[i] | (data[i + 1] << 8) for i in range(0, len(data), 2)]


def write_words(rsp, addr, words):
    data = bytearray()
    for word in words:
        data += bytes((word & 0xff, (word >> 8) & 0xff))
    write_memory(rsp, addr, bytes(data))


def get_pc(rsp):
    text = rsp.cmd("p0")
    if len(text) != 8:
        raise RSPError(f"bad PC reply: {text!r}")
    return int.from_bytes(bytes.fromhex(text), "little")


def set_pc(rsp, pc):
    check_ok(rsp.cmd("P0=" + lehex(pc, 4)), "PC write")


def sci_word(data, offset):
    return data[offset] | (data[offset + 1] << 8)


def parse_sci8_boot(path):
    raw = pathlib.Path(path).read_text(errors="strict")
    data = bytes(int(x, 16) for x in re.findall(r"[0-9A-Fa-f]{2}", raw))
    if len(data) < 24 or data[0] != 0xAA or data[1] != 0x08:
        raise ValueError(f"{path} is not an SCI8 ASCII boot image")
    entry = (sci_word(data, 18) << 16) | sci_word(data, 20)
    blocks = []
    pos = 22
    while pos + 2 <= len(data):
        size = sci_word(data, pos)
        pos += 2
        if size == 0:
            return entry, blocks
        if pos + 4 > len(data):
            raise ValueError("truncated SCI8 block address")
        dest = (sci_word(data, pos) << 16) | sci_word(data, pos + 2)
        pos += 4
        need = size * 2
        if pos + need > len(data):
            raise ValueError("truncated SCI8 boot block")
        blocks.append((dest, size, data[pos:pos + need]))
        pos += need
    raise ValueError("SCI8 boot image has no terminating zero-length block")


def ensure_sci8(path, hex2000=None):
    path = pathlib.Path(path)
    if path.suffix.lower() == ".txt":
        return path
    if path.suffix.lower() != ".out":
        raise ValueError("input must be a .txt SCI8 boot image or a .out COFF executable")
    if hex2000 is None:
        hex2000 = os.environ.get(
            "HEX2000",
            r"C:\ti\ccs2040\ccs\tools\compiler\ti-cgt-c2000_22.6.3.LTS\bin\hex2000.exe",
        )
    out = path.with_suffix(".sci8.txt")
    subprocess.run([hex2000, str(path), "-boot", "-sci8", "-a", "-o", str(out)], check=True)
    return out


def sector_for(addr):
    for start, end, bit, name in F28069_SECTORS:
        if start <= addr <= end:
            return bit, name, start, end
    return 0, None, 0, 0


def validate_flash_blocks(blocks, allow_csm=False):
    mask = 0
    total = 0
    for dest, size, data in blocks:
        for i in range(size):
            addr = dest + i
            bit, name, _, _ = sector_for(addr)
            if not bit:
                raise ValueError(f"image address 0x{addr:x} is outside F28069 flash")
            mask |= bit
            total += 1
            if CSM_PASSWORD_START <= addr <= CSM_PASSWORD_END and not allow_csm:
                value = data[i * 2] | (data[i * 2 + 1] << 8)
                if value != 0xFFFF:
                    raise ValueError(
                        "image writes nonzero CSM password bytes at 0x3f7ff8-0x3f7fff; "
                        "rerun with --allow-csm only if this is intentional"
                    )
    return mask, total


def sector_names(mask):
    return "+".join(name for _, _, bit, name in F28069_SECTORS if mask & bit)


class Kernel:
    def __init__(self, rsp):
        self.rsp = rsp
        self.last_sequence = None

    def inspect(self):
        return read_words(self.rsp, MAILBOX_BASE, 16)

    def require_ready(self):
        mb = self.inspect()
        if mb[MB_MAGIC] != MAILBOX_MAGIC:
            raise RSPError(f"kernel mailbox magic missing: {mb}")
        if mb[MB_VERSION] != MAILBOX_VERSION:
            raise RSPError(f"unsupported kernel mailbox version: {mb[MB_VERSION]}")
        if mb[MB_STATE] not in (STATE_READY, STATE_DONE, STATE_ERROR):
            raise RSPError(f"kernel is not stopped at a synchronization point: state={mb[MB_STATE]}")
        self.last_sequence = mb[MB_SEQUENCE]
        return mb

    def execute(self, command, address=0, length=0, aux=0, data=None):
        if data is not None:
            if len(data) % 2:
                raise ValueError("data length must be even")
            write_memory(self.rsp, MAILBOX_BASE + MB_DATA, data)
        words = [
            address & 0xffff,
            (address >> 16) & 0xffff,
            length & 0xffff,
            (length >> 16) & 0xffff,
            aux & 0xffff,
        ]
        write_words(self.rsp, MAILBOX_BASE + MB_ADDR_LO, words)
        # Command is written last. The CPU is halted, but this ordering also
        # makes the protocol safe against partial host writes.
        write_words(self.rsp, MAILBOX_BASE + MB_COMMAND, [command])

        pc = get_pc(self.rsp)
        set_pc(self.rsp, (pc + 1) & 0xffffff)
        stop = self.rsp.cmd("c")
        if not stop.startswith("T"):
            raise RSPError(f"kernel did not report a stop reply: {stop!r}")
        mb = self.inspect()
        if mb[MB_MAGIC] != MAILBOX_MAGIC:
            raise RSPError("kernel mailbox corrupted")
        if self.last_sequence is not None and mb[MB_SEQUENCE] == self.last_sequence:
            raise RSPError(f"kernel command did not complete; mailbox={mb}")
        self.last_sequence = mb[MB_SEQUENCE]
        if mb[MB_STATE] != STATE_DONE:
            fail_addr = mb[MB_FAIL_ADDR_LO] | (mb[MB_FAIL_ADDR_HI] << 16)
            raise RSPError(
                f"kernel command {command} failed: api_status={mb[MB_RESULT]} "
                f"state={mb[MB_STATE]} fail_addr=0x{fail_addr:x} "
                f"expected=0x{mb[MB_EXPECTED]:04x} actual=0x{mb[MB_ACTUAL]:04x}"
            )
        return mb

    def load_and_start(self, image):
        entry, blocks = parse_sci8_boot(image)
        for dest, size, data in blocks:
            write_memory(self.rsp, dest, data)
        # Clear the control mailbox before starting. Do not clear the large
        # data buffer; it is written before every data command.
        write_memory(self.rsp, MAILBOX_BASE, bytes(32))
        set_pc(self.rsp, entry)
        stop = self.rsp.cmd("c")
        if not stop.startswith("T"):
            raise RSPError(f"kernel did not reach initial ESTOP0: {stop!r}")
        mb = self.require_ready()
        print(f"kernel ready: entry=0x{entry:x} mailbox_sequence={mb[MB_SEQUENCE]}")
        return entry


def load_kernel(rsp, image):
    rsp.monitor("halt 1000")
    kernel = Kernel(rsp)
    kernel.load_and_start(image)
    return kernel


def smoke(args):
    rsp = RSP(args.host, args.port)
    try:
        kernel = load_kernel(rsp, args.kernel)
        mb = kernel.execute(CMD_PING)
        print(f"ping complete: sequence={mb[MB_SEQUENCE]} state={mb[MB_STATE]}")
        print("C28X-JTAG-KERNEL-SMOKE-PASS")
    finally:
        rsp.close()


def program(args):
    image = ensure_sci8(args.image, args.hex2000)
    entry, blocks = parse_sci8_boot(image)
    mask, total_words = validate_flash_blocks(blocks, args.allow_csm)
    if args.sector_mask is not None:
        mask = int(args.sector_mask, 0)
    if not mask:
        raise ValueError("no flash sectors selected")

    print(f"image={image} entry=0x{entry:x} blocks={len(blocks)} words={total_words}")
    print(f"erase sectors: {sector_names(mask)} (mask 0x{mask:02x})")
    rsp = RSP(args.host, args.port)
    try:
        kernel = load_kernel(rsp, args.kernel)
        kernel.execute(CMD_PING)
        print("kernel ping ok")
        kernel.execute(CMD_ERASE, aux=mask)
        print("erase ok")

        programmed = 0
        for block_index, (dest, size, data) in enumerate(blocks):
            offset_words = 0
            while offset_words < size:
                chunk_words = min(DATA_WORDS, size - offset_words)
                start = offset_words * 2
                chunk = data[start:start + chunk_words * 2]
                addr = dest + offset_words
                kernel.execute(CMD_PROGRAM, address=addr, length=chunk_words, data=chunk)
                if not args.no_verify:
                    kernel.execute(CMD_VERIFY, address=addr, length=chunk_words, data=chunk)
                programmed += chunk_words
                offset_words += chunk_words
                print(f"programmed {programmed}/{total_words} words", flush=True)

        print(f"flash program complete: {programmed} words")
        if args.run:
            set_pc(rsp, entry)
            rsp.monitor("resume")
            print(f"application started at 0x{entry:x}")
        print("C28X-FLASH-PROGRAM-PASS")
    finally:
        rsp.close()


def main():
    repo_root = pathlib.Path(__file__).resolve().parents[4]
    default_kernel = str(repo_root / ".build/c28x_jtag_flash_kernel/c28x_jtag_flash_kernel.txt")
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=3333)
    ap.add_argument("--kernel", default=default_kernel)
    ap.add_argument("--hex2000")
    sub = ap.add_subparsers(dest="mode", required=True)

    p = sub.add_parser("smoke", help="load kernel and execute a no-flash ping command")
    p.set_defaults(func=smoke)

    p = sub.add_parser("program", help="erase/program/verify flash from an SCI8 image")
    p.add_argument("image")
    p.add_argument("--sector-mask", help="override erase mask; otherwise inferred from image")
    p.add_argument("--allow-csm", action="store_true", help="allow nonzero CSM password programming")
    p.add_argument("--no-verify", action="store_true")
    p.add_argument("--run", action="store_true", help="start the programmed application entry point")
    p.set_defaults(func=program)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)
