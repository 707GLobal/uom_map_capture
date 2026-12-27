import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  tileToLngLatBBox,
  tileToMercBBox,
  MERCATOR_EXTENT,
  lngLatToTile,
  xyzToTmsY,
  tmsYToXyz,
  tileRangeForBBox,
} from '../src/core/bbox.ts';
import { buildWmsPath } from '../src/fetch/wms.ts';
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
import { bitmapToRects, countCells, vectorizeMaskToGridRoots } from '../src/core/vectorize.ts';
import { createDemoWorkspace, ringRects } from '../src/core/demo.ts';
import { openWorkspace, inspectWorkspace } from '../src/core/workspace.ts';
import { exportDronePack } from '../src/export/drone-pack.ts';
import { exportMbtiles } from '../src/export/mbtiles.ts';
import { encodePackedPng } from './helpers/png-fixtures.ts';

test('tile bbox 与 TMS 换算', () => {
  const z0 = tileToLngLatBBox(0, 0, 0);
  assert.equal(z0.minLng, -180);
  assert.equal(z0.maxLng, 180);
  assert.ok(Math.abs(z0.maxLat - 85.0511) < 0.001);
  const world = tileToMercBBox(0, 0, 0);
  assert.ok(Math.abs(world.minx + MERCATOR_EXTENT) < 1e-6);
  assert.ok(Math.abs(world.maxx - MERCATOR_EXTENT) < 1e-6);
  assert.ok(Math.abs(world.miny + MERCATOR_EXTENT) < 1e-6);
  assert.ok(Math.abs(world.maxy - MERCATOR_EXTENT) < 1e-6);
  const merc = tileToMercBBox(1, 0, 0);
  assert.ok(Math.abs(merc.minx + MERCATOR_EXTENT) < 1e-6);
  assert.ok(Math.abs(merc.miny) < 1e-6);
  assert.ok(Math.abs(merc.maxx) < 1e-6);
  assert.ok(Math.abs(merc.maxy - MERCATOR_EXTENT) < 1e-6);
  assert.equal(xyzToTmsY(2, 0), 3);
  assert.equal(tmsYToXyz(2, 3), 0);
});

