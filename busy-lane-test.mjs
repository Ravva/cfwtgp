// Busy-lane test (corrected).
// Protocol facts that matter:
//  - A lane needs an OPEN frame (type 1) before any DATA frame (type 2).
//  - One lane = ONE continuous MTProto cipher stream: only the FIRST wire message
//    carries the 64-byte obfuscation header; later messages are encrypted packets only.
// Sends a req_pq_multi every PING_MS on the same stream so the upstream KWS socket is
// never idle, then checks the lane survives well past the 92s upstream idle timeout.
import { createHmac, createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const host = process.env.TGPROXY_HOST;
const secret = process.env.TGPROXY_SECRET;
const origin = `https://${host}`;
const DURATION_MS = Number(process.env.DURATION_MS || 240000);
const PING_MS = Number(process.env.PING_MS || 15000);

const http = async (path, init = {}) =>
  fetch(origin + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(25000) });

function makeSession(secretHex, dc) {
  const tagged = secretHex.startsWith('dd') && secretHex.length === 34;
  const mode = tagged ? 0xdd : 0xee;
  const keyBytes = Buffer.from(secretHex.slice(-32), 'hex');

  let head;
  do { head = randomBytes(64); }
  while (head[0] === 0xef ||
         ['HEAD', 'POST', 'GET ', 'OPTI'].includes(head.subarray(0, 4).toString()) ||
         head.readUInt32LE(4) === 0);
  head.fill(mode, 56, 60);
  head.writeInt16LE(dc, 60);

  const mat = Buffer.from(head.subarray(8, 56));
  const upKey = createHash('sha256').update(mat.subarray(0, 32)).update(keyBytes).digest();
  const up = createCipheriv('aes-256-ctr', upKey, mat.subarray(32, 48));

  const revMat = Buffer.from(mat).reverse();
  const downKey = createHash('sha256').update(revMat.subarray(0, 32)).update(keyBytes).digest();
  const down = createDecipheriv('aes-256-ctr', downKey, revMat.subarray(32, 48));

  const wireHead = up.update(head);   // encrypt the 64-byte header
  head.copy(wireHead, 0, 0, 56);      // first 56 bytes stay plaintext

  const pending = new Set();
  let rx = Buffer.alloc(0);
  let first = true;

  function packet() {
    const nonce = randomBytes(16);
    const msg = Buffer.alloc(40);
    const now = Date.now();
    msg.writeBigUInt64LE((BigInt(Math.floor(now / 1000)) << 32n) | (BigInt(now % 1000) << 22n), 8);
    msg.writeUInt32LE(20, 16);
    msg.writeUInt32LE(0xbe7e8ef1, 20);   // req_pq_multi: no account/message access
    nonce.copy(msg, 24);
    const padded = tagged ? Buffer.concat([msg, randomBytes(8)]) : msg;
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(padded.length);
    const body = up.update(Buffer.concat([prefix, padded]));
    pending.add(nonce.toString('hex'));
    return body;
  }

  return {
    // first wire message: obfuscation header + first packet
    firstMessage() { first = false; return Buffer.concat([wireHead, packet()]); },
    // later wire messages: encrypted packet only (same cipher stream continues)
    nextMessage() { return packet(); },
    consume(raw) {
      rx = Buffer.concat([rx, down.update(raw)]);
      while (rx.length >= 4) {
        const size = rx.readUInt32LE();
        if (size < 4 || size > 1024 * 1024) throw new Error('bad size ' + size);
        if (rx.length < size + 4) return false;
        const pkt = rx.subarray(4, size + 4);
        rx = rx.subarray(size + 4);
        const nonce = pkt.subarray(24, 40).toString('hex');
        if (pending.has(nonce)) { pending.delete(nonce); return true; }
      }
      return false;
    },
  };
}

function sendFrame(type, sid, payload = Buffer.alloc(0)) {
  const f = Buffer.alloc(8 + payload.length);
  f[0] = type; f.writeUIntBE(sid, 1, 3); f.writeUInt32BE(payload.length, 4);
  payload.copy(f, 8);
  return f;
}

