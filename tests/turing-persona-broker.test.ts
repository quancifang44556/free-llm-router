import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import test from 'node:test'

import {
  JceReader,
  JceWriter,
  lParseSeq,
  verifyTokenSelf,
} from '../src/server/turing-pure.ts'
import {
  buildGForPersona,
  createPersonaForUid,
  extractHardwareFromTemplate,
} from '../src/server/turing-persona.ts'
import { patchTopMapStringValues, lEncodeSeq } from '../src/server/turing-pure.ts'
import { G_TEMPLATE_RAW_B64 } from '../src/server/turing-g-template.ts'
import { TuringPersonaBroker } from '../src/server/turing-persona-broker.ts'
import {
  clearDeviceToken,
  configureDeviceTokenEnv,
  registerDeviceTokenFileReader,
  resetDeviceTokenStateForTests,
  resolveDeviceToken,
} from '../src/upstream/device-token.ts'
import { createFileReader } from '../src/server/device-token-node.ts'

/** 构造一个本地内存图灵 Mock（零网络请求）：返回 flags=2（未加密响应体，客户端协议支持）+ zlib 压缩的合法 JCE 响应。 */
function makeMockTuringFetch(state: { calls: number; failRet?: number | null; c8117?: number; c8123?: number; script?: ('8117' | '8123')[]; last101List?: string[] }) {
  let seq = 0
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    state.calls++
    assert.ok(init && init.body, '客户端必须携带加密请求体')
    const kind = state.script && state.script.length > 0 ? state.script.shift() as '8117' | '8123' : '8123'
    if (kind === '8117') state.c8117 = (state.c8117 ?? 0) + 1
    else state.c8123 = (state.c8123 ?? 0) + 1
    seq++
    const innerW = new JceWriter()
    if (kind === '8117') {
      innerW.wInt(state.failRet ? -Math.abs(state.failRet) : 1, 0)
      const id101 = '0101' + String(seq).padStart(6, '0') + 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'.slice(0, 76)
      if (state.last101List) state.last101List.push(id101)
      innerW.wStr(id101, 1)
      innerW.head(4, 2)
      const fb = Buffer.alloc(4); fb.writeFloatBE(1.5); innerW.parts.push(fb)
      innerW.wInt(14400, 6)
    } else {
      const tokenB = 'v2:mock-token-b-' + seq + '-' + Math.random().toString(36).slice(2, 12)
      const fKey = 'mock-f-key-32chars-' + String(seq).padStart(4, '0') + 'abcdef'
      innerW.wInt(state.failRet ?? 0, 0)
      if (!state.failRet) innerW.wStr(tokenB, 1)
      innerW.wInt(600, 3)
      if (!state.failRet) innerW.wStr(fKey, 5)
    }
    const innerBytes = innerW.b

    const fw = new JceWriter()
    fw.wInt(kind === '8117' ? 18117 : 18123, 0)
    fw.wInt(0, 3)
    fw.wInt(0, 4)
    fw.wBytes(innerBytes, 5)
    const bodyW = new JceWriter()
    bodyW.head(9, 2); bodyW.wInt(1, 0); bodyW.wStructBegin(0)
    bodyW.parts.push(fw.b); bodyW.wStructEnd()

    const ow = new JceWriter()
    ow.wStructBegin(0)
    ow.wInt(2, 0)
    ow.wInt(0, 1)
    ow.wStructEnd()
    ow.wBytes(zlib.deflateSync(bodyW.b), 2)
    return new Response(new Uint8Array(ow.b), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
  }) as typeof fetch
  return fetchImpl
}

function withTempDir(fn: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-persona-test-'))
    try { await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }
}

