import {
  AlertTriangle,
  CalendarCheck,
  CheckCircle2,
  Clock,
  ExternalLink,
  Gift,
  Info,
  ListChecks,
  Loader2,
  RefreshCw,
  Sparkles,
  XCircle,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { PageHeader } from '@/components/layout/PageHeader'
import { Badge, type Tone } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Select, Switch } from '@/components/ui/input'
import { Empty, Progress, ProviderAvatar, Skeleton } from '@/components/ui/misc'
import { Table, TD, TH, THead, TR } from '@/components/ui/table'
import { useRoutingConfig, useSaveRouting } from '@/lib/config'
import { useAccounts, useProviders } from '@/lib/queries'
import { navigate } from '@/lib/router'
import {
  classifyCheckinRow,
  summarizeCheckin,
  useCheckCompensation,
  useCheckinAll,
  useCheckinProvider,
  useClaimCompensation,
  useDailyAll,
  useTaskStatus,
  type CheckinSummary,
  type CompensationRow,
  type DailyStarted,
} from '@/lib/tasks'
import type { Realm } from '@/lib/types'
import { cn, fmtDateTime, fmtInt, fmtRelative } from '@/lib/utils'

type Last =
  | { kind: 'checkin'; at: number; data: CheckinSummary }
  | { kind: 'daily'; at: number; data: DailyStarted[] }
  | { kind: 'comp-check' | 'comp-claim'; at: number; data: CompensationRow[] }

const CARD_ICON_TONES = {
  warning: 'bg-[#FF9F0A]/14 text-[#B25E00] dark:bg-[#FF9F0A]/16 dark:text-[#FF9F0A]',
  success: 'bg-[#30D158]/14 text-[#1D8338] dark:bg-[#30D158]/16 dark:text-[#30D158]',
  primary: 'bg-[#0071E3]/10 text-[#0071E3] dark:bg-[#0A84FF]/16 dark:text-[#409CFF]',
}

/** 后端 TaskRunner 动作标识 → 中文可读名（未知动作自动保留原名）。 */
const ACTION_LABEL: Record<string, string> = {
  listTasks: '拉取任务列表',
  acceptPending: '接受待领取任务',
  checkin: '每日签到',
  balance: '刷新账号余额',
  webDailyChat: '国际版网页活跃打卡',
  makeup: '使用补登卡补签',
  buddyBox: '开启每日盲盒',
  travel: '猫猫旅行（领奖并出发）',
  redeemStreak: '连登档位兑换',
  lottery: '每日抽奖',
  chat5: '日常对话活跃上报',
  firstBuddy: '领养首只 Buddy',
  richMeow: '桌面端猫猫对话上报',
  buddyApp: '体验 Buddy App 上报',
  automationCreate: '创建自动化任务上报',
  libraryRead: '浏览网页知识库上报',
  templateUse: '使用提示词模板上报',
  playbookPrompt: '发送指南提示词上报',
  createCanvas: '创建设计画布上报',
  hpAppearance: '更换外观皮肤上报',
  skillShare: '分享市场技能',
  sequentialTask1: '小程序顺序任务（一）',
  sequentialTask2: '小程序顺序任务（二）',
  expert5: '召唤专家真实对话（×5）',
  expertTeamUse3: '体验专家团队真实对话（×3）',
  skill1: '调用技能真实对话',
  expertLighthouse: '体验灯塔专家真实对话',
  expertUseMaidehao: '体验专家 · 麦德好',
  expertUseDouyinyin: '体验专家 · 豆音音',
  expertUseShangjia: '体验专家 · 商家宣传',
  expertUseBowangwang: '体验专家 · 博旺旺',
  valorantExpert: '体验无畏契约专家',
  blackCat: '夜猫子时段真实对话',
  verifyAndClaim: '核验进度并自动领奖',
}

/** 任务码 → 中文短名（用于 verifyAndClaim 拼接「核验并领奖 · xxx」）。 */
const TASK_CODE_LABEL: Record<string, string> = {
  _probe: '前置检查',
  checkin: '每日签到',
  makeup: '补登卡',
  buddy_box: '每日盲盒',
  travel: '猫猫旅行',
  redeem_streak: '连登兑换',
  lottery: '每日抽奖',
  web_daily_chat: '网页活跃打卡',
  chat_5: '日常对话活跃',
  first_buddy: '领养首只 Buddy',
  RichMeow_Chat: '桌面端猫猫对话',
  Buddy_App: 'Buddy App',
  Buddy_App_QQ: 'Buddy App（QQ）',
  automation_1: '自动化任务',
  Library_read: '网页知识库',
  template_5: '提示词模板',
  playbook_prompt: '指南提示词',
  create_canvas: '设计画布',
  Hp_Appearance: '外观皮肤',
  skill_share: '分享市场技能',
  Sequential_Tasks_1: '小程序任务（一）',
  Sequential_Tasks_2: '小程序任务（二）',
  expert_5: '专家召唤',
  Expert_team_use_3: '专家团队',
  skill_1: '技能调用',
  Expert_lighthouse: '灯塔专家',
  expert_use_maidehao: '专家 · 麦德好',
  expert_use_douyinyin: '专家 · 豆音音',
  expert_use_shangjia_xuanchuan: '专家 · 商家宣传',
  expert_use_bowangwang: '专家 · 博旺旺',
  black_cat: '夜猫子任务',
}

