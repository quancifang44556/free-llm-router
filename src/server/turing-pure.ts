/**
 * 纯协议级图灵盾 `v3:` 设备令牌协议核心（Node 侧，零第三方依赖）。
 *
 * 原理（对应逆向参考 workbuddy_token.py）：
 * 1. 向腾讯图灵盾公开服务 `https://tdid.m.qq.com/tmf` 发起 JCE + XXTEA 加密会话请求
 *    （`cmd=8123, subcmd=18123`），换取服务端签发的临时设备令牌 `tokenB` 与会话密钥 `fKey`；
 * 2. 在 `tokenB` 有效期内（图灵下发 `d_expire=600` 秒），本地用 `tokenB` + 当前时间戳封装 `m`
 *    结构（XXTEA 加密，密钥为常量前缀 + 时间戳），并用 `SHA256(fKey)` AES-CBC 加密环境摘要后缀，
 *    拼成 `v3:...#0#...` 完整令牌 —— 此步骤纯本地计算，无需重复请求图灵；
 * 3. 自校验 `verifyTokenSelf` 可反向解开两段密文核对结构与 `tokenB` 一致性。
 *
 * 安全纪律：
 * - 令牌明文、tokenB、fKey 绝不写日志；
 * - 本模块不含任何 WorkBuddy 账号凭据逻辑，也不会自动向任何网关推送。
 */

import crypto from 'node:crypto'
import zlib from 'node:zlib'

export const TURING_SERVER_URL = 'https://tdid.m.qq.com/tmf'
export const TURING_CHANNEL_DEFAULT = '109144'
export const TURING_SDK_VERSION_CODE = 209_312
const TURING_APP_ID_LABEL = 'EP_TuringMM'

/** 图灵 RSA 公钥（SPKI DER，base64），仅用于客户端加密会话随机密钥（公开非秘密）。 */
const RSA_PUBKEY_B64 =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtAg68zSoKYYQn13AFxhZO0a010h83/sa/u8r7do4u8E4FtBZq1HL5sQK6tM5eO6x/' +
  'wjMDLSQWy1tZmfnmGUVLBBH9Ofsq387Nm2sL3IusyH47pO2o6AEsXjJNVkq0jXwuLTBFe117btxtXdZosOt9Tlimknwbk6T1g6qCqlguIGMf6/' +
  'iAS020FPcSneCP2uCeAi60+Yykld+wU+dK4uaPRUQWWUfOnI/Nh5D5afrjKg26xDNVkWPWqTnzcxHXvlHeI78vt4z4NUdIS+DzJKPSeXg+/vjozg' +
  '9i48r/V/GERAzEWq65+o3R/50690/9+49s4Yb5e4zgLdS1gMY4y4epQIDAQAB'

/** `v3:` 外层 XXTEA 24 字节密钥前缀（原生 `f2.F` 常量）。 */
export const V3_KEY_PREFIX = Buffer.from([72, 116, 73, 115, 33, 111, 77, 42, 52, 100, 52, 122, 99, 68, 102, 94])

const ALNUM = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'

export function randAlnum(n: number): string {
  let s = ''
  for (let i = 0; i < n; i++) s += ALNUM[crypto.randomInt(ALNUM.length)]
  return s
}

// ---------------- XXTEA ----------------

function u32(x: number): number {
  return x >>> 0
}

function keyWords(key: Buffer): number[] {
  const k = key.length > 16 ? crypto.createHash('md5').update(key).digest() : Buffer.from(key)
  const len2 = k.length % 4 === 0 ? k.length / 4 : Math.floor(k.length / 4) + 1
  const n = Math.max(4, len2)
  const buf = Buffer.alloc(n * 4, 0)
  k.copy(buf, 0, 0, Math.min(k.length, buf.length))
  const out: number[] = []
  for (let i = 0; i < n; i++) out.push(buf.readUInt32LE(i * 4))
  return out
}

function mx(z: number, y: number, sumv: number, keyElem: number): number {
  const a = u32(u32(z >>> 5 ^ u32(y << 2)) + u32(y >>> 3 ^ u32(z << 4)))
  const b = u32(u32(sumv ^ y) + u32(keyElem ^ z))
  return (a ^ b) >>> 0
}

export function xxteaEncrypt(data: Buffer, key: Buffer): Buffer {
  const length = data.length % 4 === 0 ? (data.length >> 2) + 1 : (data.length >> 2) + 2
  const buf = Buffer.alloc(length * 4, 0)
  data.copy(buf, 0)
  buf.writeUInt32LE(data.length, (length - 1) * 4)
  const v: number[] = []
  for (let i = 0; i < length; i++) v.push(buf.readUInt32LE(i * 4))
  const k = keyWords(key)
  let z = v[length - 1] as number
  let sumv = 0
  let rounds = Math.floor(52 / length) + 6
  while (rounds-- > 0) {
    sumv = u32(sumv + 0x9E3779B9)
    const e = (sumv >>> 2) & 3
    for (let p = 0; p < length - 1; p++) {
      const y = v[p + 1] as number
      v[p] = u32((v[p] as number) + mx(z, y, sumv, k[(p & 3) ^ e] as number))
      z = v[p] as number
    }
    const y = v[0] as number
    v[length - 1] = u32((v[length - 1] as number) + mx(z, y, sumv, k[((length - 1) & 3) ^ e] as number))
    z = v[length - 1] as number
  }
  const out = Buffer.alloc(length * 4)
  for (let i = 0; i < length; i++) out.writeUInt32LE(v[i] as number, i * 4)
  return out
}

