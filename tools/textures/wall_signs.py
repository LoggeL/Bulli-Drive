#!/usr/bin/env python3
"""Draws the painted advertisements on the side walls of downtown (src/client/render/kitWalls.ts).

    python3 tools/textures/wall_signs.py            # into public/textures/generated
    python3 tools/textures/wall_signs.py --proof=x.png   # the signs in black and white, to look at

Six signs of brands that do not exist, in 2 x 3 cells of a sheet of 1024 x 512
texels; a cell is a board of 7 x 3.06 m. It holds a signed distance field of the
ink: 0.5 on the edge of a letter, 1 at SPREAD meters inside. So the edges stay
sharp at some 60 texels per meter, and the shader can move the edge: a shadow
behind the letters, paint that has come off. The colours, the board behind the
letters and its frame are the shader's.

Needs numpy, scipy and Pillow, and the fonts of macOS (only their outlines end up in
the picture). landscape.py writes the file and its entry in the manifest.
"""
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage

import landscape

COLUMNS, ROWS = 2, 3
SHEET = (1024, 512)
# A board as drawn, and its width in meters
W, H = 1920, 840
WIDTH = 7.0
SPREAD = 0.128
FONTS = '/System/Library/Fonts/Supplemental/'


class Board:
    """One sign: ink on a board of 100 x 43.75 units, the origin at its top left."""

    def __init__(self):
        self.image = Image.new('L', (W, H), 0)
        self.draw = ImageDraw.Draw(self.image)
        self.unit = W / 100

    def px(self, *values):
        return tuple(v * self.unit for v in values)

    def text(self, words, x, y, width, height, font, index=0, ink=255, slant=0.0):
        """Words filling the box (its middle at x, y), whatever the font's own proportions."""
        face = ImageFont.truetype(FONTS + font, 400, index=index)
        left, top, right, bottom = face.getbbox(words)
        plate = Image.new('L', (right - left + 8, bottom - top + 8), 0)
        ImageDraw.Draw(plate).text((4 - left, 4 - top), words, font=face, fill=255)
        w, h = round(width * self.unit), round(height * self.unit)
        plate = plate.resize((w, h), Image.LANCZOS)
        if slant:
            wide = Image.new('L', (w + round(abs(slant) * h), h), 0)
            wide.paste(plate, (0, 0))
            plate = wide.transform(wide.size, Image.AFFINE, (1, slant, -slant * h if slant > 0 else 0, 0, 1, 0), Image.BICUBIC)
        at = (round(x * self.unit - plate.width / 2), round(y * self.unit - plate.height / 2))
        self.image.paste(ink, at, plate)

    def shape(self, points, ink=255):
        self.draw.polygon([self.px(*p) for p in points], fill=ink)

    def disc(self, x, y, rx, ry=None, ink=255):
        ry = rx if ry is None else ry
        self.draw.ellipse(self.px(x - rx, y - ry, x + rx, y + ry), fill=ink)

    def bar(self, x0, y0, x1, y1, ink=255):
        self.draw.rectangle(self.px(x0, y0, x1, y1), fill=ink)

    def field(self):
        inside = np.asarray(self.image) > 127
        distance = (ndimage.distance_transform_edt(inside) - ndimage.distance_transform_edt(~inside)) * WIDTH / W
        return np.clip(0.5 + distance / (2 * SPREAD), 0, 1)


def soap():
    b = Board()
    b.text('MOONKELP', 50, 13.6, 86, 13.5, 'Phosphate.ttc')
    b.bar(7, 23.4, 93, 24.2)
    b.text('SOAP FLAKES', 50, 30.4, 66, 7.6, 'Futura.ttc', 4)
    b.text('softer than the evening tide', 50, 38.4, 52, 3.9, 'Baskerville.ttc', 3)
    # The moon at both ends of the lower lines
    for x in (11.2, 88.8):
        b.disc(x, 32.6, 5.4)
        b.disc(x + (2.4 if x < 50 else -2.4), 31.2, 4.6, ink=0)
    return b


