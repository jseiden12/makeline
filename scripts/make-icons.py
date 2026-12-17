#!/usr/bin/env python3
"""Draw the Makeline icons (icons/icon16.png, icon48.png, icon128.png).

The mark is a deep blue rounded square with a white horizontal line that has
a notch cut into it: your price placed in line. Each size is drawn at 8x and
downsampled for clean edges. Requires Pillow (pip install Pillow).

Run from the repo root:  python3 scripts/make-icons.py
"""
import os

from PIL import Image, ImageDraw

BLUE = (31, 111, 235, 255)  # #1f6feb
WHITE = (255, 255, 255, 255)
SIZES = (16, 48, 128)
SCALE = 8


def draw(size):
    s = size * SCALE
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Rounded square background.
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=round(s * 0.22), fill=BLUE)

    # The line: a thick white bar across the middle.
    thick = s * (0.16 if size <= 16 else 0.12)
    margin = s * 0.18
    y0 = s * 0.5 - thick / 2
    y1 = s * 0.5 + thick / 2
    d.rounded_rectangle([margin, y0, s - margin, y1], radius=thick / 2, fill=WHITE)

    # The notch: a downward-pointing triangle sitting on the line, slightly
    # right of centre, marking where your order sits.
    cx = s * 0.58
    half = s * (0.15 if size <= 16 else 0.12)
    top = y0 - half * 1.3
    d.polygon([(cx - half, top), (cx + half, top), (cx, y0 + thick * 0.2)], fill=WHITE)

    return img.resize((size, size), Image.LANCZOS)


def main():
    out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
    os.makedirs(out_dir, exist_ok=True)
    for size in SIZES:
        path = os.path.join(out_dir, "icon%d.png" % size)
        draw(size).save(path, optimize=True)
        print("wrote", os.path.normpath(path))


if __name__ == "__main__":
    main()
