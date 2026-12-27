import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from './api'
import { sortByOrder } from './queries'
import type { Realm } from './types'

const REALMS: Realm[] = ['cn', 'global']

export type Strategy = 'expiry' | 'roundrobin' | 'random' | 'pace' | 'ceiling'

export interface CustomAggregateGroup {
  key: string
  name: string
  models: string[]
}

export interface RoutingConfig {
  strategy: Strategy
  ceilingPct?: number
  paceWindowHours?: number
  maxRetries: number
  softCooldownSeconds: number
  autoTaskCron: boolean
  autoRefreshCredential: boolean
  autoContinuation?: boolean
  cnTaskJitter?: boolean
  modelFallbackEnabled?: boolean
  modelFallbackMap?: Record<string, string[]>
  aggregatePreferFree?: boolean
  aggregatePriority?: Record<string, string[]>
  aggregateCustomGroups?: CustomAggregateGroup[]
  aggregateHiddenGroups?: string[]
}

export interface AggregateCandidateInfo {
  provider: string
  realId: string
  realName: string
  isFree: boolean
  /** -1 表示上游未标注倍率 */
  price: number
  supportsImage: boolean
  disabled: boolean
  online?: boolean
}

export interface AggregateAvailableModel {
  provider: string
  realId: string
  realName: string
  isFree: boolean
  price: number
  disabled: boolean
}

export interface AggregateOverviewModel {
  key: string
  name: string
  isBuiltin?: boolean
  isCustomized?: boolean
  candidates: AggregateCandidateInfo[]
}

export interface AggregateOverview {
  ok: boolean
  preferFree: boolean
  priority: Record<string, string[]>
  customGroups?: CustomAggregateGroup[]
  hiddenGroups?: string[]
  builtinKeys?: string[]
  models: AggregateOverviewModel[]
  availableModels?: AggregateAvailableModel[]
}

export interface UnifiedModelRule {
  alias: string
  targets: Record<string, string>
  description?: string
}

export interface UnifiedModelsConfig {
  enabled: boolean
  rules: UnifiedModelRule[]
}

function unwrapUnifiedModelsConfig(raw: UnifiedModelsConfig | { config?: UnifiedModelsConfig }): UnifiedModelsConfig {
  const cfg = 'config' in raw && raw.config ? raw.config : (raw as UnifiedModelsConfig)
  return {
    enabled: Boolean(cfg?.enabled),
    rules: Array.isArray(cfg?.rules)
      ? cfg.rules.map((r) => ({
          alias: String(r.alias ?? ''),
          targets: r.targets && typeof r.targets === 'object' ? { ...r.targets } : {},
          ...(r.description ? { description: String(r.description) } : {}),
        }))
      : [],
  }
}

export function useUnifiedModelsConfig() {
  return useQuery({
    queryKey: ['unified-models'],
    queryFn: () =>
      api<{ ok?: boolean; config?: UnifiedModelsConfig } | UnifiedModelsConfig>('/admin/config/unified-models').then(
        unwrapUnifiedModelsConfig,
      ),
    staleTime: 60_000,
  })
}

export function useSaveUnifiedModels() {
  const qc = useQueryClient()
  return useMutation<UnifiedModelsConfig, Error, UnifiedModelsConfig>({
    mutationFn: (v) =>
      api<{ ok?: boolean; config?: UnifiedModelsConfig } | UnifiedModelsConfig>('/admin/config/unified-models', {
        json: { enabled: v.enabled, rules: v.rules },
      }).then(unwrapUnifiedModelsConfig),
    onSuccess: (cfg) => {
      qc.setQueryData(['unified-models'], cfg)
      qc.invalidateQueries({ queryKey: ['models'] })
      toast.success('统一模型映射已保存', {
        description: cfg.enabled ? `已启用 ${cfg.rules.length} 条出口感知别名规则。` : '统一模型映射当前处于关闭状态。',
      })
    },
    onError: (e) => toast.error('保存统一模型映射失败', { description: e.message }),
  })
}

export function useRoutingConfig() {
  return useQuery({
    queryKey: ['routing'],
    queryFn: () => api<{ config: RoutingConfig }>('/admin/config/routing').then((r) => r.config),
    staleTime: 60_000,
  })
}

