/**
 * 把 WGS-84 网格几何渲染成 GCJ-02 Web Mercator 的 256×256 样式瓦片。
 *
 * 输出与逐采样点调用 gcj02ToWgs84 的参考实现一致，但避免为每个子像素重复做
 * 多次三角函数迭代：
 *  - 每个瓦片先在 17×17 的粗网格上精确求 GCJ→WGS 逆变换，再用双线性插值得到
 *    其余采样点的 WGS 坐标（偏移量很小，误差约 1e-9°）；
 *  - 靠近 2^18 网格单元边界的采样点回退到精确逆变换，避免插值误差改变单元归属；
 *  - z≥13 时先按像素中心分类：离单元边界足够远的像素其 2×2 子采样必然同属一个
 *    单元（4 命中或 0 命中），只有边界像素才逐个计算 4 个子采样；
 *  - 点覆盖查询使用 GridRenderer 的位图，O(1)。
 */
import { encodePng } from '../core/png.ts';
import { gcj02ToWgs84, GRID_STEP, LAT_STEP } from '../core/geo.ts';
import { TILE_SIZE, type GridRenderer } from './grid-renderer.ts';

export interface TileColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const TILE = TILE_SIZE; // 256
const SS = 2; // 2×2 超采样
const SUB = TILE * SS; // 512
const FIELD_STEP = 32; // 插值粗网格间距（子像素单位）
const FIELD_COLS = SUB / FIELD_STEP + 1; // 17
const FIELD_SIZE = FIELD_COLS * FIELD_COLS;
const GRID_SCALE = 1 / GRID_STEP;
const LAT_SCALE = 1 / LAT_STEP;
const INV_FIELD_STEP = 1 / FIELD_STEP;

/** 插值粗网格节点（连续子像素坐标 u = i*FIELD_STEP）的插值下标与权重。 */
const SAMPLE_INDEX = new Int32Array(SUB);
const SAMPLE_FRAC = new Float64Array(SUB);
for (let k = 0; k < SUB; k += 1) {
  const u = (k + 0.5) * INV_FIELD_STEP;
  const index = Math.floor(u);
  SAMPLE_INDEX[k] = index;
  SAMPLE_FRAC[k] = u - index;
}

/** 像素中心（连续子像素坐标 u = 2p+1）的插值下标与权重。 */
const CENTER_INDEX = new Int32Array(TILE);
const CENTER_FRAC = new Float64Array(TILE);
for (let p = 0; p < TILE; p += 1) {
  const u = (p * 2 + 1) * INV_FIELD_STEP;
  const index = Math.floor(u);
  CENTER_INDEX[p] = index;
  CENTER_FRAC[p] = u - index;
}

export class StyledTileRenderer {
  private readonly fieldLng = new Float64Array(FIELD_SIZE);
  private readonly fieldLat = new Float64Array(FIELD_SIZE);
  private readonly rowLng = new Float64Array(FIELD_COLS);
  private readonly rowLat = new Float64Array(FIELD_COLS);
  private readonly sampleLat = new Float64Array(SUB);
  private readonly hits = new Uint8Array(TILE * TILE);
  private readonly rgba = new Uint8Array(TILE * TILE * 4);
  private readonly renderer: GridRenderer;
  private readonly fill: TileColor;
  private readonly stroke: TileColor;

  constructor(renderer: GridRenderer, fill: TileColor, stroke: TileColor) {
    this.renderer = renderer;
    this.fill = { ...fill };
    this.stroke = { ...stroke };
  }

