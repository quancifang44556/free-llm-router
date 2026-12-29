import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { fmtCompact, fmtInt } from '@/lib/utils'

export interface UsageBarDatum {
  label: string
  ok: number
  failed: number
}

export interface UsageAreaDatum {
  label: string
  tokens: number
}

export interface CreditsTrendDatum {
  label: string
  day: string
  credits: number
  snapshotBurned: number
  requests: number
  inputTokens: number
  outputTokens: number
}

export type CreditsMetric = 'credits' | 'tokens' | 'requests'

interface Size {
  width: number
  height: number
}

interface Point {
  x: number
  y: number
}

const DEFAULT_WIDTH = 480
const DEFAULT_HEIGHT = 260

/** 安全规范化非负有限数值，杜绝 NaN / Infinity 传入 SVG 几何属性。 */
function safeNonNeg(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** 将数值钳制在 [min, max] 区间内。 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 监听容器尺寸变化；未挂载或首帧尺寸为 0 时使用安全默认值。 */
function useContainerSize(defaultWidth = DEFAULT_WIDTH, defaultHeight = DEFAULT_HEIGHT) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size>({ width: defaultWidth, height: defaultHeight })

  useEffect(() => {
    const el = ref.current
    if (!el) return

    const update = (rawW: number, rawH: number) => {
      if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) return
      setSize((prev) =>
        Math.abs(prev.width - rawW) < 0.5 && Math.abs(prev.height - rawH) < 0.5 ? prev : { width: rawW, height: rawH },
      )
    }

    const rect = el.getBoundingClientRect()
    update(rect.width, rect.height)

    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      update(entry.contentRect.width, entry.contentRect.height)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return { ref, size }
}

/** 计算整数友好的 Y 轴上限与刻度列表；全 0 时固定返回 [0,1,2,3,4] 防除零。 */
function buildNiceScale(rawMax: number, targetSteps = 4): { max: number; ticks: number[] } {
  const v = safeNonNeg(rawMax)
  if (v <= 0) return { max: 4, ticks: [0, 1, 2, 3, 4] }
  if (v <= 4) return { max: 4, ticks: [0, 1, 2, 3, 4] }

  const roughStep = Math.max(1, v / targetSteps)
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)))
  const norm = roughStep / mag
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 && mag >= 10 ? 2.5 : norm <= 5 ? 5 : 10
  const step = Math.max(1, Math.round(niceNorm * mag))
  const steps = Math.max(1, Math.ceil(v / step))
  const max = steps * step
  const ticks: number[] = []
  for (let i = 0; i <= steps; i += 1) ticks.push(i * step)
  return { max, ticks }
}

/** 按容器可用宽度动态抽稀 X 轴标签步长，避免 390px 手机端文字重叠。 */
function computeLabelStep(count: number, innerWidth: number, minGapPx: number): number {
  if (count <= 1) return 1
  const maxLabels = Math.max(1, Math.floor(innerWidth / Math.max(1, minGapPx)))
  return count <= maxLabels ? 1 : Math.ceil(count / maxLabels)
}

/** 生成顶部两角为圆角的柱体路径（r 自动受限于宽高）。 */
function topRoundedRectPath(x: number, y: number, width: number, height: number, radius: number): string {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) return ''
  if (width <= 0 || height <= 0) return ''
  const r = Math.max(0, Math.min(radius, width / 2, height))
  if (r === 0) {
    return `M${x},${y}H${x + width}V${y + height}H${x}Z`
  }
  return `M${x},${y + height}V${y + r}A${r},${r},0,0,1,${x + r},${y}H${x + width - r}A${r},${r},0,0,1,${x + width},${y + r}V${y + height}Z`
}

/**
 * Fritsch–Carlson 单调三次 Hermite 插值曲线，
 * 避免普通三次样条在陡峭变化处过冲到 Y 轴负值之下或最大值之上。
 */
