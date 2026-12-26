import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DiagnosticLogger, readLogEvents } from '../src/logging/logger.ts'
import { previewDiagnostics, sanitizeDiagnosticEvent } from '../src/logging/diagnostics.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'uomcap-log-'))
}

test('日志默认关闭、浏览器开关持久化、关闭后停止追加', () => {
  const dir = tempDir()
  try {
    const logger = new DiagnosticLogger({ dataDir: dir, runId: 'run-one' })
    logger.init()
    assert.equal(logger.getState().enabled, false)
    logger.info('test', 'should.not.exist', { message: 'not written' })
    assert.equal(existsSync(join(dir, 'logs')), false, 'disabled logger must not create log directory or file')
    assert.equal(existsSync(join(dir, 'logging.json')), false, 'default off must not pre-create state file')

    const enabled = logger.setEnabled(true)
    assert.equal(enabled.enabled, true)
    assert.match(enabled.currentFile ?? '', /^uom-.*\.jsonl$/)
    assert.ok(enabled.updatedAt)
    assert.equal(existsSync(join(dir, 'logging.json')), true)
    const state = JSON.parse(readFileSync(join(dir, 'logging.json'), 'utf8')) as { enabled: boolean }
    assert.equal(state.enabled, true)
    logger.info('test', 'sample.event', { result: 'ok' })
    const filesAfterEnable = logger.listFiles()
    assert.equal(filesAfterEnable.length, 1)
    const initialText = readFileSync(join(logger.logDir, filesAfterEnable[0].name), 'utf8')
    assert.match(initialText, /logging\.enabled/)
    assert.match(initialText, /sample\.event/)

    // 另一个实例模拟重启/CLI，必须读到同一目录的开关。
    const restarted = new DiagnosticLogger({ dataDir: dir, runId: 'run-two' })
    restarted.init()
    assert.equal(restarted.getState().enabled, true)
    restarted.info('test', 'restarted.event', {})
    const events = readLogEvents(join(dir, 'logs'))
    assert.ok(events.some((event) => event.runId === 'run-two' && event.event === 'restarted.event'))
    assert.ok(events.some((event) => event.runId === 'run-one' && event.event === 'runtime.started'))

    const beforeDisableLines = readLogEvents(join(dir, 'logs'), { limit: 2000 }).length
    restarted.setEnabled(false)
    const afterDisable = readLogEvents(join(dir, 'logs'), { limit: 2000 })
    assert.equal(afterDisable.length, beforeDisableLines + 1)
    assert.equal(afterDisable.at(-1)?.event, 'logging.disabled')
    restarted.info('test', 'after.disabled', {})
    assert.equal(readLogEvents(join(dir, 'logs'), { limit: 2000 }).length, afterDisable.length)
    assert.equal(JSON.parse(readFileSync(join(dir, 'logging.json'), 'utf8')).enabled, false)
    assert.equal(restarted.getState().enabled, false)
    assert.equal(restarted.getState().currentFile, null)
    assert.equal(restarted.getState().updatedAt, null)
    restarted.shutdown()
    logger.shutdown()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('日志脱敏：手机号掩码、token/验证码/图片隐藏；诊断预览再掩码家目录', () => {
  const dir = tempDir()
  try {
    const logger = new DiagnosticLogger({ dataDir: dir, runId: 'run-redact' })
    logger.init()
    logger.setEnabled(true)
    logger.info('auth', 'auth.redaction_test', {
      phone: '13800138000',
      mobile: '13912345678',
      sessionToken: 'session-token-secret',
      mapToken: 'map-token-secret',
      ticket: 'ticket-secret',
      captcha: 'ABCD',
      smsCode: '864209',
      image: 'data:image/jpeg;base64,/9j/mock-secret-image',
      url: 'https://example.invalid/?token=url-token-secret&ok=1',
      note: '联系 13800138000，Bearer bearer-secret',
      homePath: join(dir, 'workspaces', 'demo.uomcap'),
    })
    const files = logger.listFiles()
    const raw = files.map((file) => readFileSync(join(logger.logDir, file.name), 'utf8')).join('\n')
    for (const secret of [
      '13800138000',
      '13912345678',
      'session-token-secret',
      'map-token-secret',
      'ticket-secret',
      'ABCD',
      '864209',
      '/9j/mock-secret-image',
      'url-token-secret',
      'bearer-secret',
    ]) {
      assert.equal(raw.includes(secret), false, `raw log leaked ${secret}`)
    }
    assert.match(raw, /138\*\*\*\*8000/)
    assert.match(raw, /\[已隐藏\]/)

    const events = readLogEvents(logger.logDir, { flowId: undefined })
    const homeEvent = events.find((event) => event.event === 'auth.redaction_test')
    assert.ok(homeEvent)
    const preview = previewDiagnostics(logger.logDir, dir)
    const homeText = preview.text
    assert.equal(homeText.includes(dir), false)
    assert.match(homeText, /\[DATA_DIR\]|\[HOME\]/)

    // 事件结构公共字段固定。
    assert.equal(homeEvent.schemaVersion, 1)
    assert.equal(typeof homeEvent.ts, 'string')
    assert.equal(homeEvent.runId, 'run-redact')
    assert.equal(homeEvent.scope, 'auth')
    assert.equal(homeEvent.flowId, null)
    assert.equal(homeEvent.jobId, null)
    const sanitized = sanitizeDiagnosticEvent(homeEvent, dir)
    assert.equal(String(sanitized.homePath).includes(dir), false)
    logger.shutdown()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('清理日志会先轮转关闭当前文件，开启状态后续事件写入新文件', () => {
  const dir = tempDir()
  try {
    const logger = new DiagnosticLogger({ dataDir: dir, runId: 'run-clear' })
    logger.init()
    logger.setEnabled(true)
    logger.info('test', 'before.clear', {})
    const oldFiles = logger.listFiles().map((file) => file.name)
    assert.ok(oldFiles.length >= 1)
    const result = logger.clearLogs()
    assert.ok(result.removed >= 1)
    const filesAfter = logger.listFiles()
    assert.equal(filesAfter.length, 1, 'clear 后日志仍开启时应只有新的当前文件')
    assert.equal(oldFiles.includes(filesAfter[0].name), false)
    logger.info('test', 'after.clear', {})
    const current = readFileSync(join(logger.logDir, filesAfter[0].name), 'utf8')
    assert.match(current, /logging\.cleared/)
    assert.match(current, /after\.clear/)
    assert.equal(current.includes('before.clear'), false)
    assert.deepEqual(
      readdirSync(join(dir, 'logs')).filter((name) => name.endsWith('.jsonl')),
      filesAfter.map((file) => file.name),
    )
    logger.shutdown()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
