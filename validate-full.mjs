// Extended HTTPS-lane validation: all DCs, renewal, replay, and stability.
import { bridgeCapability, diagnose, frame, normalizeBasePath, parseFrames, probeRequest } from './diagnose-tgproxy.mjs';

const host = (process.env.TGPROXY_HOST || process.argv[2] || '').trim().toLowerCase();
const secret = (process.env.TGPROXY_SECRET || '').trim().toLowerCase();
const basePath = normalizeBasePath(process.env.TGPROXY_BASE_PATH || process.argv[3] || '');
if (!host || !secret) {
  console.error('用法：TGPROXY_HOST=<host> TGPROXY_SECRET=<32-hex> [TGPROXY_BASE_PATH=<path>] node validate-full.mjs');
  process.exit(1);
}
const origin = `https://${host}`;
const prefix = basePath ? `/${basePath}` : '';
const timeoutMs = 25000;
const log = console.log;
const http = async (path, init = {}) => fetch(origin + path, {
  ...init,
  redirect: 'error',
  signal: init.signal || AbortSignal.timeout(timeoutMs),
});

log('[0] bundled diagnostic');
const basic = await diagnose(host, secret, { basePath });
if (!basic.ok) process.exit(1);

const page = await http(`${prefix}/?bridge=${bridgeCapability(secret, host, basePath)}`);
const bootstrap = /boot="([A-Za-z0-9_-]{43})"/.exec(await page.text())?.[1];
const created = await http(`${prefix}/api/v1/session`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${bootstrap}`, Origin: origin, 'Content-Type': 'application/octet-stream' },
  body: Buffer.from([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
});
let token = created.headers.get('X-Session-Token');
log(`[1] session: HTTP ${created.status}, carrier=${created.headers.get('X-Carrier-Mode')}`);
const auth = (value = token) => ({ Authorization: `Bearer ${value}`, Origin: origin });

try {
  const renewed = await http(`${prefix}/api/v1/session`, { method: 'PUT', headers: auth() });
  token = renewed.headers.get('X-Session-Token') || token;
  log(`[2] renewal: HTTP ${renewed.status}, new token=${token !== created.headers.get('X-Session-Token')}`);

  let dcFailures = 0;
  for (let dc = 1; dc <= 5; dc++) {
    const probe = probeRequest(secret, dc), sid = dc;
    const open = await http(`${prefix}/api/v1/up`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '1' }, body: frame(1, sid),
    });
    const data = await http(`${prefix}/api/v1/up`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '2' }, body: frame(2, sid, probe.wire),
    });
    if (open.status !== 204 || data.status !== 204) {
      log(`[3] DC ${dc}: FAILED up=${open.status}/${data.status}`);
      dcFailures++;
      continue;
    }
    let cursor = '0', ok = false, closed = false;
    const deadline = Date.now() + timeoutMs;
    while (!ok && !closed && Date.now() < deadline) {
      const response = await http(`${prefix}/api/v1/down`, {
        method: 'POST', headers: { ...auth(), 'X-Lane-ID': String(sid), 'X-Down-Cursor': cursor },
      });
      if (response.status !== 200 && response.status !== 204) throw Error(`down HTTP ${response.status}`);
      closed = response.headers.get('X-Lane-Closed') === '1';
      const next = response.headers.get('X-Down-Cursor');
      if (!next) throw Error('missing cursor');
      if (response.status === 200) {
        for (const item of parseFrames(await response.arrayBuffer())) {
          if (item.sid !== sid) throw Error('unexpected lane');
          if (item.type === 3) closed = true;
          if (item.type === 2 && probe.consume(item.payload)) ok = true;
        }
      }
      cursor = next;
    }
    log(`[3] DC ${dc}: ${ok ? 'resPQ OK (nonce verified)' : closed ? 'FAILED lane closed' : 'FAILED timeout'}`);
    if (!ok) dcFailures++;
  }

  const sid = 90, openBody = frame(1, sid);
  const first = await http(`${prefix}/api/v1/up`, {
    method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '1' }, body: openBody,
  });
  const retry = await http(`${prefix}/api/v1/up`, {
    method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '1' }, body: openBody,
  });
  log(`[4] uplink retry: first=${first.status}, retry=${retry.status}`);

  const probe = probeRequest(secret, 2);
  await http(`${prefix}/api/v1/up`, {
    method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '2' }, body: frame(2, sid, probe.wire),
  });
  let cursor = '0', stable = false, closed = false;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline && !stable && !closed) {
    const response = await http(`${prefix}/api/v1/down`, {
      method: 'POST', headers: { ...auth(), 'X-Lane-ID': String(sid), 'X-Down-Cursor': cursor },
    });
    closed = response.headers.get('X-Lane-Closed') === '1';
    cursor = response.headers.get('X-Down-Cursor') || cursor;
    if (response.status === 200) {
      const raw = Buffer.from(await response.arrayBuffer());
      const replay = await http(`${prefix}/api/v1/down`, {
        method: 'POST', headers: { ...auth(), 'X-Lane-ID': String(sid), 'X-Down-Cursor': String(BigInt(cursor) - 1n) },
      });
      stable = replay.status === 200 && (await replay.arrayBuffer()).byteLength === raw.byteLength;
      for (const item of parseFrames(raw)) if (item.type === 2 && probe.consume(item.payload)) stable = true;
    }
  }
  log(`[5] HTTPS lane over 12s + down replay: ${stable && !closed ? 'PASS' : 'FAILED'}`);
  if (!stable || closed) dcFailures++;
  log(`[result] ${dcFailures ? `${dcFailures} FAILED` : 'ALL CHECKS PASS'}`);
  if (dcFailures) process.exitCode = 1;
} finally {
  const removed = await http(`${prefix}/api/v1/session`, { method: 'DELETE', headers: auth() });
  log(`[cleanup] DELETE HTTP ${removed.status}`);
}
