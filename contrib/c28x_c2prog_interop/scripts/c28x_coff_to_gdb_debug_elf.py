#!/usr/bin/env python3
"""Convert a TI C28x COFF executable into a GDB-readable ELF carrying its DWARF data.

The result is not a real program for the selected compatibility architecture.
It is a debugger container for the C28x compatibility proxy: ELF symbols,
source line tables, types, and variable debug information are preserved where
possible, while execution control still belongs to the real C28x target behind
the proxy.
"""
import argparse
import base64
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

TI_BIN = Path(r'C:/ti/ccs2040/ccs/tools/compiler/ti-cgt-c2000_22.6.3.LTS/bin')
LLVM_BIN = Path(r'C:/Program Files/LLVM/bin')

DEBUG_SECTIONS = (
    '.debug_info', '.debug_abbrev', '.debug_line', '.debug_aranges',
    '.debug_pubnames', '.debug_pubtypes', '.debug_frame', '.debug_str',
    '.debug_loc', '.debug_ranges', '.debug_macinfo', '.debug_types',
)


def run(cmd, **kw):
    return subprocess.run([str(x) for x in cmd], check=True, **kw)


def existing_file(value):
    p = Path(value)
    if not p.exists():
        raise argparse.ArgumentTypeError('not found: ' + str(p))
    return p


def parse_nm(path):
    rows = []
    seen = set()
    text = subprocess.check_output([str(path[0]), str(path[1])], text=True, errors='replace')
    for line in text.splitlines():
        m = re.match(r'([0-9a-fA-F]+)\s+(\S)\s+(\S+)\s*$', line)
        if not m:
            continue
        addr, typ, name = m.groups()
        # Section names, linker-generated names, and compiler temporaries are
        # either invalid noise in the synthetic ELF or duplicates.  Undefined
        # symbols have no useful target address.
        if typ in '?Uu' or name.startswith('.') or '$' in name or name in seen:
            continue
        seen.add(name)
        rows.append((name, int(addr, 16), typ))
    return rows


def write_symbol_asm(path, elf_arch):
    insn = 'bx lr' if elf_arch == 'arm' else 'ret'
    type_token = '%function' if elf_arch == 'arm' else '@function'
    with open(path, 'w', newline='\n') as f:
        f.write('.globl __c28x_elf_stub\n')
        f.write('.type __c28x_elf_stub,' + type_token + '\n')
        f.write('__c28x_elf_stub:\n  ' + insn + '\n')


def write_symbol_rsp(symbols, path):
    with open(path, 'w', newline='\n') as f:
        for name, addr, typ in symbols:
            kind = 'function' if typ in 'tT' else 'object'
            f.write('--add-symbol\n%s=.text:0x%x,global,%s\n' % (name, addr, kind))


def extract_debug_sections(ofd, coff, xml_path, out_dir):
    run([ofd, '--xml', '--obj_display=none,sections,rawdata',
         '-o=' + str(xml_path), coff], stdout=subprocess.DEVNULL)
    root = ET.parse(xml_path).getroot()
    result = {}
    for sec in root.iter('section'):
        name = sec.findtext('name') or ''
        if not name.startswith('.debug'):
            continue
        raw_text = ''.join((sec.findtext('raw_data') or '').split())
        if not raw_text:
            continue
        data = base64.b64decode(raw_text)
        if not data:
            continue
        dest = out_dir / name
        dest.write_bytes(data)
        result[name] = dest
    return result


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('coff', type=existing_file, help='input TI C28x COFF .out')
    ap.add_argument('output', type=Path, help='output compatibility-architecture ELF with DWARF sections')
    ap.add_argument('--ofd2000', type=existing_file, default=TI_BIN / 'ofd2000.exe')
    ap.add_argument('--nm2000', type=existing_file, default=TI_BIN / 'nm2000.exe')
    ap.add_argument('--clang', type=existing_file, default=LLVM_BIN / 'clang.exe')
    ap.add_argument('--ld-lld', type=existing_file, default=LLVM_BIN / 'ld.lld.exe')
    ap.add_argument('--objcopy', type=existing_file, default=LLVM_BIN / 'llvm-objcopy.exe')
    ap.add_argument('--elf-arch', choices=('riscv32', 'arm', 'i386'), default='riscv32',
                    help='GDB-compatible ELF architecture; riscv32 is preferred because it avoids ARM odd-address Thumb semantics and is less fragile than i386 prologue analysis')
    ap.add_argument('--keep-work', action='store_true')
    ap.add_argument('--include-frame', action='store_true',
                    help='keep .debug_frame even though C28x frame register numbers do not map to the compatibility architecture')
    args = ap.parse_args()

    with tempfile.TemporaryDirectory(prefix='c28x-dwarf-', dir='.') as tmp:
        work = Path(tmp)
        xml_path = work / 'sections.xml'
        sections = extract_debug_sections(args.ofd2000, args.coff, xml_path, work)
        if '.debug_info' not in sections or '.debug_line' not in sections:
            raise SystemExit('input does not contain extractable DWARF .debug_info/.debug_line sections')

        symbols = parse_nm((args.nm2000, args.coff))
        asm = work / 'symbols.s'
        obj = work / 'symbols.o'
        write_symbol_asm(asm, args.elf_arch)
        clang_target = {'riscv32': 'riscv32-unknown-elf', 'arm': 'armv7-none-eabi', 'i386': 'i386-pc-linux-gnu'}[args.elf_arch]
        ld_emulation = {'riscv32': 'elf32lriscv', 'arm': 'armelf', 'i386': 'elf_i386'}[args.elf_arch]
        clang_extra = ['-mno-relax'] if args.elf_arch == 'riscv32' else []
        run([args.clang, '--target=' + clang_target] + clang_extra + ['-c', asm, '-o', obj])
        args.output.parent.mkdir(parents=True, exist_ok=True)
        run([args.ld_lld, '-m', ld_emulation, '-e', '__c28x_elf_stub', '-Ttext=0',
             '-o', args.output, obj])
        rsp = work / 'symbols.rsp'
        write_symbol_rsp(symbols, rsp)
        run([args.objcopy, '@' + str(rsp), args.output])

        added = []
        for name in DEBUG_SECTIONS:
            if name == '.debug_frame' and not args.include_frame:
                continue
            sec = sections.get(name)
            if not sec:
                continue
            run([args.objcopy,
                 '--add-section', name + '=' + str(sec),
                 '--set-section-flags', name + '=readonly,debug',
                 args.output])
            added.append(name)

        if args.keep_work:
            keep = args.output.with_suffix('.work')
            if keep.exists():
                shutil.rmtree(keep)
            shutil.copytree(work, keep, ignore=shutil.ignore_patterns('*.o'))

    print('C28X-COFF-GDB-DWARF-PASS symbols=%d debug_sections=%d output=%s' %
          (len(symbols), len(added), args.output))
    print('added: ' + ' '.join(added))


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as e:
        print('command failed with exit %d: %s' % (e.returncode, ' '.join(map(str, e.cmd))), file=sys.stderr)
        raise SystemExit(e.returncode)
