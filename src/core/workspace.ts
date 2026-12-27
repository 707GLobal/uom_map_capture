/**
 * 工作文件（.uomcap）SQLite 访问层：schema v1、writer lease、grid_roots / tiles 存取。
 *
 * 设计目标：与抓取解耦，导出/对比只需要工作文件；抓取进程崩溃后 lease 自动过期，
 * 不需要独立 lockfile。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { hostname } from 'node:os';

export const SCHEMA_VERSION = 1;
export const TOOL_VERSION = '0.1.0';

const LEASE_TTL_MS = 30_000;
const LEASE_HEARTBEAT_MS = 10_000;

export interface GridRootRow {
  rootX: number;
  rootY: number;
  rectangles: Uint8Array;
  cellCount: number;
}

export type RootCheckStatus = 'has_data' | 'empty' | 'failed';

export interface RootCheckRow {
  rootX: number;
  rootY: number;
  status: RootCheckStatus;
  attempts: number;
  updatedAt: string;
  errorCode: string | null;
}

export interface WorkspaceSummary {
  path: string;
  schemaVersion: number;
  state: string;
  publisher: string | null;
  createdAt: string;
  finishedAt: string | null;
  gridRoots: number;
  gridCells: number;
  tiles: { zoom: number; count: number }[];
  metadata: Record<string, string>;
  lease: { owner: string; pid: number; hostname: string; expiresAt: number } | null;
  rootChecks: { hasData: number; empty: number; failed: number; total: number };
}

export function openWorkspace(path: string, create = false): DatabaseSync {
  if (create) mkdirSync(dirname(path), { recursive: true });
  else if (!existsSync(path)) throw new Error(`workspace not found: ${path}`);
  return new DatabaseSync(path);
}

export function initializeWorkspace(db: DatabaseSync, publisher: string | null = null): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS metadata(name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS uomcap_task(
      id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      state TEXT NOT NULL,
      publisher TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      tool_version TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS uomcap_review(
      kind TEXT NOT NULL,
      object_key TEXT NOT NULL,
      state TEXT NOT NULL,
      note TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(kind, object_key)
    );
    CREATE TABLE IF NOT EXISTS uomcap_leases(
      resource TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      pid INTEGER NOT NULL,
      hostname TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tiles(
      zoom_level INTEGER NOT NULL,
      tile_column INTEGER NOT NULL,
      tile_row INTEGER NOT NULL,
      tile_data BLOB NOT NULL,
      checksum TEXT,
      PRIMARY KEY(zoom_level, tile_column, tile_row)
    );
    CREATE TABLE IF NOT EXISTS grid_roots(
      root_x INTEGER NOT NULL,
      root_y INTEGER NOT NULL,
      rectangles BLOB NOT NULL,
      cell_count INTEGER NOT NULL,
      PRIMARY KEY(root_x, root_y)
    );
    CREATE TABLE IF NOT EXISTS root_checks(
      root_x INTEGER NOT NULL,
      root_y INTEGER NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      error_code TEXT,
      PRIMARY KEY(root_x, root_y)
    );
  `);
  const existing = db.prepare('SELECT id FROM uomcap_task LIMIT 1').get() as { id?: string } | undefined;
  if (!existing?.id) {
    db.prepare(
      `INSERT INTO uomcap_task(id, schema_version, state, publisher, created_at, started_at, finished_at, tool_version)
       VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      cryptoRandomId(),
      SCHEMA_VERSION,
      'incomplete',
      publisher,
      new Date().toISOString(),
      null,
      null,
      TOOL_VERSION,
    );
  }
}

function cryptoRandomId(): string {
  return globalThis.crypto.randomUUID();
}

export function markCompleted(db: DatabaseSync): void {
  db.prepare("UPDATE uomcap_task SET state = 'completed', finished_at = ? WHERE state != 'completed'").run(
    new Date().toISOString(),
  );
}

export function setMetadata(db: DatabaseSync, values: Record<string, string>): void {
  const stmt = db.prepare('INSERT INTO metadata(name, value) VALUES(?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value');
  for (const [key, value] of Object.entries(values)) stmt.run(key, value);
}

export function getMetadata(db: DatabaseSync): Record<string, string> {
  const rows = db.prepare('SELECT name, value FROM metadata').all() as { name: string; value: string }[];
  return Object.fromEntries(rows.map((row) => [row.name, row.value]));
}

export function putGridRoot(db: DatabaseSync, root: GridRootRow): void {
  db.prepare(
    `INSERT INTO grid_roots(root_x, root_y, rectangles, cell_count) VALUES(?,?,?,?)
     ON CONFLICT(root_x, root_y) DO UPDATE SET rectangles = excluded.rectangles, cell_count = excluded.cell_count`,
  ).run(root.rootX, root.rootY, root.rectangles, root.cellCount);
}

export function getGridRoot(db: DatabaseSync, rootX: number, rootY: number): GridRootRow | undefined {
  const row = db
    .prepare('SELECT root_x, root_y, rectangles, cell_count FROM grid_roots WHERE root_x = ? AND root_y = ?')
    .get(rootX, rootY) as { root_x: number; root_y: number; rectangles: Uint8Array; cell_count: number } | undefined;
  if (!row) return undefined;
  return {
    rootX: row.root_x,
    rootY: row.root_y,
    rectangles: row.rectangles,
    cellCount: row.cell_count,
  };
}

export function listGridRoots(db: DatabaseSync): GridRootRow[] {
  const rows = db
    .prepare('SELECT root_x, root_y, rectangles, cell_count FROM grid_roots ORDER BY root_y, root_x')
    .all() as { root_x: number; root_y: number; rectangles: Uint8Array; cell_count: number }[];
  return rows.map((row) => ({
    rootX: row.root_x,
    rootY: row.root_y,
    rectangles: row.rectangles,
    cellCount: row.cell_count,
  }));
}

export function putRootCheck(
  db: DatabaseSync,
  root: { rootX: number; rootY: number },
  status: RootCheckStatus,
  attempts: number,
  errorCode: string | null = null,
): void {
  db.prepare(
    `INSERT INTO root_checks(root_x, root_y, status, attempts, updated_at, error_code) VALUES(?,?,?,?,?,?)
     ON CONFLICT(root_x, root_y) DO UPDATE SET status=excluded.status, attempts=excluded.attempts,
       updated_at=excluded.updated_at, error_code=excluded.error_code`,
  ).run(root.rootX, root.rootY, status, attempts, new Date().toISOString(), errorCode);
}

export function listRootChecks(db: DatabaseSync): RootCheckRow[] {
  if (!tableExists(db, 'root_checks')) return [];
  const rows = db
    .prepare('SELECT root_x, root_y, status, attempts, updated_at, error_code FROM root_checks ORDER BY root_y, root_x')
    .all() as {
    root_x: number;
    root_y: number;
    status: RootCheckStatus;
    attempts: number;
    updated_at: string;
    error_code: string | null;
  }[];
  return rows.map((row) => ({
    rootX: row.root_x,
    rootY: row.root_y,
    status: row.status,
    attempts: row.attempts,
    updatedAt: row.updated_at,
    errorCode: row.error_code,
  }));
}

/** 旧工作文件只有 grid_roots；把其中的几何视作已经成功检查的 root。 */
export function seedRootChecksFromLegacyGrid(db: DatabaseSync): void {
  if (!tableExists(db, 'root_checks')) return;
  // 旧文件的 grid_roots 就是 z9 抓取 root；新版抓取的 grid_roots 是等经纬网格块，
  // 与 root_checks 的 z9 XYZ tile 坐标不是一套编号，已有检查点时绝不能反灌成 tile 记录。
  const existing = db.prepare('SELECT COUNT(*) AS n FROM root_checks').get() as { n: number };
  if (existing.n > 0) return;
  db.prepare(
    `INSERT OR IGNORE INTO root_checks(root_x, root_y, status, attempts, updated_at, error_code)
     SELECT root_x, root_y, 'has_data', 1, ?, NULL FROM grid_roots`,
  ).run(new Date().toISOString());
}

