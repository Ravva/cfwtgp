// Busy HTTPS-lane test: continuous MTProto traffic past the KWS idle timeout.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { bridgeCapability, frame, normalizeBasePath, parseFrames } from './diagnose-tgproxy.mjs';

const host = process.env.TGPROXY_HOST;
const secret = (process.env.TGPROXY_SECRET || '').trim().toLowerCase();
const basePath = normalizeBasePath(process.env.TGPROXY_BASE_PATH || '');
if (!host || !secret) {
  console.error('用法：TGPROXY_HOST=<host> TGPROXY_SECRET=<32-hex> [TGPROXY_BASE_PATH=<path>] [PING_MS=15000] [DURATION_MS=240000] node busy-lane-test.mjs');
  process.exit(1);
}
const origin = `https://${host}`;
const prefix = basePath ? `/${basePath}` : '';
const durationMs = Number(process.env.DURATION_MS || 240000);
const pingMs = Number(process.env.PING_MS || 15000);
const timeoutMs = 30000;
const http = async (path, init = {}) => fetch(origin + path, {
  ...init,
  redirect: 'error',
  signal: init.signal || AbortSignal.timeout(timeoutMs),
});

function makeSession(secretHex, dc) {
  const tagged = secretHex.startsWith('dd') && secretHex.length === 34;
  const mode = tagged ? 0xdd : 0xee;
  const keyBytes = Buffer.from(secretHex.slice(-32), 'hex');
  let head;
  do { head = randomBytes(64); }
  while (head[0] === 0xef || ['HEAD', 'POST', 'GET ', 'OPTI'].includes(head.subarray(0, 4).toString()) || head.readUInt32LE(4) === 0);
  head.fill(mode, 56, 60);
  head.writeInt16LE(dc, 60);
  const material = Buffer.from(head.subarray(8, 56));
  const reverse = Buffer.from(material).reverse();
  const upKey = createHash('sha256').update(material.subarray(0, 32)).update(keyBytes).digest();
  const downKey = createHash('sha256').update(reverse.subarray(0, 32)).update(keyBytes).digest();
  const up = createCipheriv('aes-256-ctr', upKey, material.subarray(32, 48));
  const down = createDecipheriv('aes-256-ctr', downKey, reverse.subarray(32, 48));
  const wireHead = up.update(head);
  head.copy(wireHead, 0, 0, 56);
  let first = true, received = Buffer.alloc(0);
  const pending = new Set();
  const packet = () => {
    const nonce = randomBytes(16), message = Buffer.alloc(40), now = Date.now();
    message.writeBigUInt64LE((BigInt(Math.floor(now / 1000)) << 32n) | (BigInt(now % 1000) << 22n), 8);
    message.writeUInt32LE(20, 16);
    message.writeUInt32LE(0xbe7e8ef1, 20);
    nonce.copy(message, 24);
    const padded = tagged ? Buffer.concat([message, randomBytes(8)]) : message;
    const length = Buffer.alloc(4);
    length.writeUInt32LE(padded.length);
    pending.add(nonce.toString('hex'));
    return up.update(Buffer.concat([length, padded]));
  };
  return {
    firstMessage() { first = false; return Buffer.concat([wireHead, packet()]); },
    nextMessage() { return packet(); },
    consume(raw) {
      received = Buffer.concat([received, down.update(raw)]);
      while (received.length >= 4) {
        const size = received.readUInt32LE();
        if (size < 40 || size > 1024 * 1024) throw Error('bad MTProto length');
        if (received.length < size + 4) return false;
        const message = received.subarray(4, size + 4);
        received = received.subarray(size + 4);
        const nonce = message.subarray(24, 40).toString('hex');
        if (pending.delete(nonce)) return true;
      }
      return false;
    },
    get first() { return first; },
  };
}

