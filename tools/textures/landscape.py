#!/usr/bin/env python3
"""Draws the procedural textures of the landscape: asphalt grain, cracks,
bushes and gullies seen from above, grass tufts and leaf clusters.

    python3 tools/textures/landscape.py            # all, into public/textures/generated
    python3 tools/textures/landscape.py leaf_atlas # one

Needs numpy, scipy and Pillow (WebP). Everything is drawn from a fixed seed, so
a run gives the same picture again. The files are lossless or high quality
WebP without an alpha channel: a browser would drop the colour under
transparent texels, so the cut-out mask is a colour channel of its own. The
script writes their entries into public/textures/manifest.json; build.mjs
(the KTX2 textures) keeps them.

Channels (docs/world-look.md):
  asphalt_grain  R albedo factor (0.5 = 1), G B normal x y       tile 1.28 m
  road_wear      R fine cracks, G crazed cracks, B stains         tile 10 m
  ground_cover   R height of bushes from above, G B normal x y    tile 48 m
  ground_relief  R G normal x y of eroded slopes, B water runs    tile 900 m
  grass_atlas    R shade, G cut-out, B accent (flower, seed)      4 x 2 cells
  leaf_atlas     R shade, G cut-out, B leaf age, 1 = wood         4 x 4 cells
  sea_foam       R threshold: foam of density d above 1 - d, G bubbles
"""
import hashlib
import io
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
from scipy.spatial import cKDTree

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'public' / 'textures'
TAU = math.tau


# --- Tools --------------------------------------------------------------------

def tile_noise(size, cells, octaves, rng, gain=0.5):
    """Tileable value noise with zero mean and unit range, `cells` periods at the first octave."""
    out = np.zeros((size, size))
    amplitude, total = 1.0, 0.0
    for o in range(octaves):
        n = cells * 2 ** o
        if n > size // 2:
            break
        grid = rng.random((n, n))
        out += amplitude * ndimage.zoom(np.pad(grid, 4, mode='wrap'), size / n, order=3, mode='grid-wrap', grid_mode=True)[
            round(4 * size / n):round(4 * size / n) + size, round(4 * size / n):round(4 * size / n) + size]
        total += amplitude
        amplitude *= gain
    out /= total
    return (out - out.mean()) / (out.max() - out.min())


def normals(height, strength):
    """x and y of the tangent space normal (0..1) of a tileable height map."""
    dx = (np.roll(height, -1, 1) - np.roll(height, 1, 1)) * 0.5 * strength
    dy = (np.roll(height, -1, 0) - np.roll(height, 1, 0)) * 0.5 * strength
    length = np.sqrt(dx * dx + dy * dy + 1)
    # Image rows run down, v runs up
    return 0.5 - 0.5 * dx / length, 0.5 + 0.5 * dy / length


def voronoi(size, points, k=2):
    """Distances and indices of the k nearest points on a torus (points in pixels)."""
    tree = cKDTree(points % size, boxsize=size)
    y, x = np.mgrid[0:size, 0:size]
    return [a.reshape(size, size, k) for a in tree.query(np.stack([x.ravel() + 0.5, y.ravel() + 0.5], 1) % size, k=k)]


def image(*channels):
    stack = np.stack([np.clip(c, 0, 1) for c in channels], -1)
    return Image.fromarray((stack * 255 + 0.5).astype(np.uint8), 'RGB')


smooth = lambda a, b, x: (lambda t: t * t * (3 - 2 * t))(np.clip((x - a) / (b - a), 0, 1))


# --- Asphalt ------------------------------------------------------------------

def asphalt_grain():
    size, rng = 512, np.random.default_rng(11)
    points = rng.random((15000, 2)) * size
    dist, idx = voronoi(size, points)
    edge = dist[..., 1] - dist[..., 0]
    stone = smooth(0.15, 1.7, edge)
    tone = rng.random(len(points))
    bright = np.where(tone > 0.93, 1.75, np.where(tone < 0.18, 0.62, 0.86 + 0.42 * (tone - 0.18)))[idx[..., 0]]
    lift = rng.random(len(points))[idx[..., 0]]
    fine = tile_noise(size, 64, 3, rng)
    soft = tile_noise(size, 6, 3, rng)
    height = stone * (0.45 + 0.75 * lift) + 0.25 * fine + 0.5 * soft
    height = ndimage.gaussian_filter(height, 0.6, mode='wrap')
    albedo = (0.68 + (bright - 0.68) * stone) * (1 + 0.22 * fine) * (1 + 0.1 * soft)
    albedo *= 1 / albedo.mean()
    nx, ny = normals(height, 1.1)
    return image(albedo * 0.5, nx, ny)


