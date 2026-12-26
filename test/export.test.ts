import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDemoWorkspace } from '../src/core/demo.ts'
import { openWorkspace } from '../src/core/workspace.ts'
import { preflightDronePack, exportDronePack, validateManifest } from '../src/export/drone-pack.ts'
import { verifyDronePack } from '../src/export/verify.ts'
import { AppError } from '../src/core/errors.ts'

function baseManifest() {
  return {
    schema: 1,
    name: 'demo',
    version: 'v1',
    tileSize: 256,
    crs: 'GCJ02',
    zooms: [3, 15],
    bbox: [112.9, 28.2, 113.0, 28.3],
    style: { fill: '#7393F4F1', stroke: '#FF3FA3B0', strokeWidth: 2.5 },
    layers: [{ id: 'suitable', dir: 'suitable', zooms: [3, 15] }],
  }
}

test('manifest 严格校验覆盖 zoom、bbox、layers、crs、style', () => {
  validateManifest(baseManifest())
  const cases: Record<string, unknown>[] = [
    { ...baseManifest(), schema: 2 },
    { ...baseManifest(), tileSize: 512 },
    { ...baseManifest(), crs: 'WGS84' },
    { ...baseManifest(), zooms: [16, 15] },
    { ...baseManifest(), zooms: [1.5, 5] },
    { ...baseManifest(), zooms: [-1, 5] },
    { ...baseManifest(), layers: [] },
    { ...baseManifest(), layers: [{ id: 'suitable', dir: 'suitable' }, { id: 'suitable', dir: 'other' }] },
    { ...baseManifest(), layers: [{ id: 'Bad-ID', dir: 'suitable' }] },
    { ...baseManifest(), layers: [{ id: 'suitable', dir: '../escape' }] },
    { ...baseManifest(), bbox: [113, 28, 112, 29] },
    { ...baseManifest(), style: { fill: '#fff', stroke: '#FF3FA3B0', strokeWidth: 2 } },
    { ...baseManifest(), style: { fill: '#7393F4F1', stroke: '#FF3FA3B0', strokeWidth: 30 } },
  ]
  for (const candidate of cases) assert.throws(() => validateManifest(candidate), AppError)
  validateManifest({ ...baseManifest(), crs: 'WGS84' }, { allowWgs84: true })
})

test('离线包预检、流式临时文件、读回校验、默认不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-export-'))
  try {
    const workspace = join(dir, 'demo.uomcap')
    createDemoWorkspace(workspace)
    const db = openWorkspace(workspace)
    try {
      const options = { name: '严格校验包', version: 'v-test', minZoom: 6, maxZoom: 9 }
      const plan = preflightDronePack(db, options)
      assert.equal(plan.estimatedEntries, plan.candidateTiles + 1)
      assert.ok(plan.candidateTiles > 0)
      assert.throws(
        () => preflightDronePack(db, { ...options, maxZoom: 22 }),
        (error: unknown) => error instanceof AppError && error.code === 'PACK_TOO_LARGE',
      )

      const output = join(dir, 'pack.zip')
      const progress: string[] = []
      const result = exportDronePack(db, output, {
        ...options,
        onProgress: (value) => progress.push(value.phase),
      })
      assert.ok(result.tiles > 0)
      assert.equal(result.verification.ok, true)
      assert.equal(result.verification.tiles, result.tiles)
      assert.equal(result.sha256.length, 64)
      assert.ok(progress.includes('exporting'))
      assert.ok(progress.includes('verifying'))
      assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.part')), [])
      const verified = verifyDronePack(output, { tiles: result.tiles, layerId: 'suitable' })
      assert.equal(verified.tiles, result.tiles)
      assert.equal(verified.manifest.crs, 'GCJ02')
      assert.equal(verified.manifest.tileSize, 256)
      assert.equal(verified.manifest.layers[0].dir, 'suitable')

      const original = readFileSync(output)
      assert.throws(
        () => exportDronePack(db, output, options),
        (error: unknown) => error instanceof AppError && error.code === 'OUTPUT_EXISTS',
      )
      assert.deepEqual(readFileSync(output), original, 'existing output must not be overwritten')
      assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.part')), [])

      const broken = join(dir, 'broken.zip')
      copyFileSync(output, broken)
      const bytes = readFileSync(broken)
      const marker = bytes.indexOf('manifest.json')
      assert.ok(marker > 0)
      bytes[marker + 20] ^= 0xff
      writeFileSync(broken, bytes)
      assert.throws(() => verifyDronePack(broken), AppError)
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
