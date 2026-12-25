/**
 * 最小 ZIP 写入器（deflate，无第三方依赖）。
 * 仅支持写入；用于生成 Drone Scanner 离线包（manifest + 瓦片）。
 */
import { deflateRawSync } from 'node:zlib';
import { crc32 } from './png.ts';

interface ZipEntry {
  name: string;
  data: Uint8Array;
  crc: number;
  compressed: Buffer;
  offset: number;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() / 2) & 0x1f);
  const day = ((date.getFullYear() - 1980) & 0x7f) << 9 | ((date.getMonth() + 1) & 0x0f) << 5 | (date.getDate() & 0x1f);
  return { time, date: day };
}

export class ZipWriter {
  private readonly entries: ZipEntry[] = [];
  private readonly chunks: Buffer[] = [];
  private offset = 0;

  add(name: string, data: Uint8Array): void {
    if (name.startsWith('/') || name.includes('..')) {
      throw new Error(`unsafe zip entry name: ${name}`);
    }
    const compressed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const entry: ZipEntry = { name, data, crc, compressed, offset: this.offset };
    this.entries.push(entry);

    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(8, 8); // deflate
    const { time, date } = dosDateTime(new Date());
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    this.chunks.push(local, compressed);
    this.offset += local.length + compressed.length;
  }

  finish(): Buffer {
    const central: Buffer[] = [];
    let centralSize = 0;
    for (const entry of this.entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const header = Buffer.alloc(46 + nameBuf.length);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(8, 10);
      const { time, date } = dosDateTime(new Date());
      header.writeUInt16LE(time, 12);
      header.writeUInt16LE(date, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.compressed.length, 20);
      header.writeUInt32LE(entry.data.length, 24);
      header.writeUInt16LE(nameBuf.length, 28);
      header.writeUInt16LE(0, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(0, 38);
      header.writeUInt32LE(entry.offset, 42);
      nameBuf.copy(header, 46);
      central.push(header);
      centralSize += header.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(this.offset, 16);
    end.writeUInt16LE(0, 20);
    return Buffer.concat([...this.chunks, ...central, end]);
  }
}
