# SPDX-License-Identifier: MPL-2.0
"""Pixel evidence for a second look at the right rail alongside the full screenshot.

Input screenshots must first pass contract.png. A nonuniform crop alone does
not prove a panel exists: the page itself may contain detail on that edge.
"""
from itertools import accumulate
import struct
import zlib


_PNG = b"\x89PNG\r\n\x1a\n"
_CHANNELS = {0: 1, 2: 3, 4: 2, 6: 4}


def _decode(data):
    width, height, depth, color, method, filtering, interlace = struct.unpack_from(">2I5B", data, 16)
    channels = _CHANNELS.get(color)
    if (not data.startswith(_PNG) or not channels or depth != 8 or method or filtering or interlace
            or not (1 <= width <= 8192 and 1 <= height <= 8192)):
        raise ValueError("Unsupported edge image")
    stride = 1 + width * channels
    size = stride * height
    if size > 64 * 1024**2:
        raise ValueError("Oversized edge image")
    pos, compressed, transparency = 8, bytearray(), b""
    while pos + 12 <= len(data):
        length, kind = struct.unpack_from(">I4s", data, pos)
        if kind == b"IDAT":
            compressed.extend(data[pos + 8:pos + 8 + length])
        elif kind == b"tRNS":
            transparency = data[pos:pos + 12 + length]
        pos += length + 12
        if kind == b"IEND":
            break
    decoder = zlib.decompressobj()
    raw = decoder.decompress(compressed, size + 1)
    if len(raw) != size or not decoder.eof or decoder.unused_data:
        raise ValueError("Invalid edge image data")
    return width, height, color, channels, transparency, raw


def _paeth(left, up, corner):
    p = left + up - corner
    a, b, c = abs(p - left), abs(p - up), abs(p - corner)
    if a <= b and a <= c:
        return left
    return up if b <= c else corner


def _rows(raw, width, channels, keep):
    stride = 1 + width * channels
    skip = (width - keep) * channels
    # Sub-filtered browser screenshots need only the channel sums to the
    # left of the crop. Other filters can depend on the entire previous row.
    sub_only = raw[::stride] == b"\x01" * (len(raw) // stride)
    previous = bytes(stride - 1)
    for pos in range(0, len(raw), stride):
        mode = raw[pos]
        row = raw[pos + 1:pos + stride]
        if sub_only:
            tail = bytearray(keep * channels)
            for k in range(channels):
                initial = sum(row[k:skip:channels])
                values = accumulate(row[skip + k::channels], initial=initial)
                next(values)
                tail[k::channels] = bytes(value & 255 for value in values)
            yield tail
            continue
        if mode > 4:
            raise ValueError("Invalid PNG filter")
        if mode:
            row = bytearray(row)
            for i, up in enumerate(previous):
                left = row[i - channels] if i >= channels else 0
                if mode == 1:
                    prediction = left
                elif mode == 2:
                    prediction = up
                elif mode == 3:
                    prediction = (left + up) // 2
                else:
                    prediction = _paeth(left, up, previous[i - channels] if i >= channels else 0)
                row[i] = (row[i] + prediction) & 255
        previous = row
        yield row[skip:]


def _chunk(kind, payload):
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))


def strip(png_bytes: bytes, columns=128) -> bytes:
    """Return the rightmost columns below the top fifth, excluding the bottom two rows."""
    width, height, color, channels, transparency, raw = _decode(png_bytes)
    if columns not in (40, 128):
        raise ValueError("Unsupported edge width")
    keep = min(width, columns)
    top = height // 5
    stop = max(top + 1, height - 2)
    header = struct.pack(">2I5B", keep, stop - top, 8, color, 0, 0, 0)
    cropped = bytearray()
    for y, row in enumerate(_rows(raw, width, channels, keep)):
        if top <= y < stop:
            cropped.append(0)
            cropped.extend(row)
    return (_PNG + _chunk(b"IHDR", header) + transparency
            + _chunk(b"IDAT", zlib.compress(cropped)) + _chunk(b"IEND", b""))


def uniform(png_bytes: bytes) -> bool:
    """Check every sample including alpha in the supplied image. Pass strip(full) for the rail."""
    width, _, _, channels, _, raw = _decode(png_bytes)
    rows = _rows(raw, width, channels, width)
    first = next(rows)
    return first == first[:channels] * width and all(row == first for row in rows)


