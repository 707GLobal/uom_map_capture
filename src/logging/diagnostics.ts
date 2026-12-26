/**
 * 对外复制/导出的诊断信息必须经过第二层脱敏（日志落盘时已做过第一层）。
 * 仅导出 events.jsonl + README；绝不打包 auth.json、Cookie、原始验证码或 App 离线包。
 */
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { ZipWriter } from '../core/zip.ts';
import { redactValue } from './redact.ts';
import { readLogEvents, type LogEvent } from './logger.ts';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskPath(value: string, dataDir?: string): string {
  let out = value;
  const home = homedir();
  if (home) {
    const variants = new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')]);
    for (const variant of variants) {
      out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), '[HOME]');
    }
  }
  if (dataDir) {
    const resolved = resolve(dataDir);
    const variants = new Set([resolved, resolved.replace(/\\/g, '/')]);
    for (const variant of variants) {
      out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), '[DATA_DIR]');
    }
  }
  return out;
}

function sanitizeDeep(value: unknown, dataDir?: string): unknown {
  if (typeof value === 'string') return maskPath(value, dataDir);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, dataDir));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeDeep(item, dataDir);
    }
    return out;
  }
  return value;
}

export function sanitizeDiagnosticEvent(event: LogEvent, dataDir?: string): LogEvent {
  return sanitizeDeep(redactValue(event), dataDir) as LogEvent;
}

export function previewDiagnostics(
  logDir: string,
  dataDir: string,
  filter: { jobId?: string; flowId?: string; level?: string; limit?: number } = {},
): { text: string; events: LogEvent[] } {
  const events = readLogEvents(logDir, filter).map((event) => sanitizeDiagnosticEvent(event, dataDir));
  return { text: events.map((event) => JSON.stringify(event)).join('\n'), events };
}

export function exportDiagnosticBundle(
  dataDir: string,
  logDir: string,
  filter: { jobId?: string; flowId?: string; level?: string; limit?: number } = {},
): { name: string; path: string; bytes: number; events: number } {
  const { text, events } = previewDiagnostics(logDir, dataDir, { ...filter, limit: 2000 });
  const dir = join(dataDir, 'diagnostics');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let name = `uom-diagnostics-${stamp}.zip`;
  let n = 2;
  while (existsSync(join(dir, name))) name = `uom-diagnostics-${stamp}-${n++}.zip`;
  const path = join(dir, name);
  const readme = [
    'UOM 抓取工作台脱敏诊断包',
    `生成时间: ${new Date().toISOString()}`,
    '内容: events.jsonl（本机诊断事件，用户名/家目录已替换为占位符）',
    '不包含: 登录凭据、短信/图形验证码、token、Cookie、验证码图片、UOM 抓取数据或 App 离线包。',
    '本归档仅供排障，请勿公开上传；路径与范围信息可能仍足以识别本次使用。',
  ].join('\n');
  const zip = new ZipWriter();
  zip.add('README.txt', Buffer.from(readme, 'utf8'));
  zip.add('events.jsonl', Buffer.from(text, 'utf8'));
  zip.add(
    'meta.json',
    Buffer.from(
      JSON.stringify(
        {
          schema: 1,
          generatedAt: new Date().toISOString(),
          events: events.length,
          filter: { jobId: filter.jobId ?? null, flowId: filter.flowId ?? null, level: filter.level ?? null },
        },
        null,
        2,
      ),
      'utf8',
    ),
  );
  const buffer = zip.finish();
  writeFileSync(path, buffer);
  return { name, path: resolve(path), bytes: statSync(path).size, events: events.length };
}

export function isInsideDirectory(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}
