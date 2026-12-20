#!/usr/bin/env python3
"""Convert a TI C28x COFF .out into a byte-addressed C28x ELF for c28x-elf-gdb.

The C28x addresses 16-bit words.  GDB, like Renode's C2000 bus, sees the
target with 8-bit bytes: byte address = 2 * word address.  This script
rewrites the program and its DWARF to that model:

  * loadable sections and symbols move to 2 * address;
  * .debug_info: sizes, member offsets, DW_OP_addr, DW_OP_plus_uconst,
    DW_OP_piece and code addresses are doubled; register-relative
    offsets (DW_OP_bregN, DW_OP_fbreg) double too: GDB doubles a register
    it reads as an address, as it does any C28x pointer;
  * .debug_line, .debug_aranges: addresses doubled;
  * .debug_frame: CFA offsets, the data and code alignment factors
    double.  Interrupt handlers (functions that
    end in IRET) get the interrupted PC from the context save area and
    keep RPC, which the TI CFI does not describe.

GDB's c28x target doubles word pointers it reads from memory and takes PC
in bytes, as Renode and the OpenOCD proxy's "c28x" profile report it.

Requires ofd2000 and nm2000 from the TI C2000 code generation tools.
"""
import argparse
import base64
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

EM_TI_C2000 = 141
IRET = 0x7602

# --------------------------------------------------------------------------
# small encoders/decoders


def uleb(v):
    out = bytearray()
    while True:
        b = v & 0x7f
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def sleb(v):
    out = bytearray()
    while True:
        b = v & 0x7f
        v >>= 7
        if (v == 0 and not b & 0x40) or (v == -1 and b & 0x40):
            out.append(b)
            return bytes(out)
        out.append(b | 0x80)


def read_uleb(d, p):
    r = s = 0
    while True:
        b = d[p]
        p += 1
        r |= (b & 0x7f) << s
        s += 7
        if not b & 0x80:
            return r, p


def read_sleb(d, p):
    r = s = 0
    while True:
        b = d[p]
        p += 1
        r |= (b & 0x7f) << s
        s += 7
        if not b & 0x80:
            if b & 0x40:
                r -= 1 << s
            return r, p


def u16(d, p):
    return struct.unpack_from('<H', d, p)[0]


def u32(d, p):
    return struct.unpack_from('<I', d, p)[0]


# --------------------------------------------------------------------------
# DWARF expressions

# opcode -> operand kinds
OPS = {0x03: 'a', 0x08: '1', 0x09: '1', 0x0a: '2', 0x0b: '2', 0x0c: '4', 0x0d: '4',
       0x0e: '8', 0x0f: '8', 0x10: 'u', 0x11: 's', 0x15: '1', 0x23: 'u', 0x2f: 'B',
       0x28: 'B', 0x90: 'u', 0x91: 's', 0x92: 'us', 0x93: 'u', 0x94: '1', 0x95: '1',
       0x96: '', 0x98: '2', 0x99: '4', 0x9a: '4', 0x9d: 'uu', 0x9e: 'V', 0x9f: ''}
DW_OP_lit1, DW_OP_shl, DW_OP_shr, DW_OP_minus = 0x31, 0x24, 0x25, 0x1c


def scale_expr(d):
    """Rewrite a word-addressed DWARF expression for the byte model."""
    out = bytearray()
    p = 0
    while p < len(d):
        op = d[p]
        p += 1
        if 0x70 <= op <= 0x8f:                       # DW_OP_bregN
            v, p = read_sleb(d, p)
            out += bytes([op]) + sleb(v * 2)
            continue
        kinds = OPS.get(op, '')
        if op == 0x03:                                # DW_OP_addr
            out += bytes([op]) + struct.pack('<I', (u32(d, p) * 2) & 0xffffffff)
            p += 4
            continue
        if op in (0x23, 0x93):                        # plus_uconst, piece
            v, p = read_uleb(d, p)
            out += bytes([op]) + uleb(v * 2)
            continue
        if op == 0x91:                                # fbreg
            v, p = read_sleb(d, p)
            out += bytes([op]) + sleb(v * 2)
            continue
        if op == 0x92:                                # bregx
            r, p = read_uleb(d, p)
            v, p = read_sleb(d, p)
            out += bytes([op]) + uleb(r) + sleb(v * 2)
            continue
        if kinds == 'B':
            raise ValueError('DWARF branch in location expression is not supported')
        start = p - 1
        for k in kinds:
            if k in '1248':
                p += int(k)
            elif k == 'u':
                _, p = read_uleb(d, p)
            elif k == 's':
                _, p = read_sleb(d, p)
            elif k == 'V':
                n, p = read_uleb(d, p)
                p += n
        out += d[start:p]
    return bytes(out)