export function useSaveRouting() {
  const qc = useQueryClient()
  return useMutation<RoutingConfig, Error, Partial<RoutingConfig>>({
    mutationFn: (v) => api<{ config: RoutingConfig }>('/admin/config/routing', { json: v }).then((r) => r.config),
    onSuccess: (cfg) => {
      qc.setQueryData(['routing'], cfg)
      qc.invalidateQueries({ queryKey: ['aggregate-overview'] })
      qc.invalidateQueries({ queryKey: ['models'] })
      toast.success('路由与调度配置已保存', {
        description: '国内版和国际版分片都已生效。',
      })
    },
    onError: (e) => toast.error('保存失败', { description: e.message }),
  })
}

export function useAggregateOverview(enabled = true) {
  return useQuery({
    queryKey: ['aggregate-overview'],
    enabled,
    queryFn: () => api<AggregateOverview>('/admin/models/aggregate'),
    staleTime: 60_000,
  })
}

/**
 * 防封（风控规避）配置。**全部即时生效**，改完不用重启。
 *
 * ⚠️ `0` 在五个数值字段上的语义**各不相同**（不限制 / 关闭 / 关闭 / 不限速 / 不抖动），
 * 所以 UI 既不能把 0 当「没填」显示成空，也不能用 `|| 默认值` 兜底 ——
 * 那是本项目反复吃过亏的 `parseInt(x) || 默认值` 同型缺陷。
 */
export interface SafetyConfig {
  sessionTrace: boolean
  /** 模型级冷却总开关。关掉 = 既不写入也不拦截模型级冷却（账号级维度不受影响）。 */
  modelCooldownEnabled: boolean
  maxContextMessages: number
  burnRateWindowMs: number
  burnRateThresholdPct: number
  rateLimitQps: number
  rateJitterMs: number
}

export function useSafetyConfig() {
  return useQuery({
    queryKey: ['safety'],
    queryFn: () => api<{ config: SafetyConfig }>('/admin/config/safety').then((r) => r.config),
    staleTime: 60_000,
  })
}

export function useSaveSafety() {
  const qc = useQueryClient()
  return useMutation<SafetyConfig, Error, SafetyConfig>({
    mutationFn: (v) => api<{ config: SafetyConfig }>('/admin/config/safety', { json: v }).then((r) => r.config),
    onSuccess: (cfg) => {
      // 后端会把越界值夹到合法区间，故必须用返回值覆盖缓存：表单跟着回到「真实生效值」，
      // 否则用户看到的仍是自己填的那个数，会以为没保存成功。
      qc.setQueryData(['safety'], cfg)
      toast.success('防封配置已保存', {
        description: '国内版和国际版分片都已生效，表单已回填后端实际生效的值。',
      })
    },
    onError: (e) => toast.error('保存失败', { description: e.message }),
  })
}

export interface CorsConfig {
  enabled: boolean
  origins: string[]
  maxAge: number
  source: 'runtime' | 'env'
  envOrigins: string[]
}

export function useCorsConfig() {
  return useQuery({
    queryKey: ['cors-config'],
    queryFn: () => api<{ config: CorsConfig }>('/admin/config/cors').then((r) => r.config),
    staleTime: 60_000,
  })
}

export function useSaveCorsConfig() {
  const qc = useQueryClient()
  return useMutation<
    CorsConfig,
    Error,
    { enabled?: boolean; origins?: string[] | string; maxAge?: number; resetToEnv?: boolean }
  >({
    mutationFn: (v) => api<{ config: CorsConfig }>('/admin/config/cors', { json: v }).then((r) => r.config),
    onSuccess: (cfg) => {
      qc.setQueryData(['cors-config'], cfg)
      toast.success('数据面跨域配置已生效', {
        description: cfg.enabled ? `当前放行 ${cfg.origins.join(', ')}` : '当前已关闭浏览器跨域访问。',
      })
    },
    onError: (e) => toast.error('保存跨域配置失败', { description: e.message }),
  })
}

export function usePermanentLocks() {
  return useQuery({
    queryKey: ['perm-locks'],
    queryFn: () => api<{ locks: Record<string, boolean> }>('/admin/permanent-locks').then((r) => r.locks),
  })
}

export function useSetPermanentLock() {
  const qc = useQueryClient()
  return useMutation<unknown, Error, { provider: string; name: string; locked: boolean }>({
    mutationFn: ({ provider, locked }) => api('/admin/permanent-locks', { json: { provider, locked } }),
    onSuccess: (_r, v) => {
      qc.invalidateQueries({ queryKey: ['perm-locks'] })
      toast.success(`${v.name} 永久积分锁已${v.locked ? '开启' : '解除'}`)
    },
    onError: (e) => toast.error('设置失败', { description: e.message }),
  })
}