def crack_lines(size, count, rng, step=5.0, wander=0.33, length=(60, 240), branch=0.05):
    """Fine wandering cracks as anti-aliased lines on a torus."""
    scale = 3
    canvas = Image.new('L', (size * scale, size * scale), 0)
    draw = ImageDraw.Draw(canvas)
    todo = [(rng.random(2) * size, (0 if rng.random() < 0.55 else math.pi / 2) + rng.normal(0, 0.3), rng.uniform(*length), 1.0) for _ in range(count)]
    while todo:
        p, a, reach, strength = todo.pop()
        base, gone = a, 0.0
        while gone < reach:
            a += rng.normal(0, wander)
            a += (base - a) * 0.12
            q = p + np.array([math.cos(a), math.sin(a)]) * step * rng.uniform(0.5, 1.4)
            fade = strength * min(1, (reach - gone) / (0.4 * reach)) * rng.uniform(0.55, 1)
            width = max(1, round((0.8 + 1.7 * fade) * scale * 0.55))
            for ox in (-size, 0, size):
                for oy in (-size, 0, size):
                    if -20 < p[0] + ox < size + 20 and -20 < p[1] + oy < size + 20:
                        draw.line([((p[0] + ox) * scale, (p[1] + oy) * scale), ((q[0] + ox) * scale, (q[1] + oy) * scale)], fill=int(255 * min(1, 0.35 + 0.65 * fade)), width=width)
            if rng.random() < branch and strength > 0.5:
                todo.append((q.copy(), a + rng.choice([-1, 1]) * rng.uniform(0.6, 1.2), (reach - gone) * rng.uniform(0.2, 0.6), strength * 0.6))
            gone += float(np.hypot(*(q - p)))
            p = q % size
            if np.hypot(*(q - p)) > 1:
                pass
        if len(todo) > 400:
            break
    return np.asarray(canvas.resize((size, size), Image.BOX)) / 255


def road_wear():
    size, rng = 1024, np.random.default_rng(23)
    cracks = crack_lines(size, 26, rng, length=(120, 520))
    warp = np.stack([tile_noise(size, 40, 3, rng), tile_noise(size, 40, 3, rng)], -1) * 15
    points = rng.random((900, 2)) * size
    tree = cKDTree(points, boxsize=size)
    y, x = np.mgrid[0:size, 0:size]
    q = (np.stack([x, y], -1) + warp) % size
    dist, _ = tree.query(q.reshape(-1, 2), k=2)
    edge = (dist[:, 1] - dist[:, 0]).reshape(size, size)
    crazed = 1 - smooth(0.4, 2.0, edge)
    stains = 0.5 + 0.9 * tile_noise(size, 5, 6, rng, 0.62)
    return image(cracks, crazed, stains)


# --- The ground from above ------------------------------------------------------

def ground_cover():
    """Bushes from above: lumpy domes in clumps, each with its own height."""
    size, rng = 512, np.random.default_rng(37)
    clump = tile_noise(size, 4, 4, rng)
    height = np.zeros((size, size))
    lumps = tile_noise(size, 48, 3, rng)
    count = 0
    y, x = np.mgrid[0:size, 0:size]
    while count < 620:
        cx, cy = rng.random(2) * size
        want = 0.5 + 1.5 * clump[int(cy), int(cx)]
        if rng.random() > want:
            continue
        count += 1
        r = 3.5 + 17 * rng.random() ** 2.6
        top = 0.45 + 0.55 * rng.random()
        r2 = int(r * 1.5) + 2
        ys, xs = (np.arange(int(cy) - r2, int(cy) + r2 + 1)), (np.arange(int(cx) - r2, int(cx) + r2 + 1))
        gy, gx = np.meshgrid(ys, xs, indexing='ij')
        stretch, turn = rng.uniform(0.75, 1.25), rng.random() * TAU
        u = ((gx - cx) * math.cos(turn) + (gy - cy) * math.sin(turn)) * stretch
        v = (-(gx - cx) * math.sin(turn) + (gy - cy) * math.cos(turn)) / stretch
        d = np.hypot(u, v) / r + lumps[gy % size, gx % size] * 0.7
        dome = np.sqrt(np.clip(1 - d * d, 0, 1)) * top * (0.72 + 0.28 * min(1, r / 12))
        height[gy % size, gx % size] = np.maximum(height[gy % size, gx % size], dome)
    height = np.clip(height * (1 + 0.35 * lumps), 0, 1)
    shape = ndimage.gaussian_filter(height, 0.8, mode='wrap')
    nx, ny = normals(shape, 9.0)
    return image(height, nx, ny)


