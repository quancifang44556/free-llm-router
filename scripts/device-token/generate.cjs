#!/usr/bin/env node
'use strict';
/**
 * free-llm-router 外部设备令牌供给器（X-Device-Token）：
 * 调用官方 WorkBuddy 桌面端自带的 native/turing-sdk 生成 v3:... 令牌，
 * 原子写入文件（配合 DEVICE_TOKEN_FILE）或通过 Bearer API_KEY 推送至 /admin/device-token。
 *
 * 用法：
 *   node generate.cjs --sdk <turing-sdk目录> --out <令牌文件>
 *   node generate.cjs --sdk <turing-sdk目录> --push https://your-router.example.com --api-key <API_KEY> [--uid <uid>] [--ttl 900]
 *   node generate.cjs --sdk <...> --out <文件> --push <url> --api-key <key>
 * 可选参数：--channel 109144 --product WorkBuddy --version 5.13.2 --timeout-ms 15000
 *
 * 安全红线：令牌正文只写入文件或 HTTP 请求头，绝不打印到 stdout / stderr。
 */
const fs = require('node:fs');
const path = require('node:path');

const MAX_LEN = 65536;
const DOMESTIC_CHANNELS = new Set([109144, 109137]);
const OVERSEAS_CHANNELS = new Set([400111, 400101]);

function checkSdkVariant(sdkDir, channelNum, allowMismatch) {
  const variantFile = path.join(sdkDir, 'build', 'Release', 'turing-sdk-variant.json');
  if (!fs.existsSync(variantFile)) return;
  let variant = '';
  try {
    const parsed = JSON.parse(fs.readFileSync(variantFile, 'utf8'));
    if (parsed && typeof parsed.variant === 'string') {
      variant = parsed.variant.trim().toLowerCase();
    }
  } catch {
    return;
  }
  if (!allowMismatch) {
    if (variant === 'overseas' && DOMESTIC_CHANNELS.has(channelNum)) {
      throw new Error(`SDK 变体错配：检测到 overseas SDK，拒绝搭配国内渠道号 ${channelNum}（可用 --allow-mismatch 覆盖）`);
    }
    if (variant === 'domestic' && OVERSEAS_CHANNELS.has(channelNum)) {
      throw new Error(`SDK 变体错配：检测到 domestic SDK，拒绝搭配海外渠道号 ${channelNum}（可用 --allow-mismatch 覆盖）`);
    }
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      out[a.slice(2)] = next && !next.startsWith('--') ? ((i += 1), next) : 'true';
    }
  }
  return out;
}