export interface WafStatus {
  realm: Realm
  active: boolean
  until?: number
  recentUids?: number
  windowMs: number
  threshold: number
}

/** 出口 IP 被上游 WAF 拦截的熔断状态（两个分片各自独立）。 */
export function useWaf() {
  return useQuery({
    queryKey: ['waf'],
    queryFn: async () => {
      const out: WafStatus[] = []
      for (const realm of REALMS)
        out.push({
          ...(await api<Omit<WafStatus, 'realm'>>(`/admin/waf?realm=${realm}`)),
          realm,
        })
      return out
    },
    refetchInterval: 60_000,
  })
}

export function useClearWaf() {
  const qc = useQueryClient()
  return useMutation<unknown, Error, Realm[]>({
    mutationFn: async (realms) => {
      for (const realm of realms) await api('/admin/waf/clear', { json: { realm } })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['waf'] })
      toast.success('已解除 IP 级拦截', {
        description: '若其实是账号级问题，相关账号仍在各自的冷却中。',
      })
    },
    onError: (e) => toast.error('操作失败', { description: e.message }),
  })
}

/** 清空冷却：不传 uid = 全部账号（两个分片）；传 uid = 只清这一个号。 */
/** 单账号探测结果（`POST /admin/accounts/probe`）。 */
export interface ProbeResult {
  uid: string
  provider: string
  nickname: string
  model: string
  ok: boolean
  latencyMs: number
  /** healthy | account_problem | model_problem | upstream_problem | timeout */
  verdict: string
  detail: string
  note: string
}

export interface ProbeResponse {
  realm: string
  probedAt: number
  results: ProbeResult[]
  summary: Record<string, number>
}

/**
 * 探测账号当前是否真的可用。
 *
 * ⚠️ **会真实打一次上游**（`max_tokens: 32`，消耗极少配额），
 * 故只在用户主动点击时调用，绝不定时轮询。
 *
 * ⚠️ 这个功能此前**只存在于压缩产物里**、源码没有（P1：产物领先于源码）。
 * 一旦有人重建面板它就会消失，所以这里把它补回源码。
 */
export function useProbeAccount() {
  const qc = useQueryClient()
  return useMutation<ProbeResponse, Error, { uid: string; realm?: Realm }>({
    mutationFn: (v) => api<ProbeResponse>('/admin/accounts/probe', { json: v, timeoutMs: 120_000 }),
    onSuccess: (r) => {
      const one = r.results[0]
      if (!one) {
        toast.error('探测没有返回结果')
        return
      }
      const label: Record<string, string> = {
        healthy: '上游正常',
        account_problem: '账号问题',
        model_problem: '模型问题',
        upstream_problem: '上游问题',
        timeout: '超时',
      }
      const text = `${label[one.verdict] ?? one.verdict} · ${one.latencyMs}ms`
      if (one.verdict === 'healthy') toast.success(text)
      else toast.warning(text, { description: one.note || one.detail })
      void qc.invalidateQueries({ queryKey: ['accounts'] })
    },
    onError: (e) => toast.error('探测失败', { description: e.message }),
  })
}

export function useClearCooldowns() {
  const qc = useQueryClient()
  return useMutation<{ cleared: number; resetCount: number }, Error, { uid?: string; realm?: Realm } | void>({
    mutationFn: async (v) => {
      const realms = v && v.realm ? [v.realm] : REALMS
      let cleared = 0
      let resetCount = 0
      for (const realm of realms) {
        const r = await api<{ cleared: number; resetCount: number }>('/admin/cooldowns/clear', { json: { realm, uid: v ? v.uid : undefined } })
        cleared += r.cleared ?? 0
        resetCount += r.resetCount ?? 0
      }
      return { cleared, resetCount }
    },
    onSuccess: (r) => {
      for (const k of ['accounts', 'pool']) qc.invalidateQueries({ queryKey: [k] })
      toast.success('冷却已清空', {
        description: `解冻 ${r.resetCount} 个账号，清掉 ${r.cleared} 条模型级冷却。`,
      })
    },
    onError: (e) => toast.error('操作失败', { description: e.message }),
  })
}