def ground_relief():
    """Slopes cut by water: droplets run down a tileable noise landscape."""
    size, rng = 512, np.random.default_rng(51)
    height = (tile_noise(size, 3, 6, rng, 0.52) + 0.5) * 95
    flow = np.zeros((size, size))
    n = 6000
    for _ in range(130):
        p = rng.random((n, 2)) * size
        d = np.zeros((n, 2))
        water, load, speed = np.ones(n), np.zeros(n), np.ones(n)
        for _ in range(64):
            i = np.floor(p).astype(int)
            f = p - i
            x0, y0 = i[:, 0] % size, i[:, 1] % size
            x1, y1 = (x0 + 1) % size, (y0 + 1) % size
            h00, h10, h01, h11 = height[y0, x0], height[y0, x1], height[y1, x0], height[y1, x1]
            gx = (h10 - h00) * (1 - f[:, 1]) + (h11 - h01) * f[:, 1]
            gy = (h01 - h00) * (1 - f[:, 0]) + (h11 - h10) * f[:, 0]
            here = h00 * (1 - f[:, 0]) * (1 - f[:, 1]) + h10 * f[:, 0] * (1 - f[:, 1]) + h01 * (1 - f[:, 0]) * f[:, 1] + h11 * f[:, 0] * f[:, 1]
            d = d * 0.12 - np.stack([gx, gy], 1) * 0.88
            l = np.hypot(d[:, 0], d[:, 1])
            d /= np.maximum(l, 1e-6)[:, None]
            q = p + d
            j = np.floor(q).astype(int)
            g = q - j
            a0, b0 = j[:, 0] % size, j[:, 1] % size
            a1, b1 = (a0 + 1) % size, (b0 + 1) % size
            there = height[b0, a0] * (1 - g[:, 0]) * (1 - g[:, 1]) + height[b0, a1] * g[:, 0] * (1 - g[:, 1]) + height[b1, a0] * (1 - g[:, 0]) * g[:, 1] + height[b1, a1] * g[:, 0] * g[:, 1]
            drop = there - here
            room = np.maximum(-drop, 0.01) * speed * water * 2.2
            settle = np.where(drop > 0, np.minimum(drop, load), np.maximum(load - room, 0) * 0.25)
            erode = np.where(drop > 0, 0, np.minimum(np.maximum(room - load, 0) * 0.22, np.maximum(-drop, 0)))
            change = settle - erode
            for yy, xx, w in ((y0, x0, (1 - f[:, 0]) * (1 - f[:, 1])), (y0, x1, f[:, 0] * (1 - f[:, 1])), (y1, x0, (1 - f[:, 0]) * f[:, 1]), (y1, x1, f[:, 0] * f[:, 1])):
                np.add.at(height, (yy, xx), change * w * 0.55)
                np.add.at(flow, (yy, xx), water * w)
            load += erode - settle
            speed = np.sqrt(np.maximum(speed * speed * 0.9 - drop * 0.6, 0.01))
            water *= 0.982
            p = q % size
        height = ndimage.gaussian_filter(height, 0.32, mode='wrap')
    # Metres per texel: 900 / 512
    broad = ndimage.gaussian_filter(height, 26, mode='wrap')
    nx, ny = normals(height - 0.75 * broad, 0.95)
    run = np.log1p(ndimage.gaussian_filter(flow, 0.7, mode='wrap'))
    lo, hi = np.percentile(run, [45, 99.7])
    return image(nx, ny, smooth(lo, hi, run))


# --- Cut-outs --------------------------------------------------------------------