# --------------------------------------------------------------------------
# .debug_info / .debug_abbrev

FORM_ADDR, FORM_BLOCK2, FORM_BLOCK4, FORM_DATA2, FORM_DATA4, FORM_DATA8 = 1, 3, 4, 5, 6, 7
FORM_STRING, FORM_BLOCK, FORM_BLOCK1, FORM_DATA1, FORM_FLAG, FORM_SDATA = 8, 9, 0xa, 0xb, 0xc, 0xd
FORM_STRP, FORM_UDATA, FORM_REF_ADDR, FORM_REF1, FORM_REF2, FORM_REF4 = 0xe, 0xf, 0x10, 0x11, 0x12, 0x13
FORM_REF8, FORM_REF_UDATA, FORM_INDIRECT = 0x14, 0x15, 0x16
FORM_SEC_OFFSET, FORM_EXPRLOC, FORM_FLAG_PRESENT = 0x17, 0x18, 0x19

AT_LOCATION, AT_BYTE_SIZE, AT_LOW_PC, AT_HIGH_PC, AT_STRING_LENGTH = 0x02, 0x0b, 0x11, 0x12, 0x19
AT_DATA_MEMBER_LOCATION, AT_FRAME_BASE, AT_USE_LOCATION = 0x38, 0x40, 0x4a
AT_VTABLE_ELEM_LOCATION, AT_DATA_LOCATION, AT_BYTE_STRIDE, AT_ENTRY_PC = 0x4d, 0x50, 0x51, 0x52
EXPR_ATTRS = {AT_LOCATION, AT_STRING_LENGTH, AT_DATA_MEMBER_LOCATION, AT_FRAME_BASE,
              AT_USE_LOCATION, AT_VTABLE_ELEM_LOCATION, AT_DATA_LOCATION}
ADDR_ATTRS = {AT_LOW_PC, AT_HIGH_PC, AT_ENTRY_PC}
SIZE_ATTRS = {AT_BYTE_SIZE, AT_BYTE_STRIDE, AT_DATA_MEMBER_LOCATION}


def parse_abbrevs(d, off):
    table = {}
    p = off
    while True:
        code, p = read_uleb(d, p)
        if code == 0:
            return table
        tag, p = read_uleb(d, p)
        children = d[p]
        p += 1
        specs = []
        while True:
            at, p = read_uleb(d, p)
            form, p = read_uleb(d, p)
            if at == 0 and form == 0:
                break
            specs.append((at, form))
        table[code] = (tag, children, specs)


def read_form(d, p, form, version):
    """Return (kind, value, new_p); kind in const/sconst/addr/block/ref/refaddr/raw."""
    if form == FORM_INDIRECT:
        form, p = read_uleb(d, p)
        return read_form(d, p, form, version)
    if form == FORM_ADDR:
        return 'addr', u32(d, p), p + 4
    if form in (FORM_DATA1, FORM_REF1, FORM_FLAG):
        k = 'ref' if form == FORM_REF1 else 'const'
        return k, d[p], p + 1
    if form in (FORM_DATA2, FORM_REF2):
        return ('ref' if form == FORM_REF2 else 'const'), u16(d, p), p + 2
    if form in (FORM_DATA4, FORM_REF4):
        return ('ref' if form == FORM_REF4 else 'const'), u32(d, p), p + 4
    if form in (FORM_DATA8, FORM_REF8):
        return ('ref' if form == FORM_REF8 else 'const'), struct.unpack_from('<Q', d, p)[0], p + 8
    if form == FORM_SDATA:
        v, p = read_sleb(d, p)
        return 'sconst', v, p
    if form in (FORM_UDATA, FORM_REF_UDATA):
        v, p = read_uleb(d, p)
        return ('ref' if form == FORM_REF_UDATA else 'const'), v, p
    if form == FORM_STRING:
        e = d.index(b'\0', p)
        return 'raw', d[p:e + 1], e + 1
    if form in (FORM_STRP, FORM_SEC_OFFSET):
        return 'raw', d[p:p + 4], p + 4
    if form == FORM_REF_ADDR:
        return 'refaddr', u32(d, p), p + 4
    if form == FORM_FLAG_PRESENT:
        return 'raw', b'', p
    if form in (FORM_BLOCK1, FORM_BLOCK2, FORM_BLOCK4, FORM_BLOCK, FORM_EXPRLOC):
        if form == FORM_BLOCK1:
            n, p = d[p], p + 1
        elif form == FORM_BLOCK2:
            n, p = u16(d, p), p + 2
        elif form == FORM_BLOCK4:
            n, p = u32(d, p), p + 4
        else:
            n, p = read_uleb(d, p)
        return 'block', d[p:p + n], p + n
    raise ValueError('unsupported DWARF form 0x%x' % form)


