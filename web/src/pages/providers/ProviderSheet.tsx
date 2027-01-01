import { AlertTriangle, Boxes, Check, Coins, KeyRound, Loader2, Pin, PinOff, RefreshCw, Search, Shuffle, Users, X } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { PIN_META } from '@/components/PinBadge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import { Input, Switch } from '@/components/ui/input'
import { Empty, ProviderAvatar, Segmented, Skeleton } from '@/components/ui/misc'
import { useSetProviderDisabled } from '@/lib/config'
import { useAccounts, useBatchRefreshBalance, useProviderModels, useProviders, usePins, useSetPin, useToggleProviderModels } from '@/lib/queries'
import { accountStatus, effectiveAvailableCredits, STATUS_META } from '@/lib/status'
import type { Account, PinMode, Provider } from '@/lib/types'
import { cn, fmtInt } from '@/lib/utils'
import { ImportForm } from './AddAccountDialog'
import { LoginFlow, loginKindLabel } from './LoginFlow'
import { AccountsTable, providerBalanceHint } from './ProvidersPage'
import { DeviceTokenSection } from './DeviceTokenSection'
import { ZcodeClaimSection } from './ZcodeClaimSection'

const CAPS: {
  key: 'login' | 'balance' | 'checkin' | 'listModels'
  label: string
  reason?: 'loginBlockedReason' | 'balanceBlockedReason' | 'checkinBlockedReason'
}[] = [
  { key: 'login', label: '面板登录', reason: 'loginBlockedReason' },
  { key: 'balance', label: '查余额', reason: 'balanceBlockedReason' },
  { key: 'checkin', label: '每日签到', reason: 'checkinBlockedReason' },
  { key: 'listModels', label: '拉取模型' },
]

export type SheetTab = 'accounts' | 'models' | 'add'

/** 将说明文案中的内联 `**强调**` 与 `` `代码` `` 安全渲染为纯 React 语义标签（零 innerHTML）。 */
function renderInlineReason(text: string): ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="text-foreground font-medium">
          {part.slice(2, -2)}
        </strong>
      )
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={idx} className="bg-muted text-foreground rounded px-1 py-0.5 font-mono text-[11.5px] break-all">
          {part.slice(1, -1)}
        </code>
      )
    }
    return <span key={idx}>{part}</span>
  })
}

export function ProviderSheet({
  provider,
  accounts,
  initialTab = 'accounts',
  onClose,
}: {
  provider: Provider
  accounts: Account[]
  initialTab?: SheetTab
  onClose: () => void
}) {
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()} title={provider.name}>
      {/* key：换供应商时重置 Tab 等内部状态 */}
      <SheetBody key={provider.id + initialTab} provider={provider} accounts={accounts} initialTab={initialTab} />
    </Sheet>
  )
}

