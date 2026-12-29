import { useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, Gift, Loader2, RefreshCw, ShieldCheck } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import type { Account } from '@/lib/types'
import { cn } from '@/lib/utils'

interface ZcodeCaptchaConfig {
  enabled: boolean
  region: string
  prefix: string
  sceneId: string
}

interface ZcodeGrantItem {
  name: string
  units: number
  period: string
  formatted: string
}

interface ZcodePlanSummary {
  planId: string
  name: string
  description: string
  priority: number
  grants: ZcodeGrantItem[]
  effectiveAt?: number
  campaignTitle?: string
  campaignBody?: string
  startsAt?: number
  endsAt?: number
}

interface ZcodeActivePlan {
  userPlanId: string
  planId: string
  name: string
  status: string
  startsAt?: number
  endsAt?: number
  grants: ZcodeGrantItem[]
}

interface ZcodePlansResponse {
  ok: boolean
  uid: string
  claimable: ZcodePlanSummary[]
  active: ZcodeActivePlan[]
  captcha: ZcodeCaptchaConfig
  warnings: string[]
}

interface ZcodeClaimResponse {
  ok: boolean
  alreadyClaimed: boolean
  challenge?: boolean
  captchaRejected?: boolean
  code: number
  planId: string
  name?: string
  message: string
  balanceUpdated?: boolean
}

function makeNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function formatExpiry(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return ''
  try {
    return new Date(ms).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
  } catch {
    return ''
  }
}