export function xxteaDecrypt(data: Buffer, key: Buffer): Buffer | null {
  if (!data || data.length % 4 !== 0 || data.length < 8) return null
  const n = data.length / 4
  const v: number[] = []
  for (let i = 0; i < n; i++) v.push(data.readUInt32LE(i * 4))
  const k = keyWords(key)
  const length = n - 1
  let y = v[0] as number
  const rounds = Math.floor(52 / n) + 6
  let sumv = u32(rounds * 0x9E3779B9)
  for (let r = 0; r < rounds; r++) {
    const e = (sumv >>> 2) & 3
    for (let p = length; p > 0; p--) {
      const z = v[p - 1] as number
      v[p] = u32((v[p] as number) - mx(z, y, sumv, k[(p & 3) ^ e] as number))
      y = v[p] as number
    }
    const z = v[length] as number
    v[0] = u32((v[0] as number) - mx(z, y, sumv, k[e ^ 0] as number))
    y = v[0] as number
    sumv = u32(sumv - 0x9E3779B9)
  }
  const i15 = v[length] as number
  if (i15 > length * 4) return null
  const out = Buffer.alloc(length * 4)
  for (let i = 0; i < length; i++) out.writeUInt32LE(v[i] as number, i * 4)
  return out.subarray(0, i15)
}

// ---------------- JCE 编解码 ----------------

export class JceWriter {
  parts: Buffer[] = []
  get b(): Buffer { return Buffer.concat(this.parts) }

  head(typ: number, tag: number): void {
    if (tag < 15) this.parts.push(Buffer.from([((tag & 0xF) << 4) | (typ & 0xF)]))
    else this.parts.push(Buffer.from([0xF0 | (typ & 0xF), tag & 0xFF]))
  }
  wByte(v: number, tag: number): void {
    if (v === 0) this.head(12, tag)
    else { this.head(0, tag); const b = Buffer.alloc(1); b.writeInt8(v); this.parts.push(b) }
  }
  wShort(v: number, tag: number): void {
    if (v >= -128 && v <= 127) this.wByte(v, tag)
    else { this.head(1, tag); const b = Buffer.alloc(2); b.writeInt16BE(v); this.parts.push(b) }
  }
  wInt(v: number, tag: number): void {
    if (v >= -128 && v <= 127) this.wByte(v, tag)
    else if (v >= -32768 && v <= 32767) this.wShort(v, tag)
    else { this.head(2, tag); const b = Buffer.alloc(4); b.writeInt32BE(v); this.parts.push(b) }
  }
  wLong(v: number | bigint, tag: number): void {
    const n = BigInt(v)
    if (n >= -128n && n <= 127n) this.wByte(Number(n), tag)
    else if (n >= -32768n && n <= 32767n) this.wShort(Number(n), tag)
    else if (n >= -2147483648n && n <= 2147483647n) this.wInt(Number(n), tag)
    else { this.head(3, tag); const b = Buffer.alloc(8); b.writeBigInt64BE(n); this.parts.push(b) }
  }
  wStr(s: string, tag: number): void {
    const b = Buffer.from(s, 'utf8')
    if (b.length < 256) { this.head(6, tag); this.parts.push(Buffer.from([b.length])) }
    else { this.head(7, tag); const l = Buffer.alloc(4); l.writeUInt32BE(b.length); this.parts.push(l) }
    this.parts.push(b)
  }
  wBytes(data: Buffer | null, tag: number): void {
    if (!data) return
    this.head(13, tag); this.head(0, 0); this.wInt(data.length, 0); this.parts.push(data)
  }
  wStructBegin(tag: number): void { this.head(10, tag) }
  wStructEnd(): void { this.head(11, 0) }
  wMapBegin(tag: number): void { this.head(8, tag) }
}

const MAX_JCE_DEPTH = 32
const MAX_JCE_COLLECTION = 65_536
const MAX_INFLATE_BYTES = 256 * 1024
const MAX_RESPONSE_BYTES = 256 * 1024

export class JceReader {
  p = 0
  b: Buffer
  constructor(b: Buffer) { this.b = b }