function SheetBody({ provider, accounts, initialTab }: { provider: Provider; accounts: Account[]; initialTab: SheetTab }) {
  const [tab, setTab] = useState<SheetTab>(initialTab)
  const providers = useProviders()
  const setDisabled = useSetProviderDisabled()
  const batchBalance = useBatchRefreshBalance()
  const disabled = providers.data?.disabled?.includes(provider.id) ?? false
  const ok = accounts.filter((a) => accountStatus(a) === 'ok').length
  const now = Date.now()
  const credits = accounts.reduce((s, a) => s + effectiveAvailableCredits(a, now), 0)
  const activeAccounts = accounts.filter((a) => !a.disabled)
  const canBalance = provider.capabilities.balance
  const balanceHint = providerBalanceHint(provider)
  const reasons = CAPS.filter((c) => c.reason && provider.capabilities[c.reason]).map((c) => ({
    label: c.label,
    enabled: Boolean(provider.capabilities[c.key]),
    text: provider.capabilities[c.reason!]!,
  }))

  return (
    <>
      <div className="min-w-0 border-b px-4 pt-6 pb-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-3 pr-8">
          <ProviderAvatar id={provider.id} name={provider.name} />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2 text-base font-semibold">
              <span className="min-w-0 truncate" title={provider.name}>{provider.name}</span>
              {disabled && (
                <Badge tone="danger" className="shrink-0">
                  已停用
                </Badge>
              )}
            </div>
            <div className="text-muted-foreground truncate font-mono text-xs" title={provider.id}>{provider.id}</div>
          </div>
          <label className="text-muted-foreground flex shrink-0 cursor-pointer items-center gap-2 text-[12.5px]">
            <span className="hidden sm:inline">{disabled ? '已停用' : '已启用'}</span>
            <Switch
              label="启用该供应商"
              checked={!disabled}
              disabled={!providers.data || setDisabled.isPending}
              onCheckedChange={(on) =>
                providers.data &&
                setDisabled.mutate({
                  id: provider.id,
                  name: provider.name,
                  disabled: !on,
                  current: {
                    order: providers.data.order ?? [],
                    disabled: providers.data.disabled ?? [],
                  },
                })
              }
            />
          </label>
        </div>
        {disabled && (
          <div className="bg-danger/8 text-danger mt-3 rounded-md px-3 py-2 text-[12.5px] leading-relaxed break-words">
            停用中：它的模型不会出现在 /v1/models，请求也不会路由过来。账号与凭据都保留，随时可以重新启用。
          </div>
        )}
        <div className="mt-3.5 flex flex-wrap gap-1.5">
          {CAPS.map((c) =>
            provider.capabilities[c.key] ? (
              <Badge key={c.key} tone="success">
                <Check className="size-3.5" strokeWidth={1.75} /> {c.key === 'login' ? loginKindLabel(provider.id) : c.label}
              </Badge>
            ) : (
              <Badge key={c.key} tone="neutral" className="line-through decoration-1">
                <X className="size-3.5" strokeWidth={1.75} /> {c.label}
              </Badge>
            ),
          )}
        </div>
        <div className="mt-4 grid grid-cols-3 divide-x rounded-lg border">
          <div className="min-w-0 px-3 py-2.5 sm:px-4">
            <div className="text-muted-foreground truncate text-xs">账号</div>
            <div className="mt-0.5 truncate font-sans text-lg font-semibold tracking-tight tabular-nums">{fmtInt(accounts.length)}</div>
          </div>
          <div className="min-w-0 px-3 py-2.5 sm:px-4">
            <div className="text-muted-foreground truncate text-xs">可用</div>
            <div className="mt-0.5 truncate font-sans text-lg font-semibold tracking-tight tabular-nums">{fmtInt(ok)}</div>
          </div>
          <div className="min-w-0 px-3 py-2.5 sm:px-4" title={balanceHint}>
            <div className="text-muted-foreground truncate text-xs">积分合计</div>
            <div className={cn('mt-0.5 truncate font-sans text-lg font-semibold tracking-tight tabular-nums', (!canBalance || credits <= 0) && 'text-muted-foreground')}>
              {canBalance ? fmtInt(credits) : '—'}
            </div>
            {!canBalance ? (
              <div className="text-muted-foreground truncate text-[10.5px]">不支持查余额</div>
            ) : accounts.length > 0 && credits <= 0 ? (
              <div className="text-muted-foreground truncate text-[10.5px]">无额度或未刷新</div>
            ) : null}
          </div>
        </div>
        <Segmented<SheetTab>
          value={tab}
          onChange={setTab}
          className="mt-4 w-full [&_button]:min-w-0 [&_button]:flex-1 [&_button]:px-2"
          options={[
            {
              value: 'accounts',
              label: <TabLabel icon={Users} text={`账号 ${accounts.length}`} />,
            },
            { value: 'models', label: <TabLabel icon={Boxes} text="模型" /> },
            {
              value: 'add',
              label: <TabLabel icon={KeyRound} text="添加账号" />,
            },
          ]}
        />
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto">
        {tab === 'accounts' && (
          <>
            <PinSection provider={provider} accounts={accounts} />
            {provider.id === 'buddy' && <DeviceTokenSection />}
            {provider.id === 'zcode' && accounts.length > 0 && <ZcodeClaimSection accounts={accounts} />}
            {reasons.length > 0 && (
              <div className="space-y-2 px-4 pt-5 sm:px-6">
                {reasons.map((r) => (
                  <div
                    key={r.label}
                    className="bg-muted/60 text-muted-foreground rounded-lg px-3.5 py-2.5 text-[12.5px] leading-relaxed break-words [overflow-wrap:anywhere]"
                  >
                    <span className="text-foreground font-medium">
                      {r.enabled ? `「${r.label}」说明：` : `为什么没有「${r.label}」：`}
                    </span>
                    {renderInlineReason(r.text)}
                  </div>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-5 pb-3 sm:px-6">
              <div className="flex items-center gap-2 text-[13px] font-medium">
                <Coins className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} /> 账号列表
              </div>
              {canBalance && activeAccounts.length > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={batchBalance.isPending}
                  onClick={() => batchBalance.mutate(activeAccounts)}
                  title="从上游同步该供应商下启用账号的最新余额"
                >
                  <RefreshCw className={cn('size-3.5', batchBalance.isPending && 'animate-spin')} strokeWidth={1.75} />
                  {batchBalance.isPending ? '刷新中…' : '刷新余额'}
                </Button>
              )}
            </div>
            {accounts.length ? (
              <AccountsTable rows={accounts} compact />
            ) : (
              <Empty icon={<Users strokeWidth={1.75} />} title="还没有账号">
                <Button size="sm" variant="outline" className="mt-1" onClick={() => setTab('add')}>
                  添加第一个账号
                </Button>
              </Empty>
            )}
          </>
        )}
        {tab === 'models' && <ModelsTab provider={provider} hasAccounts={accounts.length > 0} />}
        {tab === 'add' && (
          <div className="min-w-0 space-y-6 px-4 py-5 sm:px-6">
            {provider.capabilities.login ? (
              <section className="min-w-0">
                <h3 className="mb-3 text-[13px] font-medium">{loginKindLabel(provider.id)}</h3>
                <LoginFlow provider={provider} />
              </section>
            ) : (
              provider.capabilities.loginBlockedReason && (
                <div className="bg-muted/60 text-muted-foreground rounded-lg px-3.5 py-2.5 text-[12.5px] leading-relaxed break-words [overflow-wrap:anywhere]">
                  <span className="text-foreground font-medium">不支持面板登录：</span>
                  {renderInlineReason(provider.capabilities.loginBlockedReason)}
                </div>
              )
            )}
            <section className="min-w-0">
              <h3 className="mb-3 text-[13px] font-medium">{provider.capabilities.login ? '或者：导入凭据 / 令牌' : '导入凭据 / 令牌'}</h3>
              <ImportForm provider={provider.id} onDone={() => setTab('accounts')} />
            </section>
          </div>
        )}
      </div>
    </>
  )
}

function TabLabel({ icon: Icon, text }: { icon: typeof Users; text: string }) {
  return (
    <span className="flex items-center justify-center gap-1.5 font-sans whitespace-nowrap tabular-nums">
      <Icon className="size-3.5 shrink-0" strokeWidth={1.75} /> {text}
    </span>
  )
}

/** 该家的模型目录与开关：关掉的模型不出现在 /v1/models，也不会被路由。 */
function ModelsTab({ provider, hasAccounts }: { provider: Provider; hasAccounts: boolean }) {
  const q = useProviderModels(provider.id)
  const toggle = useToggleProviderModels()
  const [kw, setKw] = useState('')
  const models = useMemo(() => q.data?.models ?? [], [q.data])
  const rows = models.filter((m) => !kw || `${m.id} ${m.name ?? ''}`.toLowerCase().includes(kw.toLowerCase()))
  const off = models.filter((m) => m.disabled).length
  const pending = toggle.isPending ? toggle.variables : undefined

  if (q.isLoading)
    return (
      <div className="space-y-2 px-4 py-5 sm:px-6">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-9" />
        ))}
      </div>
    )
  if (q.isError)
    return (
      <Empty icon={<AlertTriangle strokeWidth={1.75} />} title="模型目录拉取失败">
        <span className="block">{hasAccounts ? '上游暂时不可达，或账号凭据已失效。' : '这家还没有账号，无法拉取模型目录。'}</span>
        {q.error.message !== '模型目录拉取失败' && (
          <span className="text-muted-foreground/80 mt-1 block font-mono text-[11.5px] break-words [overflow-wrap:anywhere]">
            {q.error.message}
          </span>
        )}
        <Button size="sm" variant="outline" className="mt-3" onClick={() => q.refetch()}>
          重试
        </Button>
      </Empty>
    )
  if (!models.length)
    return (
      <Empty icon={<Boxes strokeWidth={1.75} />} title="没有模型">
        {q.data?.note}
      </Empty>
    )

  return (
    <div className="min-w-0 px-4 py-5 sm:px-6">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 basis-full sm:flex-1">
          <Search className="text-muted-foreground absolute top-1/2 left-2.5 size-4 -translate-y-1/2" strokeWidth={1.75} />
          <Input value={kw} onChange={(e) => setKw(e.target.value)} aria-label="搜索模型" placeholder="搜索模型" className="h-8 pl-8 text-[16px] sm:text-[13px]" />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!off || toggle.isPending}
            onClick={() =>
              toggle.mutate({
                provider: provider.id,
                models: models.filter((m) => m.disabled).map((m) => m.id),
                enabled: true,
              })
            }
          >
            全部开启
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={off === models.length || toggle.isPending}
            onClick={() =>
              toggle.mutate({
                provider: provider.id,
                models: models.filter((m) => !m.disabled).map((m) => m.id),
                enabled: false,
              })
            }
          >
            全部关闭
          </Button>
        </div>
      </div>
      <div className="text-muted-foreground mb-2 font-sans text-xs leading-relaxed tabular-nums break-words">
        共 {models.length} 个，已关闭 {off} 个。关掉的模型不会出现在 /v1/models，也不会被路由。
      </div>
      <div className="divide-y rounded-lg border">
        {rows.map((m) => {
          const busy = pending?.models.length === 1 && pending.models[0] === m.id
          const on = busy ? pending.enabled : !m.disabled
          return (
            <div key={m.id} className={cn('flex min-w-0 items-center gap-3 px-3.5 py-2.5', !on && 'opacity-60')}>
              <div className="min-w-0 flex-1">
                <div className="min-w-0 truncate font-mono text-[12.5px] leading-snug" title={m.id}>{m.id}</div>
                {m.name && m.name !== m.id && (
                  <div className="text-muted-foreground mt-0.5 text-xs leading-snug break-words">{m.name}</div>
                )}
              </div>
              {busy && <Loader2 className="text-muted-foreground size-3.5 shrink-0 animate-spin" strokeWidth={1.75} />}
              <Switch
                label={`启用 ${m.id}`}
                checked={on}
                disabled={toggle.isPending}
                onCheckedChange={(v) =>
                  toggle.mutate({
                    provider: provider.id,
                    models: [m.id],
                    enabled: v,
                  })
                }
              />
            </div>
          )
        })}
        {!rows.length && <div className="text-muted-foreground px-3.5 py-6 text-center text-[13px]">没有匹配的模型</div>}
      </div>
    </div>
  )
}