export function useCredentialCount() {
  return useQuery({
    queryKey: ['credentials'],
    queryFn: async () => {
      let n = 0
      for (const realm of REALMS) n += (await api<{ count: number }>(`/admin/credentials?realm=${realm}`)).count
      return n
    },
    staleTime: 60_000,
  })
}

/** 保存供应商展示顺序（拖动排序）。乐观更新：松手即生效，失败再回滚。 */
export function useSetProviderOrder() {
  const qc = useQueryClient()
  type Data = { default: string; providers: { id: string }[]; order?: string[]; disabled?: string[] }
  return useMutation<unknown, Error, { order: string[]; disabled: string[] }, { prev?: Data }>({
    mutationFn: ({ order, disabled }) => api('/admin/providers/settings', { json: { order, disabled } }),
    onMutate: async ({ order }) => {
      await qc.cancelQueries({ queryKey: ['providers'] })
      const prev = qc.getQueryData<Data>(['providers'])
      if (prev) qc.setQueryData<Data>(['providers'], { ...prev, order, providers: sortByOrder(prev.providers, order) })
      return { prev }
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(['providers'], ctx.prev)
      toast.error('保存顺序失败', { description: e.message })
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['providers'] }),
  })
}

/** 停用 / 启用供应商（停用 = 模型从 /v1/models 消失，且拒绝路由到它）。 */
export function useSetProviderDisabled() {
  const qc = useQueryClient()
  return useMutation<
    unknown,
    Error,
    {
      id: string
      name: string
      disabled: boolean
      current: { order: string[]; disabled: string[] }
    }
  >({
    mutationFn: ({ id, disabled, current }) => {
      const next = new Set(current.disabled)
      if (disabled) next.add(id)
      else next.delete(id)
      return api('/admin/providers/settings', {
        json: { order: current.order, disabled: [...next] },
      })
    },
    onSuccess: (_r, v) => {
      for (const k of ['providers', 'models']) qc.invalidateQueries({ queryKey: [k] })
      toast.success(v.disabled ? `已停用 ${v.name}` : `已启用 ${v.name}`, {
        description: v.disabled ? '它的模型不再出现在 /v1/models，请求也不会路由过去。' : '它的模型重新出现在 /v1/models。',
      })
    },
    onError: (e) => toast.error('操作失败', { description: e.message }),
  })
}

/**
 * 单账号的防封覆盖。
 *
 * ## 为什么需要它（用户 2026-10-22 要求）
 *
 * > 「我希望这个功能放到账号那里，因为我目前只是不想给 qd 限制，
 * > 防封开关也是，我希望我可以每个账号不同设置」
 *
 * 不同上游的风控模型完全不同：`workbuddy` 要伪装（节奏、b3），
 * `qodercn` 用官方凭据实测 20 并发零损伤。一个全局开关只能让两边互相迁就。
 *
 * ## 语义：`null` = 删除该覆盖，回到「沿用全局」
 *
 * ⚠️ 不能用「填一个看起来像默认值的数字」来代替删除 ——
 * 全局默认将来一改，它就静默偏离了。
 */
export type SafetyOverride = Partial<{
  sessionTrace: boolean
  modelCooldownEnabled: boolean
  maxContextMessages: number
  burnRateWindowMs: number
  burnRateThresholdPct: number
  rateLimitQps: number
  rateJitterMs: number
}>

export interface AccountSafetyResponse {
  ok: true
  uid: string
  realm: string
  override: SafetyOverride
  /** 全局值（弹窗里作对照显示） */
  global?: SafetyConfig
  /** 合并后**实际生效**的值（面板据此回显「到底受不受限制」） */
  effective: SafetyConfig
  /** 越界的字段名（后端如实回报，不静默） */
  rejected?: string[]
}

export function useAccountSafety(uid: string | null, realm: string) {
  return useQuery({
    queryKey: ['account-safety', realm, uid],
    enabled: uid !== null && uid !== '',
    queryFn: () =>
      api<AccountSafetyResponse>(
        `/admin/accounts/safety?uid=${encodeURIComponent(uid ?? '')}&realm=${encodeURIComponent(realm)}`,
      ),
    staleTime: 0,
  })
}

