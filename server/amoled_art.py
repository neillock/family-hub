#!/usr/bin/env python3
"""
Convert an album cover image into a pre-masked circular Compact Disc raw
little-endian RGB565 buffer for the Waveshare AMOLED 1.75C (LVGL 9).

Supports:
  - One-shot mode: `amoled_art.py [size]` (stdin -> stdout)
  - Persistent worker mode: `amoled_art.py --worker`
      Reads framed requests:  struct('<II', size, payload_len) + payload
      Writes framed replies:  struct('<I', out_len) + rgb565_bytes (out_len=0 on error)
"""
import io
import struct
import sys
from PIL import Image, ImageDraw, ImageOps

try:
    import numpy as np
except ImportError:
    np = None

_MASK_CACHE = {}
_OVERLAY_CACHE = {}


def _get_mask(size: int):
    mask = _MASK_CACHE.get(size)
    if mask is not None:
        return mask

    hi = size * 2
    mask_hi = Image.new("L", (hi, hi), 0)
    mdraw = ImageDraw.Draw(mask_hi)
    mdraw.ellipse((2, 2, hi - 3, hi - 3), fill=255)
    mask = mask_hi.resize((size, size), Image.Resampling.LANCZOS)

    _MASK_CACHE[size] = mask
    return mask


def convert_image(raw: bytes, size: int) -> bytes:
    size = max(120, min(360, int(size)))
    img = Image.open(io.BytesIO(raw)).convert("RGBA")
    img = ImageOps.fit(img, (size, size), method=Image.Resampling.BILINEAR)

    mask = _get_mask(size)

    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 255))
    canvas.paste(img, (0, 0), mask)
    final_rgb = canvas.convert("RGB")

    if np is not None:
        arr = np.asarray(final_rgb, dtype=np.uint16)
        v = ((arr[:, :, 0] & 0xF8) << 8) | ((arr[:, :, 1] & 0xFC) << 3) | (arr[:, :, 2] >> 3)
        return v.astype("<u2").tobytes()

    pixels = final_rgb.tobytes()
    out = bytearray(size * size * 2)
    o = 0
    for i in range(0, len(pixels), 3):
        r = pixels[i]
        g = pixels[i + 1]
        b = pixels[i + 2]
        v = ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3)
        out[o] = v & 0xFF
        out[o + 1] = (v >> 8) & 0xFF
        o += 2
    return bytes(out)


def _read_exact(stream, n: int) -> bytes:
    chunks = []
    remaining = n
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            return b""
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def run_worker() -> int:
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    while True:
        hdr = _read_exact(stdin, 8)
        if len(hdr) < 8:
            return 0
        size, payload_len = struct.unpack("<II", hdr)
        if payload_len == 0 or payload_len > 16 * 1024 * 1024:
            stdout.write(struct.pack("<I", 0))
            stdout.flush()
            continue
        payload = _read_exact(stdin, payload_len)
        if len(payload) < payload_len:
            return 0
        try:
            rgb565 = convert_image(payload, size)
            stdout.write(struct.pack("<I", len(rgb565)))
            stdout.write(rgb565)
            stdout.flush()
        except Exception:
            stdout.write(struct.pack("<I", 0))
            stdout.flush()


def main() -> int:
    if len(sys.argv) >= 2 and sys.argv[1] == "--worker":
        return run_worker()

    size = 260
    if len(sys.argv) >= 2:
        try:
            size = max(120, min(360, int(sys.argv[1])))
        except ValueError:
            size = 260

    raw = sys.stdin.buffer.read()
    if not raw:
        return 1
    sys.stdout.buffer.write(convert_image(raw, size))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
