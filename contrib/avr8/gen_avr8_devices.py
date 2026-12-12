#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Generate src/target/avr8_devices.inc, the device table of OpenOCD's avr8 target, from Microchip ATDF files.

Usage: gen_avr8_devices.py OUTPUT ATDF_DIR [ATDF_DIR ...]

The ATDF files come from Microchip's device packs (Apache-2.0), e.g. Microchip.ATtiny_DFP and
Microchip.ATmega_DFP from https://packs.download.microchip.com (unzip the .atpack, use its atdf/ folder).
Only facts are taken from them: memory sizes and addresses, signatures, debug interfaces and the I/O addresses
that the EDBG "AVR8 generic" device descriptors need (layout as in Microchip's MIT-licensed pymcuprog,
avr8target.py).
"""
import glob
import os
import sys
import xml.etree.ElementTree as ET


def num(text, default=0):
    if text is None:
        return default
    return int(text, 0)


def segment(space, *names, kind=None):
    if space is None:
        return None
    for seg in space.findall('memory-segment'):
        if seg.get('name') in names or (kind and seg.get('type') == kind):
            return seg
    return None


def device_entry(path):
    root = ET.parse(path).getroot()
    dev = root.find('devices/device')
    name = dev.get('name')
    arch = dev.get('architecture')
    spaces = {s.get('id'): s for s in dev.findall('address-spaces/address-space')}
    props = {}
    for group in dev.findall('property-groups/property-group'):
        for p in group.findall('property'):
            props[(group.get('name'), p.get('name'))] = p.get('value')
    ifaces = {i.get('type') for i in dev.findall('interfaces/interface')}

    sig = [num(props.get(('SIGNATURES', 'SIGNATURE%d' % i)), 0) for i in range(3)]
    data = spaces.get('data')
    prog = spaces.get('prog')
    flash = segment(prog, 'FLASH', 'PROGMEM', kind='flash')
    e = dict(name=name, arch=arch, sig=sig, ifaces=ifaces,
             flash_size=num(flash.get('size')) if flash is not None else num(prog.get('size')) if prog is not None else 0,
             flash_page=num(flash.get('pagesize'), 0) if flash is not None else 0)

    # registers: absolute data-space address = instance register-group offset + register offset
    regs = {}
    modules = {m.get('name'): m for m in root.findall('modules/module')}
    for inst_mod in dev.findall('peripherals/module'):
        mod = modules.get(inst_mod.get('name'))
        if mod is None:
            continue
        for inst in inst_mod.findall('instance'):
            for rg in inst.findall('register-group'):
                if rg.get('address-space', 'data') != 'data':
                    continue
                base = num(rg.get('offset'))
                group = next((g for g in mod.findall('register-group') if g.get('name') == rg.get('name-in-module')),
                             None)
                if group is None:
                    continue
                for r in group.findall('register'):
                    regs.setdefault(r.get('name'), (base + num(r.get('offset')), num(r.get('size'), 1)))
        for inst in inst_mod.findall('instance'):
            if inst.find('register-group') is not None:
                regs.setdefault('@' + inst.get('name'), (num(inst.find('register-group').get('offset')), 0))

    if arch == 'AVR8X':
        def seg(n):
            s = segment(data, n)
            return (num(s.get('start')), num(s.get('size')), num(s.get('pagesize'), 0)) if s is not None else (0, 0, 0)
        ee = seg('EEPROM')
        sram = seg('INTERNAL_SRAM')
        prog_base = num(props.get(('UPDI_INTERFACE', 'PROGMEM_OFFSET')), 0)
        e.update(eeprom_size=ee[1], eeprom_page=ee[2], eeprom_base=ee[0], sram_start=sram[0], sram_size=sram[1],
                 prog_base=prog_base, sigrow_base=seg('SIGNATURES')[0], fuses_base=seg('FUSES')[0],
                 fuses_size=seg('FUSES')[1], lock_base=seg('LOCKBITS')[0], userrow_base=seg('USER_SIGNATURES')[0],
                 userrow_size=seg('USER_SIGNATURES')[1],
                 nvmctrl_base=regs.get('@NVMCTRL', (0x1000, 0))[0],
                 ocd_base=0x0F80,          # every UPDI part in pymcuprog's device list
                 hv=num(props.get(('UPDI_INTERFACE', 'HV_IMPLEMENTATION')), 0),
                 addr24=1 if prog_base + e['flash_size'] > 0x10000 else 0)
    else:
        ee = segment(spaces.get('eeprom'), 'EEPROM', kind='eeprom')
        ram = segment(data, 'IRAM', 'INTERNAL_SRAM', kind='ram')
        boots = [num(s.get('start')) for s in (prog.findall('memory-segment') if prog is not None else [])
                 if s.get('name', '').startswith('BOOT_SECTION')]

        def reg(*names):
            for n in names:
                if n in regs:
                    return regs[n]
            return (0, 0)
        eear = reg('EEAR', 'EEARL')
        eearh = reg('EEARH')[0] or (eear[0] + 1 if eear[1] == 2 else 0)
        ocdr_io = num(props.get(('OCD', 'OCD_DATAREG')), 0)
        e.update(eeprom_size=num(ee.get('size')) if ee is not None else 0,
                 eeprom_page=num(ee.get('pagesize'), 0) if ee is not None else 0,
                 sram_start=num(ram.get('start')) if ram is not None else 0,
                 sram_size=num(ram.get('size')) if ram is not None else 0,
                 ocd_rev=num(props.get(('OCD', 'OCD_REVISION')), 0),
                 ocdr=ocdr_io + 0x20 if ocdr_io else 0,
                 eearh=eearh, eearl=eear[0], eecr=reg('EECR')[0], eedr=reg('EEDR')[0],
                 spmcsr=reg('SPMCSR', 'SPMCR')[0], osccal=reg('OSCCAL', 'OSCCAL0')[0],
                 boot_start=min(boots) if boots else 0,
                 jtagid=num(props.get(('SIGNATURES', 'JTAGID')), 0))
    return e


IFACE_FLAGS = [('dw', 'AVR8_IF_DW'), ('megajtag', 'AVR8_IF_JTAG'), ('updi', 'AVR8_IF_UPDI'), ('tpi', 'AVR8_IF_TPI'),
               ('isp', 'AVR8_IF_ISP')]
ARCH = {'AVR8': 'AVR8_ARCH_AVR8', 'AVR8L': 'AVR8_ARCH_AVR8L', 'AVR8X': 'AVR8_ARCH_AVR8X',
        'AVR8_XMEGA': 'AVR8_ARCH_XMEGA'}


def c_entry(e):
    flags = ' | '.join(f for k, f in IFACE_FLAGS if k in e['ifaces']) or '0'
    fields = ['.name = "%s"' % e['name'], '.arch = %s' % ARCH.get(e['arch'], 'AVR8_ARCH_AVR8'),
              '.interfaces = %s' % flags, '.signature = {0x%02X, 0x%02X, 0x%02X}' % tuple(e['sig']),
              '.flash_size = 0x%X' % e['flash_size'], '.flash_page = 0x%X' % e['flash_page'],
              '.eeprom_size = 0x%X' % e['eeprom_size'], '.eeprom_page = 0x%X' % e['eeprom_page'],
              '.sram_start = 0x%X' % e['sram_start'], '.sram_size = 0x%X' % e['sram_size']]
    if e['arch'] == 'AVR8X':
        fields += ['.updi = {.prog_base = 0x%X, .nvmctrl_base = 0x%X, .ocd_base = 0x%X, .eeprom_base = 0x%X, '
                   '.sigrow_base = 0x%X, .fuses_base = 0x%X, .fuses_size = %d, .lock_base = 0x%X, '
                   '.userrow_base = 0x%X, .userrow_size = %d, .hv_implementation = %d, .address_24bit = %d}' % (
                       e['prog_base'], e['nvmctrl_base'], e['ocd_base'], e['eeprom_base'], e['sigrow_base'],
                       e['fuses_base'], e['fuses_size'], e['lock_base'], e['userrow_base'], e['userrow_size'],
                       e['hv'], e['addr24'])]
    else:
        fields += ['.ocd = {.revision = %d, .ocdr = 0x%02X, .eearh = 0x%02X, .eearl = 0x%02X, .eecr = 0x%02X, '
                   '.eedr = 0x%02X, .spmcsr = 0x%02X, .osccal = 0x%02X, .boot_start = 0x%X, .jtag_id = 0x%X}' % (
                       e['ocd_rev'], e['ocdr'], e['eearh'], e['eearl'], e['eecr'], e['eedr'], e['spmcsr'],
                       e['osccal'], e['boot_start'], e['jtagid'])]
    return '\t{ ' + ', '.join(fields) + ' },'


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    entries = []
    for d in sys.argv[2:]:
        for path in sorted(glob.glob(os.path.join(d, '*.atdf'))):
            try:
                entries.append(device_entry(path))
            except (ET.ParseError, AttributeError, TypeError, ValueError) as err:
                print('skipped %s: %s' % (os.path.basename(path), err), file=sys.stderr)
    entries.sort(key=lambda e: e['name'].lower())
    with open(sys.argv[1], 'w') as f:
        f.write('/* SPDX-License-Identifier: GPL-2.0-or-later */\n')
        f.write('/* Generated by contrib/avr8/gen_avr8_devices.py from Microchip ATDF files (device packs,\n'
                ' * Apache-2.0): %d devices. Do not edit; regenerate instead. */\n' % len(entries))
        for e in entries:
            f.write(c_entry(e) + '\n')
    print('%d devices' % len(entries))


if __name__ == '__main__':
    main()
