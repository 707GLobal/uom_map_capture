/**
 * 把 WMS z9 supertile 的透明掩膜转成工作文件用的 2^18 等经纬网格矩形。
 *
 * 关键坐标系（这里曾是真实抓取的位置 bug）：
 *  - WMS 瓦片是 Web Mercator：x 与经度线性相关，但 y 与纬度非线性（等 Mercator 像素）；
 *  - 工作文件的 `grid_roots` 是等经纬网格：经度/纬度各自线性分成 2^18 格，每 512×512 格
 *    是一个存储 root，root 坐标 = `floor(gridX / 512)` / `floor(gridY / 512)`；
 *  - 二者只在 x 方向恰好对齐（z9 瓦片宽度正好是 512 个 GRID_STEP）；y 方向的 z9 tile 行号
 *    不能当作 grid root 行号（武汉 z9 tileY=209，等经纬网格块行号约 166–171）。
 *  - 因此必须把每个 mask 像素按其 WGS84 经纬度落到对应等经纬格，再按格 root 聚合矩形；
 *    一个 WMS tile 的数据可能跨 2–3 个 grid root（相邻 tile 也可能共享一个 grid root）。
 */
import { GRID_SIZE, GRID_STEP, LAT_STEP, type GridRect } from './geo.ts';

export const ROOT_ZOOM = 9;
export const ROOT_CELLS = GRID_SIZE / 2 ** ROOT_ZOOM;
/** 2 = z9 WMS 掩膜按真实经纬度落入等经纬网格（修复旧版把 tileY 当 grid rootY 的错位）。 */
export const GRID_VERSION = '2';
export const GRID_VERSION_METADATA_KEY = 'uomcap:grid_version';

export interface MaskInput {
  /** 边长（方形 supertile，如 512 / 1024 / 2048） */
  size: number;
  /** 二值 mask：长度 size*size，0 透明 / 非 0 覆盖 */
  mask: Uint8Array;
}

export interface TileMaskInput extends MaskInput {
  /** WMS/XYZ 瓦片级别与编号 */
  z: number;
  x: number;
  y: number;
}

export interface GridRootPatch {
  /** 2^18 等经纬网格块的行列号（不是 z9 XYZ tile 的 y） */
  rootX: number;
  rootY: number;
  /** root 本地坐标的矩形（相对该 512×512 网格块） */
  rects: GridRect[];
  cellCount: number;
  /** 512×512 位图（按行优先），用于与相邻 WMS tile 已有几何合并 */
  bitmap: Uint8Array;
}

const MASK_ROW_CELLS = ROOT_CELLS;
const WEB_MERCATOR_MAX_LAT = 85.0511287798066;

/** 已覆盖的网格格数 */
export function countCells(rects: readonly GridRect[]): number {
  return rects.reduce((sum, rect) => sum + (rect.x1 - rect.x0) * (rect.y1 - rect.y0), 0);
}

/** 512×512 位图 → 合并后的矩形（行内连续 + 跨行同区间） */
export function bitmapToRects(bitmap: Uint8Array, size: number = ROOT_CELLS): GridRect[] {
  if (bitmap.length !== size * size) throw new Error('bitmap size mismatch');
  const rects: GridRect[] = [];
  let active = new Map<string, { x0: number; x1: number; startY: number }>();
  for (let y = 0; y < size; y += 1) {
    const next = new Map<string, { x0: number; x1: number; startY: number }>();
    let x = 0;
    while (x < size) {
      if (!bitmap[y * size + x]) {
        x += 1;
        continue;
      }
      const x0 = x;
      while (x + 1 < size && bitmap[y * size + x + 1]) x += 1;
      const x1 = x + 1;
      const key = `${x0}:${x1}`;
      const carried = active.get(key);
      next.set(key, { x0, x1, startY: carried ? carried.startY : y });
      x += 1;
    }
    for (const [key, run] of active) {
      if (!next.has(key)) rects.push({ x0: run.x0, y0: run.startY, x1: run.x1, y1: y });
    }
    active = next;
  }
  for (const run of active.values()) {
    rects.push({ x0: run.x0, y0: run.startY, x1: run.x1, y1: size });
  }
  return rects;
}

/** 把一组 root 本地矩形写入 512×512 位图（可叠加到已有位图）。 */
export function paintRects(rects: readonly GridRect[], bitmap: Uint8Array = new Uint8Array(ROOT_CELLS * ROOT_CELLS)): Uint8Array {
  for (const rect of rects) {
    const y0 = Math.max(0, rect.y0);
    const y1 = Math.min(ROOT_CELLS, rect.y1);
    const x0 = Math.max(0, rect.x0);
    const x1 = Math.min(ROOT_CELLS, rect.x1);
    if (x0 >= x1) continue;
    for (let y = y0; y < y1; y += 1) bitmap.fill(1, y * ROOT_CELLS + x0, y * ROOT_CELLS + x1);
  }
  return bitmap;
}

function latAtMercatorPixelY(globalPixelY: number, totalPixels: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * globalPixelY) / totalPixels))) * 180) / Math.PI;
}

