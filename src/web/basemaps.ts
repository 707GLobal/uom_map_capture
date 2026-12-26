/**
 * 底图 provider 目录。天地图是默认首选（需要用户自己的 tk），OSM 只作为
 * 用户显式选择的“其他底图”；没有 Key 时绝不静默回退到公共 OSM。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../core/errors.ts';
import type { DiagnosticLogger } from '../logging/logger.ts';

export type BasemapCrs = 'WGS84' | 'CGCS2000' | 'GCJ02';

export interface BasemapLayer {
  id: 'base' | 'label';
  urlTemplate: string;
}

export interface BasemapProvider {
  id: 'tianditu-vector' | 'tianditu-image' | 'osm';
  name: string;
  description: string;
  attribution: string;
  crs: BasemapCrs;
  minZoom: number;
  maxZoom: number;
  requiresKey: boolean;
  keyConfigured: boolean;
  available: boolean;
  unavailableReason: string | null;
  layers: BasemapLayer[];
}

export interface BasemapCatalog {
  defaultProviderId: string;
  providers: BasemapProvider[];
}

interface StoredBasemapConfig {
  tiandituKey?: string;
}

export class BasemapService {
  private readonly dataDir: string;
  private readonly logger: DiagnosticLogger;
  private readonly configFile: string;
  private key: string;

  constructor(options: { dataDir: string; logger: DiagnosticLogger; envKey?: string }) {
    this.dataDir = options.dataDir;
    this.logger = options.logger;
    this.configFile = join(this.dataDir, 'basemap.json');
    this.key = (options.envKey ?? process.env.UOMCAP_TIANDITU_TK ?? '').trim();
    if (!this.key && existsSync(this.configFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.configFile, 'utf8')) as StoredBasemapConfig;
        this.key = typeof parsed.tiandituKey === 'string' ? parsed.tiandituKey.trim() : '';
      } catch {
        /* 配置损坏时显示为未配置 */
      }
    }
  }

  setTiandituKey(value: unknown): BasemapCatalog {
    const next = typeof value === 'string' ? value.trim() : '';
    if (next.length > 256 || /[\s\u0000-\u001f]/.test(next)) {
      throw new AppError('BASEMAP_KEY_INVALID', '天地图 Key 格式无效', { field: 'tiandituKey' });
    }
    mkdirSync(this.dataDir, { recursive: true });
    const temporary = `${this.configFile}.${process.pid}.tmp`;
    const parsed: StoredBasemapConfig = existsSync(this.configFile)
      ? (JSON.parse(readFileSync(this.configFile, 'utf8')) as StoredBasemapConfig)
      : {};
    parsed.tiandituKey = next || undefined;
    writeFileSync(temporary, JSON.stringify(parsed, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, this.configFile);
    this.key = next;
    this.logger.info('basemap', 'basemap.key_updated', { result: 'ok', keyConfigured: Boolean(next) });
    return this.catalog();
  }

  catalog(): BasemapCatalog {
    const providers = [
      this.tianditu('tianditu-vector', '天地图 · 矢量', '国内官方矢量底图与注记', 'vec', 'cva'),
      this.tianditu('tianditu-image', '天地图 · 影像', '卫星影像底图与注记', 'img', 'cia'),
      this.osm(),
    ];
    return { defaultProviderId: 'tianditu-vector', providers };
  }

  private tianditu(
    id: 'tianditu-vector' | 'tianditu-image',
    name: string,
    description: string,
    baseLayer: 'vec' | 'img',
    labelLayer: 'cva' | 'cia',
  ): BasemapProvider {
    const ready = Boolean(this.key);
    const tk = encodeURIComponent(this.key);
    const template = (layer: string) =>
      `https://t{s}.tianditu.gov.cn/${layer}_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${layer}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${tk}`;
    return {
      id,
      name,
      description,
      attribution: '© 国家地理信息公共服务平台（天地图）',
      crs: 'CGCS2000',
      minZoom: 1,
      maxZoom: 18,
      requiresKey: true,
      keyConfigured: ready,
      available: ready,
      unavailableReason: ready ? null : '尚未配置天地图 Key；仍可在无底图上框选',
      layers: ready
        ? [
            { id: 'base', urlTemplate: template(baseLayer) },
            { id: 'label', urlTemplate: template(labelLayer) },
          ]
        : [],
    };
  }

  private osm(): BasemapProvider {
    return {
      id: 'osm',
      name: 'OpenStreetMap（其他底图）',
      description: '仅作境外或可选回退；公共瓦片无 SLA，请勿批量预取',
      attribution: '© OpenStreetMap contributors',
      crs: 'WGS84',
      minZoom: 2,
      maxZoom: 19,
      requiresKey: false,
      keyConfigured: true,
      available: true,
      unavailableReason: null,
      layers: [{ id: 'base', urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' }],
    };
  }
}