def root_beer():
    b = Board()
    b.text("Capt. Brill's", 57, 10.8, 62, 13.5, 'Brush Script.ttf')
    b.text('ROOT BEER', 57, 25.4, 72, 12.4, 'Rockwell.ttc', 2)
    b.text('ICE COLD   5 CENTS', 57, 37.2, 58, 5.2, 'Futura.ttc', 4)
    # A bottle
    b.shape([(9.2, 3.5), (13.2, 3.5), (13.2, 5.4), (12.6, 5.6), (12.8, 12.5), (17, 19), (17, 38.4), (15.8, 40.2),
             (6.6, 40.2), (5.4, 38.4), (5.4, 19), (9.6, 12.5), (9.8, 5.6), (9.2, 5.4)])
    b.bar(5.4, 23, 17, 24, ink=0)
    b.bar(5.4, 33, 17, 34, ink=0)
    b.text('BRILL', 11.2, 28.5, 9.4, 4.8, 'DIN Condensed Bold.ttf', ink=0)
    return b


def hardware():
    b = Board()
    b.text('GRIZZLE & FINCH', 50, 11.4, 88, 11.8, 'Rockwell.ttc', 2)
    b.text('HARDWARE', 50, 25.6, 60, 9.6, 'Phosphate.ttc')
    b.text('PAINTS  -  ROPE  -  LANTERNS  -  NAILS', 50, 36.4, 80, 4.4, 'Futura.ttc', 4)
    # Crossed hammers would be too fine: two arrows to the shop's door
    for x, s in ((10, 1), (90, -1)):
        b.shape([(x - 5 * s, 24), (x + 1.4 * s, 24), (x + 1.4 * s, 21.4), (x + 7 * s, 25.6), (x + 1.4 * s, 29.8), (x + 1.4 * s, 27.2), (x - 5 * s, 27.2)])
    return b


def cold_storage():
    b = Board()
    b.text('WALRUS BROS.', 50, 10.4, 78, 10.8, 'Copperplate.ttc', 2)
    b.bar(8, 18.2, 92, 28.6)
    b.text('COLD STORAGE', 50, 23.4, 72, 7.2, 'Futura.ttc', 4, ink=0)
    b.text('ICE  -  FISH  -  FRUIT', 50, 36, 62, 6.4, 'Rockwell.ttc', 2)
    return b


def oranges():
    b = Board()
    b.text('PINTO POPPY', 60, 12.4, 68, 12.6, 'Rockwell.ttc', 2)
    b.text('Oranges', 60, 28, 50, 14.5, 'Brush Script.ttf')
    b.text('PICKED IN THE HILLS ABOVE THE BAY', 60, 39.6, 64, 3.6, 'Futura.ttc', 4)
    # A fruit with two leaves
    b.disc(13.4, 26, 9.6)
    b.disc(10.2, 22.6, 1.9, 1.5, ink=0)
    b.shape([(13.2, 16), (17, 9.4), (24, 7.4), (21.6, 13), (15.6, 16.6)])
    b.shape([(12.4, 15.8), (10.2, 10.6), (4.6, 8.4), (6.6, 13.4)])
    return b


def motor_oil():
    b = Board()
    b.text('OLD TOMCOD', 50, 12, 84, 13, 'Phosphate.ttc')
    b.text('MOTOR OIL', 62, 28, 58, 10.4, 'Futura.ttc', 4)
    b.text('swims through any winter', 62, 38, 50, 4, 'Baskerville.ttc', 3)
    # The fish
    b.disc(17, 30, 10, 5)
    b.shape([(25, 30), (33, 24), (31, 30), (33, 36)])
    b.shape([(13, 26), (18, 21.4), (22, 26)])
    b.disc(11, 28.8, 1.1, ink=0)
    b.shape([(15, 30), (20, 28.6), (20, 32)], ink=0)
    return b


SIGNS = (soap, root_beer, hardware, cold_storage, oranges, motor_oil)


def main(options):
    # A third of the sheet is no whole number of texels: put together large, then made smaller
    sheet = np.zeros((H * ROWS, W * COLUMNS), np.float32)
    for i, sign in enumerate(SIGNS):
        y, x = (i // COLUMNS) * H, (i % COLUMNS) * W
        sheet[y:y + H, x:x + W] = sign().field()
    sheet = np.asarray(Image.fromarray(sheet).resize(SHEET, Image.BOX))
    proof = next((o[8:] for o in options if o.startswith('--proof=')), None)
    if proof:
        ink = np.clip((sheet - 0.5) * 14 + 0.5, 0, 1)
        Image.fromarray(np.rint(ink * 255).astype(np.uint8)).resize((1400, 919)).save(proof)
        return
    picture = Image.fromarray(np.rint(sheet * 255).astype(np.uint8)).convert('RGB')
    landscape.write('wall_signs', picture, 86, '2 x 3 painted wall signs: distance to the ink\'s edge', 'tools/textures/wall_signs.py')


if __name__ == '__main__':
    main(sys.argv[1:])
