import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startTestUom } from './helpers/test-uom.ts'
import { UomClient } from '../src/fetch/upstream.ts'
import { CrawlRootError, crawlToWorkspace, type CrawlProgress } from '../src/fetch/crawl.ts'
import { emptySession, type UomSession } from '../src/fetch/auth.ts'
import { inspectWorkspace } from '../src/core/workspace.ts'
import { tileRangeForBBox, tileToLngLatBBox, type LngLatBBox } from '../src/core/bbox.ts'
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
    assert.equal(after.gridRoots, 2)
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
