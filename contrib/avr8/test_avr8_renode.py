#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""End-to-end software test of OpenOCD's avr8 target, no hardware involved:

    avr-gdb -> OpenOCD (avr8 target, EDBG link over TCP) -> virtual_edbg.py -> Renode's AVR model

usage: test_avr8_renode.py PART=ELF [PART=ELF ...]      PART: atmega328p, atmega1284p, atmega4809, attiny1614, ...
The ELF must have a main() that enables interrupts and a timer interrupt that counts in the 16-bit variable
"ticks" (Renode: tools/avr/baremetal/timer_irq.c). Renode starts with an empty flash: GDB's "load" programs it.

environment:
  OPENOCD    openocd built with the avr8 target       AVR_GDB    avr-gdb 12 or later (avr-nm beside it)
  RENODE     command that starts Renode, e.g. "dotnet /path/to/Renode.dll"
  PLATFORMS  directory with <part>.repl               KEEP       directory to keep logs in
"""
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
UPDI = re.compile(r'atmega(80|160|320|480)[89]$|attiny\d\d[1-7]?[24567]$')
JTAG = ('atmega16', 'atmega32', 'atmega164p', 'atmega324p', 'atmega644p', 'atmega1284p', 'atmega2560', 'atmega32u4')

GDB_SCRIPT = '''
set pagination off
set confirm off
set width 0
target extended-remote :{port}
monitor reset halt
echo \\n@load\\n
load
compare-sections
monitor reset halt
p/x $pc
echo \\n@main\\n
break *main
continue
p/x (unsigned long)$pc == (unsigned long)&main
p/x $sp
bt 1
delete
echo \\n@isr\\n
break *{isr}
continue
p (unsigned long)$pc == (unsigned long)&{isr}
p/x $SREG & 0x80
set $first = ticks
continue
p ticks == $first + 1
p ticks
echo \\n@step\\n
set $before = (unsigned long) $pc
stepi
p (unsigned long) $pc - $before
echo \\n@mem\\n
set var ticks = 1234
p ticks
x/2xb &ticks
set $r16 = 0x5a
set $r31 = 0xa5
p/x $r16
p/x $r31
set $saved = $sp
set $sp = $saved - 2
p $saved - $sp
set $sp = $saved
monitor mwb 0x810003 0x77
monitor mdb 0x810002 3
echo \\n@hw\\n
delete
hbreak *main
monitor reset halt
continue
p/x (unsigned long)$pc == (unsigned long)&main
hbreak *{isr}
continue
echo \\n@run\\n
delete
monitor resume
monitor sleep 300
monitor halt
p ticks != 0
echo \\n@end\\n
detach
'''


class Procs:
    def __init__(self):
        self.list = []

    def start(self, cmd, log, **kw):
        with open(log, 'wb') as f:
            p = subprocess.Popen(cmd, stdout=f, stderr=subprocess.STDOUT, **kw)
        self.list.append(p)
        return p

    def stop(self):
        for p in reversed(self.list):
            p.terminate()
            try:
                p.wait(10)
            except subprocess.TimeoutExpired:
                p.kill()


def read(path):
    with open(path, encoding='utf-8', errors='replace') as f:
        return f.read()


def wait_for(path, text, seconds, proc):
    end = time.time() + seconds
    while time.time() < end:
        if text in read(path):
            return
        if proc.poll() is not None:
            break
        time.sleep(0.2)
    sys.exit('"%s" did not appear:\n%s' % (text, read(path)))


def test(part, elf, work, index):
    variant = 'updi' if UPDI.match(part) else 'jtag' if part in JTAG else 'debugwire'
    device = re.sub('^at(mega|tiny)', lambda m: 'AT' + m.group(1), re.sub(r'(?<=\d)[pu]', lambda m: m[0].upper(), part))
    gdb = os.environ.get('AVR_GDB', 'avr-gdb')
    symbols = subprocess.run([re.sub('gdb$', 'nm', gdb), elf], capture_output=True, text=True, check=True).stdout
    isr = re.search(r' T (__vector_\d+)$', symbols, re.M).group(1)     # the timer interrupt is the only one
    gdb_port, dap_port, ocd_port = (base + index for base in (3533, 4541, 3633))
    logs = {n: os.path.join(work, '%s-%s.log' % (part, n)) for n in ('renode', 'probe', 'openocd', 'gdb')}
    resc = os.path.join(work, part + '.resc')
    with open(resc, 'w', encoding='ascii') as f:
        f.write('mach create "avr8test"\nmachine LoadPlatformDescription @%s/%s.repl\n'
                'cpu ExecutionMode SingleStep\nmachine StartGdbServer %d true\n' % (
                    os.environ['PLATFORMS'], part, gdb_port))
    procs = Procs()
    try:
        # Renode quits when its standard input ends: keep the pipe open
        p = procs.start(shlex.split(os.environ.get('RENODE', 'renode')) + [
            '--disable-xwt', '--console', '--plain', '-e', 'include @' + resc], logs['renode'], stdin=subprocess.PIPE)
        wait_for(logs['renode'], 'GDB server with all CPUs started', 60, p)
        p = procs.start([sys.executable, '-u', os.path.join(HERE, 'virtual_edbg.py'), '--gdb', 'localhost:%d' % gdb_port,
                         '--listen', str(dap_port), '--variant', variant, '--log'], logs['probe'])
        wait_for(logs['probe'], 'listening', 10, p)
        p = procs.start([os.environ.get('OPENOCD', 'openocd'), '-s', os.path.join(HERE, '..', '..', 'tcl'),
                         '-c', 'set AVR8_PORT %d; set AVR8_DEVICE %s' % (dap_port, device),
                         '-f', 'interface/microchip/avr8-edbg-tcp.cfg', '-f', 'target/microchip/avr8.cfg',
                         '-c', 'gdb port %d; tcl port disabled; telnet port disabled' % ocd_port], logs['openocd'])
        wait_for(logs['openocd'], 'Listening on port %d for gdb' % ocd_port, 20, p)
        script = os.path.join(work, part + '.gdb')
        with open(script, 'w', encoding='ascii') as f:
            f.write(GDB_SCRIPT.format(port=ocd_port, isr=isr))
        with open(logs['gdb'], 'wb') as f:
            subprocess.run([gdb, '-nx', '-batch', '-x', script, elf], stdout=f,
                           stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=180, check=False)
    finally:
        procs.stop()
    parts = re.split(r'^@(\w+)$', read(logs['gdb']), flags=re.M)
    out = dict(zip(parts[1::2], parts[2::2]))
    values = {k: re.findall(r'^\$\d+ = (.*)$', v, re.M) for k, v in out.items()}
    return out, values


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    work = os.environ.get('KEEP') or tempfile.mkdtemp()
    failed = False
    for index, arg in enumerate(sys.argv[1:]):
        part, elf = arg.split('=', 1)
        out, v = test(part, elf, work, index)
        got = v.get
        checks = {
            'load': 'Transfer rate' in out.get('load', '') and 'matched.' in out['load']
                    and 'MIS-MATCHED' not in out['load'] and got('load') == ['0x0'],
            'breakpoint at main': (got('main') or [''])[0] == '0x1' and 'main ()' in out['main'],
            'breakpoint in the timer interrupt': got('isr', [])[:3] == [
                '1', '0x80' if UPDI.match(part) else '0x0', '1'],      # AVRxt leaves the I flag set in interrupts
            'single step': got('step') in (['1'], ['2']),     # words
            'memory and registers': got('mem') == ['1234', '0x5a', '0xa5', '2']
                                    and re.search(r'0xd2\s+0x04', out['mem']) is not None
                                    and 'ff 77 ff' in out['mem'],
            'hardware breakpoint': got('hw') == ['0x1'] and 'Cannot insert hardware breakpoint' in out['hw'],
            'run and halt': got('run') == ['1'],
            'reached the end': 'end' in out,
        }
        for name, ok in checks.items():
            print('%s: %s: %s' % (part, name, 'ok' if ok else 'FAILED'))
            failed |= not ok
    print('logs: ' + work)
    sys.exit(failed)


if __name__ == '__main__':
    main()
