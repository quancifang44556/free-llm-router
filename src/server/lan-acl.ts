/**
 * 局域网 / 来源网段访问控制（`LAN_ALLOW_CIDR`）。
 *
 * 仅在 Node.js HTTP 入口基于真实 TCP 对端地址 `req.socket.remoteAddress` 生效，
 * 绝不采纳客户端可伪造的 `X-Forwarded-For` 请求头。
 */

export interface LanAclRule {
  family: 4 | 6
  network: bigint
  mask: bigint
  raw: string
}

export interface LanAclConfig {
  mode: 'allow_all' | 'rules' | 'deny_non_loopback'
  raw: string
  rules: LanAclRule[]
  invalidEntries: string[]
}

const PRIVATE_PRESET_ENTRIES = [
  // IPv4 回环、RFC1918 私网、CGNAT、链路本地
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '169.254.0.0/16',
  // IPv6 回环、ULA 私网、链路本地
  '::1/128',
  'fc00::/7',
  'fe80::/10',
]

const LOOPBACK_PRESET_ENTRIES = ['127.0.0.0/8', '::1/128']

function ipv4ToBigInt(ip: string): bigint | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  let val = 0n
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
    // 禁止前导零八进制歧义（如 010），'0' 本身允许
    if (part.length > 1 && part.startsWith('0')) return undefined
    val = (val << 8n) | BigInt(n)
  }
  return val
}

function ipv6ToBigInt(rawIp: string): bigint | undefined {
  let ip = rawIp.toLowerCase()
  // 处理 IPv6 内嵌末尾 IPv4（例如 ::ffff:192.168.1.5 或 64:ff9b::192.0.2.33）
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':')
    if (lastColon < 0) return undefined
    const v4Part = ip.slice(lastColon + 1)
    const v4 = ipv4ToBigInt(v4Part)
    if (v4 === undefined) return undefined
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16)
    const lo = Number(v4 & 0xffffn).toString(16)
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const dblSplit = ip.split('::')
  if (dblSplit.length > 2) return undefined

  const parseGroups = (segment: string): number[] | undefined => {
    if (segment === '') return []
    const items = segment.split(':')
    const out: number[] = []
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return undefined
      out.push(Number.parseInt(item, 16))
    }
    return out
  }

  let groups: number[]
  if (dblSplit.length === 2) {
    const left = parseGroups(dblSplit[0])
    const right = parseGroups(dblSplit[1])
    if (!left || !right) return undefined
    const missing = 8 - left.length - right.length
    if (missing < 1) return undefined
    groups = [...left, ...new Array<number>(missing).fill(0), ...right]
  } else {
    const full = parseGroups(ip)
    if (!full || full.length !== 8) return undefined
    groups = full
  }

  let val = 0n
  for (const g of groups) {
    val = (val << 16n) | BigInt(g)
  }
  return val
}

function makeMask(bits: number, prefix: number): bigint {
  if (prefix <= 0) return 0n
  if (prefix >= bits) return (1n << BigInt(bits)) - 1n
  return (((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix))
}

function parseSingleIp(ip: string): { family: 4 | 6; value: bigint } | undefined {
  if (ip.includes(':')) {
    const v6 = ipv6ToBigInt(ip)
    if (v6 === undefined) return undefined
    // 将 IPv4-mapped IPv6（::ffff:0:0/96）统一归一为 IPv4
    if ((v6 >> 32n) === 0xffffn) {
      return { family: 4, value: v6 & 0xffffffffn }
    }
    return { family: 6, value: v6 }
  }
  const v4 = ipv4ToBigInt(ip)
  if (v4 === undefined) return undefined
  return { family: 4, value: v4 }
}

/**
 * 规范化对端 IP 字符串：
 * - 去除空白、方括号 `[...]` 与 IPv6 zone 后缀（如 `%eth0`）；
 * - 将 IPv4-mapped IPv6（`::ffff:192.168.1.5` 或 `::ffff:c0a8:0105`）还原为标准 IPv4。
 */
export function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return ''
  let s = raw.trim()
  if (s === '') return ''
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1).trim()
  }
  const zoneIdx = s.indexOf('%')
  if (zoneIdx >= 0) {
    s = s.slice(0, zoneIdx)
  }
  const parsed = parseSingleIp(s)
  if (!parsed) return s.toLowerCase()
  if (parsed.family === 4) {
    const v = parsed.value
    return [
      Number((v >> 24n) & 0xffn),
      Number((v >> 16n) & 0xffn),
      Number((v >> 8n) & 0xffn),
      Number(v & 0xffn),
    ].join('.')
  }
  return s.toLowerCase()
}

