/**
 * 测试专用的低比特 PNG 夹具编码器：只生成非隔行、单通道（调色板 / 灰度）的 PNG。
 * 用来模拟 UOM WMS 空图层返回的 1-bit 调色板 PNG，以及 2/4-bit 解包用例。
 */
import { deflateSync } from 'node:zlib';
import { crc32 } from '../../src/core/png.ts';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export interface PackedPngOptions {
  width: number;
  height: number;
  /** 1 / 2 / 4 / 8 位深；低比特时每行高位在左、行尾补 0。 */
  bitDepth: 1 | 2 | 4 | 8;
  /** 3 = 调色板索引；0 = 灰度样本。 */
  colorType: 0 | 3;
  /** 行优先逐像素的调色板索引或灰度采样值。 */
  pixels: ArrayLike<number>;
  /** colorType=3 时必填：每项一个 [r,g,b]。 */
  palette?: [number, number, number][];
  /** 可选 tRNS：调色板模式下按索引给 alpha，缺省项视为 255。 */
  alpha?: number[];
  /** 行过滤类型，默认 0（None）。 */
  filter?: 0 | 1 | 2 | 3 | 4;
}

export function encodePackedPng(options: PackedPngOptions): Buffer {
  const { width, height, bitDepth, colorType, pixels, palette, alpha } = options;
  const filter = options.filter ?? 0;
  if (colorType === 3 && !palette) throw new Error('palette PNG fixture requires palette');
  if (pixels.length !== width * height) throw new Error('pixel count mismatch');
  const stride = Math.ceil((width * bitDepth) / 8);
  const rows: Buffer[] = [];
  const maxValue = (1 << bitDepth) - 1;
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(stride);
    for (let x = 0; x < width; x += 1) {
      const value = pixels[y * width + x];
      if (!Number.isInteger(value) || value < 0 || value > maxValue) throw new Error(`sample ${value} out of range`);
      const bitOffset = x * bitDepth;
      row[bitOffset >> 3] |= value << (8 - bitDepth - (bitOffset & 7));
    }
    rows.push(row);
  }
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const outStart = y * (stride + 1);
    raw[outStart] = filter;
    const row = rows[y];
    const previous = y > 0 ? rows[y - 1] : Buffer.alloc(stride);
    for (let i = 0; i < stride; i += 1) {
      const a = i > 0 ? row[i - 1] : 0;
      const b = previous[i];
      const c = i > 0 ? previous[i - 1] : 0;
      let predicted = 0;
      if (filter === 1) predicted = a;
      else if (filter === 2) predicted = b;
      else if (filter === 3) predicted = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      raw[outStart + 1 + i] = (row[i] - predicted) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [SIGNATURE, chunk('IHDR', ihdr)];
  if (colorType === 3) {
    const plte = Buffer.alloc((palette as [number, number, number][]).length * 3);
    for (const [index, color] of (palette as [number, number, number][]).entries()) {
      plte[index * 3] = color[0];
      plte[index * 3 + 1] = color[1];
      plte[index * 3 + 2] = color[2];
    }
    parts.push(chunk('PLTE', plte));
  }
  if (colorType === 3 && alpha) parts.push(chunk('tRNS', Buffer.from(alpha)));
  parts.push(chunk('IDAT', deflateSync(raw, { level: 9 })));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
