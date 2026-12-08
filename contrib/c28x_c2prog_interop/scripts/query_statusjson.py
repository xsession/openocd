#!/usr/bin/env python3
"""Query monitor status-json and print decoded console output."""
import socket
import sys


def packet_reader(sock):
    buf = b''
    while True:
        start = buf.find(b'$')
        end = buf.find(b'#', start) if start >= 0 else -1
        if start >= 0 and end >= 0 and len(buf) >= end + 3:
            pkt = buf[start + 1:end]
            buf = buf[end + 3:]
            sock.sendall(b'+')
            yield pkt
            continue
        data = sock.recv(65536)
        if not data:
            raise EOFError('RSP connection closed')
        buf += data


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 3334
    sock = socket.create_connection(('127.0.0.1', port), timeout=5)
    packets = packet_reader(sock)
    command = 'qRcmd,7374617475732d6a736f6e'
    body = command.encode('ascii')
    sock.sendall(b'$' + body + b'#%02x' % (sum(body) & 0xff))
    output = []
    for pkt in packets:
        if pkt.startswith(b'O') and pkt != b'OK':
            output.append(bytes.fromhex(pkt[1:].decode('ascii')).decode('utf-8'))
        elif pkt == b'OK':
            break
        else:
            # OpenOCD's generic qRcmd completion may be a bare hex output packet.
            try:
                output.append(bytes.fromhex(pkt.decode('ascii')).decode('utf-8'))
            except (ValueError, UnicodeDecodeError):
                output.append(pkt.decode('latin1'))
            break
    print(''.join(output))


if __name__ == '__main__':
    main()