test('persona 派生确定性、多账号差异与 g 安全字段改写', () => {
  const p1 = createPersonaForUid('user_a_001', { guid: '03029226010112000000123456789012'.slice(0, 32) })
  const p1b = createPersonaForUid('user_a_001', { guid: p1.guid })
  const p2 = createPersonaForUid('user_b_002', { guid: p1.guid })
  assert.equal(p1.androidId, p1b.androidId)
  assert.equal(p1.personaId, p1b.personaId)
  assert.notEqual(p1.androidId, p2.androidId)
  assert.notEqual(p1.cacheId45, p2.cacheId45)
  assert.notEqual(p1.md5Hex26, p2.md5Hex26)
  assert.equal(p1.androidId.length, 16)
  assert.equal(p1.cacheId45.length, 32)
  assert.equal(p1.guid.length, 32)

  const g = buildGForPersona(p1, 1_799_000_000_000)
  const [seq] = lParseSeq(g)
  const map2 = seq.find(f => f[0] === 2)?.[2] as Array<[[number, number, unknown], [number, number, Buffer]]>
  const kv = new Map(map2.map(([k, v]) => [String(k[2]), v[2].toString('utf8')]))
  assert.equal(kv.get('48'), p1.androidId)
  assert.equal(kv.get('24'), p1.model)
  assert.equal(kv.get('45'), p1.cacheId45)
  // K28("28") 为脱敏占位，官方包名证书 MD5("107") 保持不变，且 tag2[129]/tag2[146] 按 persona 派生私网 IP
  assert.equal(kv.get('28'), '0'.repeat(88))
  assert.equal(kv.get('107'), 'com.tencent.workbuddy.app_53A212F17D3387BC86E24978F3B46C66')
  const g2 = buildGForPersona(p2, 1_799_000_000_000)
  const [seq2] = lParseSeq(g2)
  const map2b = seq2.find(f => f[0] === 2)?.[2] as Array<[[number, number, unknown], [number, number, Buffer]]>
  const kv2 = new Map(map2b.map(([k, v]) => [String(k[2]), v[2].toString('utf8')]))
  assert.notEqual(kv.get('129'), kv2.get('129'), '不同 persona 必须派生不同的虚拟私网网卡列表')
  assert.notEqual(kv.get('146'), kv2.get('146'), '不同 persona 必须派生不同的虚拟活跃网络')
  assert.match(kv.get('146') ?? '', /192\.168\.\d+\.\d+/)

  // 确认脱敏模板本身不含公网 IPv6、EUI-64（ff:fe）、rmnet_data 或真实非零 K28
  const rawTplStr = Buffer.from(G_TEMPLATE_RAW_B64, 'base64').toString('latin1')
  assert.equal(/ff:fe/i.test(rawTplStr), false, '模板不得包含 EUI-64 地址')
  assert.equal(/\b2[0-9a-f]{3}:[0-9a-f:]+/i.test(rawTplStr), false, '模板不得包含公网 IPv6 地址')
  assert.equal(rawTplStr.includes('rmnet_data'), false, '模板不得包含运营商接口记录')
})

test('JCE 安全边界加固：负长度 typ=13、超深嵌套、超大集合、截断缓冲与 >255 字节字符串动态编码', () => {
  // 1) typ=13 负长度（此前导致同步死循环）
  const negBytes = Buffer.from([0x0d, 0x00, 0x00, 0xff]) // tag0 bytes, head(0,0), int8=-1
  assert.throws(() => new JceReader(negBytes).readFields(false), /invalid jce bytes length|out of bounds/)
  assert.throws(() => lParseSeq(negBytes), /invalid lossless jce size|out of bounds/)

  // 2) 超大 map size
  const hugeMap = Buffer.from([0x08, 0x02, 0x00, 0x10, 0x00, 0x00]) // map size = 1048576
  assert.throws(() => new JceReader(hugeMap).readFields(false), /invalid jce map length|out of bounds/)
  assert.throws(() => lParseSeq(hugeMap), /invalid lossless jce collection size|out of bounds/)

  // 3) 嵌套深度超 32
  const deep = Buffer.concat([Buffer.alloc(40, 0x0a), Buffer.alloc(40, 0x0b)])
  assert.throws(() => new JceReader(deep).readFields(false), /max nesting depth/)
  assert.throws(() => lParseSeq(deep), /max nesting depth/)

  // 4) 截断字符串
  const trunc = Buffer.from([0x06, 0x10, 0x41, 0x42]) // len=16, only 2 bytes
  assert.throws(() => new JceReader(trunc).readFields(false), /out of bounds/)
  assert.throws(() => lParseSeq(trunc), /out of bounds/)

  // 5) patchTopMapStringValues > 255 字节自动升级为 JCE typ=7
  const raw = Buffer.from(G_TEMPLATE_RAW_B64, 'base64')
  const [seq] = lParseSeq(raw)
  const longVal = 'x'.repeat(320)
  patchTopMapStringValues(seq, 2, { '129': longVal })
  const reenc = lEncodeSeq(seq)
  const [seqAfter] = lParseSeq(reenc)
  const mapAfter = seqAfter.find(f => f[0] === 2)?.[2] as Array<[[number, number, unknown], [number, number, Buffer]]>
  const entry = mapAfter.find(([k]) => String(k[2]) === '129')
  assert.equal(entry?.[1][1], 7, '超过 255 字节的字符串必须编码为 JCE typ=7')
  assert.equal(entry?.[1][2].toString('utf8'), longVal)
})