class Cell:
    """One cell of an atlas, drawn enlarged in three greyscale layers."""

    def __init__(self, w, h, scale=4):
        self.w, self.h, self.scale = w, h, scale
        self.layers = [Image.new('L', (w * scale, h * scale), v) for v in (0, 0, 0)]
        self.draws = [ImageDraw.Draw(layer) for layer in self.layers]

    def poly(self, points, shade, accent):
        """Points in 0..1 (y up); shade and accent in 0..1."""
        s = [(x * self.w * self.scale, (1 - y) * self.h * self.scale) for x, y in points]
        self.draws[0].polygon(s, fill=int(np.clip(shade, 0, 1) * 255))
        self.draws[1].polygon(s, fill=255)
        self.draws[2].polygon(s, fill=int(np.clip(accent, 0, 1) * 255))

    def result(self, margin=3):
        mask = np.asarray(self.layers[1]) / 255
        k = self.scale
        box = lambda a: a.reshape(self.h, k, self.w, k).mean((1, 3))
        cover = box(mask)
        out = []
        for layer in (self.layers[0], self.layers[2]):
            v = box(np.asarray(layer) / 255 * mask) / np.maximum(cover, 1e-6)
            # The colour goes on under the transparent texels
            known = cover > 0.02
            if known.any():
                near = ndimage.distance_transform_edt(~known, return_distances=False, return_indices=True)
                v = v[near[0], near[1]]
            out.append(v)
        frame = np.zeros_like(cover)
        frame[margin:-margin, margin:-margin] = 1
        frame[-margin:, margin:-margin] = 1
        return np.stack([out[0], cover * frame, out[1]], -1)


def leaf_shape(cx, cy, angle, length, width, curl=0.0, pointed=0.6):
    """Outline of a leaf from its stem at (cx, cy)."""
    left, right = [], []
    a, x, y = angle, cx, cy
    steps = 5
    for i in range(steps + 1):
        t = i / steps
        w = width * math.sin(math.pi * min(1, t ** pointed)) * 0.5 + width * 0.02
        nx, ny = -math.sin(a), math.cos(a)
        left.append((x + nx * w, y + ny * w))
        right.append((x - nx * w, y - ny * w))
        a += curl / steps
        x += math.cos(a) * length / steps
        y += math.sin(a) * length / steps
    return left + right[::-1]


def blade(cell, rng, x, base, height, lean, width, shade, accent=0.0, bow=0.6, steps=7):
    """A blade or stalk of grass; returns its tip and direction."""
    left, right = [], []
    a, px, py = math.pi / 2 - lean * 0.25, x, base
    for i in range(steps + 1):
        t = i / steps
        w = width * (1 - t) ** 0.75 * 0.5 + 0.0009
        nx, ny = -math.sin(a), math.cos(a)
        left.append((px + nx * w, py + ny * w))
        right.append((px - nx * w, py - ny * w))
        a -= lean * bow * (0.4 + 1.5 * t) / steps
        px += math.cos(a) * height / steps
        py += math.sin(a) * height / steps
    # Darker at the foot
    for i in range(steps):
        t = i / steps
        cell.poly([left[i], left[i + 1], right[i + 1], right[i]], shade * (0.5 + 0.5 * min(1, t * 1.7 + 0.1)), accent)
    return px, py, a