/** 选号方式：自动 / 指定某个账号（只用它 · 优先用它），支持孤儿 pin 兜底清理。 */
function PinSection({ provider, accounts }: { provider: Provider; accounts: Account[] }) {
  const accountsQuery = useAccounts()
  const pins = usePins()
  const setPin = useSetPin()
  const pin =
    pins.data?.find((p) => p.provider === provider.id && accounts.some((a) => a.uid === p.uid && a.realm === p.realm)) ??
    pins.data?.find((p) => p.provider === provider.id)
  const account = pin && accounts.find((a) => a.uid === pin.uid && a.realm === pin.realm)
  const status = account ? accountStatus(account) : undefined

  if (!pin || (!account && !accountsQuery.isSuccess)) {
    return (
      <div className="px-4 pt-5 sm:px-6">
        <div className="flex items-start gap-3 rounded-lg border px-4 py-3">
          <Shuffle className="text-muted-foreground mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
          <div className="min-w-0 text-[13px]">
            <div className="font-medium">自动选号</div>
            <div className="text-muted-foreground mt-0.5 text-[12.5px] leading-relaxed break-words">
              按健康度、积分和轮询在账号间分配。想固定用某个号，在下方账号行的「⋯」菜单里选「只用 / 优先用这个账号」。
            </div>
          </div>
        </div>
      </div>
    )
  }

  const clearOrphan = () =>
    setPin.mutate({
      account: { uid: '', realm: pin.realm, provider: provider.id, nickname: pin.nickname || pin.uid },
      mode: null,
      providerName: provider.name,
    })

  if (!account) {
    return (
      <div className="px-4 pt-5 sm:px-6">
        <div className="border-warning/30 bg-warning/10 rounded-lg border px-4 py-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium">
              <AlertTriangle className="text-warning size-4 shrink-0" strokeWidth={1.75} />
              <span className="truncate">检测到已失效的指定账号（孤儿 Pin）</span>
            </div>
            <Button variant="outline" size="sm" className="h-7 shrink-0 px-2.5 text-xs" onClick={clearOrphan} disabled={setPin.isPending}>
              <PinOff className="size-3.5" strokeWidth={1.75} /> 取消指定（恢复自动选号）
            </Button>
          </div>
          <div className="text-muted-foreground mt-1.5 text-[12px] leading-relaxed break-words">
            原指定账号 <span className="font-mono text-foreground">{pin.uid}</span>（{pin.realm === 'global' ? '国际版' : '国内版'}）已不在当前账号列表中，点击右上角按钮即可清理并恢复自动选号。
          </div>
        </div>
      </div>
    )
  }

  const change = (mode: PinMode | null) =>
    setPin.mutate({
      account,
      mode,
      providerName: provider.name,
      ...(mode === 'only' && status !== 'ok' && status
        ? {
            warn: `它当前「${STATUS_META[status].label}」，恢复之前请求都会报错。`,
          }
        : {}),
    })

  return (
    <div className="px-4 pt-5 sm:px-6">
      <div className="border-primary/30 bg-primary/[0.04] rounded-lg border px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="bg-primary/10 text-primary grid size-8 shrink-0 place-items-center rounded-md">
            <Pin className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-muted-foreground text-xs">已指定账号</div>
            <div
              className="truncate text-[13.5px] font-medium"
              title={`${account.note ? `${account.note} · ` : ''}${account.nickname || '未命名'} (${account.uid})`}
            >
              {account.note ? (
                <>
                  <span>{account.note}</span>{' '}
                  <span className="text-muted-foreground text-[12px] font-normal">{account.nickname || '未命名'}</span>
                </>
              ) : (
                account.nickname || '未命名'
              )}{' '}
              <span className="text-muted-foreground font-mono text-[11.5px] font-normal">{account.uid}</span>
            </div>
          </div>
          <Button variant="ghost" size="sm" className="shrink-0" onClick={() => change(null)} disabled={setPin.isPending}>
            <PinOff strokeWidth={1.75} /> 取消
          </Button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
          <Segmented<'auto' | PinMode>
            value={pin.mode}
            onChange={(m) => {
              if (m === 'auto') change(null)
              else if (m !== pin.mode) change(m)
            }}
            className="h-8 [&_button]:h-6 [&_button]:px-3 [&_button]:text-xs"
            options={[
              { value: 'auto', label: '自动' },
              { value: 'prefer', label: PIN_META.prefer.label },
              { value: 'only', label: PIN_META.only.label },
            ]}
          />
          <span className="text-muted-foreground text-[12px]">{pin.mode === 'only' ? '不可用时直接报错，不换号' : '不可用时自动换到其他账号'}</span>
        </div>
        {pin.mode === 'only' && status && status !== 'ok' && (
          <div className="text-warning bg-warning/10 mt-3 flex items-start gap-2 rounded-md px-3 py-2 text-[12.5px] leading-relaxed">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
            <span>
              它当前「{STATUS_META[status].label}」，{provider.name} 的请求会直接报错，直到它恢复。可以改成「优先用它」让请求自动换号。
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