export function ZcodeClaimSection({ accounts }: { accounts: Account[] }) {
  const qc = useQueryClient()
  const activeAccounts = accounts.filter((a) => !a.disabled)
  const list = activeAccounts.length > 0 ? activeAccounts : accounts
  const [selectedUid, setSelectedUid] = useState<string>(list[0]?.uid ?? '')
  const [loading, setLoading] = useState(false)
  const [claimingPlanId, setClaimingPlanId] = useState<string>('')
  const [data, setData] = useState<ZcodePlansResponse | null>(null)
  const [error, setError] = useState('')
  const pendingRef = useRef<{ nonce: string; cleanup: () => void; popup: Window | null } | null>(null)

  const selected = list.find((a) => a.uid === selectedUid) ?? list[0]

  useEffect(() => {
    if (selected && selected.uid !== selectedUid) {
      setSelectedUid(selected.uid)
    }
  }, [selected, selectedUid])

  useEffect(() => {
    return () => {
      if (pendingRef.current) {
        pendingRef.current.cleanup()
        pendingRef.current = null
      }
    }
  }, [])

  const fetchPlans = useCallback(async (target?: Account) => {
    const acc = target ?? selected
    if (!acc) return
    setLoading(true)
    setError('')
    try {
      const qs = new URLSearchParams({ uid: acc.uid, realm: acc.realm || 'cn' })
      const res = await api<ZcodePlansResponse>(`/admin/providers/zcode/plans?${qs.toString()}`, {
        timeoutMs: 30_000,
      })
      setData(res)
      if (res.claimable.length === 0) {
        toast.info('当前没有可领取的新额度卡')
      } else {
        toast.success(`发现 ${res.claimable.length} 张可领取额度卡`)
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      toast.error('查询额度卡失败', { description: msg })
    } finally {
      setLoading(false)
    }
  }, [selected])

  const submitClaim = useCallback(
    async (acc: Account, planId: string, captchaVerifyParam: string, captchaRegion: string) => {
      try {
        const res = await api<ZcodeClaimResponse>('/admin/providers/zcode/claim', {
          json: {
            uid: acc.uid,
            realm: acc.realm || 'cn',
            planId,
            captchaVerifyParam,
            captchaRegion,
          },
          timeoutMs: 30_000,
        })
        if (res.ok) {
          toast.success(res.alreadyClaimed ? '该额度卡此前已领取' : '额度卡领取成功', {
            description: res.balanceUpdated ? '余额已自动刷新' : res.message,
          })
          for (const k of ['accounts', 'pool']) qc.invalidateQueries({ queryKey: [k] })
          void fetchPlans(acc)
        } else {
          toast.error('领取未成功', { description: res.message })
        }
      } catch (e) {
        toast.error('领取请求失败', { description: e instanceof Error ? e.message : String(e) })
      } finally {
        setClaimingPlanId('')
      }
    },
    [fetchPlans, qc],
  )

  const handleClaim = (plan: ZcodePlanSummary) => {
    if (!selected || !data) return
    if (pendingRef.current) {
      pendingRef.current.cleanup()
      pendingRef.current = null
    }
    const nonce = makeNonce()
    const qs = new URLSearchParams({
      sceneId: data.captcha.sceneId || '11xygtvd',
      prefix: data.captcha.prefix || 'no8xfe',
      region: data.captcha.region || 'cn',
      nonce,
    })
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - 440) / 2))
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - 560) / 2))
    const popup = window.open(
      `/zcode-captcha?${qs.toString()}`,
      'zcode-captcha',
      `width=440,height=560,left=${left},top=${top},resizable=yes,scrollbars=yes`,
    )
    if (!popup) {
      toast.error('验证弹窗被浏览器拦截', { description: '请允许本站弹出窗口后重试。' })
      return
    }
    setClaimingPlanId(plan.planId)

    let settled = false
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return
      const payload = event.data as {
        type?: unknown
        nonce?: unknown
        captchaVerifyParam?: unknown
        captchaRegion?: unknown
      } | null
      if (!payload || payload.type !== 'zcode-captcha-ok' || payload.nonce !== nonce) return
      const param = typeof payload.captchaVerifyParam === 'string' ? payload.captchaVerifyParam.trim() : ''
      if (!param) return
      settled = true
      cleanup()
      pendingRef.current = null
      const region = typeof payload.captchaRegion === 'string' && payload.captchaRegion.trim()
        ? payload.captchaRegion.trim()
        : data.captcha.region || 'cn'
      void submitClaim(selected, plan.planId, param, region)
    }

    const closeTimer = window.setInterval(() => {
      if (popup.closed && !settled) {
        cleanup()
        pendingRef.current = null
        setClaimingPlanId('')
      }
    }, 600)

    const timeoutTimer = window.setTimeout(() => {
      if (!settled) {
        cleanup()
        pendingRef.current = null
        setClaimingPlanId('')
        toast.error('安全验证超时', { description: '请重新点击「验证并领取」。' })
      }
    }, 180_000)

    const cleanup = () => {
      window.removeEventListener('message', onMessage)
      window.clearInterval(closeTimer)
      window.clearTimeout(timeoutTimer)
    }

    window.addEventListener('message', onMessage)
    pendingRef.current = { nonce, cleanup, popup }
  }

  if (!selected) return null

  return (
    <div className="min-w-0 px-4 pt-5 sm:px-6">
      <div className="min-w-0 rounded-xl border bg-card/50 p-3.5 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium">
            <Gift className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
            <span className="truncate">免费额度卡（1亿 Token 活动）</span>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={loading || !!claimingPlanId}
            onClick={() => void fetchPlans()}
          >
            {loading ? (
              <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} />
            ) : (
              <RefreshCw className="size-3.5" strokeWidth={1.75} />
            )}
            查询可领额度卡
          </Button>
        </div>

        {list.length > 1 && (
          <div className="mt-3">
            <select
              aria-label="选择要查询的 ZCode 账号"
              className="border-input bg-background text-foreground h-8 w-full min-w-0 rounded-md border px-2.5 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring/40 sm:text-xs"
              value={selected.uid}
              onChange={(e) => {
                setSelectedUid(e.target.value)
                setData(null)
                setError('')
              }}
            >
              {list.map((acc) => (
                <option key={`${acc.realm}:${acc.uid}`} value={acc.uid}>
                  {acc.nickname || acc.uid} ({acc.uid.slice(0, 12)})
                </option>
              ))}
            </select>
          </div>
        )}

        {error && (
          <div className="text-danger bg-danger/5 border-danger/25 mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{error}</span>
          </div>
        )}

        {data && (
          <div className="mt-3 min-w-0 space-y-3">
            {data.warnings.length > 0 && (
              <div className="text-muted-foreground bg-muted/60 rounded-lg px-3 py-2 text-xs leading-relaxed break-words [overflow-wrap:anywhere]">
                {data.warnings.join('；')}
              </div>
            )}

            {data.claimable.length > 0 ? (
              <div className="space-y-2">
                <div className="text-muted-foreground font-sans text-xs tabular-nums">
                  可领取额度卡（{data.claimable.length}）
                </div>
                {data.claimable.map((plan) => {
                  const busy = claimingPlanId === plan.planId
                  const expiry = formatExpiry(plan.endsAt)
                  return (
                    <div key={plan.planId} className="min-w-0 rounded-lg border bg-background p-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-medium break-words">
                            {plan.campaignTitle || plan.name || plan.planId}
                          </div>
                          <div className="text-muted-foreground mt-0.5 truncate font-mono text-[11px]" title={plan.planId}>
                            {plan.planId}
                          </div>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 shrink-0 px-2.5 text-xs"
                          disabled={!!claimingPlanId}
                          onClick={() => handleClaim(plan)}
                        >
                          {busy ? (
                            <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} />
                          ) : (
                            <ShieldCheck className="size-3.5" strokeWidth={1.75} />
                          )}
                          {busy ? '等待验证…' : '验证并领取'}
                        </Button>
                      </div>
                      {plan.grants.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {plan.grants.map((g, i) => (
                            <Badge
                              key={`${plan.planId}-g-${i}`}
                              tone="info"
                              className="h-auto min-h-[22px] max-w-full font-sans text-[11px] break-words whitespace-normal tabular-nums"
                            >
                              {g.formatted}
                            </Badge>
                          ))}
                        </div>
                      )}
                      {expiry && (
                        <div className="text-muted-foreground mt-1.5 font-sans text-[11px] tabular-nums">
                          活动截止：{expiry}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="text-muted-foreground rounded-lg border border-dashed px-3 py-3 text-center text-xs leading-relaxed">
                当前账号暂无待领取额度卡（可能今日已领，或上游暂未向该账号投放活动）。
              </div>
            )}

            {data.active.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-muted-foreground flex items-center gap-1.5 font-sans text-xs tabular-nums">
                  <CheckCircle2 className="text-success size-3.5 shrink-0" strokeWidth={1.75} />
                  <span>已生效套餐（{data.active.length}）</span>
                </div>
                <div className="space-y-1.5">
                  {data.active.map((ap) => {
                    const expiry = formatExpiry(ap.endsAt)
                    return (
                      <div
                        key={ap.userPlanId || ap.planId}
                        className="min-w-0 rounded-lg border border-black/[0.05] bg-muted/50 px-3 py-2.5 text-xs dark:border-white/[0.06]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <span className="font-medium break-words">{ap.name || ap.planId}</span>
                            {expiry && (
                              <span className="text-muted-foreground ml-2 font-sans tabular-nums">至 {expiry}</span>
                            )}
                          </div>
                          <Badge tone="success" className={cn('shrink-0 text-[10.5px]')}>
                            {ap.status || 'active'}
                          </Badge>
                        </div>
                        {ap.grants && ap.grants.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {ap.grants.map((g, i) => (
                              <Badge
                                key={`${ap.userPlanId || ap.planId}-ag-${i}`}
                                tone="info"
                                className="h-auto min-h-[22px] max-w-full font-sans text-[11px] break-words whitespace-normal tabular-nums"
                              >
                                {g.formatted || `${g.name} · ${g.units} Token`}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        <p className="text-muted-foreground mt-3 text-[11.5px] leading-relaxed break-words">
          点击「验证并领取」会在本机浏览器弹出阿里云安全验证框，验证通过后自动提交领卡并刷新余额。若因网络/浏览器环境触发 F008 风控，可直接在官方 ZCode 桌面端登录该账号领取，再回来点「刷新余额」。
        </p>
      </div>
    </div>
  )
}