function formatStepLabel(code: string, action: string): { title: string; raw: string } {
  const actionName = ACTION_LABEL[action]
  const codeName = TASK_CODE_LABEL[code]
  if (action === 'verifyAndClaim') {
    const title = codeName ? `核验并领奖 · ${codeName}` : code ? `核验并领奖 · ${code}` : '核验进度并自动领奖'
    return { title, raw: `${code} → ${action}` }
  }
  const title = actionName ?? codeName ?? action
  const raw = code && code !== '_probe' && code !== action ? `${code} · ${action}` : action
  return { title, raw }
}

const AUTO_SCHEDULE_ITEMS = [
  { time: '每天 01:00', desc: 'Buddy 完整任务（国内版）' },
  { time: '每天 03:00', desc: '失败账号自动补跑一次' },
  { time: '09:00 & 21:00', desc: '全供应商签到（21:00 仅补跑失败项）' },
  { time: '每日 1 次', desc: '国际版网页活跃打卡' },
]

function TaskCard({
  icon: Icon,
  tone,
  title,
  tag,
  tagTone = 'neutral',
  children,
  actions,
}: {
  icon: LucideIcon
  tone: keyof typeof CARD_ICON_TONES
  title: string
  tag: string
  tagTone?: Tone
  children: ReactNode
  actions: ReactNode
}) {
  return (
    <Card className="flex min-w-0 flex-col p-5">
      <div className="flex items-start justify-between gap-2">
        <div className={cn('flex size-9 shrink-0 items-center justify-center rounded-xl [&_svg]:size-[16px]', CARD_ICON_TONES[tone])}>
          <Icon strokeWidth={1.75} />
        </div>
        <Badge tone={tagTone} className="shrink-0">
          {tag}
        </Badge>
      </div>
      <h3 className="mt-3 text-[15px] font-semibold tracking-[-0.01em]">{title}</h3>
      <div className="text-muted-foreground mt-2 min-w-0 flex-1 space-y-2 text-[12.5px] leading-relaxed">{children}</div>
      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-black/[0.05] pt-3.5 dark:border-white/[0.06]">{actions}</div>
    </Card>
  )
}

function MetaRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <span className="text-foreground/75 w-14 shrink-0 font-medium">{label}</span>
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </div>
  )
}

