#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Virtual Microchip EDBG probe for testing OpenOCD's avr8 target without hardware.

It serves CMSIS-DAP over TCP (the packet framing of src/jtag/drivers/cmsis_dap_tcp.c), answers the CMSIS-DAP AVR
vendor commands (0x80 command fragments, 0x81 response poll, 0x82 event poll) and implements the JTAGICE3
housekeeping and "AVR8 generic" commands that OpenOCD's avr8_edbg.c sends. The AVR itself is a GDB remote stub,
normally Renode's AVR model (machine StartGdbServer <port>):

    virtual_edbg.py --gdb localhost:3333 --listen 4441 --variant debugwire|jtag|updi [--log]

Not modelled: fuses and lock bits (fixed values), the reset of peripherals other than through Renode's
"monitor reset init", timing. Protocol layout as in Microchip's MIT-licensed pyedbglib.
"""
import argparse
import select
import socket
import struct
import sys

SIGNATURE = 0x00504144

# AVR8 generic
CMD = dict(QUERY=0x00, SET=0x01, GET=0x02, ACTIVATE=0x10, DEACTIVATE=0x11, GET_ID=0x12, ATTACH=0x13, DETACH=0x14,
           PROG_ENTER=0x15, PROG_LEAVE=0x16, ERASE=0x20, MEM_READ=0x21, MEM_WRITE=0x23, RESET=0x30, STOP=0x31,
           RUN=0x32, STEP=0x34, PC_READ=0x35, PC_WRITE=0x36, HW_SET=0x40, HW_CLEAR=0x41, SW_SET=0x43,
           SW_CLEAR=0x44, SW_CLEAR_ALL=0x45)
RSP_OK, RSP_LIST, RSP_PC, RSP_DATA, RSP_FAILED = 0x80, 0x81, 0x83, 0x84, 0xA0
VARIANTS = {'debugwire': (1, 5), 'jtag': (2, 4), 'updi': (5, 8)}   # (variant, physical interface)


class GdbStub:
    """Minimal GDB remote protocol client."""

    def __init__(self, host, port):
        self.sock = socket.create_connection((host, port))
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.buf = b''
        self.running = False
        self.cmd('qSupported:swbreak+;hwbreak+')
        self.cmd('?')

    def _read(self):
        data = self.sock.recv(65536)
        if not data:
            raise EOFError('GDB stub closed the connection')
        self.buf += data

    def _packet(self, block=True):
        while True:
            self.buf = self.buf.lstrip(b'+')
            start = self.buf.find(b'$')
            end = self.buf.find(b'#', start + 1) if start >= 0 else -1
            if start >= 0 and end >= 0 and len(self.buf) >= end + 3:
                body = self.buf[start + 1:end]
                self.buf = self.buf[end + 3:]
                self.sock.sendall(b'+')
                return body.decode('latin1')
            if not block and not select.select([self.sock], [], [], 0)[0]:
                return None
            self._read()

    def send(self, body):
        data = body.encode('latin1')
        self.sock.sendall(b'$' + data + b'#%02x' % (sum(data) & 0xFF))

    def cmd(self, body):
        self.send(body)
        while True:
            reply = self._packet()
            if reply.startswith('O') and reply != 'OK':
                continue                        # console output
            if reply.startswith(('T', 'S')) and body not in ('s', '?'):
                continue                        # late stop report, not the answer to this command
            return reply

    def regs(self):
        reply = self.cmd('g')
        if len(reply) != 78:        # r0-r31, SREG, SP, PC
            raise RuntimeError('unexpected register packet %r' % reply)
        raw = bytes.fromhex(reply)
        r = list(raw[:32])
        sreg = raw[32]
        sp = raw[33] | raw[34] << 8
        pc = struct.unpack_from('<I', raw, 35)[0]
        return r, sreg, sp, pc

    def set_regs(self, r, sreg, sp, pc):
        """Write the registers that differ (Renode implements P, not G)."""
        old_r, old_sreg, old_sp, old_pc = self.regs()
        old = old_r + [old_sreg, old_sp, old_pc]
        for number, value in enumerate(list(r) + [sreg, sp, pc]):
            if value != old[number]:
                size = 1 if number < 33 else 2 if number == 33 else 4
                if self.cmd('P%x=%s' % (number, value.to_bytes(size, 'little').hex())) != 'OK':
                    raise RuntimeError('writing register %d failed' % number)

    def read(self, address, length):
        out = b''
        while length:
            n = min(length, 256)
            reply = self.cmd('m%x,%x' % (address, n))
            if reply.startswith('E'):
                raise RuntimeError('m%x failed: %s' % (address, reply))
            out += bytes.fromhex(reply)
            address += n
            length -= n
        return out

    def write(self, address, data):
        for i in range(0, len(data), 256):
            chunk = data[i:i + 256]
            if self.cmd('M%x,%x:%s' % (address + i, len(chunk), chunk.hex())) != 'OK':
                raise RuntimeError('M%x failed' % (address + i))

    def stopped_while_running(self):
        """While running: True once the stub reported a stop."""
        if not self.running:
            return False
        reply = self._packet(block=False)
        if reply is None:
            return False
        if reply.startswith(('T', 'S')):
            self.running = False
            return True
        return False

    def drain(self, seconds=0.05):
        """Drop late stop reports (Renode sends one after a reset or a connection)."""
        while select.select([self.sock], [], [], seconds)[0]:
            self._read()
            while self.buf and self._packet(block=False) is not None:
                pass

    def go(self):
        self.drain()
        self.send('c')
        self.running = True

    def interrupt(self):
        if not self.running:
            return
        self.sock.sendall(b'\x03')
        while True:
            reply = self._packet()
            if reply.startswith(('T', 'S')):
                break
        self.running = False


class Avr8Probe:
    def __init__(self, gdb, variant, log):
        self.gdb = gdb
        self.variant = variant
        self.log = log
        self.events = []
        self.params = {}
        self.active = False
        self.attached = False
        self.prog_mode = False
        self.sw_bp = set()
        self.hw_bp = {}
        self.eeprom = {}

    def event_break(self):
        pc = self.gdb.regs()[3] // 2
        self.events.append(bytes([0x0E, 0x00, 0, 0, 0x12, 0x40]) + struct.pack('<I', pc) + bytes([1, 0, 0]))

    def halt(self):
        if self.gdb.running:
            self.gdb.interrupt()
            self.event_break()

    def poll_running(self):
        if self.gdb.stopped_while_running():
            self.event_break()

    def reset(self):
        self.halt()
        reply = self.gdb.cmd('qRcmd,' + 'reset init'.encode().hex())
        r, sreg, sp, pc = self.gdb.regs()
        if pc != 0 or reply != 'OK':
            self.gdb.set_regs([0] * 32, 0, sp, 0)
        self.gdb.drain()
        self.event_break()

    @staticmethod
    def ok():
        return bytes([RSP_OK, 0])

    @staticmethod
    def data(payload):
        return bytes([RSP_DATA, 0]) + bytes(payload) + b'\x00'

    @staticmethod
    def failed(code):
        return bytes([RSP_FAILED, 0, code])

    def data_space(self, address, length, data=None):
        """Read or write the data space; the core registers in it are not on Renode's bus."""
        if self.variant == 'updi' and data is None:
            blob = self.params.get((2, 0), b'').ljust(0x30, b'\0')
            base, ee_base, ee_size = (struct.unpack_from('<H', blob, i)[0] for i in (0x00, 0x20, 0x16))
            if base and base <= address and address + length <= base + self.flash_size():
                return self.gdb.read(address - base, length)            # flash mapped into the data space
            if ee_base <= address and address + length <= ee_base + ee_size:
                return self.mem_read(0x22, address, length)
        io = 0x3D if self.variant == 'updi' else 0x5D       # SPL, SPH, SREG
        core = {io: 33, io + 1: 34, io + 2: 32}             # offsets in GDB's register packet
        if self.variant != 'updi':
            core.update((i, i) for i in range(32))          # r0-r31
        if not any(address + i in core for i in range(length)):
            if data is None:
                return self.gdb.read(0x800000 + address, length)
            return self.gdb.write(0x800000 + address, data)
        r, sreg, sp, pc = self.gdb.regs()
        raw = bytearray(bytes(r) + bytes([sreg]) + struct.pack('<H', sp))
        out = b''
        for i in range(length):
            a = address + i
            if a in core:
                if data is not None:
                    raw[core[a]] = data[i]
                out += raw[core[a]:core[a] + 1]
            elif data is None:
                out += self.gdb.read(0x800000 + a, 1)
            else:
                self.gdb.write(0x800000 + a, data[i:i + 1])
        if data is not None:
            self.gdb.set_regs(raw[:32], raw[32], raw[33] | raw[34] << 8, pc)
        return out

    def mem_read(self, memtype, address, length):
        g = self.gdb
        if memtype == 0x20:                         # SRAM (data space)
            return self.data_space(address, length)
        if memtype in (0xA0, 0xB0, 0xC0, 0xC1):     # SPM, FLASH_PAGE, APPL/BOOT flash
            return g.read(address, length)
        if memtype == 0xB8:                         # register file
            return bytes(g.regs()[0])[address:address + length]
        if memtype == 0xD1:                         # UPDI OCD registers
            r, sreg, sp, pc = g.regs()
            regs = {0x18: sp & 0xFF, 0x19: sp >> 8, 0x1C: sreg}
            return bytes(regs.get(address + i, 0) for i in range(length))
        if memtype in (0x22, 0xC4):                 # EEPROM
            return bytes(self.eeprom.get(address + i, 0xFF) for i in range(length))
        if memtype in (0xB2, 0xB3):                 # fuses, lock bits: fixed
            return bytes([0xFF] * length)
        raise KeyError(memtype)

    def mem_write(self, memtype, address, data):
        g = self.gdb
        if memtype == 0x20:
            self.data_space(address, len(data), data)
        elif memtype in (0xB0, 0xC0, 0xC1, 0xA0):
            g.write(address, data)
        elif memtype == 0xB8:
            r, sreg, sp, pc = g.regs()
            r[address:address + len(data)] = list(data)
            g.set_regs(r, sreg, sp, pc)
        elif memtype == 0xD1:
            r, sreg, sp, pc = g.regs()
            for i, b in enumerate(data):
                a = address + i
                if a == 0x18:
                    sp = (sp & 0xFF00) | b
                elif a == 0x19:
                    sp = (sp & 0xFF) | b << 8
                elif a == 0x1C:
                    sreg = b
            g.set_regs(r, sreg, sp, pc)
        elif memtype in (0x22, 0xC4):
            for i, b in enumerate(data):
                self.eeprom[address + i] = b
        else:
            raise KeyError(memtype)

    def avr8(self, p):
        c = p[0]
        if c == CMD['SET']:
            ctx, off, n = p[2], p[3], p[4]
            self.params[(ctx, off)] = bytes(p[5:5 + n])
            return self.ok()
        if c == CMD['GET']:
            ctx, off, n = p[2], p[3], p[4]
            if ctx == 0x80 and off == 0:
                self.poll_running()
                return self.data([1 if self.gdb.running else 0])
            return self.data(self.params.get((ctx, off), bytes(n))[:n].ljust(n, b'\x00'))
        if c == CMD['ACTIVATE']:
            want = VARIANTS[self.variant]
            got = (self.params.get((0, 0), b'\x00')[0], self.params.get((1, 0), b'\x00')[0])
            if got != want:
                return self.failed(0x20)    # no device
            if self.active:
                return self.failed(0x31)
            self.active = True
            return self.data([0x1E, 0x95, 0x0F, 0x00])
        if c == CMD['DEACTIVATE']:
            self.active = False
            return self.ok()
        if not self.active:
            return self.failed(0x31)
        if c == CMD['ATTACH']:
            self.attached = True
            if p[2]:
                if self.gdb.running:
                    self.halt()
                else:
                    self.event_break()
            return self.ok()
        if c == CMD['DETACH']:
            self.attached = False
            return self.ok()
        if c == CMD['PROG_ENTER']:
            self.halt()
            self.events.clear()
            self.prog_mode = True
            return self.ok()
        if c == CMD['PROG_LEAVE']:
            self.prog_mode = False
            self.attached = True
            self.reset()            # leaves the core at the reset vector, break event
            return self.ok()
        if c == CMD['ERASE']:
            mode, address = p[2], struct.unpack_from('<I', p, 3)[0]
            flash_size = self.flash_size()
            if mode == 0:
                self.gdb.write(0, b'\xff' * flash_size)
                self.eeprom.clear()
            elif mode == 4:
                page = self.page_size()
                self.gdb.write(address - address % page, b'\xff' * page)
            return self.ok()
        if c == CMD['MEM_READ']:
            memtype = p[2]
            address, length = struct.unpack_from('<II', p, 3)
            try:
                return self.data(self.mem_read(memtype, address, length))
            except KeyError:
                return self.failed(0x90)
        if c == CMD['MEM_WRITE']:
            memtype = p[2]
            address, length = struct.unpack_from('<II', p, 3)
            try:
                self.mem_write(memtype, address, bytes(p[12:12 + length]))
            except KeyError:
                return self.failed(0x90)
            return self.ok()
        if c == CMD['RESET']:
            self.reset()
            return self.ok()
        if c == CMD['STOP']:
            if self.gdb.running:
                self.halt()
            else:
                self.event_break()
            return self.ok()
        if c == CMD['RUN']:
            if not self.gdb.running:
                self.gdb.go()
            return self.ok()
        if c == CMD['STEP']:
            reply = self.gdb.cmd('s')
            if not reply.startswith(('T', 'S')):
                return self.failed(0x32)
            self.event_break()
            return self.ok()
        if c == CMD['PC_READ']:
            return bytes([RSP_PC, 0]) + struct.pack('<I', self.gdb.regs()[3] // 2)
        if c == CMD['PC_WRITE']:
            r, sreg, sp, pc = self.gdb.regs()
            self.gdb.set_regs(r, sreg, sp, struct.unpack_from('<I', p, 2)[0] * 2)
            return self.ok()
        if c in (CMD['SW_SET'], CMD['SW_CLEAR']):
            address = struct.unpack_from('<I', p, 2)[0]
            if c == CMD['SW_SET']:
                if self.gdb.cmd('Z0,%x,2' % address) != 'OK':
                    return self.failed(0x81)
                self.sw_bp.add(address)
            else:
                self.gdb.cmd('z0,%x,2' % address)
                self.sw_bp.discard(address)
            return self.ok()
        if c == CMD['SW_CLEAR_ALL']:
            for address in self.sw_bp:
                self.gdb.cmd('z0,%x,2' % address)
            self.sw_bp.clear()
            return self.ok()
        if c == CMD['HW_SET']:
            number, address = p[3], struct.unpack_from('<I', p, 4)[0]
            if number in self.hw_bp:
                return self.failed(0x81)
            if self.gdb.cmd('Z1,%x,2' % address) != 'OK':
                return self.failed(0x81)
            self.hw_bp[number] = address
            return self.ok()
        if c == CMD['HW_CLEAR']:
            address = self.hw_bp.pop(p[2], None)
            if address is not None:
                self.gdb.cmd('z1,%x,2' % address)
            return self.ok()
        return self.failed(0x91)

    def flash_size(self):
        blob = self.params.get((2, 0), b'')
        if self.variant == 'updi':
            return struct.unpack_from('<I', blob, 0x12)[0] if len(blob) >= 0x16 else 0x8000
        return struct.unpack_from('<I', blob, 2)[0] if len(blob) >= 6 else 0x8000

    def page_size(self):
        blob = self.params.get((2, 0), b'')
        if self.variant == 'updi':
            return blob[2] | blob[0x2D] << 8 if len(blob) > 0x2D else 64
        return blob[0] | blob[1] << 8 if len(blob) >= 2 else 128

    def frame(self, f):
        """One JTAGICE3 command frame -> response frame."""
        seq, handler, payload = f[2:4], f[4], f[5:]
        if handler == 0x01:         # housekeeping
            rsp = self.ok() if payload[0] in (0x10, 0x11) else self.failed(0x91)
        elif handler == 0x12:
            try:
                rsp = self.avr8(payload)
            except (RuntimeError, IndexError, struct.error) as err:
                print('virtual_edbg: %s' % err, file=sys.stderr)
                rsp = self.failed(0xFF)
        else:
            rsp = self.failed(0x91)
        if self.log:
            print('avr8 %s -> %s' % (bytes(payload[:16]).hex(), rsp[:16].hex()), file=sys.stderr)
        return bytes([0x0E]) + bytes(seq) + bytes([handler]) + rsp


class DapServer:
    def __init__(self, probe, packet_size=64):
        self.probe = probe
        self.packet_size = packet_size
        self.cmd_buf = b''
        self.responses = []         # fragments still to deliver

    def dap(self, req):
        ps = self.packet_size
        probe = self.probe
        probe.poll_running()
        if req[0] == 0x00:          # DAP_Info
            if req[1] == 0xFF:
                return bytes([0, 2]) + struct.pack('<H', ps)
            if req[1] == 0xFE:
                return bytes([0, 1, 1])
            return bytes([0, 0])
        if req[0] == 0x80:          # AVR command fragment
            index, total = req[1] >> 4, req[1] & 0x0F
            n = req[2] << 8 | req[3]
            if index == 1:
                self.cmd_buf = b''
            self.cmd_buf += bytes(req[4:4 + n])
            if index < total:
                return bytes([0x80, 0x00])
            rsp = probe.frame(self.cmd_buf)
            chunk = ps - 4
            parts = [rsp[i:i + chunk] for i in range(0, len(rsp), chunk)] or [b'']
            self.responses = [bytes([0x81, (i + 1) << 4 | len(parts)]) + struct.pack('>H', len(part)) + part
                              for i, part in enumerate(parts)]
            return bytes([0x80, 0x01])
        if req[0] == 0x81:          # AVR response poll
            if not self.responses:
                return bytes([0x81, 0, 0, 0])
            return self.responses.pop(0)
        if req[0] == 0x82:          # AVR event poll
            if not probe.events:
                return bytes([0x82, 0, 0])
            ev = probe.events.pop(0)
            return bytes([0x82]) + struct.pack('>H', len(ev)) + ev
        return bytes([req[0], 0xFF])

    def serve(self, conn):
        buf = b''
        while True:
            while len(buf) < 8 or len(buf) < 8 + struct.unpack_from('<H', buf, 4)[0]:
                data = conn.recv(65536)
                if not data:
                    return
                buf += data
            sig, length, ptype = struct.unpack_from('<IHB', buf, 0)
            if sig != SIGNATURE or ptype != 1:
                print('virtual_edbg: bad packet header', file=sys.stderr)
                return
            req, buf = buf[8:8 + length], buf[8 + length:]
            rsp = self.dap(req)
            conn.sendall(struct.pack('<IHBB', SIGNATURE, len(rsp), 2, 0) + rsp)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--gdb', default='localhost:3333', help='GDB stub host:port (Renode)')
    ap.add_argument('--listen', type=int, default=4441, help='CMSIS-DAP TCP port')
    ap.add_argument('--variant', choices=sorted(VARIANTS), required=True)
    ap.add_argument('--log', action='store_true', help='log AVR8 commands to stderr')
    args = ap.parse_args()
    host, port = args.gdb.rsplit(':', 1)
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('127.0.0.1', args.listen))
    srv.listen(1)
    print('virtual_edbg: listening on 127.0.0.1:%d' % args.listen, flush=True)
    gdb = None
    while True:
        conn, _ = srv.accept()
        conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        if gdb is None:
            gdb = GdbStub(host, int(port))
        DapServer(Avr8Probe(gdb, args.variant, args.log)).serve(conn)
        conn.close()            # the core keeps its state, as when a real probe detaches


if __name__ == '__main__':
    main()
