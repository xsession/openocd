"""rewrite_frame on made-up .debug_frame data: TI's 2-word and 1-word data alignment factors.

    python3 -m pytest contrib/c28x_c2prog_interop/scripts/test_c28x_coff_to_elf.py
"""
import struct
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import c28x_coff_to_elf as conv  # noqa: E402


def frame(daf):
    # CIE: version 1, no augmentation, caf 1, daf, RA 26 (RPC); CFA = SP
    cie = bytes([1, 0, 1]) + conv.sleb(daf) + bytes([conv.TI_RPC]) + bytes([0x0c, conv.TI_SP, 0])
    cie += b'\0' * (-(len(cie) + 8) % 4)
    out = struct.pack('<II', len(cie) + 4, 0xffffffff) + cie
    # FDE at word 0x100, 8 words: after 1, CFA = SP - 2 words (def_cfa_offset_sf, factored)
    fde = struct.pack('<II', 0x100, 8) + bytes([0x41, 0x13]) + conv.sleb(-2 // daf)
    fde += b'\0' * (-(len(fde) + 8) % 4)
    return out + struct.pack('<II', len(fde) + 4, 0) + fde


def cfa_rules(data):
    """The def_cfa_sf operands of the converted FDE (factored by the output CIE's factor)."""
    length = struct.unpack_from('<I', data, 0)[0]
    p = 4 + length + 16
    q = data.index(b'\0', 9) + 1            # after the empty augmentation string
    _, q = conv.read_uleb(data, q)
    out_daf, _ = conv.read_sleb(data, q)
    ops = data[p:]
    i = ops.index(0x12)
    _, i2 = conv.read_uleb(ops, i + 1)
    value, _ = conv.read_sleb(ops, i2)
    return out_daf, value


def test_two_word_factor():
    out, nisr = conv.rewrite_frame(frame(2), lambda loc, rng: False)
    out_daf, value = cfa_rules(out)
    assert nisr == 0
    assert out_daf * value == -4          # 2 words below SP = 4 bytes


def test_one_word_factor():
    # C2000Ware's older device_support examples: CIE data alignment 1
    out, _ = conv.rewrite_frame(frame(1), lambda loc, rng: False)
    out_daf, value = cfa_rules(out)
    assert out_daf == 2
    assert out_daf * value == -4