test('多模板导入时 persona 机型画像自动从模板提取并与 g 自洽', () => {
  // 构造一份模拟第二款机型的本地测试模板（纯本地字节改写，不联网）
  const raw = Buffer.from(G_TEMPLATE_RAW_B64, 'base64')
  const [seq] = lParseSeq(raw)
  patchTopMapStringValues(seq, 2, {
    '24': '23127PN0CC',
    '23': 'Xiaomi',
    '42': 'Xiaomi',
    '14': '1440*3200',
    '163': '522',
    '8': 'Xiaomi/houji/houji:15/AQ3A.240812.002/OS2.0.101:user/release-keys',
  })
  const secondTplB64 = lEncodeSeq(seq).toString('base64')
  const hw = extractHardwareFromTemplate(secondTplB64)
  assert.equal(hw.model, '23127PN0CC')
  assert.equal(hw.product, 'houji')
  assert.equal(hw.device, 'houji')
  assert.equal(hw.buildId, 'AQ3A.240812.002')
  assert.equal(hw.resolution, '1440*3200')
  assert.equal(hw.dpi, '522')
  const p = createPersonaForUid('acct_tpl2', { templateRawBase64: secondTplB64, guid: '03029226010112000000123456789012'.slice(0, 32) })
  assert.equal(p.model, '23127PN0CC')
  assert.equal(p.resolution, '1440*3200')
  // 同模板下同 uid 派生两次画像与标识稳定一致
  const pAgain = createPersonaForUid('acct_tpl2', { templateRawBase64: secondTplB64, guid: p.guid })
  assert.equal(pAgain.personaId, p.personaId)
})

test('180 秒本地重签周期：tokenB 有效期内零网络重签，临期只重换 tokenB 不重换 K28，会话不落盘', withTempDir(async (dir) => {
  const mockState: { calls: number; c8117?: number; c8123?: number; script?: ('8117' | '8123')[] } = { calls: 0, script: ['8117', '8123'] }
  let fakeNow = 1_799_000_000_000
  const stateFile = path.join(dir, 'personas.json')
  const outDir = path.join(dir, 'out-tokens')
  const broker = new TuringPersonaBroker({
    stateFile,
    outDir,
    now: () => fakeNow,
    sleepImpl: async (ms) => { fakeNow += ms },
    fetchImpl: makeMockTuringFetch(mockState),
  })

  // 第一次：先申领独立 K28(8117)，再换 tokenB(8123)
  const r1 = await broker.ensureTokens(['acc_A'])
  assert.equal(r1[0]?.ok, true)
  assert.equal(r1[0]?.action, 'renewed')
  assert.equal(mockState.c8117, 1)
  assert.equal(mockState.c8123, 1)
  assert.equal(fs.readFileSync(path.join(outDir, 'acc_A.txt'), 'utf8').trim(), r1[0]?.token)
  const rawState = fs.readFileSync(stateFile, 'utf8')
  assert.ok(rawState.includes('deviceId101'), '持久化状态应保存 K28 以固定设备身份')
  assert.ok(!rawState.includes('mock-token-b-'), '状态文件绝不能写入 tokenB')
  assert.ok(!rawState.includes('#0#'), '状态文件绝不能写入 v3 令牌')

  // 前进 180 秒：本地重签，零网络调用
  fakeNow += 180_000
  const rMid = await broker.ensureTokens(['acc_A'])
  assert.equal(rMid[0]?.action, 'reminted')
  assert.notEqual(rMid[0]?.token, r1[0]?.token)
  assert.equal(mockState.calls, 2, '180 秒周期在 tokenB 未临期时应纯本地重签')

  // 再前进到 360 秒（已达 tokenB 临期阈值 600-240）：重换 8123，但 K28 4 小时远未到期不重申领
  fakeNow += 180_000
  const rRenew = await broker.ensureTokens(['acc_A'])
  assert.equal(rRenew[0]?.action, 'renewed')
  assert.equal(mockState.c8123, 2, 'tokenB 临期只应重换 tokenB')
  assert.equal(mockState.c8117, 1, 'K28 仍在 4 小时有效期内不得重复申领')

  // 校验 persona 与 K28 在重启后固定不漂移
  const pBefore = broker.getPersona('acc_A')
  const broker2 = new TuringPersonaBroker({
    stateFile,
    now: () => fakeNow,
    sleepImpl: async () => {},
    fetchImpl: makeMockTuringFetch(mockState),
  })
  const pAfter = broker2.getPersona('acc_A')
  assert.equal(pAfter?.guid, pBefore?.guid, '重启后 persona guid 必须固定')
  assert.equal(pAfter?.androidId, pBefore?.androidId, '重启后 Android ID 必须固定')
  assert.equal(pAfter?.deviceId101, pBefore?.deviceId101, '重启后 K28 设备身份必须固定')
}))

