'use strict';

/**
 * Pure-JS zero-dependency QR Code Model 2 SVG renderer (Byte mode, ECC Level L, Versions 1..12).
 * Used to visually render VietQR demo EMVCo payloads inline without external CDNs or npm packages.
 * Strict CSP safe: outputs pure <svg viewBox="0 0 N N"><rect/><path/></svg> with zero style= attributes.
 */

// ISO/IEC 18004 ECC Level L block specifications:
// [version]: [totalDataCodewords, ecPerBlock, [[numBlocks, dataPerBlock], ...], alignmentPositions]
const VERSION_SPECS = Object.freeze({
  1: [19, 7, [[1, 19]], []],
  2: [34, 10, [[1, 34]], [6, 18]],
  3: [55, 15, [[1, 55]], [6, 22]],
  4: [80, 20, [[1, 80]], [6, 26]],
  5: [108, 26, [[1, 108]], [6, 30]],
  6: [136, 18, [[2, 68]], [6, 34]],
  7: [156, 20, [[2, 78]], [6, 22, 38]],
  8: [194, 24, [[2, 97]], [6, 24, 42]],
  9: [232, 30, [[2, 116]], [6, 26, 46]],
  10: [274, 18, [[2, 68], [2, 69]], [6, 28, 50]],
  11: [324, 20, [[4, 81]], [6, 30, 54]],
  12: [370, 24, [[2, 92], [2, 93]], [6, 32, 58]],
});

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function initGaloisField() {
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
})();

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

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j += 1) {
      res[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return res;
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 12; v += 1) {
    const countBits = v <= 9 ? 8 : 16;
    const totalData = VERSION_SPECS[v][0];
    const maxBytes = Math.floor((totalData * 8 - 4 - countBits) / 8);
    if (byteLen <= maxBytes) return v;
  }
  return null;
}

function buildCodewords(bytes, version) {
  const [totalData, ecPerBlock, groups] = VERSION_SPECS[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };
  // Mode indicator 0100 (Byte mode)
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i], 8);
  // Terminator (up to 4 zero bits)
  const capBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < capBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j];
    dataBytes.push(b);
  }
  const pads = [0xec, 0x11];
  let pi = 0;
  while (dataBytes.length < totalData) {
    dataBytes.push(pads[pi % 2]);
    pi += 1;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, len] of groups) {
    for (let b = 0; b < count; b += 1) {
      const slice = Uint8Array.from(dataBytes.slice(offset, offset + len));
      offset += len;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEc(slice, ecPerBlock));
    }
  }

  const interleaved = [];
  const maxDataLen = Math.max(...dataBlocks.map((bl) => bl.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const bl of dataBlocks) {
      if (i < bl.length) interleaved.push(bl[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const ec of ecBlocks) interleaved.push(ec[i]);
  }
  return interleaved;
}

function bchFormatBits(mask) {
  // ECC Level L = 01 (2 bits) + mask (3 bits) -> BCH(15,5) masked with 0x5412
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function createMatrix(version) {
  const size = 17 + version * 4;
  const grid = Array.from({ length: size }, () => new Int8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setMod = (r, c, v, isRes = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r][c] = v ? 1 : 0;
    if (isRes) reserved[r][c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setMod(r, c, dark, true);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setMod(6, i, i % 2 === 0, true);
    setMod(i, 6, i % 2 === 0, true);
  }

  // Alignment patterns
  const align = VERSION_SPECS[version][3];
  for (const ar of align) {
    for (const ac of align) {
      if (reserved[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setMod(ar + dr, ac + dc, dark, true);
        }
      }
    }
  }

  // Reserve format info strips & dark module
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }
  setMod(size - 8, 8, 1, true);

  // Reserve & write version info (v >= 7)
  if (version >= 7) {
    const vBits = bchVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = (vBits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setMod(a, b, bit, true);
      setMod(b, a, bit, true);
    }
  }

  return { size, grid, reserved };
}

function writeFormatInfo(grid, size, mask) {
  const fmt = bchFormatBits(mask);
  const coords1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i += 1) {
    const bit = (fmt >>> i) & 1;
    grid[coords1[i][0]][coords1[i][1]] = bit;
    if (i < 8) {
      grid[8][size - 1 - i] = bit;
    } else {
      grid[size - 15 + i][8] = bit;
    }
  }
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
  // Rule 1: 5+ consecutive same color in rows/cols
  for (let r = 0; r < size; r += 1) {
    let run = 1;
    for (let c = 1; c < size; c += 1) {
      if (grid[r][c] === grid[r][c - 1]) run += 1;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let run = 1;
    for (let r = 1; r < size; r += 1) {
      if (grid[r][c] === grid[r - 1][c]) run += 1;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) dark += grid[r][c];
  }
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

function renderQrSvg(payloadText) {
  const raw = String(payloadText || '');
  if (!raw) return null;
  const bytes = Buffer.from(raw, 'utf8');
  const version = pickVersion(bytes.length);
  if (!version) return null;

  const codewords = buildCodewords(bytes, version);
  const { size, grid: baseGrid, reserved } = createMatrix(version);

  // Build bit stream
  const bitStream = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i -= 1) bitStream.push((cw >>> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  const dataCoords = [];
  for (let c = size - 1; c > 0; c -= 2) {
    if (c === 6) c -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const col = c - dc;
        if (!reserved[r][col]) {
          dataCoords.push([r, col, bitIdx < bitStream.length ? bitStream[bitIdx] : 0]);
          bitIdx += 1;
        }
      }
    }
    upward = !upward;
  }

  let bestGrid = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const g = baseGrid.map((row) => Int8Array.from(row));
    for (const [r, c, bit] of dataCoords) {
      g[r][c] = bit ^ (maskBit(mask, r, c) ? 1 : 0);
    }
    writeFormatInfo(g, size, mask);
    const sc = penaltyScore(g, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestGrid = g;
    }
  }

  const quiet = 2;
  const total = size + quiet * 2;
  let d = '';
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (bestGrid[r][c]) {
        d += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  return `<svg class="qr-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Mã VietQR mô phỏng demo"><rect width="${total}" height="${total}" fill="#FFFFFF"/><path d="${d}" fill="#111212"/></svg>`;
}

module.exports = Object.freeze({
  renderQrSvg,
});
