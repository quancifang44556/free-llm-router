import { useCallback, useEffect } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from './api'
import type { Realm } from './types'

const REALMS: Realm[] = ['cn', 'global']
/** 逐账号串行打上游，账号多时会很久；给足 10 分钟。 */
const LONG = 10 * 60_000

export interface CheckinRow {
  uid: string
  provider: string
  nickname?: string
  ok: boolean
  skipped?: boolean
  /** 需要人工到官方客户端/网页处理（未代签成功，不计入今日已签）。 */
  requiresManual?: boolean
  alreadyDone?: boolean
  gained?: number
  detail?: string
  realm: Realm
}

export interface CheckinSummary {
  total: number
  /** 当次新签到成功数（不含已签过与需手动处理）。 */
  ok: number
  /** 今日已签过数。 */
  alreadyDone: number
  /** 需用户到官方客户端/网页手动处理数（requiresManual）。 */
  manual: number
  /** 不支持签到 / 已禁用等跳过数。 */
  skipped: number
  /** 真实失败数。 */
  failed: number
  results: CheckinRow[]
}

export interface CompensationRow {
  uid: string
  nickname?: string
  ok: boolean
  detail?: string
  available?: boolean
  status?: {
    claimed: boolean
    active: boolean
    creditNum: number
    endTime: string
  } | null
  // 领取接口的字段
  claimed?: boolean
  alreadyClaimed?: boolean
  creditNum?: number
  realm: Realm
}

export interface DailyStarted {
  uid: string
  nickname?: string
  queued?: number
  error?: string
}

export interface TaskStepSummary {
  code: string
  action: string
  delayMs?: number
}

export interface RunState {
  uid: string
  plan?: string
  queue: TaskStepSummary[]
  done: { code: string; action: string; ok: boolean; detail: string }[]
  finished: boolean
  lastError: string
  startedAt: number
  updatedAt: number
}

/** 签到 / 任务会真的改积分：跑完把账号、余额与积分账本相关查询都刷新。 */
function useRefreshAfterTask() {
  const qc = useQueryClient()
  return useCallback(() => {
    for (const k of ['accounts', 'pool', 'logs', 'credits-summary', 'credits-daily', 'model-cost-estimates']) {
      qc.invalidateQueries({ queryKey: [k] })
    }
  }, [qc])
}

/** 将一条签到返回归类为明确的前端展示态，确保 requiresManual 绝不被算作成功。 */
export type CheckinRowStatus = 'ok' | 'already' | 'manual' | 'skipped' | 'failed'

export function classifyCheckinRow(r: CheckinRow): CheckinRowStatus {
  if (r.requiresManual === true) return 'manual'
  if (r.ok) return r.alreadyDone ? 'already' : 'ok'
  if (r.skipped) return 'skipped'
  // 后端对已禁用账号返回 ok=false 且 detail='账号已禁用'（未带 skipped），归入跳过更符合直觉
  if (r.detail === '账号已禁用') return 'skipped'
  return 'failed'
}

/** 汇总一组签到结果（成功 / 已签过 / 需手动 / 跳过 / 失败）。 */
export function summarizeCheckin(results: CheckinRow[]): CheckinSummary {
  let ok = 0
  let alreadyDone = 0
  let manual = 0
  let skipped = 0
  let failed = 0
  for (const row of results) {
    const st = classifyCheckinRow(row)
    if (st === 'ok') ok += 1
    else if (st === 'already') alreadyDone += 1
    else if (st === 'manual') manual += 1
    else if (st === 'skipped') skipped += 1
    else failed += 1
  }
  return { total: results.length, ok, alreadyDone, manual, skipped, failed, results }
}

/** 全部供应商一键签到 —— 两个分片都签（国际版账号在 global）。 */
export function useCheckinAll() {
  const refresh = useRefreshAfterTask()
  return useMutation<CheckinSummary, Error, void>({
    mutationFn: async () => {
      const results: CheckinRow[] = []
      for (const realm of REALMS) {
        const r = await api<{ results: Omit<CheckinRow, 'realm'>[] }>('/admin/checkin/all', { json: { realm }, timeoutMs: LONG })
        for (const row of r.results) results.push({ ...row, realm })
      }
      return summarizeCheckin(results)
    },
    onSuccess: (s) => {
      refresh()
      if (s.total === 0) {
        toast.info('没有可签到的账号')
        return
      }
      const parts: string[] = []
      if (s.ok > 0) parts.push(`新签 ${s.ok}`)
      if (s.alreadyDone > 0) parts.push(`已签 ${s.alreadyDone}`)
      if (s.manual > 0) parts.push(`需手动 ${s.manual}`)
      if (s.skipped > 0) parts.push(`跳过 ${s.skipped}`)
      if (s.failed > 0) parts.push(`失败 ${s.failed}`)
      toast[s.failed > 0 || s.manual > 0 ? 'warning' : 'success'](`签到完成：${parts.join(' · ')}`)
    },
    onError: (e) => toast.error('签到失败', { description: e.message }),
  })
}