export function useSaveAccountSafety() {
  const qc = useQueryClient()
  return useMutation<
    AccountSafetyResponse,
    Error,
    { uid: string; realm: string; patch: Record<string, unknown> }
  >({
    // ⚠️ `patch` 里只放**用户真正改过的**字段（或 `null` 表示恢复默认）。
    // 整体提交会把未改动的字段也固化成当前值，从此全局默认变化影响不到它。
    mutationFn: (v) =>
      api<AccountSafetyResponse>('/admin/accounts/safety', {
        json: { uid: v.uid, realm: v.realm, patch: v.patch },
      }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['account-safety'] })
      qc.invalidateQueries({ queryKey: ['accounts'] })
      qc.invalidateQueries({ queryKey: ['pool'] })
      if (r.rejected !== undefined && r.rejected.length > 0) {
        toast.warning('部分字段未生效', { description: `越界或类型不对：${r.rejected.join('、')}` })
      } else {
        toast.success('该账号的防封设置已保存', {
          description: '只影响这一个账号，其他账号继续沿用全局设置。',
        })
      }
    },
    onError: (e) => toast.error('保存失败', { description: e.message }),
  })
}

// ── 意图路由（Intent Routing） ──

export type IntentCategory = 'simple' | 'coding' | 'reasoning' | 'default'

export interface IntentRoutingConfig {
  enabled: boolean
  virtualModel: string
  routes: Record<IntentCategory, string>
  classifier: {
    enabled: boolean
    endpoint: string
    model: string
    timeoutMs: number
    hasApiKey: boolean
  }
}

export interface IntentRoutingSaveInput {
  enabled: boolean
  virtualModel: string
  routes: Record<IntentCategory, string>
  classifier: {
    enabled: boolean
    endpoint: string
    model: string
    timeoutMs: number
    apiKey?: string
    clearApiKey?: boolean
  }
}

export interface IntentDecisionRecord {
  id: string
  at: number
  virtualModel: string
  intent: IntentCategory
  targetModel: string
  classifier: 'heuristic' | 'llm' | 'fallback'
  latencyMs: number
  reason: string
  promptChars: number
}

export function useIntentRoutingConfig() {
  return useQuery({
    queryKey: ['intent-routing'],
    queryFn: () =>
      api<{ ok?: boolean; config: IntentRoutingConfig }>('/admin/config/intent-routing').then((r) => r.config),
    staleTime: 60_000,
  })
}

export function useSaveIntentRouting() {
  const qc = useQueryClient()
  return useMutation<IntentRoutingConfig, Error, IntentRoutingSaveInput>({
    mutationFn: (v) =>
      api<{ ok?: boolean; config: IntentRoutingConfig }>('/admin/config/intent-routing', { json: v }).then((r) => r.config),
    onSuccess: (cfg) => {
      qc.setQueryData(['intent-routing'], cfg)
      qc.invalidateQueries({ queryKey: ['models'] })
      toast.success('意图路由配置已保存', {
        description: cfg.enabled ? `虚拟模型 ${cfg.virtualModel} 已在双分片生效。` : '意图路由当前处于关闭状态。',
      })
    },
    onError: (e) => toast.error('保存意图路由失败', { description: e.message }),
  })
}

export function useIntentDecisions(enabled = true) {
  return useQuery({
    queryKey: ['intent-decisions'],
    enabled,
    queryFn: () =>
      api<{ ok?: boolean; decisions: IntentDecisionRecord[] }>('/admin/config/intent-routing/decisions?limit=20').then(
        (r) => r.decisions ?? [],
      ),
    staleTime: 10_000,
  })
}

export function useClearIntentDecisions() {
  const qc = useQueryClient()
  return useMutation<{ cleared: number }, Error, void>({
    mutationFn: () => api<{ cleared: number }>('/admin/config/intent-routing/decisions/clear', { json: {} }),
    onSuccess: (r) => {
      qc.setQueryData(['intent-decisions'], [])
      toast.success('已清空意图决策记录', { description: `共清理 ${r.cleared} 条内存追踪记录。` })
    },
    onError: (e) => toast.error('清空失败', { description: e.message }),
  })
}

// ── 每日配额窗口预热（Window Warmup） ──

export interface WindowWarmupConfig {
  enabled: boolean
  scheduleTime: string
  providers: string[]
  model: string
  maxAccounts: number
}

export interface WindowWarmupAccountResult {
  uid: string
  uidPrefix: string
  provider: string
  realm: string
  model: string
  ok: boolean
  status: number
  latencyMs: number
  error?: string
}

export interface WindowWarmupRunSummary {
  at: number
  day: string
  trigger: 'cron' | 'manual'
  total: number
  succeeded: number
  failed: number
  skipped: number
  results: WindowWarmupAccountResult[]
}

