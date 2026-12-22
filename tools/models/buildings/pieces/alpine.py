# Alpine village (Ramsen-Tal, map alpen-pass): chalets with a rendered ground floor on a stone
# plinth, a boarded upper floor, a low gable roof (22 deg) with deep eaves, balconies with flower
# boxes, shutters, purlin ends and a stack of firewood; a farmhouse with the barn under the same
# roof; and the village church with its onion dome.
#
# Params (kit.json):
#   form      "chalet" (gable to the street), "house" (eaves to the street), "farm" (eaves, the
#             barn on the right), "church"
#   width, depth (m), seed
#   roof      "shingle" (grey) or "snow" (the same roof under a snow blanket, for the high places;
#             buildings.ts picks it by the ground's height)
#   wood      "dark" | "honey" | "weathered"; upper "wood" | "plaster"; shutters "green" | "red" | "wood"
import math
from bd_kit import (K, Opening, tile, pal, decal, wall, box, lin, mul, rect, with_frame, Rng, WHITE, UP, beam,
                    cylinder, gable_roof, plane_poly, quad3, tri3)
from mathutils import Vector

PLINTH = 0.45          # stone base, floor level
GROUND = 3.15          # top of the rendered ground floor
STOREY = 2.65          # upper floor
FOUNDATION = 2.0
PITCH = 22.0
EAVES = 1.15           # roof beyond the eaves walls
GABLE = 1.35           # roof beyond the gables
BALCONY = 1.1
SNOW = 0.34            # snow blanket on a roof

PLASTER = {"white": "#FBF8F0", "cream": "#F6EAD0"}
# Boards by age: atlas tile, scale and tint (the wanted colour over the tile's mean). `deck` has a
# grain of its own, grey-brown and dark; younger wood is brighter than it can get: weatherboards
# from the slats of `shutter`, twice as wide
WOOD = {
    "dark": ("deck", 1.0, (0.80, 0.36, 0.20)),
    "honey": ("shutter", 2.0, (0.42, 0.21, 0.098)),
    "weathered": ("deck", 1.0, (0.95, 0.74, 0.58)),
}
SHUTTER = {"green": "#3C6B4A", "red": "#A03A2C", "wood": "#7A5232"}
FLOWERS = ("signal_red", "plastic_red", "white", "signal_red", "board_orange")


def shingle(tint=1.0):
    """weathered larch shingles, silver grey, in courses along the eaves"""
    return tile("deck", (0.78 * tint, 0.84 * tint, 1.0 * tint)).scaled(1.0).rotated().jittered(0.05)


def materials(spec):
    region, scale, wood = WOOD[spec.get("wood", "dark")]
    # Boards run along the texture's t axis on `deck`, along s on `shutter`
    flat = (lambda mat: mat.rotated()) if region == "deck" else (lambda mat: mat)
    upright = (lambda mat: mat) if region == "deck" else (lambda mat: mat.rotated())
    plaster = lin(PLASTER[spec.get("plaster", "white")])
    return {
        "plaster": tile("stucco", plaster),
        "stone": tile("rock", (0.92, 1.0, 1.0)).scaled(0.8),
        # Boards laid flat (log and weatherboard walls) and upright (gables, barn, balconies)
        "logs": flat(tile(region, wood).scaled(scale)).jittered(0.12),
        "boards": upright(tile(region, mul(wood, 0.92)).scaled(scale)).jittered(0.12),
        "rail": upright(tile(region, tuple(min(1.0, c * 1.12) for c in wood)).scaled(scale)),
        "firewood": tile("deck", (1.0, 0.72, 0.5)).scaled(0.6).rotated(),
        "beam": pal("wood_brown", (0.62, 0.55, 0.5) if spec.get("wood", "dark") == "dark" else (1.0, 0.92, 0.85)),
        "roof": shingle(),
        "snow": tile("stucco", (0.97, 0.985, 1.0)),
        "shutter": tile("shutter", lin(SHUTTER[spec.get("shutters", "green")])),
        "win": decal("win_sash"),
    }


def build(spec, lod):
    return church(spec, lod) if spec["form"] == "church" else house(spec, lod)


def slope_z(x, half, ze):
    """height of the roof's underside over a wall point `x` off the ridge line"""
    return ze + (half - abs(x)) * math.tan(math.radians(PITCH))


