/**
 * Deterministic ISO/IEC 18004 QR Code Byte-Mode Encoder (ECC Level L, V1–V10)
 * Pure client- & server-safe — zero dependencies, zero external network calls.
 *
 * Encodes up to 271 UTF-8 bytes (comfortably covering all `otpauth://totp/...`
 * authenticator provisioning URIs).
 */

const ECC_L_TABLE = {
  1: { dataCodewords: 19, ecPerBlock: 7, blocks: [19] },
  2: { dataCodewords: 34, ecPerBlock: 10, blocks: [34] },
  3: { dataCodewords: 55, ecPerBlock: 15, blocks: [55] },
  4: { dataCodewords: 80, ecPerBlock: 20, blocks: [80] },
  5: { dataCodewords: 108, ecPerBlock: 26, blocks: [108] },
  6: { dataCodewords: 136, ecPerBlock: 18, blocks: [68, 68] },
  7: { dataCodewords: 156, ecPerBlock: 20, blocks: [78, 78] },
  8: { dataCodewords: 194, ecPerBlock: 24, blocks: [97, 97] },
  9: { dataCodewords: 232, ecPerBlock: 30, blocks: [116, 116] },
  10: { dataCodewords: 274, ecPerBlock: 18, blocks: [68, 68, 69, 69] },
};

const ALIGNMENT_CENTERS = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const REMAINDER_BITS = {
  1: 0,
  2: 7,
  3: 7,
  4: 7,
  5: 7,
  6: 7,
  7: 0,
  8: 0,
  9: 0,
  10: 0,
};

// GF(256) exp/log tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

function utf8Bytes(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(String(str));
  }
  return Uint8Array.from(Buffer.from(String(str), "utf8"));
}

