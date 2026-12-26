/**
 * 最小 PNG 编解码（无第三方依赖，使用 node:zlib）。
 * 解码支持非隔行 1/2/4/8-bit：灰度(0)、RGB(2)、调色板(3)、灰度+Alpha(4)、RGBA(6)；
 * 16-bit 与隔行仍不支持。UOM WMS 有数据时返回 png8（8-bit 调色板）+ tRNS 透明，
 * 空图层返回 1-bit 调色板空白图（tRNS 全 0），两种都必须能解码。
 */
import { deflateSync, inflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface DecodedPng {
  width: number;
  height: number;
  /** RGBA8，长度 = width*height*4 */
  rgba: Uint8Array;
}

function readU32(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function decodePng(input: Uint8Array): DecodedPng {
  for (let i = 0; i < 8; i += 1) {
    if (input[i] !== SIGNATURE[i]) throw new Error('not a PNG file');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];

  while (off + 8 <= input.length) {
    const length = readU32(input, off);
    const type = String.fromCharCode(input[off + 4], input[off + 5], input[off + 6], input[off + 7]);
    const data = input.subarray(off + 8, off + 8 + length);
    off += 12 + length;
    if (type === 'IHDR') {
      width = readU32(data, 0);
      height = readU32(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (!width || !height) throw new Error('PNG missing IHDR');
  if (interlace !== 0) throw new Error('interlaced PNG is not supported');

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) throw new Error(`unsupported PNG color type ${colorType}`);
  const allowedBitDepths = colorType === 0 ? [1, 2, 4, 8, 16] : colorType === 3 ? [1, 2, 4, 8] : [8, 16];
  if (!allowedBitDepths.includes(bitDepth)) {
    throw new Error(`invalid PNG bit depth ${bitDepth} for color type ${colorType}`);
  }
  if (bitDepth === 16) throw new Error(`unsupported PNG bit depth ${bitDepth}`);
  if (colorType === 3 && !palette) throw new Error('palette PNG missing PLTE');

  const bitsPerPixel = channels * bitDepth;
  // PNG 过滤器的 bpp 是完整像素的字节数；sub-byte 像素按规范向上取整为 1。
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const raw = inflateSync(Buffer.concat(idat));
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  if (raw.length < height * (1 + stride)) throw new Error('PNG image data is truncated');
  const out = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[src];
    src += 1;
    const rowStart = y * stride;
    if (filter === 0) {
      // 我们导出的瓦片全部是 filter 0：整行拷贝，无需逐字节走过滤分支。
      out.set(raw.subarray(src, src + stride), rowStart);
      src += stride;
      continue;
    }
    for (let i = 0; i < stride; i += 1) {
      const x = raw[src + i];
      const a = i >= bpp ? out[rowStart + i - bpp] : 0;
      const b = y > 0 ? out[rowStart - stride + i] : 0;
      const c = y > 0 && i >= bpp ? out[rowStart - stride + i - bpp] : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = x;
          break;
        case 1:
          value = x + a;
          break;
        case 2:
          value = x + b;
          break;
        case 3:
          value = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          value = x + pred;
          break;
        }
        default:
          throw new Error(`unsupported PNG filter ${filter}`);
      }
      out[rowStart + i] = value & 0xff;
    }
    src += stride;
  }
  // 8-bit RGBA 反过滤后的字节就是最终 RGBA，无需再逐像素复制。
  if (colorType === 6 && bitDepth === 8) return { width, height, rgba: out };

  const rgba = new Uint8Array(width * height * 4);
  const sampleMask = (1 << bitDepth) - 1;
  // 读取同一行内的第 x 个采样值（灰度/调色板均为单通道），高位在左。
  const readSample = (rowStart: number, x: number): number => {
    if (bitDepth === 8) return out[rowStart + x];
    const bitOffset = x * bitDepth;
    const byte = out[rowStart + (bitOffset >> 3)];
    return (byte >> (8 - bitDepth - (bitOffset & 7))) & sampleMask;
  };
  const paletteSize = palette ? Math.floor(palette.length / 3) : 0;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      let r: number;
      let g: number;
      let b: number;
      let a = 255;
      if (colorType === 6) {
        const p = rowStart + x * 4;
        r = out[p];
        g = out[p + 1];
        b = out[p + 2];
        a = out[p + 3];
      } else if (colorType === 2) {
        const p = rowStart + x * 3;
        r = out[p];
        g = out[p + 1];
        b = out[p + 2];
      } else if (colorType === 4) {
        const p = rowStart + x * 2;
        r = out[p];
        g = r;
        b = r;
        a = out[p + 1];
      } else if (colorType === 0) {
        // sub-byte 灰度采样按位深线性扩展到 0..255。
        r = bitDepth === 8 ? out[rowStart + x] : Math.round((readSample(rowStart, x) * 255) / sampleMask);
        g = r;
        b = r;
      } else {
        const pal = palette as Uint8Array;
        const index = readSample(rowStart, x);
        if (index >= paletteSize) throw new Error(`PNG palette index ${index} out of range`);
        r = pal[index * 3];
        g = pal[index * 3 + 1];
        b = pal[index * 3 + 2];
        if (trns && index < trns.length) a = trns[index];
      }
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = a;
    }
  }
  return { width, height, rgba };
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  out.writeUInt32BE(crc32(crcInput), 8 + data.length);
  return out;
}

/** 编码 RGBA8 PNG（filter 0，压缩级别 9） */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  if (rgba.length !== width * height * 4) throw new Error('rgba length mismatch');
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from(SIGNATURE),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 解码为二值 alpha mask（>0 视为覆盖）；长度 = width*height，元素 0/1 */
export function alphaMaskFromPng(input: Uint8Array): {
  width: number;
  height: number;
  mask: Uint8Array;
} {
  const { width, height, rgba } = decodePng(input);
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i += 1) mask[i] = rgba[i * 4 + 3] > 0 ? 1 : 0;
  return { width, height, mask };
}
