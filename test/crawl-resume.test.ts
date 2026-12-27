import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startTestUom } from './helpers/test-uom.ts'
import { UomClient } from '../src/fetch/upstream.ts'
import { CrawlRootError, crawlToWorkspace, type CrawlProgress } from '../src/fetch/crawl.ts'
import { emptySession, type UomSession } from '../src/fetch/auth.ts'
import { inspectWorkspace, openWorkspace } from '../src/core/workspace.ts'
import { tileRangeForBBox, tileToLngLatBBox, type LngLatBBox } from '../src/core/bbox.ts'
import { workspaceBounds } from '../src/export/mbtiles.ts'
import { preflightDronePack } from '../src/export/drone-pack.ts'
import { AppError } from '../src/core/errors.ts'

function cachedSession(): UomSession {
  const session = emptySession()
  session.sessionToken = 'session-token-secret'
  session.username = 'u1'
  session.ticket = 'ticket-secret'
  session.pubToken = 'pub-token-secret'
  session.mapToken = 'map-token-secret'
  session.mapTokenExpiresAt = Date.now() + 60 * 60 * 1000
  session.mapTokenTtlSeconds = 1800
  return session
}

function twoRootBBox(): LngLatBBox {
  const left = tileToLngLatBBox(9, 400, 215)
  const right = tileToLngLatBBox(9, 401, 215)
  const bbox = {
    minLng: left.minLng + 0.02,
    maxLng: right.maxLng - 0.02,
    minLat: left.minLat + 0.02,
    maxLat: left.maxLat - 0.02,
  }
  const range = tileRangeForBBox(bbox, 9)
  assert.equal((range.maxX - range.minX + 1) * (range.maxY - range.minY + 1), 2)
  return bbox
}

function oneRootBBox(): LngLatBBox {
  const tile = tileToLngLatBBox(9, 417, 209)
  const bbox = {
    minLng: tile.minLng + 0.05,
    maxLng: tile.maxLng - 0.05,
    minLat: tile.minLat + 0.05,
    maxLat: tile.maxLat - 0.05,
  }
  const range = tileRangeForBBox(bbox, 9)
  assert.deepEqual(range, { minX: 417, maxX: 417, minY: 209, maxY: 209 })
  return bbox
}