function selectVersion(byteLength) {
  for (let v = 1; v <= 10; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const totalBits = ECC_L_TABLE[v].dataCodewords * 8;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= totalBits) return v;
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max 271 bytes supported).`);
}

function appendBits(bits, val, len) {
  for (let i = len - 1; i >= 0; i--) {
    bits.push((val >>> i) & 1);
  }
}

function buildCodewordBits(bytes, version) {
  const spec = ECC_L_TABLE[version];
  const countBits = version <= 9 ? 8 : 16;
  const maxDataBits = spec.dataCodewords * 8;
  const bits = [];

  // Byte mode indicator: 0100
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, countBits);
  for (let i = 0; i < bytes.length; i++) {
    appendBits(bits, bytes[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, maxDataBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  // Convert to data codewords and pad with alternating 0xEC, 0x11
  const dataCodewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i + b];
    dataCodewords.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let p = 0;
  while (dataCodewords.length < spec.dataCodewords) {
    dataCodewords.push(padBytes[p & 1]);
    p++;
  }

  // Split into RS blocks & compute EC codewords
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const blkLen of spec.blocks) {
    const blk = Uint8Array.from(dataCodewords.slice(offset, offset + blkLen));
    offset += blkLen;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, spec.ecPerBlock));
  }

  // Interleave data codewords, then EC codewords
  const finalBits = [];
  const maxDataBlkLen = Math.max(...spec.blocks);
  for (let i = 0; i < maxDataBlkLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) appendBits(finalBits, blk[i], 8);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      appendBits(finalBits, ec[i], 8);
    }
  }
  for (let i = 0; i < REMAINDER_BITS[version]; i++) {
    finalBits.push(0);
  }
  return finalBits;
}

function createEmptyGrid(size) {
  return Array.from({ length: size }, () => new Uint8Array(size));
}

function drawFinderPattern(modules, isFunction, topRow, leftCol, size) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = topRow + dr;
      const c = leftCol + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
      const dark = dist !== 2 && dist !== 4;
      modules[r][c] = dark ? 1 : 0;
      isFunction[r][c] = 1;
    }
  }
}

function drawAlignmentPattern(modules, isFunction, centerRow, centerCol) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      modules[centerRow + dr][centerCol + dc] = dist !== 1 ? 1 : 0;
      isFunction[centerRow + dr][centerCol + dc] = 1;
    }
  }
}

function bchVersionInfo(version) {
  let d = version;
  let rem = d << 12;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) {
      rem ^= 0x1f25 << i;
    }
  }
  return (d << 12) | rem;
}

function drawVersionInfo(modules, isFunction, version, size) {
  if (version < 7) return;
  const bits = bchVersionInfo(version);
  for (let i = 0; i < 18; i++) {
    const bit = (bits >>> i) & 1;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    modules[b][a] = bit;
    isFunction[b][a] = 1;
    modules[a][b] = bit;
    isFunction[a][b] = 1;
  }
}

function bchFormatInfo(mask) {
  // ECC Level L format bits = 01
  const data = (0b01 << 3) | (mask & 7);
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) {
      rem ^= 0x537 << i;
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormatBits(modules, isFunction, mask, size) {
  const bits = bchFormatInfo(mask);

  // First copy (around top-left finder: vertical col 8 for bits 0..5,6,7; horizontal row 8 for bits 8..14)
  for (let i = 0; i <= 5; i++) {
    modules[i][8] = (bits >>> i) & 1;
    isFunction[i][8] = 1;
  }
  modules[7][8] = (bits >>> 6) & 1;
  isFunction[7][8] = 1;
  modules[8][8] = (bits >>> 7) & 1;
  isFunction[8][8] = 1;
  modules[8][7] = (bits >>> 8) & 1;
  isFunction[8][7] = 1;
  for (let i = 9; i < 15; i++) {
    modules[8][14 - i] = (bits >>> i) & 1;
    isFunction[8][14 - i] = 1;
  }

  // Second copy (top-right horizontal row 8 for bits 0..7; bottom-left vertical col 8 for bits 8..14)
  for (let i = 0; i < 8; i++) {
    modules[8][size - 1 - i] = (bits >>> i) & 1;
    isFunction[8][size - 1 - i] = 1;
  }
  for (let i = 8; i < 15; i++) {
    modules[size - 15 + i][8] = (bits >>> i) & 1;
    isFunction[size - 15 + i][8] = 1;
  }
}

function applyMaskBit(mask, r, c) {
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

function computePenalty(modules, size) {
  let penalty = 0;

  // Rule 1: runs of 5+ identical modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of identical color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like patterns in rows and columns
  const patA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const patB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      let matchA = true;
      let matchB = true;
      for (let k = 0; k < 11; k++) {
        const v = modules[r][c + k];
        if (v !== patA[k]) matchA = false;
        if (v !== patB[k]) matchB = false;
      }
      if (matchA || matchB) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      let matchA = true;
      let matchB = true;
      for (let k = 0; k < 11; k++) {
        const v = modules[r + k][c];
        if (v !== patA[k]) matchA = false;
        if (v !== patB[k]) matchB = false;
      }
      if (matchA || matchB) penalty += 40;
    }
  }

  // Rule 4: dark module balance
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const total = size * size;
  const pct = (darkCount * 100) / total;
  penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return penalty;
}

/**
 * Encodes UTF-8 text into a deterministic QR Code matrix (array of row arrays of 0/1).
 */
export function encodeQrMatrix(text) {
  const bytes = utf8Bytes(text);
  const version = selectVersion(bytes.length);
  const size = 17 + 4 * version;
  const bits = buildCodewordBits(bytes, version);

  const baseModules = createEmptyGrid(size);
  const isFunction = createEmptyGrid(size);

  // Finder patterns + separators
  drawFinderPattern(baseModules, isFunction, 0, 0, size);
  drawFinderPattern(baseModules, isFunction, 0, size - 7, size);
  drawFinderPattern(baseModules, isFunction, size - 7, 0, size);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0 ? 1 : 0;
    baseModules[6][i] = dark;
    isFunction[6][i] = 1;
    baseModules[i][6] = dark;
    isFunction[i][6] = 1;
  }

  // Alignment patterns (skip corners overlapping finder patterns)
  const centers = ALIGNMENT_CENTERS[version];
  const lastIdx = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === lastIdx) ||
        (i === lastIdx && j === 0)
      ) {
        continue;
      }
      drawAlignmentPattern(baseModules, isFunction, centers[i], centers[j]);
    }
  }

  // Reserve format info cells & draw dark module
  drawFormatBits(baseModules, isFunction, 0, size);
  baseModules[4 * version + 9][8] = 1;
  isFunction[4 * version + 9][8] = 1;

  // Version info (V7–V10)
  drawVersionInfo(baseModules, isFunction, version, size);

  // Place data bits in upward/downward 2-column zig-zag skipping vertical timing column 6
  let bitIdx = 0;
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (isFunction[r][c]) continue;
        baseModules[r][c] = bitIdx < bits.length ? bits[bitIdx++] : 0;
      }
    }
    upward = !upward;
  }
  if (bitIdx !== bits.length) {
    throw new Error(`QR bit placement mismatch: placed ${bitIdx} of ${bits.length} bits for version ${version}.`);
  }

  // Evaluate masks 0–7 and select the lowest-penalty matrix
  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestGrid = null;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunction[r][c] && applyMaskBit(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    drawFormatBits(candidate, createEmptyGrid(size), mask, size);
    const penalty = computePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }

  // Ensure return format is deterministic plain arrays
  void bestMask;
  return bestGrid.map((row) => Array.from(row));
}

/**
 * Generates an inline SVG string for a QR code with a quiet zone.
 */
export function generateQrCodeSvg(
  text,
  { size = 196, margin = 4, fgColor = "#000000", bgColor = "#ffffff" } = {}
) {
  const matrix = encodeQrMatrix(text);
  const count = matrix.length;
  const viewSize = count + margin * 2;
  const parts = [];

  for (let r = 0; r < count; r++) {
    const row = matrix[r];
    for (let c = 0; c < count; c++) {
      if (row[c]) {
        parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }

  const safePx = Math.max(96, Math.min(512, Math.round(Number(size) || 196)));
  const safeFg = /^#[0-9a-fA-F]{3,8}$/.test(String(fgColor || "")) ? fgColor : "#000000";
  const safeBg = /^#[0-9a-fA-F]{3,8}$/.test(String(bgColor || "")) ? bgColor : "#ffffff";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${safePx}" height="${safePx}" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img" aria-label="Authenticator QR code"><rect width="${viewSize}" height="${viewSize}" fill="${safeBg}"/><path d="${parts.join("")}" fill="${safeFg}"/></svg>`;
}
