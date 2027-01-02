/**
 * 按账号绑定的图灵盾设备档案（DevicePersona）与 `g` 模板无损改写。
 *
 * 已实测确认的图灵服务端约束（2027-01 实测）：
 * - 单独修改 Android ID（tag2["48"]）、K45 缓存标识（tag2["45"]）、MD5 标识（tag2["26"]）、
 *   tag5["10"]/["12"]、tag6["2"] 均返回 ret=0 并签发有效 tokenB；
 * - tag2["28"]（K28，原生 SharedPreferences 键 "101"）是图灵服务端下发的加密设备身份缓存，
 *   随机伪造返回 ret=11、缺失返回 ret=15，因此纯协议模式下**必须保留所属模板自带的原值**；
 *   若要实现图灵主键级设备隔离（不同 K28），给不同账号绑定来自不同真机/不同注册实例采集的模板即可；
 * - tag2["107"] 是官方包名+证书 MD5，绝不改动。
 */

import crypto from 'node:crypto'
import {
  G_TEMPLATE_RAW_B64,
} from './turing-g-template.js'
import {
  TURING_CHANNEL_DEFAULT,
  lEncodeSeq,
  lParseSeq,
  makeGuid,
  patchTopMapStringValues,
  type JceField,
} from './turing-pure.js'

export const OFFICIAL_WB_PACKAGE = 'com.tencent.workbuddy.app'

export interface DevicePersona {
  /** 绑定的目标账号 bareUid（仅作标签，不参与指纹算法）。 */
  boundUid: string
  /** 稳定设备档案 ID（指纹参数哈希前 12 位，非 token）。 */
  personaId: string
  /** 设备级 GUID（首次创建后持久化固定，含 Luhn 校验位）。 */
  guid: string
  model: string
  brand: string
  manufacturer: string
  product: string
  device: string
  board: string
  androidRelease: string
  sdk: string
  buildId: string
  buildFingerprint: string
  resolution: string
  dpi: string
  memMb: string
  batteryMah: string
  androidId: string
  cacheId45: string
  md5Hex26: string
  tag5Hex18: string
  tag5Hex12: string
  tag6Id2: string
  /** 使用的 `g` 模板（标准 base64 原始 JCE），默认同基准模板；不同模板可携带各自原生的 K28。 */
  templateRawBase64: string
  /** 该虚拟设备专属的服务端下发 K28（SP "101"）；未设置时回退用模板原值。持久化固定以保持设备身份稳定。 */
  deviceId101?: string
  /** 该 K28 的到期时刻（毫秒时间戳）。 */
  deviceId101ExpiresAt?: number
}

function hexFromSeed(seed: string, bytes: number): string {
  let out = ''
  let counter = 0
  while (out.length < bytes * 2) {
    out += crypto.createHash('sha256').update(`${seed}:${counter}`).digest('hex')
    counter++
  }
  return out.slice(0, bytes * 2)
}

/** 从模板 `g` 的 tag2 map 中提取硬件画像，使不同真机模板的 profile 与模板完全自洽。 */
export function extractHardwareFromTemplate(templateRawBase64: string): Pick<
  DevicePersona, 'model' | 'brand' | 'manufacturer' | 'product' | 'device' | 'board' | 'androidRelease' | 'sdk' | 'buildId' | 'buildFingerprint' | 'resolution' | 'dpi' | 'batteryMah'
> {
  const raw = Buffer.from(templateRawBase64, 'base64')
  const [seq] = lParseSeq(raw)
  const kv = new Map<string, string>()
  for (const f of seq) {
    if (f[0] === 2 && f[1] === 8 && Array.isArray(f[2])) {
      for (const [k, v] of f[2] as Array<[[number, number, unknown], [number, number, unknown]]>) {
        const ks = k[2] instanceof Buffer ? (k[2] as Buffer).toString('utf8') : String(k[2])
        const vs = v[2] instanceof Buffer ? (v[2] as Buffer).toString('utf8') : String(v[2])
        kv.set(ks, vs)
      }
    }
  }
  const model = kv.get('24') || '2509FPN0BC'
  const brand = kv.get('23') || 'Xiaomi'
  const manufacturer = kv.get('42') || brand
  const androidRelease = kv.get('25') || '16'
  const buildFingerprint = kv.get('8') || ''
  let product = kv.get('product') || ''
  let device = ''
  let buildId = ''
  // fingerprint 形如 brand/product/device:release/buildId/incremental:user/release-keys
  const fpMatch = /^([^/]+)\/([^/]+)\/([^:]+):([^/]+)\/([^/]+)\//.exec(buildFingerprint)
  if (fpMatch) {
    product = fpMatch[2] as string
    device = fpMatch[3] as string
    buildId = fpMatch[5] as string
  }
  if (!product) product = model === '2509FPN0BC' ? 'popsicle' : 'generic'
  if (!device) device = product
  if (!buildId) buildId = 'BP2A.250605.031.A3'
  // board 硬件平台代号无法从模板直接读出；对已知原生模板机型使用已验证代号，其它机型保守留空（模板原 profile 里有值）
  const knownBoards: Record<string, string> = { '2509FPN0BC': 'canoe' }
  const batteryRaw = (kv.get('13') || '7500').replace(/\.0$/, '')
  return {
    model,
    brand,
    manufacturer,
    product,
    device,
    board: knownBoards[model] ?? '',
    androidRelease,
    sdk: kv.get('33') || '36',
    buildId,
    buildFingerprint: buildFingerprint || `${brand}/${product}/${device}:${androidRelease}/${buildId}:user/release-keys`,
    resolution: (kv.get('14') || '1200*2608').replace(/x/g, '*'),
    dpi: kv.get('163') || '480',
    batteryMah: /^\d+$/.test(batteryRaw) ? batteryRaw : '7500',
  }
}

