#!/usr/bin/env python3
"""Experimental GDB-shaped RSP proxy for OpenOCD's C28x backend.

This is only a low-level GDB compatibility shim: run control, registers,
memory, monitor commands, and hardware breakpoints.  The RV32 profile is the
default because fixed-width/compressed RISC-V prologue analysis is much less
likely than i386 prologue analysis to misinterpret C28x instruction bytes and
corrupt GDB's frame/PC model, and because unlike ARM it does not treat odd
addresses as Thumb-mode symbols.  No profile provides real target disassembly
or a meaningful stack unwind.
"""
import argparse, select, socket, socketserver, threading, time

# OpenOCD C28x order: PC,SP,ACC,P,XT,ST0,ST1,XAR0..7,IER,IFR,DP,DBGIER,RPC.
C28X_SIZES = [4, 2, 4, 4, 4, 2, 2] + [4] * 8 + [2, 2, 2, 2, 4]
C28X_OFF = []
_p = 0
for _n in C28X_SIZES:
    C28X_OFF.append(_p)
    _p += _n

# i386 core: eax,ecx,edx,ebx,esp,ebp,esi,edi,eip,eflags,cs,ss,ds,es,fs,gs,
# st0..st7 (80-bit), fctrl,fstat,ftag,fiseg,fioff,foseg,fooff,fop.
I386_SIZES = [4] * 16 + [10] * 8 + [4] * 8
I386_NAMES = ('eax ecx edx ebx esp ebp esi edi eip eflags cs ss ds es fs gs'.split() +
              ['st%d' % i for i in range(8)] +
              'fctrl fstat ftag fiseg fioff foseg fooff fop'.split())
# ACC,P,XT,XAR0,SP,XAR1,XAR2,XAR3,PC,ST0,ST1,DP,IER,IFR,DBGIER,RPC,
# then XAR4-XAR7 in st0-st3; remaining x87/control values are padding.
I386_TO_C28X = [2, 3, 4, 7, 1, 8, 9, 10, 0, 5, 6, 17, 15, 16, 18, 19, 11, 12, 13, 14] + [None] * 12

# ARM core profile: r0-r12,sp,lr,pc,cpsr.  This remains available for
# comparison, but ARM's Thumb bit conflicts with odd C28x word addresses.
ARM_SIZES = [4] * 17
ARM_NAMES = ['r%d' % i for i in range(13)] + 'sp lr pc cpsr'.split()
ARM_TO_C28X = [
    2, 3, 4, 7, 8, 9, 10, 11,      # r0-r7: ACC,P,XT,XAR0-XAR4
    12, 13, 14, 5, 6,              # r8-r12: XAR5-XAR7,ST0,ST1
    1,                             # sp
    19,                            # lr exposes RPC
    0,                             # pc
    15,                            # cpsr exposes IER
]

# RV32 core profile.  The frame pointer is deliberately zero instead of a
# C28x register: a null frame pointer makes GDB's incorrect foreign-architecture
# stack unwind terminate quickly instead of following random C28x state.
RISCV_NAMES = ('zero ra sp gp tp t0 t1 t2 fp s1 a0 a1 a2 a3 a4 a5 a6 a7 '
               's2 s3 s4 s5 s6 s7 s8 s9 s10 s11 t3 t4 t5 t6 pc').split()
RISCV_SIZES = [4] * 33
RISCV_TO_C28X = [
    None, 19, 1, 2, 3, 4, 5, 6, None, 7,
    8, 9, 10, 11, 12, 13, 14, None,
    15, 16, 17, 18, None, None, None, None, None, None,
    None, None, None, None,
    0,
]

# Native c28x profile for c28x-elf-gdb (GIT_ embeddyn externals/patches/
# binutils-gdb): the register order of Renode's C2000 GDB feature, and GDB
# byte addresses = 2 * C28x word addresses.  PC is reported in bytes; the
# other registers keep their word values.  OpenOCD takes word addresses
# with byte counts in m/M packets; the proxy translates.  FPU registers are
# not available through OpenOCD and read as zero.
C28X_NATIVE_NAMES = ('xar0 xar1 xar2 xar3 xar4 xar5 xar6 xar7 acc p xt sp dp '
                     'st0 st1 ier ifr dbgier pc rpc r0h r1h r2h r3h r4h r5h '
                     'r6h r7h stf rb').split()
