import {
  AlertCircle,
  ArrowDown,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  CornerDownLeft,
  Gauge,
  MessagesSquare,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  User,
  X,
  Zap,
} from 'lucide-react'
import { Fragment, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, ViewTransition, type ReactNode } from 'react'
import { toast } from 'sonner'
import { useCopyFeedback } from '@/lib/useCopyFeedback'
import { PageHeader } from '@/components/layout/PageHeader'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input, Label } from '@/components/ui/input'
import { Segmented } from '@/components/ui/misc'
import { auth } from '@/lib/api'
import { priceOf, useModelCatalog, useProbeCache, type GatewayModel } from '@/lib/models'
import { useHashParam } from '@/lib/router'
import { cn, fmtInt } from '@/lib/utils'

type Protocol = 'openai' | 'anthropic'

interface Telemetry {
  ttftMs: number | null
  totalMs: number
  tokPerSec: number | null
  inputTokens: number | null
  outputTokens: number | null
  estimatedOutput: boolean
  protocol: Protocol
  model: string
  effort?: string
  finishReason?: string
  maxTokensUsed?: number | null
}

interface ToolCallItem {
  id: string
  name: string
  arguments: string
}

interface ChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning: string
  toolCalls?: ToolCallItem[]
  streaming?: boolean
  aborted?: boolean
  error?: string
  telemetry?: Telemetry
}

interface LiveStreamStats {
  phase: 'waiting' | 'thinking' | 'streaming'
  ttftMs: number | null
  elapsedMs: number
  outTokens: number
  tokPerSec: number | null
}

const DEFAULT_MODEL = 'aggregate/auto'

const BASE_EFFORT_OPTIONS = [
  { value: '', label: '默认' },
  { value: 'none', label: '关闭' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Med' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'xHigh' },
] as const

/** 拆分 `provider/modelId` 为渠道前缀与模型主名，便于窄屏结构化高可读展示。 */
function splitModelId(raw: string, fallbackOwner?: string): { provider: string | null; modelName: string } {
  const slashIdx = raw.indexOf('/')
  if (slashIdx > 0 && slashIdx < raw.length - 1) {
    return {
      provider: raw.slice(0, slashIdx),
      modelName: raw.slice(slashIdx + 1),
    }
  }
  return {
    provider: fallbackOwner?.trim() ? fallbackOwner.trim() : null,
    modelName: raw,
  }
}

/** 判断模型元数据是否明确声明了深度思考能力。 */
function supportsReasoningMeta(m?: GatewayModel): boolean {
  if (!m) return false
  return Boolean((m.reasoning_efforts && m.reasoning_efforts.length > 0) || m.reasoning_default_effort)
}

const QUICK_PROMPTS = [
  { label: '连通性与身份探测', text: '请用两句话介绍你当前的模型特点，并给出一个简洁的 TypeScript 防抖函数示例。' },
  { label: '深度推理测试', text: '有 3 个开关对应房间里的 3 盏白炽灯，只能进房间看一次，如何确定每个开关对应哪盏灯？请展示简洁的推理步骤。' },
  { label: 'JSON 结构化输出', text: '请输出一个符合苹果 HIG 色彩规范的深浅双色 Token 示例代码块（仅含 JSON 代码块与简短说明）。' },
]

function makeId(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x4e00) cjk++
  }
  const rest = text.length - cjk
  return Math.max(1, Math.round(cjk * 0.65 + rest / 3.8))
}

function extractHttpError(text: string, status: number): string {
  const trimmed = text.trim()
  if (!trimmed) return `请求失败 (HTTP ${status})`
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>
    const err = obj.error
    if (typeof err === 'string' && err) return err
    if (err && typeof err === 'object') {
      const msg = (err as { message?: unknown }).message
      if (typeof msg === 'string' && msg) return msg
    }
    if (typeof obj.message === 'string' && obj.message) return obj.message
    if (typeof obj.detail === 'string' && obj.detail) return obj.detail
  } catch {
    // 非 JSON 错误文本直接截取展示
  }
  return trimmed.slice(0, 400)
}

/** 纯 React 行内富文本解析（支持行内代码与加粗，零 HTML 注入风险）。 */
function renderInline(line: string): ReactNode[] {
  const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code
          key={idx}
          className="rounded-md border border-black/[0.07] bg-black/[0.04] px-1.5 py-0.5 font-mono text-[12px] break-words [overflow-wrap:anywhere] dark:border-white/[0.1] dark:bg-white/[0.07]"
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-foreground">
          {part.slice(2, -2)}
        </strong>
      )
    }
    return <Fragment key={idx}>{part}</Fragment>
  })
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useCopyFeedback(false, 1500)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
    } catch {
      toast.error('复制失败')
    }
  }
  return (
    <div className="my-2.5 w-full max-w-full min-w-0 overflow-hidden rounded-xl border border-black/[0.08] bg-[#FAFAFC] dark:border-white/[0.09] dark:bg-[#0D0D10]">
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-black/[0.025] px-3 py-1.5 text-[11.5px] dark:border-white/[0.07] dark:bg-white/[0.03]">
        <span className="text-muted-foreground min-w-0 truncate font-mono">{lang || 'text'}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] transition-[background-color,color,transform] duration-150 outline-none active:scale-[0.98] hover:bg-black/[0.05] focus-visible:ring-[3px] dark:hover:bg-white/[0.07]"
        >
          {copied ? <Check className="size-3.5 text-[#30D158]" strokeWidth={1.75} /> : <Copy className="size-3.5" strokeWidth={1.75} />}
          <span>{copied ? '已复制' : '复制代码'}</span>
        </button>
      </div>
      <pre className="w-full max-w-full min-w-0 overflow-x-auto overscroll-x-contain p-3 font-mono text-[12px] leading-relaxed sm:p-3.5 sm:text-[12.5px] [&::-webkit-scrollbar]:h-1.5">
        <code className="block min-w-0">{code}</code>
      </pre>
    </div>
  )
}

