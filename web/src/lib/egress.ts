import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, api } from './api'
import type { Realm } from './types'

export type EgressProtocol = 'http' | 'https' | 'socks5' | 'socks5h'
export type EgressNodeSource = 'panel' | 'env'

export interface EgressProbeStatus {
  ok: boolean
  testedAt: number
  latencyMs: number
  ip?: string
  country?: string
  region?: string
  city?: string
  isp?: string
  error?: string
}

export interface EgressNodePublic {
  id: string
  label: string
  protocol: EgressProtocol | 'direct'
  maskedUrl: string
  host: string
  port: number
  hasAuth: boolean
  enabled: boolean
  source: EgressNodeSource
  note: string
  createdAt: number
  updatedAt: number
  boundCount: number
  lastProbe?: EgressProbeStatus
}

export interface AccountEgressBinding {
  target: string
  fallbackDirect?: boolean
  updatedAt: number
}

export interface ProviderEgressDefault {
  mode: 'direct' | 'hash' | 'node'
  nodeId?: string
  fallbackDirect?: boolean
}

export interface EgressStatus {
  supported: boolean
  readonlyReason: string
  nodes: EgressNodePublic[]
  providerDefaults: Record<string, ProviderEgressDefault>
  accountBindings: Record<string, AccountEgressBinding>
  envCompat: {
    cnProxy?: string
    globalPoolCount: number
    globalPinnedCount: number
  }
}

export interface EgressNodeInput {
  label?: string
  url?: string
  protocol?: EgressProtocol
  host?: string
  port?: number
  username?: string
  password?: string
  keepPassword?: boolean
  enabled?: boolean
  note?: string
}

export interface EgressApiResponse {
  ok: boolean
  status: EgressStatus
  node?: EgressNodePublic
  results?: Record<string, EgressProbeStatus>
  updated?: number
  error?: { message: string; code?: string }
}

export class EgressNodeInUseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EgressNodeInUseError'
  }
}

const KEY = ['egress-status'] as const

export function useEgressStatus(enabled = true) {
  return useQuery({
    queryKey: KEY,
    queryFn: () => api<{ ok: boolean; status: EgressStatus }>('/admin/egress/status').then((r) => r.status),
    enabled,
    staleTime: 20_000,
    retry: 1,
  })
}

export function useCreateEgressNode() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (input: EgressNodeInput) => {
      const data = await api<EgressApiResponse>('/admin/egress/nodes', { method: 'POST', json: input })
      if (data?.status) qc.setQueryData(KEY, data.status)
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      return data
    },
  })
}

export function useUpdateEgressNode() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, input }: { id: string; input: EgressNodeInput }) => {
      const data = await api<EgressApiResponse>(`/admin/egress/nodes/${encodeURIComponent(id)}`, {
        method: 'PUT',
        json: input,
      })
      if (data?.status) qc.setQueryData(KEY, data.status)
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      return data
    },
  })
}

export function useDeleteEgressNode() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, forceUnbind = false }: { id: string; forceUnbind?: boolean }) => {
      try {
        const qs = forceUnbind ? '?force=1' : ''
        const data = await api<EgressApiResponse>(`/admin/egress/nodes/${encodeURIComponent(id)}${qs}`, {
          method: 'DELETE',
        })
        if (data?.status) qc.setQueryData(KEY, data.status)
        await qc.invalidateQueries({ queryKey: ['accounts'] })
        return data
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          const msg =
            (err.body && typeof err.body === 'object'
              ? (err.body as { error?: { message?: string } }).error?.message
              : undefined) || err.message
          throw new EgressNodeInUseError(msg)
        }
        throw err
      }
    },
  })
}

export function useTestEgressNodes() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (opts: { id?: string; url?: string } = {}) => {
      const data = await api<EgressApiResponse>('/admin/egress/nodes/test', {
        method: 'POST',
        json: opts,
        timeoutMs: 35_000,
      })
      if (data?.status) qc.setQueryData(KEY, data.status)
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      return data
    },
  })
}

export function useSetProviderEgressDefault() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (params: {
      provider: string
      mode?: 'direct' | 'hash' | 'node' | 'inherit'
      nodeId?: string
      fallbackDirect?: boolean
      reset?: boolean
    }) => {
      const data = await api<EgressApiResponse>('/admin/egress/defaults', {
        method: 'PUT',
        json: params,
      })
      if (data?.status) qc.setQueryData(KEY, data.status)
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      return data
    },
  })
}

export function useSetAccountEgress() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (params: { uid: string; realm: Realm; target: string; fallbackDirect?: boolean }) => {
      const data = await api<EgressApiResponse>('/admin/accounts/egress', {
        method: 'POST',
        json: params,
      })
      if (data?.status) qc.setQueryData(KEY, data.status)
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      return data
    },
  })
}

export function useBatchSetAccountEgress() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (params: {
      accounts: Array<{ uid: string; realm: Realm }>
      target: string
      fallbackDirect?: boolean
    }) => {
      const data = await api<EgressApiResponse>('/admin/accounts/egress', {
        method: 'POST',
        json: params,
      })
      if (data?.status) qc.setQueryData(KEY, data.status)
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      return data
    },
  })
}