# --------------------------------------------------------------------------
# Houses
# --------------------------------------------------------------------------
def house(spec, lod):
    k = K()
    m = materials(spec)
    r = Rng(spec["seed"])
    W, D = float(spec["width"]), float(spec["depth"])
    form = spec["form"]
    x0, x1 = -W / 2, W / 2
    ze = GROUND + STOREY
    front_gable = form == "chalet"
    upper = m["plaster"] if spec.get("upper") == "plaster" else m["logs"]
    proud = 0.0 if spec.get("upper") == "plaster" else [0.07, 0.07, 0.0][lod]
    dwin = [0.13, 0.08, 0.0][lod]
    dside = [0.13, 0.0, 0.0][lod]      # windows of the sides and the back: flat from LOD1 on
    barn_x = x1 - W * 0.42 if form == "farm" else None    # the barn from here to x1

    # Openings per wall, as (centre, bottom, width, height, shutters, kind)
    front_len = W if barn_x is None else barn_x - x0
    door_u = front_len * (0.5 if form == "house" else 0.24)
    ground = [Opening(door_u - 0.62, door_u + 0.62, PLINTH, PLINTH + 2.25, decal("door_arched"), dwin, arch=lod < 2, floor=False)]
    lower = []
    for f in ([0.2, 0.8] if form == "house" else [0.52, 0.8]):
        lower.append((front_len * f, PLINTH + 0.85, 1.05, 1.3))
    ground += [_opening(m, w, dwin) for w in lower]
    # The upper floor's front: a balcony door in the middle, windows beside it
    top = [(front_len * 0.5, GROUND + 0.12, 1.0, 2.1)] + [(front_len * f, GROUND + 0.85, 1.05, 1.25) for f in (0.2, 0.8)]
    upper_front = [_opening(m, w, dwin) for w in top]

    wall(k, (x0, 0, 0), (1, 0, 0), front_len, GROUND, m["plaster"], ground, s0=x0, v_base=-FOUNDATION)
    _upper_wall(k, (x0, 0), (1, 0), front_len, ze, upper, upper_front, proud, x0, ends=(True, barn_x is None))
    if barn_x is not None:
        _barn_front(k, m, barn_x, x1, ze, lod)

    # Sides and back
    def windows(length, z, n, h=1.25):
        return [((i + 0.5) * length / n, z, 1.0, h) for i in range(n)]

    n_side = 2 if D < 11.5 else 3
    right_low = [] if form == "farm" else windows(D, PLINTH + 0.85, n_side)
    right_up = [] if form == "farm" else windows(D, GROUND + 0.85, n_side)
    left_low, left_up = windows(D, PLINTH + 0.85, n_side), windows(D, GROUND + 0.85, n_side)
    back_low, back_up = windows(W, PLINTH + 0.9, 3, 1.1), windows(W, GROUND + 0.85, 3)
    right_mat = m["boards"] if form == "farm" else upper
    if lod == 2:
        right_low, left_low, back_low, back_up = [], [], [], []
        right_up, left_up = right_up[:2], left_up[:2]
    for origin, axis, length, low, up, mat in (
            ((x1, 0), (0, 1), D, right_low, right_up, right_mat),
            ((x0, D), (0, -1), D, left_low, left_up, upper),
            ((x1, D), (-1, 0), W, back_low, back_up, upper)):
        ax3 = (axis[0], axis[1], 0)
        s0 = origin[0] * abs(axis[0]) + origin[1] * abs(axis[1])
        wall(k, (origin[0], origin[1], 0), ax3, length, GROUND, m["plaster"], [_opening(m, w, dside) for w in low], s0=s0, v_base=-FOUNDATION)
        _upper_wall(k, origin, axis, length, ze, mat, [_opening(m, w, dside) for w in up], proud if mat is upper else 0.0, s0)
        if lod == 0:
            _shutters(k, m, origin, axis, low, 0.0, thin=True)
            _shutters(k, m, origin, axis, up, proud if mat is upper else 0.0, thin=True)
    if lod < 2:
        front_o = (x0, 0)
        for group, off in ((lower, 0.0), (top[1:], proud)):
            _shutters(k, m, front_o, (1, 0), group, off, thin=lod == 1)

    # Gables: upright boards from the eaves to the ridge
    half = (W if front_gable else D) / 2
    zr = ze + half * math.tan(math.radians(PITCH))
    tri = [(0, ze), (2 * half, ze), (half, zr)]
    gables = (((x0, 0), (1, 0)), ((x1, D), (-1, 0))) if front_gable else (((x1, 0), (0, 1)), ((x0, D), (0, -1)))
    for (ox, oy), (ax, ay) in gables:
        a = Vector((ax, ay, 0))
        n = a.cross(UP)
        o = Vector((ox, oy, 0)) + n * proud
        plane_poly(k, o, a, UP, tri, m["boards"], 0.0, 0.0)
        # The attic's window
        if lod < 2:
            _applied_window(k, m, o + a * half + UP * (ze + 0.35), a, 0.9, 0.95, trim=lod == 0)
        if lod == 0:
            _purlins(k, m, o, a, n, half, ze, corbels=not front_gable or ay == 0 and ax > 0)

    # Roof: shingles or snow on boards
    ridge = "y" if front_gable else "x"
    thick = 0.2
    # (under the snow the shingles only show as a rim: one colour does)
    cover = m["roof"] if spec["roof"] != "snow" else pal("wood_grey", (0.36, 0.41, 0.5))
    gable_roof(k, x0, x1, 0.0, D, ze + thick, PITCH, EAVES, GABLE, cover, thick, m["beam"], ridge_axis=ridge,
               ridge_cap=pal("steel_dark") if lod == 0 and spec["roof"] != "snow" else None)
    top_z = zr + thick
    if spec["roof"] == "snow":
        # Flush with the eaves below, thinner than deep: the edge shows shingles, boards and snow
        gable_roof(k, x0, x1, 0.0, D, ze + thick + SNOW, PITCH, EAVES - 0.12, GABLE - 0.1, m["snow"], SNOW, m["snow"], ridge_axis=ridge)
        top_z += SNOW
    elif lod == 0:
        # Snow guards: a bar along both eaves
        _snow_guards(k, x0, x1, D, ze + thick, front_gable)
    chimney_top = _chimney(k, m, (x0 + W * 0.3, D * 0.62), half, ze + thick, front_gable, x0, D, spec["roof"] == "snow", lod)
    top_z = max(top_z, chimney_top)

    # Balcony across the upper front
    bx1 = x1 if barn_x is None else barn_x - 0.1
    bx0 = x0
    if form == "house":
        bx0, bx1 = x0 + W * 0.14, x1 - W * 0.14
    _balcony(k, m, bx0, bx1, -proud, lod, r, posts_to=None if not front_gable else (half, ze))

    # Plinth of rubble, the door's step
    if lod < 2:
        gap = (door_u - 0.62, door_u + 0.62)
        plinth_len = front_len
        _plinth(k, m, (x0, 0), (1, 0), plinth_len, [gap])
        _plinth(k, m, (x1, 0), (0, 1), D, [])
        _plinth(k, m, (x1, D), (-1, 0), W, [])
        _plinth(k, m, (x0, D), (0, -1), D, [])
    box(k, (x0 + door_u - 0.95, -0.75, -FOUNDATION), (x0 + door_u + 0.95, 0.0, PLINTH * 0.55), m["stone"], "yxXZ")
    if lod < 2:
        box(k, (x0 + door_u - 0.7, -0.32, 0.0), (x0 + door_u + 0.7, 0.02, PLINTH), m["stone"], "yxXZ")
    if lod == 0:
        _firewood(k, m, x1 if form != "farm" else x0, D, r, right=form != "farm")
        _bench(k, m, x0 + front_len * (0.66 if form != "house" else 0.34))
    return k, {"footprint": [x0, x1, 0.0, D], "height": top_z, "overhang": 1.45, "foundation": FOUNDATION,
               "ao_dist": 2.0, "ao_strength": 0.5, "grime_low": 0.88,
               "params": {}}