C28X_NATIVE_SIZES = [4] * 11 + [2] * 7 + [4] * 12
C28X_NATIVE_MAP = [7, 8, 9, 10, 11, 12, 13, 14, 2, 3, 4, 1, 17, 5, 6, 15, 16, 18, 0, 19] + [None] * 10
C28X_NATIVE_PC = 18

PROFILES = {
    'c28x': {
        'architecture': 'c28x',
        'feature': 'org.gnu.gdb.c28x.core',
        'names': C28X_NATIVE_NAMES,
        'sizes': C28X_NATIVE_SIZES,
        'map': C28X_NATIVE_MAP,
        'bytes': True,
    },
    'riscv32': {
        'architecture': 'riscv:rv32',
        'feature': 'org.gnu.gdb.riscv.cpu',
        'names': RISCV_NAMES,
        'sizes': RISCV_SIZES,
        'map': RISCV_TO_C28X,
    },
    'arm': {
        'architecture': 'armv7',
        'feature': 'org.gnu.gdb.arm.core',
        'names': ARM_NAMES,
        'sizes': ARM_SIZES,
        'map': ARM_TO_C28X,
    },
    'i386': {
        'architecture': 'i386',
        'feature': 'org.gnu.gdb.i386.core',
        'names': I386_NAMES,
        'sizes': I386_SIZES,
        'map': I386_TO_C28X,
    },
}
PROFILE = 'riscv32'
_XML_CACHE = {}


def profile():
    return PROFILES[PROFILE]


def xml_doc():
    spec = profile()
    regs = []
    for i, (n, size) in enumerate(zip(spec['names'], spec['sizes'])):
        bits = size * 8
        if PROFILE == 'c28x':
            typ = ('code_ptr' if n == 'pc' else 'ieee_single' if n.endswith('h') and n[0] == 'r'
                   else 'uint%d' % bits)
        elif n in ('esp', 'sp'):
            typ = 'data_ptr'
        elif n in ('eip', 'pc'):
            typ = 'code_ptr'
        elif n.startswith('st') and PROFILE == 'i386':
            typ = 'i387_ext'
        else:
            typ = 'int32'
        grp = ' group="float"' if (PROFILE == 'i386' and i >= 24) or (PROFILE == 'c28x' and i >= 20) else ''
        regs.append('<reg name="%s" bitsize="%d" type="%s"%s/>' % (n, bits, typ, grp))
    return (('<?xml version="1.0"?>\n<!DOCTYPE target SYSTEM "gdb-target.dtd">\n'
             '<target version="1.0">\n<architecture>%s</architecture>\n'
             '<feature name="%s">\n' % (spec['architecture'], spec['feature']) +
             '\n'.join(regs) + '\n</feature>\n</target>\n').encode())


def target_xml():
    if PROFILE not in _XML_CACHE:
        _XML_CACHE[PROFILE] = xml_doc()
    return _XML_CACHE[PROFILE]


def set_profile(name):
    global PROFILE
    if name not in PROFILES:
        raise ValueError('unknown register profile ' + name)
    PROFILE = name


def hx(d):
    return d.hex().encode()


def unesc(d):
    out = bytearray()
    i = 0
    while i < len(d):
        if d[i] == 0x7d and i + 1 < len(d):
            out.append(d[i + 1] ^ 0x20)
            i += 2
        else:
            out.append(d[i])
            i += 1
    return bytes(out)


def esc(d):
    out = bytearray()
    for b in d:
        if b in (0x23, 0x24, 0x2a, 0x7d):
            out += bytes((0x7d, b ^ 0x20))
        else:
            out.append(b)
    return bytes(out)


def fromhex_or_raw(d):
    try:
        return bytes.fromhex(d.decode())
    except Exception:
        return unesc(d)


def decode_g(payload):
    spec = profile()
    raw = fromhex_or_raw(payload)
    if len(raw) < sum(C28X_SIZES):
        return payload
    vals = []
    for i, n in enumerate(C28X_SIZES):
        vals.append(int.from_bytes(raw[C28X_OFF[i]:C28X_OFF[i] + n], 'little'))
    out = bytearray()
    for rno, (idx, size) in enumerate(zip(spec['map'], spec['sizes'])):
        v = 0 if idx is None else to_gdb(rno, vals[idx])
        out += v.to_bytes(min(size, 4), 'little') + bytes(max(0, size - 4))
    return hx(out)


