"""Build the v1 local fallback assets from hash-checked upstream inputs (FontTools 4.68.0)."""
import argparse
import base64
from collections import Counter
from hashlib import sha256
from pathlib import Path
import struct
import unicodedata

import fontTools
from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

INPUTS = {
    "NotoSans-Regular.ttf": "a3c4b14201354e76f360300cccf688162280b90ea1639092f1e76706a040fab4",
    "NotoSans-Bold.ttf": "0d73b5b230cffac4cba183571bfdd52c3f4dfc49cfc1b5447db99d53d2b47111",
    "NotoSansSC[wght].ttf": "a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da",
    "Latin-OFL.txt": "3a579abd469a5b75b779f244e4cebcb74451e32154503fce2c8e004d15bc7e98",
    "SC-OFL.txt": "1c05c68c34f9708415aada51f17e1b0092d2cea709bf4a94cd38114f9e73d7d9",
}
PUNCTUATION = {0x3001, 0x3002, 0x3008, 0x3009, 0x300A, 0x300B, 0x300C, 0x300D, 0x3010,
               0x3011, 0xFF01, 0xFF0C, 0xFF1A, 0xFF1B, 0xFF1F}
WIN_ANSI = (set(range(0x20, 0x7F)) |
            set(map(ord, bytes(range(0x80, 0x100)).decode("cp1252", errors="ignore")))) - {0xA0, 0xAD}
UNSUPPORTED_LAYOUT_SCALARS = {0xA0, 0xAD}
HAN_START = 0x3000
HAN_END = 0x10000
ALEX_BRUSH_SHA256 = "df702038d8e27797230c77959c139eeea38cac0caf53e19ea5b513d3b0d3362d"


def han_core():
    """Select common Han using the pinned qualification's legacy encoding ranges."""
    chars = set(PUNCTUATION)
    for codec, leads, trails in [
        ("gb2312", range(0xB0, 0xF8), range(0xA1, 0xFF)),
        ("big5", range(0xA4, 0xC7), [*range(0x40, 0x7F), *range(0xA1, 0xFF)]),
    ]:
        for lead in leads:
            for trail in trails:
                value = bytes((lead, trail)).decode(codec, errors="ignore")
                if len(value) == 1 and 0x4E00 <= ord(value) < 0xA000:
                    chars.add(ord(value))
    return chars