def pack_const(form, val):
    if form in (FORM_DATA1, FORM_FLAG):
        return bytes([val])
    if form == FORM_DATA2:
        return struct.pack('<H', val)
    if form == FORM_DATA4:
        return struct.pack('<I', val)
    if form == FORM_DATA8:
        return struct.pack('<Q', val)
    if form == FORM_SDATA:
        return sleb(val)
    return uleb(val)


def rewrite_info(info, abbrev, cu_ranges=None):
    """Return (new .debug_info, new .debug_abbrev, cu offset map)."""
    units = []
    p = 0
    while p < len(info):
        start = p
        length = u32(info, p)
        version = u16(info, p + 4)
        aoff = u32(info, p + 6)
        asize = info[p + 10]
        if asize != 4:
            raise ValueError('address size %d unsupported' % asize)
        table = parse_abbrevs(abbrev, aoff)
        end = p + 4 + length
        q = p + 11
        dies = []
        while q < end:
            doff = q
            code, q = read_uleb(info, q)
            if code == 0:
                dies.append((doff, None, None, None))
                continue
            tag, children, specs = table[code]
            attrs = []
            for at, form in specs:
                kind, val, q = read_form(info, q, form, version)
                attrs.append((at, form, kind, val))
            dies.append((doff, tag, children, attrs))
        # TI compile units carry no address range; GDB needs one to find
        # the unit's symbols for a PC.  Take it from .debug_aranges.
        rng = (cu_ranges or {}).get(start)
        if dies and dies[0][1] == 0x11 and rng and \
                not any(a[0] in (AT_LOW_PC, AT_HIGH_PC, 0x55) for a in dies[0][3]):
            doff, tag, children, attrs = dies[0]
            dies[0] = (doff, tag, children, attrs + [(AT_LOW_PC, FORM_ADDR, 'addr', rng[0]),
                                                      (AT_HIGH_PC, FORM_ADDR, 'addr', rng[1])])
        units.append((start, version, dies))
        p = end

    new_abbrev = {}
    abbrev_out = bytearray()

    def abbrev_code(tag, children, specs):
        key = (tag, children, tuple(specs))
        if key not in new_abbrev:
            code = len(new_abbrev) + 1
            new_abbrev[key] = code
            abbrev_out.extend(uleb(code) + uleb(tag) + bytes([children]))
            for at, form in specs:
                abbrev_out.extend(uleb(at) + uleb(form))
            abbrev_out.extend(b'\0\0')
        return new_abbrev[key]

    def encode(die, cu_start, offmap):
        doff, tag, children, attrs = die
        if tag is None:
            return b'\0'
        specs = []
        body = bytearray()
        for at, form, kind, val in attrs:
            if kind == 'addr':
                nf, data = FORM_ADDR, struct.pack('<I', (val * 2) & 0xffffffff)
            elif kind == 'block':
                data = scale_expr(val) if at in EXPR_ATTRS else val
                nf, data = FORM_BLOCK, uleb(len(data)) + data
            elif kind in ('const', 'sconst') and (at in SIZE_ATTRS or at == AT_HIGH_PC):
                nf, data = (FORM_UDATA, uleb(val * 2)) if val >= 0 else (FORM_SDATA, sleb(val * 2))
            elif kind in ('const', 'sconst'):
                nf, data = form, pack_const(form, val)
            elif kind in ('ref', 'refaddr'):
                # Always DW_FORM_ref_addr: an alias may lead to another unit.
                old = resolve(cu_start + val if kind == 'ref' else val)
                target = offmap.get(old) if offmap is not None else 0
                nf, data = FORM_REF_ADDR, struct.pack('<I', target or 0)
            else:
                nf, data = form, val
            specs.append((at, nf))
            body += data
        return uleb(abbrev_code(tag, children, specs)) + body

    # TI wraps some types in vendor tags GDB does not know (0x4080 on
    # far pointer targets).  Point references through them.
    alias = {}
    for cu_start, version, dies in units:
        for doff, tag, children, attrs in dies:
            if tag is not None and tag >= 0x4080 and tag <= 0x40ff:
                for at, form, kind, val in attrs:
                    if at == 0x49 and kind in ('ref', 'refaddr'):
                        alias[doff] = cu_start + val if kind == 'ref' else val

    def resolve(off):
        for _ in range(8):
            if off not in alias:
                break
            off = alias[off]
        return off

    # Pass 1 sizes (encoding size does not depend on reference values).
    offmap = {}
    pos = 0
    for cu_start, version, dies in units:
        offmap[cu_start] = pos
        q = pos + 11
        for die in dies:
            offmap[die[0]] = q
            q += len(encode(die, cu_start, None))
        pos = q
    # Pass 2.
    out = bytearray()
    cu_map = {}
    for cu_start, version, dies in units:
        cu_map[cu_start] = len(out)
        offmap['@cu'] = len(out)
        body = bytearray()
        for die in dies:
            body += encode(die, cu_start, offmap)
        out += struct.pack('<IHIB', len(body) + 7, version, 0, 4) + body
    abbrev_out.extend(b'\0')
    return bytes(out), bytes(abbrev_out), cu_map