def _opening(m, w, depth):
    c, z, width, height = w
    return Opening(c - width / 2, c + width / 2, z, z + height, m["win"], depth)


def _upper_wall(k, origin, axis, length, ze, mat, openings, proud, s0, ends=(True, True)):
    """wall of the upper floor from GROUND to the eaves, `proud` in front of the ground floor"""
    a = Vector((axis[0], axis[1], 0))
    n = a.cross(UP)
    grow0, grow1 = (proud if ends[0] else 0.0), (proud if ends[1] else 0.0)
    o = Vector((origin[0], origin[1], 0)) + n * proud - a * grow0
    moved = [Opening(op.u0 + grow0, op.u1 + grow0, op.v0, op.v1, op.fill, op.depth, op.arch, op.reveal, op.floor) for op in openings]
    wall(k, o, a, length + grow0 + grow1, ze, mat, moved, s0=s0 - grow0, v_base=GROUND)
    if proud > 0:
        b = o + UP * GROUND
        L = a * (length + grow0 + grow1)
        quad3(k, b - n * proud, b - n * proud + L, b + L, b, mat)


def _shutters(k, m, origin, axis, windows, proud, thin=False):
    """open shutters beside every window: leaves of 0.42 m, with edges or (thin) only their face"""
    a = Vector((axis[0], axis[1], 0))
    n = a.cross(UP)
    o = Vector((origin[0], origin[1], 0)) + n * proud
    for c, z, w, h in windows:
        for s in (-1, 1):
            u0 = c + s * (w / 2 + 0.24) - 0.21
            p = o + a * u0 + UP * z
            f = n * 0.05
            rect(k, p + f, a, UP, 0.42, h, m["shutter"], 0.0, 0.0)
            if not thin:
                pal_m = pal("wood_brown")
                quad3(k, p, p + f, p + f + UP * h, p + UP * h, pal_m)
                q = p + a * 0.42
                quad3(k, q + f, q, q + UP * h, q + f + UP * h, pal_m)
                quad3(k, p + f + UP * h, q + f + UP * h, q + UP * h, p + UP * h, pal_m)


def _applied_window(k, m, foot, a, w, h, trim=True):
    """a window set onto a boarded gable, its bottom centre at `foot`"""
    n = a.cross(UP)
    p = foot - a * (w / 2) + n * 0.05
    rect(k, p, a, UP, w, h, m["win"])
    if trim:
        for q, along, up, l, t in ((p - a * 0.09 - UP * 0.09, a, UP, w + 0.18, 0.09), (p - a * 0.09 + UP * h, a, UP, w + 0.18, 0.09)):
            rect(k, q + n * 0.02, along, up, l, t, m["beam"])
        for q in (p - a * 0.09, p + a * w):
            rect(k, q + n * 0.02, a, UP, 0.09, h, m["beam"])


def _purlins(k, m, o, a, n, half, ze, corbels):
    """ends of the five purlins carrying the roof over the gable, some on corbels"""
    tan = math.tan(math.radians(PITCH))
    for off in (-half + 0.12, -half * 0.5, 0.0, half * 0.5, half - 0.12):
        z = ze + (half - abs(off)) * tan - 0.12
        p = o + a * (half + off) + UP * z
        beam(k, p - n * 0.05, p + n * (GABLE - 0.12), 0.18, 0.22, m["beam"], faces="yYzX")
        if corbels and (abs(off) > half * 0.7 or off == 0.0):
            q = p - UP * 0.2
            beam(k, q - n * 0.05, q + n * (GABLE * 0.55), 0.16, 0.18, m["beam"], faces="yYzX")