function buildMonotonePath(points: Point[], topY: number, baseY: number): string {
  const n = points.length
  if (n === 0) return ''
  if (n === 1) return `M${points[0].x},${points[0].y}`
  if (n === 2) return `M${points[0].x},${points[0].y}L${points[1].x},${points[1].y}`

  const dx: number[] = new Array(n - 1)
  const slopes: number[] = new Array(n - 1)
  for (let i = 0; i < n - 1; i += 1) {
    const deltaX = points[i + 1].x - points[i].x
    dx[i] = deltaX
    slopes[i] = deltaX > 0 ? (points[i + 1].y - points[i].y) / deltaX : 0
  }

  const tangents: number[] = new Array(n)
  tangents[0] = slopes[0]
  tangents[n - 1] = slopes[n - 2]
  for (let i = 1; i < n - 1; i += 1) {
    const prev = slopes[i - 1]
    const next = slopes[i]
    tangents[i] = prev * next <= 0 ? 0 : (prev + next) / 2
  }

  for (let i = 0; i < n - 1; i += 1) {
    const d = slopes[i]
    if (d === 0) {
      tangents[i] = 0
      tangents[i + 1] = 0
      continue
    }
    const a = tangents[i] / d
    const b = tangents[i + 1] / d
    const sq = a * a + b * b
    if (sq > 9) {
      const s = 3 / Math.sqrt(sq)
      tangents[i] = s * a * d
      tangents[i + 1] = s * b * d
    }
  }

  let path = `M${points[0].x},${points[0].y}`
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]
    const p1 = points[i + 1]
    const segDx = dx[i]
    const cp1x = p0.x + segDx / 3
    const cp1y = clamp(p0.y + (tangents[i] * segDx) / 3, topY, baseY)
    const cp2x = p1.x - segDx / 3
    const cp2y = clamp(p1.y - (tangents[i + 1] * segDx) / 3, topY, baseY)
    path += `C${cp1x},${cp1y},${cp2x},${cp2y},${p1.x},${p1.y}`
  }
  return path
}

/** 格式化 Y 轴刻度：过万使用紧凑单位，避免 390px 窄屏左侧刻度吃掉柱状图主空间。 */
function formatAxisTick(tick: number): string {
  return tick >= 10_000 ? fmtCompact(tick) : String(tick)
}

/** 计算积分/小数友好或整数友好的 Y 轴上限与刻度列表；全 0 时按模式返回合理占位刻度。 */
function buildNiceFloatScale(rawMax: number, targetSteps = 4): { max: number; ticks: number[] } {
  const v = safeNonNeg(rawMax)
  if (v <= 0) return { max: 4, ticks: [0, 2, 4] }
  if (v >= 4) return buildNiceScale(v, targetSteps)
  const roughStep = v / targetSteps
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)))
  const norm = roughStep / mag
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10
  const step = niceNorm * mag
  const steps = Math.max(1, Math.ceil(v / step))
  const max = Number((steps * step).toFixed(6))
  const ticks: number[] = []
  for (let i = 0; i <= steps; i += 1) {
    ticks.push(Number((i * step).toFixed(6)))
  }
  return { max, ticks }
}

/** 格式化积分数值（最多 2 位小数，避免 0.11 被抹成 0）。 */
function fmtChartCredits(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0'
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
}

/** 生成保证首尾（尤其最右端「今日/末点」）必显的 X 轴标签索引集合。 */
function pickXAxisIndices(count: number, innerWidth: number, minGapPx: number): number[] {
  if (count <= 0) return []
  if (count === 1) return [0]
  if (count === 2) return [0, 1]
  const maxLabels = Math.max(2, Math.floor(innerWidth / Math.max(1, minGapPx)) + 1)
  if (count <= maxLabels) {
    return Array.from({ length: count }, (_, i) => i)
  }
  const indices: number[] = [0]
  const step = Math.ceil((count - 1) / (maxLabels - 1))
  for (let i = step; i < count - 1; i += step) {
    // 防止倒数第二个标签与必显末点挤在一起
    if ((count - 1 - i) * (innerWidth / (count - 1)) < minGapPx * 0.78) break
    indices.push(i)
  }
  indices.push(count - 1)
  return indices
}

/** 根据容器宽度计算 Tooltip 的水平定位，避免左右裁切。 */
function wideTooltipStyle(anchorX: number, width: number, index: number, total: number, boxWidth = 224) {
  const safeBox = Math.min(boxWidth, Math.max(140, width - 16))
  const flipLeft = total > 1 && index / (total - 1) >= 0.55
  const maxOffset = Math.max(8, width - safeBox - 8)
  if (flipLeft) {
    return {
      right: `${clamp(width - anchorX + 12, 8, maxOffset)}px`,
      top: '10px',
    }
  }
  return {
    left: `${clamp(anchorX + 12, 8, maxOffset)}px`,
    top: '10px',
  }
}