export function putTile(
  db: DatabaseSync,
  zoom: number,
  x: number,
  y: number,
  data: Uint8Array,
  checksum: string | null = null,
): void {
  db.prepare(
    `INSERT INTO tiles(zoom_level, tile_column, tile_row, tile_data, checksum) VALUES(?,?,?,?,?)
     ON CONFLICT(zoom_level, tile_column, tile_row) DO UPDATE SET tile_data = excluded.tile_data, checksum = excluded.checksum`,
  ).run(zoom, x, y, data, checksum);
}

export function getTile(
  db: DatabaseSync,
  zoom: number,
  x: number,
  y: number,
): Uint8Array | null {
  const row = db
    .prepare('SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?')
    .get(zoom, x, y) as { tile_data?: Uint8Array } | undefined;
  return row?.tile_data ?? null;
}

// ---------------------------------------------------------------------------
// writer lease：同一工作文件只能有一个写者（抓取 / 导出互斥）
// ---------------------------------------------------------------------------

const RESOURCE = 'workspace';

export function acquireLease(db: DatabaseSync, owner = `uomcap:${process.pid}`): void {
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT owner, expires_at FROM uomcap_leases WHERE resource = ?').get(RESOURCE) as
      | { owner: string; expires_at: number }
      | undefined;
    if (row && row.expires_at > now && row.owner !== owner) {
      throw new Error(`workspace is locked by ${row.owner} until ${new Date(row.expires_at).toISOString()}`);
    }
    db.prepare(
      `INSERT INTO uomcap_leases(resource, owner, pid, hostname, acquired_at, heartbeat_at, expires_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(resource) DO UPDATE SET owner=excluded.owner, pid=excluded.pid, hostname=excluded.hostname,
         acquired_at=excluded.acquired_at, heartbeat_at=excluded.heartbeat_at, expires_at=excluded.expires_at`,
    ).run(RESOURCE, owner, process.pid, hostname(), now, now, now + LEASE_TTL_MS);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function renewLease(db: DatabaseSync, owner = `uomcap:${process.pid}`): void {
  const now = Date.now();
  const result = db.prepare('UPDATE uomcap_leases SET heartbeat_at = ?, expires_at = ? WHERE resource = ? AND owner = ?').run(
    now,
    now + LEASE_TTL_MS,
    RESOURCE,
    owner,
  );
  if (Number(result.changes) === 0) throw new Error('workspace lease lost');
}

export function releaseLease(db: DatabaseSync, owner = `uomcap:${process.pid}`): void {
  db.prepare('DELETE FROM uomcap_leases WHERE resource = ? AND owner = ?').run(RESOURCE, owner);
}

export { LEASE_TTL_MS, LEASE_HEARTBEAT_MS };

// ---------------------------------------------------------------------------
// 摘要
// ---------------------------------------------------------------------------

export function inspectWorkspace(path: string): WorkspaceSummary {
  const db = openWorkspace(path);
  try {
    const task = db
      .prepare('SELECT schema_version, state, publisher, created_at, finished_at FROM uomcap_task LIMIT 1')
      .get() as
      | { schema_version: number; state: string; publisher: string | null; created_at: string; finished_at: string | null }
      | undefined;
    if (!task) throw new Error('not a uomcap workspace (missing uomcap_task)');
    const roots = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(cell_count),0) cells FROM grid_roots').get() as {
      n: number;
      cells: number;
    };
    const tileRows = db
      .prepare('SELECT zoom_level z, COUNT(*) n FROM tiles GROUP BY zoom_level ORDER BY zoom_level')
      .all() as { z: number; n: number }[];
    const leaseRow = db
      .prepare('SELECT owner, pid, hostname, expires_at FROM uomcap_leases WHERE resource = ?')
      .get(RESOURCE) as { owner: string; pid: number; hostname: string; expires_at: number } | undefined;
    const rootChecks = tableExists(db, 'root_checks')
      ? (db
          .prepare(
            `SELECT COALESCE(SUM(CASE WHEN status='has_data' THEN 1 ELSE 0 END),0) has_data,
                    COALESCE(SUM(CASE WHEN status='empty' THEN 1 ELSE 0 END),0) empty,
                    COALESCE(SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END),0) failed,
                    COUNT(*) total
             FROM root_checks`,
          )
          .get() as { has_data: number; empty: number; failed: number; total: number })
      : { has_data: roots.n, empty: 0, failed: 0, total: roots.n };
    return {
      path,
      schemaVersion: task.schema_version,
      state: task.state,
      publisher: task.publisher,
      createdAt: task.created_at,
      finishedAt: task.finished_at,
      gridRoots: roots.n,
      gridCells: roots.cells,
      tiles: tileRows.map((row) => ({ zoom: row.z, count: row.n })),
      metadata: getMetadata(db),
      lease: leaseRow
        ? { owner: leaseRow.owner, pid: leaseRow.pid, hostname: leaseRow.hostname, expiresAt: leaseRow.expires_at }
        : null,
      rootChecks: {
        hasData: rootChecks.has_data,
        empty: rootChecks.empty,
        failed: rootChecks.failed,
        total: rootChecks.total,
      },
    };
  } finally {
    db.close();
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) as
    | { name?: string }
    | undefined;
  return Boolean(row?.name);
}