  private ensure(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0 || this.p + n > this.b.length) {
      throw new Error(`jce out of bounds: pos=${this.p} need=${n} len=${this.b.length}`)
    }
  }

  readHead(): [number, number] {
    this.ensure(1)
    const h = this.b[this.p++] as number
    let tag = (h >> 4) & 0xF
    const typ = h & 0xF
    if (tag === 15) {
      this.ensure(1)
      tag = this.b[this.p++] as number
    }
    return [typ, tag]
  }

  readIntVal(typ: number): number {
    if (typ === 0) { this.ensure(1); return this.b.readInt8(this.p++) }
    if (typ === 1) { this.ensure(2); const v = this.b.readInt16BE(this.p); this.p += 2; return v }
    if (typ === 2) { this.ensure(4); const v = this.b.readInt32BE(this.p); this.p += 4; return v }
    if (typ === 3) { this.ensure(8); const v = Number(this.b.readBigInt64BE(this.p)); this.p += 8; return v }
    if (typ === 12) return 0
    throw new Error('expected int type ' + typ)
  }

  readBody(typ: number, depth = 0): unknown {
    if (depth > MAX_JCE_DEPTH) throw new Error('jce max nesting depth exceeded')
    if (typ === 0 || typ === 1 || typ === 2 || typ === 3 || typ === 12) return this.readIntVal(typ)
    if (typ === 4) { this.ensure(4); const v = this.b.readFloatBE(this.p); this.p += 4; return v }
    if (typ === 5) { this.ensure(8); const v = this.b.readDoubleBE(this.p); this.p += 8; return v }
    if (typ === 6 || typ === 7) {
      let n = 0
      if (typ === 6) { this.ensure(1); n = this.b[this.p++] as number }
      else { this.ensure(4); n = this.b.readUInt32BE(this.p); this.p += 4 }
      this.ensure(n)
      const s = this.b.subarray(this.p, this.p + n).toString('utf8')
      this.p += n
      return s
    }
    if (typ === 13) {
      this.readHead()
      const [t1] = this.readHead()
      const size = this.readIntVal(t1)
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid jce bytes length ' + size)
      this.ensure(size)
      const d = Buffer.from(this.b.subarray(this.p, this.p + size))
      this.p += size
      return d
    }
    if (typ === 10) return this.readFields(true, depth + 1)
    if (typ === 9) {
      const [t1] = this.readHead()
      const size = this.readIntVal(t1)
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_JCE_COLLECTION) {
        throw new Error('invalid jce list length ' + size)
      }
      const items: unknown[] = []
      for (let i = 0; i < size; i++) {
        const before = this.p
        const [it] = this.readHead()
        items.push(this.readBody(it, depth + 1))
        if (this.p <= before) throw new Error('jce list cursor did not advance')
      }
      return items
    }
    if (typ === 8) {
      const [t1] = this.readHead()
      const size = this.readIntVal(t1)
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_JCE_COLLECTION) {
        throw new Error('invalid jce map length ' + size)
      }
      const out: [unknown, unknown][] = []
      for (let i = 0; i < size; i++) {
        const before = this.p
        const [tk] = this.readHead(); const k = this.readBody(tk, depth + 1)
        const [tv] = this.readHead(); const v = this.readBody(tv, depth + 1)
        out.push([k, v])
        if (this.p <= before) throw new Error('jce map cursor did not advance')
      }
      return out
    }
    throw new Error('unsupported jce typ ' + typ)
  }

  readFields(inStruct = false, depth = 0): Record<number, unknown> {
    if (depth > MAX_JCE_DEPTH) throw new Error('jce max nesting depth exceeded')
    const fields: Record<number, unknown> = {}
    while (this.p < this.b.length) {
      const before = this.p
      const [typ, tag] = this.readHead()
      if (typ === 11) { if (inStruct) return fields; continue }
      fields[tag] = this.readBody(typ, depth)
      if (this.p <= before) throw new Error('jce struct cursor did not advance')
    }
    return fields
  }
}

export function jceDecodeFields(data: Buffer): Record<number, unknown> {
  return new JceReader(data).readFields(false)
}

// ---------------- Lossless JCE（用于对原生模板做无损字段替换，不破坏其余字节） ----------------

const INT_SIZES: Record<number, number> = { 0: 1, 1: 2, 2: 4, 3: 8 }
export type JceField = [number, number, unknown]
export type JceMapPair = [JceField, JceField]

function lEnsure(b: Buffer, pos: number, need: number): void {
  if (!Number.isSafeInteger(need) || need < 0 || pos < 0 || pos + need > b.length) {
    throw new Error(`lossless jce out of bounds: pos=${pos} need=${need} len=${b.length}`)
  }
}

function lReadHead(b: Buffer, pos: number): [number, number, number] {
  lEnsure(b, pos, 1)
  const h = b[pos] as number; pos++
  let tag = (h >> 4) & 0xF
  const typ = h & 0xF
  if (tag === 15) {
    lEnsure(b, pos, 1)
    tag = b[pos] as number; pos++
  }
  return [typ, tag, pos]
}

function lHeadBytes(typ: number, tag: number): Buffer {
  if (tag < 15) return Buffer.from([(tag << 4) | typ])
  return Buffer.from([0xF0 | typ, tag])
}

function lReadSize(b: Buffer, pos: number): [number, number] {
  const [typ, , p2] = lReadHead(b, pos)
  if (typ === 12) return [0, p2]
  const width = INT_SIZES[typ]
  if (!width) throw new Error(`invalid lossless jce size typ ${typ}`)
  lEnsure(b, p2, width)
  const sz = width === 8 ? Number(b.readBigInt64BE(p2)) : b.readIntBE(p2, width)
  if (!Number.isSafeInteger(sz) || sz < 0) throw new Error(`invalid lossless jce size ${sz}`)
  return [sz, p2 + width]
}

export function lParseSeq(b: Buffer, pos = 0, depth = 0): [JceField[], number] {
  if (depth > MAX_JCE_DEPTH) throw new Error('lossless jce max nesting depth exceeded')
  const out: JceField[] = []
  while (pos < b.length) {
    if (((b[pos] ?? 0) & 0xF) === 11) { const [, , p2] = lReadHead(b, pos); return [out, p2] }
    const [item, p2] = lReadOne(b, pos, depth)
    if (p2 <= pos) throw new Error('lossless jce seq cursor did not advance')
    out.push(item)
    pos = p2
  }
  return [out, pos]
}

