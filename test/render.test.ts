import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoWorkspace } from '../src/core/demo.ts';
import { listGridRoots, openWorkspace } from '../src/core/workspace.ts';
import { GridRenderer, TILE_SIZE } from '../src/render/grid-renderer.ts';
import { StyledTileRenderer, type TileColor } from '../src/render/styled-tile.ts';
import { encodePng } from '../src/core/png.ts';
import {
  decodeRootRects,
  gcj02ToWgs84,
  pointInRects,
  wgs84ToGcj02,
  type GridRect,
  type LngLat,
} from '../src/core/geo.ts';
import { lngLatToTile } from '../src/core/bbox.ts';

const FILL: TileColor = { r: 0x93, g: 0xf4, b: 0xf1, a: 0x73 };
const STROKE: TileColor = { r: 0x3f, g: 0xa3, b: 0xb0, a: 0xff };

/** 优化前的逐子像素精确逆变换参考实现，用于保证优化不改变瓦片内容。 */
function referenceTile(renderer: GridRenderer, z: number, x: number, y: number): Buffer | null {
  const tile = TILE_SIZE;
  const coverage = new Float32Array(tile * tile);
  let any = false;
  for (let py = 0; py < tile; py += 1) {
    for (let px = 0; px < tile; px += 1) {
      let hits = 0;
      for (let sy = 0; sy < 2; sy += 1) {
        for (let sx = 0; sx < 2; sx += 1) {
          const gx = x * tile + px + (sx + 0.5) / 2;
          const gy = y * tile + py + (sy + 0.5) / 2;
          const n = 2 ** z;
          const lng = (gx / (n * tile)) * 360 - 180;
          const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / (n * tile)))) * 180) / Math.PI;
          const wgs = gcj02ToWgs84(lng, lat);
          if (renderer.covers(wgs.lng, wgs.lat)) hits += 1;
        }
      }
      if (hits) {
        any = true;
        coverage[py * tile + px] = hits / 4;
      }
    }
  }
  if (!any) return null;
  const rgba = new Uint8Array(tile * tile * 4);
  for (let py = 0; py < tile; py += 1) {
    for (let px = 0; px < tile; px += 1) {
      const cov = coverage[py * tile + px];
      if (!cov) continue;
      const edge =
        px === 0 ||
        py === 0 ||
        px === tile - 1 ||
        py === tile - 1 ||
        coverage[py * tile + px - 1] === 0 ||
        coverage[py * tile + px + 1] === 0 ||
        coverage[(py - 1) * tile + px] === 0 ||
        coverage[(py + 1) * tile + px] === 0;
      const color = edge || cov < 0.999 ? STROKE : FILL;
      const i = (py * tile + px) * 4;
      rgba[i] = color.r;
      rgba[i + 1] = color.g;
      rgba[i + 2] = color.b;
      rgba[i + 3] = edge || cov < 0.999 ? color.a : Math.round(color.a * cov);
    }
  }
  return encodePng(tile, tile, rgba);
}

test('GridRenderer.covers 位图查询与矩形逐项判断一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-render-bits-'));
  try {
    const path = join(dir, 'demo.uomcap');
    const demo = createDemoWorkspace(path);
    const db = openWorkspace(path);
    try {
      const renderer = new GridRenderer(db);
      const rects: GridRect[] = [];
      for (const row of listGridRoots(db)) {
        for (const rect of decodeRootRects(row.rectangles)) {
          rects.push({
            x0: rect.x0 + row.rootX * 512,
            y0: rect.y0 + row.rootY * 512,
            x1: rect.x1 + row.rootX * 512,
            y1: rect.y1 + row.rootY * 512,
          });
        }
      }
      assert.ok(rects.length > 0);
      let seed = 123456789;
      const random = (): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
      const [minLng, minLat, maxLng, maxLat] = demo.bbox;
      let hits = 0;
      for (let i = 0; i < 3000; i += 1) {
        const lng = minLng + (maxLng - minLng) * random();
        const lat = minLat + (maxLat - minLat) * random();
        const expected = pointInRects(rects, lng, lat);
        assert.equal(renderer.covers(lng, lat), expected, `lng=${lng} lat=${lat}`);
        if (expected) hits += 1;
      }
      assert.ok(hits > 0);
      assert.equal(renderer.covers(-200, 0), false);
      assert.equal(renderer.covers(0, 90), false);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('StyledTileRenderer 与逐子像素精确逆变换的参考渲染逐字节一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-render-ref-'));
  try {
    const path = join(dir, 'demo.uomcap');
    createDemoWorkspace(path);
    const db = openWorkspace(path);
    try {
      const renderer = new GridRenderer(db);
      const styled = new StyledTileRenderer(renderer, FILL, STROKE);
      // demo 中心长沙；取上环带内、外边界上的点，确保覆盖非空瓦片与边界像素。
      const probes: LngLat[] = [];
      probes.push(
        wgs84ToGcj02(112.9388, 28.2282 + 0.0165),
        wgs84ToGcj02(112.9388, 28.2282 + 0.022),
        wgs84ToGcj02(112.9388 - 0.03, 28.2282),
      );
      // 覆盖 z<13 的全局子采样路径、z≥13 的中心分类/边界细化路径，以及空白瓦片。
      let compared = 0;
      let nonBlank = 0;
      for (const z of [4, 6, 10, 12, 13, 14, 15]) {
        const chosen = new Set<string>();
        for (const probe of probes) {
          const tile = lngLatToTile(probe.lng, probe.lat, z);
          chosen.add(`${Math.floor(tile.x)}/${Math.floor(tile.y)}`);
        }
        for (const key of chosen) {
          const [x, y] = key.split('/').map(Number);
          const expected = referenceTile(renderer, z, x, y);
          const actual = styled.render(z, x, y);
          compared += 1;
          if (expected) nonBlank += 1;
          if (expected === null) assert.equal(actual, null, `z${z} ${key} 应为空白瓦片`);
          else {
            assert.ok(actual !== null, `z${z} ${key} 不应为空白瓦片`);
            assert.ok(expected.equals(actual), `z${z} ${key} 优化后 PNG 应与参考实现逐字节一致`);
          }
        }
      }
      assert.ok(compared >= 10, `对比瓦片太少：${compared}`);
      assert.ok(nonBlank >= 6, `非空瓦片太少：${nonBlank}`);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
