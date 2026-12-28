import type { SecretAlertConfig, SecretAlertKind, SecretAlertPatch } from './config'

export interface SecretAlertDraft {
  base: SecretAlertConfig
  value: SecretAlertConfig
}

/** 与管理端一致，去除空行、合并连续通配符，按首次出现顺序去重。 */
export function normalizeSecretAlertAllowlist(lines: string[]): string[] {
  return [...new Set(lines.map((line) => line.trim().replace(/\*+/g, '*')).filter(Boolean))]
}

function sameLines(a: string[], b: string[]) {
  return a.length === b.length && a.every((line, i) => line === b[i])
}

function changes(base: SecretAlertConfig, value: SecretAlertConfig): SecretAlertPatch | undefined {
  const patch: SecretAlertPatch = {}
  for (const key of ['enabled', 'responseHeader'] as const) {
    if (value[key] !== base[key]) patch[key] = value[key]
  }
  for (const kind of Object.keys(base.rules) as SecretAlertKind[]) {
    if (value.rules[kind] === base.rules[kind]) continue
    patch.rules ??= {}
    patch.rules[kind] = value.rules[kind]
  }
  const allowlist = normalizeSecretAlertAllowlist(value.allowlist)
  if (!sameLines(allowlist, normalizeSecretAlertAllowlist(base.allowlist))) patch.allowlist = allowlist
  return Object.keys(patch).length ? patch : undefined
}

/** 编辑期间保留原始输入。远端刷新时，只将本地尚未撤销的修改叠加到新基线上。 */
export function secretAlertForm(stored: SecretAlertConfig, draft?: SecretAlertDraft) {
  if (!draft) return { config: stored, patch: undefined }
  const local = changes(draft.base, draft.value)
  if (draft.base === stored) return { config: draft.value, patch: local }
  const config = {
    ...stored, ...local,
    rules: { ...stored.rules, ...local?.rules },
    allowlist: local?.allowlist || sameLines(stored.allowlist, draft.base.allowlist) ? draft.value.allowlist : stored.allowlist,
  }
  return { config, patch: changes(stored, config) }
}
