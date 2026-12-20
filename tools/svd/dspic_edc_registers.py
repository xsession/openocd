#!/usr/bin/env python3
"""Rebuild the register list of a dsPIC SVD from the device's EDC descriptor.

The dsPIC SVDs in svd/microchip were made by an external generator that read
some SFR addresses wrongly (0x3E8, 0x3F2, 0x44C and 0x456 came out as
0x8, 0xA, 0xC and 0xE, which pushed WREG5 out), dropped registers that share an
address with another one (the ECAN window registers, PMDOUT1) and kept only the
first field of each register. This tool reads the EDC file of a Microchip
device pack (``<pack>/edc/<DEVICE>.PIC``) and replaces everything between
``<registers>`` and ``</registers>`` of the SFR peripheral, plus the size of its
address block. The device header, CPU and interrupt list stay as they are.

    dspic_edc_registers.py --edc DSPIC30F5011.PIC --svd svd/microchip/dspic30f5011.svd

From the EDC:
- every SFRDef becomes a 16-bit register at its data-space address;
- fields come from every SFRMode of the register. Each mode lays its fields
  out from bit 0 upwards; an AdjustPoint skips bits. Wider fields are kept
  first, then narrower ones that do not overlap them;
- a register at an address an earlier one already uses gets
  ``<alternateRegister>`` naming that one;
- the access string gives read-only (all implemented bits 'r'), write-only
  (all 'w') or read-write;
- the POR string gives the reset value ('1' bits) and the reset mask (bits
  that are '0' or '1'; 'x', 'u' and unimplemented bits are unknown).

The register data stays subject to Microchip's pack licence.
"""
from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

EDC_NS = "http://crownking/edc"


@dataclass
class Field:
    name: str
    offset: int
    width: int
    description: str
    access: str | None = None


@dataclass
class Register:
    name: str
    address: int
    width: int
    description: str
    access: str
    reset_value: int
    reset_mask: int
    fields: list[Field] = field(default_factory=list)
    alternate: str | None = None


def _attr(element: ET.Element, name: str, default: str = "") -> str:
    return element.get(f"{{{EDC_NS}}}{name}", default)


def _int(text: str) -> int:
    return int(text, 0)


def _svd_name(cname: str) -> str:
    # XC16 names a few SFRs with a leading underscore (_APPO); the SVD names
    # follow the device header names without it.
    return cname.lstrip("_") or cname


def _bit_chars(text: str, width: int) -> list[str]:
    """EDC strings list bits MSB first; return them indexed by bit number."""
    text = text.rjust(width, "-")[-width:]
    return list(reversed(text))


def _access(chars: list[str]) -> str:
    implemented = [c for c in chars if c != "-"]
    if implemented and all(c == "r" for c in implemented):
        return "read-only"
    if implemented and all(c == "w" for c in implemented):
        return "write-only"
    return "read-write"


def _reset(chars: list[str]) -> tuple[int, int]:
    value = mask = 0
    for bit, c in enumerate(chars):
        if c in "01":
            mask |= 1 << bit
            if c == "1":
                value |= 1 << bit
    return value, mask


def _mode_fields(mode: ET.Element, width: int) -> list[Field]:
    fields = []
    bit = 0
    for item in mode:
        tag = item.tag.split("}")[-1]
        if tag == "AdjustPoint":
            bit += _int(_attr(item, "offset", "0"))
        elif tag == "SFRFieldDef":
            size = _int(_attr(item, "nzwidth", "1"))
            name = _svd_name(_attr(item, "cname") or _attr(item, "name"))
            if bit + size <= width and name:
                fields.append(Field(name, bit, size, _attr(item, "desc") or name))
            bit += size
    return fields


def _fields(sfr: ET.Element, width: int, access_chars: list[str]) -> list[Field]:
    candidates: list[Field] = []
    for mode in sfr.iter(f"{{{EDC_NS}}}SFRMode"):
        candidates.extend(_mode_fields(mode, width))
    # Wider fields first; on a tie keep the mode order.
    order = sorted(range(len(candidates)), key=lambda i: (-candidates[i].width, i))
    used = 0
    names: set[str] = set()
    chosen = []
    for i in order:
        f = candidates[i]
        bits = ((1 << f.width) - 1) << f.offset
        if bits & used or f.name in names:
            continue
        used |= bits
        names.add(f.name)
        f.access = _access(access_chars[f.offset:f.offset + f.width])
        chosen.append(f)
    return sorted(chosen, key=lambda f: f.offset)


