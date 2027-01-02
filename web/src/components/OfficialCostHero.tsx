import { Banknote, ChevronDown, SlidersHorizontal, TrendingDown } from 'lucide-react'
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Card, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Segmented, Skeleton } from '@/components/ui/misc'
import {
  fmtOfficialMoney, modelOfficialCost, PRICING_UPDATED_AT, summarizeOfficialCost, USD_TO_CNY, validExchangeRate,
  type OfficialCostRow, type OfficialCostDetails, type OfficialModelCost, type OfficialCachedModelPrice,
} from '@/lib/official-pricing'
import type { CostPreferences } from '@/lib/useOfficialCostPreferences'
import { cn, fmtInt, pct } from '@/lib/utils'
import './official-cost.css'

function money(usd: number, prefs: CostPreferences) {
  return fmtOfficialMoney(usd, prefs.currency, prefs.exchangeRate)
}

/** 动画只改可见文本，读屏始终得到目标金额。快速切换时从当前帧接续。 */
function AnimatedMoney({ usd, prefs }: { usd: number; prefs: CostPreferences }) {
  const { currency, exchangeRate } = prefs
  const target = currency === 'cny' ? usd * exchangeRate : usd
  const el = useRef<HTMLSpanElement>(null)
  const current = useRef(target)
  const text = money(usd, prefs)
  useLayoutEffect(() => {
    const node = el.current!
    const from = current.current
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (motion.matches || from === target) {
      current.current = target
      node.textContent = text
      return
    }
    const start = performance.now()
    let frame: number
    const tick = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / 360))
      current.current = target + (from - target) * (1 - t) ** 3
      node.textContent = t < 1 ? fmtOfficialMoney(current.current, currency, 1) : text
      if (t < 1) frame = requestAnimationFrame(tick)
    }
    const finish = () => {
      cancelAnimationFrame(frame)
      current.current = target
      node.textContent = text
    }
    tick(start)
    motion.addEventListener('change', finish)
    return () => {
      cancelAnimationFrame(frame)
      motion.removeEventListener('change', finish)
    }
  }, [currency, target, text])

  return (
    <span className="inline-grid max-w-full font-sans tabular-nums">
      <span className="col-start-1 row-start-1 opacity-0" aria-live="polite" aria-atomic="true">{text}</span>
      <span ref={el} className="col-start-1 row-start-1" aria-hidden="true">{text}</span>
    </span>
  )
}

function Reveal({ open, id, children }: { open: boolean; id: string; children: ReactNode }) {
  return (
    <div id={id} className="cost-reveal" inert={!open} aria-hidden={!open}>
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  )
}

function PriceControls({ prefs }: { prefs: CostPreferences }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(String(prefs.exchangeRate))
  const valid = validExchangeRate(Number(draft))
  const trigger = useRef<HTMLButtonElement>(null)
  const edit = (value: string) => {
    setDraft(value)
    prefs.changeRate(Number(value))
  }
  return (
    <>
      <div className="flex items-center gap-2">
        <Segmented
          ariaLabel="参考价币种"
          className="cost-switch shrink-0 rounded-full [&>button]:rounded-full [&>span]:rounded-full"
          value={prefs.currency}
          onChange={prefs.changeCurrency}
          options={[{ value: 'cny', label: '¥ CNY' }, { value: 'usd', label: '$ USD' }]}
        />
        <button type="button" ref={trigger} aria-expanded={open} aria-controls={id} aria-label="自定义汇率" title="自定义汇率"
          className="hover:bg-muted flex h-9 items-center gap-1.5 rounded-lg px-2 text-xs font-medium aria-expanded:bg-accent"
          onClick={() => { setDraft(String(prefs.exchangeRate)); setOpen(!open) }}>
          <SlidersHorizontal size={14} strokeWidth={1.75} /><span className="cost-rate-label">汇率</span>
        </button>
      </div>
      <Reveal id={id} open={open}>
        <div className="flex flex-wrap items-center justify-end gap-2 p-1 pt-3 text-[13px]"
          onKeyDown={(e) => {
            if (e.key === 'Escape' || (e.key === 'Enter' && valid && e.target instanceof HTMLInputElement)) {
              setOpen(false)
              trigger.current?.focus()
            }
          }}>
          <label className="flex items-center gap-2">
            1 USD = ¥
            <Input type="number" inputMode="decimal" min="0.01" max="100" step="any" aria-label="美元兑人民币汇率"
              value={draft} aria-invalid={!valid} aria-describedby={valid ? undefined : id + '-error'}
              onChange={(e) => edit(e.target.value)}
              className="h-8 w-24 px-2 text-base transition-none sm:text-sm" />
          </label>
          <button type="button" className="hover:bg-muted h-8 rounded-md px-2" onClick={() => edit(String(USD_TO_CNY))}>
            恢复 {USD_TO_CNY}
          </button>
          {!valid && <span id={id + '-error'} role="alert" className="text-red-700 dark:text-red-300">请输入 0.01 至 100，当前仍按 {prefs.exchangeRate} 折算</span>}
        </div>
      </Reveal>
    </>
  )
}

