/**
 * 按账号独立设备令牌供给器（纯协议 persona 版，支持每账号独立申领 K28 设备身份）。
 *
 * 三层生命周期（全部参数均来自真实服务端实测）：
 * - **L1 设备身份 K28（SP "101"）**：通过图灵 `cmd=8117` 为该账号的环境参数独立申领，服务端下发有效期 14400 秒（4 小时）。
 *   持久化在 `personas.json`（0600），重启后保持同一设备身份不漂移；仅当剩余有效期不足 `deviceIdRenewBeforeMs`（默认 20 分钟）才重申领。
 * - **L2 会话凭证 `token_b` / `fKey`**：用该 K28 调 `cmd=8123` 换得，有效期 600 秒（10 分钟）。只驻留内存不落盘；
 *   剩余不足 `renewBeforeMs`（默认 240 秒，留足一个刷新周期余量）时才重新换取。
 * - **L3 出站 `v3:` 令牌**：每 `refreshIntervalMs`（默认 **180 秒**）在本地用当前新时间戳重签并原子写入 `<bareUid>.txt`，**零网络请求**。
 *
 * 安全红线：
 * - 默认只在内存产出（不传 `outDir` 不写令牌文件）；**不含任何 HTTP 推送逻辑**，绝不主动推往网关；
 * - `token_b`/`fKey` 不落盘；日志与状态摘要绝不包含令牌明文。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { normalizeBuddyUid, parseV3TokenIssuedAtMs } from '../upstream/device-token.js'
import type { PersonaAccountStatus } from '../gateway/persona-broker.js'
import {
  TURING_CHANNEL_DEFAULT,
  TuringSession,
  buildDeviceIdRequestInner,
  buildMBytes,
  buildV3Token,
  verifyTokenSelf,
} from './turing-pure.js'
import {
  OFFICIAL_WB_PACKAGE,
  buildGForPersona,
  buildProfileForPersona,
  createPersonaForUid,
  extractEnvMapFromG,
  type DevicePersona,
} from './turing-persona.js'

const SAFE_UID_RE = /^[A-Za-z0-9_-]{1,64}$/
/** 令牌按 180s 周期重签，连续 3 个周期（10 分钟）未更新即视为陈旧，不能再算「就绪」。 */
const PERSONA_STALE_MS = 10 * 60 * 1000

/** 候选路径必须严格位于根目录内部（拒绝 `..` 越界与绝对路径）。 */
function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const rootResolved = path.resolve(rootDir)
  const candidateResolved = path.resolve(candidatePath)
  const rel = path.relative(rootResolved, candidateResolved)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** 可被 AbortSignal 立即中断的异步休眠。 */
function abortableSleep(ms: number, sleepImpl: (n: number) => Promise<void>, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  if (!signal) return sleepImpl(ms).then(() => true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    sleepImpl(ms).then(
      () => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(!signal.aborted)
      },
      () => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(false)
      },
    )
  })
}

const STATE_VERSION = 1

/** 脱敏错误摘要，防止意外回显长令牌/长 hex 或 K28 原文。 */
function sanitizeBrokerError(raw: string | undefined): string {
  if (!raw) return ''
  return raw
    .replace(/v3:[!-~]+/g, 'v3:***')
    .replace(/[0-9A-Fa-f]{32,}/g, '***')
    .slice(0, 160)
}

interface LastAccountResult {
  ok: boolean
  action: 'renewed' | 'reminted' | 'error'
  tokenLen?: number
  issuedAt?: number
  updatedAt: number
  tokenBExpiresAt?: number
  error?: string
}

interface StoredState {
  version: number
  salt: string
  personas: Record<string, DevicePersona>
}

interface CachedSession {
  tokenB: string
  fKey: string
  obtainedAt: number
  expireMs: number
}