/** 工具调用只读卡片（严格限制 max-w-full 与内部横向滚动，防长 JSON 撑破消息气泡）。 */
function ToolCallsPanel({ calls }: { calls: ToolCallItem[] }) {
  if (!calls.length) return null
  return (
    <div className="my-2.5 max-w-full min-w-0 space-y-2">
      {calls.map((tc, idx) => {
        let formatted = tc.arguments
        if (formatted.trim().startsWith('{') || formatted.trim().startsWith('[')) {
          try {
            formatted = JSON.stringify(JSON.parse(formatted), null, 2)
          } catch {
            // 流式未闭合 JSON 原样展示
          }
        }
        return (
          <div
            key={tc.id || `${tc.name}-${idx}`}
            className="w-full max-w-full min-w-0 overflow-hidden rounded-xl border border-black/[0.08] bg-[#FAFAFC] dark:border-white/[0.09] dark:bg-[#0D0D10]"
          >
            <div className="flex min-w-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-black/[0.025] px-3 py-1.5 text-[11.5px] dark:border-white/[0.07] dark:bg-white/[0.03]">
              <div className="flex min-w-0 items-center gap-1.5">
                <Terminal className="size-3.5 shrink-0 text-[#0071E3] dark:text-[#409CFF]" strokeWidth={1.75} />
                <span className="min-w-0 truncate font-mono font-medium" title={tc.name}>{tc.name || 'tool_call'}</span>
              </div>
              {tc.id && <span className="text-muted-foreground max-w-[120px] shrink-0 truncate font-mono text-[10.5px]" title={tc.id}>{tc.id}</span>}
            </div>
            {formatted && (
              <pre className="w-full max-w-full min-w-0 overflow-x-auto overscroll-x-contain p-3 font-mono text-[12px] leading-relaxed [&::-webkit-scrollbar]:h-1.5">
                <code className="block min-w-0">{formatted}</code>
              </pre>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** 安全纯 JSX Markdown 渲染器（兼容流式未闭合代码块，零横向溢出）。 */
const SafeMarkdown = memo(function SafeMarkdown({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const out: ({ kind: 'code'; lang: string; code: string } | { kind: 'text'; content: string })[] = []
    const lines = text.split('\n')
    let inCode = false
    let codeLang = ''
    let buf: string[] = []

    for (const line of lines) {
      const fence = /^```([\w+-]*)\s*$/.exec(line.trimEnd())
      if (!inCode && fence) {
        if (buf.length > 0) {
          out.push({ kind: 'text', content: buf.join('\n') })
          buf = []
        }
        inCode = true
        codeLang = fence[1] ?? ''
      } else if (inCode && line.trim() === '```') {
        out.push({ kind: 'code', lang: codeLang, code: buf.join('\n') })
        buf = []
        inCode = false
        codeLang = ''
      } else {
        buf.push(line)
      }
    }
    if (buf.length > 0) {
      if (inCode) out.push({ kind: 'code', lang: codeLang, code: buf.join('\n') })
      else out.push({ kind: 'text', content: buf.join('\n') })
    }
    return out
  }, [text])

  return (
    <div className="max-w-full min-w-0 space-y-2 text-[13.5px] leading-relaxed break-words [overflow-wrap:anywhere]">
      {blocks.map((b, i) => {
        if (b.kind === 'code') return <CodeBlock key={i} lang={b.lang} code={b.code} />
        const lines = b.content.split('\n')
        return (
          <div key={i} className="min-w-0 space-y-1.5">
            {lines.map((line, j) => {
              const trimmed = line.trim()
              if (!trimmed) return <div key={j} className="h-1" />
              if (trimmed.startsWith('### '))
                return (
                  <h4 key={j} className="min-w-0 pt-1 text-[14.5px] font-semibold tracking-tight break-words">
                    {renderInline(trimmed.slice(4))}
                  </h4>
                )
              if (trimmed.startsWith('## '))
                return (
                  <h3 key={j} className="min-w-0 pt-1.5 text-[15.5px] font-semibold tracking-tight break-words">
                    {renderInline(trimmed.slice(3))}
                  </h3>
                )
              if (trimmed.startsWith('# '))
                return (
                  <h2 key={j} className="min-w-0 pt-2 text-[17px] font-semibold tracking-tight break-words">
                    {renderInline(trimmed.slice(2))}
                  </h2>
                )
              if (trimmed.startsWith('- ') || trimmed.startsWith('* '))
                return (
                  <div key={j} className="flex min-w-0 gap-2 pl-1">
                    <span className="text-muted-foreground shrink-0 select-none">•</span>
                    <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{renderInline(trimmed.slice(2))}</span>
                  </div>
                )
              const ordered = /^(\d+)\.\s+(.*)$/.exec(trimmed)
              if (ordered)
                return (
                  <div key={j} className="flex min-w-0 gap-2 pl-1">
                    <span className="text-muted-foreground shrink-0 font-sans text-xs tabular-nums select-none">{ordered[1]}.</span>
                    <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{renderInline(ordered[2]!)}</span>
                  </div>
                )
              if (trimmed.startsWith('> '))
                return (
                  <blockquote
                    key={j}
                    className="text-muted-foreground min-w-0 border-l-2 border-[#0071E3]/40 pl-3 italic break-words [overflow-wrap:anywhere] dark:border-[#0A84FF]/50"
                  >
                    {renderInline(trimmed.slice(2))}
                  </blockquote>
                )
              return (
                <p key={j} className="min-w-0 break-words [overflow-wrap:anywhere]">
                  {renderInline(line)}
                </p>
              )
            })}
          </div>
        )
      })}
    </div>
  )
})

function ReasoningPanel({ reasoning, streaming, hasContent }: { reasoning: string; streaming?: boolean; hasContent: boolean }) {
  const [open, setOpen] = useState(true)
  const userToggledRef = useRef(false)

  useEffect(() => {
    // 正文开始输出后若用户未手动干预，保持适度折叠或展开：流式思考中自动展开，完成后如果很长也允许用户随时折叠
    if (streaming && !hasContent && !userToggledRef.current) {
      setOpen(true)
    }
  }, [streaming, hasContent])

  if (!reasoning) return null
  const activelyThinking = Boolean(streaming && !hasContent)

  return (
    <div className="mb-3 min-w-0 overflow-hidden rounded-xl border border-black/[0.06] bg-black/[0.02] dark:border-white/[0.08] dark:bg-white/[0.03] dark:shadow-[inset_0_1px_0_0_rgba(255,255,255,0.04)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          userToggledRef.current = true
          setOpen((v) => !v)
        }}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs font-medium transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.04]"
      >
        <Brain className={cn('size-3.5 shrink-0 text-[#0071E3] dark:text-[#409CFF]', activelyThinking && 'animate-pulse')} strokeWidth={1.75} />
        <span className="truncate">{activelyThinking ? '正在深度思考…' : '思考过程 (Reasoning)'}</span>
        <span className="text-muted-foreground ml-auto shrink-0 font-sans text-[11px] tabular-nums">{fmtInt(reasoning.length)} 字</span>
        <ChevronRight
          className={cn('text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]', open && 'rotate-90')}
          strokeWidth={1.75}
        />
      </button>
      {open && (
        <div className="text-muted-foreground max-h-72 min-w-0 overflow-y-auto border-t border-black/[0.05] px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap break-words dark:border-white/[0.06]">
          {reasoning}
        </div>
      )}
    </div>
  )
}

const ModelPicker = memo(function ModelPicker({
  value,
  onChange,
  models,
}: {
  value: string
  onChange: (m: string) => void
  models: GatewayModel[]
}) {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const wrapRef = useRef<HTMLDivElement>(null)
  const { cache: probeCache } = useProbeCache()

  useEffect(() => {
    if (!open) return
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onOutside)
    document.addEventListener('keydown', onEsc)
    return () => {
      document.removeEventListener('mousedown', onOutside)
      document.removeEventListener('keydown', onEsc)
    }
  }, [open])

  const merged = useMemo(() => {
    const hasAuto = models.some((m) => m.id === DEFAULT_MODEL)
    return hasAuto
      ? models
      : [{ id: DEFAULT_MODEL, name: '自动选择最优可用模型', owned_by: 'aggregate', isFree: true }, ...models]
  }, [models])

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const filtered = q
      ? merged.filter((m) => `${m.id} ${m.name ?? ''} ${m.owned_by}`.toLowerCase().includes(q))
      : merged
    const map = new Map<string, GatewayModel[]>()
    for (const m of filtered) {
      const group = m.id.startsWith('aggregate/') ? '智能聚合路由' : m.owned_by || '其他渠道'
      const list = map.get(group) ?? []
      list.push(m)
      map.set(group, list)
    }
    return [...map.entries()]
  }, [merged, filter])

  const currentMeta = useMemo(() => merged.find((m) => m.id === value), [merged, value])
  const currentPrice = currentMeta ? priceOf(currentMeta, probeCache[currentMeta.id]) : undefined
  const currentHasReasoning = supportsReasoningMeta(currentMeta)
  const parsedCurrent = splitModelId(value, currentMeta?.owned_by)

  return (
    <div ref={wrapRef} className="relative w-full min-w-0 sm:w-auto sm:min-w-[280px] sm:max-w-md sm:flex-1 lg:max-w-xl">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`选择测试模型，当前为 ${value}`}
        title={value}
        className="focus-visible:ring-ring/40 flex min-h-10 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xl border border-black/[0.08] bg-white px-3 py-1.5 text-left text-[13px] shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] outline-none hover:bg-black/[0.02] focus-visible:ring-[3px] active:scale-[0.98] sm:min-h-9 sm:rounded-lg dark:border-white/[0.09] dark:bg-[#18181C] dark:shadow-[inset_0_1px_0_0_rgba(255,255,255,0.05)] dark:hover:bg-white/[0.05]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Sparkles className="size-3.5 shrink-0 text-[#0071E3] dark:text-[#409CFF]" strokeWidth={1.75} />
          <div className="min-w-0 flex-1">
            <div className="min-w-0 truncate text-left leading-snug" title={value}>
              {parsedCurrent.provider && (
                <span className="text-muted-foreground mr-1.5 inline-block rounded bg-black/[0.05] px-1.5 py-0.5 align-middle font-mono text-[11px] leading-none font-medium dark:bg-white/[0.09]">
                  {parsedCurrent.provider}
                </span>
              )}
              <span className="text-foreground align-middle font-mono text-[12.5px] font-semibold sm:text-[13px]">
                {parsedCurrent.modelName}
              </span>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {currentHasReasoning && (
            <span
              title={
                currentMeta?.reasoning_efforts?.length
                  ? `支持深度思考档位：${currentMeta.reasoning_efforts.join(' / ')}`
                  : '支持深度思考'
              }
              className="inline-flex items-center rounded-full bg-[#0071E3]/10 p-1 text-[#0071E3] dark:bg-[#0A84FF]/16 dark:text-[#409CFF]"
            >
              <Brain className="size-3.5" strokeWidth={1.75} />
            </span>
          )}
          {currentPrice?.label === '免费' && (
            <span className="rounded-full bg-[#30D158]/14 px-1.5 py-0.5 text-[10.5px] font-medium text-[#1D8338] dark:text-[#30D158]">
              免费
            </span>
          )}
          <ChevronDown
            className={cn(
              'text-muted-foreground size-3.5 transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
              open && 'rotate-180',
            )}
            strokeWidth={1.75}
          />
        </div>
      </button>

      {open && (
        <div className="absolute left-0 z-40 mt-1.5 flex max-h-[min(24rem,65dvh)] w-full max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-xl border border-black/[0.09] bg-white shadow-xl sm:w-[440px] lg:w-[500px] dark:border-white/[0.12] dark:bg-[#121215] dark:shadow-[0_20px_48px_rgba(0,0,0,0.75)]">
          <div className="flex items-center gap-2 border-b border-black/[0.06] px-3 py-2.5 dark:border-white/[0.08]">
            <Search className="text-muted-foreground size-3.5 shrink-0" strokeWidth={1.75} />
            <input
              autoFocus
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && filter.trim()) {
                  const first = grouped[0]?.[1]?.[0]
                  onChange(first ? first.id : filter.trim())
                  setOpen(false)
                }
              }}
              aria-label="搜索模型 ID 或渠道"
              placeholder="搜索模型 ID 或渠道…"
              className="placeholder:text-muted-foreground/70 min-w-0 flex-1 bg-transparent text-base outline-none sm:text-xs"
            />
            {filter && (
              <button
                type="button"
                onClick={() => setFilter('')}
                aria-label="清空模型筛选"
                className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer rounded p-0.5"
              >
                <X className="size-3.5" strokeWidth={1.75} />
              </button>
            )}
          </div>

          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-1.5 [&::-webkit-scrollbar]:w-1.5">
            {filter.trim() && !merged.some((m) => m.id === filter.trim()) && (
              <button
                type="button"
                onClick={() => {
                  onChange(filter.trim())
                  setOpen(false)
                }}
                className="mb-1 flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg bg-[#0071E3]/[0.08] px-2.5 py-2 text-left text-xs font-medium text-[#0071E3] active:scale-[0.98] dark:bg-[#0A84FF]/[0.15] dark:text-[#409CFF]"
              >
                <span className="min-w-0 flex-1 truncate leading-snug" title={filter.trim()}>使用自定义模型 / 统一别名：{filter.trim()}</span>
                <CornerDownLeft className="size-3.5 shrink-0" strokeWidth={1.75} />
              </button>
            )}

            {grouped.length === 0 ? (
              <div className="text-muted-foreground py-6 text-center text-xs">无匹配模型，按回车可直接填入自定义模型名</div>
            ) : (
              grouped.map(([group, list]) => (
                <div key={group} className="mb-2 last:mb-0">
                  <div className="text-muted-foreground/80 flex items-center justify-between px-2 py-1 text-[10.5px] font-medium tracking-wider uppercase">
                    <span>{group}</span>
                    <span className="font-sans tabular-nums">{list.length}</span>
                  </div>
                  {list.map((m) => {
                    const active = m.id === value
                    const p = priceOf(m, probeCache[m.id])
                    const hasReasoning = supportsReasoningMeta(m)
                    const parts = splitModelId(m.id)
                    const showFriendlyName = Boolean(m.name && m.name !== m.id && m.name !== parts.modelName)
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          onChange(m.id)
                          setOpen(false)
                        }}
                        className={cn(
                          'focus-visible:ring-ring/40 flex w-full min-w-0 cursor-pointer items-start justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-[background-color,color,transform] duration-150 outline-none focus-visible:ring-[2px] active:scale-[0.98]',
                          active
                            ? 'bg-[#0071E3]/[0.1] font-medium text-[#0071E3] dark:bg-[#0A84FF]/[0.18] dark:text-[#409CFF]'
                            : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.05]',
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="min-w-0 truncate font-mono text-[12.5px] leading-snug" title={m.id}>
                            {parts.provider && (
                              <span className={cn('font-normal', active ? 'opacity-80' : 'text-muted-foreground')}>
                                {parts.provider}/
                              </span>
                            )}
                            <span className="font-medium">{parts.modelName}</span>
                          </div>
                          {showFriendlyName && (
                            <div className="text-muted-foreground mt-0.5 text-[11px] leading-snug font-normal break-words">
                              {m.name}
                            </div>
                          )}
                        </div>
                        <div className="mt-0.5 flex shrink-0 items-center gap-1">
                          {hasReasoning && (
                            <Badge
                              tone="info"
                              className="h-[18px] gap-1 px-1.5 text-[10px]"
                              title={
                                m.reasoning_efforts?.length
                                  ? `思考档位：${m.reasoning_efforts.join(' / ')}`
                                  : '支持深度思考'
                              }
                            >
                              <Brain className="size-3.5" strokeWidth={1.75} />
                              <span>思考</span>
                            </Badge>
                          )}
                          {p && (
                            <Badge tone={p.tone} className="h-[18px] px-1.5 text-[10px]" title={p.title}>
                              {p.label}
                            </Badge>
                          )}
                          {active && <Check className="size-3.5 shrink-0" strokeWidth={1.75} />}
                        </div>
                      </button>
                    )
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  )
})

function useIsDesktopLg(): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
    return window.matchMedia('(min-width: 1024px)').matches
  })
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia('(min-width: 1024px)')
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches)
    setMatches(mql.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])
  return matches
}