/** 三段分界用平移和缩放同步移动，避免逐帧改变布局宽度。 */
function Composition({ sum, prefs }: { sum: OfficialCostDetails; prefs: CostPreferences }) {
  const [active, setActive] = useState<number | null>(null)
  const parts = [
    { label: '普通输入', color: 'bg-chart-1', usd: sum.inputUsd, tokens: sum.coveredInputTokens - sum.coveredCachedTokens },
    { label: '缓存命中', color: 'bg-chart-2', usd: sum.cachedUsd, tokens: sum.coveredCachedTokens },
    { label: '输出', color: 'bg-warning', usd: sum.outputUsd, tokens: sum.coveredTokens - sum.coveredInputTokens },
  ]
  const detail = active === null ? null : parts[active]
  const precise = (usd: number) => (prefs.currency === 'cny' ? '¥' : '$') +
    (usd * (prefs.currency === 'cny' ? prefs.exchangeRate : 1)).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 12 })
  let offset = 0

  return (
    <div className="relative mt-5" onPointerLeave={() => setActive(null)}>
      <div className="relative mb-2 h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        {parts.map(({ color, usd }, i) => {
          const start = offset
          const width = pct(usd, sum.totalUsd)
          offset += width
          return <span key={color} className={cn('cost-bar absolute inset-0', color)}
            onPointerEnter={() => setActive(i)}
            style={{ transform: `translateX(${start}%) scaleX(${width / 100})`, opacity: active === null || active === i ? 1 : 0.45 }} />
        })}
      </div>
      <div className="cost-legend grid grid-cols-3 gap-1">
        {parts.map(({ label, color, usd, tokens }, i) => (
          <button type="button" key={label} aria-label={`${label} ${precise(usd)}，${fmtInt(tokens)} Token`}
            className="min-w-0 rounded-md py-1 text-left text-xs hover:bg-accent"
            onPointerEnter={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive(null)}
            onClick={() => setActive(i)} onKeyDown={(e) => { if (e.key === 'Escape') setActive(null) }}>
            <span className="flex flex-wrap items-center gap-x-1.5">
              <span className={cn('size-2 rounded-sm', color)} />{label}
              <span className="cost-muted">{pct(usd, sum.totalUsd).toFixed(1)}%</span>
            </span>
            <span className="mt-1 block text-sm font-medium">{money(usd, prefs)}</span>
          </button>
        ))}
      </div>
      {detail && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-full mb-1 text-center">
        <span className="bg-popover inline-block rounded-lg border px-3 py-1.5 text-xs shadow-md">
          {detail.label} · {precise(detail.usd)} · {fmtInt(detail.tokens)} Token
        </span>
      </div>}
    </div>
  )
}

