import type { QueryClient, QueryFunctionContext } from '@tanstack/react-query'
import { api } from './api'
import type { SecretAlertConfig, SecretAlertStats } from './config'

export interface SecretAlertResponse {
  revision: number
  config: SecretAlertConfig
  stats: SecretAlertStats
  syncPending: boolean
  warning?: string
}

export const secretAlertPath = '/admin/config/secret-alert'
const queryKey = ['secret-alert'] as const

function latest(current: SecretAlertResponse | undefined, incoming: SecretAlertResponse) {
  return current && current.revision > incoming.revision ? current : incoming
}

export const secretAlertQuery = {
  queryKey,
  async queryFn({ client, signal }: QueryFunctionContext) {
    const result = await api<SecretAlertResponse>(secretAlertPath, { signal })
    signal.throwIfAborted()
    return latest(client.getQueryData<SecretAlertResponse>(queryKey), result)
  },
}

/** 写入前后各取消一次，覆盖保存期间因窗口重新聚焦而发起的查询。 */
export function secretAlertCache(client: QueryClient) {
  const cancel = () => client.cancelQueries({ queryKey, exact: true })
  return {
    cancel,
    async update(result: SecretAlertResponse | Pick<SecretAlertResponse, 'stats'>) {
      await cancel()
      client.setQueryData<SecretAlertResponse>(queryKey, (prev) =>
        'config' in result ? latest(prev, result) : prev && { ...prev, stats: result.stats },
      )
    },
  }
}