export interface PersonaBrokerOptions {
  /** 设备绑定状态文件路径（保存 persona 参数与专属 K28，权限 0600；绝不保存 token_b 或完整 v3）。 */
  stateFile: string
  /** 按号令牌输出目录（可选；传入后原子写入 `<bareUid>.txt`）。 */
  outDir?: string
  salt?: string
  /** 可选的多份真实设备模板，作为环境底座。 */
  templates?: string[]
  channel?: string
  /** 是否通过 8117 为每个账号独立申领专属 K28（默认 true；false 则共用模板自带 K28）。 */
  independentDeviceId?: boolean
  /** K28 剩余有效期低于该值时重申领（默认 1_200_000 ms = 20 分钟）。 */
  deviceIdRenewBeforeMs?: number
  /** L3 本地重签刷新周期（默认 180_000 ms = 180 秒）。 */
  refreshIntervalMs?: number
  /** token_b 剩余有效期低于该值时重换（默认 240_000 ms = 4 分钟）。 */
  renewBeforeMs?: number
  /** 任意两次请求图灵 HTTP 的最小间隔（默认 3500 ms，8117/8123 共用全局限速）。 */
  accountIntervalMs?: number
  now?: () => number
  sleepImpl?: (ms: number) => Promise<void>
  fetchImpl?: typeof fetch
  /** 可选 undici Dispatcher（如代理 ProxyAgent）透传给请求图灵的 fetch。 */
  dispatcher?: unknown
}

export interface AccountTokenResult {
  uid: string
  ok: boolean
  action: 'renewed' | 'reminted' | 'error'
  tokenLen?: number
  tokenBExpiresAt?: number
  /** 该账号当前绑定的 K28 脱敏摘要前 10 位（仅用于验证不同账号 K28 不同，非完整标识）。 */
  k28Prefix?: string
  fileWritten?: boolean
  error?: string
  /** 仅内存返回供调用方/测试使用，绝不写日志或状态文件。 */
  token?: string
}

export class TuringPersonaBroker {
  private readonly opts: PersonaBrokerOptions & Required<Pick<PersonaBrokerOptions, 'salt' | 'channel' | 'independentDeviceId' | 'deviceIdRenewBeforeMs' | 'refreshIntervalMs' | 'renewBeforeMs' | 'accountIntervalMs' | 'now' | 'sleepImpl'>>
  private readonly state: StoredState
  private readonly sessions = new Map<string, CachedSession>()
  private readonly lastResults = new Map<string, LastAccountResult>()
  private running = false
  private lastHttpAt = -Infinity