export function TasksPage() {
  const checkin = useCheckinAll()
  const refreshProvider = useCheckinProvider()
  const daily = useDailyAll()
  const check = useCheckCompensation()
  const claim = useClaimCompensation()
  const accounts = useAccounts()
  const providers = useProviders()
  const routing = useRoutingConfig()
  const saveRouting = useSaveRouting()
  const [last, setLast] = useState<Last | null>(null)
  const [confirmDaily, setConfirmDaily] = useState(false)
  const [confirmClaim, setConfirmClaim] = useState(false)

  const providerMap = useMemo(
    () => new Map((providers.data?.providers ?? []).map((p) => [p.id, p])),
    [providers.data],
  )

  const nameOf = useMemo(() => {
    const m = new Map((accounts.data ?? []).map((a) => [a.uid, a.nickname]))
    return (uid: string, nickname?: string) => nickname || m.get(uid) || uid.slice(0, 12)
  }, [accounts.data])

  const providerName = (id: string) => providerMap.get(id)?.name ?? id

  /** 基于现有 accounts + providers 实时统计三类任务的覆盖范围（不依赖新后端接口）。 */
  const coverage = useMemo(() => {
    const list = accounts.data ?? []
    const disabledCount = list.filter((a) => a.disabled).length
    const reloginCount = list.filter((a) => !a.disabled && a.needsRelogin).length

    const checkinAccounts = list.filter((a) => {
      if (a.disabled || a.needsRelogin) return false
      const p = providerMap.get(a.provider)
      return p ? p.capabilities.checkin : true
    })
    const checkinProviderNames = [...new Set(checkinAccounts.map((a) => providerMap.get(a.provider)?.name ?? a.provider))]

    const unsupportedAccounts = list.filter((a) => {
      if (a.disabled || a.needsRelogin) return false
      const p = providerMap.get(a.provider)
      return p ? !p.capabilities.checkin : false
    })
    const unsupportedProviderNames = [...new Set(unsupportedAccounts.map((a) => providerMap.get(a.provider)?.name ?? a.provider))]

    const manualNoticeProviders = [...new Set(
      checkinAccounts
        .filter((a) => a.provider === 'raccoon' || a.provider === 'doubaowork' || a.provider === 'bailucode')
        .map((a) => providerMap.get(a.provider)?.name ?? a.provider),
    )]

    const buddyCnActive = list.filter((a) => a.provider === 'buddy' && a.realm === 'cn' && !a.disabled)
    const buddyCnAll = list.filter((a) => a.provider === 'buddy' && a.realm === 'cn')

    return {
      totalAccounts: list.length,
      disabledCount,
      reloginCount,
      checkinCount: checkinAccounts.length,
      checkinProviderNames,
      unsupportedCount: unsupportedAccounts.length,
      unsupportedProviderNames,
      manualNoticeProviders,
      buddyCnActiveCount: buddyCnActive.length,
      buddyCnAllCount: buddyCnAll.length,
    }
  }, [accounts.data, providerMap])

  const runningTaskName = checkin.isPending
    ? '每日签到（全部供应商）'
    : refreshProvider.isPending
      ? '刷新 Raccoon 签到状态'
      : daily.isPending
      ? 'Buddy 每日任务入队'
      : check.isPending
        ? '限时补偿积分 · 查状态'
        : claim.isPending
          ? '限时补偿积分 · 领取'
          : ''

  const busy = Boolean(runningTaskName)
  const auto = routing.data?.autoTaskCron !== false

  /** 用户在官网手动完成滑块领取后，只重新检查 Raccoon 并把结果合并回当前表格。 */
  const handleRefreshRaccoon = () => {
    refreshProvider.mutate('raccoon', {
      onSuccess: (summary) => {
        setLast((prev) => {
          if (prev === null || prev.kind !== 'checkin') {
            return { kind: 'checkin', at: Date.now(), data: summary }
          }
          const kept = prev.data.results.filter((r) => r.provider !== 'raccoon')
          return { kind: 'checkin', at: Date.now(), data: summarizeCheckin([...kept, ...summary.results]) }
        })
      },
    })
  }

  return (
    <>
      <PageHeader
        title="任务中心"
        description="手动触发入口、自动调度状态与逐账号结果查看；不同任务只作用于对应供应商与账号，并非全部账号都会执行。"
      />

      {/* 1. 自动调度状态卡（后台定时运行） */}
      <Card className={cn('mb-4 min-w-0 overflow-hidden p-4 sm:p-5', !auto && 'border-[#FF9F0A]/40 bg-[#FF9F0A]/[0.05]')}>
        <div className="flex flex-wrap items-start justify-between gap-3 sm:items-center">
          <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
            <div
              className={cn(
                'mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg sm:mt-0',
                auto ? 'bg-black/[0.04] text-foreground dark:bg-white/[0.06]' : 'bg-[#FF9F0A]/15 text-[#B25E00] dark:text-[#FF9F0A]',
              )}
            >
              <Clock className="size-4" strokeWidth={1.75} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14.5px] font-semibold tracking-[-0.01em]">自动调度（后台定时运行）</span>
                <Badge tone={auto ? 'success' : 'warning'} dot>
                  {auto ? '已开启' : '已暂停'}
                </Badge>
              </div>
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed break-words">
                {auto
                  ? '按北京时间自动运行以下日常计划（一次性「限时补偿积分」不包含在内，需手动操作）。'
                  : '定时任务已暂停，期间仅通过下方手动按钮触发；重新打开后立即生效，无需重启。'}
              </p>
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-3 sm:ml-0">
            <Switch
              label="自动调度"
              checked={auto}
              disabled={routing.isLoading || saveRouting.isPending}
              onCheckedChange={(v) => saveRouting.mutate({ autoTaskCron: v })}
            />
            <button
              type="button"
              className="text-primary cursor-pointer text-[13px] font-medium hover:underline"
              onClick={() => navigate('config')}
            >
              更多设置
            </button>
          </div>
        </div>

        {auto && (
          <div className="mt-3.5 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {AUTO_SCHEDULE_ITEMS.map((it) => (
              <div
                key={it.time}
                className="min-w-0 rounded-lg border border-black/[0.05] bg-black/[0.02] px-3 py-2 dark:border-white/[0.06] dark:bg-white/[0.03]"
              >
                <div className="font-sans text-[12px] font-semibold text-foreground tabular-nums">{it.time}</div>
                <div className="text-muted-foreground mt-0.5 text-[11.5px] leading-snug break-words">{it.desc}</div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* 2. 账号覆盖说明（实时基于当前账号池与供应商能力计算） */}
      <Card className="mb-4 min-w-0 overflow-hidden p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Info className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
            <h2 className="text-[14px] font-semibold tracking-[-0.01em]">当前账号覆盖说明</h2>
          </div>
          <span className="text-muted-foreground font-sans text-xs tabular-nums">
            池内共 {fmtInt(coverage.totalAccounts)} 个账号
          </span>
        </div>

        {accounts.isLoading || providers.isLoading ? (
          <div className="mt-3 grid gap-3 md:grid-cols-3">
            <Skeleton className="h-20" />
            <Skeleton className="h-20" />
            <Skeleton className="h-20" />
          </div>
        ) : (
          <div className="mt-3 grid gap-3 md:grid-cols-3">
            <div className="min-w-0 rounded-xl border border-black/[0.05] bg-black/[0.015] p-3.5 dark:border-white/[0.06] dark:bg-white/[0.025]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium">一键签到</span>
                <Badge tone={coverage.checkinCount > 0 ? 'success' : 'neutral'} className="font-sans tabular-nums">
                  {fmtInt(coverage.checkinCount)} 个账号 / {fmtInt(coverage.checkinProviderNames.length)} 家
                </Badge>
              </div>
              <p className="text-muted-foreground mt-1.5 text-xs leading-relaxed break-words">
                {coverage.checkinProviderNames.length > 0
                  ? `参与供应商：${coverage.checkinProviderNames.join('、')}。`
                  : '当前没有支持签到的启用账号。'}
                {coverage.unsupportedCount > 0 && (
                  <> 不支持签到的供应商（{coverage.unsupportedProviderNames.join('、')}，共 {fmtInt(coverage.unsupportedCount)} 个）会自动跳过。</>
                )}
                {(coverage.disabledCount > 0 || coverage.reloginCount > 0) && (
                  <>
                    {' '}
                    已停用（{fmtInt(coverage.disabledCount)}）或需重登（{fmtInt(coverage.reloginCount)}）账号会跳过。
                  </>
                )}
                {coverage.manualNoticeProviders.length > 0 ? (
                  <> {coverage.manualNoticeProviders.join(' / ')} 需在官网/官方客户端手动操作（结果行提供官网入口与刷新状态）。</>
                ) : (
                  <> Raccoon 滑块 / DoubaoWork 电脑版等需人工操作的账号会标为「需手动处理」。</>
                )}
              </p>
            </div>

            <div className="min-w-0 rounded-xl border border-black/[0.05] bg-black/[0.015] p-3.5 dark:border-white/[0.06] dark:bg-white/[0.025]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium">Buddy 每日任务</span>
                <Badge tone={coverage.buddyCnActiveCount > 0 ? 'info' : 'neutral'} className="font-sans tabular-nums">
                  仅国内版 · {fmtInt(coverage.buddyCnActiveCount)} 个
                </Badge>
              </div>
              <p className="text-muted-foreground mt-1.5 text-xs leading-relaxed break-words">
                仅对国内版 Buddy（<code className="font-mono text-[11px]">cn</code> 分片）且未停用的账号生效。
                内容含签到 + 成长任务 + 极短真实对话（会消耗少量真实额度，已达标自动跳过）+ 自动领奖。
              </p>
            </div>

            <div className="min-w-0 rounded-xl border border-black/[0.05] bg-black/[0.015] p-3.5 dark:border-white/[0.06] dark:bg-white/[0.025]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium">限时补偿积分</span>
                <Badge tone={coverage.buddyCnAllCount > 0 ? 'warning' : 'neutral'} className="font-sans tabular-nums">
                  仅国内版 · {fmtInt(coverage.buddyCnAllCount)} 个
                </Badge>
              </div>
              <p className="text-muted-foreground mt-1.5 text-xs leading-relaxed break-words">
                仅对国内版 Buddy 账号生效，属于官方临时开放的一次性补偿活动（不随自动调度运行）；建议先点「查状态（只读）」再决定是否领取。
              </p>
            </div>
          </div>
        )}
      </Card>

      {/* 3. 手动操作区（每屏仅 1 个 #0071E3 主按钮：一键签到） */}
      <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2 px-0.5">
        <h2 className="text-[14px] font-semibold tracking-[-0.01em]">手动触发操作</h2>
        <span className="text-muted-foreground text-xs">所有按钮均为幂等操作；请留意适用范围、读写性质与额度消耗</span>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <TaskCard
          icon={CalendarCheck}
          tone="success"
          title="每日签到（全部供应商）"
          tag="写操作 · 零额度消耗"
          tagTone="success"
          actions={
            <>
              <Button
                size="sm"
                disabled={busy || coverage.totalAccounts === 0}
                onClick={() =>
                  checkin.mutate(undefined, {
                    onSuccess: (data) => setLast({ kind: 'checkin', at: Date.now(), data }),
                  })
                }
              >
                {checkin.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <CalendarCheck strokeWidth={1.75} />}
                {checkin.isPending ? '串行签到中…' : '一键签到'}
              </Button>
              <span className="text-muted-foreground text-[11.5px]">直接串行执行，账号多时耗时数十秒</span>
            </>
          }
        >
          <MetaRow label="影响范围">
            全部支持签到的启用账号（当前 <strong className="text-foreground font-sans font-semibold tabular-nums">{fmtInt(coverage.checkinCount)}</strong> 个，含国内 / 国际版）
          </MetaRow>
          <MetaRow label="额度消耗">不消耗对话模型额度；仅调用各渠道签到接口</MetaRow>
          <MetaRow label="按钮行为">点击立即逐账号串行执行，避免并发触发风控；不支持或需人工处理的账号会在结果表写明原因</MetaRow>
        </TaskCard>

        <TaskCard
          icon={Sparkles}
          tone="primary"
          title="Buddy 每日任务（国内版）"
          tag="写操作 · 消耗少量额度"
          tagTone="warning"
          actions={
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || coverage.buddyCnActiveCount === 0}
                onClick={() => setConfirmDaily(true)}
              >
                {daily.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Sparkles strokeWidth={1.75} />}
                {daily.isPending ? '正在入队…' : '执行每日任务'}
              </Button>
              <span className="text-muted-foreground text-[11.5px]">点击先确认 · 提交后后台异步执行</span>
            </>
          }
        >
          <MetaRow label="影响范围">
            仅国内版 Buddy 启用账号（当前 <strong className="text-foreground font-sans font-semibold tabular-nums">{fmtInt(coverage.buddyCnActiveCount)}</strong> 个）
          </MetaRow>
          <MetaRow label="额度消耗">
            <span className="text-[#B25E00] dark:text-[#FF9F0A]">会消耗少量真实对话额度</span>（发极短对话完成专家 / 技能 / 夜猫子任务，已达标自动跳过）
          </MetaRow>
          <MetaRow label="按钮行为">确认后推入后台异步队列（签到 → 成长任务 → 真实对话 → 自动领奖），分步进度见下方区域</MetaRow>
        </TaskCard>

        <TaskCard
          icon={Gift}
          tone="warning"
          title="限时补偿积分（Buddy）"
          tag="只读查询 / 写操作领取"
          tagTone="neutral"
          actions={
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || coverage.buddyCnAllCount === 0}
                onClick={() =>
                  check.mutate(undefined, {
                    onSuccess: (data) => setLast({ kind: 'comp-check', at: Date.now(), data }),
                  })
                }
              >
                {check.isPending && <Loader2 className="animate-spin" strokeWidth={1.75} />}
                查状态（只读）
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || coverage.buddyCnAllCount === 0}
                onClick={() => setConfirmClaim(true)}
              >
                {claim.isPending && <Loader2 className="animate-spin" strokeWidth={1.75} />}
                领取补偿
              </Button>
            </>
          }
        >
          <MetaRow label="影响范围">
            仅国内版 Buddy 账号（当前 <strong className="text-foreground font-sans font-semibold tabular-nums">{fmtInt(coverage.buddyCnAllCount)}</strong> 个，一次性活动）
          </MetaRow>
          <MetaRow label="只读 / 写">「查状态」只读不改账号且零消耗；「领取补偿」为写操作（需二次确认），只领可领项，已领自动跳过</MetaRow>
          <MetaRow label="按钮行为">同步逐号查询或领取，结果直接显示在下方「执行结果」表中</MetaRow>
        </TaskCard>
      </div>

      {/* 4. 最近一次手动执行结果 */}
      <Card className="mt-4 min-w-0 overflow-hidden">
        <CardHeader className="flex-wrap gap-3">
          <div className="min-w-0">
            <CardTitle>执行结果</CardTitle>
            <CardDescription>
              {busy
                ? `正在执行「${runningTaskName}」…`
                : last
                  ? `${LAST_TITLE[last.kind]} · ${fmtRelative(last.at)}`
                  : '点击上方任意手动操作后，逐账号的即时执行结果会显示在这里。'}
            </CardDescription>
          </div>
          {last && !busy && (
            <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setLast(null)}>
              清空结果
            </Button>
          )}
        </CardHeader>
        {busy ? (
          <div className="space-y-2.5 px-5 pb-5">
            <div className="text-muted-foreground flex items-center gap-2 text-[13px]">
              <Loader2 className="size-4 shrink-0 animate-spin text-primary" strokeWidth={1.75} />
              <span>正在串行请求上游执行「{runningTaskName}」，账号较多时可能需要数十秒，请耐心等待…</span>
            </div>
            <Skeleton className="h-9" />
            <Skeleton className="h-9" />
          </div>
        ) : last ? (
          <ResultTable
            last={last}
            nameOf={nameOf}
            providerName={providerName}
            onRefreshRaccoon={handleRefreshRaccoon}
            refreshingRaccoon={refreshProvider.isPending}
          />
        ) : (
          <Empty icon={<ListChecks strokeWidth={1.75} />} title="暂无手动执行结果">
            点击上方「一键签到」「执行每日任务」或「查状态 / 领取补偿」后，逐账号状态与详细说明将展示于此。
          </Empty>
        )}
      </Card>

      {/* 5. Buddy 每日任务异步进度 */}
      <TaskProgress />

      {/* 二次确认：Buddy 每日任务 */}
      <Dialog
        open={confirmDaily}
        onOpenChange={setConfirmDaily}
        title="执行 Buddy 每日任务（国内版）？"
        description={`将为当前 ${fmtInt(coverage.buddyCnActiveCount)} 个国内版 Buddy 启用账号入队执行完整每日任务，请确认后继续。`}
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmDaily(false)}>
              取消
            </Button>
            <Button
              onClick={() => {
                setConfirmDaily(false)
                daily.mutate(undefined, {
                  onSuccess: (data) => setLast({ kind: 'daily', at: Date.now(), data }),
                })
              }}
            >
              确认入队执行
            </Button>
          </>
        }
      >
        <div className="space-y-2 rounded-xl border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.06] px-3.5 py-3 text-xs leading-relaxed">
          <div className="flex items-center gap-1.5 font-medium text-[#B25E00] dark:text-[#FF9F0A]">
            <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span>会发送极短真实对话（消耗少量真实额度）</span>
          </div>
          <p className="text-muted-foreground">
            执行步骤包含：每日签到 → 零消耗成长任务 → 专家 / 技能 / 夜猫子极短真实对话 → 自动领奖。已达标或已领取的任务会自动跳过，提交后可在下方「Buddy 每日任务进度（后台异步）」跟踪每一步。
          </p>
        </div>
      </Dialog>

      {/* 二次确认：领取限时补偿积分 */}
      <Dialog
        open={confirmClaim}
        onOpenChange={setConfirmClaim}
        title="领取限时补偿积分？"
        description="这是一次性写操作：仅对国内版 Buddy 中确实可领的账号发起领取，已领过或未开放的账号会自动跳过。"
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmClaim(false)}>
              取消
            </Button>
            <Button
              onClick={() => {
                setConfirmClaim(false)
                claim.mutate(undefined, {
                  onSuccess: (data) => setLast({ kind: 'comp-claim', at: Date.now(), data }),
                })
              }}
            >
              确认领取
            </Button>
          </>
        }
      />
    </>
  )
}

