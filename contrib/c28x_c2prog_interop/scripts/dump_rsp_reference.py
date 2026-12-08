#!/usr/bin/env python3
"""Dump RSP capabilities, target XML, memory map, and status-json from a server."""
import socket
import sys


class RSP:
    def __init__(self, host, port):
        self.sock = socket.create_connection((host, port), timeout=5)
        self.buf = b''

    def packet(self):
        while True:
            start = self.buf.find(b'$')
            end = self.buf.find(b'#', start) if start >= 0 else -1
            if start >= 0 and end >= 0 and len(self.buf) >= end + 3:
                pkt = self.buf[start + 1:end]
                self.buf = self.buf[end + 3:]
                self.sock.sendall(b'+')
                return pkt
            data = self.sock.recv(65536)
            if not data:
                raise EOFError('RSP connection closed')
            self.buf += data

    def cmd(self, command, keep_console=False):
        body = command.encode('ascii')
        self.sock.sendall(b'$' + body + b'#%02x' % (sum(body) & 0xff))
        console = []
        while True:
            pkt = self.packet()
            if pkt.startswith(b'O') and pkt != b'OK':
                if keep_console:
                    try:
                        console.append(bytes.fromhex(pkt[1:].decode('ascii')).decode('utf-8'))
                    except (ValueError, UnicodeDecodeError):
                        console.append(repr(pkt))
                continue
            text = pkt.decode('latin1')
            return text, ''.join(console)

    def xfer(self, obj, annex=''):
        out = ''
        offset = 0
        for _ in range(100):
            resp, _ = self.cmd('qXfer:%s:read:%s:%x,ffff' % (obj, annex, offset))
            if not resp:
                return None
            if resp[0] not in 'ml':
                raise RuntimeError('bad qXfer response %r' % resp)
            out += resp[1:]
            if resp[0] == 'l':
                return out
            offset += len(resp) - 1
        raise RuntimeError('qXfer did not terminate')


def main():
    host = sys.argv[1] if len(sys.argv) > 2 else '127.0.0.1'
    port = int(sys.argv[2] if len(sys.argv) > 2 else (sys.argv[1] if len(sys.argv) > 1 else 3334))
    rsp = RSP(host, port)
    print('QSUPPORTED', rsp.cmd('qSupported')[0])
    print('XMLBEGIN')
    print(rsp.xfer('features', 'target.xml') or '<unsupported>')
    print('XMLEND')
    print('MAPBEGIN')
    print(rsp.xfer('memory-map') or '<unsupported>')
    print('MAPEND')
    status, console = rsp.cmd('qRcmd,7374617475732d6a736f6e', keep_console=True)
    print('STATUSJSON_RESPONSE', status[:120])
    print('STATUSJSON_CONSOLE', console.strip())
    threads = rsp.xfer('threads')
    print('THREADS', threads[:200] if threads else '<unsupported>')
    print('G', rsp.cmd('g')[0])


if __name__ == '__main__':
    main()
