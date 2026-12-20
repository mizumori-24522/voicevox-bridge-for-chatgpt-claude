"""ログインメニューの背景を、ターミナルの色付き文字（▀）で描く。

使い方: python3 background.py 列数 行数 [画像ファイル]
画像を渡すとそれを縮めて描き、なければドラクエ風のワールドマップをその日の日付から作る。
"""

import datetime
import math
import os
import random
import struct
import subprocess
import sys
import tempfile


def value_noise(w, h, cell, rng):
    gw, gh = w // cell + 2, h // cell + 2
    grid = [[rng.random() for _ in range(gw)] for _ in range(gh)]

    def smooth(t):
        return t * t * (3 - 2 * t)

    out = []
    for y in range(h):
        gy, fy = divmod(y / cell, 1)
        gy, fy = int(gy), smooth(fy)
        row = []
        for x in range(w):
            gx, fx = divmod(x / cell, 1)
            gx, fx = int(gx), smooth(fx)
            a = grid[gy][gx] + (grid[gy][gx + 1] - grid[gy][gx]) * fx
            b = grid[gy + 1][gx] + (grid[gy + 1][gx + 1] - grid[gy + 1][gx]) * fx
            row.append(a + (b - a) * fy)
        out.append(row)
    return out


def fbm(w, h, rng):
    layers = [(24, 0.5), (12, 0.25), (6, 0.15), (3, 0.1)]
    noises = [(value_noise(w, h, c, rng), wt) for c, wt in layers]
    return [[sum(n[y][x] * wt for n, wt in noises) for x in range(w)] for y in range(h)]


def world_map(w, h):
    rng = random.Random(datetime.date.today().toordinal())
    height = fbm(w, h, rng)
    moist = fbm(w, h, rng)
    cx, cy = w / 2, h / 2
    for y in range(h):
        for x in range(w):
            d = math.hypot((x - cx) / cx, (y - cy) / cy)
            height[y][x] -= 0.35 * d ** 2

    flat = sorted(v for row in height for v in row)
    sea = flat[int(len(flat) * 0.55)]  # 45% くらいを陸にする

    px = [[(0, 0, 0)] * w for _ in range(h)]
    grass = []
    for y in range(h):
        for x in range(w):
            e, m = height[y][x] - sea, moist[y][x]
            if e < -0.08:
                c = (64, 104, 224) if (x + 3 * y) % 11 == 0 else (24, 56, 176)
            elif e < 0:
                c = (56, 104, 216)
            elif e < 0.015:
                c = (232, 216, 152)  # 砂浜
            elif e > 0.17:
                c = (240, 240, 240) if e > 0.21 else (148, 108, 72)  # 山と雪
            elif e > 0.13:
                c = (120, 144, 64)  # 丘
            elif m > 0.56:
                c = (24, 112, 40) if (x + y) % 2 else (48, 152, 56)  # 森
            elif m < 0.40:
                c = (224, 192, 112)  # 砂漠
            else:
                c = (80, 176, 72)  # 草原
                grass.append((x, y))
            px[y][x] = c

    rng.shuffle(grass)
    for x, y in grass[:5]:  # 町（赤い屋根）
        px[y][x] = (208, 56, 40)
    if grass[5:]:  # お城
        x, y = grass[5]
        for dx, dy in ((0, 0), (1, 0), (0, 1), (1, 1)):
            if x + dx < w and y + dy < h:
                px[y + dy][x + dx] = (200, 200, 216) if dy else (96, 96, 120)
    return px


def from_image(path, w, h):
    tmp = tempfile.mkdtemp()
    out = os.path.join(tmp, "bg.bmp")
    info = subprocess.run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", path],
                          capture_output=True, text=True, check=True).stdout.split()
    iw, ih = int(info[info.index("pixelWidth:") + 1]), int(info[info.index("pixelHeight:") + 1])
    scale = max(w / iw, h / ih)  # はみ出す分は切り落として画面いっぱいにする
    sw, sh = max(w, round(iw * scale)), max(h, round(ih * scale))
    subprocess.run(["sips", "-s", "format", "bmp", "--resampleHeightWidth", str(sh), str(sw),
                    path, "--out", out], capture_output=True, check=True)
    subprocess.run(["sips", "--cropToHeightWidth", str(h), str(w), out],
                   capture_output=True, check=True)
    data = open(out, "rb").read()
    offset = struct.unpack_from("<I", data, 10)[0]
    bw, bh = struct.unpack_from("<ii", data, 18)
    bpp = struct.unpack_from("<H", data, 28)[0] // 8
    stride = (bw * bpp + 3) & ~3
    px = []
    for y in range(abs(bh)):
        sy = abs(bh) - 1 - y if bh > 0 else y
        base = offset + sy * stride
        px.append([tuple(reversed(data[base + x * bpp: base + x * bpp + 3])) for x in range(bw)])
    return px


def render(px, cols, rows):
    lines = []
    for r in range(rows):
        top, bottom = px[2 * r], px[2 * r + 1]
        parts, last = [], None
        for c in range(cols):
            pair = (top[c], bottom[c])
            if pair != last:
                (r1, g1, b1), (r2, g2, b2) = pair
                parts.append(f"\x1b[38;2;{r1};{g1};{b1};48;2;{r2};{g2};{b2}m")
                last = pair
            parts.append("▀")
        lines.append("".join(parts) + "\x1b[0m")
    return "\n".join(lines)


def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    image = sys.argv[3] if len(sys.argv) > 3 else ""
    px = None
    if image and os.path.exists(image):
        try:
            px = from_image(image, cols, rows * 2)
        except Exception:
            px = None
    if px is None:
        px = world_map(cols, rows * 2)
    sys.stdout.write("\x1b[H" + render(px, cols, rows))


if __name__ == "__main__":
    main()