def read_edc(path: Path) -> list[Register]:
    root = ET.parse(path).getroot()
    registers: list[Register] = []
    seen: dict[int, str] = {}
    for sfr in root.iter(f"{{{EDC_NS}}}SFRDef"):
        width = _int(_attr(sfr, "nzwidth", "0x10"))
        address = _int(_attr(sfr, "_addr"))
        name = _svd_name(_attr(sfr, "cname") or _attr(sfr, "name"))
        access_chars = _bit_chars(_attr(sfr, "access"), width)
        reset_value, reset_mask = _reset(_bit_chars(_attr(sfr, "por"), width))
        reg = Register(
            name=name,
            address=address,
            width=width,
            description=_attr(sfr, "desc") or name,
            access=_access(access_chars),
            reset_value=reset_value,
            reset_mask=reset_mask,
            fields=_fields(sfr, width, access_chars),
        )
        if address in seen:
            reg.alternate = seen[address]
        else:
            seen[address] = name
        registers.append(reg)
    registers.sort(key=lambda r: (r.address, r.alternate is not None))
    return registers


def render(registers: list[Register], base: int, indent: str = "        ") -> str:
    out = []
    i1, i2, i3 = indent, indent + "  ", indent + "    "
    for r in registers:
        out.append(f"{i1}<register>")
        out.append(f"{i2}<name>{escape(r.name)}</name>")
        out.append(f"{i2}<displayName>{escape(r.name)}</displayName>")
        out.append(f"{i2}<description>{escape(r.description)}</description>")
        if r.alternate:
            out.append(f"{i2}<alternateRegister>{escape(r.alternate)}</alternateRegister>")
        out.append(f"{i2}<addressOffset>{r.address - base:#x}</addressOffset>")
        out.append(f"{i2}<size>{r.width}</size>")
        out.append(f"{i2}<access>{r.access}</access>")
        out.append(f"{i2}<resetValue>{r.reset_value:#x}</resetValue>")
        out.append(f"{i2}<resetMask>{r.reset_mask:#x}</resetMask>")
        if r.fields:
            out.append(f"{i2}<fields>")
            for f in r.fields:
                out.append(f"{i3}<field>")
                out.append(f"{i3}  <name>{escape(f.name)}</name>")
                out.append(f"{i3}  <description>{escape(f.description)}</description>")
                out.append(f"{i3}  <bitOffset>{f.offset}</bitOffset>")
                out.append(f"{i3}  <bitWidth>{f.width}</bitWidth>")
                if f.access and f.access != r.access:
                    out.append(f"{i3}  <access>{f.access}</access>")
                out.append(f"{i3}</field>")
            out.append(f"{i2}</fields>")
        out.append(f"{i1}</register>")
    return "\n".join(out)


def rewrite_svd(svd: Path, registers: list[Register]) -> None:
    text = svd.read_text(encoding="utf-8")
    if text.count("<registers>") != 1:
        raise SystemExit(f"{svd}: expected exactly one <registers> block")
    base_match = re.search(r"<baseAddress>(0x[0-9a-fA-F]+|\d+)</baseAddress>", text)
    base = int(base_match.group(1), 0) if base_match else 0
    start = text.index("<registers>") + len("<registers>")
    end = text.index("</registers>")
    line_start = text.rfind("\n", 0, end) + 1
    closing_indent = text[line_start:end]
    body = render(registers, base, closing_indent + "  ")
    text = text[:start] + "\n" + body + "\n" + closing_indent + text[end:]
    top = max(r.address + r.width // 8 for r in registers) - base
    text = re.sub(
        r"(<addressBlock>\s*<offset>[^<]*</offset>\s*<size>)[^<]*(</size>)",
        lambda m: f"{m.group(1)}{top:#x}{m.group(2)}",
        text,
        count=1,
    )
    svd.write_text(text, encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--edc", required=True, type=Path, help="EDC .PIC file of the device")
    parser.add_argument("--svd", required=True, type=Path, help="SVD file to rewrite in place")
    args = parser.parse_args(argv)
    registers = read_edc(args.edc)
    rewrite_svd(args.svd, registers)
    alternates = sum(1 for r in registers if r.alternate)
    fields = sum(len(r.fields) for r in registers)
    print(f"{args.svd}: {len(registers)} registers ({alternates} alternate), {fields} fields")
    return 0


if __name__ == "__main__":
    sys.exit(main())