def grass_atlas():
    rng = np.random.default_rng(71)
    cells = []

    def tuft(count, height, lean, width, spread=0.34, base=-0.01):
        cell = Cell(256, 256)
        order = sorted(range(count), key=lambda _: rng.random())
        for k, _ in enumerate(order):
            x = 0.5 + np.clip(rng.normal(0, spread * 0.42), -spread, spread)
            h = height * rng.uniform(0.5, 1.0) * (1 - 0.5 * abs(x - 0.5) / spread)
            blade(cell, rng, x, base, h, (x - 0.5) * 2.4 + rng.normal(0, lean), width * rng.uniform(0.7, 1.25), 0.45 + 0.55 * rng.random() * (0.6 + 0.4 * k / count) + 0.1)
        return cell

    # 0, 1: thin dry grass; 2: thick green grass
    cells.append(tuft(74, 0.86, 0.55, 0.017).result())
    cells.append(tuft(58, 0.74, 0.8, 0.016, 0.4).result())
    cells.append(tuft(64, 0.82, 0.5, 0.027, 0.38).result())

    # 3: wild oats: tall stalks with hanging seed heads over a low tuft
    cell = tuft(34, 0.45, 0.6, 0.015, 0.36)
    for _ in range(15):
        x = 0.5 + rng.normal(0, 0.13)
        px, py, a = blade(cell, rng, x, -0.01, rng.uniform(0.62, 0.86), (x - 0.5) * 2 + rng.normal(0, 0.35), 0.009, 0.75 + 0.25 * rng.random(), 0.45, 0.5)
        for k in range(9):
            t = k / 9
            qx, qy = px - math.cos(a) * 0.17 * (1 - t), py - math.sin(a) * 0.17 * (1 - t)
            cell.poly(leaf_shape(qx, qy, a + rng.choice([-1, 1]) * rng.uniform(0.5, 1.3), rng.uniform(0.032, 0.05), 0.015), 0.8 + 0.2 * rng.random(), 0.95)
    cells.append(cell.result())

    def flowers(stems, leaves, heads, height):
        cell = tuft(leaves, 0.42, 0.7, 0.017, 0.4)
        for _ in range(stems):
            x = 0.5 + rng.normal(0, 0.17)
            tip = blade(cell, rng, x, -0.01, height * rng.uniform(0.65, 1.0), (x - 0.5) * 1.6 + rng.normal(0, 0.25), 0.010, 0.6, 0.0, 0.4)
            heads(cell, *tip)
        return cell.result()

    def poppy(cell, x, y, a):
        r = rng.uniform(0.045, 0.062)
        for k in range(4):
            b = math.pi * (0.12 + 0.76 * k / 3)
            cell.poly(leaf_shape(x, y - 0.012, b, r * 1.35, r * 1.35, 0, 0.8), 0.72 + 0.28 * rng.random(), 1.0)

    def lupine(cell, x, y, a):
        for k in range(16):
            t = k / 16
            for side in (-1, 1):
                w = 0.036 * (1 - 0.75 * t)
                cx, cy = x + side * w * 0.45, y - 0.2 * (1 - t)
                cell.poly([(cx + math.cos(b) * w * 0.5, cy + math.sin(b) * w * 0.42) for b in np.linspace(0, TAU, 7)], 0.55 + 0.45 * rng.random(), 1.0)

    def mustard(cell, x, y, a):
        for _ in range(16):
            cx, cy = x + rng.normal(0, 0.035), y - rng.random() * 0.13
            cell.poly([(cx + math.cos(b) * 0.011, cy + math.sin(b) * 0.011) for b in np.linspace(0, TAU, 6)], 0.75 + 0.25 * rng.random(), 1.0)

    cells.append(flowers(9, 46, poppy, 0.66))
    cells.append(flowers(8, 40, lupine, 0.82))
    cells.append(flowers(13, 34, mustard, 0.86))
    # 7: dune grass and reeds: few long arching blades
    cells.append(tuft(38, 0.98, 0.85, 0.02, 0.26).result())
    # Row 0 of the image is the top: cells 4..7 lie above 0..3 in v
    top, bottom = np.concatenate(cells[4:], 1), np.concatenate(cells[:4], 1)
    return image(*np.moveaxis(np.concatenate([top, bottom], 0), -1, 0))


