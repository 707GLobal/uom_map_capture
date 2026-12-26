import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBrowser } from '../src/web/open-browser.ts'
import { startWebServer } from '../src/web/server.ts'

test('openBrowser 使用 detached+ignore 并吞掉异步 error；同步失败返回 false', () => {
  const calls: { command: string; args: readonly string[]; options: any }[] = []
  let unrefed = false
  let errorHandler: ((...args: unknown[]) => void) | null = null
  const ok = openBrowser('http://127.0.0.1:4173', ((command: string, args: readonly string[], options: any) => {
    calls.push({ command, args, options })
    return {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        if (event === 'error') errorHandler = handler
      },
      unref: () => {
        unrefed = true
      },
    }
  }) as any)
  assert.equal(ok, true)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].args.includes('http://127.0.0.1:4173'))
  assert.equal(calls[0].options.detached, true)
  assert.equal(calls[0].options.stdio, 'ignore')
  assert.equal(unrefed, true)
  assert.doesNotThrow(() => errorHandler?.(new Error('spawn ENOENT')))
  assert.equal(
    openBrowser('http://127.0.0.1:4173', (() => {
      throw new Error('spawn unavailable')
    }) as any),
    false,
  )
})

test('端口占用时 startWebServer 拒绝且不调用 openBrowser', async () => {
  const blocker = createServer((_req, res) => res.end('busy'))
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()))
  const address = blocker.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-port-'))
  let opened = 0
  try {
    await assert.rejects(
      () => startWebServer({ port, dataDir: dir, openBrowser: () => { opened += 1 } }),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'EADDRINUSE',
    )
    assert.equal(opened, 0)
    assert.equal(existsSync(join(dir, 'logs')), false)
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})
