/**
 * 从 z12 supertile 的 alpha mask 矢量化出 2^18 等经纬网格矩形（root 本地坐标）。
 *
 * 与参考实现同一几何模型：每个 2^18 单元格，只要其覆盖的 mask 像素中有任意不透明像素，
 * 该单元格就算被覆盖；随后按行合并成矩形，减少存储与栅格化开销。
 */
import { GRID_SIZE } from './geo.ts';
import type { GridRect } from './geo.ts';

export const ROOT_ZOOM = 9;
export const SOURCE_ZOOM = 12;
/** 每个 z9 root 覆盖的 2^18 单元格数（512×512） */
export const ROOT_CELLS = GRID_SIZE / 2 ** ROOT_ZOOM;

export interface MaskInput {
  /** 边长（方形 supertile，如 512 / 1024 / 2048） */
  size: number;
  /** 二值 mask：长度 size*size，0 透明 / 非 0 覆盖 */
  mask: Uint8Array;
}

/**
 * 将 root bbox 内的 mask 转成 root 本地网格矩形。
 * 返回矩形坐标范围为 [0, ROOT_CELLS]，外接半开区间。
 */
export function vectorizeMaskToRootRects(input: MaskInput): GridRect[] {
  const { size, mask } = input;
  if (mask.length !== size * size) throw new Error('mask size mismatch');
  const pixelsPerCell = size / ROOT_CELLS;

  // 每一行先求 512 个单元格的开关状态
  const onRows: Uint8Array[] = [];
  for (let cellY = 0; cellY < ROOT_CELLS; cellY += 1) {
    const py0 = Math.floor(cellY * pixelsPerCell);
    const py1 = Math.max(py0 + 1, Math.ceil((cellY + 1) * pixelsPerCell));
    const row = new Uint8Array(ROOT_CELLS);
    for (let cellX = 0; cellX < ROOT_CELLS; cellX += 1) {
      const px0 = Math.floor(cellX * pixelsPerCell);
      const px1 = Math.max(px0 + 1, Math.ceil((cellX + 1) * pixelsPerCell));
      let hit = 0;
      for (let py = py0; py < py1 && !hit; py += 1) {
        const base = py * size;
        for (let px = px0; px < px1; px += 1) {
          if (mask[base + px]) {
            hit = 1;
            break;
          }
        }
      }
      row[cellX] = hit;
    }
    onRows.push(row);
  }

  // 行内合并连续单元格；相同区间跨行延续时合并为一个矩形
  const rects: GridRect[] = [];
  let active = new Map<string, { x0: number; x1: number; startY: number }>();
  for (let y = 0; y < ROOT_CELLS; y += 1) {
    const row = onRows[y];
    const next = new Map<string, { x0: number; x1: number; startY: number }>();
    for (let x = 0; x < ROOT_CELLS; x += 1) {
      if (!row[x]) continue;
      const x0 = x;
      while (x + 1 < ROOT_CELLS && row[x + 1]) x += 1;
      const x1 = x + 1;
      const key = `${x0}:${x1}`;
      const carried = active.get(key);
      next.set(key, { x0, x1, startY: carried ? carried.startY : y });
    }
    for (const [key, run] of active) {
      if (!next.has(key)) {
        rects.push({ x0: run.x0, y0: run.startY, x1: run.x1, y1: y });
      }
    }
    active = next;
  }
  for (const run of active.values()) {
    rects.push({ x0: run.x0, y0: run.startY, x1: run.x1, y1: ROOT_CELLS });
  }

  return rects.filter((r) => r.x0 < r.x1 && r.y0 < r.y1);
}

/** 统计矩形覆盖的单元格数（用于 inspect / 质量指标） */
export function countCells(rects: readonly GridRect[]): number {
  return rects.reduce((sum, rect) => sum + (rect.x1 - rect.x0) * (rect.y1 - rect.y0), 0);
}
