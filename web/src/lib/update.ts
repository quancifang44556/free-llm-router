import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, api } from './api'

export type SelfUpdateMode = 'off' | 'manual' | 'auto'
export type SelfUpdateRuntime = 'local' | 'linux' | 'docker' | 'workers' | 'readonly'
export type SelfUpdateStage =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'applying'
  | 'restarting'
  | 'rolled_back'
  | 'error'

export interface SelfUpdateConfig {
  mode: SelfUpdateMode
  checkIntervalHours: number
  windowStartHour: number
  windowEndHour: number
  requireIdle: boolean
}

export interface SelfUpdateReleaseInfo {
  version: string
  tagName: string
  name: string
  publishedAt: string
  htmlUrl: string
  notes: string
  assetName: string
  assetSize: number
  downloadUrl: string
  sha256: string
}

export interface SelfUpdateBackupInfo {
  name: string
  version: string
  size: number
  mtimeMs: number
}

export interface SelfUpdateRollbackInfo {
  fromVersion: string
  toVersion: string
  at: number
  reason: string
}

export interface SelfUpdateStatus {
  supported: boolean
  runtime: SelfUpdateRuntime
  currentVersion: string
  repo: string
  canApply: boolean
  disabledByEnv: boolean
  readonlyReason: string
  stage: SelfUpdateStage
  progressPct: number
  config: SelfUpdateConfig
  lastCheckAt: number
  lastCheckError: string
  lastError: string
  updateAvailable: boolean
  skippedVersion: string
  activeRequests: number
  latest?: SelfUpdateReleaseInfo
  backups: SelfUpdateBackupInfo[]
  lastRollback?: SelfUpdateRollbackInfo
}

export interface SelfUpdateResponse {
  ok: boolean
  restarting?: boolean
  status: SelfUpdateStatus
  activeRequests?: number
  error?: { message: string; code?: string }
}

export class BusyRequestsError extends Error {
  activeRequests: number
  constructor(message: string, activeRequests: number) {
    super(message)
    this.name = 'BusyRequestsError'
    this.activeRequests = activeRequests
  }
}

const KEY = ['self-update-status'] as const

export function useUpdateStatus(enabled = true) {
  return useQuery({
    queryKey: KEY,
    queryFn: () => api<{ ok: boolean; status: SelfUpdateStatus }>('/admin/update/status').then((r) => r.status),
    enabled,
    staleTime: 30_000,
    refetchInterval: (q) => {
      const st = q.state.data?.stage
      return st === 'downloading' || st === 'verifying' || st === 'applying' || st === 'checking' ? 1_200 : false
    },
    retry: 1,
  })
}

export function useCheckUpdate() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      try {
        const data = await api<SelfUpdateResponse>('/admin/update/check', { method: 'POST', timeoutMs: 25_000 })
        if (data?.status) qc.setQueryData(KEY, data.status)
        return data.status
      } catch (err) {
        if (err instanceof ApiError && err.body && typeof err.body === 'object') {
          const st = (err.body as { status?: SelfUpdateStatus }).status
          if (st) qc.setQueryData(KEY, st)
        }
        throw err
      }
    },
  })
}

export function useSaveUpdateConfig() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (patch: Partial<SelfUpdateConfig>) => {
      const data = await api<SelfUpdateResponse>('/admin/update/config', {
        method: 'PUT',
        json: patch,
      })
      if (data?.status) qc.setQueryData(KEY, data.status)
      return data.status
    },
  })
}

export function useApplyUpdate() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (opts: { force?: boolean } = {}) => {
      try {
        const data = await api<SelfUpdateResponse>('/admin/update/apply', {
          method: 'POST',
          json: { force: Boolean(opts.force) },
          timeoutMs: 130_000,
        })
        if (data?.status) qc.setQueryData(KEY, data.status)
        return data
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.body && typeof err.body === 'object') {
          const b = err.body as SelfUpdateResponse
          if (b.status) qc.setQueryData(KEY, b.status)
          if (b.error?.code === 'busy_active_requests') {
            throw new BusyRequestsError(b.error.message, b.activeRequests ?? b.status?.activeRequests ?? 1)
          }
        } else if (err instanceof ApiError && err.body && typeof err.body === 'object') {
          const st = (err.body as { status?: SelfUpdateStatus }).status
          if (st) qc.setQueryData(KEY, st)
        }
        throw err
      }
    },
  })
}

export function useRollbackUpdate() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (backup?: string) => {
      const data = await api<SelfUpdateResponse>('/admin/update/rollback', {
        method: 'POST',
        json: backup ? { backup } : {},
      })
      if (data?.status) qc.setQueryData(KEY, data.status)
      return data
    },
  })
}