def _snow_guards(k, x0, x1, D, ze, front_gable):
    tan = math.tan(math.radians(PITCH))
    iron = pal("steel_dark")
    drop = EAVES - 0.35
    z = ze - drop * tan + 0.13
    if front_gable:
        for x in (x0 - drop, x1 + drop):
            beam(k, (x, -GABLE + 0.2, z), (x, D + GABLE - 0.2, z), 0.04, 0.09, iron, faces="yYZ")
    else:
        for y in (-drop, D + drop):
            beam(k, (x0 - GABLE + 0.2, y, z), (x1 + GABLE - 0.2, y, z), 0.04, 0.09, iron, faces="yYZ")


def _chimney(k, m, at, half, ze, front_gable, x0, D, snow, lod):
    x, y = at
    off = abs(x) if front_gable else abs(y - D / 2)
    z = ze + (half - off) * math.tan(math.radians(PITCH))
    h = 1.25 + (SNOW if snow else 0.0)
    w = 0.42
    box(k, (x - w, y - w * 0.8, z - 0.5), (x + w, y + w * 0.8, z + h), m["plaster"], "xXyYZ" if lod == 2 else "xXyY")
    if lod == 2:
        return z + h
    cap = m["snow"] if snow else pal("steel_dark")
    box(k, (x - w - 0.09, y - w * 0.8 - 0.09, z + h), (x + w + 0.09, y + w * 0.8 + 0.09, z + h + 0.09), pal("concrete"), "xXyYzZ")
    for s in (-1, 1):
        box(k, (x + s * (w - 0.08) - 0.06, y - w * 0.7, z + h + 0.09), (x + s * (w - 0.08) + 0.06, y + w * 0.7, z + h + 0.32), m["plaster"], "xXyY")
    box(k, (x - w - 0.12, y - w * 0.8 - 0.12, z + h + 0.32), (x + w + 0.12, y + w * 0.8 + 0.12, z + h + (0.52 if snow else 0.39)), cap, "xXyYzZ")
    return z + h + (0.52 if snow else 0.39)


def _balcony(k, m, bx0, bx1, y, lod, r, posts_to):
    """balcony of boards across the upper front: slab on joists, a boarded parapet with a hand
    rail, flower boxes, posts up to the roof on a gable front"""
    z = GROUND + 0.08
    yf = y - BALCONY
    box(k, (bx0, yf, z - 0.16), (bx1, y, z), m["beam"], "yxXzZ" if lod < 2 else "yxXz")
    zt = z + 0.98
    t = 0.05
    # The parapet: boards outside and inside, open at the foot
    foot = z + (0.05 if lod < 2 else 0.0)
    box(k, (bx0, yf, foot), (bx1, yf + t, zt), m["rail"], ["yYz", "y", "y"][lod])
    for x, out in ((bx0, "x"), (bx1 - t, "X")):
        box(k, (x, yf + t, foot), (x + t, y, zt), m["rail"], "xX" if lod == 0 else out)
    if lod == 2:
        return
    box(k, (bx0 - 0.05, yf - 0.05, zt), (bx1 + 0.05, yf + 0.11, zt + 0.07), m["beam"], "xXyYzZ")
    for x in (bx0 - 0.05, bx1 - 0.11):
        box(k, (x, yf + 0.11, zt), (x + 0.16, y, zt + 0.07), m["beam"], "xXzZ")
    n = max(2, int(round((bx1 - bx0) / 3.0)))
    for i in range(n + 1):
        x = bx0 + 0.08 + (bx1 - bx0 - 0.16) * i / n
        if posts_to is not None and i in (0, n):
            half, ze = posts_to
            top = slope_z(x, half, ze)
            box(k, (x - 0.08, yf - 0.02, z - 0.16), (x + 0.08, yf + 0.14, top), m["beam"], "xXyY")
        elif lod == 0:
            box(k, (x - 0.06, yf - 0.03, z - 0.16), (x + 0.06, yf + 0.09, zt), m["beam"], "xXy")
        if lod == 0:
            # Joist under the slab, reaching back into the wall
            box(k, (x - 0.08, yf + 0.05, z - 0.34), (x + 0.08, y, z - 0.16), m["beam"], "xXyz")
    # Flower boxes hung on the hand rail: a green trough and tufts of geraniums in irregular sizes
    span = (bx1 - bx0 - 0.5) / n
    for i in range(n):
        u0 = bx0 + 0.25 + span * i + 0.22
        u1 = u0 + span - 0.44
        box(k, (u0, yf - 0.27, zt - 0.22), (u1, yf - 0.05, zt - 0.02), pal("paint_green", (0.55, 0.6, 0.55)), "xXyz")
        if lod == 1:
            box(k, (u0, yf - 0.3, zt - 0.04), (u1, yf - 0.03, zt + 0.16), pal("signal_red"), "xXyZ")
            continue
        count = max(4, int((u1 - u0) / 0.33))
        for j in range(count):
            c = u0 + (j + 0.5) * (u1 - u0) / count
            s = r.uniform(0.16, 0.22)
            h = r.uniform(0.14, 0.27)
            _tuft(k, Vector((c, yf - 0.16, zt - 0.05)), s, h, pal("paint_green"))
            _tuft(k, Vector((c + r.uniform(-0.03, 0.03), yf - 0.19, zt + h * 0.35)), s * 0.85, h * 0.75, pal(r.pick(FLOWERS)))