/** 根据激活索引在数据中的位置决定 Tooltip 左右翻转，防止容器边缘裁切。 */
function tooltipStyle(anchorX: number, width: number, index: number, total: number) {
  const flipLeft = total > 1 && index / total >= 0.5
  const maxOffset = Math.max(6, width - 156)
  if (flipLeft) {
    return {
      right: `${clamp(width - anchorX + 10, 6, maxOffset)}px`,
      top: '8px',
    }
  }
  return {
    left: `${clamp(anchorX + 10, 6, maxOffset)}px`,
    top: '8px',
  }
}

/** 纯原生 SVG 堆叠柱状图：展示请求成功数与失败数趋势。 */
export function UsageBarChart({ data }: { data: UsageBarDatum[] }) {
  const { ref, size } = useContainerSize(DEFAULT_WIDTH, DEFAULT_HEIGHT)
  const [activeIdx, setActiveIdx] = useState<number | null>(null)

  const layout = useMemo(() => {
    const width = Math.max(120, size.width)
    const height = Math.max(120, size.height)

    let maxTotal = 0
    let maxLabelLen = 1
    for (const d of data) {
      const total = safeNonNeg(d.ok) + safeNonNeg(d.failed)
      if (total > maxTotal) maxTotal = total
      if (d.label.length > maxLabelLen) maxLabelLen = d.label.length
    }

    const scale = buildNiceScale(maxTotal, 4)
    const maxTickLen = Math.max(...scale.ticks.map((t) => formatAxisTick(t).length), 1)
    const padLeft = Math.max(28, maxTickLen * 6.5 + 12)
    const padRight = 16
    const padTop = 10
    const padBottom = 26
    const innerW = Math.max(1, width - padLeft - padRight)
    const innerH = Math.max(1, height - padTop - padBottom)
    const baseY = padTop + innerH
    const slotW = data.length > 0 ? innerW / data.length : innerW
    const barW = Math.min(44, Math.max(2, slotW * 0.72))
    const labelStep = computeLabelStep(data.length, innerW, Math.max(42, maxLabelLen * 7 + 16))

    return { width, height, padLeft, padRight, padTop, padBottom, innerW, innerH, baseY, slotW, barW, scale, labelStep }
  }, [data, size.height, size.width])

  const resolveIndex = (clientX: number): number | null => {
    if (data.length === 0 || !ref.current) return null
    const rect = ref.current.getBoundingClientRect()
    const relX = clientX - rect.left - layout.padLeft
    if (!Number.isFinite(relX) || relX < 0 || relX > layout.innerW) return null
    return clamp(Math.floor(relX / layout.slotW), 0, data.length - 1)
  }

  const safeIdx = activeIdx !== null && activeIdx >= 0 && activeIdx < data.length ? activeIdx : null
  const activeItem = safeIdx !== null ? data[safeIdx] : null
  const activeAnchorX = safeIdx !== null ? layout.padLeft + safeIdx * layout.slotW + layout.slotW / 2 : 0

  return (
    <div
      ref={ref}
      className="relative h-full w-full min-w-0 overflow-hidden select-none"
      onPointerMove={(e) => {
        if (e.pointerType === 'touch' && e.buttons === 0) return
        setActiveIdx(resolveIndex(e.clientX))
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setActiveIdx(null)
      }}
      onClick={(e) => {
        const idx = resolveIndex(e.clientX)
        setActiveIdx((prev) => (prev === idx ? null : idx))
      }}
    >
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block h-full w-full overflow-hidden"
        role="img"
        aria-label="请求趋势堆叠柱状图"
      >
        {layout.scale.ticks.map((tick) => {
          const y = layout.baseY - (tick / layout.scale.max) * layout.innerH
          return (
            <g key={tick}>
              <line x1={layout.padLeft} x2={layout.padLeft + layout.innerW} y1={y} y2={y} stroke="var(--border)" strokeWidth={1} />
              <text x={layout.padLeft - 8} y={y + 3.5} textAnchor="end" fontSize={11} fill="var(--muted-foreground)" className="tabular font-sans tabular-nums">
                {formatAxisTick(tick)}
              </text>
            </g>
          )
        })}

        {safeIdx !== null && (
          <rect
            x={layout.padLeft + safeIdx * layout.slotW}
            y={layout.padTop}
            width={layout.slotW}
            height={layout.innerH}
            rx={4}
            fill="var(--muted)"
            className="transition-opacity duration-150 motion-reduce:transition-none"
          />
        )}

        {data.map((d, i) => {
          const ok = safeNonNeg(d.ok)
          const failed = safeNonNeg(d.failed)
          const slotX = layout.padLeft + i * layout.slotW
          const barX = slotX + (layout.slotW - layout.barW) / 2
          const okH = (ok / layout.scale.max) * layout.innerH
          const failH = (failed / layout.scale.max) * layout.innerH
          const okY = layout.baseY - okH
          const failY = okY - failH
          const showLabel = i % layout.labelStep === 0

          return (
            <g key={`${d.label}-${i}`}>
              {ok > 0 &&
                (failed > 0 ? (
                  <rect x={barX} y={okY} width={layout.barW} height={okH} fill="var(--chart-1)" />
                ) : (
                  <path d={topRoundedRectPath(barX, okY, layout.barW, okH, 4)} fill="var(--chart-1)" />
                ))}
              {failed > 0 && <path d={topRoundedRectPath(barX, failY, layout.barW, failH, 4)} fill="var(--danger)" />}
              {showLabel && (
                <text
                  x={slotX + layout.slotW / 2}
                  y={layout.baseY + 17}
                  textAnchor="middle"
                  fontSize={11}
                  fill="var(--muted-foreground)"
                  className="tabular font-sans tabular-nums"
                >
                  {d.label}
                </text>
              )}
            </g>
          )
        })}
      </svg>

      {activeItem && safeIdx !== null && (
        <div
          className="bg-popover/95 glass-surface pointer-events-none absolute z-10 min-w-[128px] max-w-[calc(100%-12px)] rounded-lg border px-3 py-2 text-xs shadow-lg"
          style={tooltipStyle(activeAnchorX, layout.width, safeIdx, data.length)}
        >
          <div className="text-foreground mb-1 font-medium">{activeItem.label}</div>
          <div className="text-muted-foreground flex items-center gap-2">
            <span className="size-2 shrink-0 rounded-sm" style={{ background: 'var(--chart-1)' }} />
            <span>成功</span>
            <span className="tabular text-foreground ml-auto pl-4 font-sans font-medium tabular-nums">{fmtInt(safeNonNeg(activeItem.ok))}</span>
          </div>
          <div className="text-muted-foreground flex items-center gap-2">
            <span className="size-2 shrink-0 rounded-sm" style={{ background: 'var(--danger)' }} />
            <span>失败</span>
            <span className="tabular text-foreground ml-auto pl-4 font-sans font-medium tabular-nums">{fmtInt(safeNonNeg(activeItem.failed))}</span>
          </div>
        </div>
      )}
    </div>
  )
}

