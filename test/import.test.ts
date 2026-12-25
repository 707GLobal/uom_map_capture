import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoWorkspace } from '../src/core/demo.ts';
import { openWorkspace, inspectWorkspace } from '../src/core/workspace.ts';
import { exportMbtiles } from '../src/export/mbtiles.ts';
import { importMbtiles } from '../src/import/mbtiles.ts';
import { exportDronePack } from '../src/export/drone-pack.ts';

test('MBTiles → .uomcap → App 包 往返', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-import-'));
  try {
    const source = join(dir, 'demo.uomcap');
    createDemoWorkspace(source);
    const mbtiles = join(dir, 'demo.mbtiles');
    let db = openWorkspace(source);
    try {
      exportMbtiles(db, mbtiles, { maxZoom: 12 });
    } finally {
      db.close();
    }
    assert.ok(statSync(mbtiles).size > 0);

    const imported = join(dir, 'imported.uomcap');
    const result = importMbtiles(mbtiles, imported, { name: '导入测试' });
    assert.equal(result.zoom, 12);
    assert.ok(result.roots >= 1);
    assert.ok(result.cells > 0);

    const summary = inspectWorkspace(imported);
    assert.equal(summary.state, 'completed');
    assert.equal(summary.metadata['uomcap:source'], 'import:mbtiles');
    assert.equal(summary.metadata['uomcap:source_zoom'], '12');
    assert.ok(summary.gridRoots >= 1);

    db = openWorkspace(imported);
    try {
      const pack = join(dir, 'imported.zip');
      const exported = exportDronePack(db, pack, { name: '导入导出', version: 't', minZoom: 5, maxZoom: 8 });
      assert.ok(exported.tiles > 0);
      assert.ok(statSync(pack).size > 0);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