function lReadOne(b: Buffer, pos: number, depth = 0): [JceField, number] {
  if (depth > MAX_JCE_DEPTH) throw new Error('lossless jce max nesting depth exceeded')
  const [typ, tag, p0] = lReadHead(b, pos)
  if (INT_SIZES[typ]) {
    const sz = INT_SIZES[typ] as number
    lEnsure(b, p0, sz)
    const v = sz === 8 ? Number(b.readBigInt64BE(p0)) : b.readIntBE(p0, sz)
    return [[tag, typ, v], p0 + sz]
  }
  if (typ === 12) return [[tag, typ, 0], p0]
  if (typ === 6) {
    lEnsure(b, p0, 1)
    const n = b[p0] as number
    lEnsure(b, p0 + 1, n)
    return [[tag, typ, Buffer.from(b.subarray(p0 + 1, p0 + 1 + n))], p0 + 1 + n]
  }
  if (typ === 7) {
    lEnsure(b, p0, 4)
    const n = b.readUInt32BE(p0)
    lEnsure(b, p0 + 4, n)
    return [[tag, typ, Buffer.from(b.subarray(p0 + 4, p0 + 4 + n))], p0 + 4 + n]
  }
  if (typ === 8 || typ === 9) {
    const [sz, start] = lReadSize(b, p0)
    if (sz > MAX_JCE_COLLECTION) throw new Error(`invalid lossless jce collection size ${sz}`)
    let p = start
    const items: unknown[] = []
    for (let i = 0; i < sz; i++) {
      const before = p
      const [a, p2] = lReadOne(b, p, depth + 1); p = p2
      if (typ === 8) { const [c, p3] = lReadOne(b, p, depth + 1); p = p3; items.push([a, c]) } else items.push(a)
      if (p <= before) throw new Error('lossless jce collection cursor did not advance')
    }
    return [[tag, typ, items], p]
  }
  if (typ === 10) { const [sub, p] = lParseSeq(b, p0, depth + 1); return [[tag, typ, sub], p] }
  if (typ === 13) {
    const [, , p1] = lReadHead(b, p0)
    const [sz, p2] = lReadSize(b, p1)
    lEnsure(b, p2, sz)
    return [[tag, typ, Buffer.from(b.subarray(p2, p2 + sz))], p2 + sz]
  }
  if (typ === 4 || typ === 5) {
    const sz = typ === 4 ? 4 : 8
    lEnsure(b, p0, sz)
    return [[tag, typ, Buffer.from(b.subarray(p0, p0 + sz))], p0 + sz]
  }
  throw new Error(`bad lossless jce typ ${typ} tag ${tag}`)
}

function lEncSize(n: number): Buffer {
  const t = n === 0 ? 12 : (n <= 127 ? 0 : (n <= 32767 ? 1 : 2))
  return lEncodeOne([0, t, n])
}

function lEncodeOne(f: JceField): Buffer {
  const [tag, typ, v] = f
  const parts: Buffer[] = []
  if (typ === 0 || typ === 1 || typ === 2 || typ === 3) {
    parts.push(lHeadBytes(typ, tag))
    const b = Buffer.alloc(INT_SIZES[typ] as number)
    if (INT_SIZES[typ] === 8) b.writeBigInt64BE(BigInt(v as number))
    else b.writeIntBE(Number(v), 0, INT_SIZES[typ] as number)
    parts.push(b)
  } else if (typ === 12) parts.push(lHeadBytes(12, tag))
  else if (typ === 6 || typ === 7) {
    const data = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8')
    parts.push(lHeadBytes(typ, tag))
    if (typ === 6) parts.push(Buffer.from([data.length]))
    else { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); parts.push(l) }
    parts.push(data)
  } else if (typ === 8) {
    const pairs = v as JceMapPair[]
    parts.push(lHeadBytes(8, tag), lEncSize(pairs.length))
    for (const [kf, vf] of pairs) parts.push(lEncodeOne(kf), lEncodeOne(vf))
  } else if (typ === 9) {
    const items = v as JceField[]
    parts.push(lHeadBytes(9, tag), lEncSize(items.length))
    for (const it of items) parts.push(lEncodeOne(it))
  } else if (typ === 10) {
    parts.push(lHeadBytes(10, tag), lEncodeSeq(v as JceField[]), Buffer.from([0x0b]))
  } else if (typ === 13) {
    parts.push(lHeadBytes(13, tag), Buffer.from([0]), lEncSize((v as Buffer).length), v as Buffer)
  } else if (typ === 4 || typ === 5) {
    parts.push(lHeadBytes(typ, tag), v as Buffer)
  }
  return Buffer.concat(parts)
}

export function lEncodeSeq(seq: JceField[]): Buffer {
  return Buffer.concat(seq.map(lEncodeOne))
}