def _tuft(k, c, s, h, mat):
    """a small four-sided tuft"""
    tip = c + UP * h
    ring = [c + Vector((s, 0, 0.02)), c + Vector((0, s * 0.8, 0.0)), c + Vector((-s, 0, 0.03)), c + Vector((0, -s * 0.8, -0.02))]
    for i in range(4):
        k.face([ring[i], ring[(i + 1) % 4], tip], [mat.uv] * 3, mat.tint, True)


def _plinth(k, m, origin, axis, length, gaps):
    """rubble base up to the floor, 5 cm proud"""
    a = Vector((axis[0], axis[1], 0))
    n = a.cross(UP)
    o = Vector((origin[0], origin[1], 0))
    proud = 0.05
    spans, u = [], -proud
    for g0, g1 in gaps:
        spans.append((u, g0))
        u = g1
    spans.append((u, length + proud))
    for s0, s1 in spans:
        p = o + a * s0 + n * proud
        wall(k, p, a, s1 - s0, PLINTH, m["stone"], s0=s0, v_base=-0.6)
        q0, q1 = p + UP * PLINTH, p + a * (s1 - s0) + UP * PLINTH
        quad3(k, q0, q1, q1 - n * proud, q0 - n * proud, m["stone"])


def _firewood(k, m, x, D, r, right=True):
    """split logs stacked under the eaves on a side wall, their ends outwards"""
    s = 1 if right else -1
    y0, y1 = D * 0.42, D * 0.42 + 2.6
    depth = 0.42
    lo, hi = (x, x + depth) if right else (x - depth, x)
    box(k, (lo, y0, 0.0), (hi, y1, 1.25), m["firewood"], "yYZ" + ("X" if right else "x"))
    n = Vector((s, 0, 0))
    a = UP.cross(n)
    face = Vector((x + s * (depth + 0.012), (y0 + y1) / 2, 0))
    for row in range(5):
        for i in range(10):
            c = face + a * ((i - 4.5) * 0.25 + (0.12 if row % 2 else 0.0) - 0.06) + UP * (0.14 + row * 0.24)
            rad = r.uniform(0.115, 0.135)
            turn = r.uniform(0, 1.0)
            # Quarters and halves of a trunk: four or three corners
            q = 4 if r.chance(0.7) else 3
            ring = [c + a * (rad * math.cos(turn + e * math.pi * 2 / q)) + UP * (rad * math.sin(turn + e * math.pi * 2 / q)) for e in range(q)]
            shade = r.uniform(0.62, 1.0)
            k.face(ring, [pal("board_cream").uv] * q, (shade, shade * 0.78, shade * 0.52))


def _bench(k, m, x):
    """a bench on the front wall"""
    box(k, (x - 0.9, -0.55, 0.42), (x + 0.9, -0.12, 0.49), m["beam"], "xXyYzZ")
    box(k, (x - 0.9, -0.12, 0.62), (x + 0.9, -0.06, 0.95), m["beam"], "xXyYzZ")
    for s in (-0.72, 0.72):
        box(k, (x + s - 0.05, -0.5, 0.0), (x + s + 0.05, -0.14, 0.42), m["beam"], "xXyY")


def _barn_front(k, m, xa, xb, ze, lod):
    """the barn half: rendered below with a wide plank gate, upright boards above with a hay door"""
    w = xb - xa
    gate = w * 0.5
    dep = [0.18, 0.1, 0.0][lod]
    wall(k, (xa, 0, 0), (1, 0, 0), w, GROUND, m["plaster"],
         [Opening(gate - 1.55, gate + 1.55, 0.0, 2.75, m["boards"], dep, reveal=m["beam"])], s0=xa, v_base=-FOUNDATION)
    wall(k, (xa, 0, 0), (1, 0, 0), w, ze, m["boards"],
         [Opening(gate - 0.75, gate + 0.75, GROUND + 0.45, GROUND + 2.15, m["logs"], dep, reveal=m["beam"])], s0=xa, v_base=GROUND)
    if lod == 0:
        c = xa + gate
        for u in (c - 1.55, c + 1.55 - 0.14, c - 0.05):
            box(k, (u, -0.03 + dep - 0.02, 0.0), (u + 0.12, dep, 2.75), m["beam"], "xXy")
        for z in (0.45, 2.2):
            box(k, (c - 1.55, dep - 0.045, z), (c + 1.55, dep, z + 0.16), m["beam"], "yzZ")
        # The corner post between the house and the barn
        box(k, (xa - 0.12, -0.1, GROUND), (xa + 0.1, 0.0, ze), m["beam"], "xXy")