export function PlaygroundPage() {
  const isDesktopLg = useIsDesktopLg()
  const hashModel = useHashParam('model')
  const catalog = useModelCatalog()

  const [model, setModel] = useState(() => hashModel || DEFAULT_MODEL)
  const [protocol, setProtocol] = useState<Protocol>('openai')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [systemPrompt, setSystemPrompt] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState<string>('')
  const [temperature, setTemperature] = useState<number>(0.7)
  // 留空表示「自动」：OpenAI 默认不强传 max_tokens，Anthropic 协议必填则默认 16384，避免长思考模型在 4096 被提前截断
  const [maxTokensInput, setMaxTokensInput] = useState<string>('')
  const parsedMaxTokens = useMemo(() => {
    const raw = maxTokensInput.trim()
    if (!raw) return null
    const n = Number(raw)
    return Number.isFinite(n) && n >= 64 ? Math.min(131072, Math.floor(n)) : null
  }, [maxTokensInput])

  const [turns, setTurns] = useState<ChatTurn[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [liveStats, setLiveStats] = useState<LiveStreamStats | null>(null)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [copiedTurnId, setCopiedTurnId] = useCopyFeedback<string | null>(null, 1500)

  const abortRef = useRef<AbortController | null>(null)
  /** 按 controller 记录手动中止，避免「停止后立刻重发」时新请求重置共享标志污染旧请求收尾。 */
  const manualAbortCtrlsRef = useRef<Set<AbortController>>(new Set())
  const scrollWrapRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const liveRef = useRef<{ startedAt: number; ttftMs: number | null; content: string; reasoning: string; hasTool: boolean }>({
    startedAt: 0,
    ttftMs: null,
    content: '',
    reasoning: '',
    hasTool: false,
  })

  useEffect(() => {
    if (hashModel && hashModel.trim()) {
      setModel(hashModel.trim())
    }
  }, [hashModel])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  // 流式期间每 120ms 节流刷新底部实时 TTFT / tok/s 状态条，避免与正文 rAF 争夺渲染
  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => {
      const s = liveRef.current
      if (!s.startedAt) return
      const elapsedMs = Math.max(1, Math.round(performance.now() - s.startedAt))
      const outTokens = s.content || s.reasoning ? estimateTokens(s.content + s.reasoning) : 0
      const genWindowSec = Math.max(0.05, (elapsedMs - (s.ttftMs ?? 0)) / 1000)
      const tokPerSec =
        outTokens > 0 && s.ttftMs !== null
          ? outTokens / (elapsedMs > s.ttftMs + 80 ? genWindowSec : elapsedMs / 1000)
          : null
      const phase: LiveStreamStats['phase'] =
        s.content || s.hasTool ? 'streaming' : s.reasoning ? 'thinking' : 'waiting'
      setLiveStats({ phase, ttftMs: s.ttftMs, elapsedMs, outTokens, tokPerSec })
    }, 120)
    return () => window.clearInterval(timer)
  }, [streaming])

  const handleScroll = useCallback(() => {
    const el = scrollWrapRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distance < 72
    stickToBottomRef.current = nearBottom
    setShowScrollBottom((prev) => (prev === !nearBottom ? prev : !nearBottom))
  }, [])

  const scrollToBottom = useCallback((smooth = true) => {
    const el = scrollWrapRef.current
    if (!el) return
    stickToBottomRef.current = true
    setShowScrollBottom(false)
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  }, [])

  // 在 DOM commit 后同步吸底：确保读到的是本轮 token 已渲染后的最新 scrollHeight
  useLayoutEffect(() => {
    if (!stickToBottomRef.current) return
    const el = scrollWrapRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [turns])

  const stopGeneration = (notify = false) => {
    const cur = abortRef.current
    const wasStreaming = Boolean(cur)
    if (cur) manualAbortCtrlsRef.current.add(cur)
    cur?.abort()
    abortRef.current = null
    setStreaming(false)
    setLiveStats(null)
    setTurns((prev) => prev.map((t) => (t.streaming ? { ...t, streaming: false, aborted: wasStreaming ? true : t.aborted } : t)))
    if (notify && wasStreaming) {
      toast.info('已中止本次生成')
    }
  }

  const clearConversation = () => {
    stopGeneration(false)
    setTurns([])
    setShowScrollBottom(false)
  }

  const resetParams = () => {
    setSystemPrompt('')
    setReasoningEffort('')
    setTemperature(0.7)
    setMaxTokensInput('')
    toast.success('已恢复默认调试参数')
  }

  const sendPrompt = async (promptText: string, baseHistory?: ChatTurn[], overrideMaxTokens?: number | null) => {
    const trimmed = promptText.trim()
    if (!trimmed || streaming) return

    const effectiveMaxTokens = overrideMaxTokens !== undefined ? overrideMaxTokens : parsedMaxTokens

    const history = (baseHistory ?? turns).filter((t) => !t.error || t.content)
    const userTurn: ChatTurn = { id: makeId(), role: 'user', content: trimmed, reasoning: '' }
    const assistantId = makeId()
    const assistantTurn: ChatTurn = {
      id: assistantId,
      role: 'assistant',
      content: '',
      reasoning: '',
      streaming: true,
    }

    const nextHistory = [...history, userTurn]
    setTurns([...nextHistory, assistantTurn])
    if (!baseHistory) setInput('')
    setStreaming(true)

    const ctrl = new AbortController()
    abortRef.current = ctrl
    const startedAt = performance.now()
    stickToBottomRef.current = true
    setShowScrollBottom(false)
    liveRef.current = { startedAt, ttftMs: null, content: '', reasoning: '', hasTool: false }
    setLiveStats({ phase: 'waiting', ttftMs: null, elapsedMs: 0, outTokens: 0, tokPerSec: null })
    let ttftMs: number | null = null
    let accContent = ''
    let accReasoning = ''
    const accToolCalls: ToolCallItem[] = []
    let activeAnthropicToolIdx = -1
    let inputTokens: number | null = null
    let outputTokens: number | null = null
    let finishReason: string | null = null

    const markFirstToken = () => {
      if (ttftMs === null) {
        ttftMs = Math.max(1, Math.round(performance.now() - startedAt))
        if (abortRef.current === ctrl) liveRef.current.ttftMs = ttftMs
      }
    }

    const syncTurn = (patch?: Partial<ChatTurn>) => {
      const content = accContent
      const reasoning = accReasoning
      if (abortRef.current === ctrl) {
        liveRef.current.content = content
        liveRef.current.reasoning = reasoning
        liveRef.current.hasTool = accToolCalls.length > 0
      }
      const toolCallsSnapshot = accToolCalls.length > 0 ? accToolCalls.map((tc) => ({ ...tc })) : undefined
      setTurns((prev) =>
        prev.map((t) =>
          t.id === assistantId
            ? {
                ...t,
                content,
                reasoning,
                toolCalls: toolCallsSnapshot,
                ...patch,
              }
            : t,
        ),
      )
    }

    // 同一帧内的多个 SSE 事件只更新一次；结束、停止或出错时立即写入最终快照。
    let frame: number | null = null
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const scheduleSync = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        syncTurn()
      })
    }

    try {
      const endpoint = protocol === 'openai' ? '/v1/chat/completions' : '/v1/messages'
      const headers: Record<string, string> = {
        authorization: 'Bearer ' + auth.get(),
        'content-type': 'application/json',
        accept: 'text/event-stream',
      }
      if (protocol === 'anthropic') {
        headers['anthropic-version'] = '2023-06-01'
      }

      const body =
        protocol === 'openai'
          ? {
              model,
              stream: true,
              stream_options: { include_usage: true },
              temperature,
              ...(effectiveMaxTokens !== null ? { max_tokens: effectiveMaxTokens } : {}),
              ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
              messages: [
                ...(systemPrompt.trim() ? [{ role: 'system', content: systemPrompt.trim() }] : []),
                ...nextHistory.map((m) =>
                  m.role === 'assistant'
                    ? {
                        role: 'assistant',
                        content: m.content,
                        ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
                      }
                    : { role: 'user', content: m.content },
                ),
              ],
            }
          : {
              model,
              stream: true,
              max_tokens: effectiveMaxTokens ?? 16384,
              temperature,
              ...(reasoningEffort === 'none'
                ? { thinking: { type: 'disabled' } }
                : reasoningEffort
                  ? { thinking: { type: 'enabled' }, output_config: { effort: reasoningEffort } }
                  : {}),
              ...(systemPrompt.trim() ? { system: systemPrompt.trim() } : {}),
              messages: nextHistory.map((m) =>
                m.role === 'assistant'
                  ? {
                      role: 'assistant',
                      content: [
                        ...(m.reasoning ? [{ type: 'thinking', thinking: m.reasoning }] : []),
                        { type: 'text', text: m.content || ' ' },
                      ],
                    }
                  : { role: 'user', content: m.content },
              ),
            }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })

      if (res.status === 401) {
        window.dispatchEvent(new Event('auth:expired'))
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        throw new Error(extractHttpError(errText, res.status))
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (!res.body || contentType.includes('application/json')) {
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
        markFirstToken()
        if (protocol === 'openai') {
          const choices = Array.isArray(json.choices) ? json.choices : []
          const firstChoice = choices[0] as { message?: Record<string, unknown>; finish_reason?: unknown } | undefined
          if (typeof firstChoice?.finish_reason === 'string' && firstChoice.finish_reason) {
            finishReason = firstChoice.finish_reason
          }
          const first = firstChoice?.message
          if (first) {
            if (typeof first.reasoning_content === 'string') accReasoning += first.reasoning_content
            if (typeof first.content === 'string') accContent += first.content
            if (Array.isArray(first.tool_calls)) {
              for (const tc of first.tool_calls) {
                if (!tc || typeof tc !== 'object') continue
                const item = tc as { id?: string; function?: { name?: string; arguments?: string } }
                accToolCalls.push({
                  id: typeof item.id === 'string' ? item.id : '',
                  name: typeof item.function?.name === 'string' ? item.function.name : 'tool_call',
                  arguments: typeof item.function?.arguments === 'string' ? item.function.arguments : '',
                })
              }
            }
          }
          const usage = json.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined
          if (typeof usage?.prompt_tokens === 'number') inputTokens = usage.prompt_tokens
          if (typeof usage?.completion_tokens === 'number') outputTokens = usage.completion_tokens
        } else {
          if (typeof json.stop_reason === 'string' && json.stop_reason) {
            finishReason = json.stop_reason
          }
          const blocks = Array.isArray(json.content) ? json.content : []
          for (const b of blocks) {
            if (!b || typeof b !== 'object') continue
            const blk = b as { type?: string; thinking?: string; text?: string; id?: string; name?: string; input?: unknown }
            if (blk.type === 'thinking' && typeof blk.thinking === 'string') accReasoning += blk.thinking
            if (blk.type === 'text' && typeof blk.text === 'string') accContent += blk.text
            if (blk.type === 'tool_use') {
              accToolCalls.push({
                id: typeof blk.id === 'string' ? blk.id : '',
                name: typeof blk.name === 'string' ? blk.name : 'tool_use',
                arguments: blk.input !== undefined ? JSON.stringify(blk.input, null, 2) : '',
              })
            }
          }
          const usage = json.usage as { input_tokens?: number; output_tokens?: number } | undefined
          if (typeof usage?.input_tokens === 'number') inputTokens = usage.input_tokens
          if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens
        }
      } else {
        reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let currentEvent = ''

        const handleSseData = (dataStr: string, eventName: string) => {
          const trimmedData = dataStr.trim()
          if (!trimmedData || trimmedData === '[DONE]') return
          let parsed: Record<string, unknown>
          try {
            parsed = JSON.parse(trimmedData) as Record<string, unknown>
          } catch {
            return
          }

          if (parsed.error) {
            const msg = extractHttpError(trimmedData, 500)
            throw new Error(msg)
          }

          if (protocol === 'openai') {
            const usage = parsed.usage as { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number } | undefined
            if (usage && typeof usage === 'object') {
              if (typeof usage.prompt_tokens === 'number') inputTokens = usage.prompt_tokens
              else if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens
              if (typeof usage.completion_tokens === 'number') outputTokens = usage.completion_tokens
              else if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens
            }
            const choices = Array.isArray(parsed.choices) ? parsed.choices : []
            for (const rawChoice of choices) {
              if (!rawChoice || typeof rawChoice !== 'object') continue
              const choice = rawChoice as {
                delta?: Record<string, unknown>
                message?: Record<string, unknown>
                finish_reason?: unknown
              }
              if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
                finishReason = choice.finish_reason
              }
              const carrier = choice.delta ?? choice.message
              if (!carrier) continue
              const r =
                typeof carrier.reasoning_content === 'string'
                  ? carrier.reasoning_content
                  : typeof carrier.reasoning === 'string'
                    ? carrier.reasoning
                    : ''
              const c = typeof carrier.content === 'string' ? carrier.content : ''
              if (r) {
                markFirstToken()
                accReasoning += r
              }
              if (c) {
                markFirstToken()
                accContent += c
              }
              if (Array.isArray(carrier.tool_calls)) {
                for (const rawTc of carrier.tool_calls) {
                  if (!rawTc || typeof rawTc !== 'object') continue
                  const tc = rawTc as { index?: number; id?: string; function?: { name?: string; arguments?: string } }
                  const idx =
                    typeof tc.index === 'number' && Number.isFinite(tc.index) && tc.index >= 0
                      ? Math.min(Math.floor(tc.index), 64)
                      : 0
                  while (accToolCalls.length <= idx) {
                    accToolCalls.push({ id: '', name: '', arguments: '' })
                  }
                  const target = accToolCalls[idx]!
                  if (typeof tc.id === 'string' && tc.id) target.id = tc.id
                  if (typeof tc.function?.name === 'string' && tc.function.name) target.name += tc.function.name
                  if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
                    markFirstToken()
                    target.arguments += tc.function.arguments
                  }
                }
              }
            }
            scheduleSync()
          } else {
            const evType = (typeof parsed.type === 'string' ? parsed.type : eventName).trim()
            if (evType === 'error') {
              throw new Error(extractHttpError(trimmedData, 500))
            }
            if (evType === 'message_start') {
              const msg = parsed.message as { usage?: { input_tokens?: number; output_tokens?: number } } | undefined
              if (typeof msg?.usage?.input_tokens === 'number' && msg.usage.input_tokens > 0) inputTokens = msg.usage.input_tokens
              if (typeof msg?.usage?.output_tokens === 'number' && msg.usage.output_tokens > 0) outputTokens = msg.usage.output_tokens
            } else if (evType === 'content_block_start') {
              const blk = parsed.content_block as {
                type?: string
                thinking?: string
                text?: string
                id?: string
                name?: string
                input?: unknown
              } | undefined
              if (blk?.type === 'thinking' && blk.thinking) {
                markFirstToken()
                accReasoning += blk.thinking
                scheduleSync()
              } else if (blk?.type === 'text' && blk.text) {
                markFirstToken()
                accContent += blk.text
                scheduleSync()
              } else if (blk?.type === 'tool_use') {
                markFirstToken()
                const initArgs =
                  blk.input && typeof blk.input === 'object' && Object.keys(blk.input as object).length > 0
                    ? JSON.stringify(blk.input, null, 2)
                    : ''
                accToolCalls.push({
                  id: typeof blk.id === 'string' ? blk.id : '',
                  name: typeof blk.name === 'string' ? blk.name : 'tool_use',
                  arguments: initArgs,
                })
                activeAnthropicToolIdx = accToolCalls.length - 1
                scheduleSync()
              }
            } else if (evType === 'content_block_delta') {
              const delta = parsed.delta as { type?: string; thinking?: string; text?: string; partial_json?: string } | undefined
              if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                markFirstToken()
                accReasoning += delta.thinking
                scheduleSync()
              } else if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
                markFirstToken()
                accContent += delta.text
                scheduleSync()
              } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                markFirstToken()
                if (activeAnthropicToolIdx >= 0 && accToolCalls[activeAnthropicToolIdx]) {
                  accToolCalls[activeAnthropicToolIdx]!.arguments += delta.partial_json
                  scheduleSync()
                }
              }
            } else if (evType === 'content_block_stop') {
              activeAnthropicToolIdx = -1
            } else if (evType === 'message_delta') {
              const delta = parsed.delta as { stop_reason?: unknown } | undefined
              if (typeof delta?.stop_reason === 'string' && delta.stop_reason) {
                finishReason = delta.stop_reason
              }
              const usage = parsed.usage as { input_tokens?: number; output_tokens?: number } | undefined
              if (typeof usage?.input_tokens === 'number' && usage.input_tokens > 0) inputTokens = usage.input_tokens
              if (typeof usage?.output_tokens === 'number' && usage.output_tokens > 0) outputTokens = usage.output_tokens
            }
          }
        }

        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const rawLine of lines) {
            const line = rawLine.replace(/\r$/, '')
            if (line === '') {
              currentEvent = ''
              continue
            }
            if (line.startsWith(':')) continue
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim()
            } else if (line.startsWith('data:')) {
              handleSseData(line.slice(5), currentEvent)
            }
          }
        }
        if (buffer.trim().startsWith('data:')) {
          handleSseData(buffer.trim().slice(5), currentEvent)
        }
      }

      const totalMs = Math.max(1, Math.round(performance.now() - startedAt))
      const finalOutTokens = outputTokens && outputTokens > 0 ? outputTokens : estimateTokens(accContent + accReasoning)
      const estimatedOutput = !(outputTokens && outputTokens > 0)
      const genWindowSec = Math.max(0.05, (totalMs - (ttftMs ?? 0)) / 1000)
      const tokPerSec = finalOutTokens > 0 ? finalOutTokens / (totalMs > (ttftMs ?? 0) + 80 ? genWindowSec : totalMs / 1000) : null

      syncTurn({
        streaming: false,
        telemetry: {
          ttftMs,
          totalMs,
          tokPerSec,
          inputTokens,
          outputTokens: finalOutTokens,
          estimatedOutput,
          protocol,
          model,
          ...(reasoningEffort ? { effort: reasoningEffort } : {}),
          ...(finishReason ? { finishReason } : {}),
          maxTokensUsed: protocol === 'anthropic' ? (effectiveMaxTokens ?? 16384) : effectiveMaxTokens,
        },
      })
    } catch (e) {
      if (ctrl.signal.aborted) {
        const totalMs = Math.max(1, Math.round(performance.now() - startedAt))
        const est = estimateTokens(accContent + accReasoning)
        syncTurn({
          streaming: false,
          aborted: manualAbortCtrlsRef.current.has(ctrl),
          telemetry:
            accContent || accReasoning || accToolCalls.length > 0
              ? {
                  ttftMs,
                  totalMs,
                  tokPerSec: est > 0 ? est / Math.max(0.1, totalMs / 1000) : null,
                  inputTokens,
                  outputTokens: outputTokens ?? est,
                  estimatedOutput: outputTokens === null,
                  protocol,
                  model,
                  ...(reasoningEffort ? { effort: reasoningEffort } : {}),
                  ...(finishReason ? { finishReason } : {}),
                  maxTokensUsed: protocol === 'anthropic' ? (effectiveMaxTokens ?? 16384) : effectiveMaxTokens,
                }
              : undefined,
        })
      } else {
        const msg = e instanceof Error ? e.message : String(e)
        ctrl.abort()
        syncTurn({ streaming: false, error: msg })
      }
    } finally {
      if (frame !== null) cancelAnimationFrame(frame)
      reader?.releaseLock()
      manualAbortCtrlsRef.current.delete(ctrl)
      if (abortRef.current === ctrl) {
        abortRef.current = null
        setStreaming(false)
        setLiveStats(null)
      }
    }
  }

  const retryLast = (overrideMaxTokens?: number | null) => {
    if (streaming) return
    let lastUserIdx = -1
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i]?.role === 'user') {
        lastUserIdx = i
        break
      }
    }
    if (lastUserIdx < 0) return
    const targetUser = turns[lastUserIdx]!
    const prior = turns.slice(0, lastUserIdx)
    void sendPrompt(targetUser.content, prior, overrideMaxTokens)
  }

  const copyReply = async (turn: ChatTurn) => {
    try {
      await navigator.clipboard.writeText(turn.content)
      setCopiedTurnId(turn.id)
      toast.success('回复已复制到剪贴板')
    } catch {
      toast.error('复制失败')
    }
  }

  const endpointPath = protocol === 'openai' ? '/v1/chat/completions' : '/v1/messages'
  const allCatalogModels = useMemo(() => catalog.data?.models ?? [], [catalog.data])
  const selectedModelMeta = useMemo(
    () => allCatalogModels.find((m) => m.id === model),
    [allCatalogModels, model],
  )
  const effortOptions = useMemo(() => {
    const hasMax = selectedModelMeta?.reasoning_efforts?.some((e) => e.toLowerCase() === 'max')
    return hasMax
      ? [...BASE_EFFORT_OPTIONS, { value: 'max', label: 'Max' }]
      : [...BASE_EFFORT_OPTIONS]
  }, [selectedModelMeta])
  const hasCustomParams = Boolean(systemPrompt.trim() || reasoningEffort || temperature !== 0.7 || parsedMaxTokens !== null)
  const latestAssistantTurn = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i]?.role === 'assistant') return turns[i]
    }
    return undefined
  }, [turns])
  const lastTelemetry = !streaming ? latestAssistantTurn?.telemetry : undefined
  const activeStatusBar = streaming ? liveStats : null
  const paramsFields = (
    <div className="space-y-4">
      <div className="min-w-0">
        <Label htmlFor="pg-sys" hint="可选">
          System Prompt
        </Label>
        <textarea
          id="pg-sys"
          rows={3}
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          placeholder="例如：你是一位严谨的资深系统架构师，回答简洁清晰…"
          className="border-input bg-card placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-ring/30 w-full min-w-0 resize-y rounded-md border px-3 py-2 text-base leading-relaxed shadow-xs outline-none transition-[border-color,box-shadow] focus-visible:ring-[3px] sm:text-[13px]"
        />
      </div>

      <div className="min-w-0">
        <Label
          hint={
            selectedModelMeta?.reasoning_efforts?.length
              ? `支持 ${selectedModelMeta.reasoning_efforts.join('/')}`
              : 'reasoning_effort'
          }
        >
          思考档位 (Effort)
        </Label>
        <Segmented<string>
          value={reasoningEffort}
          onChange={setReasoningEffort}
          options={effortOptions}
          className={cn(
            'h-auto w-full min-w-0 grid gap-0.5 [&_button]:w-full [&_button]:justify-center [&_button]:px-2',
            effortOptions.length > 6 ? 'grid-cols-4' : 'grid-cols-3',
          )}
        />
      </div>

      <div className="min-w-0">
        <Label htmlFor="pg-temp">
          Temperature
        </Label>
        <div className="flex h-9 items-center gap-2.5 px-0.5">
          <input
            id="pg-temp"
            type="range"
            min={0}
            max={1.5}
            step={0.1}
            value={temperature}
            onChange={(e) => setTemperature(Number(e.target.value))}
            className="h-1.5 min-w-0 flex-1 cursor-pointer accent-[#0071E3] dark:accent-[#0A84FF]"
          />
          <span className="w-7 shrink-0 text-right font-sans text-xs font-medium tabular-nums">
            {temperature.toFixed(1)}
          </span>
        </div>
      </div>

      <div className="min-w-0">
        <Label htmlFor="pg-max" hint={parsedMaxTokens ? fmtInt(parsedMaxTokens) : '自动'}>
          Max Tokens
        </Label>
        <Input
          id="pg-max"
          type="number"
          min={64}
          max={131072}
          step={256}
          value={maxTokensInput}
          onChange={(e) => setMaxTokensInput(e.target.value)}
          placeholder="自动 (不限)"
          className="px-2.5 font-sans text-base tabular-nums sm:text-[13px]"
        />
      </div>
    </div>
  )

  return (
    <div className="flex min-w-0 flex-col">
      <PageHeader
        title="对话试炼场"
        description={
          <span>
            双协议真实流式回路实测，直连同源接口{' '}
            <code className="inline-block max-w-full rounded bg-black/[0.05] px-1.5 py-0.5 align-baseline font-mono text-xs break-words dark:bg-white/[0.07]">
              {endpointPath}
            </code>
            ，实时观测思考过程与首字延迟。
          </span>
        }
        actions={
          turns.length > 0 ? (
            <Button variant="outline" size="sm" onClick={clearConversation} disabled={streaming}>
              <Trash2 strokeWidth={1.75} />
              清空会话
            </Button>
          ) : undefined
        }
      />

      <Card className="flex h-[calc(100dvh-11.5rem)] min-h-[480px] min-w-0 flex-col overflow-hidden sm:h-[calc(100dvh-13.5rem)] sm:min-h-[560px]">
        {/* 一体化响应式工具栏：移动端 (<640px) 模型选择器独占首行完整展示，协议与参数控件紧凑排在次行；桌面端宽幅单行自适应 */}
        <div className="shrink-0 border-b border-black/[0.06] bg-black/[0.015] px-3 py-2.5 sm:px-5 sm:py-3 dark:border-white/[0.07] dark:bg-white/[0.02]">
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-2.5">
            <ModelPicker value={model} onChange={setModel} models={allCatalogModels} />

            <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2 sm:ml-auto sm:w-auto sm:justify-end">
              <Segmented<Protocol>
                value={protocol}
                onChange={setProtocol}
                className="max-w-full shrink-0"
                options={[
                  {
                    value: 'openai',
                    label: (
                      <span>
                        OpenAI <span className="hidden xl:inline">(/v1/chat/completions)</span>
                      </span>
                    ),
                  },
                  {
                    value: 'anthropic',
                    label: (
                      <span>
                        Anthropic <span className="hidden xl:inline">(/v1/messages)</span>
                      </span>
                    ),
                  },
                ]}
              />

              <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:ml-0">
                <Button
                  variant={advancedOpen ? 'secondary' : 'outline'}
                  size="sm"
                  onClick={() => startTransition(() => setAdvancedOpen((v) => !v))}
                  aria-expanded={advancedOpen}
                  className="gap-1.5 px-2.5 sm:px-3"
                >
                  <SlidersHorizontal strokeWidth={1.75} />
                  <span>参数</span>
                  {reasoningEffort && (
                    <span className="rounded bg-[#0071E3]/12 px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-medium text-[#0071E3] dark:bg-[#0A84FF]/20 dark:text-[#409CFF]">
                      {reasoningEffort}
                    </span>
                  )}
                  {!reasoningEffort && hasCustomParams && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#0071E3] dark:bg-[#0A84FF]" aria-hidden />
                  )}
                </Button>
                {turns.length > 0 && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={clearConversation}
                    disabled={streaming}
                    title="清空对话"
                    aria-label="清空对话"
                  >
                    <Trash2 strokeWidth={1.75} />
                  </Button>
                )}
              </div>
            </div>
          </div>

          {/* 移动端与窄平板（< lg）：顶部平滑折叠参数栏（互斥渲染防止重复 DOM id） */}
          {advancedOpen && !isDesktopLg && (
            <ViewTransition enter="vt-panel" exit="vt-panel" default="none">
              <div className="mt-3 max-h-[42dvh] shrink-0 overflow-y-auto border-t border-black/[0.06] pt-3 dark:border-white/[0.07]">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">调试参数</span>
                  {hasCustomParams && (
                    <button
                      type="button"
                      onClick={resetParams}
                      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 cursor-pointer rounded px-1.5 py-0.5 text-[11.5px] outline-none focus-visible:ring-[2px]"
                    >
                      恢复默认
                    </button>
                  )}
                </div>
                {paramsFields}
              </div>
            </ViewTransition>
          )}
        </div>

        {/* 主体双栏工作区：左侧流式对话 + 桌面端右侧独立参数侧栏 */}
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {/* 消息流工作区（严禁任何子项产生横向溢出） */}
            <div
              ref={scrollWrapRef}
              onScroll={handleScroll}
              className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-3 py-4 sm:px-6 sm:py-5"
            >
              {turns.length === 0 ? (
                <div className="mx-auto flex h-full max-w-xl min-w-0 flex-col items-center justify-center py-8 text-center sm:py-10">
                  <div className="mb-4 flex size-12 items-center justify-center rounded-2xl border border-black/[0.06] bg-[#0071E3]/[0.08] text-[#0071E3] dark:border-white/[0.08] dark:bg-[#0A84FF]/[0.15] dark:text-[#409CFF]">
                    <MessagesSquare className="size-5" strokeWidth={1.75} />
                  </div>
                  <h2 className="text-[16px] font-semibold tracking-[-0.01em]">开始流式对话实测</h2>
                  <p className="text-muted-foreground mt-1.5 max-w-md min-w-0 px-1 text-[13px] leading-relaxed break-words">
                    当前选用 <span className="text-foreground font-mono text-[12.5px] font-medium break-words [overflow-wrap:anywhere]">{model}</span>，通过{' '}
                    <span className="text-foreground font-medium">{protocol === 'openai' ? 'OpenAI Chat' : 'Anthropic Messages'}</span> 协议验证路由选号、思考链路与流式吞吐。
                  </p>

                  <div className="mt-6 grid w-full min-w-0 gap-2 sm:grid-cols-3">
                    {QUICK_PROMPTS.map((qp) => (
                      <button
                        key={qp.label}
                        type="button"
                        onClick={() => void sendPrompt(qp.text)}
                        className="group focus-visible:ring-ring/40 flex min-w-0 cursor-pointer flex-col items-start rounded-xl border border-black/[0.06] bg-black/[0.02] p-3 text-left transition-[border-color,background-color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] outline-none hover:border-[#0071E3]/35 hover:bg-white focus-visible:ring-[3px] active:scale-[0.98] dark:border-white/[0.07] dark:bg-white/[0.03] dark:hover:border-[#0A84FF]/40 dark:hover:bg-white/[0.05]"
                      >
                        <span className="text-[12.5px] font-medium group-hover:text-[#0071E3] dark:group-hover:text-[#409CFF]">{qp.label}</span>
                        <span className="text-muted-foreground mt-1 line-clamp-2 text-[11.5px] leading-snug">{qp.text}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="mx-auto max-w-3xl min-w-0 space-y-5">
                  {turns.map((turn, idx) => {
                    if (turn.role === 'user') {
                      return (
                        <div key={turn.id} className="flex min-w-0 justify-end gap-2.5">
                          <div className="max-w-[90%] min-w-0 overflow-hidden rounded-2xl rounded-tr-md bg-[#0071E3] px-3.5 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-white shadow-[0_1px_2px_rgba(0,113,227,0.2)] sm:max-w-[78%] sm:px-4 dark:bg-[#0A84FF]">
                            {turn.content}
                          </div>
                          <div className="hidden size-7 shrink-0 items-center justify-center rounded-full border border-black/[0.07] bg-black/[0.04] sm:flex dark:border-white/[0.1] dark:bg-white/[0.06]">
                            <User className="text-muted-foreground size-3.5" strokeWidth={1.75} />
                          </div>
                        </div>
                      )
                    }

                    const isLast = idx === turns.length - 1
                    const tel = turn.telemetry
                    const hasToolCalls = Boolean(turn.toolCalls && turn.toolCalls.length > 0)
                    const isLengthTruncated = tel?.finishReason === 'length' || tel?.finishReason === 'max_tokens'
                    const currentCap = tel?.maxTokensUsed ?? tel?.outputTokens ?? 4096
                    const nextCap = currentCap < 16384 ? 16384 : currentCap < 32768 ? 32768 : currentCap < 65536 ? 65536 : 131072
                    return (
                      <div key={turn.id} className="flex min-w-0 items-start gap-2.5 sm:gap-3">
                        <div className="mt-0.5 hidden size-7 shrink-0 items-center justify-center rounded-full border border-black/[0.07] bg-[#0071E3]/[0.09] text-[#0071E3] sm:flex dark:border-white/[0.1] dark:bg-[#0A84FF]/[0.16] dark:text-[#409CFF]">
                          <Bot className="size-3.5" strokeWidth={1.75} />
                        </div>

                        <div className="max-w-full min-w-0 flex-1">
                          <ReasoningPanel reasoning={turn.reasoning} streaming={turn.streaming} hasContent={Boolean(turn.content || hasToolCalls)} />

                          {turn.error ? (
                            <div className="max-w-full min-w-0 overflow-hidden rounded-xl border border-[#FF453A]/25 bg-[#FF453A]/[0.06] px-3.5 py-3 text-[13px] text-[#D70015] sm:px-4 dark:border-[#FF453A]/30 dark:bg-[#FF453A]/[0.1] dark:text-[#FF6961]">
                              <div className="flex min-w-0 items-start gap-2">
                                <AlertCircle className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
                                <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{turn.error}</div>
                              </div>
                            </div>
                          ) : turn.content || hasToolCalls ? (
                            <div className="max-w-full min-w-0 overflow-hidden rounded-2xl rounded-tl-md border border-black/[0.06] bg-[#FAFAFC] px-3.5 py-3 sm:px-4 dark:border-white/[0.07] dark:bg-[#17171C]">
                              {turn.content && <SafeMarkdown text={turn.content} />}
                              {turn.toolCalls && <ToolCallsPanel calls={turn.toolCalls} />}
                              {turn.streaming && (
                                <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-[#0071E3] align-middle motion-reduce:animate-none dark:bg-[#0A84FF]" />
                              )}
                            </div>
                          ) : turn.streaming ? (
                            <div className="text-muted-foreground inline-flex max-w-full items-center gap-2 rounded-xl border border-black/[0.06] bg-[#FAFAFC] px-3.5 py-2.5 text-xs dark:border-white/[0.07] dark:bg-[#17171C]">
                              <span className="w-1.5 h-1.5 shrink-0 animate-ping rounded-full bg-[#0071E3] motion-reduce:animate-none dark:bg-[#0A84FF]" />
                              <span className="truncate">正在等待上游首字响应…</span>
                            </div>
                          ) : turn.reasoning ? (
                            <div className="max-w-full min-w-0 overflow-hidden rounded-xl border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.08] px-3.5 py-3 text-[13px] text-[#B25000] sm:px-4 dark:border-[#FF9F0A]/35 dark:bg-[#FF9F0A]/[0.12] dark:text-[#FFD60A]">
                              <div className="flex min-w-0 items-start gap-2">
                                <AlertCircle className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
                                <div className="min-w-0 flex-1 space-y-2 break-words [overflow-wrap:anywhere]">
                                  <div>
                                    {isLengthTruncated
                                      ? `思考过程已耗尽本次输出上限（${fmtInt(tel?.maxTokensUsed ?? tel?.outputTokens ?? 0)} tok），未及输出正文。`
                                      : `模型本次仅输出了思考过程，未返回可见正文（结束原因：${tel?.finishReason || '未知'}）。`}
                                  </div>
                                  {isLengthTruncated && isLast && (
                                    <div className="flex flex-wrap items-center gap-2">
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        onClick={() => {
                                          setMaxTokensInput(String(nextCap))
                                          retryLast(nextCap)
                                        }}
                                        className="border-[#FF9F0A]/40 bg-white/80 text-[#B25000] hover:bg-white dark:border-[#FF9F0A]/45 dark:bg-black/25 dark:text-[#FFD60A] dark:hover:bg-black/40"
                                      >
                                        提高至 {fmtInt(nextCap)} 并重试
                                      </Button>
                                      {protocol === 'openai' && parsedMaxTokens !== null && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setMaxTokensInput('')
                                            retryLast(null)
                                          }}
                                          className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium underline-offset-2 transition-colors hover:underline"
                                        >
                                          设为自动并重试
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          ) : turn.aborted ? (
                            <div className="text-muted-foreground inline-flex items-center gap-1.5 rounded-xl border border-black/[0.06] bg-black/[0.02] px-3 py-2 text-xs dark:border-white/[0.07] dark:bg-white/[0.03]">
                              <Square className="size-3 fill-current opacity-60" strokeWidth={1.75} />
                              <span>已在首字到达前手动中止</span>
                            </div>
                          ) : null}

                          {/* 底部极客遥测微徽标（全 tabular-nums + flex-wrap 自然折行） */}
                          {!turn.streaming && (tel || turn.error || turn.aborted) && (
                            <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
                              {turn.aborted && (
                                <span className="inline-flex items-center gap-1 rounded-md border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.1] px-2 py-0.5 font-sans text-[#B25000] dark:border-[#FF9F0A]/35 dark:bg-[#FF9F0A]/[0.15] dark:text-[#FFD60A]">
                                  <Square className="size-2.5 fill-current" strokeWidth={1.75} />
                                  已手动中止
                                </span>
                              )}
                              {tel && (
                                <>
                                  {tel.ttftMs !== null && (
                                    <span className="text-muted-foreground inline-flex items-center gap-1 rounded-md border border-black/[0.06] bg-black/[0.025] px-2 py-0.5 font-sans tabular-nums dark:border-white/[0.07] dark:bg-white/[0.04]">
                                      <Zap className="size-3.5 text-[#30D158]" strokeWidth={1.75} />
                                      TTFT {fmtInt(tel.ttftMs)} ms
                                    </span>
                                  )}
                                  <span className="text-muted-foreground inline-flex items-center gap-1 rounded-md border border-black/[0.06] bg-black/[0.025] px-2 py-0.5 font-sans tabular-nums dark:border-white/[0.07] dark:bg-white/[0.04]">
                                    <Clock className="size-3.5" strokeWidth={1.75} />
                                    总耗时 {(tel.totalMs / 1000).toFixed(1)}s
                                  </span>
                                  {tel.tokPerSec !== null && (
                                    <span className="text-muted-foreground inline-flex items-center gap-1 rounded-md border border-black/[0.06] bg-black/[0.025] px-2 py-0.5 font-sans tabular-nums dark:border-white/[0.07] dark:bg-white/[0.04]">
                                      <Gauge className="size-3.5 text-[#0071E3] dark:text-[#409CFF]" strokeWidth={1.75} />
                                      {tel.tokPerSec.toFixed(1)} tok/s
                                    </span>
                                  )}
                                  {tel.outputTokens !== null && (
                                    <span className="text-muted-foreground inline-flex items-center gap-1 rounded-md border border-black/[0.06] bg-black/[0.025] px-2 py-0.5 font-sans tabular-nums dark:border-white/[0.07] dark:bg-white/[0.04]">
                                      {tel.inputTokens !== null ? `输入 ${fmtInt(tel.inputTokens)} · ` : ''}
                                      输出 {tel.estimatedOutput ? '~' : ''}
                                      {fmtInt(tel.outputTokens)} tok
                                    </span>
                                  )}
                                  {isLengthTruncated && (
                                    <span className="inline-flex items-center gap-1 rounded-md border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.1] px-2 py-0.5 font-sans text-[#B25000] dark:border-[#FF9F0A]/35 dark:bg-[#FF9F0A]/[0.15] dark:text-[#FFD60A]">
                                      <AlertCircle className="size-3.5" strokeWidth={1.75} />
                                      已达上限截断 ({tel.finishReason})
                                    </span>
                                  )}
                                  {tel.effort && (
                                    <span className="text-muted-foreground inline-flex items-center gap-1 rounded-md border border-black/[0.06] bg-black/[0.025] px-2 py-0.5 font-mono text-[10.5px] dark:border-white/[0.07] dark:bg-white/[0.04]">
                                      <Brain className="size-3.5 text-[#0071E3] dark:text-[#409CFF]" strokeWidth={1.75} />
                                      {tel.effort}
                                    </span>
                                  )}
                                </>
                              )}

                              <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-1">
                                {isLengthTruncated && turn.content && isLast && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setMaxTokensInput(String(nextCap))
                                      retryLast(nextCap)
                                    }}
                                    className="focus-visible:ring-ring/40 inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[#B25000] transition-[background-color,color,transform] duration-150 outline-none hover:bg-[#FF9F0A]/[0.12] focus-visible:ring-[2px] active:scale-[0.98] dark:text-[#FFD60A] dark:hover:bg-[#FF9F0A]/[0.18]"
                                  >
                                    <RotateCcw className="size-3.5" strokeWidth={1.75} />
                                    <span>调高至 {fmtInt(nextCap)} 重试</span>
                                  </button>
                                )}
                                {turn.content && (
                                  <button
                                    type="button"
                                    onClick={() => void copyReply(turn)}
                                    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 transition-[background-color,color,transform] duration-150 outline-none active:scale-[0.98] hover:bg-black/[0.05] focus-visible:ring-[2px] dark:hover:bg-white/[0.07]"
                                  >
                                    {copiedTurnId === turn.id ? (
                                      <Check className="size-3.5 text-[#30D158]" strokeWidth={1.75} />
                                    ) : (
                                      <Copy className="size-3.5" strokeWidth={1.75} />
                                    )}
                                    <span>{copiedTurnId === turn.id ? '已复制' : '复制'}</span>
                                  </button>
                                )}
                                {isLast && (
                                  <button
                                    type="button"
                                    onClick={() => retryLast()}
                                    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 transition-[background-color,color,transform] duration-150 outline-none active:scale-[0.98] hover:bg-black/[0.05] focus-visible:ring-[2px] dark:hover:bg-white/[0.07]"
                                  >
                                    <RotateCcw className="size-3.5" strokeWidth={1.75} />
                                    <span>重试</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {/* 向上翻阅时显示的回到底部胶囊（相对消息滚动区定位，始终紧贴右下角） */}
            {showScrollBottom && turns.length > 0 && (
              <button
                type="button"
                onClick={() => scrollToBottom(true)}
                aria-label="滚动到底部"
                className="glass-surface focus-visible:ring-ring/40 absolute right-4 bottom-3 z-20 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-black/[0.08] bg-white/90 px-3 text-xs font-medium shadow-md transition-[transform,background-color] duration-150 outline-none hover:bg-white focus-visible:ring-[3px] active:scale-[0.98] dark:border-white/[0.1] dark:bg-[#1C1C22]/90 dark:hover:bg-[#24242B]"
              >
                <ArrowDown className="size-3.5" strokeWidth={1.75} />
                <span>回到底部</span>
              </button>
            )}
            </div>

            {/* 底部实时 TTFT / Token 速率状态栏（高频刷新不设 aria-live 防读屏刷屏） */}
            {(activeStatusBar || lastTelemetry) && (
              <div
                className="flex shrink-0 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-black/[0.05] bg-black/[0.02] px-3 py-1.5 text-[11.5px] sm:px-5 dark:border-white/[0.06] dark:bg-white/[0.02]"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 font-sans tabular-nums">
                  {activeStatusBar ? (
                    <>
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <span className="relative flex size-1.5 shrink-0">
                          <span className="absolute inline-flex size-full animate-ping rounded-full bg-[#0071E3] opacity-60 motion-reduce:hidden dark:bg-[#0A84FF]" />
                          <span className="relative inline-flex size-1.5 rounded-full bg-[#0071E3] dark:bg-[#0A84FF]" />
                        </span>
                        <span>
                          {activeStatusBar.phase === 'waiting'
                            ? '等待首字…'
                            : activeStatusBar.phase === 'thinking'
                              ? '深度思考中…'
                              : '流式输出中…'}
                        </span>
                      </span>
                      <span className="text-muted-foreground">
                        TTFT {activeStatusBar.ttftMs !== null ? `${fmtInt(activeStatusBar.ttftMs)} ms` : '—'}
                      </span>
                      <span className="text-muted-foreground">
                        {activeStatusBar.tokPerSec !== null ? `${activeStatusBar.tokPerSec.toFixed(1)} tok/s` : '— tok/s'}
                      </span>
                      <span className="text-muted-foreground">
                        {(activeStatusBar.elapsedMs / 1000).toFixed(1)}s
                      </span>
                      {activeStatusBar.outTokens > 0 && (
                        <span className="text-muted-foreground">~{fmtInt(activeStatusBar.outTokens)} tok</span>
                      )}
                    </>
                  ) : lastTelemetry ? (
                    <>
                      <span className="text-muted-foreground inline-flex items-center gap-1.5">
                        <span className="size-1.5 rounded-full bg-[#30D158]" />
                        <span>上轮 {lastTelemetry.protocol === 'openai' ? 'OpenAI' : 'Anthropic'}</span>
                      </span>
                      <span className="text-muted-foreground">
                        TTFT {lastTelemetry.ttftMs !== null ? `${fmtInt(lastTelemetry.ttftMs)} ms` : '—'}
                      </span>
                      <span className="text-muted-foreground">
                        {lastTelemetry.tokPerSec !== null ? `${lastTelemetry.tokPerSec.toFixed(1)} tok/s` : '—'}
                      </span>
                      <span className="text-muted-foreground">{(lastTelemetry.totalMs / 1000).toFixed(1)}s</span>
                      {lastTelemetry.outputTokens !== null && (
                        <span className="text-muted-foreground">
                          {lastTelemetry.estimatedOutput ? '~' : ''}
                          {fmtInt(lastTelemetry.outputTokens)} tok
                        </span>
                      )}
                    </>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {activeStatusBar ? (
                    <button
                      type="button"
                      onClick={() => stopGeneration(true)}
                      className="focus-visible:ring-ring/40 inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-[#D70015] transition-colors outline-none hover:bg-[#FF453A]/10 focus-visible:ring-[2px] dark:text-[#FF6961]"
                    >
                      <Square className="size-2.5 fill-current" strokeWidth={1.75} />
                      <span>中止</span>
                    </button>
                  ) : latestAssistantTurn?.content ? (
                    <button
                      type="button"
                      onClick={() => void copyReply(latestAssistantTurn)}
                      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] transition-colors outline-none hover:bg-black/[0.05] focus-visible:ring-[2px] dark:hover:bg-white/[0.07]"
                    >
                      {copiedTurnId === latestAssistantTurn.id ? (
                        <Check className="size-3.5 text-[#30D158]" strokeWidth={1.75} />
                      ) : (
                        <Copy className="size-3.5" strokeWidth={1.75} />
                      )}
                      <span>{copiedTurnId === latestAssistantTurn.id ? '已复制回复' : '复制最新回复'}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            )}

            {/* 底部消息输入栏（适配移动端虚拟键盘与底部安全区 safe-area-inset-bottom） */}
            <div className="shrink-0 border-t border-black/[0.06] bg-white/80 px-3 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md sm:px-5 sm:pt-3.5 sm:pb-[max(0.875rem,env(safe-area-inset-bottom))] dark:border-white/[0.07] dark:bg-[#121215]/80">
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  void sendPrompt(input)
                }}
                className="mx-auto flex max-w-3xl min-w-0 items-end gap-2"
              >
                <textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      void sendPrompt(input)
                    }
                  }}
                  rows={2}
                  placeholder="输入测试消息…（Enter 发送，Shift + Enter 换行）"
                  aria-label="对话输入框"
                  className="placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-ring/30 max-h-40 min-h-[44px] min-w-0 flex-1 resize-y rounded-xl border border-black/[0.09] bg-white px-3.5 py-2.5 text-base leading-relaxed shadow-[0_1px_2px_rgba(0,0,0,0.02)] outline-none focus-visible:ring-[3px] sm:text-[13.5px] dark:border-white/[0.1] dark:bg-[#18181C]"
                />
                {streaming ? (
                  <Button
                    type="button"
                    variant="destructive"
                    size="md"
                    onClick={() => stopGeneration(true)}
                    className="h-[44px] min-w-[76px] px-3.5 sm:px-4"
                  >
                    <Square className="fill-current" strokeWidth={1.75} />
                    <span>停止</span>
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    variant="default"
                    size="md"
                    disabled={!input.trim()}
                    className="h-[44px] min-w-[76px] px-3.5 sm:px-4"
                  >
                    <CornerDownLeft strokeWidth={1.75} />
                    <span>发送</span>
                  </Button>
                )}
              </form>
            </div>
          </div>

          {/* 桌面端（lg+）右侧独立参数侧栏（互斥渲染防止重复 DOM id） */}
          {advancedOpen && isDesktopLg && (
            <ViewTransition enter="vt-panel" exit="vt-panel" default="none">
              <aside
                aria-label="调试参数侧栏"
                className="flex w-[296px] shrink-0 flex-col border-l border-black/[0.06] bg-[#FAFAFC]/70 p-4 dark:border-white/[0.07] dark:bg-[#0D0D10]/70"
              >
                <div className="mb-4 flex items-center justify-between gap-2 border-b border-black/[0.05] pb-3 dark:border-white/[0.06]">
                  <div className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold">
                    <SlidersHorizontal className="text-muted-foreground size-3.5 shrink-0" strokeWidth={1.75} />
                    <span className="truncate">调试参数</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {hasCustomParams && (
                      <button
                        type="button"
                        onClick={resetParams}
                        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 cursor-pointer rounded px-1.5 py-0.5 text-[11.5px] transition-colors outline-none focus-visible:ring-[2px]"
                      >
                        重置
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => startTransition(() => setAdvancedOpen(false))}
                      aria-label="收起参数侧栏"
                      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 inline-flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors outline-none hover:bg-black/[0.05] focus-visible:ring-[2px] dark:hover:bg-white/[0.08]"
                    >
                      <X className="size-3.5" strokeWidth={1.75} />
                    </button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">{paramsFields}</div>
              </aside>
            </ViewTransition>
          )}
        </div>
      </Card>
    </div>
  )
}