function unitPrices(price: OfficialCachedModelPrice) {
  return `输入 $${price.inputPer1M} · 缓存 $${price.cachedInputPer1M} · 输出 $${price.outputPer1M}`
}

export function OfficialModelAmount({ row, prefs }: { row: OfficialCostRow; prefs: CostPreferences }) {
  const cost = modelOfficialCost(row)
  if (!cost) return <span title="暂未收录该模型官网挂牌价">—</span>
  return (
    <span className="block font-sans tabular-nums" title={`${cost.price.label} · ${unitPrices(cost.price)} / 百万 Token · 命中 ${fmtInt(cost.cachedTokens)} Token`}>
      {money(cost.totalUsd, prefs)}
      {cost.cacheSavedUsd > 0 && <span className="block text-xs text-green-800 dark:text-success">省 {money(cost.cacheSavedUsd, prefs)}</span>}
    </span>
  )
}

function RankedModel({ cost, share, prefs }: { cost: OfficialModelCost; share: number; prefs: CostPreferences }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <div className="-mx-2 rounded-lg px-2 hover:bg-black/[0.03] focus-within:bg-accent dark:hover:bg-white/[0.04]">
      <button type="button" className="block w-full min-w-0 rounded-md py-2 text-left" aria-expanded={open}
        aria-controls={id} onClick={() => setOpen(!open)}>
        <span className="mb-1.5 flex items-center gap-2 text-[13px]">
          <span className="min-w-0 flex-1 truncate font-medium" title={cost.model}>{cost.model}</span>
          <span className="font-medium">{money(cost.totalUsd, prefs)}</span>
          <span className="cost-muted w-12 text-right text-xs">{share.toFixed(1)}%</span>
          <ChevronDown strokeWidth={1.75} className="cost-chevron size-3.5 shrink-0" />
        </span>
        <span className="block h-1.5 overflow-hidden rounded-full bg-muted">
          <span className="cost-bar block h-full rounded-full bg-chart-1" style={{ transform: `scaleX(${share / 100})` }} />
        </span>
      </button>
      <Reveal id={id} open={open}>
        <div className="space-y-1 pb-3 text-xs leading-relaxed">
          <div className="font-medium">{cost.model}</div>
          <div className="cost-muted">{unitPrices(cost.price)} / 百万 Token</div>
          <div>普通输入 {money(cost.inputUsd, prefs)} · 缓存命中 {money(cost.cachedUsd, prefs)} · 输出 {money(cost.outputUsd, prefs)}</div>
        </div>
      </Reveal>
    </div>
  )
}

function Coverage({ sum, prefs }: { sum: OfficialCostDetails; prefs: CostPreferences }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const coverage = pct(sum.coveredTokens, sum.totalTokens)
  return (
    <div className="border-t">
      <button type="button" className="flex min-h-11 w-full flex-wrap items-center justify-between gap-1 rounded-lg py-2 text-xs"
        aria-controls={id} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="inline-flex items-center gap-1 font-medium">口径与覆盖详情 <ChevronDown strokeWidth={1.75} className="cost-chevron size-4" /></span>
        <span className="cost-muted">{sum.totalModels
          ? `已覆盖 ${sum.matchedModels}/${sum.totalModels} 个模型 · ${coverage.toFixed(1)}% Token`
          : '暂无 Token 用量'}</span>
      </button>
      <Reveal id={id} open={open}>
        <div className="space-y-3 pb-5 text-xs leading-relaxed">
          <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Token 价格覆盖率" aria-valuenow={Math.round(coverage)}>
            <div className="cost-bar h-full bg-chart-1" style={{ transform: `scaleX(${coverage / 100})` }} />
          </div>
          <div className="cost-muted space-y-1">
            <p>已计入 {fmtInt(sum.coveredTokens)} / {fmtInt(sum.totalTokens)} Token。命中率按已覆盖模型的输入计算。</p>
            <p>仅对已上报的缓存读取拆价，写入按普通输入计。部分型号按同系列缓存折扣估算。</p>
            <p>未计长上下文阶梯价、存储和渠道折扣，实际扣费以上游账单为准。</p>
          </div>
          {sum.unmatchedModels.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span>未收录，未计入总价</span>
              {sum.unmatchedModels.map((name) => <span className="min-w-0 rounded-md bg-muted px-2 py-1" key={name}>{name} · —</span>)}
            </div>
          )}
          <div className="flex flex-wrap justify-between gap-1 font-medium">
            <span>官网单价快照 · {PRICING_UPDATED_AT} · 美元 / 百万 Token</span>
            <span>1 USD = ¥{prefs.exchangeRate}</span>
          </div>
          {sum.modelBreakdown.map((cost) => (
            <div key={cost.model} className="flex flex-wrap items-baseline justify-between gap-x-4 border-t pt-2">
              <span>{cost.model} · {money(cost.totalUsd, prefs)}</span>
              <span className="cost-muted">{unitPrices(cost.price)}</span>
            </div>
          ))}
        </div>
      </Reveal>
    </div>
  )
}