# --------------------------------------------------------------------------
# Church
# --------------------------------------------------------------------------
def church(spec, lod):
    """white village church: the tower with clock, bell openings and a copper onion dome in front,
    the steep nave behind it, a round choir, and the churchyard's wall closing the corners beside
    the tower"""
    k = K()
    # From afar plaster and shingles are one colour each: the palette saves the cuts at the tiles' periods
    plaster = tile("stucco", lin("#FBF9F3")) if lod < 2 else pal("white", mul(lin("#FBF9F3"), 0.75))
    trim = pal("trim_cream", (1.0, 0.95, 0.82))
    stone = tile("rock", (0.92, 1.0, 1.0)).scaled(0.7)
    roof = shingle(0.92) if lod < 2 else pal("wood_grey", (0.36, 0.41, 0.5))
    beam_m = pal("wood_brown", (0.62, 0.55, 0.5))
    W, D = float(spec["width"]), float(spec["depth"])
    x0, x1 = -W / 2, W / 2
    tw = 4.8                                  # the tower's width
    tx0, tx1 = -tw / 2, tw / 2
    ny0, ny1 = tw - 0.4, D - 2.6              # the nave
    n_eave, n_pitch = 6.6, 48.0
    t_top = 16.4
    dwin = [0.22, 0.12, 0.0][lod]
    segs = [8, 4, 4][lod]                     # of the arches

    # Tower: door below, a small window, the bell openings on all four sides
    front = [Opening(tw / 2 - 0.85, tw / 2 + 0.85, 0.3, 3.35, decal("door_arched"), [0.3, 0.15, 0.0][lod], arch=lod < 2, floor=False)]
    if lod < 2:
        front.append(Opening(tw / 2 - 0.35, tw / 2 + 0.35, 6.0, 7.5, decal("win_arched"), dwin, arch=True))
    louvre = tile("shutter", (0.12, 0.1, 0.085)).scaled(1.0)

    def bells():
        return [Opening(tw / 2 - 0.62, tw / 2 + 0.62, 13.2, 15.5, louvre, dwin, arch=lod < 2)]

    def tower_wall(o, ax, extra, base):
        wall(k, o, ax, tw, t_top, plaster, extra + bells(), s0=0.0, v_base=base, arch_segs=segs)
    tower_wall((tx0, 0, 0), (1, 0, 0), front, -FOUNDATION)
    tower_wall((tx1, 0, 0), (0, 1, 0), [], -FOUNDATION)
    tower_wall((tx1, tw, 0), (-1, 0, 0), [], 5.0)
    tower_wall((tx0, tw, 0), (0, -1, 0), [], -FOUNDATION)
    corners = [((tx0, 0), (1, 0)), ((tx1, 0), (0, 1)), ((tx1, tw), (-1, 0)), ((tx0, tw), (0, -1))]
    if lod < 2:
        # Cornices in the colour of sandstone, corner strips, the clock's dials
        for z, h, out in ((12.35, 0.22, 0.12), (t_top - 0.3, 0.42, 0.24)):
            box(k, (tx0 - out, -out, z), (tx1 + out, tw + out, z + h), trim, "xXyYzZ")
        for (ox, oy), (ax, ay) in corners:
            a = Vector((ax, ay, 0))
            n = a.cross(UP)
            o = Vector((ox, oy, 0)) + n * 0.03
            if lod == 0:
                for u in (0.0, tw - 0.45):
                    wall(k, o + a * u, a, 0.45, 12.35, trim, s0=u, v_base=0.0 if ay != 0 or ax > 0 else 11.0)
            if ax >= 0:                       # the nave's ridge covers the back
                _dial(k, o + a * (tw / 2) + UP * 11.1, a, n, 0.92, lod)
    else:
        for (ox, oy), (ax, ay) in corners[:2] + corners[3:]:
            a = Vector((ax, ay, 0))
            n = a.cross(UP)
            o = Vector((ox, oy, 0)) + n * 0.04 + a * (tw / 2) + UP * 11.1
            _disc(k, o, a, 0.92, 6, pal("trim_cream"))

    top = _onion(k, Vector((0, tw / 2, t_top + (0.12 if lod < 2 else 0.0))), tw / 2 + 0.3, lod)

    # Nave
    nl = ny1 - ny0
    windows = []
    n = 3
    for i in range(n):
        c = (i + 0.5) * nl / n
        windows.append(Opening(c - 0.55, c + 0.55, 2.2, 5.3, decal("win_arched"), dwin, arch=lod < 2))
    wall(k, (x1, ny0, 0), (0, 1, 0), nl, n_eave, plaster, windows, s0=ny0, v_base=-FOUNDATION, arch_segs=segs)
    wall(k, (x0, ny1, 0), (0, -1, 0), nl, n_eave, plaster, windows, s0=-ny1, v_base=-FOUNDATION, arch_segs=segs)
    for o, ax in (((x0, ny0, 0), (1, 0, 0)), ((x1, ny1, 0), (-1, 0, 0))):
        wall(k, o, ax, W, n_eave, plaster, s0=0.0, v_base=-FOUNDATION)
        half = W / 2
        plane_poly(k, o, ax, UP, [(0, n_eave), (W, n_eave), (half, n_eave + half * math.tan(math.radians(n_pitch)))], plaster)
    gable_roof(k, x0, x1, ny0, ny1, n_eave + 0.16, n_pitch, 0.45, 0.25, roof, 0.16, beam_m, ridge_axis="y",
               ridge_cap=pal("steel_dark") if lod == 0 else None)

    # Choir: half a polygon behind the nave under its own half cone of shingles
    cs = [6, 4, 3][lod]
    cr, ch = 2.6, 5.4
    cx, cy = 0.0, ny1
    ring = [Vector((cx + cr * math.cos(math.pi * i / cs), cy + cr * math.sin(math.pi * i / cs), 0)) for i in range(cs + 1)]
    out = [Vector((cx + (cr + 0.35) * math.cos(math.pi * i / cs), cy + (cr + 0.35) * math.sin(math.pi * i / cs), ch - 0.1)) for i in range(cs + 1)]
    tip = Vector((cx, cy, ch + 2.5))
    for i in range(cs):
        a, b = ring[i], ring[i + 1]
        L = (b - a).length
        ops = [Opening(L / 2 - 0.4, L / 2 + 0.4, 2.3, 4.4, decal("win_arched"), dwin, arch=True)] if lod == 0 and i in (1, 4) else []
        wall(k, a, (b - a), L, ch, plaster, ops, s0=0.0, v_base=-FOUNDATION, arch_segs=segs)
        tri3(k, out[i], out[i + 1], tip, roof)
        if lod < 2:
            tri3(k, out[i + 1], out[i], Vector((cx, cy, ch - 0.1)), beam_m)

    # Churchyard wall from the nave's corners to the street line, with a coping of slabs
    for s in (-1, 1):
        xa, xb = (x0, x0 + 0.45) if s < 0 else (x1 - 0.45, x1)
        box(k, (xa, 0.0, -FOUNDATION), (xb, ny0, 1.15), stone, "xXyZ")
        xc, xd = (x0 + 0.45, tx0) if s < 0 else (tx1, x1 - 0.45)
        box(k, (xc, 0.0, -FOUNDATION), (xd, 0.45, 1.15), stone, "yYZ")
        if lod == 0:
            box(k, (xa - 0.04, -0.04, 1.15), (xb + 0.04, ny0, 1.24), pal("concrete"), "xXyYZ")
            box(k, (xc, -0.04, 1.15), (xd, 0.49, 1.24), pal("concrete"), "yYZ")
    if lod < 2:
        # The church's stone base and the steps to the door
        box(k, (tx0 - 0.06, -0.06, -0.6), (tx1 + 0.06, 0.0, 0.55), stone, "xXyZ")
        box(k, (-1.5, -0.95, -FOUNDATION), (1.5, -0.06, 0.16), stone, "xXyZ")
        box(k, (-1.15, -0.5, 0.0), (1.15, 0.0, 0.3), stone, "xXyZ")
    return k, {"footprint": [x0, x1, 0.0, D], "height": top, "overhang": 0.75, "foundation": FOUNDATION,
               "ao_dist": 2.4, "ao_strength": 0.45, "grime_low": 0.9, "params": {}}