/**
 * 只重新检查单个供应商的签到状态（例如用户在官网手动完成滑块领取后点「刷新状态」）。
 * 仍然两个分片都查，避免漏掉国际版分片。
 */
export function useCheckinProvider() {
  const refresh = useRefreshAfterTask()
  return useMutation<CheckinSummary, Error, string>({
    mutationFn: async (provider) => {
      const results: CheckinRow[] = []
      for (const realm of REALMS) {
        const r = await api<{ results: Omit<CheckinRow, 'realm'>[] }>('/admin/checkin/all', {
          json: { realm, provider },
          timeoutMs: LONG,
        })
        for (const row of r.results) results.push({ ...row, realm })
      }
      return summarizeCheckin(results)
    },
    onSuccess: (s, provider) => {
      refresh()
      if (s.total === 0) {
        toast.info('没有可检查的账号')
        return
      }
      if (s.ok > 0) toast.success(`已确认领取：新签 ${s.ok} 个账号`)
      else if (s.alreadyDone > 0) toast.success('已确认今日领取完成')
      else if (s.manual > 0) toast.warning(`${provider} 仍需到官网完成滑块领取`)
      else if (s.failed > 0) toast.error('刷新状态失败', { description: s.results.find((r) => !r.ok && !r.skipped)?.detail })
      else toast.info('状态已刷新')
    },
    onError: (e) => toast.error('刷新状态失败', { description: e.message }),
  })
}

/** Buddy 每日任务（入队后由 TaskRunner 逐步执行）。 */
export function useDailyAll() {
  const refresh = useRefreshAfterTask()
  const qc = useQueryClient()
  const daily = useMutation<DailyStarted[], Error, void>({
    mutationFn: () =>
      api<{ started: DailyStarted[] }>('/admin/tasks/daily-all', {
        json: { realm: 'cn' },
        timeoutMs: LONG,
      }).then((r) => r.started),
    onSuccess: (started) => {
      refresh()
      qc.invalidateQueries({ queryKey: ['task-status'] })
      const ok = started.filter((s) => !s.error).length
      if (!started.length) toast.info('没有可执行的 Buddy 账号')
      else
        toast.success(`已为 ${ok} 个国内版 Buddy 账号入队`, {
          description: '任务在后台异步执行，可在下方「Buddy 每日任务进度」实时查看。',
        })
    },
    onError: (e) => toast.error('入队失败', { description: e.message }),
  })

  // 后台任务完成后再刷新积分；重复入队或离开任务页时取消旧计划。
  useEffect(() => {
    if (!daily.isSuccess) return
    const first = window.setTimeout(refresh, 45_000)
    const last = window.setTimeout(refresh, 120_000)
    return () => {
      window.clearTimeout(first)
      window.clearTimeout(last)
    }
  }, [daily.isSuccess, daily.submittedAt, refresh])

  return daily
}

/** 查限时补偿状态（只读，但会真打上游，故手动触发）。 */
export function useCheckCompensation() {
  return useMutation<CompensationRow[], Error, void>({
    mutationFn: async () => {
      const rows: CompensationRow[] = []
      for (const realm of REALMS) {
        const r = await api<{ results?: Omit<CompensationRow, 'realm'>[] }>(`/admin/compensation?realm=${realm}&provider=buddy`, { timeoutMs: LONG })
        for (const row of r.results ?? []) rows.push({ ...row, realm })
      }
      return rows
    },
    onError: (e) => toast.error('查询失败', { description: e.message }),
  })
}

/** 领取补偿（写操作：只领确实可领的，已领过的服务端会跳过）。 */
export function useClaimCompensation() {
  const refresh = useRefreshAfterTask()
  return useMutation<CompensationRow[], Error, void>({
    mutationFn: async () => {
      const rows: CompensationRow[] = []
      for (const realm of REALMS) {
        const r = await api<{ results?: Omit<CompensationRow, 'realm'>[] }>('/admin/compensation/claim', {
          json: { realm, provider: 'buddy' },
          timeoutMs: LONG,
        })
        for (const row of r.results ?? []) rows.push({ ...row, realm })
      }
      return rows
    },
    onSuccess: (rows) => {
      refresh()
      const got = rows.filter((r) => r.claimed && !r.alreadyClaimed)
      if (got.length) toast.success(`领取成功 ${got.length} 个账号，共 +${got.reduce((s, r) => s + (r.creditNum ?? 0), 0)} 积分`)
      else toast.info('没有新领取的补偿')
    },
    onError: (e) => toast.error('领取失败', { description: e.message }),
  })
}

/** 单账号任务进度；进行中每 5 秒自动刷新。 */
export function useTaskStatus(uid: string) {
  return useQuery({
    queryKey: ['task-status', uid],
    enabled: uid !== '',
    queryFn: ({ signal }) => api<{ status: RunState | null }>(`/admin/tasks/status?uid=${encodeURIComponent(uid)}`, { signal }).then((r) => r.status),
    refetchInterval: (q) => (q.state.data && !q.state.data.finished ? 5000 : false),
  })
}