def leaf_cluster(rng, leaves, length, width, twigs, hang=0.0, spread=0.42, flat=1.0, pointed=0.6, whorl=None, density=1.0, lift=0.0):
    """A bough seen from outside: twigs start inside a disc and run outwards, leaves along them, drawn back to front."""
    cell = Cell(256, 256)
    parts = []
    for t in range(twigs):
        angle = TAU * (t + rng.uniform(-0.35, 0.35)) / twigs
        depth = rng.uniform(-1, 1)
        inner = spread * rng.uniform(0.0, 0.5)
        x, y = 0.5 + math.cos(angle) * inner, 0.5 + math.sin(angle) * inner * flat
        a = angle + rng.normal(0, 0.45)
        # Upright plumes: every twig turns up
        a += (math.pi / 2 - a if a < 1.5 * math.pi else math.pi / 2 + TAU - a) * lift
        reach = (spread - inner) * rng.uniform(0.75, 1.05)
        path = [(x, y)]
        for _ in range(8):
            a += rng.normal(0, 0.17)
            x += math.cos(a) * reach / 8
            y += math.sin(a) * reach / 8 * flat - hang * 0.01
            path.append((x, y))
        parts.append((depth, path, angle))
    order = []
    for depth, path, _ in parts:
        for i in range(8):
            order.append((depth - 0.05, 'twig', path[i], path[i + 1], i))
        for _ in range(int(leaves * density / twigs)):
            s = rng.random() ** 0.7 * 7.99
            i = int(s)
            f = s - i
            x, y = path[i][0] * (1 - f) + path[i + 1][0] * f, path[i][1] * (1 - f) + path[i + 1][1] * f
            along = math.atan2(path[i + 1][1] - path[i][1], path[i + 1][0] - path[i][0])
            order.append((depth + rng.normal(0, 0.35), 'leaf', (x, y), along, s / 8))
    for part in sorted(order, key=lambda p: p[0]):
        depth = part[0]
        light = 0.62 + 0.3 * np.clip(depth, -1, 1)
        if part[1] == 'twig':
            (x0, y0), (x1, y1), i = part[2], part[3], part[4]
            w = 0.011 * (1 - i / 9)
            a = math.atan2(y1 - y0, x1 - x0) + math.pi / 2
            dx, dy = math.cos(a) * w / 2, math.sin(a) * w / 2
            cell.poly([(x0 + dx, y0 + dy), (x1 + dx, y1 + dy), (x1 - dx, y1 - dy), (x0 - dx, y0 - dy)], 0.4 + 0.3 * light, 1.0)
            continue
        (x, y), along = part[2], part[3]
        if whorl:
            # Needles: a tuft of thin strokes round the twig
            for _ in range(whorl):
                a = along + rng.normal(0, 0.62)
                l = length * rng.uniform(0.7, 1.1)
                cell.poly(leaf_shape(x, y, a, l, width, rng.normal(0, 0.12), 0.8), light * rng.uniform(0.7, 1.2), 0.25 + 0.4 * rng.random())
            continue
        a = along + rng.choice([-1, 1]) * rng.uniform(0.35, 1.25)
        if hang:
            a = a * (1 - hang) + (-math.pi / 2 + rng.normal(0, 0.35)) * hang
        turned = rng.uniform(0.45, 1)
        # Upper sides face the sky and are brighter
        face = 0.72 + 0.28 * abs(math.sin(a)) * turned
        cell.poly(leaf_shape(x, y, a, length * rng.uniform(0.7, 1.15), width * turned, rng.normal(0, 0.35), pointed), light * face * rng.uniform(0.85, 1.2), 0.6 * rng.random() ** 1.6)
    return cell.result(4)


def foliage(rng, sprays, per, length, width, spread=0.415, pointed=0.6, accents=None, up=0.0):
    """A patch of a crown seen from outside: many small sprays of leaves in a ragged round shape with a few holes, the deep ones dark."""
    cell = Cell(256, 256)
    lobes = [(rng.uniform(0, TAU), rng.uniform(0.05, 0.13), k) for k in (2, 3, 5, 7)]
    holes = [(0.5 + math.cos(a) * r, 0.5 + math.sin(a) * r, rng.uniform(0.012, 0.034)) for a, r in zip(rng.uniform(0, TAU, 7), rng.uniform(0.17, 0.36, 7))]
    parts = []
    while len(parts) < sprays:
        a, r = rng.uniform(0, TAU), rng.random() ** 0.62
        edge = spread * (0.88 + sum(h * math.sin(k * a + q) for q, h, k in lobes))
        edge = min(edge, 0.45)
        x, y = 0.5 + math.cos(a) * r * edge, 0.5 + math.sin(a) * r * edge
        if any(math.hypot(x - hx, y - hy) < hr for hx, hy, hr in holes):
            continue
        parts.append((rng.random(), x, y, a + rng.normal(0, 0.7), r))
    for depth, x, y, a, r in sorted(parts):
        a += (math.pi / 2 - a) * up
        light = 0.4 + 0.52 * depth
        run = length * per * 0.3
        w = 0.0035
        dx, dy = math.cos(a), math.sin(a)
        cell.poly([(x - dy * w, y + dx * w), (x + dy * w, y - dx * w), (x + dx * run, y + dy * run)], 0.35 + 0.3 * light, 1.0)
        for k in range(per):
            t = (k + rng.random()) / per
            side = 1 if k % 2 else -1
            b = a + side * rng.uniform(0.35, 1.2) * (1 - 0.6 * t)
            turned = rng.uniform(0.5, 1)
            tint = 0.55 * rng.random() ** 1.7 if accents is None or rng.random() > accents else 0.78
            cell.poly(leaf_shape(x + dx * run * t, y + dy * run * t, b, length * rng.uniform(0.7, 1.15), width * turned, rng.normal(0, 0.3), pointed),
                      light * (0.75 + 0.25 * abs(math.sin(b))) * rng.uniform(0.85, 1.2), tint)
    return cell.result(4)