# --------------------------------------------------------------------------
# .debug_line, .debug_aranges


def rewrite_line(d):
    d = bytearray(d)
    p = 0
    while p < len(d):
        length = u32(d, p)
        end = p + 4 + length
        version = u16(d, p + 4)
        hdr_len = u32(d, p + 6)
        q = p + 10
        prog = q + hdr_len
        min_inst = d[q]
        d[q] = min_inst * 2
        q += 1
        if version >= 4:
            q += 1
        q += 1                                  # default_is_stmt
        q += 2                                  # line_base, line_range
        opcode_base = d[q]
        lens = list(d[q + 1:q + opcode_base])
        q = prog
        while q < end:
            op = d[q]
            q += 1
            if op == 0:
                n, q = read_uleb(d, q)
                sub = d[q]
                if sub == 2 and n == 5:
                    struct.pack_into('<I', d, q + 1, (u32(d, q + 1) * 2) & 0xffffffff)
                q += n
            elif op == 9:                       # DW_LNS_fixed_advance_pc
                v = u16(d, q) * 2
                if v > 0xffff:
                    raise ValueError('fixed_advance_pc overflow')
                struct.pack_into('<H', d, q, v)
                q += 2
            elif op < opcode_base:
                for _ in range(lens[op - 1]):
                    _, q = read_uleb(d, q)
        p = end
    return bytes(d)


def aranges_bounds(d):
    """Word-address [low, high) per .debug_info unit offset."""
    out = {}
    p = 0
    while p < len(d):
        end = p + 4 + u32(d, p)
        info_off = u32(d, p + 6)
        q = p + 16
        while q + 8 <= end:
            a, n = struct.unpack_from('<II', d, q)
            if n:
                lo, hi = out.get(info_off, (a, a + n))
                out[info_off] = (min(lo, a), max(hi, a + n))
            q += 8
        p = end
    return out


def rewrite_aranges(d, cu_map):
    d = bytearray(d)
    p = 0
    while p < len(d):
        length = u32(d, p)
        end = p + 4 + length
        info_off = u32(d, p + 6)
        struct.pack_into('<I', d, p + 6, cu_map.get(info_off, info_off))
        q = p + 16                              # 12-byte header, tuples 8-aligned
        while q + 8 <= end:
            a, n = struct.unpack_from('<II', d, q)
            struct.pack_into('<II', d, q, (a * 2) & 0xffffffff, (n * 2) & 0xffffffff)
            q += 8
        p = end
    return bytes(d)


# --------------------------------------------------------------------------
# .debug_frame

