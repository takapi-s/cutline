"""字幕のスタイルとASS生成。

台本JSONの各行に任意で `pos`（動画ピクセル座標の中心）と `size`/`color` を
持たせ、無指定なら meta.subtitle の既定値（画面下部中央）を使う。
ASSを生成してffmpegで焼き込むと、行ごとに自由な位置へ置ける。
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

DEFAULT_STYLE = {
    "size": 46,
    "color": "#FFFFFF",
    "outline_color": "#000000",
    "outline": 2,
    "bold": True,
    "x": None,   # None = 中央
    "y": None,   # None = 下から size*1.6 程度
    "font": "Noto Sans CJK JP",
}


@dataclass(frozen=True)
class Style:
    size: int = 46
    color: str = "#FFFFFF"
    outline_color: str = "#000000"
    outline: int = 2
    bold: bool = True
    font: str = "Noto Sans CJK JP"

    @classmethod
    def from_meta(cls, meta: dict | None) -> "Style":
        base = {**DEFAULT_STYLE, **((meta or {}).get("subtitle") or {})}

        def _int(value, default: int) -> int:
            try:
                return int(value)
            except (TypeError, ValueError):
                return default

        return cls(
            size=_int(base["size"], 46),
            color=str(base["color"] or "#FFFFFF"),
            outline_color=str(base["outline_color"] or "#000000"),
            outline=_int(base["outline"], 2),
            bold=bool(base["bold"]),
            font=str(base["font"] or "Noto Sans CJK JP"),
        )


def hex_to_ass(value: str) -> str:
    """#RRGGBB → &H00BBGGRR（ASSはBGR順）"""
    v = value.strip().lstrip("#")
    if len(v) != 6:
        v = "FFFFFF"
    r, g, b = v[0:2], v[2:4], v[4:6]
    return f"&H00{b}{g}{r}".upper()


def ass_time(seconds: float) -> str:
    if seconds < 0:
        seconds = 0.0
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = seconds % 60
    return f"{h}:{m:02d}:{s:05.2f}"


def build_ass(rendered: list[dict], *, style: Style, width: int, height: int) -> str:
    """rendered: [{text, at, dur, pos?{x,y}, size?}] → ASS本文"""
    default_y = height - int(style.size * 1.55)
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {width}",
        f"PlayResY: {height}",
        "WrapStyle: 2",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, "
        "BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, "
        "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        (
            f"Style: Default,{style.font},{style.size},"
            f"{hex_to_ass(style.color)},&H000000FF,{hex_to_ass(style.outline_color)},&H64000000,"
            f"{-1 if style.bold else 0},0,0,0,100,100,0,0,1,{style.outline},0,2,20,20,40,1"
        ),
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    for item in rendered:
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        at = float(item.get("at", 0.0))
        dur = max(0.4, float(item.get("dur", 0.0)))
        pos = item.get("pos") or {}
        x = pos.get("x")
        y = pos.get("y")
        x = width // 2 if x is None else int(x)
        y = default_y if y is None else int(y)
        size = item.get("size")
        overrides = [f"\\pos({x},{y})"]
        if size:
            overrides.append(f"\\fs{int(size)}")
        if item.get("color"):
            overrides.append(f"\\c{hex_to_ass(str(item['color']))}")
        body = text.replace("\n", " ")
        lines.append(
            f"Dialogue: 0,{ass_time(at)},{ass_time(at + dur)},Default,,0,0,0,,"
            f"{{{''.join(overrides)}}}{body}"
        )
    return "\n".join(lines) + "\n"


def write_ass(rendered: list[dict], out: Path, *, style: Style, width: int, height: int) -> Path:
    out.write_text(build_ass(rendered, style=style, width=width, height=height), encoding="utf-8")
    return out


def ffmpeg_filter_path(path: Path) -> str:
    """subtitles= フィルタに渡すためのエスケープ（: と ' と \\ を守る）"""
    p = str(path.resolve())
    p = p.replace("\\", "/")
    p = re.sub(r"([:'])", r"\\\1", p)
    return p