def _disc(k, c, a, r, segs, mat):
    ring = [c + a * (r * math.cos(2 * math.pi * i / segs)) + UP * (r * math.sin(2 * math.pi * i / segs)) for i in range(segs)]
    k.face(ring, [mat.uv] * segs, mat.tint)


def _dial(k, c, a, n, r, lod):
    """clock face: gold rim, dark dial, gold hands at ten past ten and the twelve marks"""
    gold = pal("board_yellow", (0.95, 0.72, 0.32))
    _disc(k, c + n * 0.02, a, r, [20, 12][lod], gold)
    _disc(k, c + n * 0.035, a, r * 0.91, [20, 12][lod], pal("frame_green", (0.4, 0.42, 0.6)))
    marks = 12 if lod == 0 else 0
    for i in range(marks):
        an = math.pi * 2 * i / 12
        d = a * math.sin(an) + UP * math.cos(an)
        e = d.cross(n)
        p = c + n * 0.045 + d * (r * 0.78)
        h, w = r * 0.07, r * (0.045 if i % 3 else 0.07)
        k.face([p - d * h - e * w, p - d * h + e * w, p + d * h + e * w, p + d * h - e * w], [gold.uv] * 4, gold.tint)
    for an, length, w in ((math.radians(-55), 0.5, 0.055), (math.radians(60), 0.74, 0.04)):
        d = a * math.sin(an) + UP * math.cos(an)
        e = d.cross(n)
        p = c + n * 0.055
        k.face([p - d * 0.1 * r - e * w * r * 1.3, p - d * 0.1 * r + e * w * r * 1.3, p + d * length * r + e * w * r * 0.6, p + d * length * r - e * w * r * 0.6], [gold.uv] * 4, gold.tint)


# Outline of the dome as (radius, height), both in the half width of its eaves: a flared skirt,
# the belly, the neck, a small lantern bulb
DOME = [(1.0, 0.0), (0.93, 0.1), (0.72, 0.24), (0.62, 0.4), (0.66, 0.58), (0.82, 0.8), (0.93, 1.05), (0.93, 1.3), (0.82, 1.54),
        (0.6, 1.76), (0.36, 1.95), (0.2, 2.15), (0.12, 2.42), (0.06, 2.8)]