TI_SP, TI_PC, TI_RPC = 20, 25, 26
# The output data alignment factor is the input's in bytes: TI's compilers emit 2 words (CGT 6 and later) or
# 1 word (C2000Ware's older device_support examples), and factored offsets are copied unchanged.


def cfa_expr(reg, off, daf=2):
    """CFA = reg + off words.  GDB reads registers as word pointers and
    doubles them, so only the offset needs scaling.  ``daf``: the CIE's factor in words."""
    off *= 2
    new_daf = daf * 2
    if off >= 0:
        return bytes([0x0c]) + uleb(reg) + uleb(off)                 # def_cfa
    if new_daf and off % new_daf == 0:
        return bytes([0x12]) + uleb(reg) + sleb(off // new_daf)      # def_cfa_sf
    e = bytes([0x92]) + uleb(reg) + sleb(off)
    return bytes([0x0f]) + uleb(len(e)) + e                          # def_cfa_expression


def rewrite_cfi(d, p, end, caf, daf, state, isr):
    """Re-encode CFA instructions.  Offsets in the input are in words."""
    out = bytearray()
    stack = []
    while p < end:
        op = d[p]
        p += 1
        hi, lo = op & 0xc0, op & 0x3f
        if hi == 0x40:                                   # advance_loc
            out.append(op)
        elif hi == 0x80:                                 # offset
            v, p = read_uleb(d, p)
            if not (isr and lo == TI_RPC):
                out += bytes([op]) + uleb(v)
        elif hi == 0xc0:                                 # restore
            if not (isr and lo == TI_RPC):
                out.append(op)
        elif op == 0x00:
            pass
        elif op == 0x01:                                 # set_loc
            out += bytes([op]) + struct.pack('<I', u32(d, p) * 2)
            p += 4
        elif op in (0x02, 0x03, 0x04):                   # advance_loc1/2/4
            n = {2: 1, 3: 2, 4: 4}[op]
            out += d[p - 1:p + n]
            p += n
        elif op in (0x05, 0x11):                         # offset_extended(_sf)
            r, p = read_uleb(d, p)
            v, p = (read_uleb if op == 0x05 else read_sleb)(d, p)
            if not (isr and r == TI_RPC):
                out += bytes([op]) + uleb(r) + (uleb if op == 0x05 else sleb)(v)
        elif op in (0x06, 0x07, 0x08):                   # restore_ext, undefined, same_value
            r, p = read_uleb(d, p)
            if not (isr and r == TI_RPC):
                out += bytes([op]) + uleb(r)
        elif op == 0x09:                                 # register
            r, p = read_uleb(d, p)
            r2, p = read_uleb(d, p)
            out += bytes([op]) + uleb(r) + uleb(r2)
        elif op == 0x0a:
            stack.append(dict(state))
            out.append(op)
        elif op == 0x0b:
            state.update(stack.pop())
            out.append(op)
        elif op in (0x0c, 0x12):                         # def_cfa(_sf)
            r, p = read_uleb(d, p)
            v, p = (read_uleb if op == 0x0c else read_sleb)(d, p)
            state['reg'], state['off'] = r, v if op == 0x0c else v * daf
            out += cfa_expr(state['reg'], state['off'], daf)
        elif op == 0x0d:                                 # def_cfa_register
            r, p = read_uleb(d, p)
            state['reg'] = r
            out += cfa_expr(state['reg'], state['off'], daf)
        elif op in (0x0e, 0x13):                         # def_cfa_offset(_sf)
            v, p = (read_uleb if op == 0x0e else read_sleb)(d, p)
            state['off'] = v if op == 0x0e else v * daf
            out += cfa_expr(state['reg'], state['off'], daf)
        elif op in (0x10, 0x16):                         # expression, val_expression
            r, p = read_uleb(d, p)
            n, p = read_uleb(d, p)
            e = scale_expr(d[p:p + n])
            p += n
            out += bytes([op]) + uleb(r) + uleb(len(e)) + e
        elif op == 0x14:                                 # val_offset
            r, p = read_uleb(d, p)
            v, p = read_uleb(d, p)
            out += bytes([op]) + uleb(r) + uleb(v)
        elif op == 0x15:                                 # val_offset_sf
            r, p = read_uleb(d, p)
            v, p = read_sleb(d, p)
            out += bytes([op]) + uleb(r) + sleb(v)
        else:
            raise ValueError('unsupported CFA opcode 0x%02x' % op)
    return bytes(out)


# The caller's SP (a word address) is the CFA (a byte address) / 2.
SP_RULE = bytes([0x16, TI_SP, 2, DW_OP_lit1, DW_OP_shr])

# Interrupt frames.  The context save (SPRU430) adds 1 to SP, then pushes
# 7 even-aligned longs, the interrupted PC last: the entry SP is the
# interrupted SP + 15 and the PC sits at (entry SP - 2) & ~1.  The handler's
# ASP may add 1 more, which TI's CFI does not count; ASP records it in
# ST1.SPA (bit 4).  With CFA from the CFI (bytes) and A = 2 * SPA:
#   PC = 2 * mem32[(CFA - A) & ~3],  SP = (CFA - A) / 2 - 13.
# GDB reads ST1 as a pointer (doubled), so (2 * ST1 >> 4) & 2 = 2 * SPA.
TI_ST1 = 24
_ISR_ADJ = bytes([0x70 + TI_ST1, 0, 0x34, DW_OP_shr, 0x32, 0x1a, DW_OP_minus])   # breg24 0; lit4; shr; lit2; and; minus
_ISR_PC = _ISR_ADJ + bytes([0x09, 0xfc, 0x1a, 0x06, DW_OP_lit1, DW_OP_shl])     # const1s -4; and; deref; lit1; shl
_ISR_SP = _ISR_ADJ + bytes([DW_OP_lit1, DW_OP_shr, 0x08, 13, DW_OP_minus])
ISR_RULES = (
    bytes([0x16, TI_PC, len(_ISR_PC)]) + _ISR_PC
    + bytes([0x16, TI_SP, len(_ISR_SP)]) + _ISR_SP
    # RPC is not touched by the interrupt or by the handler (LCR saves it).
    + bytes([0x08, TI_RPC])
)


def rewrite_frame(d, is_isr):
    out = bytearray()
    cies = {}
    p = 0
    nisr = 0
    while p < len(d):
        length = u32(d, p)
        if length == 0:
            break
        end = p + 4 + length
        cid = u32(d, p + 4)
        if cid == 0xffffffff:
            version = d[p + 8]
            q = p + 9
            e = d.index(b'\0', q)
            aug = d[q:e]
            if aug:
                raise ValueError('CIE augmentation unsupported')
            q = e + 1
            caf, q = read_uleb(d, q)
            daf, q = read_sleb(d, q)
            if daf == 0:
                raise ValueError('CIE data alignment 0')
            if version == 1:
                ra, q = d[q], q + 1
            else:
                ra, q = read_uleb(d, q)
            state = {'reg': TI_SP, 'off': 0}
            body = bytes([version]) + b'\0' + uleb(caf * 2) + sleb(daf * 2) + \
                (bytes([ra]) if version == 1 else uleb(ra)) + cfa_expr(TI_SP, 0, daf) + SP_RULE
            body += rewrite_cfi(d, q, end, caf, daf, state, False)
            body += b'\0' * (-(len(body) + 8) % 4)
            cies[p] = (len(out), caf, daf, dict(state))
            out += struct.pack('<II', len(body) + 4, 0xffffffff) + body
        else:
            cie_new, caf, daf, cstate = cies[cid]
            loc, rng = struct.unpack_from('<II', d, p + 8)
            isr = is_isr(loc, rng)
            nisr += isr
            state = dict(cstate)
            body = struct.pack('<II', loc * 2, rng * 2)
            body += rewrite_cfi(d, p + 16, end, caf, daf, state, isr)
            if isr:
                body = body[:8] + ISR_RULES + body[8:]
            body += b'\0' * (-(len(body) + 8) % 4)
            out += struct.pack('<II', len(body) + 4, cie_new) + body
        p = end
    return bytes(out), nisr


# --------------------------------------------------------------------------
# COFF input via ofd2000/nm2000


def default_tool(env, names):
    d = os.environ.get(env)
    for n in names:
        if d and (Path(d) / 'bin' / n).exists():
            return Path(d) / 'bin' / n
        w = shutil.which(n)
        if w:
            return Path(w)
    return Path(names[0])


def read_sections(ofd, coff, work):
    xml_path = work / 'sections.xml'
    subprocess.run([str(ofd), '--xml', '--obj_display=none,sections,rawdata',
                    '-o=' + str(xml_path), str(coff)], check=True, stdout=subprocess.DEVNULL)
    secs = []
    for s in ET.parse(xml_path).getroot().iter('section'):
        raw = base64.b64decode(''.join((s.findtext('raw_data') or '').split()))
        flags = {c.tag for c in s if (c.text or '').strip() == 'true'}
        secs.append(dict(name=s.findtext('name') or '', run=int(s.findtext('physical_addr'), 16),
                         load=int(s.findtext('virtual_addr'), 16),
                         size=int(s.findtext('raw_data_size'), 16), raw=raw, flags=flags,
                         page=int(s.findtext('page') or '0', 16)))
    return secs


def read_symbols(nm, coff):
    rows, seen = [], set()
    text = subprocess.check_output([str(nm), str(coff)], text=True, errors='replace')
    for line in text.splitlines():
        m = re.match(r'([0-9a-fA-F]+)\s+(\S)\s+(\S+)\s*$', line)
        if not m:
            continue
        addr, typ, name = m.groups()
        if typ in '?Uu' or name.startswith('.') or '$' in name or name in seen:
            continue
        seen.add(name)
        rows.append((name, int(addr, 16), typ))
    for name, value, typ in list(rows):
        alias = name[1:]
        if name.startswith('_') and alias and alias not in seen:
            seen.add(alias)
            rows.append((alias, value, typ))
    return rows


# --------------------------------------------------------------------------
# ELF output


def write_elf(path, entry, alloc, debug, symbols):
    """alloc: list of (name, run, load, data-or-None(size), flags); debug: list of (name, bytes)."""
    shstr = bytearray(b'\0')

    def sname(n):
        off = len(shstr)
        shstr.extend(n.encode() + b'\0')
        return off

    sections = [None]          # (name_off, type, flags, addr, data/size, link, info, align, entsize)
    phdrs = []
    for name, run, load, data, wx in alloc:
        flags = 2 | (4 if wx == 'x' else 1)                 # ALLOC | EXEC or WRITE
        if isinstance(data, int):
            sections.append([sname(name), 8, flags, run, data, 0, 0, 2, 0])
        else:
            sections.append([sname(name), 1, flags, run, data, 0, 0, 2, 0])
            phdrs.append((len(sections) - 1, run, load, wx))
    for name, data in debug:
        sections.append([sname(name), 1, 0, 0, data, 0, 0, 1, 0])
    strtab = bytearray(b'\0')
    symtab = bytearray(b'\0' * 16)
    for name, value, typ, shndx in symbols:
        off = len(strtab)
        strtab.extend(name.encode() + b'\0')
        stt = 2 if typ in 'tT' else 1
        bind = 0 if typ.islower() else 1
        symtab += struct.pack('<IIIBBH', off, value, 0, (bind << 4) | stt, 0, shndx)
    # local symbols must come first; sort
    entries = [symtab[i:i + 16] for i in range(16, len(symtab), 16)]
    entries.sort(key=lambda e: e[12] >> 4)
    nlocal = 1 + sum(1 for e in entries if e[12] >> 4 == 0)
    symtab = bytearray(b'\0' * 16) + b''.join(entries)
    symtab_idx = len(sections)
    sections.append([sname('.symtab'), 2, 0, 0, bytes(symtab), symtab_idx + 1, nlocal, 4, 16])
    sections.append([sname('.strtab'), 3, 0, 0, bytes(strtab), 0, 0, 1, 0])
    shstr_idx = len(sections)
    sections.append([sname('.shstrtab'), 3, 0, 0, None, 0, 0, 1, 0])
    sections[-1][4] = bytes(shstr)

    ehsize, phentsize, shentsize = 52, 32, 40
    off = ehsize + phentsize * len(phdrs)
    body = bytearray()
    offsets = [0]
    for s in sections[1:]:
        pad = -(off + len(body)) % 4
        body += b'\0' * pad
        offsets.append(off + len(body))
        if not isinstance(s[4], int):
            body += s[4]
    shoff = off + len(body) + (-(off + len(body)) % 4)
    body += b'\0' * (shoff - off - len(body))
    out = bytearray()
    out += b'\x7fELF' + bytes([1, 1, 1, 0]) + b'\0' * 8
    out += struct.pack('<HHIIIIIHHHHHH', 2, EM_TI_C2000, 1, entry, ehsize if phdrs else 0, shoff, 0,
                       ehsize, phentsize, len(phdrs), shentsize, len(sections), shstr_idx)
    for idx, run, load, wx in phdrs:
        s = sections[idx]
        flags = 4 | (1 if wx == 'x' else 2)
        out += struct.pack('<IIIIIIII', 1, offsets[idx], run, load, len(s[4]), len(s[4]), flags, 2)
    out += body
    out += b'\0' * 40
    for i, s in enumerate(sections[1:], 1):
        size = s[4] if isinstance(s[4], int) else len(s[4])
        out += struct.pack('<IIIIIIIIII', s[0], s[1], s[2], s[3], offsets[i], size, s[5], s[6], s[7], s[8])
    Path(path).write_bytes(out)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('coff', type=Path, help='TI C28x COFF .out')
    ap.add_argument('output', type=Path, help='C28x ELF for c28x-elf-gdb')
    ap.add_argument('--ofd2000', type=Path, default=default_tool('C2000_CGT', ['ofd2000']))
    ap.add_argument('--nm2000', type=Path, default=default_tool('C2000_CGT', ['nm2000']))
    ap.add_argument('--entry', default='code_start', help='entry symbol (default code_start, else _c_int00)')
    args = ap.parse_args()

    with tempfile.TemporaryDirectory(prefix='c28x-elf-') as tmp:
        secs = read_sections(args.ofd2000, args.coff, Path(tmp))
    symbols = read_symbols(args.nm2000, args.coff)
    dbg = {s['name']: s['raw'] for s in secs if s['name'].startswith('.debug') and s['raw']}
    if '.debug_info' not in dbg or '.debug_abbrev' not in dbg:
        raise SystemExit('no DWARF in ' + str(args.coff) + ' (build with -g)')

    alloc, code = [], []
    for s in secs:
        f = s['flags']
        if not s['size'] or f & {'dummy', 'copy', 'noload'} or s['name'].startswith('$'):
            continue
        if 'bss' in f:
            alloc.append((s['name'], s['run'] * 2, s['run'] * 2, s['size'], 'w'))
        elif f & {'text', 'data'} and s['raw']:
            wx = 'x' if 'text' in f else 'w'
            alloc.append((s['name'], s['run'] * 2, s['load'] * 2, s['raw'], wx))
            code.append((s['run'], s['raw']))
            if s['load'] != s['run']:
                code.append((s['load'], s['raw']))

    def word_at(w):
        for base, raw in code:
            if base <= w < base + len(raw) // 2:
                return u16(raw, (w - base) * 2)
        return None

    def is_isr(loc, rng):
        if not rng:
            return False
        return word_at(loc + rng - 1) == IRET

    bounds = aranges_bounds(dbg['.debug_aranges']) if '.debug_aranges' in dbg else {}
    info, abbrev, cu_map = rewrite_info(dbg['.debug_info'], dbg['.debug_abbrev'], bounds)
    debug = [('.debug_info', info), ('.debug_abbrev', abbrev)]
    if '.debug_line' in dbg:
        debug.append(('.debug_line', rewrite_line(dbg['.debug_line'])))
    if '.debug_aranges' in dbg:
        debug.append(('.debug_aranges', rewrite_aranges(dbg['.debug_aranges'], cu_map)))
    nisr = 0
    if '.debug_frame' in dbg:
        frame, nisr = rewrite_frame(dbg['.debug_frame'], is_isr)
        debug.append(('.debug_frame', frame))
    for name in ('.debug_str',):
        if name in dbg:
            debug.append((name, dbg[name]))

    def shndx(word):
        for i, (name, run, load, data, wx) in enumerate(alloc, 1):
            size = data if isinstance(data, int) else len(data)
            if run <= word * 2 < run + size:
                return i
        return 0xfff1                                              # SHN_ABS

    syms = [(n, (v * 2) & 0xffffffff, t, shndx(v)) for n, v, t in symbols]
    names = {n: v for n, v, t in symbols}
    entry = names.get(args.entry, names.get('_c_int00', 0)) * 2
    args.output.parent.mkdir(parents=True, exist_ok=True)
    write_elf(args.output, entry, alloc, debug, syms)
    print('C28X-ELF-PASS sections=%d symbols=%d isr_frames=%d output=%s' %
          (len(alloc), len(syms), nisr, args.output))


if __name__ == '__main__':
    main()