def violet_grid(png_bytes):
    """Locate violet areas without treating the colour as proof of a UI control."""
    width, height, _, channels, transparency, raw = _decode(png_bytes)
    if channels < 3 or transparency:
        return None
    counts = [[0] * 4 for _ in range(4)]
    for y, row in enumerate(_rows(raw, width, channels, width)):
        if y % 4:
            continue
        for x in range(0, width, 4):
            i = x * channels
            red, green, blue = row[i:i+3]
            if (channels == 3 or row[i+3] == 255) and blue - red >= 24 and red - green >= 6:
                counts[4*y//height][4*x//width] += 1
    return counts


def contrast_bands(png_bytes):
    """Count vertically separate, high-contrast marks in the captured rail.

    A single border, speck, or continuous color gradient is insufficient.
    This is a necessary condition only. A photo may also have many edges.
    """
    width, _, _, channels, _, raw = _decode(png_bytes)
    length = count = 0
    for row in _rows(raw, width, channels, width):
        colors = (row[i::channels] for i in range(1 if channels < 3 else 3))
        if any(max(values) - min(values) >= 72 for values in colors):
            length += 1
            count += int(length == 3)
        else:
            length = 0
    return count


def dark_marks(png_bytes):
    """Locate dark foreground in the upper left, including chrome and page text."""
    width, height, _, channels, transparency, raw = _decode(png_bytes)
    if channels < 3 or transparency:
        return None
    marks = []
    for y, row in enumerate(_rows(raw, width, channels, width)):
        if y >= 240:
            break
        xs = []
        for x in range(min(220, width)):
            i = x * channels
            if (channels == 3 or row[i + 3] == 255) and max(row[i:i + 3]) < 120:
                xs.append(x)
        if not xs:
            continue
        if not marks or marks[-1][3] < y - 1:
            marks.append([xs[0], y, xs[-1], y, len(xs)])
        else:
            box = marks[-1]
            box[0] = min(box[0], xs[0])
            box[2] = max(box[2], xs[-1])
            box[3] = y
            box[4] += len(xs)
    return dict(size=[width, height], bands=marks[:16], truncated=len(marks) > 16)


def text_regions(png_bytes, *, horizontal=False):
    """Enlarge adjacent areas independently so sparse text retains its position."""
    width, height, _, channels, transparency, raw = _decode(png_bytes)
    if width <= 250 or height <= 52 or transparency:
        raise ValueError("Unsupported text regions")
    bottom = min(height, 330)
    # Include the complete screenshot separately. These auxiliary samples
    # separate toolbar text from the heading below it across desktop scales.
    regions = [(0, 0, 250, bottom), (235, 0, min(width, 650), 52),
               (235, 52, min(width, 650), bottom)]
    if horizontal:
        regions = [(0, 0, min(width, 1920), 52), (0, 52, min(width, 650), bottom)]
    buffers = [bytearray() for _ in regions]
    for y, row in enumerate(_rows(raw, width, channels, width)):
        if y >= bottom:
            break
        for (left, top, right, stop), buf in zip(regions, buffers):
            if not top <= y < stop:
                continue
            line = bytearray([0])
            for x in range(left, right):
                i = x * channels
                alpha = row[i+channels-1] if channels in (2, 4) else 255
                # Green separates low-contrast violet labels from their background.
                level = row[i + int(channels >= 3)]
                value = 255 - ((255 - level) * alpha // 255)
                line.extend(bytes([max(0, min(255, 3 * value - 300))]) * 3)
            buf.extend(line * 3)
    for (left, top, right, stop), buf in zip(regions, buffers):
        header = struct.pack(">2I5B", (right-left)*3, (stop-top)*3, 8, 0, 0, 0, 0)
        yield [left, top, right, stop], (_PNG + _chunk(b"IHDR", header)
              + _chunk(b"IDAT", zlib.compress(buf)) + _chunk(b"IEND", b""))


def matching_toolbar(first, second):
    """Report only contiguous, byte-identical columns, including alpha, after a small translation."""
    def columns(image):
        width, height, _, channels, transparency, raw = _decode(image)
        if height < 32 or transparency or channels not in (3, 4):
            return []
        rows = _rows(raw, width, channels, width)
        band = [next(rows) for _ in range(32)]
        return [b"".join(row[x:x+channels] for row in band) for x in range(0, width*channels, channels)]

    before, after = columns(first), columns(second)
    best = (0, 0, 0)
    for offset in range(-16, 17):
        start = max(0, -offset)
        for x in range(start, min(len(before), len(after)-offset)):
            if before[x] != after[x+offset]:
                start = x + 1
            elif x + 1 - start > best[0]:
                best = (x + 1 - start, start, start + offset)
    size, a, b = best
    if not size:
        return None
    return dict(initial_xyxy=[a, 0, a+size, 32], restarted_xyxy=[b, 0, b+size, 32],
                identical_columns=size, distinct_columns=len(set(before[a:a+size])))