  constructor(options: PersonaBrokerOptions) {
    const now = options.now ?? (() => Date.now())
    this.opts = {
      ...options,
      stateFile: path.resolve(options.stateFile),
      outDir: options.outDir ? path.resolve(options.outDir) : undefined,
      salt: options.salt || 'flr-default-salt',
      channel: options.channel || TURING_CHANNEL_DEFAULT,
      independentDeviceId: options.independentDeviceId ?? true,
      deviceIdRenewBeforeMs: options.deviceIdRenewBeforeMs ?? 1_200_000,
      refreshIntervalMs: options.refreshIntervalMs ?? 180_000,
      renewBeforeMs: options.renewBeforeMs ?? 240_000,
      accountIntervalMs: options.accountIntervalMs ?? 3_500,
      now,
      sleepImpl: options.sleepImpl ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms))),
    }
    this.state = this.loadState()
  }

  private loadState(): StoredState {
    let exists = false
    try {
      const st = fs.lstatSync(this.opts.stateFile)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`persona 状态文件必须是普通文件（拒绝符号链接）: ${this.opts.stateFile}`)
      }
      exists = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    if (exists) {
      const parsed = JSON.parse(fs.readFileSync(this.opts.stateFile, 'utf8')) as StoredState
      if (parsed && parsed.version === STATE_VERSION && parsed.personas && typeof parsed.personas === 'object') return parsed
      throw new Error(`persona 状态文件格式非法: ${this.opts.stateFile}`)
    }
    return { version: STATE_VERSION, salt: this.opts.salt, personas: {} }
  }

  /**
   * 每轮刷新前从磁盘合并最新 persona（K28/到期时间）到内存，同时保留内存 `token_b` 会话缓存。
   * 防止进程内先后实例各自持有启动时旧快照、后写盘者把新申领的 K28 覆盖回旧值。
   */
  private mergeDiskPersonas(): void {
    try {
      const disk = this.loadState()
      for (const [k, v] of Object.entries(disk.personas)) {
        if (v && typeof v === 'object') this.state.personas[k] = v
      }
      if (disk.salt) this.state.salt = disk.salt
    } catch {
      // 磁盘状态文件暂不可读时沿用内存态，不中断既有会话重签
    }
  }

  private saveState(): void {
    const dir = path.dirname(this.opts.stateFile)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.opts.stateFile}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try { fs.chmodSync(tmp, 0o600) } catch { /* Windows/特殊挂载容忍 chmod 失败 */ }
    fs.renameSync(tmp, this.opts.stateFile)
  }

  /** 对图灵 HTTP 请求的统一步进限速（8117 与 8123 共用）。 */
  private async throttleHttp(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false
    const now = this.opts.now()
    if (this.lastHttpAt > -Infinity) {
      const elapsed = now - this.lastHttpAt
      const targetGap = this.opts.accountIntervalMs + Math.floor(Math.random() * 600)
      if (elapsed < targetGap) {
        const ok = await abortableSleep(targetGap - elapsed, this.opts.sleepImpl, signal)
        if (!ok) return false
      }
    }
    this.lastHttpAt = this.opts.now()
    return true
  }

  getPersona(uid: string): DevicePersona | undefined {
    return this.state.personas[normalizeBuddyUid(uid)]
  }

  /** 当前是否正在执行一轮令牌刷新。 */
  isRunning(): boolean {
    return this.running
  }

  /**
   * 返回指定账号集合的脱敏运行状态快照。
   * 仅暴露 K28 前 10 位前缀、K28 到期时间、令牌长度与签发/更新时间，
   * 严禁返回完整 K28、`token_b`、`fKey` 或完整 `v3:` 正文。
   */
  getDesensitizedAccounts(uids: string[], nowMs = this.opts.now()): PersonaAccountStatus[] {
    const out: PersonaAccountStatus[] = []
    const seen = new Set<string>()
    for (const raw of uids) {
      const bare = normalizeBuddyUid(raw)
      if (!bare || seen.has(bare)) continue
      seen.add(bare)
      const persona = this.state.personas[bare]
      const last = this.lastResults.get(bare)

      let hasToken = false
      let tokenLen = last?.tokenLen ?? 0
      let updatedAt = last?.updatedAt ?? 0
      let issuedAt = last?.issuedAt ?? 0
      let expired = false

      if (this.opts.outDir && SAFE_UID_RE.test(bare)) {
        const target = path.join(this.opts.outDir, `${bare}.txt`)
        if (isInsideDir(this.opts.outDir, target)) {
          try {
            const st = fs.lstatSync(target)
            if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= 68 * 1024) {
              const rawTok = fs.readFileSync(target, 'utf8').trim()
              if (rawTok.length > 0) {
                hasToken = true
                tokenLen = rawTok.length
                updatedAt = Math.max(updatedAt, st.mtimeMs)
                const parsedIssued = parseV3TokenIssuedAtMs(rawTok, nowMs)
                if (parsedIssued) issuedAt = parsedIssued
              }
            }
          } catch {
            // 文件不存在或不可读时保持 hasToken=false
          }
        }
      } else if (last?.ok && (last.tokenLen ?? 0) > 0) {
        hasToken = true
      }

      const k28ExpiresAt = persona?.deviceId101ExpiresAt ?? 0
      const k28Prefix = persona?.deviceId101 ? persona.deviceId101.slice(0, 10) : ''
      if (this.opts.independentDeviceId && k28ExpiresAt > 0 && nowMs >= k28ExpiresAt) {
        expired = true
      }
      const ageBase = updatedAt > 0 && issuedAt > 0 ? Math.min(updatedAt, issuedAt) : updatedAt || issuedAt
      const stale = hasToken && ageBase > 0 && nowMs - ageBase > PERSONA_STALE_MS

      out.push({
        uid: bare,
        hasToken,
        tokenLen: hasToken ? tokenLen : 0,
        issuedAt,
        updatedAt,
        stale,
        expired,
        lastAction: last?.action ?? 'pending',
        lastError: last && !last.ok ? sanitizeBrokerError(last.error) : '',
        k28Prefix,
        k28ExpiresAt,
      })
    }
    return out
  }

  private ensurePersona(bare: string): DevicePersona {
    const existing = this.state.personas[bare]
    if (existing) return existing
    let tpl: string | undefined
    if (this.opts.templates && this.opts.templates.length > 0) {
      const h = crypto.createHash('sha256').update(`flr-template-pick:${bare}`).digest()
      tpl = this.opts.templates[h.readUInt32BE(0) % this.opts.templates.length]
    }
    const p = createPersonaForUid(bare, { salt: this.state.salt || this.opts.salt, nowMs: this.opts.now(), templateRawBase64: tpl })
    this.state.personas[bare] = p
    this.saveState()
    return p
  }

  private writeTokenFile(bareUid: string, token: string): void {
    const outDir = this.opts.outDir
    if (!outDir) return
    if (!SAFE_UID_RE.test(bareUid)) throw new Error('非法账号 uid')
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
    const target = path.join(outDir, `${bareUid}.txt`)
    if (!isInsideDir(outDir, target)) throw new Error('非法输出路径')
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`
    fs.writeFileSync(tmp, token + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try { fs.chmodSync(tmp, 0o600) } catch { /* Windows/特殊挂载容忍 chmod 失败 */ }
    fs.renameSync(tmp, target)
  }

  /** 确保 persona 拥有有效的专属 K28（必要时调 8117 申领并持久化）。 */
  private async ensureDeviceId(persona: DevicePersona, signal?: AbortSignal): Promise<string | null> {
    if (!this.opts.independentDeviceId) return null
    if (signal?.aborted) return null
    const nowMs = this.opts.now()
    const curId = persona.deviceId101
    const expAt = persona.deviceId101ExpiresAt ?? 0
    if (curId && expAt > nowMs + this.opts.deviceIdRenewBeforeMs) return curId

    const throttled = await this.throttleHttp(signal)
    if (!throttled || signal?.aborted) return null
    const g = buildGForPersona(persona, nowMs, this.opts.channel)
    const envMap = extractEnvMapFromG(g)
    // 未持有专属 K28 时不把脱敏占位值（全 0）发给 8117
    if (!persona.deviceId101) delete envMap[28]
    const inner8117 = buildDeviceIdRequestInner(envMap, nowMs, this.opts.channel)
    const sess = new TuringSession({ fetchImpl: this.opts.fetchImpl, timeoutMs: 20_000, dispatcher: this.opts.dispatcher }, persona.guid)
    const r = await sess.requestDeviceId(inner8117, { signal })
    if (signal?.aborted) return null
    if (r.ok && r.deviceId101) {
      persona.deviceId101 = r.deviceId101
      persona.deviceId101ExpiresAt = this.opts.now() + (r.ttlSeconds ?? 14_400) * 1000
      this.saveState()
      // 换了新设备身份，旧的 token_b 会话作废
      this.sessions.delete(persona.boundUid)
      return r.deviceId101
    }
    // 申领失败时若旧 K28 尚未硬过期则临时沿用，否则报错
    if (curId && expAt > nowMs + 30_000) return curId
    return null
  }

  private async renewTokenSession(persona: DevicePersona, signal?: AbortSignal): Promise<CachedSession | null> {
    const throttled = await this.throttleHttp(signal)
    if (!throttled || signal?.aborted) return null
    const nowMs = this.opts.now()
    const g = buildGForPersona(persona, nowMs, this.opts.channel)
    const sess = new TuringSession({ fetchImpl: this.opts.fetchImpl, timeoutMs: 20_000, dispatcher: this.opts.dispatcher }, persona.guid)
    const r = await sess.requestTokenB(g, { signal })
    if (signal?.aborted) return null
    if (!r.ok || !r.tokenB || !r.fKey) return null
    const expireMs = (r.expireSeconds && r.expireSeconds > 0 ? r.expireSeconds : 600) * 1000
    const cached: CachedSession = { tokenB: r.tokenB, fKey: r.fKey, obtainedAt: this.opts.now(), expireMs }
    this.sessions.set(persona.boundUid, cached)
    return cached
  }

  private mintWithSession(
    persona: DevicePersona,
    sess: CachedSession,
    nowMs: number,
    action: 'renewed' | 'reminted',
    signal?: AbortSignal,
  ): AccountTokenResult {
    const mb = buildMBytes(
      { model: persona.model, brand: persona.brand, channel: this.opts.channel, packageName: OFFICIAL_WB_PACKAGE },
      nowMs,
      sess.tokenB,
    )
    const profile = buildProfileForPersona(persona, nowMs)
    const token = buildV3Token(mb, nowMs, sess.fKey, profile)
    const v = verifyTokenSelf(token, sess.fKey, sess.tokenB)
    if (!v.ok) return { uid: persona.boundUid, ok: false, action: 'error', error: `本地令牌自校验失败: ${v.error}` }
    if (signal?.aborted) return { uid: persona.boundUid, ok: false, action: 'error', error: '刷新已取消' }
    if (this.opts.outDir) this.writeTokenFile(persona.boundUid, token)
    return {
      uid: persona.boundUid,
      ok: true,
      action,
      tokenLen: token.length,
      tokenBExpiresAt: sess.obtainedAt + sess.expireMs,
      k28Prefix: persona.deviceId101 ? persona.deviceId101.slice(0, 10) : undefined,
      fileWritten: Boolean(this.opts.outDir),
      token,
    }
  }

  async ensureTokens(uids: string[], opts: { signal?: AbortSignal } = {}): Promise<AccountTokenResult[]> {
    if (this.running) throw new Error('上一轮 ensureTokens 尚未完成，拒绝并发重入')
    const signal = opts.signal
    this.running = true
    try {
      this.mergeDiskPersonas()
      const out: AccountTokenResult[] = []
      const record = (res: AccountTokenResult): void => {
        out.push(res)
        if (!SAFE_UID_RE.test(res.uid)) return
        const nowTs = this.opts.now()
        this.lastResults.set(res.uid, {
          ok: res.ok,
          action: res.action,
          tokenLen: res.tokenLen,
          issuedAt: res.token ? parseV3TokenIssuedAtMs(res.token, nowTs) : this.lastResults.get(res.uid)?.issuedAt,
          updatedAt: res.ok ? nowTs : (this.lastResults.get(res.uid)?.updatedAt ?? 0),
          tokenBExpiresAt: res.tokenBExpiresAt,
          error: res.ok ? undefined : sanitizeBrokerError(res.error),
        })
      }
      for (const rawUid of uids) {
        if (signal?.aborted) break
        const bare = normalizeBuddyUid(rawUid)
        if (!SAFE_UID_RE.test(bare)) {
          record({ uid: bare, ok: false, action: 'error', error: '账号 uid 非法' })
          continue
        }
        try {
          const persona = this.ensurePersona(bare)
          if (this.opts.independentDeviceId) {
            const k28 = await this.ensureDeviceId(persona, signal)
            if (signal?.aborted) break
            if (!k28) {
              record({ uid: bare, ok: false, action: 'error', error: '申领专属设备标识 101(K28) 失败，保留旧文件不覆盖' })
              continue
            }
          }
          const nowMs = this.opts.now()
          const sess = this.sessions.get(bare)
          if (sess && nowMs < sess.obtainedAt + sess.expireMs - this.opts.renewBeforeMs) {
            record(this.mintWithSession(persona, sess, nowMs, 'reminted', signal))
            continue
          }
          const renewed = await this.renewTokenSession(persona, signal)
          if (signal?.aborted) break
          if (!renewed) {
            record({ uid: bare, ok: false, action: 'error', error: '图灵会话 token_b 获取失败，保留旧文件不覆盖' })
            continue
          }
          record(this.mintWithSession(persona, renewed, this.opts.now(), 'renewed', signal))
        } catch (e) {
          if (signal?.aborted) break
          record({ uid: bare, ok: false, action: 'error', error: sanitizeBrokerError(e instanceof Error ? e.message : String(e)) })
        }
      }
      return out
    } finally {
      this.running = false
    }
  }

  /** 启动周期刷新（默认 180 秒）。返回停止句柄。 */
  startPeriodic(
    uidsProvider: () => Promise<string[]> | string[],
    onRound?: (results: AccountTokenResult[]) => void,
    opts: { immediate?: boolean } = {},
  ): { stop: () => void } {
    let stopped = false
    let timer: NodeJS.Timeout | undefined
    const schedule = () => {
      if (stopped) return
      timer = setTimeout(() => { void loop() }, this.opts.refreshIntervalMs)
      timer.unref?.()
    }
    const loop = async () => {
      if (stopped) return
      try {
        const uids = await uidsProvider()
        const results = await this.ensureTokens(uids)
        onRound?.(results.map(({ token: _t, ...rest }) => rest))
      } catch {
        // 定时循环兜底吞错，保证下一轮继续
      } finally {
        schedule()
      }
    }
    if (opts.immediate ?? true) void loop()
    else schedule()
    return { stop: () => { stopped = true; if (timer) clearTimeout(timer) } }
  }
}
