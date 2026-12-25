import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  tileToLngLatBBox,
  tileToMercBBox,
  lngLatToTile,
  xyzToTmsY,
  tmsYToXyz,
  tileRangeForBBox,
} from '../src/core/bbox.ts';
import {
  gcj02ToWgs84,
  wgs84ToGcj02,
  encodeRootRects,
  decodeRootRects,
  pointInRects,
  latToGridY,
  GRID_STEP,
  LAT_STEP,
} from '../src/core/geo.ts';
import { encodePng, decodePng, alphaMaskFromPng } from '../src/core/png.ts';
import { ZipWriter } from '../src/core/zip.ts';
import { vectorizeMaskToRootRects } from '../src/core/vectorize.ts';
import { createDemoWorkspace, ringRects } from '../src/core/demo.ts';
import { openWorkspace, inspectWorkspace } from '../src/core/workspace.ts';
import { exportDronePack } from '../src/export/drone-pack.ts';
import { exportMbtiles } from '../src/export/mbtiles.ts';

test('tile bbox 与 TMS 换算', () => {
  const z0 = tileToLngLatBBox(0, 0, 0);
  assert.equal(z0.minLng, -180);
  assert.equal(z0.maxLng, 180);
  assert.ok(Math.abs(z0.maxLat - 85.0511) < 0.001);
  const merc = tileToMercBBox(1, 0, 0);
  assert.equal(merc.minx, 0);
  assert.equal(merc.maxx, 512);
  assert.equal(xyzToTmsY(2, 0), 3);
  assert.equal(tmsYToXyz(2, 3), 0);
});

test('经纬度 → 瓦片 → 范围', () => {
  const { x, y } = lngLatToTile(116.391, 39.907, 10);
  assert.ok(x > 842 && x < 844);
  assert.ok(y > 387 && y < 390);
  const range = tileRangeForBBox({ minLng: 116.3, minLat: 39.8, maxLng: 116.5, maxLat: 40.0 }, 10);
  assert.ok(range.maxX >= range.minX && range.maxY >= range.minY);
});

test('GCJ-02 往返精度', () => {
  for (const [lng, lat] of [
    [116.391, 39.907],
    [121.4737, 31.2304],
    [112.9388, 28.2282],
  ]) {
    const gcj = wgs84ToGcj02(lng, lat);
    assert.ok(Math.abs(gcj.lng - lng) > 0.0);
    const back = gcj02ToWgs84(gcj.lng, gcj.lat);
    assert.ok(Math.abs(back.lng - lng) < 1e-6, `lng ${back.lng} vs ${lng}`);
    assert.ok(Math.abs(back.lat - lat) < 1e-6, `lat ${back.lat} vs ${lat}`);
  }
});

test('网格矩形编码往返 & 点查询', () => {
  const rects = [
    { x0: 10, y0: 20, x1: 30, y1: 40 },
    { x0: 50, y0: 60, x1: 51, y1: 61 },
  ];
  const decoded = decodeRootRects(encodeRootRects(rects));
  assert.equal(decoded.length, 2);
  assert.deepEqual(decoded[0], rects[0]);
  const inside = {
    lng: gridLng(rects[0].x0 + 1),
    lat: gridLat(rects[0].y0 + 1),
  };
  assert.equal(pointInRects(rects, inside.lng, inside.lat), true);
  const outside = { lng: gridLng(999), lat: gridLat(999) };
  assert.equal(pointInRects(rects, outside.lng, outside.lat), false);
});

function gridLng(x: number): number {
  return x * GRID_STEP - 180 + GRID_STEP / 2;
}

function gridLat(y: number): number {
  return 90 - y * LAT_STEP - LAT_STEP / 2;
}

test('PNG 编解码与 alpha mask', () => {
  const width = 4;
  const height = 3;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = (i * 7) % 256;
    rgba[i * 4 + 1] = (i * 13) % 256;
    rgba[i * 4 + 2] = (i * 29) % 256;
    rgba[i * 4 + 3] = i % 2 === 0 ? 255 : 0;
  }
  const png = encodePng(width, height, rgba);
  const decoded = decodePng(png);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Array.from(decoded.rgba), Array.from(rgba));
  const mask = alphaMaskFromPng(png);
  assert.equal(mask.mask[0], 1);
  assert.equal(mask.mask[1], 0);
});

test('ZIP 结构与路径安全', () => {
  const zip = new ZipWriter();
  zip.add('manifest.json', Buffer.from('{"schema":1}'));
  zip.add('suitable/1/2/3.png', Buffer.from([1, 2, 3]));
  const buf = zip.finish();
  const text = buf.toString('latin1');
  assert.ok(text.includes('manifest.json'));
  assert.ok(text.includes('suitable/1/2/3.png'));
  assert.throws(() => zip.add('../evil', Buffer.alloc(1)));
});

test('mask 矢量化：整块覆盖产生至少一个矩形', () => {
  const size = 512;
  const mask = new Uint8Array(size * size).fill(1);
  const rects = vectorizeMaskToRootRects({ size, mask });
  assert.ok(rects.length >= 1);
  const area = rects.reduce((sum, r) => sum + (r.x1 - r.x0) * (r.y1 - r.y0), 0);
  assert.ok(area > 512 * 512 * 0.9, `area=${area}`);
});

test('demo 工作文件 → drone-pack / mbtiles 导出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-test-'));
  try {
    const workspace = join(dir, 'demo.uomcap');
    createDemoWorkspace(workspace);
    const summary = inspectWorkspace(workspace);
    assert.equal(summary.state, 'completed');
    assert.equal(summary.gridRoots, 1);
    assert.ok(summary.gridCells > 0);

    const db = openWorkspace(workspace);
    try {
      const packPath = join(dir, 'pack.zip');
      const result = exportDronePack(db, packPath, {
        name: '测试包',
        version: 'test',
        minZoom: 6,
        maxZoom: 9,
      });
      assert.ok(result.tiles > 0);
      const entries = unzip(readFileSync(packPath));
      const manifestEntry = entries.get('manifest.json');
      assert.ok(manifestEntry, 'manifest.json missing');
      const manifest = JSON.parse(manifestEntry!.toString('utf8'));
      assert.equal(manifest.schema, 1);
      assert.equal(manifest.crs, 'GCJ02');
      assert.equal(manifest.tileSize, 256);
      assert.deepEqual(manifest.zooms, [6, 9]);
      assert.equal(manifest.layers[0].id, 'suitable');
      const tileEntries = [...entries.keys()].filter((name) => name.endsWith('.png'));
      assert.equal(tileEntries.length, result.tiles);
      const firstTile = decodePng(entries.get(tileEntries[0])!);
      assert.equal(firstTile.width, 256);
      assert.equal(firstTile.height, 256);

      const mbtilesPath = join(dir, 'pack.mbtiles');
      exportMbtiles(db, mbtilesPath, { maxZoom: 9 });
      assert.ok(readFileSync(mbtilesPath).length > 0);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ring 几何不覆盖中心', () => {
  const rects = ringRects(112.9388, 28.2282, 0.03, 0.022, 0.015, 0.011);
  assert.equal(rects.length, 4);
  const centerLng = 112.9388;
  const centerLat = 28.2282;
  assert.equal(pointInRects(rects, centerLng, centerLat), false);
  assert.equal(pointInRects(rects, centerLng + 0.02, centerLat), true);
  assert.ok(latToGridY(centerLat) > 0);
});

/** 测试用极简 unzip：按本地文件头顺序读取（仅 method 0/8） */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compressedSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    off = dataStart + compressedSize;
  }
  return out;
}