test('失败的 root 留检查点；续传只重试未完成 root；再次续传 0 请求', async () => {
  const mock = await startTestUom()
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-resume-'))
  try {
    const client = new UomClient({ base: mock.base, timeoutMs: 5000 })
    const session = cachedSession()
    const output = join(dir, 'resume.uomcap')
    const bbox = twoRootBBox()
    mock.control.failWmsNext = 1
    const firstProgress: CrawlProgress[] = []
    await assert.rejects(
      () =>
        crawlToWorkspace({
          client,
          session,
          authFile: null,
          bbox,
          output,
          qps: 200,
          size: 512,
          retries: 0,
          onProgress: (progress) => firstProgress.push(progress),
        }),
      (error: unknown) => error instanceof CrawlRootError && error.code === 'UPSTREAM_UNAVAILABLE',
    )
    const partial = inspectWorkspace(output)
    assert.equal(partial.state, 'incomplete')
    assert.equal(partial.rootChecks.failed, 1)
    assert.equal(partial.rootChecks.hasData, 0)
    assert.equal(partial.gridRoots, 0)
    assert.equal(mock.counters['/map/airspace/wms'], 1)
    assert.equal(firstProgress[0].phase, 'authorizing')
    assert.ok(firstProgress.at(-1)!.actualHttpRequests === 1)

    const resumedProgress: CrawlProgress[] = []
    const resumed = await crawlToWorkspace({
      client,
      session,
      authFile: null,
      bbox,
      output,
      qps: 200,
      size: 512,
      retries: 0,
      resume: true,
      onProgress: (progress) => resumedProgress.push(progress),
    })
    assert.equal(resumed.total, 2)
    assert.equal(resumed.roots, 2)
    assert.equal(resumed.requests, 12)
    assert.equal(resumed.rootAttempts, 2)
    assert.equal(mock.counters['/map/airspace/wms'], 13)
    const after = inspectWorkspace(output)
    assert.equal(after.state, 'completed')
    // grid_roots 是等经纬网格块（不是 z9 tile）；两个 x 相邻的 tile 在 27°N 附近各跨 3 行块、共享后共 4 个。
    assert.equal(after.gridRoots, 4)
    assert.equal(after.rootChecks.hasData, 2)
    assert.equal(after.rootChecks.failed, 0)
    assert.equal(after.rootChecks.total, 2)
    // 每组 HTTP 请求都会 emit；高速本地 mock 下 100ms 节流可能折叠中间样本，实时增长由“重试”用例专门验证。
    assert.ok(resumedProgress.some((progress) => progress.phase === 'fetching'))

    const idempotent = await crawlToWorkspace({
      client,
      session,
      authFile: null,
      bbox,
      output,
      qps: 200,
      size: 512,
      retries: 0,
      resume: true,
    })
    assert.equal(idempotent.requests, 0)
    assert.equal(idempotent.total, 2)
    assert.equal(idempotent.roots, 2)
    assert.equal(mock.counters['/map/airspace/wms'], 13, '已完成 root 不应重复请求')

    await assert.rejects(
      () =>
        crawlToWorkspace({
          client,
          session,
          authFile: null,
          bbox: { ...bbox, minLng: bbox.minLng + 0.0001 },
          output,
          qps: 200,
          size: 512,
          retries: 0,
          resume: true,
        }),
      (error: unknown) => error instanceof AppError && error.code === 'RESUME_BBOX_MISMATCH',
    )
    await assert.rejects(
      () =>
        crawlToWorkspace({
          client,
          session,
          authFile: null,
          bbox,
          output,
          qps: 150,
          size: 512,
          retries: 0,
          resume: true,
        }),
      (error: unknown) => error instanceof AppError && error.code === 'RESUME_PARAM_MISMATCH',
    )
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('空结果 root 也写检查点，续传不重复请求，工作文件标为 completed', async () => {
  const mock = await startTestUom()
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-empty-'))
  try {
    const client = new UomClient({ base: mock.base, timeoutMs: 5000 })
    const session = cachedSession()
    const output = join(dir, 'empty.uomcap')
    const bbox = twoRootBBox()
    mock.control.emptyWms = true
    const first = await crawlToWorkspace({ client, session, authFile: null, bbox, output, qps: 200, size: 512, retries: 0 })
    assert.equal(first.total, 2)
    assert.equal(first.roots, 0)
    assert.equal(first.rootsEmpty, 2)
    assert.equal(first.requests, 12)
    const summary = inspectWorkspace(output)
    assert.equal(summary.state, 'completed')
    assert.equal(summary.gridRoots, 0)
    assert.equal(summary.rootChecks.empty, 2)
    assert.equal(summary.rootChecks.hasData, 0)
    const again = await crawlToWorkspace({
      client,
      session,
      authFile: null,
      bbox,
      output,
      qps: 200,
      size: 512,
      retries: 0,
      resume: true,
    })
    assert.equal(again.requests, 0)
    assert.equal(again.rootsEmpty, 2)
    assert.equal(mock.counters['/map/airspace/wms'], 12, '空 root 不应重抓')
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('WMS 真实 HTTP 请求数、root 重试次数在执行中实时增长', async () => {
  const mock = await startTestUom()
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-count-'))
  try {
    const client = new UomClient({ base: mock.base, timeoutMs: 5000 })
    const session = cachedSession()
    const output = join(dir, 'retry.uomcap')
    mock.control.failWmsNext = 1
    const progress: CrawlProgress[] = []
    const result = await crawlToWorkspace({
      client,
      session,
      authFile: null,
      bbox: twoRootBBox(),
      output,
      qps: 200,
      size: 512,
      retries: 1,
      onProgress: (value) => progress.push(value),
    })
    // 第一 root 第 1 组失败后整 root 重试：1 + 6 = 7；第二 root 6；共 13。
    assert.equal(result.requests, 13)
    assert.equal(result.rootAttempts, 3)
    assert.equal(result.retries, 1)
    assert.equal(mock.counters['/map/airspace/wms'], 13)
    assert.ok(progress.some((value) => value.done === 0 && value.actualHttpRequests > 0 && value.actualHttpRequests < 7))
    assert.ok(progress.some((value) => value.done === 1 && value.actualHttpRequests === 7))
    assert.equal(progress.at(-1)?.phase, 'done')
    assert.equal(progress.at(-1)?.actualHttpRequests, 13)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('前几组返回 UOM 真实的 1-bit 空白 PNG 时不崩溃，后续组有数据则 root 正常完成', async () => {
  const mock = await startTestUom()
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-mixed-png-'))
  try {
    const client = new UomClient({ base: mock.base, timeoutMs: 5000 })
    const session = cachedSession()
    const output = join(dir, 'mixed.uomcap')
    mock.control.blankWmsGroups = [0, 1, 2, 4, 5]
    const result = await crawlToWorkspace({
      client,
      session,
      authFile: null,
      bbox: oneRootBBox(),
      output,
      qps: 200,
      size: 512,
      retries: 0,
    })
    assert.equal(result.total, 1)
    assert.equal(result.roots, 1)
    assert.equal(result.rootsEmpty, 0)
    assert.ok(result.cells > 0)
    assert.equal(result.requests, 6)
    assert.equal(result.rootAttempts, 1)
    assert.equal(mock.counters['/map/airspace/wms'], 6)
    const summary = inspectWorkspace(output)
    assert.equal(summary.state, 'completed')
    assert.equal(summary.rootChecks.hasData, 1)
    assert.equal(summary.rootChecks.empty, 0)
    assert.equal(summary.rootChecks.failed, 0)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('WMS PNG 解码失败归为不可重试的 WMS_PNG_DECODE_FAILED，不再空耗 root 重试', async () => {
  const mock = await startTestUom()
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-invalid-png-'))
  try {
    const client = new UomClient({ base: mock.base, timeoutMs: 5000 })
    const session = cachedSession()
    const output = join(dir, 'invalid.uomcap')
    mock.control.invalidPng = true
    let caught: unknown
    try {
      await crawlToWorkspace({
        client,
        session,
        authFile: null,
        bbox: oneRootBBox(),
        output,
        qps: 200,
        size: 512,
        retries: 5,
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof CrawlRootError)
    assert.equal(caught.code, 'WMS_PNG_DECODE_FAILED')
    assert.equal(caught.retryable, false)
    assert.match(caught.message, /WMS 返回的 PNG 无法解码：not a PNG file/)
    assert.equal(caught.partialProgress.rootAttempts, 1)
    assert.equal(caught.partialProgress.retries, 0)
    assert.equal(caught.partialProgress.actualHttpRequests, 1)
    assert.equal(mock.counters['/map/airspace/wms'], 1)
    const summary = inspectWorkspace(output)
    assert.equal(summary.state, 'incomplete')
    assert.equal(summary.rootChecks.failed, 1)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('抓取后的几何落在 WMS 瓦片真实经纬度范围（不再整体偏到南方）', async () => {
  const mock = await startTestUom()
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-geo-'))
  try {
    const client = new UomClient({ base: mock.base, timeoutMs: 5000 })
    const session = cachedSession()
    const output = join(dir, 'geo.uomcap')
    const result = await crawlToWorkspace({
      client,
      session,
      authFile: null,
      bbox: oneRootBBox(),
      output,
      qps: 200,
      size: 512,
      retries: 0,
    })
    assert.equal(result.roots, 1)
    assert.ok(result.cells > 0)
    const db = openWorkspace(output)
    try {
      const bounds = workspaceBounds(db)
      assert.ok(bounds, '工作文件应有几何边界')
      const tile = tileToLngLatBBox(9, 417, 209)
      // 旧实现：rootY=209 被当成等经纬网格块行号，纬度落到约 16.2–16.5°N；正确应在瓦片真实范围内。
      assert.ok(bounds.minLat >= tile.minLat - 1e-6, `minLat=${bounds.minLat} tileMin=${tile.minLat}`)
      assert.ok(bounds.maxLat <= tile.maxLat + 1e-6, `maxLat=${bounds.maxLat} tileMax=${tile.maxLat}`)
      assert.ok(bounds.minLng >= tile.minLng - 1e-6, `minLng=${bounds.minLng} tileMin=${tile.minLng}`)
      assert.ok(bounds.maxLng <= tile.maxLng + 1e-6, `maxLng=${bounds.maxLng} tileMax=${tile.maxLng}`)
      assert.ok(bounds.minLat > 30 && bounds.maxLat < 32, `纬度应在约 30–31.4°N，实际 ${bounds.minLat}–${bounds.maxLat}`)
      // mock 在每张瓦片中央 1/2 填充，边界应位于瓦片中部而非贴边。
      assert.ok(bounds.minLat > tile.minLat + 0.05)
      assert.ok(bounds.maxLat < tile.maxLat - 0.05)
      // 导出预检读到的 manifest bbox 必须同样落在真实纬度，而不是旧版的 16°N 附近。
      const plan = preflightDronePack(db, { name: 'geo', version: '1', minZoom: 3, maxZoom: 15 })
      assert.ok(plan.bbox[1] > 30.5 && plan.bbox[3] < 31.5, `导出 bbox 纬度=${plan.bbox[1]}–${plan.bbox[3]}`)
      const z15 = tileRangeForBBox(
        { minLng: plan.bbox[0], minLat: plan.bbox[1], maxLng: plan.bbox[2], maxLat: plan.bbox[3] },
        15,
      )
      assert.ok(z15.minY > 13300 && z15.maxY < 13600, `z15 瓦片行应为湖北一带（约 13393–13517），实际 ${z15.minY}–${z15.maxY}`)
      const meta = db.prepare('SELECT name, value FROM metadata').all() as { name: string; value: string }[]
      const gridVersion = meta.find((row) => row.name === 'uomcap:grid_version')?.value
      assert.equal(gridVersion, '2')
    } finally {
      db.close()
    }
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('旧版抓取工作文件（无网格版本）拒绝续传和导出，必须重新抓取', async () => {
  const mock = await startTestUom()
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-outdated-'))
  try {
    const client = new UomClient({ base: mock.base, timeoutMs: 5000 })
    const session = cachedSession()
    const output = join(dir, 'outdated.uomcap')
    const bbox = oneRootBBox()
    await crawlToWorkspace({ client, session, authFile: null, bbox, output, qps: 200, size: 512, retries: 0 })
    const db = openWorkspace(output)
    try {
      // 模拟旧版工作文件：没有 uomcap:grid_version 标记。
      db.prepare('DELETE FROM metadata WHERE name = ?').run('uomcap:grid_version')
      assert.throws(
        () => preflightDronePack(db, { name: 'old', version: '1' }),
        (error: unknown) => error instanceof AppError && error.code === 'WORKSPACE_GEOMETRY_OUTDATED',
      )
    } finally {
      db.close()
    }
    await assert.rejects(
      () => crawlToWorkspace({ client, session, authFile: null, bbox, output, qps: 200, size: 512, retries: 0, resume: true }),
      (error: unknown) => error instanceof AppError && error.code === 'RESUME_WORKSPACE_OUTDATED',
    )
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