/** 修改顶层某个 map tag 中的指定整数键值（保持 key 与 value 原 JCE tag 与顺序，仅改字符串值）。 */
export function patchTopMapStringValues(seq: JceField[], mapTag: number, updates: Record<string, string>): void {
  for (let i = 0; i < seq.length; i++) {
    const f = seq[i] as JceField
    if (f[0] !== mapTag || f[1] !== 8 || !Array.isArray(f[2])) continue
    const pairs = f[2] as JceMapPair[]
    const next = pairs.map(([k, v]) => {
      const ks = k[2] instanceof Buffer ? (k[2] as Buffer).toString('utf8') : String(k[2])
      if (!Object.prototype.hasOwnProperty.call(updates, ks)) return [k, v] as JceMapPair
      const buf = Buffer.from(updates[ks] as string, 'utf8')
      const valTyp = buf.length < 256 ? 6 : 7
      return [k, [v[0], valTyp, buf]] as JceMapPair
    })
    seq[i] = [mapTag, 8, next]
  }
}

/** 生成带 Luhn 校验位的图灵 guid（32 位数字，含当前 UTC+8 时间，设备级生成一次后应固定保存）。 */
export function makeGuid(nowMs = Date.now(), randomIntFn: (maxExclusive: number) => number = (m) => crypto.randomInt(m)): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  const d8 = new Date(nowMs + 8 * 3600_000)
  const ymd = `${String(d8.getUTCFullYear()).slice(-2)}${pad(d8.getUTCMonth() + 1)}${pad(d8.getUTCDate())}${pad(d8.getUTCHours())}${pad(d8.getUTCMinutes())}${pad(d8.getUTCSeconds())}`
  const rnd = randomIntFn(10_000_000_000)
  const body = `030292` + ymd + `00` + String(rnd).padStart(10, '0') + '0'
  const sb = body.split('').map(c => c.charCodeAt(0) - 48).reverse()
  for (let i = 1; i < sb.length; i += 2) sb[i] = (sb[i] as number) * 2
  let s = 0
  for (const v of sb) s += (v % 10) + Math.floor(v / 10)
  return body + String((10 - (s % 10)) % 10)
}

// ---------------- m 结构封装与 v3: 拼装/自校验 ----------------

function buildMInnerStruct(): Buffer {
  const w = new JceWriter()
  w.wInt(0, 0)
  w.wStructBegin(1); w.wInt(0, 0); w.wStr('', 1); w.wStr('', 2); w.wStr('', 3); w.wInt(0, 4); w.wStructEnd()
  w.wMapBegin(2); w.wInt(0, 0)
  w.wStructBegin(3); w.wStr('', 0); w.wStr('', 1); w.wStructEnd()
  w.wStructBegin(8); w.wStr('', 0); w.wStr('', 2); w.wInt(0, 3); w.wStr('', 4); w.wStr('', 5); w.wStructEnd()
  return w.b
}

export interface MMapInput {
  model: string
  brand: string
  channel: string
  packageName: string
}

export function buildMBytes(input: MMapInput, tsMs: number, serverTokenB: string): Buffer {
  const w = new JceWriter()
  w.wMapBegin(0)
  const entries: [number, string][] = [
    [2, input.model], [1, input.brand], [3, input.channel], [4, input.packageName],
  ]
  w.wInt(entries.length, 0)
  for (const [k, v] of entries) { w.wByte(k, 0); w.wStr(v, 1) }
  w.wLong(tsMs, 1)
  if (serverTokenB) w.wStr(serverTokenB, 3)
  w.wStructBegin(4); w.parts.push(buildMInnerStruct()); w.wStructEnd()
  return w.b
}

export function wrapV3Core(mBytes: Buffer, tsMs: number): string {
  const tsBuf = Buffer.alloc(8)
  tsBuf.writeBigUInt64BE(BigInt(tsMs))
  const key24 = Buffer.concat([V3_KEY_PREFIX, tsBuf])
  const payload = Buffer.concat([Buffer.from([2]), mBytes])
  const comp = zlib.deflateSync(payload)
  const enc = xxteaEncrypt(comp, key24)
  return 'v3:' + Buffer.concat([Buffer.from([0]), tsBuf, enc]).toString('base64')
}

export function buildV3Token(mBytes: Buffer, tsMs: number, sessionFKey: string, profile: Record<string, string>): string {
  const v3Part = wrapV3Core(mBytes, tsMs)
  const ordered: Record<string, string> = {}
  for (const k of Object.keys(profile).map(Number).sort((a, b) => a - b)) ordered[String(k)] = String(profile[k])
  const js = JSON.stringify(ordered).replace(/\//g, '\\/')
  const comp = zlib.deflateSync(Buffer.from(js, 'utf8'))
  const key = crypto.createHash('sha256').update(sessionFKey || '').digest()
  const iv = Buffer.from(randAlnum(16), 'utf8')
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv)
  const ct = Buffer.concat([cipher.update(comp), cipher.final()])
  return v3Part + '#0#' + Buffer.concat([iv, ct]).toString('base64')
}

export interface V3SelfVerifyResult {
  ok: boolean
  error?: string
  tsMs?: number
  mMap?: Record<string, string>
  profile?: Record<string, string>
}