def _onion(k, foot, r, lod):
    """onion dome in weathered copper: round, from the square eaves; ball and cross on top.
    Returns the height of its tip."""
    copper = pal("paint_green", (0.95, 1.0, 1.0))
    segs = [14, 10, 6][lod]
    outline = DOME if lod == 0 else [DOME[i] for i in ((0, 2, 3, 5, 7, 9, 11, 13) if lod == 1 else (0, 3, 6, 9, 13))]
    # The skirt starts square (the tower's plan) and is round one ring further up
    rings = []
    for j, (rr, h) in enumerate(outline):
        ring = []
        for i in range(segs):
            an = 2 * math.pi * (i + 0.5) / segs
            c, s = math.cos(an), math.sin(an)
            f = rr * r
            if j == 0:
                f = f / max(abs(c), abs(s))
            ring.append(foot + Vector((c * f, s * f, h * r)))
        rings.append(ring)
    k.face(rings[0][::-1], [copper.uv] * segs, mul(copper.tint, 0.6))
    for a, b in zip(rings[:-1], rings[1:]):
        for i in range(segs):
            i2 = (i + 1) % segs
            # Sheets of slightly different patina
            t = 0.9 + 0.1 * ((i * 7 + rings.index(a) * 3) % 5) / 4
            k.face([a[i], a[i2], b[i2], b[i]], [copper.uv] * 4, mul(copper.tint, t), lod < 2)
    tip = foot + UP * (outline[-1][1] * r)
    gold = pal("board_yellow", (0.95, 0.72, 0.32))
    k.face(rings[-1], [copper.uv] * segs, copper.tint)
    if lod == 2:
        box(k, (tip.x - 0.05, tip.y - 0.05, tip.z - 0.1), (tip.x + 0.05, tip.y + 0.05, tip.z + 1.75), gold, "xXyYZ")
        return tip.z + 1.75
    ball = [(0.02, 0.0), (0.2, 0.1), (0.26, 0.24), (0.2, 0.38), (0.03, 0.48)]
    n = [8, 6][lod]
    prev = None
    for rr, h in ball:
        ring = [tip + Vector((rr * math.cos(2 * math.pi * i / n), rr * math.sin(2 * math.pi * i / n), h)) for i in range(n)]
        if prev:
            for i in range(n):
                i2 = (i + 1) % n
                k.face([prev[i], prev[i2], ring[i2], ring[i]], [gold.uv] * 4, gold.tint, True)
        prev = ring
    box(k, (tip.x - 0.045, tip.y - 0.045, tip.z + 0.45), (tip.x + 0.045, tip.y + 0.045, tip.z + 1.75), gold, "xXyYZ")
    box(k, (tip.x - 0.4, tip.y - 0.04, tip.z + 1.2), (tip.x + 0.4, tip.y + 0.04, tip.z + 1.29), gold, "xXyYzZ")
    return tip.z + 1.75


def render(objs, R, out_dir, tag):
    import bpy
    import os
    so, mp, info = R.setup(samples=32)

    def flat(name, color):
        mat = bpy.data.materials.new(name)
        mat.use_nodes = True
        b = mat.node_tree.nodes.get("Principled BSDF")
        b.inputs["Base Color"].default_value = (*color, 1)
        b.inputs["Roughness"].default_value = 0.95
        return mat
    # Plain grounds: the Poly Haven sources of the other groups' stills are not needed here
    R.slab("road", -90, 90, -60, -8, 0.0, flat("road", (0.09, 0.09, 0.095)))
    R.slab("lawn", -90, 90, -8, 70, 0.02, flat("lawn", (0.12, 0.17, 0.06)))
    R.aim_sun(so, mp, info, -40, 36)
    x = -62.0
    at = {}
    for pid in objs:
        o = objs[pid][0]
        xs = [v.co.x for v in o.data.vertices]
        W = max(xs) - min(xs)
        R.place(o, pid + "_r", (x + W / 2, 0.0, 0.0))
        at[pid] = x + W / 2
        x += W + 3.0
    for lod in (1, 2):
        x = -62.0
        for pid in objs:
            xs = [v.co.x for v in objs[pid][0].data.vertices]
            W = max(xs) - min(xs)
            R.place(objs[pid][lod], "%s_r%d" % (pid, lod), (x + W / 2, 200.0 * lod, 0.0))
            x += W + 3.0
    ids = list(objs)
    for i, pid in enumerate(ids):
        c = at[pid]
        tall = "church" in pid
        R.shoot(os.path.join(out_dir, "alpine_%s_%s.png" % (pid, tag)), (c - 9, -17 if not tall else -34, 2.6), (c, 4, 3.6 if not tall else 10.5), lens=30)
    R.shoot(os.path.join(out_dir, "alpine_row_%s.png" % tag), (-55, -30, 9), (-15, 6, 2.5), lens=26)
    R.shoot(os.path.join(out_dir, "alpine_back_%s.png" % tag), (0, 50, 16), (-10, 6, 3.0), lens=26)
    for lod in (1, 2):
        R.shoot(os.path.join(out_dir, "alpine_row_lod%d_%s.png" % (lod, tag)), (-55, 200 * lod - 30, 9), (-15, 200 * lod + 6, 2.5), lens=26)