test('EPSG:3857 瓦片 bbox 是米制、y 向北递增、相邻瓦片无缝', () => {
  const root = tileToMercBBox(9, 417, 209);
  assert.ok(Math.abs(root.minx - 12601714.231207296) < 0.01);
  assert.ok(Math.abs(root.miny - 3600489.7803449426) < 0.01);
  assert.ok(Math.abs(root.maxx - 12679985.748171318) < 0.01);
  assert.ok(Math.abs(root.maxy - 3678761.297308963) < 0.01);
  assert.ok(root.maxx > root.minx && root.maxy > root.miny);

  const east = tileToMercBBox(9, 418, 209);
  const south = tileToMercBBox(9, 417, 210);
  assert.ok(Math.abs(root.maxx - east.minx) < 1e-6);
  assert.ok(Math.abs(root.miny - south.maxy) < 1e-6);
  assert.ok(east.maxx > east.minx && south.maxy > south.miny);

  const url = new URL(`https://uom.invalid${buildWmsPath(9, 417, 209, 1024, 'test-token', ['120000'])}`);
  assert.equal(url.searchParams.get('srs'), 'EPSG:3857');
  assert.equal(url.searchParams.get('width'), '1024');
  const bbox = (url.searchParams.get('bbox') ?? '').split(',').map(Number);
  assert.equal(bbox.length, 4);
  for (const value of bbox) {
    assert.ok(Number.isFinite(value));
    assert.ok(Math.abs(value) <= MERCATOR_EXTENT + 1e-6, `bbox 超出 EPSG:3857 范围：${value}`);
  }
  assert.deepEqual(bbox, [root.minx, root.miny, root.maxx, root.maxy]);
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

test('PNG 1-bit 调色板空白图（UOM WMS 空图层）可解码为空 mask', () => {
  const size = 1024;
  const png = encodePackedPng({
    width: size,
    height: size,
    bitDepth: 1,
    colorType: 3,
    palette: [
      [0, 0, 0],
      [255, 255, 255],
    ],
    alpha: [0, 0],
    pixels: new Uint8Array(size * size),
  });
  const decoded = decodePng(png);
  assert.equal(decoded.width, size);
  assert.equal(decoded.height, size);
  assert.equal(decoded.rgba.some((value) => value !== 0), false, '全透明 PNG 解出的 RGBA 应全为 0');
  const mask = alphaMaskFromPng(png);
  assert.equal(mask.mask.some((value) => value !== 0), false, '全透明 PNG 的 mask 应全为 0');
});

test('PNG 1/2/4-bit 调色板索引解包、tRNS 与全部 5 种行过滤', () => {
  const cases = [
    { bitDepth: 1 as const, colorCount: 2, width: 10, height: 3 },
    { bitDepth: 2 as const, colorCount: 4, width: 5, height: 3 },
    { bitDepth: 4 as const, colorCount: 16, width: 5, height: 3 },
  ];
  for (const { bitDepth, colorCount, width, height } of cases) {
    const palette = Array.from({ length: colorCount }, (_, i): [number, number, number] => [
      (i * 17 + 3) % 256,
      (i * 35 + 7) % 256,
      (i * 53 + 11) % 256,
    ]);
    const alpha = palette.map((_, i) => (i % 3 === 0 ? 0 : (i * 37 + 5) % 256));
    const pixels = Uint8Array.from({ length: width * height }, (_, i) => (i * 7 + (i >> 2) * 3) % colorCount);
    for (const filter of [0, 1, 2, 3, 4] as const) {
      const png = encodePackedPng({ width, height, bitDepth, colorType: 3, palette, alpha, pixels, filter });
      const decoded = decodePng(png);
      assert.equal(decoded.width, width);
      assert.equal(decoded.height, height);
      for (let i = 0; i < pixels.length; i += 1) {
        const index = pixels[i];
        const expected = [...palette[index], alpha[index]];
        assert.deepEqual(
          Array.from(decoded.rgba.subarray(i * 4, i * 4 + 4)),
          expected,
          `bitDepth=${bitDepth} filter=${filter} pixel=${i}`,
        );
      }
    }
  }
  const outOfRange = encodePackedPng({
    width: 1,
    height: 1,
    bitDepth: 2,
    colorType: 3,
    palette: [[0, 0, 0]],
    pixels: Uint8Array.from([2]),
  });
  assert.throws(() => decodePng(outOfRange), /palette index 2 out of range/);
});

test('PNG 1/2/4-bit 灰度采样扩展到 8-bit', () => {
  for (const bitDepth of [1, 2, 4] as const) {
    const width = 9;
    const height = 2;
    const maxSample = (1 << bitDepth) - 1;
    const pixels = Uint8Array.from({ length: width * height }, (_, i) => i % (maxSample + 1));
    const png = encodePackedPng({ width, height, bitDepth, colorType: 0, pixels, filter: 4 });
    const decoded = decodePng(png);
    for (let i = 0; i < pixels.length; i += 1) {
      const expected = Math.round((pixels[i] * 255) / maxSample);
      assert.deepEqual(Array.from(decoded.rgba.subarray(i * 4, i * 4 + 4)), [expected, expected, expected, 255]);
    }
  }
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

test('mask 矢量化：整块覆盖按真实经纬度跨多个等经纬网格 root（不再把 z9 tileY 当 grid rootY）', () => {
  const size = 1024;
  const mask = new Uint8Array(size * size).fill(1);
  const patches = vectorizeMaskToGridRoots({ size, mask, z: 9, x: 417, y: 209 });
  assert.deepEqual(patches.map((p) => p.rootY), [166, 167, 168]);
  assert.ok(patches.every((p) => p.rootX === 417));
  const tileBox = tileToLngLatBBox(9, 417, 209);
  const rows =
    Math.floor((90 - tileBox.minLat) / LAT_STEP) - Math.floor((90 - tileBox.maxLat) / LAT_STEP) + 1;
  assert.ok(Math.abs(rows - 879) <= 1, `tile rows=${rows}`);
  assert.equal(patches.reduce((sum, p) => sum + p.cellCount, 0), rows * 512);
  for (const patch of patches) {
    assert.equal(patch.cellCount, countCells(patch.rects));
    assert.ok(patch.rects.length >= 1);
  }
  const top = patches[0];
  assert.equal(top.rects.length, 1);
  assert.deepEqual(top.rects[0], { x0: 0, y0: top.rects[0].y0, x1: 512, y1: 512 });
  const middle = patches[1];
  assert.deepEqual(middle.rects, [{ x0: 0, y0: 0, x1: 512, y1: 512 }]);
});

test('mask 矢量化：单像素落到其真实 WGS 经纬度所在的等经纬格', () => {
  const size = 512;
  const z = 9;
  const tileX = 417;
  const tileY = 209;
  const px = 250;
  const py = 300;
  const mask = new Uint8Array(size * size);
  mask[py * size + px] = 1;
  const patches = vectorizeMaskToGridRoots({ size, mask, z, x: tileX, y: tileY });
  assert.equal(patches.length, 1);
  const totalPx = size * 2 ** z;
  const lng = ((tileX * size + px + 0.5) / totalPx) * 360 - 180;
  const lat =
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * (tileY * size + py + 0.5)) / totalPx))) * 180) / Math.PI;
  const gridX = Math.floor((lng + 180) / GRID_STEP);
  const gridY = Math.floor((90 - lat) / LAT_STEP);
  const rootX = Math.floor(gridX / 512);
  const rootY = Math.floor(gridY / 512);
  const localX = gridX - rootX * 512;
  const localY = gridY - rootY * 512;
  const patch = patches[0];
  assert.equal(patch.rootX, rootX);
  assert.equal(patch.rootY, rootY);
  assert.ok(rootY !== tileY, '网格根行号应与 z9 tile 行号不同');
  const bitmap = new Uint8Array(512 * 512);
  for (const rect of patch.rects) {
    for (let y = rect.y0; y < rect.y1; y += 1) {
      for (let x = rect.x0; x < rect.x1; x += 1) bitmap[y * 512 + x] = 1;
    }
  }
  assert.equal(bitmap[localY * 512 + localX], 1);
  assert.equal(patch.cellCount, bitmap.reduce((sum, value) => sum + value, 0));
  const roundTrip = bitmapToRects(bitmap);
  assert.equal(countCells(roundTrip), patch.cellCount);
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