const LAST_TITLE: Record<Last['kind'], string> = {
  checkin: '每日签到（全部供应商）',
  daily: 'Buddy 每日任务（国内版 · 入队结果）',
  'comp-check': '限时补偿积分 · 查状态（只读）',
  'comp-claim': '限时补偿积分 · 领取',
}

type ResultStatusKind = 'ok' | 'already' | 'manual' | 'skipped' | 'available' | 'queued' | 'fail'

const RESULT_STATUS_META: Record<ResultStatusKind, { label: string; tone: Tone }> = {
  ok: { label: '成功', tone: 'success' },
  already: { label: '已签过', tone: 'info' },
  manual: { label: '需手动处理', tone: 'warning' },
  skipped: { label: '跳过', tone: 'neutral' },
  available: { label: '可领取', tone: 'info' },
  queued: { label: '已入队', tone: 'success' },
  fail: { label: '失败', tone: 'danger' },
}

interface ResultRow {
  key: string
  status: ResultStatusKind
  realm: Realm
  provider: string
  uid: string
  who: string
  detail: string
}

function rowsOf(last: Last, nameOf: (uid: string, n?: string) => string): ResultRow[] {
  const rows: ResultRow[] = []

  if (last.kind === 'checkin') {
    for (const r of last.data.results) {
      const cat = classifyCheckinRow(r)
      const status: ResultStatusKind =
        cat === 'ok'
          ? 'ok'
          : cat === 'already'
            ? 'already'
            : cat === 'manual'
              ? 'manual'
              : cat === 'skipped'
                ? 'skipped'
                : 'fail'

      let detail = r.detail?.trim() || ''
      if (!detail) {
        if (cat === 'manual') detail = '需要到官方客户端或官网手动完成签到（不会记作自动成功）'
        else if (cat === 'already') detail = '今日已签到'
        else if (cat === 'ok') detail = r.gained ? `签到成功 +${fmtInt(r.gained)} 积分` : '签到成功'
        else if (cat === 'skipped') detail = '已跳过（该供应商不支持自动签到或账号已停用）'
        else detail = '签到失败，上游未返回具体原因'
      }

      rows.push({
        key: `${r.realm}:${r.provider}:${r.uid}`,
        status,
        realm: r.realm,
        provider: r.provider,
        uid: r.uid,
        who: nameOf(r.uid, r.nickname),
        detail,
      })
    }
  } else if (last.kind === 'daily') {
    for (const s of last.data) {
      rows.push({
        key: `cn:buddy:${s.uid}`,
        status: s.error ? 'fail' : 'queued',
        realm: 'cn',
        provider: 'buddy',
        uid: s.uid,
        who: nameOf(s.uid, s.nickname),
        detail: s.error ?? `已入队 ${fmtInt(s.queued ?? 0)} 步，后台逐步执行（请查看下方异步进度）`,
      })
    }
  } else {
    for (const r of last.data) {
      const base = {
        key: `${r.realm}:buddy:${r.uid}`,
        realm: r.realm,
        provider: 'buddy',
        uid: r.uid,
        who: nameOf(r.uid, r.nickname),
      }
      if (!r.ok) {
        rows.push({ ...base, status: 'fail', detail: r.detail || '上游请求失败' })
        continue
      }
      if (last.kind === 'comp-claim') {
        if (r.alreadyClaimed) rows.push({ ...base, status: 'skipped', detail: '此前已领取，跳过' })
        else if (r.claimed) rows.push({ ...base, status: 'ok', detail: `领取成功 +${fmtInt(r.creditNum ?? 0)} 积分` })
        else rows.push({ ...base, status: 'skipped', detail: r.detail || '当前无可领取补偿' })
        continue
      }
      const st = r.status
      // 「查不到」≠「没有补偿」：可能是上游接口形态变化，如实区分
      if (r.available !== true || !st) {
        rows.push({ ...base, status: 'skipped', detail: '未查到补偿活动（可能当前无活动，或接口形态变化）' })
      } else if (st.claimed) {
        rows.push({ ...base, status: 'skipped', detail: `此前已领取 ${fmtInt(st.creditNum)} 积分` })
      } else if (!st.active) {
        rows.push({ ...base, status: 'skipped', detail: '本次补偿活动已结束' })
      } else {
        rows.push({ ...base, status: 'available', detail: `可领取 ${fmtInt(st.creditNum)} 积分（截止 ${st.endTime}）` })
      }
    }
  }

  // 按分片（cn 在前、global 在后）→ 供应商 → 账号昵称/UID 稳定排序，便于成组核对
  rows.sort(
    (a, b) =>
      (a.realm === b.realm ? 0 : a.realm === 'cn' ? -1 : 1) ||
      a.provider.localeCompare(b.provider) ||
      a.who.localeCompare(b.who) ||
      a.uid.localeCompare(b.uid),
  )
  return rows
}