export function verifyTokenSelf(tok: string, expectedFKey: string, expectedTokenB?: string): V3SelfVerifyResult {
  try {
    if (!tok.startsWith('v3:') || !tok.includes('#0#')) return { ok: false, error: '缺少 v3: 前缀或 #0# 后缀' }
    const [v3part, suf] = tok.slice(3).split('#0#')
    const raw = Buffer.from(v3part as string, 'base64')
    if (raw.length < 12 || raw[0] !== 0) return { ok: false, error: 'v3 外层标记非法' }
    const tsMs = Number(raw.readBigUInt64BE(1))
    const key24 = Buffer.concat([V3_KEY_PREFIX, raw.subarray(1, 9)])
    const dec = xxteaDecrypt(raw.subarray(9), key24)
    if (!dec) return { ok: false, error: 'XXTEA 解密失败' }
    const plain = zlib.inflateSync(dec, { maxOutputLength: MAX_INFLATE_BYTES })
    if (plain[0] !== 2) return { ok: false, error: 'm 版本前缀非法' }
    const mf = jceDecodeFields(plain.subarray(1))
    const mMap: Record<string, string> = {}
    for (const [k, v] of (mf[0] as [unknown, string][] | undefined) ?? []) mMap[String(k)] = String(v)
    if (expectedTokenB !== undefined && mf[3] !== expectedTokenB) return { ok: false, error: 'tokenB 不匹配' }
    const key = crypto.createHash('sha256').update(expectedFKey || '').digest()
    const sraw = Buffer.from(suf as string, 'base64')
    const d = crypto.createDecipheriv('aes-256-cbc', key, sraw.subarray(0, 16))
    const pt = Buffer.concat([d.update(sraw.subarray(16)), d.final()])
    const profile = JSON.parse(zlib.inflateSync(pt, { maxOutputLength: MAX_INFLATE_BYTES }).toString('utf8')) as Record<string, string>
    return { ok: true, tsMs, mMap, profile }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

// ---------------- 图灵盾会话（cmd 8123 / subcmd 18123） ----------------

export interface TuringIssueResult {
  ok: boolean
  tokenB?: string
  fKey?: string
  /** 服务端下发的 tokenB 有效期（秒），实测为 600。 */
  expireSeconds?: number
  sessionId?: string | null
  error?: string
}

export interface DeviceIdIssueResult {
  ok: boolean
  /** 服务端下发的设备标识缓存 "101"（K28，88 位 hex）。 */
  deviceId101?: string
  ttlSeconds?: number
  /** 响应 tag8 map 中服务端下发的扩展缓存项（内键 6/7/8/10 -> SP 104/105/106/110）。 */
  extra?: Record<string, string>
  error?: string
}

/**
 * 按 native `a209312`（序列化器 0x1965c）的精确 JCE schema 构造 `cmd=8117` 内层请求。
 * 顶层裸字段：tag0 long ts、tag1 map<int,string> 环境 map、tag2 int 0、tag3 版本 struct、
 * tag4 struct(2 string)、tag5 struct、tag6 map、tag7 map。
 */
export function buildDeviceIdRequestInner(envMap: Record<number, string>, tsMs = Date.now(), channel = TURING_CHANNEL_DEFAULT): Buffer {
  const w = new JceWriter()
  w.wLong(tsMs, 0)
  const keys = Object.keys(envMap).map(Number).filter(n => Number.isFinite(n)).sort((a, b) => a - b)
  w.wMapBegin(1)
  w.wInt(keys.length, 0)
  for (const k of keys) { w.wInt(k, 0); w.wStr(String(envMap[k]), 1) }
  w.head(12, 2)
  w.wStructBegin(3)
  w.wInt(TURING_SDK_VERSION_CODE, 0)
  w.wStr('v2.93.12', 1)
  w.wStr('DBCED5407B6C91FB', 2)
  w.wStr(channel, 3)
  w.wByte(2, 4)
  w.wStructEnd()
  w.wStructBegin(4); w.wStr('0', 0); w.wStr('', 1); w.wStructEnd()
  w.wStructBegin(5); w.wStr('', 0); w.wStr('', 2); w.head(12, 3); w.wStr('', 4); w.wStr('', 5); w.wStructEnd()
  w.wMapBegin(6); w.wInt(0, 0)
  w.wMapBegin(7); w.wInt(0, 0)
  return w.b
}

export interface TuringSessionOptions {
  url?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** 可选 undici Dispatcher（如 ProxyAgent），用于指定请求图灵的代理出口；不传则直连。 */
  dispatcher?: unknown
}

export class TuringSession {
  private bCounter = 1
  private cCounter = 1
  guid: string
  private randomKey = Buffer.from(randAlnum(16), 'utf8')
  private m2Bytes: Buffer | null = null
  private sessionId: string | null = null
  private readonly url: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly dispatcher?: unknown

  constructor(opts: TuringSessionOptions = {}, guid?: string) {
    this.url = opts.url ?? TURING_SERVER_URL
    this.timeoutMs = opts.timeoutMs ?? 20_000
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.dispatcher = opts.dispatcher
    this.guid = guid ?? makeGuid()
    this.resetKey()
  }

  resetKey(): void {
    this.randomKey = Buffer.from(randAlnum(16), 'utf8')
    const rsaPub = crypto.createPublicKey({ key: Buffer.from(RSA_PUBKEY_B64, 'base64'), format: 'der', type: 'spki' })
    const enc = crypto.publicEncrypt({ key: rsaPub, padding: crypto.constants.RSA_PKCS1_PADDING }, this.randomKey)
    const w = new JceWriter()
    w.wInt(1, 0); w.wBytes(enc, 1); w.wStr(TURING_APP_ID_LABEL, 2)
    this.m2Bytes = w.b
    this.sessionId = null
  }

  buildPacket(innerReq: Buffer, cmd = 8123): Buffer {
    this.bCounter = this.bCounter >= 2_147_483_647 ? 1 : this.bCounter + 1
    const gw = new JceWriter()
    gw.wInt(cmd, 0); gw.wInt(this.bCounter, 1); gw.wBytes(innerReq, 3)
    this.cCounter = this.cCounter >= 2_147_483_647 ? 1 : this.cCounter + 1
    const mw = new JceWriter()
    mw.wInt(2, 0); mw.wInt(0, 1); mw.wStr(this.guid, 2); mw.wStr('', 3)
    if (this.sessionId !== null) mw.wStr(this.sessionId, 4)
    mw.wInt(TURING_SDK_VERSION_CODE, 5); mw.wStr('', 9)
    const sw = new JceWriter()
    sw.wInt(this.cCounter, 0)
    sw.wStructBegin(2); sw.parts.push(mw.b); sw.wStructEnd()
    sw.head(9, 3); sw.wInt(1, 0); sw.wStructBegin(0); sw.parts.push(gw.b); sw.wStructEnd()
    const rawBody = sw.b
    let compFlag = 1, payload = rawBody
    if (rawBody.length > 50) {
      const comp = zlib.deflateSync(rawBody)
      if (comp.length < rawBody.length) { compFlag = 0; payload = comp }
    }
    const enc = xxteaEncrypt(payload, this.randomKey)
    const ow = new JceWriter()
    ow.wStructBegin(0)
    if (this.sessionId !== null) ow.wStr(this.sessionId, 1)
    if (compFlag !== 0) ow.wInt(compFlag, 2)
    ow.wStr(this.guid, 3); ow.wInt(1, 4); ow.wInt(this.cCounter, 5)
    ow.wStructEnd()
    if (this.m2Bytes) ow.wBytes(this.m2Bytes, 1)
    ow.wBytes(enc, 2)
    return ow.b
  }

  /** 解包一层图灵响应（重试/重握手逻辑封装在 requestTokenB 内，本方法对单次响应解包返回对象）。 */
  parseResponse(buf: Buffer, subcmd = 18123): { needRehandshake?: boolean; inner?: Buffer; error?: string } {
    const outer = jceDecodeFields(buf)
    const st = outer[0] as Record<number, number> | undefined
    if (!st || typeof st !== 'object') return { error: '外层响应缺少 struct 0' }
    const flags = Number(st[0] ?? 0), status = Number(st[1] ?? 0)
    if (status === 2) return { needRehandshake: true }
    if (status !== 0) return { error: `外层状态码非零: ${status}` }
    const sessUpd = outer[1]
    if (Buffer.isBuffer(sessUpd) && sessUpd.length > 0) {
      const u0 = jceDecodeFields(sessUpd)
      if (typeof u0[0] === 'string' && u0[0]) { this.sessionId = u0[0]; this.m2Bytes = null }
    }
    const encBody = outer[2]
    if (!Buffer.isBuffer(encBody) || encBody.length === 0) return { error: '外层响应缺少加密体' }
    let bodyDec: Buffer | null = Buffer.from(encBody)
    if ((flags & 2) === 0) bodyDec = xxteaDecrypt(bodyDec, this.randomKey)
    if (!bodyDec || bodyDec.length === 0) return { error: 'XXTEA 解密响应体失败' }
    if ((flags & 1) === 0) bodyDec = zlib.inflateSync(bodyDec, { maxOutputLength: MAX_INFLATE_BYTES })
    const v0 = jceDecodeFields(bodyDec)
    const items = (v0[2] as Record<number, unknown>[] | undefined) ?? []
    const found = items.find(it => Number(it[0]) === subcmd)
    if (!found) return { error: '未找到匹配的子命令响应 ' + subcmd }
    if (Number(found[3] ?? 0) !== 0 || Number(found[4] ?? 0) !== 0) {
      return { error: `子命令错误码: ${found[3]}, ${found[4]}` }
    }
    if (!Buffer.isBuffer(found[5])) return { error: '子命令响应缺少内部载荷' }
    return { inner: found[5] }
  }

  /** 通用请求：发送 innerReq 并返回外层匹配 subcmd 且业务通道成功的内层载荷字节（不绑定特定业务 schema）。 */
  async requestRaw(
    innerReq: Buffer,
    opts: { cmd?: number; subcmd?: number; maxAttempts?: number; signal?: AbortSignal } = {},
  ): Promise<{ ok: boolean; inner?: Buffer; error?: string }> {
    const cmd = opts.cmd ?? 8123
    const subcmd = opts.subcmd ?? 18123
    const maxAttempts = opts.maxAttempts ?? 3
    const externalSignal = opts.signal
    let lastError = '未知错误'
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (externalSignal?.aborted) return { ok: false, error: '已取消' }
      const packet = this.buildPacket(innerReq, cmd)
      const ctrl = new AbortController()
      const onExternalAbort = () => ctrl.abort()
      if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs)
      try {
        const res = await this.fetchImpl(this.url, {
          method: 'POST',
          headers: {
            'Pragma': 'no-cache', 'Cache-Control': 'no-cache', 'User-Agent': 'Turing', 'Accept': '*/*',
            'Accept-Charset': 'utf-8', 'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(packet),
          signal: ctrl.signal,
          ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
        } as RequestInit)
        if (res.status !== 200) { lastError = `HTTP ${res.status}`; continue }
        const clHeader = res.headers.get('content-length')
        if (clHeader !== null && /^\d+$/.test(clHeader.trim()) && Number(clHeader.trim()) > MAX_RESPONSE_BYTES) {
          lastError = `响应体超过上限 (${MAX_RESPONSE_BYTES} B)`
          break
        }
        let bodyBuf: Buffer
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader()
          const chunks: Uint8Array[] = []
          let total = 0
          let tooLarge = false
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              if (!value) continue
              total += value.byteLength
              if (total > MAX_RESPONSE_BYTES) {
                tooLarge = true
                await reader.cancel().catch(() => undefined)
                break
              }
              chunks.push(value)
            }
          } finally {
            reader.releaseLock()
          }
          if (tooLarge) {
            lastError = `响应体超过上限 (${MAX_RESPONSE_BYTES} B)`
            break
          }
          bodyBuf = Buffer.concat(chunks.map((c) => Buffer.from(c)))
        } else {
          const ab = await res.arrayBuffer()
          if (ab.byteLength > MAX_RESPONSE_BYTES) {
            lastError = `响应体超过上限 (${MAX_RESPONSE_BYTES} B)`
            break
          }
          bodyBuf = Buffer.from(ab)
        }
        const parsed = this.parseResponse(bodyBuf, subcmd)
        if (parsed.needRehandshake) { this.resetKey(); lastError = '服务端要求重握手(status=2)'; continue }
        if (parsed.error || !parsed.inner) { lastError = parsed.error ?? '空响应'; break }
        return { ok: true, inner: parsed.inner }
      } catch (e) {
        if (externalSignal?.aborted) return { ok: false, error: '已取消' }
        lastError = e instanceof Error ? e.name + ': ' + e.message : String(e)
      } finally {
        clearTimeout(timer)
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
      }
    }
    return { ok: false, error: lastError }
  }

  /** 请求图灵盾为新设备标识缓存分配 `"101"`（cmd=8117, subcmd=18117）。 */
  async requestDeviceId(innerReq: Buffer, opts: { maxAttempts?: number; signal?: AbortSignal } = {}): Promise<DeviceIdIssueResult> {
    const raw = await this.requestRaw(innerReq, { cmd: 8117, subcmd: 18117, maxAttempts: opts.maxAttempts ?? 2, signal: opts.signal })
    if (!raw.ok || !raw.inner) return { ok: false, error: raw.error ?? '8117 请求失败' }
    try {
      const f = jceDecodeFields(raw.inner)
      const retRaw = Number(f[0] ?? -1)
      // 官方判据 min(0, ret)：非负即成功，负数才为失败
      const bizRet = Math.min(0, retRaw)
      if (bizRet < 0) return { ok: false, error: `8117 下发设备标识业务失败 ret=${bizRet}` }
      const id101 = typeof f[1] === 'string' ? f[1].trim() : ''
      if (!id101 || id101.length < 32 || !/^[0-9a-fA-F]+$/.test(id101)) {
        return { ok: false, error: `8117 返回的设备标识格式非法（长度 ${id101.length}）` }
      }
      const extra: Record<string, string> = {}
      if (Array.isArray(f[8])) {
        const mapKeyToSp: Record<number, string> = { 6: '104', 7: '105', 8: '106', 10: '110' }
        for (const [k, v] of f[8] as [unknown, unknown][]) {
          const spKey = mapKeyToSp[Number(k)]
          if (spKey && typeof v === 'string' && v) extra[spKey] = v
        }
      }
      const ttlSeconds = Number(f[6] ?? 14400) || 14400
      return { ok: true, deviceId101: id101, ttlSeconds, extra }
    } catch (e) {
      return { ok: false, error: '8117 响应解析失败: ' + (e instanceof Error ? e.message : String(e)) }
    }
  }

  async requestTokenB(gBytes: Buffer, opts: { cmd?: number; subcmd?: number; maxAttempts?: number; signal?: AbortSignal } = {}): Promise<TuringIssueResult> {
    const raw = await this.requestRaw(gBytes, opts)
    if (!raw.ok || !raw.inner) return { ok: false, error: raw.error ?? '请求失败' }
    try {
      const f = jceDecodeFields(raw.inner)
      const ret = Number(f[0] ?? -1)
      if (ret !== 0) return { ok: false, error: `图灵业务 ret=${ret}（对应 SDK 错误码 ${-2000 - ret}）` }
      const tokenB = typeof f[1] === 'string' ? f[1] : ''
      const fKey = typeof f[5] === 'string' ? f[5] : ''
      if (!tokenB || !fKey) return { ok: false, error: '图灵返回的 tokenB 或会话密钥为空' }
      return { ok: true, tokenB, fKey, expireSeconds: Number(f[3] ?? 600) || 600, sessionId: this.sessionId }
    } catch (e) {
      return { ok: false, error: '内层响应解析失败: ' + (e instanceof Error ? e.message : String(e)) }
    }
  }
}
