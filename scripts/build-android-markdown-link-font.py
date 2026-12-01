"""Regenerate the Android link icon font with fonttools and skia-python."""

import re
from pathlib import Path

import skia
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.recordingPen import RecordingPen
from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.pens.transformPen import TransformPen
from fontTools.svgLib.path import parse_path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "packages/app-core/src/ui/dsh-icons.tsx"
OUTPUT = ROOT / "apps/android/assets/DshLinkIcons.otf"
UNITS = 1000
# Keep these code points stable for the matching map in markdown.tsx.
KINDS = ("image", "code", "document", "folder", "other", "github", "google", "mdn", "globe")


def read_outlines():
    source = SOURCE.read_text(encoding="utf-8").split("export const DshLinkIcon =", 1)[1]
    source = source.split("\n})", 1)[0]
    for kind in KINDS:
        start = "if (kind === '" + kind + "')" if kind != "other" else "\n  return ("
        block = source.split(start, 1)[1].split("</Svg>", 1)[0]
        x, y, width, height = map(float, re.search(r'viewBox="([^"]+)"', block)[1].split())
        assert width == height
        shapes = []
        for tag in re.findall(r"<Path\b[^>]+/>", block):
            path = skia.Path()
            pen = RecordingPen()
            parse_path(re.search(r'\bd="([^"]+)"', tag)[1], pen)
            for operation, points in pen.value:
                if operation == "endPath":
                    continue
                method = {"curveTo": "cubicTo", "qCurveTo": "quadTo", "closePath": "close"}.get(operation, operation)
                getattr(path, method)(*(coordinate for point in points for coordinate in point))
            if "stroke={color}" in tag:
                paint = skia.Paint(Style=skia.Paint.kStroke_Style, StrokeWidth=1.3)
                if 'strokeLinecap="square"' in tag:
                    paint.setStrokeCap(skia.Paint.kSquare_Cap)
                outline = skia.Path()
                paint.getFillPath(path, outline)
                path = outline
            shapes.append(path)
        assert shapes, kind
        outline = shapes[0]
        for path in shapes[1:]:
            outline = skia.Op(outline, path, skia.kUnion_PathOp)
        scale = UNITS / width
        yield kind, skia.AsWinding(outline), (scale, 0, 0, -scale, -x * scale, 820 + y * scale)


def char_string(outline, transform):
    pen = T2CharStringPen(UNITS, None)
    transformed = TransformPen(pen, transform)
    for verb, points in outline:
        coordinates = [(point.x(), point.y()) for point in points]
        if verb == skia.Path.kMove_Verb:
            transformed.moveTo(coordinates[0])
        elif verb == skia.Path.kLine_Verb:
            transformed.lineTo(coordinates[1])
        elif verb == skia.Path.kQuad_Verb:
            transformed.qCurveTo(*coordinates[1:])
        elif verb == skia.Path.kCubic_Verb:
            transformed.curveTo(*coordinates[1:])
        elif verb == skia.Path.kClose_Verb:
            transformed.closePath()
        else:
            raise ValueError(f"Unsupported path verb {verb}")
    return pen.getCharString()


def main():
    names = {"familyName": "DSH Link Icons", "styleName": "Regular", "psName": "DshLinkIcons"}
    glyphs = {".notdef": T2CharStringPen(UNITS, None).getCharString()}
    glyphs.update((kind, char_string(outline, transform)) for kind, outline, transform in read_outlines())
    font = FontBuilder(UNITS, isTTF=False)
    font.setupGlyphOrder(list(glyphs))
    font.setupCharacterMap({0xE000 + index: kind for index, kind in enumerate(KINDS)})
    font.setupCFF(names["psName"], {"FullName": names["familyName"]}, glyphs, {})
    metrics = {".notdef": (UNITS, 0)}
    metrics.update((kind, (UNITS, round(glyphs[kind].calcBounds(None)[0]))) for kind in KINDS)
    font.setupHorizontalMetrics(metrics)
    font.setupHorizontalHeader(ascent=820, descent=-180)
    font.setupNameTable(names)
    font.setupOS2(sTypoAscender=820, sTypoDescender=-180, sTypoLineGap=0, usWinAscent=820, usWinDescent=180)
    font.setupPost()
    font.setupHead(created=2082844800, modified=2082844800)
    font.font.recalcTimestamp = False
    font.save(OUTPUT)


if __name__ == "__main__":
    main()