function ResultTable({
  last,
  nameOf,
  providerName,
  onRefreshRaccoon,
  refreshingRaccoon,
}: {
  last: Last
  nameOf: (uid: string, n?: string) => string
  providerName: (id: string) => string
  onRefreshRaccoon: () => void
  refreshingRaccoon: boolean
}) {
  const rows = useMemo(() => rowsOf(last, nameOf), [last, nameOf])
  if (!rows.length) {
    return (
      <Empty icon={<ListChecks strokeWidth={1.75} />} title="没有可处理的账号">
        本次操作范围内没有符合条件的账号，请先在「供应商与账号」添加或启用对应账号。
      </Empty>
    )
  }

  const checkinSummary = last.kind === 'checkin' ? last.data : null
  const okCount = rows.filter((r) => r.status === 'ok' || r.status === 'queued').length
  const availCount = rows.filter((r) => r.status === 'available').length
  const skipCount = rows.filter((r) => r.status === 'skipped').length
  const failCount = rows.filter((r) => r.status === 'fail').length

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-5 pb-3 font-sans tabular-nums">
        {checkinSummary ? (
          <>
            <Badge tone="success" dot>
              成功 {fmtInt(checkinSummary.ok)}
            </Badge>
            <Badge tone="info" dot>
              已签过 {fmtInt(checkinSummary.alreadyDone)}
            </Badge>
            <Badge tone={checkinSummary.manual > 0 ? 'warning' : 'neutral'} dot>
              需手动处理 {fmtInt(checkinSummary.manual)}
            </Badge>
            <Badge tone="neutral" dot>
              跳过 {fmtInt(checkinSummary.skipped)}
            </Badge>
            <Badge tone={checkinSummary.failed > 0 ? 'danger' : 'neutral'} dot>
              失败 {fmtInt(checkinSummary.failed)}
            </Badge>
            <span className="text-muted-foreground text-xs">共 {fmtInt(checkinSummary.total)} 个账号</span>
          </>
        ) : last.kind === 'daily' ? (
          <>
            <Badge tone="success" dot>
              已入队 {fmtInt(okCount)}
            </Badge>
            <Badge tone={failCount > 0 ? 'danger' : 'neutral'} dot>
              失败 {fmtInt(failCount)}
            </Badge>
            <span className="text-muted-foreground text-xs">已入队账号的分步结果请看下方「Buddy 每日任务进度」</span>
          </>
        ) : last.kind === 'comp-check' ? (
          <>
            <Badge tone={availCount > 0 ? 'info' : 'neutral'} dot>
              可领取 {fmtInt(availCount)}
            </Badge>
            <Badge tone="neutral" dot>
              跳过 / 已领 {fmtInt(skipCount)}
            </Badge>
            <Badge tone={failCount > 0 ? 'danger' : 'neutral'} dot>
              失败 {fmtInt(failCount)}
            </Badge>
          </>
        ) : (
          <>
            <Badge tone="success" dot>
              领取成功 {fmtInt(okCount)}
            </Badge>
            <Badge tone="neutral" dot>
              跳过 {fmtInt(skipCount)}
            </Badge>
            <Badge tone={failCount > 0 ? 'danger' : 'neutral'} dot>
              失败 {fmtInt(failCount)}
            </Badge>
          </>
        )}
      </div>

      <Table>
        <THead>
          <tr>
            <TH className="w-28">状态</TH>
            <TH>账号</TH>
            <TH>供应商</TH>
            <TH>说明</TH>
          </tr>
        </THead>
        <tbody>
          {rows.map((r) => {
            const meta = RESULT_STATUS_META[r.status]
            return (
              <TR key={r.key}>
                <TD className="whitespace-nowrap">
                  <Badge tone={meta.tone} dot>
                    {meta.label}
                  </Badge>
                </TD>
                <TD className="whitespace-nowrap">
                  <div className="max-w-[160px] truncate font-medium" title={r.who}>
                    {r.who}
                  </div>
                  <div className="text-muted-foreground max-w-[160px] truncate font-mono text-[11px]" title={r.uid}>
                    {r.uid}
                  </div>
                </TD>
                <TD className="whitespace-nowrap">
                  <span className="inline-flex items-center gap-2">
                    <ProviderAvatar id={r.provider} name={providerName(r.provider)} size="sm" />
                    <span className="max-w-44 min-w-0 truncate text-[13px]" title={providerName(r.provider)}>{providerName(r.provider)}</span>
                    {r.realm === 'global' && (
                      <Badge tone="outline" className="h-[18px] px-1.5 text-[10.5px]">
                        国际
                      </Badge>
                    )}
                  </span>
                </TD>
                <TD
                  className={cn(
                    'min-w-[220px] max-w-lg text-[12.5px] leading-relaxed whitespace-nowrap',
                    r.status === 'fail' ? 'text-danger' : 'text-muted-foreground',
                  )}
                >
                  <div className="min-w-0 whitespace-normal break-words [overflow-wrap:anywhere]">{r.detail}</div>
                  {r.provider === 'raccoon' && r.status === 'manual' && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <a
                        href="https://xiaohuanxiong.com/work"
                        target="_blank"
                        rel="noreferrer"
                        className="border-input bg-card text-foreground hover:bg-muted inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap shadow-xs transition-all active:scale-[0.98]"
                      >
                        <ExternalLink className="size-3.5 shrink-0" strokeWidth={1.75} />
                        <span>打开官网领取</span>
                      </a>
                      <button
                        type="button"
                        onClick={onRefreshRaccoon}
                        disabled={refreshingRaccoon}
                        className="border-input bg-card text-foreground hover:bg-muted inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap shadow-xs transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <RefreshCw className={cn('size-3.5 shrink-0', refreshingRaccoon && 'animate-spin')} strokeWidth={1.75} />
                        <span>{refreshingRaccoon ? '刷新中…' : '我已领取，刷新状态'}</span>
                      </button>
                    </div>
                  )}
                </TD>
              </TR>
            )
          })}
        </tbody>
      </Table>
    </>
  )
}

