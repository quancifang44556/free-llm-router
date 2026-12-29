import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'

import worker from '../src/index.js'
import { BodyTooLargeError, readBytesCapped, readJsonCapped, readTextCappedEx } from '../src/gateway/body.js'
import { createNodeRuntime } from '../src/server/env.js'
import { startServer } from '../src/server/index.js'
import { createNodeDurableObjectState } from '../src/server/storage.js'
import { TaskRunnerDO } from '../src/taskrunner/TaskRunnerDO.js'
import { computeCnAccountJitterSlot } from '../src/taskrunner/jitter.js'
import { planDaily, planIntlDaily } from '../src/taskrunner/plans.js'
import { WEB_CONVERSATIONS_URL } from '../src/upstream/webagent.js'

test('Worker 入口能在 workerd 中加载并响应健康检查', (t) => {
  // dry-run 只打包。让真实 workerd 加载全部导出，避免 Node 测试桩掩盖非法入口。
  const load = createRequire(path.resolve('package.json'))
  const dir = mkdtempSync(path.join(tmpdir(), 'flr-workerd-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  load('esbuild').buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import worker from './src/index.ts'
        export * from './src/index.ts'
        export default worker
        export const smoke = {
          async test(_, env, ctx) {
            const r = await worker.fetch(new Request('https://local.test/healthz'), env, ctx)
            if (!r.ok || !(await r.json()).ok) throw new Error('健康检查失败')
          }
        }
      `,
    },
    bundle: true, format: 'esm', external: ['cloudflare:workers'],
    loader: { '.html': 'text', '.txt': 'text', '.wasm': 'binary' },
    outfile: path.join(dir, 'worker.js'),
  })
  writeFileSync(path.join(dir, 'wrangler.json'), JSON.stringify({
    name: 'router', main: 'worker.js', compatibility_date: '2026-10-01', no_bundle: true,
  }))
  const result = spawnSync(load('workerd').default, ['test', 'wrangler.json'], {
    cwd: dir, encoding: 'utf8', timeout: 20_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

test('超限的克隆体读取不能等待原流被消费', async () => {
  // 路由需要先读完预检分支才能决定是否继续读原流。用一轮事件循环检测互等。
  for (const read of [readJsonCapped, readBytesCapped]) {
    const original = new Request('https://local.test/', { method: 'POST', body: '12345' })
    const probe = original.clone()
    const check = assert.rejects(read(probe, 4), BodyTooLargeError)
    const settled = await Promise.race([check.then(() => true), setImmediate(false)])
    assert.equal(await original.text(), '12345')
    await check
    assert.equal(settled, true, read.name)
    assert.equal(probe.body?.locked, false)
  }
  const original = new Response('12345')
  const preview = readTextCappedEx(original.clone(), 4)
  const result = await Promise.race([preview, setImmediate(null)])
  assert.equal(await original.text(), '12345')
  assert.deepEqual(result, { text: '1234', truncated: true })
})

async function localServer(t: TestContext): Promise<string> {
  t.mock.method(console, 'log', () => {})
  const { server, runtime } = startServer({
    host: '127.0.0.1', port: 0, autoCron: false, localMode: true, databasePath: ':memory:',
  })
  runtime.env.API_KEY = 'local-test'
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    runtime.db.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

for (const chunked of [false, true]) {
  test(`Node ${chunked ? '分块' : '定长'}上传超限时立即完整返回 413 并关闭连接`, async (t) => {
    const base = await localServer(t)
    const req = request(base + '/admin/update/config', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer local-test', connection: 'keep-alive',
        ...(chunked ? {} : { 'content-length': 16384 }),
      },
    })
    t.after(() => req.destroy())
    req.setTimeout(3000, () => req.destroy(new Error('服务端一直等待剩余请求体')))
    // 不发结束块，客户端等收到拒绝响应才停止上传。
    req.write(Buffer.alloc(chunked ? 8193 : 1))
    const [res] = await once(req, 'response')
    let text = ''
    for await (const chunk of res) text += chunk
    assert.equal(res.statusCode, 413)
    assert.match(JSON.parse(text).error.message, /8 KiB/)
    assert.equal(res.headers.connection, 'close')
  })
}

test('Node 下游在 SSE 首帧前断开时取消响应源', { timeout: 5000 }, async (t) => {
  const base = await localServer(t)
  const aborted = Promise.withResolvers<void>()
  let cancelled = 0
  t.mock.method(worker, 'fetch', (req: Request) => {
    req.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
    return new Response(new ReadableStream({ cancel() { cancelled++ } }), {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const req = request(base + '/v1/chat/completions')
  req.end()
  const [res] = await once(req, 'response')
  res.destroy()
  await aborted.promise
  await setImmediate()
  assert.equal(cancelled, 1)
})

test('Node 下游已断开时取消迟到的响应流', { timeout: 5000 }, async (t) => {
  const base = await localServer(t)
  const entered = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  let cancelled = 0
  t.mock.method(worker, 'fetch', async (req: Request) => {
    req.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
    entered.resolve()
    await aborted.promise
    // 等 close 事件分发完毕，再返回不依赖请求信号的流。
    await setImmediate()
    return new Response(new ReadableStream({ cancel() { cancelled++ } }))
  })
  const req = request(base + '/v1/chat/completions')
  req.on('error', () => {}) // 主动中断尚未收到响应头的请求会产生 ECONNRESET。
  req.end()
  await entered.promise
  req.destroy()
  await aborted.promise
  await setImmediate()
  await setImmediate()
  assert.equal(cancelled, 1)
})

for (const framing of ['content-length', 'transfer-encoding']) {
  test(`首块数据前上游报错，502 应完整可读且不沿用媒体响应头（${framing}）`, { timeout: 5000 }, async (t) => {
    const base = await localServer(t)
    t.mock.method(worker, 'fetch', () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error('上游读取失败')) },
    }), {
      status: 206, statusText: 'Partial Content',
      headers: {
        [framing]: framing === 'content-length' ? '128' : 'chunked',
        'content-type': 'audio/mpeg', 'content-encoding': 'gzip',
        'content-disposition': 'attachment', 'content-range': 'bytes 0-127/256',
        'accept-ranges': 'bytes', etag: '"media"', 'last-modified': 'Thu, 01 Jan 1970 00:00:00 GMT',
        'access-control-allow-origin': '*',
      },
    }))
    const req = request(base + '/admin/media/proxy', { headers: { connection: 'close' } })
    req.end()
    const [res] = await once(req, 'response')
    let text = ''
    for await (const chunk of res) text += chunk
    assert.equal(res.complete, true)
    assert.equal(res.statusCode, 502)
    assert.equal(res.statusMessage, 'Bad Gateway')
    assert.equal(text, 'Upstream streaming error')
    assert.equal(Number(res.headers['content-length']), Buffer.byteLength(text))
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8')
    assert.equal(res.headers['access-control-allow-origin'], '*')
    for (const header of ['content-encoding', 'content-disposition', 'content-range', 'accept-ranges',
      'etag', 'last-modified', 'transfer-encoding']) {
      assert.equal(res.headers[header], undefined, header)
    }
  })
}

test('Node alarm 执行中保留恢复记录，同一实例的后继调度不能重入', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const ctx = createNodeDurableObjectState({
    instanceId: 'task_runner:pending', db,
    async onAlarm() {
      if (++calls === 1) await gate.promise
    },
  })
  await ctx.storage.setAlarm(Date.now())
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(calls, 1)
  // 模拟重启扫描所见的持久状态。下一次调度故意复用同一时间戳。
  const pending = db.prepare('SELECT scheduled_time FROM system_alarms WHERE id = ?').get('task_runner:pending')
  await ctx.storage.setAlarm(1000)
  t.mock.timers.tick(1)
  await setImmediate()
  const whileRunning = calls
  gate.resolve()
  await setImmediate()
  t.mock.timers.tick(1)
  await setImmediate()
  assert.deepEqual([pending?.scheduled_time, whileRunning, calls], [1000, 1, 2])
  assert.equal(await ctx.storage.getAlarm(), null)
  assert.equal(ctx.__hasPendingAlarm(), false)
})

test('Node alarm 异常只重试未处理的调度，保留显式取消和重排', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'error', () => {})
  for (const next of [undefined, null, 90_000]) {
    const ctx = createNodeDurableObjectState({
      instanceId: 'task_runner:retry', db,
      async onAlarm() {
        if (next === null) await ctx.storage.deleteAlarm()
        else if (next !== undefined) await ctx.storage.setAlarm(next)
        throw new Error('模拟步骤异常')
      },
    })
    await ctx.storage.setAlarm(Date.now())
    t.mock.timers.tick(1)
    await setImmediate()
    assert.equal(await ctx.storage.getAlarm(), next === undefined ? Date.now() + 30_000 : next)
    assert.equal(ctx.__hasPendingAlarm(), next !== null)
    await ctx.storage.deleteAlarm()
  }
})

for (const stage of ['预检', '写日志']) {
  test(`TaskRunner 在${stage}时取消并立即重开，旧步骤不得覆盖新计划或改写其 alarm`, async (t) => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    const uid = 'restart'
    const ctx = createNodeDurableObjectState({ instanceId: 'task_runner:' + uid, db })
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await gate.promise
    }
    const pool = {
      async listAccounts() {
        if (stage === '预检') await pause()
        return [{ uid, checkinBlockedUntil: Date.now() + 60_000 }]
      },
      appendLog: pause,
    }
    const runner = new TaskRunnerDO(ctx, {
      ACCOUNT_POOL: { idFromName: String, get: () => pool },
    } as never)
    const context = { uid, realm: 'cn', nickname: '', accessToken: '', triggeredBy: 'cron' } as const
    const first = { action: 'checkin', code: 'checkin', delayMs: 1000 }
    const next = { action: 'balance', code: '_probe', delayMs: 0 }
    // 多步会重排，末步会写日志。固定同一时刻重开，不能依赖毫秒时间戳区分两轮。
    const steps = stage === '预检' ? [first, next] : [first]
    await runner.start(uid, steps, context, Date.now(), 'daily')
    const old = runner.alarm()
    await entered.promise
    // 日志可以等待，但在调用日志接口前末步必须已提交。
    const beforeCancel = await runner.status(uid)
    await runner.cancel(uid)
    const replacement = await runner.start(uid, [next], context, Date.now(), 'growth')
    gate.resolve()
    await old
    assert.equal(beforeCancel?.finished, stage === '写日志')
    assert.deepEqual(await runner.status(uid), replacement)
    assert.equal(await ctx.storage.getAlarm(), Date.now())
  })
}

// 只替换时钟和账号池，实际唤醒、进度写入、重试均经过 Node 适配器与 TaskRunnerDO。
const uid = 'task-test'
const context = { uid, realm: 'cn', nickname: '', accessToken: '', triggeredBy: 'cron' } as const
const first = { action: 'checkin', code: 'first', delayMs: 45_000 }
const second = { action: 'checkin', code: 'second', delayMs: 0 }

function taskFixture(t: TestContext, db = new DatabaseSync(':memory:')) {
  t.after(() => {
    try { db.close() } catch {}
  })
  const calls = { alarms: 0, checks: 0 }
  const pool = {
    async listAccounts() {
      calls.checks++
      // 签到已暂停，无须读凭据或访问网络。
      return [{ uid, checkinBlockedUntil: Date.now() + 60_000 }]
    },
    async appendLog() {},
  }
  const env = { ACCOUNT_POOL: { idFromName: String, get: () => pool } } as never
  const ctx = createNodeDurableObjectState({
    instanceId: 'task_runner:' + uid, db,
    async onAlarm() {
      calls.alarms++
      await runner.alarm()
    },
  })
  let runner = new TaskRunnerDO(ctx, env)
  return {
    ctx, db, calls, pool, runner,
    coldRunner() {
      runner = new TaskRunnerDO(ctx, env)
      return runner
    },
    start(steps = [first, second]) { return runner.start(uid, steps, context, Date.now(), 'daily') },
  }
}

async function tick(t: TestContext, ms: number) {
  t.mock.timers.tick(ms)
  await setImmediate()
}

// 仅挂起第一次调用的返回值，保证并发操作能读到实际 SQLite 状态。
function pauseAfterCall(t: TestContext, target: any, key: string) {
  const read = target[key].bind(target)
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  t.mock.method(target, key, async (...args: unknown[]) => {
    const snapshot = await read(...args)
    entered.resolve()
    await gate.promise
    return snapshot
  }, { times: 1 })
  return { entered: entered.promise, release: gate.resolve }
}

test('进度重读后取消仍保留本步结果，不能恢复旧队列或阻止重开', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { ctx, runner, start } = taskFixture(t)
  const pending = pauseAfterCall(t, runner, 'loadFresh')
  await start()
  t.mock.timers.tick(1)
  await pending.entered
  await runner.cancel(uid)
  pending.release()
  await setImmediate()
  const status = await runner.status(uid)
  assert.equal(status?.cancelRequested, true)
  assert.equal(status?.finished, true)
  assert.equal(status?.lastError, 'cancelled')
  assert.deepEqual(status?.queue, [])
  assert.deepEqual(status?.done.map((step) => step.code), ['first'])
  assert.equal(await ctx.storage.getAlarm(), null)
  assert.equal(ctx.__hasPendingAlarm(), false)
  const replacement = await runner.start(uid, [second], context, Date.now(), 'growth')
  assert.equal(replacement.plan, 'growth')
  assert.equal(replacement.done.length, 0)
})

test('旧步骤与取消同时提交，紧接的 start 只能创建新计划', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { ctx, runner, start } = taskFixture(t)
  const pending = pauseAfterCall(t, runner, 'loadFresh')
  await start()
  t.mock.timers.tick(1)
  await pending.entered
  const cancel = runner.cancel(uid)
  pending.release()
  await cancel
  const replacement = await runner.start(uid, [second], context, Date.now(), 'growth')
  await setImmediate()
  assert.equal(replacement.plan, 'growth')
  assert.deepEqual(replacement.done, [])
  assert.deepEqual(await runner.status(uid), replacement)
  assert.equal(await ctx.storage.getAlarm(), Date.now())
})

for (const failure of ['处理器异常', '确认删除失败']) {
  test(`SQLite 暂时只读且${failure}，重试写入失败仍应保留延迟唤醒`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    t.mock.method(console, 'error', () => {})
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    let calls = 0
    const ctx = createNodeDurableObjectState({
      instanceId: 'task_runner:readonly', db,
      onAlarm() {
        calls++
        if (calls === 1 && failure === '处理器异常') throw new Error('暂时失败')
      },
    })
    await ctx.storage.setAlarm(Date.now())
    db.exec('PRAGMA query_only=ON')
    await tick(t, 1)
    assert.equal(calls, 1)
    assert.equal(ctx.__hasPendingAlarm(), true)
    assert.ok(db.prepare('SELECT id FROM system_alarms').get())
    db.exec('PRAGMA query_only=OFF')
    await tick(t, 29_999)
    assert.equal(calls, 1)
    await tick(t, 1)
    assert.equal(calls, 2)
    assert.equal(await ctx.storage.getAlarm(), null)
    assert.equal(ctx.__hasPendingAlarm(), false)
  })
}

function rejectProgress(db: DatabaseSync) {
  db.exec(`CREATE TRIGGER fail_progress BEFORE UPDATE ON task_progress
           BEGIN SELECT RAISE(FAIL, '模拟进度落库失败'); END`)
}

function mockCheckin(t: TestContext, pool: object) {
  Object.assign(pool, {
    async listAccounts() { return [{ uid }] },
    async getCredential() { return { accessToken: 'local-test' } },
    async noteCheckinDone() {},
  })
  return t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0, data: { credit: 1 } }))
}

async function cancelDuringCheckin(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'error', () => {})
  const task = taskFixture(t)
  const requests = mockCheckin(t, task.pool)
  const log = t.mock.method(task.pool, 'appendLog')
  // 已完成模拟签到，但业务函数尚未把结果交给运行器，此时取消一定先于待提交结果。
  const action = pauseAfterCall(t, task.pool, 'noteCheckinDone')
  await task.start()
  t.mock.timers.tick(1)
  await action.entered
  await task.runner.cancel(uid)
  assert.equal(await task.ctx.storage.getAlarm(), null)
  return { ...task, requests, log, release: action.release }
}

for (const fault of ['写入失败', '重读失败', '补录和调度均只读']) {
  test(`执行中取消后${fault}，延迟重试只补录本步一次`, async (t) => {
    const { ctx, runner, db, calls, requests, log, release } = await cancelDuringCheckin(t)
    if (fault === '写入失败') rejectProgress(db)
    else if (fault === '重读失败') {
      t.mock.method(runner as any, 'loadFresh', async () => { throw new Error('暂时无法重读') }, { times: 1 })
    } else db.exec('PRAGMA query_only=ON')
    release()
    await setImmediate()
    const cancelled = await runner.status(uid)
    assert.equal(cancelled?.cancelRequested, true)
    assert.deepEqual(cancelled?.done, [])
    assert.equal(ctx.__hasPendingAlarm(), true)
    if (fault !== '补录和调度均只读') assert.equal(await ctx.storage.getAlarm(), Date.now() + 30_000)
    else {
      // 没有持久化唤醒时仍须保留内存定时器，持续只读也不能忙循环或被回收。
      assert.equal(await ctx.storage.getAlarm(), null)
      await tick(t, 30_000)
      assert.equal(ctx.__hasPendingAlarm(), true)
      db.exec('PRAGMA query_only=OFF')
    }
    if (fault === '写入失败') db.exec('DROP TRIGGER fail_progress')
    await tick(t, 29_999)
    assert.deepEqual(await runner.status(uid), cancelled)
    await tick(t, 1)
    const saved = await runner.status(uid)
    assert.equal(saved?.cancelRequested, true)
    assert.equal(saved?.lastError, 'cancelled')
    assert.equal(saved?.finished, true)
    assert.deepEqual(saved?.queue, [])
    assert.deepEqual(saved?.done.map((step) => [step.code, step.ok]), [['first', true]])
    assert.equal(await ctx.storage.getAlarm(), null)
    assert.equal(ctx.__hasPendingAlarm(), false)
    await tick(t, 60_000)
    assert.deepEqual(await runner.status(uid), saved)
    assert.equal(calls.alarms, fault === '补录和调度均只读' ? 3 : 2)
    assert.equal(requests.mock.callCount(), 1)
    assert.equal(log.mock.callCount(), 0)
  })
}

for (const operation of ['再次取消', '预约新计划', '新计划写入失败']) {
  test(`取消后的结果等待补录时${operation}，不得残留旧唤醒或污染新队列`, async (t) => {
    const task = await cancelDuringCheckin(t)
    const { ctx, runner, db, requests, calls, release } = task
    rejectProgress(db)
    release()
    await setImmediate()
    db.exec('DROP TRIGGER fail_progress')
    if (operation !== '预约新计划') {
      if (operation === '再次取消') await runner.cancel(uid)
      else {
        failStart(t, task, 'writeProgress')
        await assert.rejects(runner.start(uid, [second], context, Date.now(), 'growth'), /启动失败 writeProgress/)
      }
      assert.equal((await runner.status(uid))?.cancelRequested, true)
      assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['first'])
      assert.equal(ctx.__hasPendingAlarm(), false)
    } else {
      const due = Date.now() + 60_000
      const next = await runner.start(uid, [second], context, Date.now(), 'growth', due)
      assert.equal(next.plan, 'growth')
      assert.deepEqual(next.done, [])
      assert.equal(await ctx.storage.getAlarm(), due)
    }
    const state = await runner.status(uid)
    await tick(t, 30_000)
    assert.deepEqual(await runner.status(uid), state)
    assert.equal(calls.alarms, 1)
    assert.equal(requests.mock.callCount(), 1)
  })
}

test('补录重读在新计划启动后才失败，不能覆盖新计划的预约', async (t) => {
  const { ctx, runner, db, requests, release } = await cancelDuringCheckin(t)
  rejectProgress(db)
  release()
  await setImmediate()
  db.exec('DROP TRIGGER fail_progress')
  const read = Promise.withResolvers<never>()
  const pending = t.mock.method(runner as any, 'loadFresh', () => read.promise, { times: 1 })
  await tick(t, 30_000)
  assert.equal(pending.mock.callCount(), 1)
  const due = Date.now() + 60_000
  const next = await runner.start(uid, [second], context, Date.now(), 'growth', due)
  read.reject(new Error('旧补录重读失败'))
  await setImmediate()
  assert.equal(await ctx.storage.getAlarm(), due)
  await tick(t, 30_000)
  assert.deepEqual(await runner.status(uid), next)
  assert.equal(requests.mock.callCount(), 1)
  await tick(t, 30_000)
  assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['second'])
  assert.equal(requests.mock.callCount(), 2)
})

for (const final of [true, false]) {
  test(`${final ? '末步' : '中间步'}写进度失败，重试必须从已提交队列继续`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    t.mock.method(console, 'error', () => {})
    const { ctx, db, runner, calls, start } = taskFixture(t)
    await start(final ? [first] : [first, second])
    const initial = await runner.status(uid)
    rejectProgress(db)
    await tick(t, 1)
    const completedAt = Date.now()
    assert.deepEqual(await runner.status(uid), initial)
    assert.equal(await ctx.storage.getAlarm(), Date.now() + 30_000)
    db.exec('DROP TRIGGER fail_progress')
    await tick(t, 30_000)
    const saved = await runner.status(uid)
    assert.deepEqual(saved?.done.map((step) => step.code), ['first'])
    assert.equal(saved?.finished, final)
    assert.deepEqual(saved?.queue, final ? [] : [second])
    // 业务已完成，重试写入不能重算间隔或再做一遍预检。
    assert.equal(await ctx.storage.getAlarm(), final ? null : completedAt + 45_000)
    assert.equal(calls.checks, 1)
    assert.equal(calls.alarms, 2)
  })
}

test('只读故障恢复后，等待重试的任务不能被回收，取消后不再唤醒', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
  const rt = createNodeRuntime(':memory:')
  t.after(() => rt.db.close())
  const checks = t.mock.fn(async () => [{ uid, checkinBlockedUntil: Date.now() + 60_000 }])
  t.mock.method(rt.accountPoolNamespace, 'get', () => ({ listAccounts: checks }) as never)
  const ns = rt.taskRunnerNamespace
  const runner = ns.get(uid)
  await runner.start(uid, [first, second], context, Date.now(), 'daily')
  rt.db.exec('PRAGMA query_only=ON')
  await tick(t, 1)
  rt.db.exec('PRAGMA query_only=OFF')
  assert.equal(ns.pruneIdle(-1), 0)
  assert.equal(ns.get(uid), runner)
  await runner.cancel(uid)
  assert.equal(ns.pruneIdle(-1), 1)
  await tick(t, 30_000)
  assert.equal(checks.mock.callCount(), 1)
})

test('单步执行中重复 start 不应补排第二次唤醒', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { ctx, calls, pool, start } = taskFixture(t)
  const pending = pauseAfterCall(t, pool, 'listAccounts')
  await start([first])
  t.mock.timers.tick(1)
  await pending.entered
  await start([first])
  pending.release()
  await tick(t, 1)
  await tick(t, 1)
  assert.equal(calls.alarms, 1)
  assert.equal(ctx.__hasPendingAlarm(), false)
})

test('重复 start 的空 alarm 查询迟到，不能覆盖已提交的 45 秒间隔', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { ctx, calls, start } = taskFixture(t)
  await start()
  await ctx.storage.deleteAlarm()
  const pending = pauseAfterCall(t, ctx.storage, 'getAlarm')
  const duplicate = start()
  await pending.entered
  // 查询未返回时另一次唤醒先完成步骤并排好后继。
  await ctx.storage.setAlarm(Date.now())
  await tick(t, 1)
  const due = Date.now() + 45_000
  assert.equal(await ctx.storage.getAlarm(), due)
  pending.release()
  await duplicate
  assert.equal(await ctx.storage.getAlarm(), due)
  await tick(t, 44_999)
  assert.equal(calls.checks, 1)
  await tick(t, 1)
  assert.equal(calls.checks, 2)
})

test('进度已提交而后继 alarm 尚未写入，冷恢复仍须等待完整间隔', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const dir = mkdtempSync(path.join(tmpdir(), 'flr-alarm-'))
  const file = path.join(dir, 'snapshot.sqlite')
  const { ctx, db, start } = taskFixture(t)
  await start()
  const setAlarm = ctx.storage.setAlarm.bind(ctx.storage)
  t.mock.method(ctx.storage, 'setAlarm', async (when: number) => {
    // 此刻进度已前进，system_alarms 仍指向第一步，复制这份真实的重启现场。
    db.prepare('VACUUM INTO ?').run(file)
    await setAlarm(when)
  }, { times: 1 })
  await tick(t, 1)
  const due = Date.now() + 45_000
  await ctx.storage.deleteAlarm()
  const coldDb = new DatabaseSync(file)
  const cold = taskFixture(t, coldDb)
  // 注册在 taskFixture 之后：Node 24 t.after 按 LIFO 或确保先关库再删目录（taskFixture 已负责 db.close）
  t.after(() => {
    try { coldDb.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  assert.deepEqual((await cold.runner.status(uid))?.queue, [second])
  assert.equal(await cold.ctx.storage.getAlarm(), 1000)
  await tick(t, 1)
  assert.equal(cold.calls.checks, 0)
  assert.equal(await cold.ctx.storage.getAlarm(), due)
  await tick(t, 44_998)
  assert.equal(cold.calls.checks, 0)
  await tick(t, 1)
  assert.equal(cold.calls.checks, 1)
  assert.equal((await cold.runner.status(uid))?.finished, true)
})

test('冷加载读到旧快照后被取消，不得再发起预检或执行动作', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { ctx, start, calls, coldRunner } = taskFixture(t)
  await start()
  const cold = coldRunner()
  const pending = pauseAfterCall(t, cold, 'load')
  t.mock.timers.tick(1)
  await pending.entered
  await cold.cancel(uid)
  pending.release()
  await setImmediate()
  assert.equal(calls.checks, 0)
  const state = await cold.status(uid)
  assert.equal(state?.cancelRequested, true)
  assert.deepEqual(state?.done, [])
  assert.equal(ctx.__hasPendingAlarm(), false)
})

test('Cron 未来错峰预约不得把刚启动的任务误判为陈旧', async (t) => {
  const now = Date.UTC(2026, 10, 26, 0)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  t.mock.method(console, 'log', () => {})
  const rt = createNodeRuntime(':memory:')
  t.after(() => rt.db.close())
  const account = 'slot-1'
  const slot = computeCnAccountJitterSlot(account, now)
  assert.equal(slot.slotHour, 8)
  assert.ok(slot.delayMs > 30 * 60_000)
  const pool = rt.accountPoolNamespace.get('cn')
  await pool.setRoutingConfig({ autoTaskCron: true, autoRefreshCredential: false, cnTaskJitter: true })
  await pool.createAccount({ uid: account, realm: 'cn', provider: 'buddy', nickname: '' }, now)
  const runner = rt.taskRunnerNamespace.get(account)
  const running = await runner.start(account, [first], { ...context, uid: account }, now, 'growth')
  await worker.scheduled({ cron: '0 * * * *', scheduledTime: now } as never, rt.env, {} as never)
  assert.deepEqual(await runner.status(account), running)
})

function mockIntlRequests(t: TestContext) {
  const requests = { prompts: 0, balances: 0 }
  const link = 'https://local.test/acp'
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const ok = (data: unknown) => Response.json({ code: 0, data })
    if (url === WEB_CONVERSATIONS_URL) return ok({ id: 'local' })
    if (url === WEB_CONVERSATIONS_URL + 'local/session') return ok({ link, token: 'local-test' })
    if (url === WEB_CONVERSATIONS_URL + 'local') return ok({ status: 'completed' })
    if (url === link && init?.method === 'GET') {
      return new Response(null, { headers: { 'Acp-Connection-Id': 'local' } })
    }
    if (url === link) {
      if (JSON.parse(String(init?.body)).method === 'session/prompt') requests.prompts++
      return new Response(null, { status: 202 })
    }
    if (url.endsWith('/v2/billing/meter/get-user-resource')) {
      requests.balances++
      return ok({ Response: { Data: { Accounts: [] } } })
    }
    throw new Error('未预期的模拟请求')
  })
  return requests
}

test('国际版计划连续三次进度写入失败，预检、取凭据和对话各执行一次', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'error', () => {})
  const { ctx, runner, db, calls, pool } = taskFixture(t)
  const credential = t.mock.fn(async () => ({ accessToken: 'local-test' }))
  // 故意不回显当天标记，以便单独验证同一实例的重试不会再次进入业务路径。
  Object.assign(pool, {
    getCredential: credential, async noteIntlChatDone() {},
    async updateBalance() {}, async clearHardIfRecovered() {},
  })
  const requests = mockIntlRequests(t)
  const steps = planIntlDaily()
  await runner.start(uid, steps, { ...context, realm: 'global' }, Date.now(), 'intlDaily')
  rejectProgress(db)
  for (const delay of [1, 30_000, 30_000]) {
    await tick(t, delay)
    assert.equal((await runner.status(uid))?.done.length, 0)
    assert.equal(await ctx.storage.getAlarm(), Date.now() + 30_000)
  }
  db.exec('DROP TRIGGER fail_progress')
  await tick(t, 30_000)
  assert.deepEqual([requests.prompts, calls.checks, credential.mock.callCount()], [1, 1, 1])
  assert.equal((await runner.status(uid))?.done[0]?.ok, true)
  // 等待间隔早已过去，写入恢复后应直接唤起余额收尾。
  await tick(t, 1)
  const status = await runner.status(uid)
  assert.equal(status?.finished, true)
  assert.deepEqual(status?.done.map((step) => [step.action, step.ok]), [['webDailyChat', true], ['balance', true]])
  assert.deepEqual(requests, { prompts: 1, balances: 1 })
  assert.equal(ctx.__hasPendingAlarm(), false)
})

test('国际版冷恢复回读账号当日完成标记，跳过已完成的网页对话', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'log', () => {})
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('不应发送对话') })
  const rt = createNodeRuntime(':memory:')
  t.after(() => rt.db.close())
  const pool = rt.accountPoolNamespace.get('global')
  await pool.createAccount({ uid, nickname: '', realm: 'global', provider: 'workbuddy' }, Date.now())
  const ctx = createNodeDurableObjectState({
    instanceId: 'task_runner:' + uid, db: rt.db, onAlarm: () => cold.alarm(),
  })
  const warm = new TaskRunnerDO(ctx, rt.env)
  await warm.start(uid, planIntlDaily(), { ...context, realm: 'global', accessToken: 'local-test' }, Date.now(), 'intlDaily')
  // 账号池已记录成功，进程在写入步骤进度前中断。
  await pool.noteIntlChatDone(uid, Date.now())
  const cold = new TaskRunnerDO(ctx, rt.env)
  await tick(t, 1)
  const status = await cold.status(uid)
  assert.equal(network.mock.callCount(), 0)
  assert.equal(status?.done[0]?.ok, true)
  assert.equal(status?.queue[0]?.action, 'balance')
})

test('国际版冷恢复预检失败保留队首，恢复后只回读完成标记', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
  const { ctx, runner, db, pool, coldRunner } = taskFixture(t)
  const rt = createNodeRuntime(':memory:')
  t.after(() => rt.db.close())
  const accounts = rt.accountPoolNamespace.get('global')
  await accounts.createAccount({ uid, nickname: '', realm: 'global', provider: 'workbuddy' }, Date.now())
  const credential = t.mock.fn(async () => ({ accessToken: 'local-test' }))
  const requests = mockIntlRequests(t)
  Object.assign(pool, {
    getCredential: credential, noteIntlChatDone: accounts.noteIntlChatDone,
    listAccounts: accounts.listAccounts,
  })
  const steps = planIntlDaily()
  await runner.start(uid, steps, { ...context, realm: 'global' }, Date.now(), 'intlDaily')
  rejectProgress(db)
  await tick(t, 1)
  assert.ok((await accounts.listAccounts('global', Date.now()))[0]?.lastIntlChatDay)
  db.exec('DROP TRIGGER fail_progress')
  const cold = coldRunner()
  t.mock.method(pool, 'listAccounts', async () => { throw new Error('账号池暂不可读') }, { times: 1 })
  await tick(t, 30_000)
  assert.deepEqual([requests.prompts, credential.mock.callCount()], [1, 1])
  assert.deepEqual((await cold.status(uid))?.queue, steps)
  assert.equal(await ctx.storage.getAlarm(), Date.now() + 30_000)
  await tick(t, 30_000)
  const saved = await cold.status(uid)
  assert.deepEqual(saved?.done.map((step) => [step.action, step.ok]), [['webDailyChat', true]])
  assert.equal(saved?.queue[0]?.action, 'balance')
  assert.deepEqual([requests.prompts, credential.mock.callCount()], [1, 1])
})

test('普通签到预检失败仍按原流程取凭据并执行', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'warn', () => {})
  const { pool, runner, start } = taskFixture(t)
  const requests = mockCheckin(t, pool)
  t.mock.method(pool, 'listAccounts', async () => { throw new Error('账号池暂不可读') })
  await start([first])
  await tick(t, 1)
  assert.equal(requests.mock.callCount(), 1)
  assert.equal((await runner.status(uid))?.done[0]?.ok, true)
})

test('取消合并待提交结果一次，重开同名步骤不能复用旧结果', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'error', () => {})
  const { runner, db, ctx, calls, start } = taskFixture(t)
  await start()
  rejectProgress(db)
  await tick(t, 1)
  db.exec('DROP TRIGGER fail_progress')
  await runner.cancel(uid)
  const cancelled = await runner.status(uid)
  assert.equal(cancelled?.cancelRequested, true)
  assert.deepEqual(cancelled?.done.map((item) => item.code), ['first'])
  assert.deepEqual(cancelled?.queue, [])
  assert.equal(ctx.__hasPendingAlarm(), false)
  await start([first])
  await tick(t, 1)
  const next = await runner.status(uid)
  assert.equal(calls.checks, 2)
  assert.equal(next?.finished, true)
  assert.equal(next?.done.length, 1)
})

test('真实账号池在进度提交前无完成日志，多次失败恢复后仅有一条', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
  const rt = createNodeRuntime(':memory:')
  t.after(() => rt.db.close())
  const pool = rt.accountPoolNamespace.get('cn')
  await pool.createAccount({ uid, nickname: '', realm: 'cn', provider: 'buddy' }, Date.now())
  await pool.noteCheckinSecurityBlocked(uid, Date.now())
  const logs = async () => (await pool.readLogs()).filter((log) => log.type === 'task' && log.uid === uid)
  const runner = rt.taskRunnerNamespace.get(uid)
  await runner.start(uid, [first], context, Date.now(), 'daily')
  rejectProgress(rt.db)
  for (const delay of [1, 30_000, 30_000]) {
    await tick(t, delay)
    assert.equal((await runner.status(uid))?.finished, false)
    assert.equal((await logs()).length, 0)
  }
  rt.db.exec('DROP TRIGGER fail_progress')
  await tick(t, 30_000)
  assert.equal((await runner.status(uid))?.finished, true)
  await tick(t, 30_000)
  assert.deepEqual((await logs()).map((log) => [log.model, log.status]), [['TaskRunner/daily', 200]])
})

test('完成日志写入异常只告警，不能回滚已完成进度或重试动作', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const warn = t.mock.method(console, 'warn', () => {})
  const { pool, runner, ctx, calls, start } = taskFixture(t)
  const append = t.mock.method(pool, 'appendLog', async () => { throw new Error('模拟日志表不可写') })
  await start([first])
  await tick(t, 1)
  await tick(t, 30_000)
  assert.equal((await runner.status(uid))?.finished, true)
  assert.equal(append.mock.callCount(), 1)
  assert.equal(warn.mock.callCount(), 1)
  assert.equal(calls.checks, 1)
  assert.equal(ctx.__hasPendingAlarm(), false)
})

for (const doubleFailure of [false, true]) {
  test(`首次 alarm 插入失败${doubleFailure ? '且进度回滚不可写' : ''}，不得遗留僵尸队列`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    const { ctx, db, runner, calls, start } = taskFixture(t)
    db.exec(`CREATE TRIGGER fail_alarm BEFORE INSERT ON system_alarms
             BEGIN SELECT RAISE(FAIL, '模拟首次调度失败'); END`)
    if (doubleFailure) rejectProgress(db)
    await assert.rejects(start(), /模拟首次调度失败/)
    const status = await runner.status(uid)
    assert.ok(status === undefined || (status.finished && status.queue.length === 0))
    assert.equal(await ctx.storage.getAlarm(), null)
    assert.equal(ctx.__hasPendingAlarm(), false)
    db.exec('DROP TRIGGER fail_alarm')
    if (doubleFailure) db.exec('DROP TRIGGER fail_progress')
    await runner.alarm()
    assert.equal(calls.checks, 0)
    const growth = await runner.start(uid, [second], context, Date.now(), 'growth')
    assert.equal(growth.plan, 'growth')
    assert.equal(await ctx.storage.getAlarm(), Date.now())
    await tick(t, 1)
    assert.deepEqual((await runner.status(uid))?.done.map((item) => item.code), ['second'])
  })
}

test('首次唤醒先到时等待启动提交完成，不能提前消费 alarm', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { ctx, runner, calls, start } = taskFixture(t)
  const pending = pauseAfterCall(t, ctx.storage, 'put')
  const opening = start([first])
  await pending.entered
  await tick(t, 1)
  assert.equal(calls.checks, 0)
  pending.release()
  await opening
  await setImmediate()
  assert.equal(calls.alarms, 1)
  assert.equal(calls.checks, 1)
  assert.equal((await runner.status(uid))?.finished, true)
  assert.equal(ctx.__hasPendingAlarm(), false)
})

test('首次唤醒已安排但新队列写入失败，撤销唤醒并保留上次完成状态', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { ctx, db, runner, calls, start } = taskFixture(t)
  await start([first])
  await tick(t, 1)
  const previous = await runner.status(uid)
  rejectProgress(db)
  await assert.rejects(start([second]), /模拟进度落库失败/)
  assert.equal(await ctx.storage.getAlarm(), null)
  assert.equal(ctx.__hasPendingAlarm(), false)
  assert.deepEqual(await runner.status(uid), previous)
  await tick(t, 1)
  assert.equal(calls.alarms, 1)
})

const startStages = ['setAlarm', 'context', 'currentUid', 'writeProgress'] as const

function failStart(t: TestContext, { db, ctx }: ReturnType<typeof taskFixture>, stage: typeof startStages[number]) {
  if (stage === 'setAlarm') {
    db.exec(`CREATE TRIGGER fail_start BEFORE INSERT ON system_alarms
             BEGIN SELECT RAISE(FAIL, '启动失败 setAlarm'); END`)
  } else if (stage === 'writeProgress') {
    // 只拦新计划，允许旧计划提交，包括此前因数据库异常而积压的结果。
    db.exec(`CREATE TRIGGER fail_start BEFORE INSERT ON task_progress
             WHEN json_extract(NEW.payload, '$.plan') = 'growth'
             BEGIN SELECT RAISE(FAIL, '启动失败 writeProgress'); END`)
  } else {
    const put = ctx.storage.put.bind(ctx.storage)
    let injected = false
    t.mock.method(ctx.storage, 'put', async (key: string, value: unknown) => {
      await put(key, value)
      // 模拟数据已写入但确认失败，连本次报错的键也须恢复。
      if (key === stage && !injected) {
        injected = true
        throw new Error('启动失败 ' + key)
      }
    })
  }
}

for (const history of [false, true]) {
  for (const stage of startStages) {
    test(`${history ? '有历史任务' : '首次启动'}在 ${stage} 失败，完整恢复上下文与调度`, async (t) => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
      const task = taskFixture(t)
      const { ctx, runner } = task
      const previous = { ...context, nickname: '原昵称' }
      if (history) {
        await runner.start(uid, [first], previous, Date.now(), 'daily')
        await tick(t, 1)
      }
      const before = await runner.status(uid)
      failStart(t, task, stage)
      await assert.rejects(
        runner.start(uid, [second], { ...context, nickname: '新昵称' }, Date.now(), 'growth'),
        new RegExp('启动失败 ' + stage),
      )
      assert.deepEqual(await ctx.storage.get('context'), history ? previous : undefined)
      assert.equal(await ctx.storage.get('currentUid'), history ? uid : undefined)
      assert.deepEqual(await runner.status(uid), before)
      assert.equal(await ctx.storage.getAlarm(), null)
      assert.equal(ctx.__hasPendingAlarm(), false)
    })
  }
}

test('单个键回滚报错仍恢复其余键和唤醒，并保留原始启动异常', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const task = taskFixture(t)
  const { ctx, runner } = task
  const warn = t.mock.method(console, 'warn', () => {})
  failStart(t, task, 'writeProgress')
  const remove = ctx.storage.delete.bind(ctx.storage)
  t.mock.method(ctx.storage, 'delete', async (key: string) => {
    await remove(key)
    throw new Error('回滚确认失败')
  }, { times: 1 })
  await assert.rejects(runner.start(uid, [second], context, Date.now(), 'growth'), /启动失败 writeProgress/)
  assert.equal(warn.mock.callCount(), 1)
  assert.equal(await ctx.storage.get('context'), undefined)
  assert.equal(await ctx.storage.get('currentUid'), undefined)
  assert.equal(ctx.__hasPendingAlarm(), false)
})

async function pendingForHalfHour(t: TestContext, steps: typeof first[]) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'error', () => {})
  const task = taskFixture(t)
  const requests = mockCheckin(t, task.pool)
  const log = t.mock.method(task.pool, 'appendLog')
  await task.start(steps)
  rejectProgress(task.db)
  await tick(t, 1)
  for (let i = 0; i < 60; ++i) await tick(t, 30_000)
  assert.equal(task.calls.alarms, 61)
  assert.equal(requests.mock.callCount(), 1)
  assert.equal(log.mock.callCount(), 0)
  assert.deepEqual((await task.runner.status(uid))?.done, [])
  return { ...task, requests, log }
}

test('中间步积压超过半小时，启动先补交且保留旧队列和原定间隔', async (t) => {
  const { ctx, runner, db, requests, log } = await pendingForHalfHour(t, [first, second])
  const open = () => runner.start(uid, [first], context, Date.now(), 'growth')
  const retryAt = await ctx.storage.getAlarm()
  await assert.rejects(open(), /模拟进度落库失败/)
  assert.equal(await ctx.storage.getAlarm(), retryAt)
  db.exec('DROP TRIGGER fail_progress')
  const current = await open()
  assert.equal(current.plan, 'daily')
  assert.equal(current.updatedAt, Date.now())
  assert.deepEqual(current.done.map((s) => s.code), ['first'])
  assert.deepEqual(current.queue, [second])
  assert.equal(current.nextRunAt, 1001 + first.delayMs)
  assert.equal(await ctx.storage.getAlarm(), current.nextRunAt)
  assert.equal(requests.mock.callCount(), 1)
  await tick(t, 1)
  assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['first', 'second'])
  assert.equal(requests.mock.callCount(), 2)
  assert.equal(log.mock.callCount(), 1)
})

for (const stage of [...startStages, '成功'] as const) {
  test(`末步积压超过半小时，新计划${stage === '成功' ? '成功' : '在 ' + stage + ' 失败'}前须先提交旧结果`, async (t) => {
    const task = await pendingForHalfHour(t, [first])
    const { ctx, runner, db, requests, log } = task
    // 同一账号只有一份进度。用触发器记录旧末步，验证新计划成功替换时的实际写入顺序。
    db.exec(`DROP TRIGGER fail_progress;
             CREATE TABLE saved_daily (payload TEXT);
             CREATE TRIGGER record_daily AFTER UPDATE ON task_progress
             WHEN json_extract(NEW.payload, '$.plan') = 'daily'
             BEGIN INSERT INTO saved_daily VALUES (NEW.payload); END`)
    if (stage !== '成功') failStart(t, task, stage)
    const due = Date.now() + 90_000
    const opening = runner.start(uid, [second], { ...context, nickname: '新昵称' }, Date.now(), 'growth', due)
    if (stage === '成功') {
      const next = await opening
      assert.equal(next.plan, 'growth')
      assert.deepEqual(next.done, [])
      assert.equal(await ctx.storage.getAlarm(), due)
    } else {
      await assert.rejects(opening, new RegExp('启动失败 ' + stage))
      assert.deepEqual(await ctx.storage.get('context'), context)
      assert.equal(await ctx.storage.getAlarm(), null)
      assert.equal(ctx.__hasPendingAlarm(), false)
    }
    const rows = db.prepare('SELECT payload FROM saved_daily').all()
    assert.equal(rows.length, 1)
    const old = JSON.parse(String(rows[0]?.payload))
    assert.deepEqual(old.done.map((s: { code: string }) => s.code), ['first'])
    assert.equal(old.finished, true)
    assert.deepEqual(old.queue, [])
    if (stage !== '成功') assert.deepEqual(await runner.status(uid), old)
    await tick(t, 30_000)
    assert.equal(task.calls.alarms, 61)
    assert.equal(requests.mock.callCount(), 1)
    assert.equal(log.mock.callCount(), 1)
  })
}

test('真正陈旧的计划在替换失败后仍保留原进度、上下文与唤醒', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const task = taskFixture(t)
  const { runner, ctx, start } = task
  const daily = await start()
  const original = await ctx.storage.getAlarm()
  failStart(t, task, 'writeProgress')
  const now = Date.now() + 31 * 60_000
  await assert.rejects(
    runner.start(uid, [second], { ...context, nickname: '新昵称' }, now, 'growth'),
    /启动失败 writeProgress/,
  )
  assert.deepEqual(await runner.status(uid), daily)
  assert.deepEqual(await ctx.storage.get('context'), context)
  assert.equal(await ctx.storage.getAlarm(), original)
})

for (const wait of [0, 30 * 60_000]) {
  test(`活动中间步重读暂停${wait / 1000}秒，重复启动不接管提交，后继调度失败仍能恢复`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    const errors = t.mock.method(console, 'error', () => {})
    const { ctx, runner, db, calls, pool, start } = taskFixture(t)
    const requests = mockCheckin(t, pool)
    const pending = pauseAfterCall(t, runner, 'loadFresh')
    const initial = await start()
    t.mock.timers.tick(1)
    await pending.entered
    const due = Date.now() + first.delayMs
    // 仅拒绝原定后继时间，允许 Node 适配器写入 30 秒延迟重试。
    db.exec(`CREATE TRIGGER fail_next BEFORE INSERT ON system_alarms
             WHEN NEW.scheduled_time = ${due}
             BEGIN SELECT RAISE(FAIL, '拒绝后继调度'); END`)
    await tick(t, wait)
    try {
      assert.deepEqual(await start(), initial)
      assert.deepEqual(await runner.status(uid), initial)
      assert.equal(errors.mock.callCount(), 0)
    } finally {
      pending.release()
      await setImmediate()
    }
    assert.equal(errors.mock.callCount(), 1)
    assert.deepEqual((await runner.status(uid))?.queue, [second])
    assert.equal(await ctx.storage.getAlarm(), Date.now() + 30_000)
    db.exec('DROP TRIGGER fail_next')
    await tick(t, 30_000)
    if (Date.now() < due) {
      assert.equal(requests.mock.callCount(), 1)
      assert.equal(await ctx.storage.getAlarm(), due)
      await tick(t, due - Date.now())
    }
    assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['first', 'second'])
    assert.equal(requests.mock.callCount(), 2)
    assert.equal(calls.alarms, wait ? 2 : 3)
    assert.equal(ctx.__hasPendingAlarm(), false)
  })
}

for (const missing of [false, true]) {
  test(`非活跃中间步超时补交后调度失败，${missing ? '缺失' : '保留'}原唤醒时仍能自动完成`, async (t) => {
    const task = await pendingForHalfHour(t, [first, second])
    const { ctx, db, runner, requests, log } = task
    db.exec('DROP TRIGGER fail_progress')
    if (missing) await ctx.storage.deleteAlarm()
    const previous = await ctx.storage.getAlarm()
    failStart(t, task, 'setAlarm')
    await assert.rejects(runner.start(uid, [first], context, Date.now(), 'growth'), /启动失败 setAlarm/)
    const saved = await runner.status(uid)
    assert.equal(saved?.plan, 'daily')
    assert.deepEqual(saved?.queue, [second])
    assert.deepEqual(saved?.done.map((s) => s.code), ['first'])
    assert.equal(await ctx.storage.getAlarm(), previous)
    assert.equal(ctx.__hasPendingAlarm(), true)
    db.exec('DROP TRIGGER fail_start')
    await tick(t, 29_999)
    assert.equal(requests.mock.callCount(), 1)
    await tick(t, 1)
    assert.equal(requests.mock.callCount(), 2)
    assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['first', 'second'])
    assert.equal(log.mock.callCount(), 1)
    assert.equal(ctx.__hasPendingAlarm(), false)
  })
}

for (const stage of startStages) {
  test(`第 61 次预检仍在执行，重复启动不能触及 ${stage} 或删除恢复记录`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    t.mock.method(console, 'error', () => {})
    const task = taskFixture(t)
    const { ctx, db, runner, calls, pool } = task
    const preflight = Promise.withResolvers<never>()
    const requests = mockIntlRequests(t)
    Object.assign(pool, {
      async listAccounts() {
        if (calls.alarms < 61) throw new Error('账号池暂不可读')
        if (calls.alarms === 61) return preflight.promise
        return [{ uid }]
      },
      async noteIntlChatDone() {}, async updateBalance() {}, async clearHardIfRecovered() {},
    })
    const intl = { ...context, realm: 'global', accessToken: 'local-test' }
    const initial = await runner.start(uid, planIntlDaily(), intl, Date.now(), 'intlDaily')
    await tick(t, 1)
    for (let i = 0; i < 60; ++i) await tick(t, 30_000)
    assert.equal(calls.alarms, 61)
    assert.equal(await ctx.storage.getAlarm(), null)
    const record = () => db.prepare('SELECT scheduled_time FROM system_alarms').get()?.scheduled_time
    assert.equal(record(), Date.now())
    failStart(t, task, stage)
    const probe = t.mock.method(ctx.storage, 'getAlarm')
    const remove = t.mock.method(ctx.storage, 'deleteAlarm')
    try {
      const current = await runner.start(uid, [second], context, Date.now(), 'growth')
      assert.deepEqual(current, initial)
      assert.equal(probe.mock.callCount(), 0)
      assert.equal(remove.mock.callCount(), 0)
      assert.equal(record(), Date.now())
      assert.deepEqual(await ctx.storage.get('context'), intl)
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_start')
      preflight.reject(new Error('第 61 次预检失败'))
      await setImmediate()
    }
    assert.equal(await ctx.storage.getAlarm(), Date.now() + 30_000)
    assert.equal(requests.prompts, 0)
    await tick(t, 30_000)
    assert.equal((await runner.status(uid))?.queue[0]?.action, 'balance')
    await tick(t, initial.queue[0]!.delayMs)
    assert.equal((await runner.status(uid))?.finished, true)
    assert.deepEqual(requests, { prompts: 1, balances: 1 })
    assert.equal(ctx.__hasPendingAlarm(), false)
  })
}

function dailyFixture(t: TestContext) {
  const task = taskFixture(t)
  const { pool } = task
  Object.assign(pool, {
    async listAccounts() { return [{ uid }] },
    async getCredential() { return { accessToken: 'local-test' } },
    async noteCheckinDone() {}, async updateBalance() {}, async clearHardIfRecovered() {},
  })
  const log = t.mock.method(pool, 'appendLog')
  const requests = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    const ok = (data: unknown) => Response.json({ code: 0, data })
    if (url.endsWith('/v2/activity/growth/tasks')) return ok({ tasks: [] })
    if (url.endsWith('/v2/billing/meter/daily-checkin')) return ok({ credit: 1 })
    if (url.endsWith('/v2/billing/meter/get-user-resource')) return ok({ Response: { Data: { Accounts: [] } } })
    throw new Error('未预期的模拟请求')
  })
  return { ...task, requests, log, steps: planDaily() }
}

test('三步 daily 末步待提交时重复启动，整轮只发四次请求并写一条完成日志', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  t.mock.method(console, 'error', () => {})
  const { ctx, runner, db, start, requests, log, steps } = dailyFixture(t)
  await start(steps)
  await tick(t, 1)
  await tick(t, steps[0]!.delayMs)
  rejectProgress(db)
  await tick(t, steps[1]!.delayMs)
  const waiting = await runner.status(uid)
  assert.equal(waiting?.queue[0]?.action, 'balance')
  assert.equal(requests.mock.callCount(), 4)
  const retry = Date.now() + 30_000
  db.exec('DROP TRIGGER fail_progress')
  await tick(t, 1000)
  const duplicate = await start(steps)
  // 给误开的第二轮足够时间走完三步，直接检查真实业务请求数和完成日志数。
  await tick(t, 1)
  await tick(t, steps[0]!.delayMs)
  await tick(t, steps[1]!.delayMs)
  assert.deepEqual([requests.mock.callCount(), log.mock.callCount()], [4, 0])
  assert.deepEqual(duplicate, waiting)
  assert.equal(await ctx.storage.getAlarm(), retry)
  await tick(t, retry - Date.now())
  const done = await runner.status(uid)
  assert.equal(done?.finished, true)
  assert.deepEqual(done?.done.map((s) => [s.action, s.ok]), [['listTasks', true], ['checkin', true], ['balance', true]])
  assert.equal(requests.mock.callCount(), 4)
  assert.equal(log.mock.callCount(), 1)
  assert.equal(ctx.__hasPendingAlarm(), false)
})

test('超时末步补交后先写完旧日志，期间取消重开不能被迟到的启动覆盖', async (t) => {
  const { ctx, runner, db, pool, log } = await pendingForHalfHour(t, [first])
  db.exec('DROP TRIGGER fail_progress')
  const writing = pauseAfterCall(t, pool, 'appendLog')
  const opening = runner.start(uid, [second], context, Date.now(), 'growth')
  await writing.entered
  const saved = await runner.status(uid)
  assert.equal(saved?.plan, 'daily')
  assert.equal(saved?.finished, true)
  assert.equal(await ctx.storage.getAlarm(), null)
  await runner.cancel(uid)
  const due = Date.now() + 90_000
  const next = await runner.start(uid, [first], context, Date.now(), 'replacement', due)
  writing.release()
  await opening
  assert.equal(log.mock.callCount(), 1)
  assert.deepEqual(await runner.status(uid), next)
  assert.equal(await ctx.storage.getAlarm(), due)
})

test('超时末步写日志期间的并发启动共用一次重开，不能抢先发布新队列', async (t) => {
  const { ctx, runner, db, pool, log } = await pendingForHalfHour(t, [first])
  db.exec('DROP TRIGGER fail_progress')
  const writing = pauseAfterCall(t, pool, 'appendLog')
  const due = Date.now() + 60_000
  const open = () => runner.start(uid, [second], context, Date.now(), 'growth', due)
  const firstOpen = open()
  await writing.entered
  const duplicate = open()
  await setImmediate()
  const during = await runner.status(uid)
  const alarm = await ctx.storage.getAlarm()
  writing.release()
  const [next, same] = await Promise.all([firstOpen, duplicate])
  assert.equal(during?.plan, 'daily')
  assert.equal(alarm, null)
  assert.equal(next.plan, 'growth')
  assert.deepEqual(same, next)
  assert.equal(log.mock.callCount(), 1)
  assert.equal(await ctx.storage.getAlarm(), due)
})

// 在实际写队列中插入一道等待，确认末步提交已排队，再允许测试发起后到的启动请求。
function holdQueuedCommit(t: TestContext, runner: TaskRunnerDO, action: string) {
  const target = runner as any
  const enqueue = target.mutate.bind(runner)
  const queued = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const hook = t.mock.method(target, 'mutate', (operation: () => unknown) => {
    if (target.pendingCommit?.head.action !== action) return enqueue(operation)
    hook.mock.restore()
    void enqueue(() => gate.promise)
    const result = enqueue(operation)
    queued.resolve()
    return result
  })
  return { queued: queued.promise, release: gate.resolve }
}

for (const retry of [false, true]) {
  test(`daily 末步在${retry ? '写库故障恢复重试' : '真实定时器唤醒'}时已排队，同名启动复用提交结果`, async (t) => {
    if (retry) t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    t.mock.method(console, 'error', () => {})
    const { ctx, runner, db, start, requests, log, steps, calls } = dailyFixture(t)
    const initial = await start(steps)
    if (retry) {
      await tick(t, 1)
      await tick(t, steps[0]!.delayMs)
      rejectProgress(db)
      await tick(t, steps[1]!.delayMs)
      assert.equal(await ctx.storage.getAlarm(), Date.now() + 30_000)
      db.exec('DROP TRIGGER fail_progress')
    }
    const pending = holdQueuedCommit(t, runner, 'balance')
    if (retry) await tick(t, 30_000)
    // Node 调度器对定时器调用 unref，真实时钟用例需要让事件循环活到末步。
    const deadline = Promise.withResolvers<never>()
    const timeout = setTimeout(() => deadline.reject(new Error('末步未进入写队列')), 10_000)
    await Promise.race([pending.queued, deadline.promise]).finally(() => clearTimeout(timeout))
    const before = await runner.status(uid)
    assert.equal(before?.finished, false)
    assert.deepEqual(before?.queue.map((step) => step.action), ['balance'])
    assert.deepEqual([requests.mock.callCount(), log.mock.callCount()], [4, 0])
    const opening = start(steps)
    pending.release()
    const result = await opening
    await setImmediate()
    if (retry) {
      // 若误开第二轮，让三步全部运行，直接验证业务请求和完成日志没有翻倍。
      await tick(t, 1)
      await tick(t, steps[0]!.delayMs)
      await tick(t, steps[1]!.delayMs)
    }
    assert.deepEqual([requests.mock.callCount(), log.mock.callCount()], [4, 1])
    assert.equal(result.startedAt, initial.startedAt)
    assert.equal(result.finished, true)
    assert.deepEqual(result.done.map((s) => [s.action, s.ok]), [['listTasks', true], ['checkin', true], ['balance', true]])
    assert.deepEqual(result, await runner.status(uid))
    assert.equal(calls.alarms, retry ? 4 : 3)
    assert.equal(ctx.__hasPendingAlarm(), false)
  })
}

for (const cancel of [true, false]) {
  test(`末步提交排队后${cancel ? '先取消再启动同名计划' : '启动不同计划'}可以正常重开`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    const { runner, start, pool } = taskFixture(t)
    const requests = mockCheckin(t, pool)
    const pending = holdQueuedCommit(t, runner, 'checkin')
    await start([first])
    await tick(t, 1)
    await pending.queued
    const cancellation = cancel ? runner.cancel(uid) : undefined
    const plan = cancel ? 'daily' : 'growth'
    const opening = runner.start(uid, [second], context, Date.now(), plan)
    pending.release()
    await cancellation
    const next = await opening
    assert.equal(next.plan, plan)
    assert.equal(next.finished, false)
    assert.deepEqual(next.queue, [second])
    await tick(t, 1)
    assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['second'])
    assert.equal(requests.mock.callCount(), 2)
  })
}

test('排队期间同名计划已换代，旧代次的在途标记不能复用新代次的完成态', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { runner, start } = taskFixture(t)
  const pending = holdQueuedCommit(t, runner, 'checkin')
  await start([first])
  await tick(t, 1)
  await pending.queued
  // 两次启动到达时都看到第一代在途。取消后空计划完成第二代，后一个启动应创建第三代。
  const cancel = runner.cancel(uid)
  const empty = start([])
  const next = start([second])
  pending.release()
  await cancel
  assert.equal((await empty).finished, true)
  assert.deepEqual((await next).queue, [second])
  await tick(t, 1)
  assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['second'])
})

test('末步已落库但仍在写日志时，新的同名启动可以重开', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { runner, pool, start } = taskFixture(t)
  const writing = pauseAfterCall(t, pool, 'appendLog')
  await start([first])
  await tick(t, 1)
  await writing.entered
  assert.equal((await runner.status(uid))?.finished, true)
  const next = await start([second])
  assert.deepEqual(next.queue, [second])
  writing.release()
  await setImmediate()
  await tick(t, 1)
  assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['second'])
})

test('积压末步恰满三十分钟，补交后仍可重开同名计划', async (t) => {
  const { runner, db, requests, log } = await pendingForHalfHour(t, [first])
  const previous = await runner.status(uid)
  db.exec('DROP TRIGGER fail_progress')
  const now = previous!.updatedAt + 30 * 60_000
  const next = await runner.start(uid, [second], context, now, 'daily')
  assert.equal(next.finished, false)
  assert.deepEqual(next.queue, [second])
  assert.equal(log.mock.callCount(), 1)
  await tick(t, 1)
  assert.deepEqual((await runner.status(uid))?.done.map((s) => s.code), ['second'])
  assert.equal(requests.mock.callCount(), 2)
  assert.equal(log.mock.callCount(), 2)
})

for (const history of [false, true]) {
  test(`${history ? '历史未完成空队列' : '空计划立即完成'}不阻塞紧随其后的 growth`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    const { ctx, pool, db, start, runner, coldRunner, calls } = taskFixture(t)
    const requests = mockCheckin(t, pool)
    const empty = await start([])
    if (history) {
      // 还原旧版本留下的异常记录，再由冷实例从 SQLite 读取。
      db.prepare('UPDATE task_progress SET payload = ? WHERE uid = ?').run(
        JSON.stringify({ ...empty, finished: false }), uid,
      )
    } else {
      assert.equal(empty.finished, true)
      assert.deepEqual(await runner.status(uid), empty)
    }
    assert.equal(await ctx.storage.getAlarm(), null)
    assert.equal(ctx.__hasPendingAlarm(), false)
    const current = history ? coldRunner() : runner
    const growth = await current.start(uid, [first], context, Date.now(), 'growth')
    assert.equal(growth.plan, 'growth')
    assert.deepEqual(growth.queue, [first])
    await tick(t, 1)
    assert.deepEqual((await current.status(uid))?.done.map((s) => [s.code, s.ok]), [['first', true]])
    assert.equal(requests.mock.callCount(), 1)
    assert.equal(calls.alarms, 1)
    assert.equal(ctx.__hasPendingAlarm(), false)
  })
}