def save_derivative(font, key, style, codepoints, target):
    options = subset.Options(layout_features=[], name_IDs=[0, 1, 2, 3, 4, 5, 6, 13, 14, 16, 17])
    subsetter = subset.Subsetter(options=options)
    subsetter.populate(unicodes=codepoints)
    subsetter.subset(font)
    cmap = font.getBestCmap()
    assert cmap.keys() == codepoints
    # jsPDF keys ToUnicode by glyph ID. Stop if two scalars are assigned the same ID.
    aliases = {glyph for glyph, count in Counter(cmap.values()).items() if count > 1}
    assert not aliases, aliases
    family = "Projects Latin" if key == "Latin" else "Projects Han Core"
    postscript = f"Projects{key}-{style}"
    names = {1: family, 2: style, 3: f"{postscript} Version 1", 4: f"{family} {style}",
             6: postscript, 16: family, 17: style}
    for entry in list(font["name"].names):
        if entry.nameID in names:
            font["name"].setName(names[entry.nameID], entry.nameID, entry.platformID, entry.platEncID, entry.langID)
    is_bold = style == "Bold"
    italic, bold, regular = 1 << 0, 1 << 5, 1 << 6  # OS/2 fsSelection
    mac_bold, mac_italic = 1 << 0, 1 << 1  # head macStyle
    if key == "HanCore" and is_bold:
        # The variable source keeps its Regular style flags when instantiated at 700.
        font["OS/2"].fsSelection = (font["OS/2"].fsSelection & ~regular) | bold
        font["head"].macStyle |= mac_bold
    path = target / f"{postscript}.ttf"
    font.save(path)
    with TTFont(path) as saved:
        assert saved["head"].unitsPerEm == 1000
        assert saved["OS/2"].usWeightClass == (700 if is_bold else 400)
        assert saved["OS/2"].fsSelection & (italic | bold | regular) == (bold if is_bold else regular)
        assert saved["head"].macStyle & (mac_bold | mac_italic) == (mac_bold if is_bold else 0)
        assert all(entry.toUnicode() == names[entry.nameID] for entry in saved["name"].names if entry.nameID in names)
        assert all(saved["name"].getDebugName(name_id) == names[name_id] for name_id in (1, 2, 4, 6))
        return {cp: saved["hmtx"][glyph][0] for cp, glyph in saved.getBestCmap().items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("upstream", type=Path)
    parser.add_argument("project_root", type=Path)
    args = parser.parse_args()
    if fontTools.__version__ != "4.68.0":
        parser.error("Use FontTools 4.68.0 to reproduce the committed bytes.")
    for name, expected in INPUTS.items():
        if sha256((args.upstream / name).read_bytes()).hexdigest() != expected:
            parser.error(f"{name} did not match the pinned SHA-256.")
    script_path = Path(__file__).with_name("AlexBrush-Regular.ttf")
    if sha256(script_path.read_bytes()).hexdigest() != ALEX_BRUSH_SHA256:
        parser.error("The existing Alex Brush typeface did not match its pinned SHA-256.")
    with TTFont(script_path) as script:
        cmap = script.getBestCmap()
        assert len(cmap) == len(set(cmap.values()))
        script_codepoints = sorted(cp for cp in cmap if cp == 0x20 or unicodedata.category(chr(cp))[0] in "LNPS")

    target = args.project_root / "src/documents/fonts"
    target.mkdir(parents=True, exist_ok=True)
    licenses = args.project_root / "public/licenses"
    licenses.mkdir(parents=True, exist_ok=True)
    for src, out in [("Latin-OFL.txt", "ProjectsLatin-OFL.txt"), ("SC-OFL.txt", "ProjectsHanCore-OFL.txt")]:
        (licenses / out).write_bytes((args.upstream / src).read_bytes())

    sc_path = args.upstream / "NotoSansSC[wght].ttf"
    with TTFont(sc_path) as variable:
        han = han_core() & variable.getBestCmap().keys()
    with TTFont(args.upstream / "NotoSans-Regular.ttf") as regular, TTFont(args.upstream / "NotoSans-Bold.ttf") as bold:
        latin = (regular.getBestCmap().keys() & bold.getBestCmap().keys() &
                 (set(range(0xA0, 0x250)) | set(range(0x1E00, 0x1F00)))) - WIN_ANSI - UNSUPPORTED_LAYOUT_SCALARS

    latin_metrics = []
    for style, weight in [("Regular", 400), ("Bold", 700)]:
        with TTFont(args.upstream / f"NotoSans-{style}.ttf", recalcTimestamp=False) as face:
            latin_metrics.append(save_derivative(face, "Latin", style, latin, target))
        with TTFont(sc_path, recalcTimestamp=False) as variable:
            face = instantiateVariableFont(variable, {"wght": weight}, inplace=True)
            widths = save_derivative(face, "HanCore", style, han, target)
            assert all(width == 1000 for width in widths.values())

    assert len(latin) == 584 and len(han) == 8851
    packed_latin = b"".join(struct.pack(">HHH", cp, latin_metrics[0][cp], latin_metrics[1][cp]) for cp in sorted(latin))
    packed_han = bytearray((HAN_END - HAN_START) // 8)
    for cp in han:
        offset = cp - HAN_START
        packed_han[offset >> 3] |= 1 << (offset & 7)
    metrics = target / "fallback-metrics.ts"
    # Store packed data as ASCII and fixed LF regardless of the build host.
    def emit(name, data):
        encoded = base64.b64encode(data).decode("ascii")
        lines = [f"  '{encoded[pos:pos + 100]}'" for pos in range(0, len(encoded), 100)]
        return f"export const {name} =\n" + " +\n".join(lines) + ";\n"

    metrics.write_bytes(("// Generated by prepare-text-fallback.py. See docs/PDF_ENGINE.md.\n" +
                         emit("packedLatinAdvances", packed_latin) + emit("packedHanCoverage", packed_han) +
                         emit("packedSignatureCoverage", b"".join(struct.pack(">H", cp) for cp in script_codepoints))).encode("ascii"))


if __name__ == "__main__":
    main()