function mercatorPixelYAtLat(lat: number, totalPixels: number): number {
  const clamped = Math.max(-WEB_MERCATOR_MAX_LAT, Math.min(WEB_MERCATOR_MAX_LAT, lat));
  const rad = (clamped * Math.PI) / 180;
  return (totalPixels * (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI)) / 2;
}

/**
 * 把 z/x/y 瓦片的 size×size mask 转成若干等经纬网格 root 的矩形。
 *
 * 每个网格行按真实纬度范围找到与之重叠的 mask 像素行；列方向 z9 瓦片宽度与 512 个
 * GRID_STEP 对齐，只需按比例把像素列分到 512 个本地列。任一命中的 mask 像素即覆盖该格。
 */
export function vectorizeMaskToGridRoots(input: TileMaskInput): GridRootPatch[] {
  const { size, mask, z, x, y } = input;
  if (z !== ROOT_ZOOM) throw new Error(`expected z${ROOT_ZOOM} supertile, got z${z}`);
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) {
    throw new Error(`invalid tile coordinates ${z}/${x}/${y}`);
  }
  if (mask.length !== size * size) throw new Error('mask size mismatch');

  const totalPixels = size * 2 ** z;
  const tileTopPixelY = y * size;
  const tileLeftPixelX = x * size;

  // 每一 mask 像素行 → 512 个本地列中哪些列至少命中一个像素。
  const rowHits = new Uint8Array(size * MASK_ROW_CELLS);
  for (let py = 0; py < size; py += 1) {
    const maskRow = py * size;
    const hitRow = py * MASK_ROW_CELLS;
    for (let c = 0; c < MASK_ROW_CELLS; c += 1) {
      const px0 = Math.floor((c * size) / MASK_ROW_CELLS);
      const px1 = Math.max(px0 + 1, Math.ceil(((c + 1) * size) / MASK_ROW_CELLS));
      for (let px = px0; px < px1 && px < size; px += 1) {
        if (mask[maskRow + px]) {
          rowHits[hitRow + c] = 1;
          break;
        }
      }
    }
  }

  // 瓦片覆盖的等经纬网格行范围（含首尾）。
  const northLat = latAtMercatorPixelY(tileTopPixelY, totalPixels);
  const southLat = latAtMercatorPixelY(tileTopPixelY + size, totalPixels);
  const firstGridY = Math.max(0, Math.floor((90 - northLat) / LAT_STEP));
  const lastGridY = Math.min(GRID_SIZE - 1, Math.floor((90 - southLat) / LAT_STEP));

  // z9 瓦片宽度正好 512 个 GRID_STEP，列方向与 2^18 等经纬网格列对齐。
  const tileGridX0 = Math.round((((tileLeftPixelX / totalPixels) * 360 - 180) + 180) / GRID_STEP);
  const tileGridX1 = Math.round(((((tileLeftPixelX + size) / totalPixels) * 360 - 180) + 180) / GRID_STEP);
  const gridColumns = tileGridX1 - tileGridX0;
  if (gridColumns !== MASK_ROW_CELLS) throw new Error(`unexpected grid columns ${gridColumns}`);

  const blocks = new Map<string, { rootX: number; rootY: number; bitmap: Uint8Array }>();
  for (let gridY = firstGridY; gridY <= lastGridY; gridY += 1) {
    // 该网格行的纬度范围（北→南）映射到 Mercator 像素 y 范围，再换算成 mask 局部行。
    const north = 90 - gridY * LAT_STEP;
    const south = 90 - (gridY + 1) * LAT_STEP;
    const topY = mercatorPixelYAtLat(north, totalPixels) - tileTopPixelY;
    const bottomY = mercatorPixelYAtLat(south, totalPixels) - tileTopPixelY;
    // 像素行与网格行有重叠即视为候选；浮点边界误差向内收 tiny epsilon。
    const firstRow = Math.max(0, Math.floor(topY + 1e-9));
    const lastRow = Math.min(size - 1, Math.ceil(bottomY - 1e-9) - 1);
    if (firstRow > lastRow) continue;

    const rootY = Math.floor(gridY / ROOT_CELLS);
    const localY = gridY - rootY * ROOT_CELLS;
    for (let c = 0; c < gridColumns; c += 1) {
      let hit = false;
      for (let py = firstRow; py <= lastRow; py += 1) {
        if (rowHits[py * MASK_ROW_CELLS + c]) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
      const gridX = tileGridX0 + c;
      const rootX = Math.floor(gridX / ROOT_CELLS);
      const localX = gridX - rootX * ROOT_CELLS;
      const key = `${rootX}/${rootY}`;
      let block = blocks.get(key);
      if (!block) {
        block = { rootX, rootY, bitmap: new Uint8Array(ROOT_CELLS * ROOT_CELLS) };
        blocks.set(key, block);
      }
      block.bitmap[localY * ROOT_CELLS + localX] = 1;
    }
  }

  const patches: GridRootPatch[] = [];
  for (const block of blocks.values()) {
    const rects = bitmapToRects(block.bitmap);
    if (!rects.length) continue;
    patches.push({
      rootX: block.rootX,
      rootY: block.rootY,
      rects,
      cellCount: countCells(rects),
      bitmap: block.bitmap,
    });
  }
  patches.sort((a, b) => a.rootY - b.rootY || a.rootX - b.rootX);
  return patches;
}