/** 纯原生 SVG 面积折线图：展示 Token 消耗趋势。 */
export function UsageAreaChart({
  data,
  valueLabel = 'Token',
  ariaLabel = 'Token 消耗面积图',
  formatValue = fmtInt,
}: {
  data: UsageAreaDatum[]
  valueLabel?: string
  ariaLabel?: string
  formatValue?: (v: number) => string
}) {
  const rawId = useId()
  const gradId = `usage-tk-grad-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const { ref, size } = useContainerSize(DEFAULT_WIDTH, DEFAULT_HEIGHT)
  const [activeIdx, setActiveIdx] = useState<number | null>(null)

  const layout = useMemo(() => {
    const width = Math.max(120, size.width)
    const height = Math.max(80, size.height)
    const padLeft = 14
    const padRight = 14
    const padTop = 10
    const padBottom = 8
    const innerW = Math.max(1, width - padLeft - padRight)
    const innerH = Math.max(1, height - padTop - padBottom)
    const baseY = padTop + innerH

    if (data.length === 0) {
      return { width, height, padLeft, padTop, innerW, baseY, points: [] as Point[], linePath: '', areaPath: '' }
    }

    if (data.length === 1) {
      const y = padTop + innerH / 2
      const leftPt: Point = { x: padLeft, y }
      const rightPt: Point = { x: padLeft + innerW, y }
      const centerPt: Point = { x: padLeft + innerW / 2, y }
      const linePath = `M${leftPt.x},${y}L${rightPt.x},${y}`
      const areaPath = `${linePath}L${rightPt.x},${baseY}L${leftPt.x},${baseY}Z`
      return { width, height, padLeft, padTop, innerW, baseY, points: [centerPt], linePath, areaPath }
    }

    let maxTokens = 0
    for (const d of data) {
      const t = safeNonNeg(d.tokens)
      if (t > maxTokens) maxTokens = t
    }

    const points: Point[] = data.map((d, i) => {
      const tokens = safeNonNeg(d.tokens)
      const x = padLeft + (i / (data.length - 1)) * innerW
      const y = maxTokens > 0 ? clamp(baseY - (tokens / maxTokens) * innerH, padTop, baseY) : baseY
      return { x, y }
    })

    const linePath = buildMonotonePath(points, padTop, baseY)
    const first = points[0]
    const last = points[points.length - 1]
    const areaPath = `${linePath}L${last.x},${baseY}L${first.x},${baseY}Z`

    return { width, height, padLeft, padTop, innerW, baseY, points, linePath, areaPath }
  }, [data, size.height, size.width])

  const resolveIndex = (clientX: number): number | null => {
    if (data.length === 0 || !ref.current) return null
    if (data.length === 1) return 0
    const rect = ref.current.getBoundingClientRect()
    const relX = clientX - rect.left - layout.padLeft
    if (!Number.isFinite(relX)) return null
    const ratio = clamp(relX / layout.innerW, 0, 1)
    return clamp(Math.round(ratio * (data.length - 1)), 0, data.length - 1)
  }

  const safeIdx = activeIdx !== null && activeIdx >= 0 && activeIdx < data.length ? activeIdx : null
  const activeItem = safeIdx !== null ? data[safeIdx] : null
  const activePoint = safeIdx !== null ? layout.points[safeIdx] : null

  return (
    <div
      ref={ref}
      className="relative h-full w-full min-w-0 overflow-hidden select-none"
      onPointerMove={(e) => {
        if (e.pointerType === 'touch' && e.buttons === 0) return
        setActiveIdx(resolveIndex(e.clientX))
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setActiveIdx(null)
      }}
      onClick={(e) => {
        const idx = resolveIndex(e.clientX)
        setActiveIdx((prev) => (prev === idx ? null : idx))
      }}
    >
      {data.length > 0 && (
        <svg
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="block h-full w-full overflow-hidden"
          role="img"
          aria-label={ariaLabel}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-2)" stopOpacity={0.35} />
              <stop offset="100%" stopColor="var(--chart-2)" stopOpacity={0} />
            </linearGradient>
          </defs>

          <path d={layout.areaPath} fill={`url(#${gradId})`} />
          <path d={layout.linePath} fill="none" stroke="var(--chart-2)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />

          {data.length === 1 && layout.points[0] && (
            <circle cx={layout.points[0].x} cy={layout.points[0].y} r={4} fill="var(--chart-2)" stroke="var(--card)" strokeWidth={2} />
          )}

          {activePoint && (
            <g>
              <line
                x1={activePoint.x}
                x2={activePoint.x}
                y1={layout.padTop}
                y2={layout.baseY}
                stroke="var(--border)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              <circle cx={activePoint.x} cy={activePoint.y} r={4} fill="var(--chart-2)" stroke="var(--card)" strokeWidth={2} />
            </g>
          )}
        </svg>
      )}

      {activeItem && activePoint && safeIdx !== null && (
        <div
          className="bg-popover/95 glass-surface pointer-events-none absolute z-10 min-w-[128px] max-w-[calc(100%-12px)] rounded-lg border px-3 py-2 text-xs shadow-lg"
          style={tooltipStyle(activePoint.x, layout.width, safeIdx, data.length)}
        >
          <div className="text-foreground mb-1 font-medium">{activeItem.label}</div>
          <div className="text-muted-foreground flex items-center gap-2">
            <span className="size-2 shrink-0 rounded-sm" style={{ background: 'var(--chart-2)' }} />
            <span>{valueLabel}</span>
            <span className="tabular text-foreground ml-auto pl-4 font-sans font-medium tabular-nums">{formatValue(safeNonNeg(activeItem.tokens))}</span>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 多维账本趋势图（积分 / Token / 请求三选一主曲线 + 全维毛玻璃 Tooltip）。
 *
 * 特性：
 * - 清晰 Y 轴网格线与顶/中/底刻度标签；
 * - 智能抽稀 X 轴标签并保证首尾（尤其最右端「今日/末点」）必显；
 * - 单点数据按真实比例落位并突出圆点，不悬在 50% 半高；
 * - 全 0 数据显示温和空态文案；
 * - 支持桌面悬停与手机端触控滑动查数、点击外部关闭 Tooltip。
 */
export function CreditsTrendChart({
  data,
  metric,
  ariaLabel = '多维趋势图',
}: {
  data: CreditsTrendDatum[]
  metric: CreditsMetric
  ariaLabel?: string
}) {
  const rawId = useId()
  const gradId = `credits-trend-grad-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const { ref, size } = useContainerSize(DEFAULT_WIDTH, 240)
  const [activeIdx, setActiveIdx] = useState<number | null>(null)

  // 点击图表外部时关闭激活态，适配手机端点击查数后的自然收起
  useEffect(() => {
    if (activeIdx === null) return
    const onOutside = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setActiveIdx(null)
      }
    }
    document.addEventListener('pointerdown', onOutside)
    return () => document.removeEventListener('pointerdown', onOutside)
  }, [activeIdx, ref])

  const valueOf = (d: CreditsTrendDatum): number => {
    if (metric === 'credits') return safeNonNeg(d.credits)
    if (metric === 'tokens') return safeNonNeg(d.inputTokens) + safeNonNeg(d.outputTokens)
    return safeNonNeg(d.requests)
  }

  const strokeColor =
    metric === 'credits'
      ? '#0071E3'
      : metric === 'tokens'
        ? '#30D158'
        : '#FF9F0A'

  const formatTick = (v: number): string => {
    if (metric === 'tokens') return v >= 1000 ? fmtCompact(v) : String(Math.round(v))
    if (metric === 'requests') return v >= 10_000 ? fmtCompact(v) : String(Math.round(v))
    return v >= 10_000 ? fmtCompact(v) : fmtChartCredits(v)
  }

  const layout = useMemo(() => {
    const width = Math.max(160, size.width)
    const height = Math.max(160, size.height)

    let rawMax = 0
    let maxLabelLen = 4
    let allZero = true
    for (const d of data) {
      const v = valueOf(d)
      if (v > rawMax) rawMax = v
      if (v > 0 || d.snapshotBurned > 0 || d.requests > 0 || d.inputTokens + d.outputTokens > 0) {
        allZero = false
      }
      if (d.label.length > maxLabelLen) maxLabelLen = d.label.length
    }

    const scale =
      metric === 'credits'
        ? buildNiceFloatScale(rawMax, 4)
        : buildNiceScale(rawMax, 4)

    // 至少保留底/中/顶三个刻度，避免过少或过多
    const ticks =
      scale.ticks.length >= 3
        ? [scale.ticks[0]!, scale.ticks[Math.floor((scale.ticks.length - 1) / 2)]!, scale.ticks[scale.ticks.length - 1]!]
        : scale.ticks

    const maxTickLen = Math.max(...ticks.map((t) => formatTick(t).length), 2)
    const padLeft = Math.max(38, Math.min(64, maxTickLen * 6.8 + 14))
    const padRight = 22
    const padTop = 14
    const padBottom = 28
    const innerW = Math.max(1, width - padLeft - padRight)
    const innerH = Math.max(1, height - padTop - padBottom)
    const baseY = padTop + innerH

    const points: Point[] =
      data.length === 1
        ? [
            {
              x: padLeft + innerW / 2,
              y:
                rawMax > 0
                  ? clamp(baseY - (valueOf(data[0]!) / scale.max) * innerH, padTop, baseY)
                  : baseY,
            },
          ]
        : data.map((d, i) => ({
            x: padLeft + (i / Math.max(1, data.length - 1)) * innerW,
            y:
              rawMax > 0
                ? clamp(baseY - (valueOf(d) / scale.max) * innerH, padTop, baseY)
                : baseY,
          }))

    const linePath =
      data.length === 1 && points[0]
        ? `M${padLeft},${points[0].y}L${padLeft + innerW},${points[0].y}`
        : buildMonotonePath(points, padTop, baseY)
    const areaPath =
      data.length === 1 && points[0]
        ? `M${padLeft},${points[0].y}L${padLeft + innerW},${points[0].y}L${padLeft + innerW},${baseY}L${padLeft},${baseY}Z`
        : points.length > 0
          ? `${linePath}L${points[points.length - 1]!.x},${baseY}L${points[0]!.x},${baseY}Z`
          : ''

    const xIndices = pickXAxisIndices(data.length, innerW, Math.max(46, maxLabelLen * 7.2 + 16))
    const metricZero = rawMax <= 0

    return {
      width,
      height,
      padLeft,
      padRight,
      padTop,
      innerW,
      innerH,
      baseY,
      scale,
      ticks,
      points,
      linePath,
      areaPath,
      xIndices,
      allZero,
      metricZero,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, metric, size.height, size.width])

  const resolveIndex = (clientX: number): number | null => {
    if (data.length === 0 || !ref.current) return null
    if (data.length === 1) return 0
    const rect = ref.current.getBoundingClientRect()
    const relX = clientX - rect.left - layout.padLeft
    if (!Number.isFinite(relX)) return null
    const ratio = clamp(relX / layout.innerW, 0, 1)
    return clamp(Math.round(ratio * (data.length - 1)), 0, data.length - 1)
  }

  const safeIdx = activeIdx !== null && activeIdx >= 0 && activeIdx < data.length ? activeIdx : null
  const activeItem = safeIdx !== null ? data[safeIdx] : null
  const activePoint = safeIdx !== null ? layout.points[safeIdx] : null

  return (
    <div
      ref={ref}
      className="relative h-full w-full min-w-0 touch-pan-y overflow-hidden select-none"
      onPointerDown={(e) => {
        const idx = resolveIndex(e.clientX)
        if (idx !== null) setActiveIdx(idx)
      }}
      onPointerMove={(e) => {
        // 允许鼠标悬停与触屏按下滑动连续查数
        if (e.pointerType === 'touch' && e.buttons === 0) return
        const idx = resolveIndex(e.clientX)
        if (idx !== null) setActiveIdx(idx)
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setActiveIdx(null)
      }}
      onClick={(e) => {
        const idx = resolveIndex(e.clientX)
        if (idx !== null) setActiveIdx(idx)
      }}
    >
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block h-full w-full overflow-hidden"
        role="img"
        aria-label={ariaLabel}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity={0.28} />
            <stop offset="100%" stopColor={strokeColor} stopOpacity={0.01} />
          </linearGradient>
        </defs>

        {/* 清晰 Y 轴网格线与顶/中/底刻度 */}
        {layout.ticks.map((tick, idx) => {
          const y =
            layout.scale.max > 0
              ? layout.baseY - (tick / layout.scale.max) * layout.innerH
              : layout.baseY
          const isZero = idx === 0
          return (
            <g key={`${tick}-${idx}`}>
              <line
                x1={layout.padLeft}
                x2={layout.padLeft + layout.innerW}
                y1={y}
                y2={y}
                stroke="var(--border)"
                strokeWidth={1}
                strokeDasharray={isZero ? undefined : '3 3'}
                opacity={isZero ? 0.9 : 0.7}
              />
              <text
                x={layout.padLeft - 8}
                y={y + 3.5}
                textAnchor="end"
                fontSize={11}
                fill="var(--muted-foreground)"
                className="font-sans tabular-nums"
              >
                {formatTick(tick)}
              </text>
            </g>
          )
        })}

        {/* 趋势面积与曲线 */}
        {data.length > 0 && !layout.metricZero && (
          <>
            <path d={layout.areaPath} fill={`url(#${gradId})`} />
            <path
              d={layout.linePath}
              fill="none"
              stroke={strokeColor}
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}

        {/* 极简末点 / 单点标识 */}
        {data.length === 1 && layout.points[0] && !layout.metricZero && (
          <circle
            cx={layout.points[0].x}
            cy={layout.points[0].y}
            r={4.5}
            fill={strokeColor}
            stroke="var(--card)"
            strokeWidth={2}
          />
        )}
        {data.length > 1 && layout.points[data.length - 1] && !layout.metricZero && activeIdx === null && (
          <circle
            cx={layout.points[data.length - 1]!.x}
            cy={layout.points[data.length - 1]!.y}
            r={3.5}
            fill={strokeColor}
            stroke="var(--card)"
            strokeWidth={1.75}
          />
        )}

        {/* X 轴标签（首尾必显） */}
        {layout.xIndices.map((idx, pos) => {
          const d = data[idx]
          const pt = layout.points[idx]
          if (!d || !pt) return null
          const isFirst = pos === 0 && layout.xIndices.length > 1
          const isLast = pos === layout.xIndices.length - 1 && layout.xIndices.length > 1
          const textAnchor = isFirst ? 'start' : isLast ? 'end' : 'middle'
          return (
            <text
              key={`${d.day}-${d.label}-${idx}`}
              x={isFirst ? layout.padLeft : isLast ? layout.padLeft + layout.innerW : pt.x}
              y={layout.baseY + 19}
              textAnchor={textAnchor}
              fontSize={11}
              fill={isLast ? 'var(--foreground)' : 'var(--muted-foreground)'}
              fontWeight={isLast ? 500 : 400}
              className="font-sans tabular-nums"
            >
              {d.label}
            </text>
          )
        })}

        {/* 激活十字准星与圆点 */}
        {activePoint && (
          <g>
            <line
              x1={activePoint.x}
              x2={activePoint.x}
              y1={layout.padTop}
              y2={layout.baseY}
              stroke="var(--border)"
              strokeWidth={1}
              strokeDasharray="3 3"
            />
            <circle
              cx={activePoint.x}
              cy={activePoint.y}
              r={4.5}
              fill={strokeColor}
              stroke="var(--card)"
              strokeWidth={2}
            />
          </g>
        )}
      </svg>

      {/* 全 0 数据温和空态提示 */}
      {(data.length === 0 || layout.allZero || layout.metricZero) && !activeItem && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center pb-5">
          <div className="text-muted-foreground rounded-full border border-black/[0.06] bg-white/85 px-3 py-1 text-xs backdrop-blur-md dark:border-white/[0.08] dark:bg-[#141418]/85">
            {layout.allZero
              ? '当前周期暂无调用或扣费数据'
              : metric === 'credits'
                ? '当前周期暂无实测积分扣费（可切换 Token / 请求查看）'
                : '当前维度数值为 0'}
          </div>
        </div>
      )}

      {/* 全维毛玻璃 Tooltip */}
      {activeItem && activePoint && safeIdx !== null && (
        <div
          className="pointer-events-none absolute z-10 w-[216px] max-w-[calc(100%-16px)] rounded-xl border border-black/[0.08] bg-white/88 px-3 py-2.5 text-xs shadow-lg backdrop-blur-xl saturate-180 dark:border-white/[0.1] dark:bg-[#18181C]/88"
          style={wideTooltipStyle(activePoint.x, layout.width, safeIdx, data.length)}
        >
          <div className="text-foreground mb-1.5 flex items-center justify-between gap-2 border-b border-black/[0.05] pb-1 font-medium dark:border-white/[0.07]">
            <span className="truncate font-sans tabular-nums">
              {activeItem.day && activeItem.day !== activeItem.label && !activeItem.day.endsWith(activeItem.label.replace('/', '-'))
                ? `${activeItem.day} ${activeItem.label}`
                : activeItem.day || activeItem.label}
            </span>
            {safeIdx === data.length - 1 && (
              <span className="text-muted-foreground shrink-0 text-[10px] font-normal">末点</span>
            )}
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground flex items-center gap-1.5">
                <span className="size-1.5 shrink-0 rounded-full bg-[#0071E3] dark:bg-[#0A84FF]" />
                实测积分
              </span>
              <span className="text-foreground font-sans font-semibold tabular-nums">
                {fmtChartCredits(safeNonNeg(activeItem.credits))}
              </span>
            </div>
            {activeItem.snapshotBurned > 0 && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground pl-3 text-[11px]">快照消耗</span>
                <span className="text-muted-foreground font-sans text-[11px] tabular-nums">
                  {fmtChartCredits(safeNonNeg(activeItem.snapshotBurned))}
                </span>
              </div>
            )}
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground flex items-center gap-1.5">
                <span className="size-1.5 shrink-0 rounded-full bg-[#30D158]" />
                合计 Token
              </span>
              <span className="text-foreground font-sans font-medium tabular-nums">
                {fmtInt(safeNonNeg(activeItem.inputTokens) + safeNonNeg(activeItem.outputTokens))}
              </span>
            </div>
            <div className="text-muted-foreground flex items-center justify-between gap-2 pl-3 text-[10.5px] font-sans tabular-nums">
              <span>输入 {fmtCompact(safeNonNeg(activeItem.inputTokens))}</span>
              <span>输出 {fmtCompact(safeNonNeg(activeItem.outputTokens))}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground flex items-center gap-1.5">
                <span className="size-1.5 shrink-0 rounded-full bg-[#FF9F0A]" />
                请求数
              </span>
              <span className="text-foreground font-sans font-medium tabular-nums">
                {fmtInt(safeNonNeg(activeItem.requests))}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