def to_gdb(rno, value):
    """Register value as GDB sees it: the native profile's PC is in bytes."""
    if profile().get('bytes') and rno == C28X_NATIVE_PC:
        return (value * 2) & 0xffffffff
    return value


def from_gdb(rno, value):
    if profile().get('bytes') and rno == C28X_NATIVE_PC:
        return value // 2
    return value


# ---- byte <-> word address translation for the native profile


def _addr_len(args):
    a, n = args.split(b',', 1)
    return int(a, 16), int(n, 16)


def read_bytes(s, addr, n):
    """Read N bytes at GDB byte address ADDR from OpenOCD (word address,
    byte count).  Returns (error_reply, data)."""
    first = addr & ~1
    total = n + (addr & 1)
    total += total & 1
    r = s.cmd(b'm%x,%x' % (first // 2, total))
    if r.startswith(b'E') or not r:
        return r or b'E01', None
    data = fromhex_or_raw(r)
    return None, data[addr & 1:(addr & 1) + n]


def write_bytes(s, addr, data):
    first = addr & ~1
    buf = bytearray(data)
    if addr & 1:
        err, head = read_bytes(s, first, 1)
        if err:
            return err
        buf[:0] = head
    if len(buf) & 1:
        err, tail = read_bytes(s, first + len(buf), 1)
        if err:
            return err
        buf += tail
    return s.cmd(b'M%x,%x:' % (first // 2, len(buf)) + hx(bytes(buf)))


def scale_memory_map(xml):
    import re

    def fix(m):
        return m.group(1) + ('0x%x' % (int(m.group(2), 0) * 2)).encode() + m.group(3)
    xml = re.sub(rb'((?:start|length)=")([^"]+)(")', fix, xml)
    return re.sub(rb'(<property name="blocksize">)([^<]+)(</property>)', fix, xml)


def scale_stop_reply(r):
    """Drop expedited registers (OpenOCD numbering) and scale watch addresses."""
    if not r[:1] in (b'T',) or len(r) < 3:
        return r
    parts = [p for p in r[3:].split(b';') if p]
    keep = []
    for p in parts:
        k, _, v = p.partition(b':')
        if k in (b'watch', b'rwatch', b'awatch'):
            keep.append(k + b':' + (b'%x' % (int(v, 16) * 2)))
        elif not all(ch in b'0123456789abcdefABCDEF' for ch in k):
            keep.append(p)
    return r[:3] + b''.join(p + b';' for p in keep)


def xml_chunk(q):
    xml = target_xml()
    try:
        off_s, len_s = q.split(b':')[-1].split(b',', 1)
        off = int(off_s, 16)
        ln = int(len_s, 16)
    except Exception:
        return b'E01'
    c = xml[off:off + ln]
    return (b'l' if off + len(c) >= len(xml) else b'm') + esc(c)


class Conn:
    def __init__(self, sock):
        self.sock = sock
        self.buf = bytearray()
        self.lock = threading.Lock()

    def take(self):
        """Return the next complete buffered packet (or b'\\x03' for a
        Ctrl-C byte outside a packet), or None if none is buffered yet."""
        try:
            start = self.buf.index(ord('$'))
        except ValueError:
            start = -1
        brk = self.buf.find(b'\x03', 0, start if start >= 0 else len(self.buf))
        if brk >= 0:
            del self.buf[:brk + 1]
            return b'\x03'
        if start >= 0:
            escf = False
            for i in range(start + 1, len(self.buf)):
                b = self.buf[i]
                if b == ord('#') and not escf and i + 2 < len(self.buf):
                    pkt = bytes(self.buf[start + 1:i])
                    del self.buf[:i + 3]
                    return pkt
                if escf:
                    escf = False
                elif b == ord('}'):
                    escf = True
        return None

    def take_break(self):
        """Consume Ctrl-C bytes that are not inside a packet."""
        try:
            start = self.buf.index(ord('$'))
        except ValueError:
            start = len(self.buf)
        head = self.buf[:start]
        if b'\x03' not in head:
            return False
        del self.buf[:start]
        self.buf[0:0] = head.replace(b'\x03', b'')
        return True

    def fill(self):
        d = self.sock.recv(4096)
        if not d:
            raise EOFError
        self.buf += d

    def read(self):
        while True:
            pkt = self.take()
            if pkt is not None:
                return pkt
            self.fill()

    def write(self, pkt):
        self.sock.sendall(b'$' + pkt + b'#%02x' % (sum(pkt) & 255))

    def cmd(self, pkt):
        with self.lock:
            self.write(pkt)
            r = self.read()
            self.sock.sendall(b'+')
            return r


def run_wait(c, s, pkt):
    """Send a resume packet and wait for its stop reply.  Meanwhile relay
    'O' console/keep-alive packets to GDB and pass GDB's Ctrl-C (0x03) on to
    OpenOCD, so 'interrupt' works while the target runs."""
    s.write(pkt)
    while True:
        r = s.take()
        if r is not None:
            s.sock.sendall(b'+')
            if r.startswith(b'O') and r != b'OK':
                c.write(r)
                continue
            return r
        ready, _, _ = select.select([s.sock, c.sock], [], [])
        if c.sock in ready:
            c.fill()
            if c.take_break():
                s.sock.sendall(b'\x03')
        if s.sock in ready:
            s.fill()


def preg(server, cidx):
    r = server.cmd(('p%x' % cidx).encode())
    if r.startswith(b'E'):
        return r, None
    raw = fromhex_or_raw(r)
    n = C28X_SIZES[cidx]
    return None, int.from_bytes(raw[:n], 'little')


def connect_upstream(server, timeout=20):
    """Connect to OpenOCD, waiting for it if the proxy was started first."""
    end = time.time() + timeout
    while True:
        try:
            sock = socket.create_connection((server.uh, server.up), timeout=1)
            # The 1 s timeout is for connecting only: a stop reply after a long
            # continue may take any time.
            sock.settimeout(None)
            return sock
        except OSError:
            if time.time() >= end:
                raise
            time.sleep(0.1)


class Handler(socketserver.BaseRequestHandler):
    def byte_mode(self, pkt, s):
        """Native profile: translate addresses; None = not handled here."""
        try:
            if pkt[:1] == b'm':
                a, n = _addr_len(pkt[1:])
                err, data = read_bytes(s, a, n)
                return err or hx(data)
            if pkt[:1] == b'M':
                head, data = pkt[1:].split(b':', 1)
                a, n = _addr_len(head)
                return write_bytes(s, a, bytes.fromhex(data.decode())[:n])
            if pkt[:1] in (b'X', b'G'):
                return b''                      # GDB falls back to M / P
            if pkt[:1] in (b'Z', b'z') and pkt[1:2] in (b'0', b'1', b'2', b'3', b'4'):
                kind, a, rest = pkt[1:].split(b',', 2)
                a = int(a, 16)
                if kind in (b'0', b'1'):
                    return s.cmd(pkt[:1] + kind + b',%x,%s' % (a // 2, rest))
                return s.cmd(pkt[:1] + kind + b',%x,%x' % (a // 2, (int(rest, 16) + 1) & ~1))
            if pkt.startswith(b'qXfer:memory-map:read:'):
                # Fetch the whole map once, scale it, serve GDB's chunks from it.
                off, ln = _addr_len(pkt.split(b':')[-1])
                if off == 0 or getattr(self, 'memory_map', None) is None:
                    doc, pos = b'', 0
                    while True:
                        r = s.cmd(b'qXfer:memory-map:read::%x,%x' % (pos, 0x400))
                        if r[:1] not in (b'l', b'm'):
                            return r
                        part = unesc(r[1:])
                        doc += part
                        pos += len(part)
                        if r[:1] == b'l' or not part:
                            break
                    self.memory_map = scale_memory_map(doc)
                c = self.memory_map[off:off + ln]
                return (b'l' if off + len(c) >= len(self.memory_map) else b'm') + esc(c)
        except ValueError:
            return b'E01'
        return None

    def handle(self):
        up = connect_upstream(self.server)
        c = Conn(self.request)
        s = Conn(up)
        try:
            while True:
                try:
                    pkt = c.read()
                except EOFError:
                    break
                if pkt == b'\x03':
                    # Ctrl-C with no resume pending: pass it on, no ack.
                    s.sock.sendall(b'\x03')
                    continue
                c.sock.sendall(b'+')
                if self.server.verbose:
                    print('C>', pkt[:150], flush=True)
                # Software breakpoints cannot patch flash; use the two C28x analysis units.
                if len(pkt) > 1 and pkt[:1] in (b'Z', b'z') and pkt[1:2] == b'0':
                    pkt = pkt[:1] + b'1' + pkt[2:]
                # TI DWARF sizes count 16-bit words, so GDB asks for 1-byte
                # watchpoints on 16-bit variables; OpenOCD's C28x analysis
                # units take whole words (an even byte count).
                if len(pkt) > 1 and pkt[:1] in (b'Z', b'z') and pkt[1:2] in (b'2', b'3', b'4'):
                    try:
                        head, ln = pkt.rsplit(b',', 1)
                        n = int(ln, 16)
                        if n & 1:
                            pkt = head + (b',%x' % (n + 1))
                    except ValueError:
                        pass
                reply = None
                if profile().get('bytes'):
                    reply = self.byte_mode(pkt, s)
                if reply is not None:
                    pass
                elif pkt.startswith(b'qXfer:features:read:'):
                    reply = xml_chunk(pkt)
                elif pkt == b'g':
                    r = s.cmd(pkt)
                    reply = decode_g(r) if not r.startswith(b'E') else r
                elif pkt.startswith(b'p') and len(pkt) > 1:
                    spec = profile()
                    try:
                        rno = int(pkt[1:], 16)
                    except ValueError:
                        rno = 99
                    if rno < len(spec['map']) and spec['map'][rno] is not None:
                        err, val = preg(s, spec['map'][rno])
                        width = spec['sizes'][rno]
                        reply = err or hx(to_gdb(rno, val).to_bytes(min(width, 4), 'little') +
                                          bytes(max(0, width - 4)))
                    elif rno < len(spec['sizes']):
                        reply = hx(bytes(spec['sizes'][rno]))
                elif pkt.startswith(b'P') and b'=' in pkt:
                    spec = profile()
                    try:
                        lhs, rhs = pkt[1:].split(b'=', 1)
                        rno = int(lhs, 16)
                    except ValueError:
                        rno = 99
                        rhs = b''
                    if rno < len(spec['map']) and spec['map'][rno] is not None:
                        cidx = spec['map'][rno]
                        try:
                            raw = bytes.fromhex(rhs.decode())
                        except Exception:
                            raw = unesc(rhs)
                        width = C28X_SIZES[cidx]
                        if spec.get('bytes'):
                            val = from_gdb(rno, int.from_bytes(raw, 'little'))
                            raw = val.to_bytes(8, 'little')
                        reply = s.cmd(('P%x=' % cidx).encode() + hx(raw[:width].ljust(width, b'\0')))
                if pkt.startswith(b'qRcmd,'):
                    s.write(pkt)
                    while True:
                        r = s.read()
                        s.sock.sendall(b'+')
                        if self.server.verbose:
                            print('S>', r[:150], flush=True)
                        c.write(r)
                        if not r.startswith(b'O') or r == b'OK':
                            break
                    continue
                if reply is None and (pkt[:1] in (b'c', b'C', b's', b'S') or pkt.startswith(b'vCont;')):
                    reply = run_wait(c, s, pkt)
                    if profile().get('bytes'):
                        reply = scale_stop_reply(reply)
                if reply is None:
                    reply = s.cmd(pkt)
                if self.server.verbose:
                    print('S>', reply[:150], flush=True)
                c.write(reply)
        except (EOFError, OSError, ConnectionError):
            pass
        finally:
            up.close()


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--listen', default='127.0.0.1:3334')
    ap.add_argument('--upstream', default='127.0.0.1:3333')
    ap.add_argument('--profile', choices=sorted(PROFILES), default='riscv32')
    ap.add_argument('--verbose', action='store_true')
    a = ap.parse_args()
    set_profile(a.profile)
    lh, lp = a.listen.rsplit(':', 1)
    uh, up = a.upstream.rsplit(':', 1)
    srv = Server((lh, int(lp)), Handler)
    srv.uh = uh
    srv.up = int(up)
    srv.verbose = a.verbose
    print('C28x %s compatibility proxy listening on %s, upstream %s' %
          (a.profile, a.listen, a.upstream), flush=True)
    srv.serve_forever()


if __name__ == '__main__':
    main()
