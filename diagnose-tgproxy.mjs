// Personal Telegram WEB proxy connectivity diagnostic. Node.js 22+.
// SPDX-License-Identifier: GPL-3.0-only. See ../LICENSE.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

export function probeRequest(secretHex, dc = 2) {
  const tagged = secretHex.startsWith('dd') && secretHex.length === 34;
  const mode = tagged ? 0xdd : 0xee;
  const secret = Buffer.from(secretHex.slice(-32), 'hex');
  let head;
  do { head = randomBytes(64); }
  while (head[0] === 0xef || ['HEAD', 'POST', 'GET ', 'OPTI'].includes(head.subarray(0, 4).toString()) || head.readUInt32LE(4) === 0);
  head.fill(mode, 56, 60);
  head.writeInt16LE(dc, 60);
  const cipher = (reverse, decrypt = false) => {
    const material = Buffer.from(head.subarray(8, 56));
    if (reverse) material.reverse();
    const key = createHash('sha256').update(material.subarray(0, 32)).update(secret).digest();
    return decrypt
      ? createDecipheriv('aes-256-ctr', key, material.subarray(32, 48))
      : createCipheriv('aes-256-ctr', key, material.subarray(32, 48));
  };
  const up = cipher(false), down = cipher(true, true);
  const wireHead = up.update(head);
  head.copy(wireHead, 0, 0, 56);
  const nonce = randomBytes(16);
  const message = Buffer.alloc(40);
  const now = Date.now();
  message.writeBigUInt64LE((BigInt(Math.floor(now / 1000)) << 32n) | (BigInt(now % 1000) << 22n), 8);
  message.writeUInt32LE(20, 16);
  message.writeUInt32LE(0xbe7e8ef1, 20);
  nonce.copy(message, 24);
  const padded = tagged ? Buffer.concat([message, randomBytes(8)]) : message;
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(padded.length);
  let received = Buffer.alloc(0), answered = false;
  return {
    wire: Buffer.concat([wireHead, up.update(Buffer.concat([prefix, padded]))]),
    consume(raw) {
      if (answered) return false;
      received = Buffer.concat([received, down.update(raw)]);
      while (received.length >= 4) {
        const size = received.readUInt32LE();
        if (size < 40 || size > 1024 * 1024) throw new Error('上游返回异常的 MTProto 传输长度。');
        if (received.length < size + 4) return false;
        const packet = received.subarray(4, size + 4);
        received = received.subarray(size + 4);
        if (packet.readBigUInt64LE() !== 0n || packet.readUInt32LE(20) !== 0x05162463 || !packet.subarray(24, 40).equals(nonce)) {
          throw new Error('上游响应未通过 resPQ 与随机 nonce 校验。');
        }
        answered = true;
        return true;
      }
      return false;
    },
  };
}

export function frame(type, sid, payload = Buffer.alloc(0)) {
  const result = Buffer.alloc(8 + payload.length);
  result[0] = type;
  result.writeUIntBE(sid, 1, 3);
  result.writeUInt32BE(payload.length, 4);
  payload.copy(result, 8);
  return result;
}

export function parseFrames(raw) {
  const bytes = Buffer.from(raw), result = [];
  for (let offset = 0; offset < bytes.length;) {
    if (bytes.length - offset < 8) throw new Error('Worker 返回不完整的帧头。');
    const length = bytes.readUInt32BE(offset + 4);
    if (length > 1024 * 1024 || offset + 8 + length > bytes.length) throw new Error('Worker 返回异常的帧长度。');
    result.push({ type: bytes[offset], sid: bytes.readUIntBE(offset + 1, 3), payload: bytes.subarray(offset + 8, offset + 8 + length) });
    offset += 8 + length;
  }
  return result;
}

export function normalizeBasePath(value = '') {
  const path = String(value || '').trim().replace(/^\/+|\/+$/g, '');
  if (!path) return '';
  if (path.length > 128 || !path.split('/').every((part) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(part))) {
    throw Error('BASE_PATH 应为 1–128 个 символов: сегменты через /, буквы, цифры, _ и -, без точек и %% escapes.');
  }
  return path;
}

