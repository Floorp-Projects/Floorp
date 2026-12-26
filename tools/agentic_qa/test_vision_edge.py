# SPDX-License-Identifier: MPL-2.0
"""Independent filter encoding and exact pixel checks for the visual aid."""
import struct
import unittest
import zlib

import contract
import vision_edge


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def encode(color, channels, rows, filters, extra=b""):
    width = len(rows[0]) // channels
    header = struct.pack(">2I5B", width, len(rows), 8, color, 0, 0, 0)
    previous = bytes(len(rows[0]))
    buf = bytearray()
    for y, row in enumerate(rows):
        mode = filters[y % len(filters)]
        buf.append(mode)
        for x, sample in enumerate(row):
            a = row[x - channels] if x >= channels else 0
            b = previous[x]
            c = previous[x - channels] if x >= channels else 0
            paeth = min((a, b, c), key=lambda v: abs(a + b - c - v))
            buf.append((sample - (0, a, b, (a+b)//2, paeth)[mode]) % 256)
        previous = row
    data = zlib.compress(buf)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + extra +
            chunk(b"IDAT", data[:3]) + chunk(b"IDAT", data[3:]) + chunk(b"IEND", b""))


class EdgeTest(unittest.TestCase):
    def test_changed_and_missing_controls_are_not_hidden_by_scroll(self):
        def sample(seq):
            rows = [bytes(45) + bytes([v, 0, 0]) for v in seq]
            return vision_edge.control_rows(encode(2, 3, rows, [0, 1, 2, 3, 4]))
        before = sample([0, 1, 2, 3, 4, 5, 0])
        after = sample([0, 0, 1, 2, 3, 200, 0])
        delta = vision_edge.control_changes(before, after)
        self.assertEqual(delta["shiftY"], 1)
        self.assertEqual(delta["bands"][0]["maxChannelDelta"], 196)
        self.assertEqual(delta["bands"][0]["unmatchedRows"], 1)
        self.assertIsNone(vision_edge.control_changes(before, sample([1]*7)))


    def test_separate_marks_from_caption_counts_and_short_noise(self):
        blank = bytes([255] * 8)
        mark = bytes([255] * 3 + [0, 0] + [255] * 3)
        rows = [mark] * 2 + [blank] + [mark] * 4 + [blank] + [mark] * 3
        for filters in ([0], [1, 2, 3, 4]):
            png = encode(0, 1, rows, filters)
            self.assertEqual(vision_edge.contrast_bands(png), 2)
            self.assertEqual(vision_edge.mark_positions(png), {
                "cropSize": [8, 11], "contrastRowsInclusive": [[3, 6], [8, 10]], "truncated": False})
        dense = encode(0, 1, ([mark] * 3 + [blank]) * 24, [0])
        self.assertEqual(vision_edge.contrast_bands(dense), 24)
        self.assertTrue(vision_edge.mark_positions(dense)["truncated"])


    def test_text_regions_preserve_boundaries_and_transparent_background(self):
        source = bytearray(b"\xff"*4*252)
        source[4*249:4*252] = bytes([0, 10, 0, 255, 0, 0, 0, 0, 0, 150, 0, 255])
        for mode in range(5):
            left, bar, right = vision_edge.text_regions(encode(6, 4, [source]*53, [mode]))
            self.assertEqual(left[0], [0, 0, 250, 53])
            self.assertEqual(bar[0], [235, 0, 252, 52])
            self.assertEqual(right[0], [235, 52, 252, 53])
            self.assertEqual(vision_edge._decode(left[1])[-1], (b"\0" + b"\xff"*747 + bytes(3))*159)
            self.assertEqual(vision_edge._decode(right[1])[-1], (b"\0" + bytes([255]*42+[0]*3+[255]*3+[150]*3))*3)

    def test_dark_marks_separate_toolbar_from_heading_and_ignore_transparent_ink(self):
        rows = [bytearray(b"\xff" * 32) for _ in range(140)]
        rows[30][4:8] = bytes([40, 40, 40, 255])
        rows[85][:4] = bytes([0, 0, 0, 0])
        for modes in ((1,), (0, 1, 2, 3, 4)):
            page = [row.copy() for row in rows]
            self.assertEqual(vision_edge.dark_marks(encode(6, 4, page, modes))["bands"],
                             [[1, 30, 1, 30, 1]])
            page[112][8:16] = bytes([0, 0, 0, 255]) * 2
            page[113][4:8] = bytes([0, 0, 0, 255])
            self.assertEqual(vision_edge.dark_marks(encode(6, 4, page, modes)),
                             dict(size=[8, 140], bands=[[1, 30, 1, 30, 1], [1, 112, 3, 113, 3]],
                                  truncated=False))

    def test_violet_location_distinguishes_rail_and_page_and_excludes_transparency(self):
        source = [bytearray([255, 255, 255, 255] * 16) for _ in range(16)]
        source[0][:4] = bytes([220, 200, 255, 255])
        source[8][32:36] = bytes([140, 70, 255, 255])
        source[12][:4] = bytes([220, 200, 255, 0])
        expected = [[1, 0, 0, 0], [0]*4, [0, 0, 1, 0], [0]*4]
        for modes in ((1,), (0, 1, 2, 3, 4)):
            self.assertEqual(vision_edge.violet_grid(encode(6, 4, source, modes)), expected)

    def test_exact_right_edge_all_channels_and_filter_dependencies(self):
        for color, channels in ((0, 1), (2, 3), (4, 2), (6, 4)):
            rows = [bytes((x * (13+y) + y*y) % 256 for x in range(173 * channels)) for y in range(86)]
            for filters in ((1,), (4, 3, 2, 1, 0)):
                with self.subTest(color=color, filters=filters):
                    source = encode(color, channels, rows, filters)
                    contract.png(source)
                    crop = vision_edge.strip(source)
                    contract.png(crop)
                    self.assertEqual(struct.unpack(">2I5B", crop[16:29]), (128, 67, 8, color, 0, 0, 0))
                    length = int.from_bytes(crop[33:37], "big")
                    raw = zlib.decompress(crop[41:41 + length])
                    self.assertEqual(raw, b"".join(b"\0" + row[-128*channels:] for row in rows[17:-2]))
                    self.assertFalse(vision_edge.uniform(crop))

    def test_single_sample_including_alpha_breaks_uniformity(self):
        for color, channels in ((0, 1), (2, 3), (4, 2), (6, 4)):
            pixel = bytes(range(110, 110 + channels))
            rows = [pixel * 64 for _ in range(64)]
            for filters in ((1,), (0, 1, 2, 3, 4)):
                source = encode(color, channels, rows, filters)
                self.assertTrue(vision_edge.uniform(source))
                changed = rows.copy()
                changed[61] = rows[61][:-1] + b"\xff"
                source = encode(color, channels, changed, filters)
                self.assertFalse(vision_edge.uniform(source))
                self.assertFalse(vision_edge.uniform(vision_edge.strip(source)))

    def test_ignored_borders_and_transparent_color(self):
        rows = [bytearray(129) for _ in range(65)]
        rows[12][-1] = rows[63][-1] = rows[25][0] = 1
        transparent = chunk(b"tRNS", b"\0\0")
        source = encode(0, 1, rows, (4,), transparent)
        contract.png(source)
        self.assertFalse(vision_edge.uniform(source))
        crop = vision_edge.strip(source)
        self.assertIn(transparent, crop)
        self.assertTrue(vision_edge.uniform(crop))
        rows[13][1] = 1
        self.assertFalse(vision_edge.uniform(vision_edge.strip(encode(0, 1, rows, (4,)))))

    def test_small_crop_does_not_require_full_screenshot_dimensions(self):
        for width, height, expected in ((64, 64, 50), (1, 1, 1), (3, 2, 1)):
            source = encode(0, 1, [bytes(width)] * height, (1,))
            crop = vision_edge.strip(source)
            self.assertEqual(struct.unpack(">2I", crop[16:24]), (width, expected))
            self.assertTrue(vision_edge.uniform(crop))

    def test_narrow_rail_excludes_adjacent_content_and_counts_distinct_marks(self):
        rows = [bytearray(129) for _ in range(120)]
        for row in rows:
            row[60] = 255
        for y, length, intensity in ((30, 3, 72), (40, 2, 255), (60, 9, 71), (85, 5, 255)):
            for row in rows[y:y + length]:
                row[-10] = intensity
        data = encode(0, 1, rows, (4, 0, 1, 3, 2))
        rail = vision_edge.strip(data, 40)
        self.assertEqual(struct.unpack(">2I", rail[16:24]), (40, 94))
        self.assertEqual(vision_edge.contrast_bands(rail), 2)
        self.assertEqual(vision_edge.contrast_bands(vision_edge.strip(data)), 1)
        with self.assertRaises(ValueError):
            vision_edge.strip(data, 0)