function TaskProgress() {
  const accounts = useAccounts()
  const buddy = useMemo(
    () => (accounts.data ?? []).filter((a) => a.provider === 'buddy' && a.realm === 'cn' && !a.disabled),
    [accounts.data],
  )
  const [uid, setUid] = useState('')
  useEffect(() => {
    if (!buddy.some((b) => b.uid === uid)) {
      setUid(buddy[0]?.uid ?? '')
    }
  }, [uid, buddy])
  const status = useTaskStatus(uid)
  const st = status.data
  const doneCount = st ? st.done.length : 0
  const remainCount = st ? st.queue.length : 0
  const total = doneCount + remainCount
  const nextStep = st && !st.finished && st.queue.length > 0 ? st.queue[0] : null
  const nextStepFormatted = nextStep ? formatStepLabel(nextStep.code, nextStep.action) : null

  return (
    <Card className="mt-4 min-w-0 overflow-hidden">
      <CardHeader className="flex-col items-stretch gap-3 sm:flex-row sm:flex-wrap sm:items-center">
        <div className="min-w-0 flex-1">
          <CardTitle>Buddy 每日任务进度（后台异步）</CardTitle>
          <CardDescription>
            仅显示国内版 Buddy 每日任务的后台异步分步进度（一键签到与限时补偿为即时结果，请看上方「执行结果」）；进行中每 5 秒自动刷新。
          </CardDescription>
        </div>
        <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
          <Select aria-label="选择 Buddy 账号" title={uid} value={uid} onChange={(e) => setUid(e.target.value)} className="min-w-0 flex-1 truncate text-base sm:w-52 sm:flex-none sm:text-[13px]" disabled={!buddy.length}>
            {!buddy.length && <option value="">没有可用的国内版 Buddy 账号</option>}
            {buddy.map((a) => (
              <option key={a.uid} value={a.uid}>
                {a.nickname || a.uid.slice(0, 12)}
              </option>
            ))}
          </Select>
          <Button variant="outline" size="icon" aria-label="刷新进度" title="刷新进度" disabled={!uid || status.isFetching} onClick={() => status.refetch()}>
            <RefreshCw className={cn(status.isFetching && 'animate-spin')} strokeWidth={1.75} />
          </Button>
        </div>
      </CardHeader>

      {!uid ? (
        <Empty icon={<ListChecks strokeWidth={1.75} />} title="没有可用的国内版 Buddy 账号">
          异步成长任务仅对国内版 Buddy（<code className="font-mono text-xs">cn</code> 分片）且启用的账号生效；其他供应商请使用上方「每日签到」。
        </Empty>
      ) : status.isLoading ? (
        <div className="space-y-2 px-5 pb-5">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-9" />
          ))}
        </div>
      ) : !st ? (
        <Empty icon={<ListChecks strokeWidth={1.75} />} title="该账号暂无异步任务记录">
          点击上方「Buddy 每日任务（国内版）」手动触发，或等待每日北京时间 01:00 自动调度运行后即可在此查看逐步进度。
        </Empty>
      ) : (
        <div className="min-w-0 px-5 pb-5">
          <div className="mb-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]">
            {st.finished ? (
              <Badge tone={st.lastError ? 'warning' : 'success'} dot>
                {st.lastError ? '已结束（含失败步骤）' : '已完成'}
              </Badge>
            ) : (
              <Badge tone="info" dot>
                进行中
              </Badge>
            )}
            <span className="font-sans text-xs font-medium text-foreground tabular-nums">
              已完成 {fmtInt(doneCount)} / {fmtInt(total)} 步 · 剩余 {fmtInt(remainCount)} 步
            </span>
            <span className="text-muted-foreground font-sans text-xs tabular-nums">
              开始于 {fmtDateTime(st.startedAt)} · 最后更新 {fmtRelative(st.updatedAt)}
            </span>
          </div>

          <Progress value={total ? (doneCount / total) * 100 : 100} tone={st.finished ? (st.lastError ? 'warning' : 'success') : 'primary'} />

          {nextStepFormatted && (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-[#0071E3]/20 bg-[#0071E3]/[0.05] px-3 py-2 text-xs dark:border-[#0A84FF]/25 dark:bg-[#0A84FF]/[0.08]">
              <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" strokeWidth={1.75} />
              <span className="text-foreground font-medium break-words">当前队列下一步：{nextStepFormatted.title}</span>
              <span className="text-muted-foreground font-mono text-[11px] break-all">({nextStepFormatted.raw})</span>
            </div>
          )}

          {st.lastError && (
            <div className="border-danger/25 bg-danger/[0.06] text-danger mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-[12.5px] leading-relaxed">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">最后错误：{st.lastError}</span>
            </div>
          )}

          <ul className="mt-3 divide-y rounded-xl border border-black/[0.06] dark:border-white/[0.07]">
            {st.done.map((d, i) => {
              const step = formatStepLabel(d.code, d.action)
              return (
                <li key={`${i}-${d.code}-${d.action}`} className="flex min-w-0 items-start gap-2.5 px-3 py-2.5 text-[13px] sm:gap-3 sm:px-3.5">
                  <span className="text-muted-foreground mt-0.5 w-5 shrink-0 text-right font-sans text-xs tabular-nums">{i + 1}.</span>
                  {d.ok ? (
                    <CheckCircle2 className="text-success mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
                  ) : (
                    <XCircle className="text-danger mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-medium text-foreground break-words">{step.title}</span>
                      <Badge tone={d.ok ? 'success' : 'danger'} className="h-[18px] shrink-0 px-1.5 text-[10.5px]">
                        {d.ok ? '成功' : '失败'}
                      </Badge>
                      <span className="text-muted-foreground font-mono text-[11px] break-all">{step.raw}</span>
                    </div>
                    {d.detail && (
                      <div className={cn('mt-0.5 text-xs leading-relaxed break-words [overflow-wrap:anywhere]', d.ok ? 'text-muted-foreground' : 'text-danger')}>
                        {d.detail}
                      </div>
                    )}
                  </div>
                </li>
              )
            })}
            {!st.finished && remainCount > 0 && (
              <li className="text-muted-foreground flex flex-wrap items-center gap-2 px-3.5 py-2.5 text-xs">
                <Loader2 className="size-3.5 shrink-0 animate-spin" strokeWidth={1.75} />
                <span className="font-sans tabular-nums">
                  剩余 {fmtInt(remainCount)} 步排队执行中
                  {nextStepFormatted ? `（下一项：${nextStepFormatted.title}）` : ''}…
                </span>
              </li>
            )}
          </ul>
        </div>
      )}
    </Card>
  )
}
