#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Software test of OpenOCD's avr8 serial UPDI link against fake_updi.py.

usage: OPENOCD=<openocd> test_avr8_updi.py
"""
import json
import os
import random
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
OPENOCD = os.environ.get('OPENOCD', 'openocd')


def run(part, device, size, extra=(), device_cfg=None, baud=115200):
    with tempfile.TemporaryDirectory() as d:
        link, dump, image = (os.path.join(d, n) for n in ('tty', 'dump.json', 'image.bin'))
        blob = random.Random(part).randbytes(size)
        with open(image, 'wb') as f:
            f.write(blob)
        fake = subprocess.Popen([sys.executable, os.path.join(HERE, 'fake_updi.py'), '--part', part, '--link', link,
                                 '--dump', dump, *extra], stdout=subprocess.PIPE, text=True)
        fake.stdout.readline()
        r = subprocess.run([OPENOCD, '-s', os.path.join(HERE, '..', '..', 'tcl'),
                            '-c', 'set AVR8_TTY %s; set AVR8_BAUD %d; set AVR8_DEVICE %s' % (
                                link, baud, device_cfg or device),
                            '-f', 'interface/microchip/avr8-serialupdi.cfg', '-f', 'target/microchip/avr8.cfg',
                            '-c', 'gdb port disabled; tcl port disabled; telnet port disabled', '-c', 'init',
                            '-c', 'load_image %s 0x35 bin' % image, '-c', 'avr8 flush',
                            '-c', 'verify_image %s 0x35 bin' % image,
                            '-c', 'mwb 0x81001e 0x5a 4; mdb 0x81001c 8',     # EEPROM, across a page boundary
                            '-c', 'mwb 0x820005 0xc9; mdb 0x820005',         # fuse
                            '-c', 'mdb 0x840000 3',                          # signature
                            '-c', 'if {![catch {resume}]} {error "resume must fail"}', '-c', 'shutdown'],
                           capture_output=True, text=True, timeout=120, check=False)
        time.sleep(0.2)
        fake.terminate()
        fake.wait(10)
        with open(dump, encoding='ascii') as f:
            state = json.load(f)
        return r.returncode, r.stderr + r.stdout, state, blob


def main():
    for part, device, size, extra in (('attiny1614', 'ATtiny1614', 3001, ()),
                                      ('atmega4809', 'ATmega4809', 5000, ('--needs-break',))):
        rc, log, state, blob = run(part, device, size, extra)
        flash = bytes.fromhex(state['flash'])
        checks = {
            'openocd exit code': rc == 0,
            'flash content': flash[0x35:0x35 + size] == blob and set(flash[:0x35] + flash[0x35 + size:]) == {0xFF},
            'EEPROM': bytes.fromhex(state['eeprom'])[0x1C:0x24] == b'\xff\xff\x5a\x5a\x5a\x5a\xff\xff',
            'fuse': bytes.fromhex(state['fuses'])[5] == 0xC9,
            'signature': '0x00840000: 1e' in log,
            'verified': 'verified %d bytes' % size in log,
            'left programming mode': not state['nvmprog'],
            'break': bool(state['breaks']) == bool(extra),
            'no protocol errors': not state['errors'],
        }
        bad = [k for k, ok in checks.items() if not ok]
        print('%s: %s (%d flash pages written)' % (part, 'FAILED: ' + ', '.join(bad) if bad else 'ok', state['pages']))
        if bad:
            sys.exit(log + '\n'.join(state['errors']))
    rc, log, state, _ = run('attiny1614', 'ATtiny1614', 64, device_cfg='ATtiny3217')
    if rc == 0 or 'does not match' not in log or state['pages']:
        sys.exit('a wrong device was not refused\n' + log)
    print('wrong device refused: ok')


if __name__ == '__main__':
    main()