test('多账号按号文件与网关 createFileReader / resolveDeviceToken 隔离对接，失败不覆盖旧文件', withTempDir(async (dir) => {
  resetDeviceTokenStateForTests()
  try {
    const mockState: { calls: number; failRet: number | null; script?: ('8117' | '8123')[]; last101List?: string[] } = { calls: 0, failRet: null, script: ['8117', '8123', '8117', '8123', '8117', '8123'], last101List: [] }
    const outDir = path.join(dir, 'device-tokens')
    let fakeNow = 1_799_000_100_000
    const broker = new TuringPersonaBroker({
      stateFile: path.join(dir, 'personas.json'),
      outDir,
      now: () => fakeNow,
      accountIntervalMs: 0,
      sleepImpl: async () => {},
      fetchImpl: makeMockTuringFetch(mockState),
    })
    const results = await broker.ensureTokens(['buddy:uid001', 'uid002', 'uid003'])
    assert.ok(results.every(r => r.ok), JSON.stringify(results))

    const t1 = fs.readFileSync(path.join(outDir, 'uid001.txt'), 'utf8').trim()
    const t2 = fs.readFileSync(path.join(outDir, 'uid002.txt'), 'utf8').trim()
    const t3 = fs.readFileSync(path.join(outDir, 'uid003.txt'), 'utf8').trim()
    assert.notEqual(t1, t2)
    assert.notEqual(t2, t3)

    // 接入项目真实的按号文件热读与 resolveDeviceToken
    const reader = createFileReader(outDir)
    registerDeviceTokenFileReader(reader)
    configureDeviceTokenEnv({ maxAgeSeconds: 0 })
    clearDeviceToken({ all: true })

    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'uid001' }), t1)
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'uid002' }), t2)
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'uid003' }), t3)
    // 国内版别名归一：buddy: 前缀指向同一份按号文件
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'buddy:uid002' }), t2)
    // 未配置国际版令牌时不向 global 注入国内 token
    assert.equal(resolveDeviceToken({ realm: 'global', uid: 'uid001' }), undefined)

    // 图灵失败且 token_b 会话已到临期必须重换时：保留旧文件不覆盖
    fakeNow += 500_000
    mockState.script = ['8123']
    mockState.failRet = 1
    const failed = await broker.ensureTokens(['uid001'])
    assert.equal(failed[0]?.ok, false)
    assert.equal(fs.readFileSync(path.join(outDir, 'uid001.txt'), 'utf8').trim(), t1)

    // 自校验与 persona 绑定一致性检查
    const pA = broker.getPersona('uid001')
    const rawV3 = t1.slice(3).split('#0#')[0] ?? ''
    assert.ok(rawV3.startsWith('A'), 'v3 二进制完整档以 A 开头')
    assert.ok(pA && t1.length > 1000)
    void verifyTokenSelf
  } finally {
    resetDeviceTokenStateForTests()
  }
}))
