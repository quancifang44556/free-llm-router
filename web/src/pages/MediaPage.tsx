import {
  AlertTriangle,
  Box,
  Check,
  Copy,
  Download,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Loader2,
  Mic,
  Search,
  Sparkles,
  Upload,
  Volume2,
  X,
} from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { auth } from '@/lib/api'
import { PageHeader } from '@/components/layout/PageHeader'
import { Badge } from '@/components/ui/badge'
import { Button, buttonClass } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input, Switch, Textarea } from '@/components/ui/input'
import { Empty, Segmented } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import {
  checkThreeDTask,
  checkVideoTask,
  fileToDataUrl,
  mediaProxyUrl,
  useEditImage,
  useGenerateImage,
  useSubmitThreeD,
  useSubmitVideo,
  useSynthesizeSpeech,
  useTranscribeAudio,
  useWebFetch,
  useWebSearch,
  type SpeechSynthesisOutput,
  type ThreeDTask,
  type VideoTask,
} from '@/lib/queries'
import { toast } from 'sonner'
import { useCopyFeedback } from '@/lib/useCopyFeedback'

type Tab = 'image' | 'video' | 'audio' | '3d' | 'search' | 'fetch'

const SIZES = ['1024x1024', '1536x1536', '1536x1024', '1024x1536', '2048x2048'] as const
const QUALITIES = [
  { value: '', label: '默认' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
] as const
const ASPECTS = ['16:9', '9:16', '1:1'] as const
const SECONDS = [4, 5, 8, 10] as const
const THREE_D_MODELS = [
  { value: '3.1', label: '混元 3D 3.1' },
  { value: '3.0', label: '混元 3D 3.0' },
] as const
const THREE_D_FORMATS = ['GLB', 'OBJ', 'FBX', 'STL', 'USDZ'] as const

/**
 * 生图可选模型。
 *
 * 国际版走 hy-image-3.5；国内版走 hunyuan-image-alpha（改图自动映射为
 * hunyuan-image-alpha-edit）。空值表示由服务端按可用账号池自动选择。
 */
const IMAGE_MODELS = [
  { value: '', label: '默认（自动选池）', tag: '' },
  { value: 'hy-image-3.5', label: 'hy-image-3.5', tag: '国际' },
  { value: 'hunyuan-image-alpha', label: 'hunyuan-image-alpha', tag: '国内' },
] as const

/**
 * 视频可选模型（两个都实测可用）。
 *
 * 空值 = 不传 model，由上游按自己的默认选。
 */
const VIDEO_MODELS = [
  { value: '', label: '默认', tag: '' },
  { value: 'kling-video-v3', label: 'kling-video-v3', tag: '可灵 v3' },
  { value: 'minimax-video-h3', label: 'minimax-video-h3', tag: '海螺 H3' },
] as const

/** 自适应折行选项胶囊组（防止长模型 ID 或多分辨率选项在 390px 窄屏被横向裁切或露出原生灰滚动条）。 */
function WrapOptionGroup<T extends string>({
  label,
  value,
  onChange,
  options,
  mono = false,
}: {
  label: string
  value: T
  onChange: (v: T) => void
  options: readonly { value: T; label: string; tag?: string }[]
  mono?: boolean
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
      <span className="text-muted-foreground shrink-0 text-xs font-medium">{label}</span>
      <div
        role="radiogroup"
        aria-label={label}
        className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1 rounded-xl bg-black/[0.05] p-1 dark:bg-white/[0.06]"
      >
        {options.map((opt) => {
          const active = opt.value === value
          return (
            <button
              key={opt.value || '__default__'}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onChange(opt.value)}
              className={cn(
                'inline-flex min-h-7 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-left text-[12.5px] leading-snug font-medium transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.98]',
                mono && opt.value !== '' ? 'font-mono text-[12px]' : 'break-words',
                active
                  ? 'bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.06)] dark:bg-zinc-800 dark:text-[#EDEDEF] dark:shadow-[inset_0_1px_0_0_rgba(255,255,255,0.08)]'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <span className="min-w-0 truncate" title={opt.label}>{opt.label}</span>
              {opt.tag && (
                <span
                  className={cn(
                    'shrink-0 rounded px-1 py-0.5 font-sans text-[10.5px] leading-none font-normal',
                    active
                      ? 'bg-[#0071E3]/12 text-[#0071E3] dark:bg-[#0A84FF]/20 dark:text-[#409CFF]'
                      : 'bg-black/[0.05] text-muted-foreground dark:bg-white/[0.08]',
                  )}
                >
                  {opt.tag}
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function MediaPage() {
  const [tab, setTab] = useState<Tab>('image')

  return (
    <div className="min-w-0">
      <PageHeader
        title="媒体与检索"
        description="生成图片、生成视频、语音合成与转写、生成混元 3D 模型、联网搜索、抓取网页正文。"
        actions={
          <Segmented
            value={tab}
            onChange={(v) => setTab(v as Tab)}
            className="grid h-auto w-full max-w-full grid-cols-3 gap-1 sm:inline-flex sm:h-auto sm:w-auto sm:flex-wrap [&_button]:justify-center [&_button]:px-2.5 sm:[&_button]:px-3"
            options={[
              { value: 'image', label: '生图' },
              { value: 'video', label: '视频' },
              { value: 'audio', label: '语音' },
              { value: '3d', label: '3D 生成' },
              { value: 'search', label: '联网检索' },
              { value: 'fetch', label: '抓网页' },
            ]}
          />
        }
      />

      <div className="border-primary/25 bg-primary/[0.05] mb-4 flex min-w-0 items-start gap-2.5 rounded-xl border px-3.5 py-3 text-[13px] leading-relaxed sm:px-4">
        <AlertTriangle className="text-primary mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
        <div className="min-w-0 space-y-1 break-words">
          <span>
            生图 / 改图支持国际版（
            <code className="inline-block max-w-full rounded bg-black/[0.05] px-1 py-0.5 align-baseline font-mono text-xs break-words dark:bg-white/[0.08]">
              hy-image-3.5
            </code>
            ）与国内版（
            <code className="inline-block max-w-full rounded bg-black/[0.05] px-1 py-0.5 align-baseline font-mono text-xs break-words dark:bg-white/[0.08]">
              hunyuan-image-alpha
            </code>
            ，改图自动映射为{' '}
            <code className="inline-block max-w-full rounded bg-black/[0.05] px-1 py-0.5 align-baseline font-mono text-xs break-words dark:bg-white/[0.08]">
              hunyuan-image-alpha-edit
            </code>
            ），按所选模型路由到对应账号池；视频仅国际版账号可用。无可用账号时会返回{' '}
            <code className="inline-block max-w-full rounded bg-black/[0.05] px-1 py-0.5 align-baseline font-mono text-xs break-words dark:bg-white/[0.08]">
              no_available_account
            </code>
            。
          </span>
          <span className="text-muted-foreground block text-xs">
            语音（TTS / ASR）、混元 3D 生成、联网检索与抓网页同时支持国内版与国际版账号自动选号与容灾。
          </span>
        </div>
      </div>

      {tab === 'image' && <ImageTab />}
      {tab === 'video' && <VideoTab />}
      {tab === 'audio' && <AudioTab />}
      {tab === '3d' && <ThreeDTab />}
      {tab === 'search' && <SearchTab />}
      {tab === 'fetch' && <FetchTab />}
    </div>
  )
}

/**
 * 下载/打开媒体直链。
 *
 * ## 注意：为什么不直接 `<a download href={url}>`
 *
 * 上游是**跨域**的 COS 直链，浏览器的 `download` 属性对跨域资源**不生效**
 * （点开只会跳转到新标签页播放/显示）。而 `fetch(url).then(blob)` 又会被 COS 的
 * CORS 拦掉。
 *
 * ⇒ 走网关的同源代理 `/admin/media/proxy`，浏览器就当成同源资源，能正常下载。
 */
/**
 * 图片预览（带失败兜底）。
 *
 * ## 注意：为什么不用 `<img src={直链}>`
 *
 * 上游是跨域 COS，浏览器请求会带 `Referer`，被防盗链拦成 403 ——
 * 表现就是**破图标 + 一片空白**（用户实测反馈）。
 * 走 `/admin/media/proxy` 同源代理后浏览器才当成普通资源。
 *
 * 注意：代理也可能失败（签名过期 / 网络）。这时不能留个破图标让人猜，
 *    要明确说「预览失败，可以点下载或打开」。
 */
function mediaFetch(url: string, signal?: AbortSignal): Promise<Response> {
  return fetch(mediaProxyUrl(url), {
    signal,
    headers: { authorization: `Bearer ${auth.get()}` },
  })
}

/**
 * 带鉴权取回同源代理的媒体字节并转 blob URL。
 * <img>/<video> 不会自动带 Authorization 头，直接写 src=代理地址会 401。
 */
function useMediaBlobUrl(url: string): { src: string; loading: boolean; failed: boolean } {
  const [state, setState] = useState<{ src: string; loading: boolean; failed: boolean }>({
    src: '',
    loading: true,
    failed: false,
  })
  useEffect(() => {
    let objectUrl = ''
    if (url === '') {
      setState({ src: '', loading: false, failed: true })
      return
    }
    if (/^data:image\//i.test(url)) {
      setState({ src: url, loading: false, failed: false })
      return
    }
    const controller = new AbortController()
    setState({ src: '', loading: true, failed: false })
    mediaFetch(url, controller.signal)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const blob = await res.blob()
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        setState({ src: objectUrl, loading: false, failed: false })
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ src: '', loading: false, failed: true })
      })
    return () => {
      controller.abort()
      if (objectUrl !== '') URL.revokeObjectURL(objectUrl)
    }
  }, [url])
  return state
}

function ImagePreview({ url, index }: { url: string; index: number }) {
  const { src, loading, failed } = useMediaBlobUrl(url)

  if (failed) {
    return (
      <div className="bg-muted/30 flex aspect-square w-full flex-col items-center justify-center gap-2 p-4 text-center">
        <AlertTriangle className="text-muted-foreground size-4" strokeWidth={1.75} />
        <span className="text-muted-foreground text-xs leading-relaxed">
          预览加载失败
          <br />
          （链接可能已过期）
        </span>
        <div className="flex gap-1.5">
          <MediaActions url={url} filename={`generated-${Date.now()}-${index + 1}.png`} />
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="bg-muted/30 flex aspect-square w-full items-center justify-center">
        <Loader2 className="text-muted-foreground size-4 animate-spin" strokeWidth={1.75} />
      </div>
    )
  }

  return (
    <img
      src={src}
      alt={`生成结果 ${index + 1}`}
      className="aspect-square w-full object-cover"
      loading="lazy"
    />
  )
}

function VideoPreview({ url }: { url: string }) {
  const { src, loading, failed } = useMediaBlobUrl(url)
  if (failed) {
    return (
      <div className="bg-muted/30 text-muted-foreground flex aspect-video w-full items-center justify-center text-xs">
        视频预览加载失败（链接可能已过期）
      </div>
    )
  }
  if (loading) {
    return (
      <div className="bg-muted/30 flex aspect-video w-full items-center justify-center">
        <Loader2 className="text-muted-foreground size-4 animate-spin" strokeWidth={1.75} />
      </div>
    )
  }
  return <video src={src} controls playsInline className="w-full rounded-xl ring-1 ring-black/10" />
}

function AuthedImage({ url, alt, className }: { url: string; alt: string; className: string }) {
  const { src, loading, failed } = useMediaBlobUrl(url)
  if (failed) {
    return (
      <div className="text-muted-foreground flex aspect-video w-full items-center justify-center text-xs">
        预览加载失败
      </div>
    )
  }
  if (loading) {
    return (
      <div className="flex aspect-video w-full items-center justify-center">
        <Loader2 className="text-muted-foreground size-4 animate-spin" strokeWidth={1.75} />
      </div>
    )
  }
  return <img src={src} alt={alt} className={className} loading="lazy" />
}

function MediaActions({ url, filename }: { url: string; filename: string }) {
  const [busy, setBusy] = useState(false)

  const fetchBlob = async (): Promise<Blob> => {
    if (/^data:/i.test(url)) {
      const res = await fetch(url)
      return await res.blob()
    }
    const res = await mediaFetch(url)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.blob()
  }

  const download = async () => {
    setBusy(true)
    try {
      const blob = await fetchBlob()
      const objectUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = filename
      a.click()
      // 注意：延迟释放：立刻 revoke 会让部分浏览器下载中断（尤其大文件/视频）
      setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000)
      toast.success('已开始下载')
    } catch (e) {
      toast.error('下载失败', { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  const open = async () => {
    const win = window.open('', '_blank')
    if (win) win.opener = null
    setBusy(true)
    try {
      const blob = await fetchBlob()
      const objectUrl = URL.createObjectURL(blob)
      if (win) {
        win.location.href = objectUrl
      } else {
        window.open(objectUrl, '_blank', 'noopener,noreferrer')
      }
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000)
    } catch (e) {
      win?.close()
      toast.error('打开失败', { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" className="bg-white/90 text-black hover:bg-white" onClick={() => void open()} disabled={busy}>
        <ExternalLink strokeWidth={1.75} /> 打开
      </Button>
      <Button size="sm" variant="outline" className="bg-white/90 text-black hover:bg-white" onClick={download} disabled={busy}>
        {busy ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Download strokeWidth={1.75} />} 下载
      </Button>
    </>
  )
}

/** 选本地图片 → data URL（上游要求 data URL 或公网 URL，不接受裸 base64）。 */
function ImagePicker({
  value,
  onChange,
  label,
  hint,
  maxBytes = 8 * 1024 * 1024,
}: {
  value: string
  onChange: (v: string) => void
  label: string
  hint: string
  maxBytes?: number
}) {
  const ref = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState(false)

  const pick = async (file: File | undefined) => {
    if (file === undefined) return
    if (file.size > maxBytes) {
      const mb = Math.round(maxBytes / (1024 * 1024))
      toast.error('图片太大', { description: `请选 ${mb}MB 以内的图片` })
      return
    }
    setReading(true)
    try {
      onChange(await fileToDataUrl(file))
    } catch (e) {
      toast.error('读取失败', { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setReading(false)
    }
  }

  return (
    <div className="rounded-lg border border-dashed p-2.5">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="text-muted-foreground text-xs font-medium">{label}</span>
        {value !== '' && (
          <button type="button" className="text-muted-foreground ml-auto inline-flex size-8 shrink-0 cursor-pointer items-center justify-center hover:text-foreground" onClick={() => onChange('')} aria-label="移除图片">
            <X className="size-3.5" strokeWidth={1.75} />
          </button>
        )}
      </div>
      {value === '' ? (
        <button
          className="hover:bg-accent/40 flex w-full cursor-pointer items-center justify-center gap-2 rounded-md py-3 text-xs transition-colors"
          onClick={() => ref.current?.click()}
          disabled={reading}
        >
          {reading ? <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} /> : <Upload className="size-3.5" strokeWidth={1.75} />}
          {reading ? '读取中…' : '选择图片'}
        </button>
      ) : (
        <img src={value} alt={label} className="h-20 w-full rounded-md object-cover" />
      )}
      <div className="text-muted-foreground mt-1.5 text-[11px] leading-relaxed">{hint}</div>
      <input
        ref={ref}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          void pick(e.target.files?.[0])
          e.target.value = ''
        }}
      />
    </div>
  )
}

function ImageTab() {
  const gen = useGenerateImage()
  const edit = useEditImage()
  const [prompt, setPrompt] = useState('')
  const [size, setSize] = useState<string>(SIZES[0])
  const [model, setModel] = useState<string>('')
  const [quality, setQuality] = useState<string>('')
  const [source, setSource] = useState('')
  const [mode, setMode] = useState<'text' | 'img2img'>('text')

  const busy = gen.isPending || edit.isPending
  const run = () => {
    if (prompt.trim() === '') return
    // model 为空串时不传，由服务端按可用账号池选择默认模型
    const opts = {
      ...(model === '' ? {} : { model }),
      ...(quality === '' ? {} : { quality }),
    }
    if (mode === 'img2img') {
      if (source === '') {
        toast.error('请先选择一张参考图')
        return
      }
      edit.mutate({ prompt: prompt.trim(), image: [source], size, ...opts })
    } else {
      gen.mutate({ prompt: prompt.trim(), size, ...opts })
    }
  }

  const data = mode === 'img2img' ? edit.data : gen.data
  const error = mode === 'img2img' ? edit.error : gen.error

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="border-b px-3.5 py-3.5 sm:px-5 sm:py-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <ImageIcon className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
          <Segmented
            value={mode}
            onChange={(v) => setMode(v as 'text' | 'img2img')}
            className="h-auto flex-wrap gap-0.5 sm:h-9 sm:flex-nowrap"
            options={[
              { value: 'text', label: '文生图' },
              { value: 'img2img', label: '图生图（改图）' },
            ]}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row">
          <div className="min-w-0 flex-1">
            <Textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              aria-label="图片提示词"
              placeholder={mode === 'text' ? '例如：一只橘猫坐在窗台上，水彩风格' : '描述要改什么，例如：把背景换成星空'}
              className="resize-none text-base sm:text-[13.5px]"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  run()
                }
              }}
            />
          </div>
          {mode === 'img2img' && (
            <div className="w-full sm:w-44 sm:shrink-0">
              <ImagePicker
                value={source}
                onChange={setSource}
                label="参考图"
                hint="本地图片会转成 data URL 直传，不经本机以外的地方"
              />
            </div>
          )}
        </div>
        <div className="mt-3 space-y-2.5">
          <WrapOptionGroup
            label="模型"
            value={model}
            onChange={setModel}
            mono
            options={IMAGE_MODELS}
          />
          <div className="flex min-w-0 flex-wrap items-end justify-between gap-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2.5">
              <WrapOptionGroup
                label="尺寸"
                value={size}
                onChange={setSize}
                options={SIZES.map((s) => ({ value: s, label: s }))}
              />
              <WrapOptionGroup
                label="画质"
                value={quality}
                onChange={setQuality}
                options={QUALITIES}
              />
            </div>
            <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
              {busy && <Badge tone="warning">生成中，约 10–15 秒</Badge>}
              <Button onClick={run} disabled={busy || prompt.trim() === ''}>
                {busy ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Sparkles strokeWidth={1.75} />}
                {mode === 'text' ? '生成图片' : '生成改图'}
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className="p-3.5 sm:p-5">
        {error && (
          <Empty icon={<AlertTriangle strokeWidth={1.75} />} title="生成失败">
            <span className="block font-mono text-[11.5px] break-all">{error.message}</span>
          </Empty>
        )}
        {!busy && !error && !data && (
          <Empty icon={<Sparkles strokeWidth={1.75} />} title="还没有生成记录">
            <span className="block">输入提示词后按 Enter 或点按钮。图生图需要先选一张参考图。</span>
          </Empty>
        )}
        {data && (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {data.data.map((img, i) => {
                const imgUrl = img.url ?? (img.b64_json ? `data:image/png;base64,${img.b64_json}` : '')
                return (
                  <div key={`${imgUrl}-${i}`} className="group ring-foreground/10 relative min-w-0 overflow-hidden rounded-xl ring-1">
                    {/* 预览走带鉴权的同源代理（取 blob），直链跨域 COS 带 Referer 会被防盗链拦掉 */}
                    <ImagePreview url={imgUrl} index={i} />
                    <div className="absolute inset-x-0 bottom-0 flex flex-wrap items-center gap-1.5 bg-gradient-to-t from-black/70 to-transparent p-2 opacity-100 transition-opacity sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100">
                      <MediaActions url={imgUrl} filename={`generated-${Date.now()}-${i + 1}.png`} />
                    </div>
                  </div>
                )
              })}
            </div>
            <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 font-sans text-xs tabular-nums">
              <span>共 {data.data.length} 张</span>
              {data.usage?.credit !== undefined && <span>消耗 {data.usage.credit} 积分</span>}
              <span className="text-warning inline-flex items-center gap-1">
                <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.75} />
                直链约 24 小时后失效，需要请立即下载
              </span>
            </div>
          </div>
        )}
      </div>
    </Card>
  )
}

// 同一任务串行查询，切换标签或任务时同时取消在途请求和下一次调度；页面切至后台时暂停高频轮询。
function useMediaPolling<T>(
  check: (id: string, signal: AbortSignal) => Promise<T>,
  interval: number,
  onResult: (task: T) => boolean,
) {
  const [id, poll] = useState<string | null>(null)
  const finished = useEffectEvent(onResult)
  useEffect(() => {
    if (id === null) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    let retrying = false
    let inFlight = false
    const schedule = () => {
      if (signal.aborted || document.visibilityState === 'hidden') return
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(() => void tick(), interval)
    }
    const tick = async () => {
      if (signal.aborted || inFlight || document.visibilityState === 'hidden') return
      inFlight = true
      let task: T
      try {
        task = await check(id, signal)
      } catch (error) {
        inFlight = false
        if (signal.aborted) return
        if (!retrying) toast.error('查询任务进度失败，将自动重试', { description: String(error) })
        retrying = true
        schedule()
        return
      }
      inFlight = false
      if (signal.aborted) return
      retrying = false
      if (finished(task)) poll(null)
      else schedule()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (timer !== undefined) {
          window.clearTimeout(timer)
          timer = undefined
        }
      } else {
        void tick()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    void tick()
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      controller.abort()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [id, check, interval])
  return { polling: id !== null, poll }
}

function VideoTab() {
  const submit = useSubmitVideo()
  const [prompt, setPrompt] = useState('')
  const [seconds, setSeconds] = useState<number>(4)
  const [aspect, setAspect] = useState<string>(ASPECTS[0])
  const [model, setModel] = useState<string>('')
  const [source, setSource] = useState('')
  const [task, setTask] = useState<VideoTask | null>(null)
  const { polling, poll } = useMediaPolling(checkVideoTask, 8000, (next) => {
    setTask(next)
    if (next.status === 'completed') toast.success('视频生成完成')
    else if (next.status === 'failed') toast.error('生成失败', { description: next.error?.message ?? '上游未给原因' })
    else return false
    return true
  })

  const run = () => {
    if (prompt.trim() === '') return
    setTask(null)
    submit.mutate(
      {
        prompt: prompt.trim(),
        seconds,
        aspect_ratio: aspect,
        ...(model === '' ? {} : { model }),
        ...(source === '' ? {} : { image: source }),
      },
      {
        onSuccess: (submitted) => {
          toast.success('已提交，正在生成', { description: '通常 60–120 秒' })
          poll(submitted.id)
        },
      },
    )
  }

  const statusTone = (s: string) =>
    s === 'completed' ? 'success' : s === 'failed' ? 'danger' : 'warning'

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="border-b px-3.5 py-3.5 sm:px-5 sm:py-4">
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row">
          <div className="min-w-0 flex-1">
            <Textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              aria-label="视频提示词"
              placeholder="例如：一只橘色小猫在草地上奔跑，镜头平稳跟随，画面明亮温暖"
              className="resize-none text-base sm:text-[13.5px]"
            />
          </div>
          <div className="w-full sm:w-44 sm:shrink-0">
            <ImagePicker
              value={source}
              onChange={setSource}
              label="首帧（可选）"
              hint="选图即「图生视频」；不选就是文生视频"
            />
          </div>
        </div>
        <div className="mt-3 space-y-2.5">
          <WrapOptionGroup
            label="模型"
            value={model}
            onChange={setModel}
            mono
            options={VIDEO_MODELS}
          />
          <div className="flex min-w-0 flex-wrap items-end justify-between gap-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2.5">
              <WrapOptionGroup
                label="时长"
                value={String(seconds)}
                onChange={(v) => setSeconds(Number(v))}
                options={SECONDS.map((s) => ({ value: String(s), label: `${s}s` }))}
              />
              <WrapOptionGroup
                label="比例"
                value={aspect}
                onChange={setAspect}
                options={ASPECTS.map((a) => ({ value: a, label: a }))}
              />
            </div>
            <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
              {polling && <Badge tone="warning">生成中，约 1–2 分钟</Badge>}
              <Button onClick={run} disabled={submit.isPending || polling || prompt.trim() === ''}>
                {submit.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Film strokeWidth={1.75} />}
                生成视频
              </Button>
            </div>
          </div>
        </div>
        <div className="text-muted-foreground mt-2.5 flex min-w-0 items-start gap-1.5 text-xs leading-relaxed">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0 break-words">
            成功出片约 <b className="font-sans tabular-nums">29 积分</b>；涉政 / 真实领导人 / 敏感事件等题材会被上游风控拒绝（会明确报原因），<b>失败不扣积分</b>。普通题材（动物、静物、风景）不受影响。
          </span>
        </div>
      </div>

      <div className="p-3.5 sm:p-5">
        {!task && !polling && (
          <Empty icon={<Film strokeWidth={1.75} />} title="还没有生成记录">
            <span className="block">提交后会在这里显示进度，通常 60–120 秒出片。</span>
          </Empty>
        )}
        {task && (
          <div className="min-w-0 space-y-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2 font-sans tabular-nums">
              <Badge tone={statusTone(task.status)}>{task.status}</Badge>
              {task.seconds !== undefined && <span className="text-muted-foreground text-xs">{task.seconds} 秒</span>}
              {task.usage?.credit !== undefined && <span className="text-muted-foreground text-xs">消耗 {task.usage.credit} 积分</span>}
              <code className="text-muted-foreground max-w-full min-w-0 truncate font-mono text-[11px] sm:ml-auto" title={task.id}>{task.id}</code>
            </div>

            {task.status === 'failed' && (
              <div className="border-destructive/30 bg-destructive/5 rounded-lg border px-4 py-3 text-[13px] break-words [overflow-wrap:anywhere]">
                <div className="mb-1 font-medium">生成失败</div>
                <div className="text-muted-foreground">{task.error?.message ?? '上游未给原因'}</div>
              </div>
            )}

            {task.status === 'completed' && (task.data ?? []).map((v) => (
              <div key={v.url} className="min-w-0 space-y-2">
                {/* 同图片：跨域直链在 <video> 里同样加载不出，且 <video> 不会带鉴权头 */}
                <VideoPreview url={v.url} />
                <div className="flex flex-wrap items-center gap-2">
                  <MediaActions url={v.url} filename={`video-${Date.now()}.mp4`} />
                  <span className="text-warning text-xs">直链约 12 小时后失效，需要请立即下载</span>
                </div>
              </div>
            ))}

            {polling && (
              <div className="text-muted-foreground flex items-center gap-2 text-[13px]">
                <Loader2 className="size-4 shrink-0 animate-spin" strokeWidth={1.75} /> 正在生成，页面会自动刷新状态…
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  )
}

function ThreeDTab() {
  const submit = useSubmitThreeD()
  const [mode, setMode] = useState<'text' | 'image'>('text')
  const [prompt, setPrompt] = useState('')
  const [source, setSource] = useState('')
  const [model, setModel] = useState<string>('3.1')
  const [format, setFormat] = useState<string>('GLB')
  const [enablePbr, setEnablePbr] = useState(true)
  const [task, setTask] = useState<ThreeDTask | null>(null)
  const updateTask = (next: ThreeDTask) => {
    setTask(next)
    if (next.status === 'DONE') toast.success('3D 模型生成完成')
    else if (next.status === 'FAIL') toast.error('3D 生成失败', { description: next.error?.message ?? '上游未给原因' })
    else return false
    return true
  }
  const { polling, poll } = useMediaPolling(checkThreeDTask, 6000, updateTask)
  const canSubmit = mode === 'text' ? prompt.trim() !== '' : source !== ''

  const run = () => {
    if (!canSubmit) return
    setTask(null)
    const payload =
      mode === 'text'
        ? {
            prompt: prompt.trim(),
            model,
            result_format: format,
            enable_pbr: enablePbr,
          }
        : {
            image_base64: source,
            model,
            result_format: format,
            enable_pbr: enablePbr,
          }
    submit.mutate(payload, {
      onSuccess: (submitted) => {
        if (updateTask(submitted)) return
        const jobId = submitted.job_id || submitted.id
        if (!jobId) {
          toast.error('3D 任务未返回任务 ID')
          return
        }
        toast.success('3D 任务已提交', { description: '通常 1–3 分钟完成建模与贴图' })
        poll(jobId)
      },
    })
  }

  const statusTone = (s: string) =>
    s === 'DONE' ? 'success' : s === 'FAIL' ? 'danger' : 'warning'

  const files =
    task?.result_files && task.result_files.length > 0
      ? task.result_files.filter((f) => typeof f.Url === 'string' && f.Url !== '')
      : task?.result_url
        ? [{ Type: format, Url: task.result_url }]
        : []

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="border-b px-3.5 py-3.5 sm:px-5 sm:py-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Box className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
            <Segmented
              value={mode}
              onChange={(v) => setMode(v as 'text' | 'image')}
              options={[
                { value: 'text', label: '文生 3D' },
                { value: 'image', label: '图生 3D' },
              ]}
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground text-xs">PBR 材质</span>
            <Switch label="PBR 材质贴图" checked={enablePbr} onCheckedChange={setEnablePbr} />
          </div>
        </div>

        {mode === 'text' ? (
          <Textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={3}
            aria-label="3D 模型提示词"
            placeholder="例如：一把带有金属铆钉与木质纹理的复古蒸汽朋克单手剑，精细PBR材质"
            className="resize-none text-base sm:text-[13.5px]"
          />
        ) : (
          <div className="max-w-sm">
            <ImagePicker
              value={source}
              onChange={setSource}
              maxBytes={6 * 1024 * 1024}
              label="主体参考图（必填，≤6MB）"
              hint="建议选择背景干净、主体完整的单物体图片，本地读取为 base64 直传"
            />
          </div>
        )}

        <div className="mt-3 flex min-w-0 flex-wrap items-end justify-between gap-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2.5">
            <WrapOptionGroup
              label="版本"
              value={model}
              onChange={setModel}
              options={THREE_D_MODELS}
            />
            <WrapOptionGroup
              label="格式"
              value={format}
              onChange={setFormat}
              options={THREE_D_FORMATS.map((f) => ({ value: f, label: f }))}
            />
          </div>
          <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
            {polling && <Badge tone="warning">建模中，约 1–3 分钟</Badge>}
            <Button onClick={run} disabled={submit.isPending || polling || !canSubmit}>
              {submit.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Box strokeWidth={1.75} />}
              生成 3D 模型
            </Button>
          </div>
        </div>
        <div className="text-muted-foreground mt-2.5 flex min-w-0 items-start gap-1.5 text-xs leading-relaxed">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0 break-words">
            混元 3D Pro 自动签发临时云凭证并绑定原提交账号轮询（需 OAuth 登录账号，静态 <code className="font-mono">ck_</code> 密钥不支持签发）。
          </span>
        </div>
      </div>

      <div className="p-3.5 sm:p-5">
        {!task && !polling && (
          <Empty icon={<Box strokeWidth={1.75} />} title="还没有 3D 生成记录">
            <span className="block">支持导出 GLB、OBJ、FBX、STL、USDZ 五种网格格式，提交后自动轮询进度。</span>
          </Empty>
        )}
        {task && (
          <div className="min-w-0 space-y-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2 font-sans tabular-nums">
              <Badge tone={statusTone(task.status)}>{task.status}</Badge>
              {task.model && <span className="text-muted-foreground text-xs">模型 {task.model}</span>}
              {task.usage?.credit !== undefined && (
                <span className="text-muted-foreground text-xs">消耗 {task.usage.credit} 积分</span>
              )}
              <code
                className="text-muted-foreground max-w-full min-w-0 truncate font-mono text-[11px] sm:ml-auto"
                title={task.job_id || task.id}
              >
                {task.job_id || task.id}
              </code>
            </div>

            {task.status === 'FAIL' && (
              <div className="border-destructive/30 bg-destructive/5 rounded-lg border px-4 py-3 text-[13px] break-words [overflow-wrap:anywhere]">
                <div className="mb-1 font-medium">3D 生成失败</div>
                <div className="text-muted-foreground">{task.error?.message ?? '上游未返回详细原因'}</div>
              </div>
            )}

            {task.status === 'DONE' && files.length > 0 && (
              <div className="grid gap-3 sm:grid-cols-2">
                {files.map((file, idx) => {
                  const ext = (file.Type || format || 'glb').toLowerCase()
                  const fileUrl = file.Url ?? ''
                  return (
                    <div key={`${fileUrl}-${idx}`} className="min-w-0 rounded-xl border p-3.5">
                      {file.PreviewImageUrl && (
                        <div className="bg-muted/30 mb-3 overflow-hidden rounded-lg">
                          <AuthedImage
                            url={file.PreviewImageUrl}
                            alt={`3D 预览 ${idx + 1}`}
                            className="aspect-video w-full object-contain"
                          />
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Box className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                          <span className="text-[13px] font-medium uppercase">{ext} 模型文件</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <MediaActions url={fileUrl} filename={`hunyuan3d-${Date.now()}-${idx + 1}.${ext}`} />
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {task.status === 'DONE' && (
              <div className="text-warning flex items-center gap-1.5 text-xs">
                <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.75} />
                <span>3D 产物为腾讯云 COS 签名直链（约 24 小时有效），请及时下载保存</span>
              </div>
            )}

            {polling && (
              <div className="text-muted-foreground flex items-center gap-2 text-[13px]">
                <Loader2 className="size-4 animate-spin" strokeWidth={1.75} /> 正在构建三维网格与材质贴图，页面会自动刷新状态…
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  )
}

const TTS_DEFAULT_VOICE_ID = 'f191_female_cn_tts2.5_flash'
const ASR_MAX_FILE_BYTES = 3 * 1024 * 1024

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function AudioTab() {
  const tts = useSynthesizeSpeech()
  const asr = useTranscribeAudio()
  const [mode, setMode] = useState<'tts' | 'asr'>('tts')

  // TTS 状态
  const [ttsText, setTtsText] = useState('')
  const [voiceMode, setVoiceMode] = useState<'default' | 'custom'>('default')
  const [customVoice, setCustomVoice] = useState('')
  const [ttsFormat, setTtsFormat] = useState<'wav' | 'pcm'>('wav')
  const [speechOut, setSpeechOut] = useState<(SpeechSynthesisOutput & { url: string }) | null>(null)

  // ASR 状态
  const [asrFile, setAsrFile] = useState<File | null>(null)
  const [asrFormat, setAsrFormat] = useState<'json' | 'text'>('json')
  const [asrText, setAsrText] = useState<string | null>(null)
  const [copied, setCopied] = useCopyFeedback(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    return () => {
      if (speechOut?.url) URL.revokeObjectURL(speechOut.url)
    }
  }, [speechOut])

  const effectiveVoice =
    voiceMode === 'custom' && customVoice.trim() !== '' ? customVoice.trim() : TTS_DEFAULT_VOICE_ID

  const runTts = () => {
    const trimmed = ttsText.trim()
    if (trimmed === '') return
    tts.mutate(
      { input: trimmed, voice: effectiveVoice, response_format: ttsFormat },
      {
        onSuccess: (out) => {
          setSpeechOut({ ...out, url: URL.createObjectURL(out.blob) })
          toast.success('语音合成完成')
        },
      },
    )
  }

  const downloadSpeech = () => {
    if (!speechOut) return
    const a = document.createElement('a')
    a.href = speechOut.url
    a.download = `speech-${Date.now()}.${speechOut.format}`
    a.click()
    toast.success('已开始下载音频')
  }

  const pickAudioFile = (file: File | undefined) => {
    if (!file) return
    if (file.size > ASR_MAX_FILE_BYTES) {
      toast.error('音频文件过大', { description: '上游硬性限制单文件不超过 3 MB，请裁剪或压缩后重试。' })
      return
    }
    if (file.size === 0) {
      toast.error('音频文件为空')
      return
    }
    setAsrFile(file)
    setAsrText(null)
  }

  const runAsr = async () => {
    if (!asrFile) return
    let res: { text: string }
    try {
      res = await asr.mutateAsync({ file: asrFile, responseFormat: asrFormat })
    } catch {
      return
    }
    setAsrText(res.text)
    toast.success('语音转写完成')
  }

  const copyTranscript = async () => {
    if (!asrText) return
    try {
      await navigator.clipboard.writeText(asrText)
      setCopied(true)
      toast.success('已复制识别结果')
    } catch {
      toast.error('复制失败，请手动选中复制')
    }
  }

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="border-b px-3.5 py-3.5 sm:px-5 sm:py-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {mode === 'tts' ? (
            <Volume2 className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
          ) : (
            <Mic className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
          )}
          <Segmented
            value={mode}
            onChange={(v) => setMode(v as 'tts' | 'asr')}
            className="h-auto max-w-full flex-wrap gap-0.5 sm:h-9 sm:flex-nowrap"
            options={[
              { value: 'tts', label: '文字转语音（TTS）' },
              { value: 'asr', label: '语音转文字（ASR）' },
            ]}
          />
        </div>

        {mode === 'tts' ? (
          <div className="min-w-0 space-y-3">
            <Textarea
              value={ttsText}
              onChange={(e) => setTtsText(e.target.value)}
              rows={3}
              aria-label="待合成语音的文字"
              placeholder="输入要合成语音的文字，例如：你好，欢迎体验混元语音合成服务。"
              className="resize-none text-base sm:text-[13.5px]"
            />
            <div className="flex min-w-0 flex-wrap items-end justify-between gap-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2.5">
                <WrapOptionGroup
                  label="音色"
                  value={voiceMode}
                  onChange={(v) => setVoiceMode(v as 'default' | 'custom')}
                  options={[
                    { value: 'default', label: '标准女声', tag: '默认' },
                    { value: 'custom', label: '自定义音色 ID' },
                  ]}
                />
                <WrapOptionGroup
                  label="格式"
                  value={ttsFormat}
                  onChange={(v) => setTtsFormat(v as 'wav' | 'pcm')}
                  options={[
                    { value: 'wav', label: 'WAV' },
                    { value: 'pcm', label: 'PCM' },
                  ]}
                />
              </div>
              <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
                {tts.isPending && <Badge tone="warning">合成中…</Badge>}
                <Button onClick={runTts} disabled={tts.isPending || ttsText.trim() === ''}>
                  {tts.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Volume2 strokeWidth={1.75} />}
                  生成语音
                </Button>
              </div>
            </div>
            {voiceMode === 'custom' ? (
              <div className="w-full sm:max-w-md">
                <Input
                  value={customVoice}
                  onChange={(e) => setCustomVoice(e.target.value)}
                  aria-label="自定义音色 ID"
                  placeholder={`输入上游音色 ID（留空回退 ${TTS_DEFAULT_VOICE_ID}）`}
                  className="h-9 font-mono text-base sm:text-[12.5px]"
                />
              </div>
            ) : (
              <div className="text-muted-foreground text-xs leading-snug">
                当前音色模型：
                <code className="inline-block max-w-full rounded bg-black/[0.05] px-1.5 py-0.5 align-baseline font-mono text-[11.5px] break-words dark:bg-white/[0.08]">
                  {TTS_DEFAULT_VOICE_ID}
                </code>
              </div>
            )}
            <div className="text-muted-foreground flex min-w-0 items-start gap-1.5 text-xs leading-relaxed">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 break-words">
                输出采样率 <span className="font-sans tabular-nums">24,000 Hz</span> · 单声道 · <span className="font-sans tabular-nums">16-bit</span>；在线试听建议选 WAV（裸 PCM 无容器头，仅供底层音频管线使用）。
              </span>
            </div>
          </div>
        ) : (
          <div className="min-w-0 space-y-3">
            <div className="rounded-lg border border-dashed p-3.5">
              {asrFile === null ? (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="hover:bg-accent/40 flex w-full cursor-pointer flex-col items-center justify-center gap-1.5 rounded-md py-4 text-center transition-colors"
                >
                  <Upload className="text-muted-foreground size-4" strokeWidth={1.75} />
                  <span className="text-[13px] font-medium">选择本地音频文件上传识别</span>
                  <span className="text-muted-foreground font-sans text-xs tabular-nums">
                    支持 WAV / MP3 / M4A / WebM / OGG 等带容器格式，单文件上限 3 MB
                  </span>
                </button>
              ) : (
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="line-clamp-2 text-[13px] leading-snug font-medium break-words [overflow-wrap:anywhere]" title={asrFile.name}>
                      {asrFile.name}
                    </div>
                    <div className="text-muted-foreground mt-0.5 font-sans text-xs tabular-nums">
                      {fmtBytes(asrFile.size)} · {asrFile.type || 'audio/*'}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
                      更换文件
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label="移除音频文件"
                      onClick={() => {
                        setAsrFile(null)
                        setAsrText(null)
                      }}
                    >
                      <X strokeWidth={1.75} />
                    </Button>
                  </div>
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,.wav,.mp3,.m4a,.webm,.ogg,.flac,.aac"
                className="hidden"
                onChange={(e) => {
                  pickAudioFile(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
            </div>
            <div className="flex min-w-0 flex-wrap items-end justify-between gap-2.5">
              <WrapOptionGroup
                label="返回格式"
                value={asrFormat}
                onChange={(v) => setAsrFormat(v as 'json' | 'text')}
                options={[
                  { value: 'json', label: 'JSON' },
                  { value: 'text', label: '纯文本（text）' },
                ]}
              />
              <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
                {asr.isPending && <Badge tone="warning">识别中…</Badge>}
                <Button onClick={() => void runAsr()} disabled={asr.isPending || asrFile === null}>
                  {asr.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Mic strokeWidth={1.75} />}
                  开始识别
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="p-3.5 sm:p-5">
        {mode === 'tts' ? (
          <>
            {tts.isError && (
              <Empty icon={<AlertTriangle strokeWidth={1.75} />} title="语音合成失败">
                <span className="block font-mono text-[11.5px] break-all">{tts.error.message}</span>
              </Empty>
            )}
            {!tts.isPending && !tts.isError && !speechOut && (
              <Empty icon={<Volume2 strokeWidth={1.75} />} title="还没有合成记录">
                <span className="block">输入文本后点击「生成语音」，支持在线试听与一键下载。</span>
              </Empty>
            )}
            {speechOut && (
              <div className="min-w-0 space-y-3">
                {speechOut.format === 'wav' ? (
                  <audio controls src={speechOut.url} className="w-full max-w-full" />
                ) : (
                  <div className="bg-muted/40 rounded-lg border px-4 py-3 text-xs leading-relaxed">
                    已生成裸 PCM 音频流（浏览器原生播放器需 WAV 容器头才能直接试听，请点击下方按钮下载使用，或切换为 WAV 格式在线试听）。
                  </div>
                )}
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 font-sans text-xs tabular-nums">
                    <span>格式 {speechOut.format.toUpperCase()}</span>
                    <span>大小 {fmtBytes(speechOut.byteLength)}</span>
                    <span className="min-w-0 truncate font-mono" title={effectiveVoice}>
                      音色 {effectiveVoice}
                    </span>
                  </div>
                  <Button size="sm" variant="outline" onClick={downloadSpeech}>
                    <Download strokeWidth={1.75} /> 下载 {speechOut.format.toUpperCase()}
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            {asr.isError && (
              <Empty icon={<AlertTriangle strokeWidth={1.75} />} title="语音识别失败">
                <span className="block font-mono text-[11.5px] break-all">{asr.error.message}</span>
              </Empty>
            )}
            {!asr.isPending && !asr.isError && asrText === null && (
              <Empty icon={<Mic strokeWidth={1.75} />} title="还没有识别记录">
                <span className="block">上传 3 MB 以内的音频文件并点击「开始识别」。</span>
              </Empty>
            )}
            {asrText !== null && (
              <div className="min-w-0 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground font-sans text-xs tabular-nums">
                    识别完成 · 共 {asrText.length} 个字符
                  </span>
                  <Button size="sm" variant="outline" onClick={() => void copyTranscript()} disabled={asrText === ''}>
                    {copied ? <Check strokeWidth={1.75} /> : <Copy strokeWidth={1.75} />}
                    {copied ? '已复制' : '复制结果'}
                  </Button>
                </div>
                <pre className="bg-muted/40 max-h-[50vh] max-w-full min-w-0 overflow-auto rounded-lg p-3.5 text-[13px] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] sm:p-4">
                  {asrText || '（未识别出有效文字）'}
                </pre>
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  )
}

/** 外部 URL 安全协议白名单校验（仅允许 http/https，阻断 javascript:/data: 等伪协议）。 */
function safeExternalHttpUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href
    }
  } catch {
    // 非法 URL 拒绝渲染为外链
  }
  return undefined
}

function SearchTab() {
  const search = useWebSearch()
  const [q, setQ] = useState('')

  const run = () => {
    if (q.trim() === '') return
    search.mutate({ query: q.trim() })
  }

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="flex min-w-0 items-center gap-2 border-b px-3.5 py-3.5 sm:px-5 sm:py-4">
        <Search className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="联网检索关键词"
          placeholder="搜索实时信息，例如：今天的上证指数"
          className="h-9 min-w-0 flex-1 text-base sm:text-[13.5px]"
          onKeyDown={(e) => e.key === 'Enter' && run()}
        />
        <Button onClick={run} disabled={search.isPending || q.trim() === ''}>
          {search.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Search strokeWidth={1.75} />}
          搜索
        </Button>
      </div>

      <div className="p-3.5 sm:p-5">
        {search.isError && (
          <Empty icon={<AlertTriangle strokeWidth={1.75} />} title="搜索失败">
            <span className="block font-mono text-[11.5px] break-all">{search.error.message}</span>
          </Empty>
        )}
        {!search.isPending && !search.isError && !search.data && (
          <Empty icon={<Search strokeWidth={1.75} />} title="还没有搜索">
            <span className="block">结果来自上游官方检索通道，不是模型编的。</span>
          </Empty>
        )}
        {search.data && (
          <div className="min-w-0 space-y-1">
            {search.data.results.length === 0 && <Empty icon={<Search strokeWidth={1.75} />} title="没有结果" />}
            {search.data.results.map((r, idx) => {
              const safeHref = safeExternalHttpUrl(r.url)
              const inner = (
                <>
                  <div className="min-w-0 text-[13.5px] leading-snug font-medium break-words [overflow-wrap:anywhere]">
                    {r.title || r.url}
                  </div>
                  <div className="text-primary mt-0.5 line-clamp-2 text-xs leading-snug break-words [overflow-wrap:anywhere]" title={r.url}>{r.url}</div>
                  <div className="text-muted-foreground mt-1 line-clamp-2 text-xs leading-relaxed break-words">{r.snippet}</div>
                </>
              )
              return safeHref ? (
                <a
                  key={`${r.url}-${idx}`}
                  href={safeHref}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:bg-accent/50 block max-w-full min-w-0 rounded-lg px-3 py-2.5 transition-colors"
                >
                  {inner}
                </a>
              ) : (
                <div key={`${r.url}-${idx}`} className="block max-w-full min-w-0 rounded-lg px-3 py-2.5">
                  {inner}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </Card>
  )
}

function FetchTab() {
  const fetchPage = useWebFetch()
  const [url, setUrl] = useState('')

  const run = () => {
    if (url.trim() === '') return
    fetchPage.mutate({ url: url.trim() })
  }

  const safeTargetUrl = fetchPage.data ? safeExternalHttpUrl(fetchPage.data.url) : undefined

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="flex min-w-0 items-center gap-2 border-b px-3.5 py-3.5 sm:px-5 sm:py-4">
        <ExternalLink className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
        <Input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-label="待抓取的网页地址"
          placeholder="https://…（抓取正文并转成 Markdown）"
          className="h-9 min-w-0 flex-1 text-base sm:text-[13.5px]"
          onKeyDown={(e) => e.key === 'Enter' && run()}
        />
        <Button onClick={run} disabled={fetchPage.isPending || url.trim() === ''}>
          {fetchPage.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Download strokeWidth={1.75} />}
          抓取
        </Button>
      </div>

      <div className="p-3.5 sm:p-5">
        {fetchPage.isError && (
          <Empty icon={<AlertTriangle strokeWidth={1.75} />} title="抓取失败">
            <span className="block font-mono text-[11.5px] break-all">{fetchPage.error.message}</span>
          </Empty>
        )}
        {!fetchPage.isPending && !fetchPage.isError && !fetchPage.data && (
          <Empty icon={<ExternalLink strokeWidth={1.75} />} title="还没有抓取">
            <span className="block">上游已经做完正文提取与清洗，这里拿到的是 Markdown。</span>
          </Empty>
        )}
        {fetchPage.data && (
          <div className="min-w-0">
            <div className="mb-3 flex min-w-0 items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] leading-snug font-medium break-words [overflow-wrap:anywhere]">
                  {fetchPage.data.title || fetchPage.data.url}
                </div>
                {fetchPage.data.title && (
                  <div className="text-muted-foreground mt-0.5 text-xs leading-snug break-words [overflow-wrap:anywhere]" title={fetchPage.data.url}>{fetchPage.data.url}</div>
                )}
              </div>
              {safeTargetUrl && (
                <a
                  href={safeTargetUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="在新窗口打开"
                  className={buttonClass('ghost', 'icon-sm')}
                >
                  <ExternalLink strokeWidth={1.75} />
                </a>
              )}
            </div>
            <pre className="bg-muted/40 max-h-[60vh] max-w-full min-w-0 overflow-auto rounded-lg p-3.5 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] sm:p-4">
              {fetchPage.data.content}
            </pre>
          </div>
        )}
      </div>
    </Card>
  )
}