export interface WindowWarmupState {
  lastRunDay: string
  lastRunAt: number
  lastTrigger?: 'cron' | 'manual'
  lastSummary?: WindowWarmupRunSummary
}

export interface WindowWarmupPayload {
  config: WindowWarmupConfig
  state: WindowWarmupState
}

export function useWindowWarmup() {
  return useQuery({
    queryKey: ['window-warmup'],
    queryFn: () => api<WindowWarmupPayload>('/admin/config/window-warmup'),
    staleTime: 60_000,
  })
}

export function useSaveWindowWarmup() {
  const qc = useQueryClient()
  return useMutation<WindowWarmupPayload, Error, Partial<WindowWarmupConfig>>({
    mutationFn: (v) => api<WindowWarmupPayload>('/admin/config/window-warmup', { json: v }),
    onSuccess: (data) => {
      qc.setQueryData(['window-warmup'], data)
      toast.success('每日窗口预热配置已保存', {
        description: data.config.enabled ? `将在北京时间 ${data.config.scheduleTime} 自动预热。` : '定时窗口预热当前处于关闭状态。',
      })
    },
    onError: (e) => toast.error('保存窗口预热配置失败', { description: e.message }),
  })
}

export function useRunWindowWarmup() {
  const qc = useQueryClient()
  return useMutation<
    { summary: WindowWarmupRunSummary; state: WindowWarmupState },
    Error,
    { force?: boolean; providers?: string[]; model?: string } | void
  >({
    mutationFn: (v) => api('/admin/window-warmup/run', { json: v ?? { force: true }, timeoutMs: 120_000 }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['window-warmup'] })
      const s = res.summary
      if (s.total === 0) {
        toast.info('未命中需要预热的健康账号')
      } else if (s.failed === 0) {
        toast.success(`预热完成：成功 ${s.succeeded} / ${s.total} 个账号`)
      } else {
        toast.warning(`预热完成：成功 ${s.succeeded}，失败 ${s.failed}`)
      }
    },
    onError: (e) => toast.error('手动预热失败', { description: e.message }),
  })
}

// ── OTLP/HTTP JSON 追踪导出 ──

export interface OtelConfig {
  enabled: boolean
  endpoint: string
  serviceName: string
  headerName: string
  headerPrefix: string
  hasToken: boolean
  sampleRate: number
  timeoutMs: number
}

export interface OtelSaveInput {
  enabled: boolean
  endpoint: string
  serviceName: string
  headerName: string
  headerPrefix: string
  sampleRate: number
  timeoutMs: number
  token?: string
  clearToken?: boolean
}

export interface OtelTestResult {
  ok: boolean
  status: number
  latencyMs: number
  endpoint: string
  error?: string
}

export function useOtelConfig() {
  return useQuery({
    queryKey: ['otel-config'],
    queryFn: () => api<{ ok?: boolean; config: OtelConfig }>('/admin/config/otel').then((r) => r.config),
    staleTime: 60_000,
  })
}

export function useSaveOtelConfig() {
  const qc = useQueryClient()
  return useMutation<OtelConfig, Error, OtelSaveInput>({
    mutationFn: (v) => api<{ ok?: boolean; config: OtelConfig }>('/admin/config/otel', { json: v }).then((r) => r.config),
    onSuccess: (cfg) => {
      qc.setQueryData(['otel-config'], cfg)
      toast.success('OTLP 追踪配置已保存', {
        description: cfg.enabled ? '元数据追踪已开启，认证令牌已加密落库。' : 'OTLP 导出当前处于关闭状态。',
      })
    },
    onError: (e) => toast.error('保存 OTLP 配置失败', { description: e.message }),
  })
}

export function useTestOtel() {
  return useMutation<{ ok: boolean; result: OtelTestResult }, Error, Partial<OtelSaveInput>>({
    mutationFn: (v) => api<{ ok: boolean; result: OtelTestResult }>('/admin/config/otel/test', { json: v, timeoutMs: 20_000 }),
    onSuccess: (res) => {
      if (res.ok) {
        toast.success(`OTLP 连通正常（HTTP ${res.result.status} · ${res.result.latencyMs}ms）`)
      } else {
        toast.error('OTLP 测通失败', { description: res.result.error ?? `HTTP ${res.result.status}` })
      }
    },
    onError: (e) => toast.error('OTLP 测通失败', { description: e.message }),
  })
}