function validToken(tok) {
  if (typeof tok !== 'string') return false;
  const t = tok.trim();
  if (!t || t.length > MAX_LEN) return false;
  for (let i = 0; i < t.length; i += 1) {
    const c = t.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

async function fetchToken({ sdkDir, channel, product, version, timeoutMs, tmfUrl, allowMismatch }) {
  const channelNum = Number(channel);
  checkSdkVariant(sdkDir, channelNum, allowMismatch);
  const shim = path.join(sdkDir, 'index.cjs');
  const native = path.join(sdkDir, 'build', 'Release', 'turing_sdk.node');
  let entry = null;
  if (fs.existsSync(shim)) entry = shim;
  else if (fs.existsSync(native)) entry = native;
  if (!entry) throw new Error('SDK 目录缺少 index.cjs 与 build/Release/turing_sdk.node: ' + sdkDir);
  const binding = require(entry);
  if (typeof binding.isSupported === 'function' && !binding.isSupported()) {
    const why = typeof binding.getLoadError === 'function' ? binding.getLoadError() : 'unsupported';
    throw new Error('SDK 不支持当前平台: ' + why);
  }
  if (typeof binding.configure !== 'function' || typeof binding.fetchDeviceToken !== 'function') {
    throw new Error('SDK 缺少 configure / fetchDeviceToken');
  }
  if (tmfUrl && typeof binding.setTmfUrl === 'function') {
    binding.setTmfUrl(tmfUrl);
  }
  binding.configure(channelNum, product, version, false);
  const pump = setInterval(() => {}, 50);
  let token;
  try {
    token = await binding.fetchDeviceToken({
      usingCachedMessage: true,
      includesOutdatedMessage: true,
      includesDeviceInfo: true,
      timeoutMs,
    });
  } finally {
    clearInterval(pump);
  }
  const t = typeof token === 'string' ? token.trim() : '';
  if (!validToken(t)) throw new Error('SDK 返回空令牌或非法字符');
  return t;
}

function writeAtomic(file, token) {
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, token + '\n', { mode: 0o644 });
  fs.renameSync(tmp, abs);
}

async function pushToken({ base, apiKey, uid, token, ttl, timeoutMs }) {
  const trimmedBase = base.replace(/\/+$/, '');
  const endpoint = uid
    ? `${trimmedBase}/admin/accounts/${encodeURIComponent(uid)}/device-token`
    : `${trimmedBase}/admin/device-token`;
  const body = { token };
  if (ttl > 0) body.ttl_seconds = ttl;
  const res = await fetch(endpoint, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`管理接口 HTTP ${res.status}`);
}

function safeWrite(stream, msg) {
  try {
    stream.write(msg);
  } catch {
    // Wine 无控制台句柄下 stdio 可能触发 EBADF，不能因此把已成功写盘的令牌判为失败。
  }
}

function appendLog(logFile, msg) {
  if (!logFile) return;
  try {
    fs.appendFileSync(path.resolve(logFile), `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.sdk && !args.out && !args.push)) {
    safeWrite(
      process.stdout,
      'Usage: node generate.cjs --sdk <turing-sdk-dir> (--out <file> | --push <url> --api-key <key> [--uid <uid>] [--ttl 900]) [--log <file>]\n',
    );
    return;
  }
  const sdkDir = args.sdk || process.env.WB_TURING_SDK_DIR;
  if (!sdkDir) throw new Error('缺少 --sdk（官方桌面端 native/turing-sdk 目录）');
  if (!args.out && !args.push) throw new Error('需要 --out 或 --push 至少一个');
  if (args.push && !args['api-key']) throw new Error('--push 需要 --api-key');

  const timeoutMs = Number(args['timeout-ms'] || 15000);
  const token = await fetchToken({
    sdkDir,
    channel: args.channel || process.env.WB_TURING_CHANNEL || '109144',
    product: args.product || process.env.WB_TURING_PRODUCT || 'WorkBuddy',
    version: args.version || process.env.WB_TURING_VERSION || '5.13.2',
    timeoutMs,
    tmfUrl: args['tmf-url'] || process.env.WB_TURING_TMF_URL || '',
    allowMismatch: args['allow-mismatch'] === 'true' || args['allow-mismatch'] === '1',
  });

  const targets = [];
  if (args.out) {
    writeAtomic(args.out, token);
    targets.push('文件');
  }
  if (args.push) {
    await pushToken({
      base: args.push,
      apiKey: args['api-key'],
      uid: args.uid || '',
      token,
      ttl: Number(args.ttl || 0),
      timeoutMs,
    });
    targets.push(args.uid ? '按号推送' : '推送全局');
  }
  // 仅输出长度与目标，绝不输出令牌正文
  const okMsg = `device token ok: len=${token.length} -> ${targets.join(' + ')}`;
  appendLog(args.log, okMsg);
  safeWrite(process.stdout, okMsg + '\n');
}

main().catch((err) => {
  const args = parseArgs(process.argv.slice(2));
  // SDK、文件系统及远端响应可能带敏感路径或凭据，只输出固定分类。
  const reason = String(err?.message ?? '');
  const category = reason.match(/^管理接口 HTTP [45]\d\d$/)?.[0]
    || (/变体错配/.test(reason) ? 'SDK 变体错配'
      : /缺少|需要|ENOENT/.test(reason) ? '缺少配置或文件'
      : /EACCES|EPERM/.test(reason) ? '文件权限不足'
      : /timeout|timed out/i.test(reason) ? '请求超时' : 'SDK、写入或推送失败');
  const errMsg = 'device token failed: ' + category;
  appendLog(args.log, errMsg);
  safeWrite(process.stderr, errMsg + '\n');
  process.exit(1);
});