export function OfficialCostHero({ rows, prefs }: {
  rows?: OfficialCostRow[]
  prefs: CostPreferences
}) {
  const sum = useMemo(() => summarizeOfficialCost(rows ?? []), [rows])
  return (
    <Card className="cost-hero px-4 pt-4 font-sans tabular-nums sm:px-5">
      <div className="cost-header flex flex-wrap items-center justify-between gap-x-2">
        <CardTitle role="heading" aria-level={2} className="flex min-h-9 items-center gap-2"><Banknote size={17} strokeWidth={1.75} className="text-primary" />折合官网价（参考）</CardTitle>
        <PriceControls prefs={prefs} />
      </div>
      {!rows ? <Skeleton className="my-4 h-40" /> : (
        <>
          {sum.matchedModels ? (
            <div className="cost-body grid gap-5 pt-3 pb-4">
              <div>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <div className="text-[32px] leading-tight font-semibold tracking-tight sm:text-[38px]">
                    <AnimatedMoney usd={sum.totalUsd} prefs={prefs} />
                  </div>
                  {sum.coveredCachedTokens > 0 && <span className="cost-muted text-xs">冷请求 {money(sum.uncachedTotalUsd, prefs)}</span>}
                </div>
                {sum.coveredCachedTokens > 0 ? (
                  <div className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-lg bg-success/10 px-2 py-1 text-xs font-medium text-green-800 dark:text-success">
                    <TrendingDown strokeWidth={1.75} className="size-3.5 shrink-0" />
                    <span>缓存命中 {(sum.cacheHitRate * 100).toFixed(1)}% · <span className="inline-block">较冷请求少算 {money(sum.cacheSavedUsd, prefs)}</span></span>
                  </div>
                ) : <p className="cost-muted mt-2 py-1 text-xs">按标准输入估算（未含缓存折扣）</p>}
                <Composition sum={sum} prefs={prefs} />
              </div>
              <section className="min-w-0" aria-label="消费模型排行">
                <h3 className="mb-1 text-[13px] font-semibold">消费最高的模型</h3>
                {sum.modelBreakdown.slice(0, 3).map((cost) =>
                  <RankedModel key={cost.model} cost={cost} share={pct(cost.totalUsd, sum.totalUsd)} prefs={prefs} />)}
              </section>
            </div>
          ) : (
            <p className="flex items-center gap-3 py-5"><span className="text-2xl">—</span>
              {sum.totalModels ? '当前模型均未收录，暂无可参考的价格' : '当前周期暂无 Token 用量'}
            </p>
          )}
          <Coverage sum={sum} prefs={prefs} />
        </>
      )}
    </Card>
  )
}