const page = await http(`${prefix}/?bridge=${bridgeCapability(secret, host, basePath)}`);
const bootstrap = /boot="([A-Za-z0-9_-]{43})"/.exec(await page.text())?.[1];
if (!bootstrap) throw Error('bridge bootstrap missing');
const response = await http(`${prefix}/api/v1/session`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${bootstrap}`, Origin: origin, 'Content-Type': 'application/octet-stream' },
  body: Buffer.from([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
});
let token = response.headers.get('X-Session-Token');
console.log(`session: HTTP ${response.status}, carrier=${response.headers.get('X-Carrier-Mode')}`);
if (response.status !== 200 || !token) throw Error('session failed');

const sid = 1;
const session = makeSession(secret, 2);
const auth = () => ({ Authorization: `Bearer ${token}`, Origin: origin });
let sequence = 1, cursor = '0', stopped = false, polling = false;
let opens = 0, acks = 0, closes = 0, errors = 0, closeAt = null, pingJob = null;
const started = Date.now();
const up = async (body) => {
  const seq = String(sequence);
  const result = await http(`${prefix}/api/v1/up`, {
    method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': seq }, body,
  });
  if (result.status !== 204 || result.headers.get('X-Up-Ack') !== seq) throw Error(`up HTTP ${result.status}`);
  sequence++;
};
const poll = async () => {
  if (polling || stopped) return;
  polling = true;
  try {
    while (!stopped) {
      const result = await http(`${prefix}/api/v1/down`, {
        method: 'POST', headers: { ...auth(), 'X-Lane-ID': String(sid), 'X-Down-Cursor': cursor },
      });
      if (result.status !== 200 && result.status !== 204) throw Error(`down HTTP ${result.status}`);
      const next = result.headers.get('X-Down-Cursor');
      if (!next) throw Error('missing cursor');
      if (result.status === 200) {
        for (const item of parseFrames(await result.arrayBuffer())) {
          if (item.sid !== sid) throw Error('unexpected lane');
          if (item.type === 3) { closes++; closeAt = Math.round((Date.now() - started) / 1000); stopped = true; }
          if (item.type === 2 && session.consume(item.payload)) acks++;
        }
      }
      cursor = next;
      if (result.headers.get('X-Lane-Closed') === '1') { closes++; stopped = true; }
    }
  } catch (error) { if (!stopped) { errors++; console.log('poll error:', error.message); stopped = true; } }
  finally { polling = false; }
};

try {
  const wire = session.firstMessage();
  await up(Buffer.concat([frame(1, sid), frame(2, sid, wire)]));
  opens++;
  poll();
  pingJob = (async () => {
    while (!stopped) {
      await new Promise((resolve) => setTimeout(resolve, pingMs));
      if (stopped) break;
      try { await up(frame(2, sid, session.nextMessage())); }
      catch (error) { errors++; console.log('up error:', error.message); stopped = true; }
    }
  })();
  const renew = setInterval(async () => {
    try {
      const result = await http(`${prefix}/api/v1/session`, { method: 'PUT', headers: auth() });
      const next = result.headers.get('X-Session-Token');
      if (result.status === 200 && next) token = next;
    } catch {}
  }, 60000);
  while (!stopped && Date.now() - started < durationMs) {
    await new Promise((resolve) => setTimeout(resolve, 15000));
    console.log(`t=${Math.round((Date.now() - started) / 1000)}s opens=${opens} acks=${acks} closes=${closes} errors=${errors}`);
  }
  clearInterval(renew);
  console.log('\n=== BUSY HTTPS LANE RESULT ===');
  console.log(`duration : ${Math.round((Date.now() - started) / 1000)}s`);
  console.log(`opens    : ${opens}`);
  console.log(`resPQ    : ${acks}`);
  console.log(`closes   : ${closes}${closeAt !== null ? ` (t=${closeAt}s)` : ''}`);
  console.log(`errors   : ${errors}`);
  console.log(`verdict  : ${closes === 0 && acks >= 8 ? 'STABLE' : 'dropped'}`);
  if (closes || errors || acks < 8) process.exitCode = 1;
} finally {
  stopped = true;
  await pingJob;
  const removed = await http(`${prefix}/api/v1/session`, { method: 'DELETE', headers: auth() });
  console.log(`cleanup DELETE: ${removed.status}`);
}
