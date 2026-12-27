import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from './api'

export type PrivacyRedactAction = 'mask' | 'warn' | 'block'
export type PrivacyProviderScope = 'all' | 'include' | 'exclude'
export type PrivacyModelDetectorKind = 'openai' | 'sidecar'
export type PrivacyModelOnError = 'fail_closed' | 'rules_only'

export interface PrivacyCustomRegex {
  label: string
  pattern: string
}

export interface PrivacyRedactConfig {
  enabled: boolean
  paused: boolean
  action: PrivacyRedactAction
  categories: {
    secrets: boolean
    email: boolean
    phone: boolean
    idCard: boolean
    bankCard: boolean
    publicIp: boolean
  }
  providerScope: PrivacyProviderScope
  providers: string[]
  customTerms: string[]
  customRegexes: PrivacyCustomRegex[]
  allowlist: string[]
  modelDetector: {
    enabled: boolean
    kind: PrivacyModelDetectorKind
    baseUrl: string
    model: string
    minScore: number
    timeoutMs: number
    onError: PrivacyModelOnError
    hasApiKey: boolean
  }
}

export interface PrivacyRedactEvent {
  id: string
  time: number
  provider: string
  model: string
  action: PrivacyRedactAction
  hitCount: number
  kinds: string[]
  modelUsed: boolean
  degraded?: boolean
  blocked?: boolean
}

export interface PrivacyRedactStats {
  totalScanned: number
  totalMasked: number
  totalWarned: number
  totalBlocked: number
  totalRestoredPlaceholders: number
  totalFailClosed: number
  totalModelCalls: number
  totalModelCacheHits: number
  totalModelErrors: number
  byKind: Record<string, number>
  vaultSize: number
  recentEvents: PrivacyRedactEvent[]
}

export interface PrivacyRedactPayload {
  ok: boolean
  config: PrivacyRedactConfig
  stats: PrivacyRedactStats
}

export interface PrivacyRedactUpdatePatch {
  enabled?: boolean
  paused?: boolean
  action?: PrivacyRedactAction
  categories?: Partial<PrivacyRedactConfig['categories']>
  providerScope?: PrivacyProviderScope
  providers?: string[]
  customTerms?: string[]
  customRegexes?: PrivacyCustomRegex[]
  allowlist?: string[]
  modelDetector?: {
    enabled?: boolean
    kind?: PrivacyModelDetectorKind
    baseUrl?: string
    model?: string
    apiKey?: string
    clearApiKey?: boolean
    minScore?: number
    timeoutMs?: number
    onError?: PrivacyModelOnError
  }
}

export interface PrivacyTestHit {
  placeholder: string
  kind: string
  source: 'rule' | 'custom_term' | 'custom_regex' | 'model'
  score: number
  length: number
  preview: string
}

export interface PrivacyTestResponse {
  ok: boolean
  redactedText: string
  restoredText: string
  roundtripOk: boolean
  hits: PrivacyTestHit[]
  hitCount: number
  modelUsed: boolean
  modelDegraded: boolean
  modelError?: string
}

export interface PrivacyModelTestResponse {
  ok: boolean
  latencyMs: number
  kind: PrivacyModelDetectorKind
  model: string
  detectedCount: number
  detectedKinds: string[]
  error?: string
}

const QUERY_KEY = ['privacy-redact'] as const

export function usePrivacyRedactConfig() {
  return useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => api<PrivacyRedactPayload>('/admin/config/privacy-redact'),
  })
}

export function useSavePrivacyRedactConfig() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (patch: PrivacyRedactUpdatePatch) =>
      api<PrivacyRedactPayload>('/admin/config/privacy-redact', { method: 'PUT', json: patch }),
    onSuccess: (res) => {
      qc.setQueryData(QUERY_KEY, res)
      toast.success('隐私脱敏配置已保存并立即生效')
    },
    onError: (e: Error) => toast.error(e.message),
  })
}

export function useTestPrivacyRedact() {
  return useMutation({
    mutationFn: (payload: { text: string; useModel?: boolean; draftConfig?: PrivacyRedactUpdatePatch }) =>
      api<PrivacyTestResponse>('/admin/config/privacy-redact/test', { method: 'POST', json: payload }),
    onError: (e: Error) => toast.error(e.message),
  })
}

export function useTestPrivacyModel() {
  return useMutation({
    mutationFn: (payload: { sampleText?: string; draftConfig?: PrivacyRedactUpdatePatch }) =>
      api<PrivacyModelTestResponse>('/admin/config/privacy-redact/test-model', { method: 'POST', json: payload }),
  })
}

export function useClearPrivacyStats() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (clearVault: boolean) =>
      api<{ ok: boolean; stats: PrivacyRedactStats }>('/admin/config/privacy-redact/stats/clear', {
        method: 'POST',
        json: { clearVault },
      }),
    onSuccess: (res) => {
      qc.setQueryData<PrivacyRedactPayload | undefined>(QUERY_KEY, (prev) =>
        prev ? { ...prev, stats: res.stats } : prev,
      )
      toast.success('已清空内存脱敏统计')
    },
    onError: (e: Error) => toast.error(e.message),
  })
}
