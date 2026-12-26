import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(__dirname, '..', 'assets');
const masterPath = path.join(assetsDir, 'icon-master.png');
const webPublicDir = path.resolve(__dirname, '..', '..', 'web', 'public');

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgba(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature in icon-master.png');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) {
      throw new Error(`Truncated PNG chunk: ${type}`);
    }
    const data = buffer.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
    throw new Error(
      `Unsupported icon-master.png format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}); expected non-interlaced 8-bit RGBA.`,
    );
  }

  const bpp = 4;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const rgba = Buffer.alloc(height * stride);

  let inOffset = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[inOffset++];
    const rowOut = y * stride;
    const prevRowOut = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const rawVal = inflated[inOffset++];
      const left = x >= bpp ? rgba[rowOut + x - bpp] : 0;
      const up = y > 0 ? rgba[prevRowOut + x] : 0;
      const upLeft = x >= bpp && y > 0 ? rgba[prevRowOut + x - bpp] : 0;

      let recon = rawVal;
      if (filter === 0) {
        recon = rawVal;
      } else if (filter === 1) {
        recon = (rawVal + left) & 0xff;
      } else if (filter === 2) {
        recon = (rawVal + up) & 0xff;
      } else if (filter === 3) {
        recon = (rawVal + ((left + up) >> 1)) & 0xff;
      } else if (filter === 4) {
        recon = (rawVal + paethPredictor(left, up, upLeft)) & 0xff;
      } else {
        throw new Error(`Unsupported PNG filter type ${filter} at row ${y}`);
      }
      rgba[rowOut + x] = recon;
    }
  }

  return { width, height, rgba };
}

function sinc(x) {
  if (x === 0) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

function lanczos3(x) {
  if (Math.abs(x) >= 3) return 0;
  return sinc(x) * sinc(x / 3);
}

function buildWeights(srcSize, dstSize) {
  const scale = srcSize / dstSize;
  const support = scale > 1 ? 3 * scale : 3;
  const invScale = scale > 1 ? 1 / scale : 1;
  const table = new Array(dstSize);

  for (let i = 0; i < dstSize; i++) {
    const center = (i + 0.5) * scale - 0.5;
    const start = Math.max(0, Math.floor(center - support));
    const end = Math.min(srcSize - 1, Math.ceil(center + support));
    const indices = [];
    const weights = [];
    let sum = 0;

    for (let j = start; j <= end; j++) {
      const w = lanczos3((j - center) * invScale);
      if (w !== 0) {
        indices.push(j);
        weights.push(w);
        sum += w;
      }
    }

    if (sum !== 0) {
      for (let k = 0; k < weights.length; k++) {
        weights[k] /= sum;
      }
    }
    table[i] = { indices, weights };
  }
  return table;
}

function resampleRgbaLanczos3(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) {
    return Buffer.from(src);
  }

  // Convert to premultiplied float RGBA to prevent dark-halo fringing at transparent edges
  const pmSrc = new Float32Array(srcW * srcH * 4);
  for (let i = 0; i < srcW * srcH * 4; i += 4) {
    const a = src[i + 3] / 255;
    pmSrc[i] = src[i] * a;
    pmSrc[i + 1] = src[i + 1] * a;
    pmSrc[i + 2] = src[i + 2] * a;
    pmSrc[i + 3] = a;
  }

  // Pass 1: horizontal
  const xWeights = buildWeights(srcW, dstW);
  const horiz = new Float32Array(dstW * srcH * 4);
  for (let y = 0; y < srcH; y++) {
    const srcRow = y * srcW * 4;
    const dstRow = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      const { indices, weights } = xWeights[x];
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = 0; k < indices.length; k++) {
        const sIdx = srcRow + indices[k] * 4;
        const w = weights[k];
        r += pmSrc[sIdx] * w;
        g += pmSrc[sIdx + 1] * w;
        b += pmSrc[sIdx + 2] * w;
        a += pmSrc[sIdx + 3] * w;
      }
      const dIdx = dstRow + x * 4;
      horiz[dIdx] = r;
      horiz[dIdx + 1] = g;
      horiz[dIdx + 2] = b;
      horiz[dIdx + 3] = a;
    }
  }

  // Pass 2: vertical + unpremultiply
  const yWeights = buildWeights(srcH, dstH);
  const out = Buffer.alloc(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const { indices, weights } = yWeights[y];
    const dstRow = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = 0; k < indices.length; k++) {
        const sIdx = (indices[k] * dstW + x) * 4;
        const w = weights[k];
        r += horiz[sIdx] * w;
        g += horiz[sIdx + 1] * w;
        b += horiz[sIdx + 2] * w;
        a += horiz[sIdx + 3] * w;
      }
      const dIdx = dstRow + x * 4;
      const clampedA = Math.max(0, Math.min(1, a));
      if (clampedA <= 1 / 510) {
        out[dIdx] = 0;
        out[dIdx + 1] = 0;
        out[dIdx + 2] = 0;
        out[dIdx + 3] = 0;
      } else {
        out[dIdx] = Math.max(0, Math.min(255, Math.round(r / clampedA)));
        out[dIdx + 1] = Math.max(0, Math.min(255, Math.round(g / clampedA)));
        out[dIdx + 2] = Math.max(0, Math.min(255, Math.round(b / clampedA)));
        out[dIdx + 3] = Math.max(0, Math.min(255, Math.round(clampedA * 255)));
      }
    }
  }

  return out;
}

function buildIco(pngBuffersBySize) {
  const count = pngBuffersBySize.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;

  for (const { size, png } of pngBuffersBySize) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // palette
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffersBySize.map((item) => item.png)]);
}

if (!fs.existsSync(masterPath)) {
  throw new Error(`Missing master icon file: ${masterPath}`);
}

const master = decodePngRgba(fs.readFileSync(masterPath));
const icoSizes = [256, 128, 64, 48, 32, 24, 16];
const pngBySize = new Map();

for (const size of icoSizes) {
  const resized = resampleRgbaLanczos3(master.rgba, master.width, master.height, size, size);
  pngBySize.set(size, encodePng(size, size, resized));
}

const ico = buildIco(icoSizes.map((size) => ({ size, png: pngBySize.get(size) })));

fs.mkdirSync(assetsDir, { recursive: true });
fs.mkdirSync(webPublicDir, { recursive: true });

fs.writeFileSync(path.join(assetsDir, 'icon.png'), pngBySize.get(256));
fs.writeFileSync(path.join(assetsDir, 'tray.png'), pngBySize.get(32));
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);
fs.writeFileSync(path.join(webPublicDir, 'favicon.png'), pngBySize.get(64));

console.log('[ColabDeck] Generated desktop icons and web favicon from icon-master.png');
