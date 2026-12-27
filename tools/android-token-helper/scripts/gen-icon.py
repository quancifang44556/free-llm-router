#!/usr/bin/env python3
"""生成 512x512 线性矢量风格的 PNG 图标（无彩色 Emoji，蓝色圆角方块 + 白色钥匙/链路几何图形）。"""
import struct, zlib, math

W = H = 512

def blend(dst, src, a):
    return tuple(int(round(dst[i] * (1 - a) + src[i] * a)) for i in range(3))

img = [[(0, 0, 0) for _ in range(W)] for _ in range(H)]
blue = (0, 113, 227)
white = (255, 255, 255)

def rounded_rect_alpha(x, y, x0, y0, x1, y1, r):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return 0.0
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    d = math.hypot(x - cx, y - cy)
    return max(0.0, min(1.0, r + 0.5 - d))

for py in range(H):
    for px in range(W):
        x, y = px + 0.5, py + 0.5
        a = rounded_rect_alpha(x, y, 32, 32, 480, 480, 108)
        c = blend((0, 0, 0), blue, a) if a > 0 else (245, 245, 247)
        if a < 1:
            bg = (245, 245, 247)
            c = tuple(int(round(bg[i] * (1 - a) + c[i] * a)) for i in range(3))
        # Draw minimalist shield/keyhole geometry in white
        # Outer ring at (256, 210), radius 92, stroke 26
        d_ring = abs(math.hypot(x - 256, y - 205) - 88)
        ring_a = max(0.0, min(1.0, 13.5 - d_ring))
        # Stem from (232, 280) to (232, 372) and (280, 280) to (280, 330) horizontal bar
        stem = rounded_rect_alpha(x, y, 230, 250, 282, 370, 20)
        cut = 1.0 if (232 < x < 256 and 338 < y < 362) else 0.0
        glyph_a = max(ring_a, stem * (1 - cut))
        if glyph_a > 0:
            c = tuple(int(round(c[i] * (1 - glyph_a) + white[i] * glyph_a)) for i in range(3))
        img[py][px] = c

raw = bytearray()
for row in img:
    raw.append(0)
    for r, g, b in row:
        raw.extend((r, g, b))

def chunk(t, data):
    return struct.pack(">I", len(data)) + t + data + struct.pack(">I", zlib.crc32(t + data) & 0xffffffff)

png = b"\x89PNG\r\n\x1a\n"
png += chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
png += chunk(b"IEND", b"")
import sys
out = sys.argv[1]
open(out, "wb").write(png)
print("icon written:", out)