export function bridgeCapability(secret, host, basePath = '') {
  const path = normalizeBasePath(basePath);
  const context = path
    ? `tdesktop-web-proxy-bridge-v2\n${host}\n${path}`
    : `tdesktop-web-proxy-bridge-v1\n${host}`;
  return createHmac('sha256', Buffer.from(secret, 'hex')).update(context).digest('base64url');
}

const steps = ['健康检查', '桥页面与 SECRET 签名', 'Durable Object 会话', 'HTTPS carrier', 'Telegram 上游协议响应'];
export async function diagnose(host, secret, options = {}) {
  const request = options.fetchImpl || fetch;
  const log = options.log || console.log;
  const timeoutMs = options.timeoutMs || 20000;
  const basePath = normalizeBasePath(options.basePath || process.env.TGPROXY_BASE_PATH || '');
  const origin = `https://${host}`;
  const prefix = basePath ? `/${basePath}` : '';
  let step = 0, token = '', controller = null;
  const http = async (path, init = {}) => {
    try {
      return await request(origin + path, { ...init, redirect: 'error', signal: init.signal || AbortSignal.timeout(timeoutMs) });
    } catch {
      throw Error('请求失败或超时；检查当前网络、HTTPS、BASE_PATH 和是否存在重定向。');
    }
  };
  const expect = (condition, message) => { if (!condition) throw Error(message); };
  const pass = (note) => log(`[通过] ${steps[step]}：${note}`);
  const auth = (value = token) => ({ Authorization: `Bearer ${value}`, Origin: origin });
  try {
    expect(/^(?:[0-9a-f]{32}|dd[0-9a-f]{32})$/.test(secret), 'SECRET 应为 32 位 hex，或 dd 加 32 位 hex。');
    expect(/^[a-z0-9.-]+$/.test(host) && host.includes('.') && !host.endsWith('.'), '请仅填写域名，不带协议、端口或路径。');
    const health = await http('/health');
    expect(health.status === 200, `HTTP ${health.status}；先检查 Worker 配置。`);
    const info = await health.json().catch(() => null);
    expect(info?.ok === true, '返回内容不是预期健康检查 JSON。');
    pass(`HTTP 200，variant=${info.variant === 'personal-fixed' ? 'personal-fixed' : '其他版本'}`);

    step = 1;
    const root = `${prefix}/`;
    const page = await http(`${root}?bridge=${bridgeCapability(secret, host, basePath)}`);
    expect(page.status === 200, `HTTP ${page.status}；桥页面被拦截。检查 BASE_PATH=${basePath || '(root)'}。`);
    const html = await page.text();
    expect(!html.includes('new WebSocket'), '桥页面仍使用 WebSocket carrier；需要新版 Worker。');
    const bootstrap = /boot="([A-Za-z0-9_-]{43})"/.exec(html)?.[1];
    expect(bootstrap, '未获得签名 bootstrap。请核对 SECRET、域名和 BASE_PATH。');
    pass(`v${basePath ? 2 : 1} bridge${basePath ? ` /${basePath}/` : ' root'}，HTTPS carrier，bootstrap 已获得`);

    step = 2;
    const response = await http(`${prefix}/api/v1/session`, {
      method: 'POST',
      headers: { ...auth(bootstrap), 'Content-Type': 'application/octet-stream' },
      body: Buffer.from([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
    });
    const candidate = response.headers.get('X-Session-Token');
    if (candidate && /^[A-Za-z0-9_-]{43}$/.test(candidate)) token = candidate;
    let hint = '检查会话握手与 Durable Object。';
    if (response.status === 503) hint = '会话或记录额度已满；停止两端代理并等待 idle lease 过期。';
    if (response.status === 404) hint = 'bootstrap、Origin、BASE_PATH 或 HELLO 被拒绝。';
    if (response.status >= 500 && response.status !== 503) hint = '检查 Durable Object 绑定、迁移、Cloudflare 配额及异常。';
    expect(response.status === 200, `POST 返回 HTTP ${response.status}；${hint}`);
    expect(response.headers.get('X-Carrier-Mode') === 'https-lanes' && token, 'HTTP 200，但 X-Carrier-Mode 不是 https-lanes 或缺少 token。');
    const welcome = Buffer.from(await response.arrayBuffer());
    expect(welcome.equals(Buffer.from([17, 0, 0, 0, 0, 0, 0, 0])), 'WELCOME 帧不是预期的 8 字节。');
    pass('POST HTTP 200，X-Carrier-Mode=https-lanes，WELCOME 正确');

    step = 3;
    const sid = 1;
    const open = frame(1, sid);
    const firstUp = await http(`${prefix}/api/v1/up`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '1' }, body: open,
    });
    expect(firstUp.status === 204 && firstUp.headers.get('X-Up-Ack') === '1', `OPEN /up 返回 HTTP ${firstUp.status}，X-Up-Ack=${firstUp.headers.get('X-Up-Ack')}。`);
    const retry = await http(`${prefix}/api/v1/up`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '1' }, body: open,
    });
    expect(retry.status === 204, `相同 OPEN 的重试返回 HTTP ${retry.status}；/up 必须幂等。`);
    pass('OPEN /up 幂等重试通过');

    step = 4;
    const probe = probeRequest(secret);
    const nextData = await http(`${prefix}/api/v1/up`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '2' }, body: frame(2, sid, probe.wire),
    });
    expect(nextData.status === 204, `DATA /up 返回 HTTP ${nextData.status}。`);
    let cursor = '0', acked = false;
    const deadline = Date.now() + timeoutMs;
    while (!acked && Date.now() < deadline) {
      const poll = await http(`${prefix}/api/v1/down`, {
        method: 'POST', headers: { ...auth(), 'X-Lane-ID': String(sid), 'X-Down-Cursor': cursor }, signal: AbortSignal.timeout(timeoutMs),
      });
      expect(poll.status === 200 || poll.status === 204, `/down 返回 HTTP ${poll.status}。`);
      const next = poll.headers.get('X-Down-Cursor');
      expect(next && /^(?:0|[1-9][0-9]*)$/.test(next), '/down 返回异常的 cursor。');
      if (poll.status === 200) {
        const raw = Buffer.from(await poll.arrayBuffer());
        for (const item of parseFrames(raw)) {
          expect(item.sid === sid, '收到意外的 stream ID。');
          if (item.type === 3) throw Error('lane 被 Worker 关闭；检查上游连接与配额。');
          if (item.type === 2 && probe.consume(item.payload)) acked = true;
        }
      }
      cursor = next;
    }
    expect(acked, '等待超时；未收到通过 nonce 校验的 resPQ。');
    pass('收到有效 resPQ，随机 nonce 校验通过（DC 2）');
    log('[结论] 该电脑到实际 Worker、会话、HTTPS carrier 和 Telegram DC 2 链路通过。');
    log('[范围] 未模拟 Telegram 内置 WebView，未登录账号，未验证其他 DC 或全部功能。');
    return { ok: true, step: steps[step] };
  } catch (error) {
    log(`[失败] ${steps[step]}：${error.message}`);
    return { ok: false, step: steps[step] };
  } finally {
    controller?.abort();
    if (token) {
      try {
        const removed = await http(`${prefix}/api/v1/session`, { method: 'DELETE', headers: auth() });
        log(removed.status === 204 ? '[清理] 诊断会话已删除。' : `[清理] DELETE 返回 HTTP ${removed.status}，会话将按租约过期。`);
      } catch { log('[清理] DELETE 请求未完成，会话将按服务端租约过期。'); }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = (process.argv[2] || '').trim().toLowerCase();
  if (!host) {
    console.error('用法：node diagnose-tgproxy.mjs <Worker域名> [BASE_PATH]');
    process.exit(1);
  }
  console.log(`检测域名：${host}`);
  console.log(`BASE_PATH：${normalizeBasePath(process.argv[3] || process.env.TGPROXY_BASE_PATH || '') || '(root)'}`);
  console.log('使用客户端填写的 SECRET；不需要 BOOT。不会打印或保存密钥与令牌。');
  console.log('将创建临时 HTTPS session，发送无账号的 Telegram 协议探测，然后删除会话。');
  const muted = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const reader = createInterface({ input: process.stdin, output: muted, terminal: Boolean(process.stdin.isTTY) });
  process.stdout.write('请输入 SECRET（输入不回显）：');
  try {
    const secret = (await reader.question('')).trim().toLowerCase();
    reader.close();
    process.stdout.write('\n');
    const result = await diagnose(host, secret, { basePath: process.argv[3] });
    if (!result.ok) process.exitCode = 1;
  } finally { reader.close(); }
}