/**
 * 为一个国内版账号生成确定性的设备指纹参数（同一 uid + salt + 模板永远得到相同标识参数）。
 * 机型画像默认直接从 templateRawBase64 提取（与模板完全一致，杜绝跨机型矛盾）；
 * guid 若未显式传入则现场生成（由调用方持久化保存，之后固定复用）。
 */
export function createPersonaForUid(
  bareUid: string,
  opts: { salt?: string; guid?: string; nowMs?: number; templateRawBase64?: string } = {},
): DevicePersona {
  const salt = opts.salt || 'flr-persona-default-salt'
  const seed = `flr-persona-v1:${salt}:${bareUid}`
  const tpl = opts.templateRawBase64 ?? G_TEMPLATE_RAW_B64
  const hw = extractHardwareFromTemplate(tpl)
  const p: DevicePersona = {
    boundUid: bareUid,
    personaId: '',
    guid: opts.guid ?? makeGuid(opts.nowMs ?? Date.now()),
    ...hw,
    // board 若模板对应已知机型已填充，否则给一个不影响交叉一致性的空串（原生部分环境该项也可空）
    memMb: modelMemMb(hw.model),
    androidId: hexFromSeed(`${seed}:android-id`, 8),
    cacheId45: '00000000' + hexFromSeed(`${seed}:cache-45`, 12),
    md5Hex26: hexFromSeed(`${seed}:md5-26`, 16),
    tag5Hex18: '01' + hexFromSeed(`${seed}:tag5-10`, 8),
    tag5Hex12: hexFromSeed(`${seed}:tag5-12`, 8),
    tag6Id2: hexFromSeed(`${seed}:tag6-2`, 8),
    templateRawBase64: tpl,
  }
  p.personaId = crypto.createHash('sha256').update(JSON.stringify({ ...p, personaId: '', guid: '' })).digest('hex').slice(0, 12)
  return p
}

function modelMemMb(model: string): string {
  if (model === '2509FPN0BC') return '15730'
  return '12126'
}

/** 用 persona 的指纹参数改写 `g` 模板（保留模板原生的 K28 与官方证书 MD5）。 */
export function buildGForPersona(persona: DevicePersona, tsMs: number, channel = TURING_CHANNEL_DEFAULT): Buffer {
  const raw = Buffer.from(persona.templateRawBase64, 'base64')
  const [seq] = lParseSeq(raw)
  for (let i = 0; i < seq.length; i++) {
    const f = seq[i] as JceField
    if (f[0] === 0) { seq[i] = [0, 3, tsMs]; continue }
    if (f[0] === 1 && f[1] === 10 && Array.isArray(f[2])) {
      const sub = (f[2] as JceField[]).map(sf => sf[0] === 3 ? [3, sf[1], Buffer.from(channel, 'utf8')] as JceField : sf)
      seq[i] = [1, 10, sub]
    }
  }
  const aid = /^[0-9a-fA-F]{12,}$/.test(persona.androidId) ? persona.androidId : '0011223344556677'
  const octet3 = 10 + (parseInt(aid.slice(0, 2), 16) % 220)
  const octet4 = 10 + (parseInt(aid.slice(2, 4), 16) % 220)
  const lanIp = `192.168.${octet3}.${octet4}`
  const lanGw = `192.168.${octet3}.1`
  const llWlan = `fe80::a${aid.slice(4, 7)}:${aid.slice(7, 11)}%wlan0`
  const llDummy = `fe80::b${aid.slice(4, 7)}:${aid.slice(7, 11)}%dummy0`
  const netList129 = `2,wlan0;4163;2;${llWlan};${lanIp},dummy0;195;1;${llDummy}`
  const activeNet146 = `2,100000000000,wlan0,${llWlan};${lanIp},${lanGw}`
  patchTopMapStringValues(seq, 2, {
    '24': persona.model,
    '23': persona.brand,
    '42': persona.manufacturer,
    '25': persona.androidRelease,
    '33': persona.sdk,
    '14': persona.resolution,
    '163': persona.dpi,
    '8': persona.buildFingerprint,
    '48': persona.androidId,
    '45': persona.cacheId45,
    '26': persona.md5Hex26,
    '129': netList129,
    '146': activeNet146,
    // 若该账号已领到专属 K28 则注入替换；未注入时保留模板占位
    ...(persona.deviceId101 ? { '28': persona.deviceId101 } : {}),
  })
  patchTopMapStringValues(seq, 5, {
    '10': persona.tag5Hex18,
    '12': persona.tag5Hex12,
  })
  patchTopMapStringValues(seq, 6, { '2': persona.tag6Id2 })
  return lEncodeSeq(seq)
}