function parseCidrRule(entry: string): LanAclRule | undefined {
  const slashIdx = entry.indexOf('/')
  const ipPart = (slashIdx >= 0 ? entry.slice(0, slashIdx) : entry).trim()
  const prefixPart = slashIdx >= 0 ? entry.slice(slashIdx + 1).trim() : undefined

  // 剥离方括号与 zone
  let cleanIp = ipPart
  if (cleanIp.startsWith('[') && cleanIp.endsWith(']')) cleanIp = cleanIp.slice(1, -1).trim()
  const zoneIdx = cleanIp.indexOf('%')
  if (zoneIdx >= 0) cleanIp = cleanIp.slice(0, zoneIdx)
  if (cleanIp === '') return undefined

  const isV6Literal = cleanIp.includes(':')
  if (isV6Literal) {
    const v6 = ipv6ToBigInt(cleanIp)
    if (v6 === undefined) return undefined
    let prefix = 128
    if (prefixPart !== undefined) {
      if (!/^\d+$/.test(prefixPart)) return undefined
      prefix = Number(prefixPart)
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return undefined
    }
    // ::ffff:a.b.c.d/96..128 同步转成 IPv4 CIDR，确保与 normalizeRemoteIp 行为一致
    if ((v6 >> 32n) === 0xffffn && prefix >= 96) {
      const v4Prefix = prefix - 96
      const mask = makeMask(32, v4Prefix)
      return { family: 4, network: (v6 & 0xffffffffn) & mask, mask, raw: entry }
    }
    const mask = makeMask(128, prefix)
    return { family: 6, network: v6 & mask, mask, raw: entry }
  }

  const v4 = ipv4ToBigInt(cleanIp)
  if (v4 === undefined) return undefined
  let prefix = 32
  if (prefixPart !== undefined) {
    if (!/^\d+$/.test(prefixPart)) return undefined
    prefix = Number(prefixPart)
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return undefined
  }
  const mask = makeMask(32, prefix)
  return { family: 4, network: v4 & mask, mask, raw: entry }
}

const LOOPBACK_RULES: LanAclRule[] = LOOPBACK_PRESET_ENTRIES
  .map((e) => parseCidrRule(e))
  .filter((r): r is LanAclRule => r !== undefined)

/**
 * 解析 `LAN_ALLOW_CIDR`：
 * - 未设置或空串 → `allow_all`（兼容既有 VPS / 默认部署）；
 * - 关键字 `private` → RFC1918 + CGNAT + 链路本地 + ULA + 回环；
 * - 关键字 `loopback` → 仅本机回环；
 * - 非空但全部条目无效 → fail-closed `deny_non_loopback`（仅放行本机回环）。
 */
export function parseLanAllowCidr(raw: string | undefined): LanAclConfig {
  const normalized = (raw ?? '').trim()
  if (normalized === '') {
    return { mode: 'allow_all', raw: '', rules: [], invalidEntries: [] }
  }

  const tokens = normalized.split(/[\s,;]+/).filter(Boolean)
  const rules: LanAclRule[] = []
  const invalidEntries: string[] = []

  const expand = (entries: string[]) => {
    for (const e of entries) {
      const r = parseCidrRule(e)
      if (r) rules.push(r)
    }
  }

  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'private' || lower === 'lan') {
      expand(PRIVATE_PRESET_ENTRIES)
      continue
    }
    if (lower === 'loopback' || lower === 'localhost') {
      expand(LOOPBACK_PRESET_ENTRIES)
      continue
    }
    const rule = parseCidrRule(token)
    if (rule) rules.push(rule)
    else invalidEntries.push(token)
  }

  if (rules.length === 0) {
    return {
      mode: 'deny_non_loopback',
      raw: normalized,
      rules: [...LOOPBACK_RULES],
      invalidEntries,
    }
  }

  return { mode: 'rules', raw: normalized, rules, invalidEntries }
}

/** 判定真实对端 IP 是否被当前 LAN ACL 放行。非 `allow_all` 模式下始终放行本机回环。 */
export function isIpAllowedByLanAcl(remoteIp: string | undefined, acl: LanAclConfig): boolean {
  if (acl.mode === 'allow_all') return true
  const norm = normalizeRemoteIp(remoteIp)
  if (norm === '') return false
  const parsed = parseSingleIp(norm)
  if (!parsed) return false

  // 始终放行本机回环，防止误配置把本机锁死或导致启动探活失败
  for (const lb of LOOPBACK_RULES) {
    if (parsed.family === lb.family && (parsed.value & lb.mask) === lb.network) {
      return true
    }
  }
  if (acl.mode === 'deny_non_loopback') return false

  for (const rule of acl.rules) {
    if (parsed.family === rule.family && (parsed.value & rule.mask) === rule.network) {
      return true
    }
  }
  return false
}