def spray(rng, length_, count, droop, width):
    """A flat conifer branch from the lower edge up: side twigs with short needles."""
    cell = Cell(256, 256)
    ribs = 15
    for i in range(ribs * 2):
        side = -1 if i % 2 else 1
        t = (i // 2 + 0.5) / ribs
        y = 0.02 + t * length_
        reach = width * (1 - t) ** 0.8 * rng.uniform(0.8, 1.1) + 0.045
        a = math.pi / 2 - side * (0.95 - 0.35 * t) + rng.normal(0, 0.06)
        x0, y0 = 0.5, y
        for k in range(count):
            f = (k + rng.random()) / count
            px, py = x0 + math.cos(a) * reach * f, y0 + math.sin(a) * reach * f - droop * f * f * 0.12
            b = a + rng.choice([-1, 1]) * rng.uniform(0.25, 0.95)
            cell.poly(leaf_shape(px, py, b, 0.047 * rng.uniform(0.7, 1.2), 0.0085, 0, 0.8), 0.5 + 0.5 * rng.random() * (0.6 + 0.4 * f), 0.15 + 0.55 * f * rng.random())
        w = 0.004
        cell.poly([(x0 - w, y0), (x0 + w, y0), (x0 + math.cos(a) * reach * 0.8, y0 + math.sin(a) * reach * 0.8 - droop * 0.07)], 0.4, 1.0)
    cell.poly([(0.492, 0), (0.508, 0), (0.502, length_), (0.498, length_)], 0.45, 1.0)
    return cell.result(4)


def bark(rng):
    n = 256
    ridge = tile_noise(n, 8, 5, rng, 0.6)
    y, x = np.mgrid[0:n, 0:n]
    # Long vertical plates: the noise stretched six times
    stretched = ndimage.map_coordinates(np.tile(ridge, (1, 1)), [(y / 6) % n, (x * 1.0) % n], order=1, mode='grid-wrap')
    plates = 1 - smooth(0.0, 0.09, np.abs(stretched))
    fine = tile_noise(n, 32, 3, rng)
    shade = 0.62 + 0.5 * stretched + 0.22 * fine - 0.38 * plates
    return np.stack([np.clip(shade, 0.08, 1), np.ones((n, n)), np.ones((n, n))], -1)


def leaf_atlas():
    rng = np.random.default_rng(97)
    cells = [
        # 0, 1: oak: many small round leaves
        foliage(rng, 215, 9, 0.042, 0.027), foliage(rng, 170, 9, 0.042, 0.027),
        # 2, 3: eucalyptus: long sickles that hang
        leaf_cluster(rng, 980, 0.108, 0.016, 30, hang=0.75, spread=0.42), leaf_cluster(rng, 760, 0.118, 0.016, 25, hang=0.82, spread=0.41),
        # 4, 5: pine needles in tufts
        leaf_cluster(rng, 190, 0.1, 0.006, 21, whorl=15, spread=0.38), leaf_cluster(rng, 150, 0.11, 0.006, 17, whorl=16, spread=0.38),
        # 6, 7: cypress: dense short scales in upright plumes
        leaf_cluster(rng, 420, 0.046, 0.0125, 30, whorl=6, spread=0.44, lift=0.55), leaf_cluster(rng, 340, 0.05, 0.0125, 25, whorl=6, spread=0.44, lift=0.4),
        # 8, 9: spruce branches
        spray(rng, 0.94, 40, 0.6, 0.40), spray(rng, 0.92, 34, 1.0, 0.36),
        # 10, 11: chaparral: small dense leaves; sage with narrow pale leaves
        foliage(rng, 240, 8, 0.036, 0.02, up=0.35), leaf_cluster(rng, 1100, 0.066, 0.0145, 30, spread=0.43, lift=0.4),
        # 12: a dry bush, mostly twigs; 13: broad garden leaves
        leaf_cluster(rng, 260, 0.05, 0.016, 44, spread=0.45, lift=0.3), foliage(rng, 135, 8, 0.062, 0.034),
        # 14: blossoms between leaves (accent through the leaf age)
        foliage(rng, 180, 9, 0.04, 0.034, accents=0.6),
        bark(rng)
    ]
    rows = [np.concatenate(cells[r * 4:r * 4 + 4], 1) for r in range(4)]
    return image(*np.moveaxis(np.concatenate(rows[::-1], 0), -1, 0))


# --- Sea ----------------------------------------------------------------------

def sea_foam():
    """Foam as a threshold map: where the value lies above 1 - d, foam of density d covers the water (so it covers the
    share d): a net of strings round holes at two scales. Fine bubbles in the second channel."""
    rng = np.random.default_rng(131)
    n = 512
    y, x = np.mgrid[0:n, 0:n].astype(float)
    warp = [tile_noise(n, 6, 4, rng) * 60, tile_noise(n, 6, 4, rng) * 60]
    height = np.zeros((n, n))
    for count, weight, width in ((60, 1.0, 13.0), (420, 0.55, 5.5), (2600, 0.3, 2.6)):
        d, _ = voronoi(n, rng.random((count, 2)) * n)
        net = 1 / (1 + ((d[..., 1] - d[..., 0]) / width) ** 2)
        height = np.maximum(height, ndimage.map_coordinates(net, [y + warp[0], x + warp[1]], order=1, mode='grid-wrap') * weight)
    height += 0.75 * tile_noise(n, 4, 5, rng, 0.62)
    # Evenly spread values: density is coverage
    rank = np.empty(n * n)
    rank[np.argsort(height.ravel(), kind='stable')] = np.linspace(0, 1, n * n)
    d, _ = voronoi(n, rng.random((9000, 2)) * n)
    return image(rank.reshape(n, n), 1 - smooth(0.4, 3.2, d[..., 0]) * 0.4, np.full((n, n), 0.5))


# --- Files -------------------------------------------------------------------------

TEXTURES = {
    'asphalt_grain': (asphalt_grain, 88, 'albedo factor, normal x y'),
    'road_wear': (road_wear, 82, 'fine cracks, crazed cracks, stains'),
    'ground_cover': (ground_cover, 90, 'bushes from above: height, normal x y'),
    'ground_relief': (ground_relief, 92, 'eroded slopes: normal x y, water runs'),
    'sea_foam': (sea_foam, 88, 'foam as a threshold of its density, bubbles'),
    'grass_atlas': (grass_atlas, None, '4 x 2 tufts: shade, cut-out, accent'),
    'leaf_atlas': (leaf_atlas, None, '4 x 4 leaf clusters: shade, cut-out, leaf age')
}


def write(name, picture, quality, note, source='tools/textures/landscape.py'):
    """Saves a picture as public/textures/generated/<name>.webp (quality None: lossless) with its manifest entry."""
    manifest_path = OUT / 'manifest.json'
    buffer = io.BytesIO()
    if quality is None:
        picture.save(buffer, 'WEBP', lossless=True, quality=100, method=6)
    else:
        picture.save(buffer, 'WEBP', quality=quality, method=6)
    data = buffer.getvalue()
    file = f'generated/{name}.webp'
    (OUT / file).write_bytes(data)
    manifest = json.loads(manifest_path.read_text())
    manifest['textures'][f'generated/{name}'] = {
        'file': file, 'kind': 'data', 'width': picture.width, 'height': picture.height, 'encoding': 'webp',
        'bytes': len(data), 'hash': hashlib.sha256(data).hexdigest()[:16], 'source': source
    }
    manifest['generated'][name] = {'texture': f'generated/{name}', 'note': note}
    manifest['textures'] = dict(sorted(manifest['textures'].items()))
    manifest_path.write_text(json.dumps(manifest, indent=1, ensure_ascii=False) + '\n')
    print(f'{file}: {picture.width} x {picture.height}, {len(data) / 1024:.0f} KB')


def main(names):
    for name in names or TEXTURES:
        draw, quality, note = TEXTURES[name]
        write(name, draw(), quality, note)


if __name__ == '__main__':
    main(sys.argv[1:])
