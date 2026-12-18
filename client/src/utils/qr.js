/**
 * Compact ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1–6).
 * Pure JS, zero dependencies, CSP-safe (renders to SVG rects).
 */

// Version 1..6 table for Error Correction Level M:
// [version, size, totalCodewords, ecCodewordsPerBlock, numBlocks, alignCoords]
const VERSION_M = [
  null,
  { ver: 1, size: 21, dataCw: 16, ecPerBlock: 10, blocks: 1, align: [] },
  { ver: 2, size: 25, dataCw: 28, ecPerBlock: 16, blocks: 1, align: [6, 18] },
  { ver: 3, size: 29, dataCw: 44, ecPerBlock: 26, blocks: 1, align: [6, 22] },
  { ver: 4, size: 33, dataCw: 64, ecPerBlock: 18, blocks: 2, align: [6, 26] },
  { ver: 5, size: 37, dataCw: 86, ecPerBlock: 24, blocks: 2, align: [6, 30] },
  { ver: 6, size: 41, dataCw: 108, ecPerBlock: 16, blocks: 4, align: [6, 34] },
];

// Precomputed format strings for EC Level M (00) + mask 0..7 (15 bits, MSB first)
const FORMAT_BITS_M = [
  0x5412, // mask 0
  0x5125, // mask 1
  0x5e7c, // mask 2
  0x5b4b, // mask 3
  0x45f9, // mask 4
  0x40ce, // mask 5
  0x4f97, // mask 6
  0x4aa0, // mask 7
];

// GF(256) log/exp tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j += 1) {
      rem[j] = rem[j + 1];
    }
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return Array.from(rem);
}

function encodeDataBytes(bytes, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };

  // Byte mode indicator (0100) + 8-bit length (valid for versions 1..9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = spec.dataCw * 8;
  // Terminator (up to 4 zero bits)
  const term = Math.min(4, maxBits - bits.length);
  pushBits(0, term);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const cw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) {
      byte = (byte << 1) | bits[i + j];
    }
    cw.push(byte);
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (cw.length < spec.dataCw) {
    cw.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  // Split into equal blocks (all Versions 1..6 EC Level M have equal block sizes!)
  const blockSize = spec.dataCw / spec.blocks;
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b += 1) {
    const slice = cw.slice(b * blockSize, (b + 1) * blockSize);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
  }

  const interleaved = [];
  for (let i = 0; i < blockSize; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) {
      interleaved.push(dataBlocks[b][i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) {
      interleaved.push(ecBlocks[b][i]);
    }
  }
  return interleaved;
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(grid, size) {
  let score = 0;
  // Rule 1: adjacent modules in row/col
  for (let r = 0; r < size; r += 1) {
    let runRow = 1;
    let runCol = 1;
    for (let c = 1; c < size; c += 1) {
      if (grid[r][c] === grid[r][c - 1]) runRow += 1;
      else {
        if (runRow >= 5) score += 3 + (runRow - 5);
        runRow = 1;
      }
      if (grid[c][r] === grid[c - 1][r]) runCol += 1;
      else {
        if (runCol >= 5) score += 3 + (runCol - 5);
        runCol = 1;
      }
    }
    if (runRow >= 5) score += 3 + (runRow - 5);
    if (runCol >= 5) score += 3 + (runCol - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        score += 3;
      }
    }
  }
  return score;
}

function buildMatrix(spec, codewords) {
  const { size, align } = spec;
  const base = Array.from({ length: size }, () => new Int8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setFixed = (r, c, val) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r][c] = val ? 1 : 0;
    reserved[r][c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFixed(r, c, inOuter && (isBorder || isCenter));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  for (const r of align) {
    for (const c of align) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFixed(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    if (!reserved[6][i]) setFixed(6, i, i % 2 === 0);
    if (!reserved[i][6]) setFixed(i, 6, i % 2 === 0);
  }

  // Dark module
  setFixed(size - 8, 8, true);

  // Reserve format info strips
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = 1;
  }
  for (let i = 0; i < 7; i += 1) {
    reserved[size - 1 - i][8] = 1;
  }

  // Place data bits in zig-zag columns right-to-left
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let offset = 0; offset < 2; offset += 1) {
        const c = col - offset;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        base[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Evaluate masks 0..7 and pick lowest penalty
  let bestGrid = null;
  let bestScore = Infinity;

  for (let mask = 0; mask < 8; mask += 1) {
    const grid = base.map((row) => Int8Array.from(row));
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!reserved[r][c] && maskBit(mask, r, c)) {
          grid[r][c] ^= 1;
        }
      }
    }

    // Write 15-bit format info around finders
    const fmt = FORMAT_BITS_M[mask];
    const fmtBit = (i) => (fmt >> i) & 1; // bit 0 is LSB, bit 14 is MSB

    // Top-left horizontal (bits 14..8 across cols 0..7 skipping 6) & vertical (bits 7..0 up rows 7..0 skipping 6)
    const tlCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i += 1) {
      const [r, c] = tlCoords[i];
      grid[r][c] = fmtBit(14 - i);
    }

    // Bottom-left vertical (bits 14..8 from size-1 up to size-7) & top-right horizontal (bits 7..0 from size-8 to size-1)
    for (let i = 0; i < 7; i += 1) {
      grid[size - 1 - i][8] = fmtBit(14 - i);
    }
    for (let i = 0; i < 8; i += 1) {
      grid[8][size - 8 + i] = fmtBit(7 - i);
    }

    const score = penaltyScore(grid, size);
    if (score < bestScore) {
      bestScore = score;
      bestGrid = grid;
    }
  }

  return bestGrid;
}

export function generateQrMatrix(text) {
  const bytes = Array.from(new TextEncoder().encode(String(text || '')));
  let spec = null;
  for (let v = 1; v < VERSION_M.length; v += 1) {
    // Byte mode overhead = 4 (mode) + 8 (len) = 12 bits -> 2 bytes overhead
    if (bytes.length + 2 <= VERSION_M[v].dataCw) {
      spec = VERSION_M[v];
      break;
    }
  }
  if (!spec) {
    throw new Error('URL too long for QR code');
  }
  const codewords = encodeDataBytes(bytes, spec);
  const grid = buildMatrix(spec, codewords);
  return { size: spec.size, grid };
}