const cap = createHmac('sha256', Buffer.from(secret, 'hex'))
  .update(`tdesktop-web-proxy-bridge-v1\n${host}`)
  .digest('base64url');
const page = await http('/?bridge=' + cap);
const bootstrap = /boot="([A-Za-z0-9_-]{43})"/.exec(await page.text())?.[1];
const res = await http('/api/v1/session', {
  method: 'POST',
  headers: { Authorization: `Bearer ${bootstrap}`, Origin: origin, 'Content-Type': 'application/octet-stream' },
  body: Buffer.from([16, 0, 0, 0, 0, 0, 0, 1, 1]),
});
let token = res.headers.get('X-Session-Token');
console.log(`session: HTTP ${res.status}, carrier=${res.headers.get('X-Carrier-Mode')}`);

const sess = makeSession(secret, 2);
const sid = 1;
const ws = new WebSocket(`wss://${host}/api/v1/ws`, `tproxy-lane-v1.${token}.${sid}`);
ws.binaryType = 'arraybuffer';
const stats = { opens: 0, acks: 0, closes: 0, errors: 0, closeCode: null, closeAt: null };
const started = Date.now();

ws.addEventListener('open', () => {
  stats.opens++;
  console.log(`lane open at ${new Date().toISOString()}`);
  // OPEN the stream, then send the first wire message (header + first packet)
  ws.send(sendFrame(1, sid));
  ws.send(sendFrame(2, sid, sess.firstMessage()));
});
ws.addEventListener('message', (e) => {
  try {
    const bytes = Buffer.from(new Uint8Array(e.data));
    let off = 0;
    while (off + 8 <= bytes.length) {
      const type = bytes[off];
      const len = bytes.readUInt32BE(off + 4);
      const payload = bytes.subarray(off + 8, off + 8 + len);
      off += 8 + len;
      if (type === 2 && sess.consume(payload)) stats.acks++;
    }
  } catch (err) { console.log('parse error:', err.message); }
});
ws.addEventListener('close', (e) => {
  stats.closes++; stats.closeCode = e.code;
  stats.closeAt = Math.round((Date.now() - started) / 1000);
  console.log(`lane CLOSED code=${e.code} at t=${stats.closeAt}s`);
});
ws.addEventListener('error', () => { stats.errors++; });

const ping = setInterval(() => {
  if (ws.readyState === WebSocket.OPEN) ws.send(sendFrame(2, sid, sess.nextMessage()));
}, PING_MS);

const renew = setInterval(async () => {
  try {
    const put = await http('/api/v1/session', { method: 'PUT', headers: { Authorization: `Bearer ${token}`, Origin: origin } });
    if (put.status === 200) { const n = put.headers.get('X-Session-Token'); if (n) token = n; }
  } catch {}
}, 60000);

while (Date.now() - started < DURATION_MS) {
  await new Promise((r) => setTimeout(r, 15000));
  console.log(`t=${Math.round((Date.now() - started) / 1000)}s opens=${stats.opens} acks=${stats.acks} closes=${stats.closes} errors=${stats.errors} closeCode=${stats.closeCode}`);
}
clearInterval(ping); clearInterval(renew);

console.log('\n=== BUSY LANE RESULT ===');
console.log(`duration        : ${Math.round((Date.now() - started) / 1000)}s`);
console.log(`lane opens      : ${stats.opens}`);
console.log(`resPQ acks      : ${stats.acks}`);
console.log(`lane closes     : ${stats.closes}${stats.closeAt ? ` (t=${stats.closeAt}s code=${stats.closeCode})` : ''}`);
console.log(`ws errors       : ${stats.errors}`);
console.log(`verdict         : ${stats.closes === 0 && stats.acks >= 8 ? 'STABLE - lane survives past the 92s upstream idle timeout' : 'dropped'}`);

try { ws.close(); } catch {}
const del = await http('/api/v1/session', { method: 'DELETE', headers: { Authorization: `Bearer ${token}`, Origin: origin } });
console.log(`cleanup DELETE  : ${del.status}`);