/** 从已生成的 `g` 字节中提取顶层 `tag2` 环境 map（整数键 -> 字符串值），供 8117 请求复用环境信息。 */
export function extractEnvMapFromG(gBytes: Buffer): Record<number, string> {
  const [seq] = lParseSeq(gBytes)
  const out: Record<number, string> = {}
  for (const f of seq) {
    if (f[0] === 2 && f[1] === 8 && Array.isArray(f[2])) {
      for (const pair of f[2] as Array<[[number, number, unknown], [number, number, unknown]]>) {
        if (!Array.isArray(pair) || pair.length !== 2) continue
        const k = pair[0][2]
        const v = pair[1][2]
        const kn = typeof k === 'number' ? k : Number(k)
        const vs = v instanceof Buffer ? (v as Buffer).toString('utf8') : String(v)
        if (Number.isFinite(kn)) out[kn] = vs
      }
    }
  }
  return out
}

/** 生成 `#0#` 后缀里的环境摘要 JSON map，与 `g` 中的机型/Android 版本/分辨率/Android ID 保持自洽。 */
export function buildProfileForPersona(
  persona: DevicePersona,
  nowMs: number,
  packageName = OFFICIAL_WB_PACKAGE,
  channel = TURING_CHANNEL_DEFAULT,
): Record<string, string> {
  void channel
  const uptimeMs = 4_200_000 + (parseInt(persona.androidId.slice(0, 4), 16) % 600_000)
  const m: Record<string, string | number> = {
    1: persona.product,
    2: persona.model,
    3: persona.device,
    4: persona.brand,
    5: persona.androidRelease,
    6: persona.androidId,
    10: `Mozilla/5.0 (Linux; Android ${persona.androidRelease}; ${persona.model} Build/${persona.buildId}; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/159.0.8154.107 Mobile Safari/537.36`,
    11: 'GMT+08:00',
    12: 'WiFi',
    14: 'yes',
    15: packageName,
    16: '2.15.0',
    17: persona.board,
    18: persona.model === '2509FPN0BC' ? 'MPSS.DE.9.0-CN-3782be04b8,MPSS.DE.9.0-CN-3782be04b8' : '',
    19: persona.brand,
    20: '8',
    21: String(3_600_000 - 20_000 - (parseInt(persona.androidId.slice(4, 8), 16) % 100_000)),
    22: 'good',
    23: persona.batteryMah,
    24: 'discharging',
    26: '4129',
    27: '338',
    28: persona.resolution,
    29: '38',
    30: persona.memMb,
    31: 'yes',
    32: String(nowMs - uptimeMs),
    33: String(uptimeMs),
    34: 'unknown',
    35: 'zh',
    36: 'unknown',
    37: '76',
    38: '6',
    39: '3',
    40: '4',
    41: '32',
    42: '4',
    43: 'zh',
    44: '46000',
    45: '46002',
    46: String(nowMs),
    47: 'arm64-v8a',
    48: 'type=1:name=icm4x6xx Accelerometer Non-wakeup:vendor=TDK-Invensense:resolution=0.0047884034,type=2:name=ak0991x Magnetometer Non-wakeup:vendor=akm:resolution=0.15',
    50: persona.dpi,
  }
  const out: Record<string, string> = {}
  for (const k of Object.keys(m).map(Number).sort((a, b) => a - b)) out[String(k)] = String(m[k] as string | number)
  return out
}