  render(z: number, x: number, y: number): Buffer | null {
    const totalPx = 2 ** z * TILE;
    // 精确逆变换在粗网格节点上的取值。
    for (let j = 0; j < FIELD_COLS; j += 1) {
      const gy = y * TILE + (j * FIELD_STEP) / SS;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / totalPx))) * 180) / Math.PI;
      for (let i = 0; i < FIELD_COLS; i += 1) {
        const gx = x * TILE + (i * FIELD_STEP) / SS;
        const lng = (gx / totalPx) * 360 - 180;
        const wgs = gcj02ToWgs84(lng, lat);
        const at = j * FIELD_COLS + i;
        this.fieldLng[at] = wgs.lng;
        this.fieldLat[at] = wgs.lat;
      }
    }
    for (let k = 0; k < SUB; k += 1) {
      const gy = y * TILE + (k + 0.5) / SS;
      this.sampleLat[k] = (Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / totalPx))) * 180) / Math.PI;
    }

    this.hits.fill(0);
    const any = z >= 13 ? this.sampleCenters(z, x, y, totalPx) : this.sampleAll(z, x, y);
    if (!any) return null;

    this.rgba.fill(0);
    const fill = this.fill;
    const stroke = this.stroke;
    const hits = this.hits;
    const rgba = this.rgba;
    for (let py = 0; py < TILE; py += 1) {
      const row = py * TILE;
      for (let px = 0; px < TILE; px += 1) {
        const at = row + px;
        const count = hits[at];
        if (count === 0) continue;
        const edge =
          px === 0 ||
          py === 0 ||
          px === TILE - 1 ||
          py === TILE - 1 ||
          count < 4 ||
          hits[at - 1] === 0 ||
          hits[at + 1] === 0 ||
          hits[at - TILE] === 0 ||
          hits[at + TILE] === 0;
        const color = edge ? stroke : fill;
        const o = at * 4;
        rgba[o] = color.r;
        rgba[o + 1] = color.g;
        rgba[o + 2] = color.b;
        rgba[o + 3] = edge ? color.a : Math.round(color.a * (count / 4));
      }
    }
    return encodePng(TILE, TILE, rgba);
  }

  /** 逐个子采样点插值分类；低 zoom 或边界附近回退到精确逆变换。 */
  private sampleAll(z: number, x: number, y: number): boolean {
    const { fieldLng, fieldLat, rowLng, rowLat, hits, sampleLat, renderer } = this;
    // 插值误差随 zoom 降低按约 4 倍放大；靠近单元边界时用精确值消除误差。
    const errorDeg = 4e-9 * 4 ** (15 - z);
    const bandX = Math.max(2e-5, (errorDeg / GRID_STEP) * 2);
    const bandY = Math.max(2e-5, (errorDeg / LAT_STEP) * 2);
    const totalPx = 2 ** z * TILE;
    let any = false;
    for (let ky = 0; ky < SUB; ky += 1) {
      const j = SAMPLE_INDEX[ky];
      const fy = SAMPLE_FRAC[ky];
      const r0 = j * FIELD_COLS;
      const r1 = r0 + FIELD_COLS;
      for (let c = 0; c < FIELD_COLS; c += 1) {
        rowLng[c] = fieldLng[r0 + c] + (fieldLng[r1 + c] - fieldLng[r0 + c]) * fy;
        rowLat[c] = fieldLat[r0 + c] + (fieldLat[r1 + c] - fieldLat[r0 + c]) * fy;
      }
      const targetRow = (ky >> 1) * TILE;
      for (let kx = 0; kx < SUB; kx += 1) {
        const i = SAMPLE_INDEX[kx];
        const fx = SAMPLE_FRAC[kx];
        let gxf = ((rowLng[i] + (rowLng[i + 1] - rowLng[i]) * fx) + 180) * GRID_SCALE;
        let gyf = (90 - (rowLat[i] + (rowLat[i + 1] - rowLat[i]) * fx)) * LAT_SCALE;
        let gxi = Math.floor(gxf);
        let gyi = Math.floor(gyf);
        const fgx = gxf - gxi;
        const fgy = gyf - gyi;
        if (fgx < bandX || fgx > 1 - bandX || fgy < bandY || fgy > 1 - bandY) {
          const gx = x * TILE + (kx + 0.5) / SS;
          const lng = (gx / totalPx) * 360 - 180;
          const exact = gcj02ToWgs84(lng, sampleLat[ky]);
          gxi = Math.floor((exact.lng + 180) * GRID_SCALE);
          gyi = Math.floor((90 - exact.lat) * LAT_SCALE);
        }
        if (renderer.coversCell(gxi, gyi)) {
          hits[targetRow + (kx >> 1)] += 1;
          any = true;
        }
      }
    }
    return any;
  }

  /** z≥13：像素中心远离边界时一次分类即得 4 个命中或 0 命中，仅边界像素展开 2×2。 */
  private sampleCenters(z: number, x: number, y: number, totalPx: number): boolean {
    const { fieldLng, fieldLat, rowLng, rowLat, hits, sampleLat, renderer } = this;
    // 中心到四个子采样点的最大位移（单位：网格单元）。系数 2 为安全余量。
    const halfStepX = 2 ** (8 - z);
    const bottomLat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y * TILE + TILE)) / totalPx))) * 180) / Math.PI;
    const halfStepY = Math.cos((bottomLat * Math.PI) / 180) * 2 ** (9 - z);
    const bandX = Math.max(2e-5, halfStepX * 2);
    const bandY = Math.max(2e-5, halfStepY * 2);
    let any = false;
    for (let py = 0; py < TILE; py += 1) {
      const uy = py * 2 + 1;
      const j = Math.floor(uy * INV_FIELD_STEP);
      const fy = uy * INV_FIELD_STEP - j;
      const r0 = j * FIELD_COLS;
      const r1 = r0 + FIELD_COLS;
      for (let c = 0; c < FIELD_COLS; c += 1) {
        rowLng[c] = fieldLng[r0 + c] + (fieldLng[r1 + c] - fieldLng[r0 + c]) * fy;
        rowLat[c] = fieldLat[r0 + c] + (fieldLat[r1 + c] - fieldLat[r0 + c]) * fy;
      }
      for (let px = 0; px < TILE; px += 1) {
        const i = CENTER_INDEX[px];
        const fx = CENTER_FRAC[px];
        const gxf = ((rowLng[i] + (rowLng[i + 1] - rowLng[i]) * fx) + 180) * GRID_SCALE;
        const gyf = (90 - (rowLat[i] + (rowLat[i + 1] - rowLat[i]) * fx)) * LAT_SCALE;
        const gxi = Math.floor(gxf);
        const gyi = Math.floor(gyf);
        const fgx = gxf - gxi;
        const fgy = gyf - gyi;
        const at = py * TILE + px;
        if (fgx >= bandX && fgx <= 1 - bandX && fgy >= bandY && fgy <= 1 - bandY) {
          if (renderer.coversCell(gxi, gyi)) {
            hits[at] = 4;
            any = true;
          }
          continue;
        }
        // 边界像素：对四个子采样点逐个插值分类，必要时用精确逆变换。
        let count = 0;
        for (let sy = 0; sy < SS; sy += 1) {
          const ky = py * SS + sy;
          const sj = SAMPLE_INDEX[ky];
          const sfy = SAMPLE_FRAC[ky];
          const s0 = sj * FIELD_COLS;
          const s1 = s0 + FIELD_COLS;
          for (let sx = 0; sx < SS; sx += 1) {
            const kx = px * SS + sx;
            const si = SAMPLE_INDEX[kx];
            const sfx = SAMPLE_FRAC[kx];
            const wLng =
              (fieldLng[s0 + si] + (fieldLng[s0 + si + 1] - fieldLng[s0 + si]) * sfx) * (1 - sfy) +
              (fieldLng[s1 + si] + (fieldLng[s1 + si + 1] - fieldLng[s1 + si]) * sfx) * sfy;
            const wLat =
              (fieldLat[s0 + si] + (fieldLat[s0 + si + 1] - fieldLat[s0 + si]) * sfx) * (1 - sfy) +
              (fieldLat[s1 + si] + (fieldLat[s1 + si + 1] - fieldLat[s1 + si]) * sfx) * sfy;
            let sgx = Math.floor((wLng + 180) * GRID_SCALE);
            let sgy = Math.floor((90 - wLat) * LAT_SCALE);
            const sfgx = (wLng + 180) * GRID_SCALE - sgx;
            const sfgy = (90 - wLat) * LAT_SCALE - sgy;
            if (sfgx < 2e-5 || sfgx > 1 - 2e-5 || sfgy < 2e-5 || sfgy > 1 - 2e-5) {
              const gx = x * TILE + (kx + 0.5) / SS;
              const lng = (gx / totalPx) * 360 - 180;
              const exact = gcj02ToWgs84(lng, sampleLat[ky]);
              sgx = Math.floor((exact.lng + 180) * GRID_SCALE);
              sgy = Math.floor((90 - exact.lat) * LAT_SCALE);
            }
            if (renderer.coversCell(sgx, sgy)) count += 1;
          }
        }
        if (count > 0) {
          hits[at] = count;
          any = true;
        }
      }
    }
    return any;
  }
}
