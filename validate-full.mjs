// Extended validation: all DCs, session renewal (PUT), and lane stability.
import { createHmac } from 'node:crypto';
import { probeRequest, frame, parseFrames } from './diagnose-tgproxy.mjs';

const host = process.env.TGPROXY_HOST;
const secret = process.env.TGPROXY_SECRET;
const origin = `https://${host}`;
const timeoutMs = 25000;

const log = (s) => console.log(s);
const http = async (path, init = {}) =>
  fetch(origin + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });

// 1) bridge capability
const cap = createHmac('sha256', Buffer.from(secret, 'hex'))
  .update(`tdesktop-web-proxy-bridge-v1\n${host}`)
  .digest('base64url');
const page = await http('/?bridge=' + cap);
const bootstrap = /boot="([A-Za-z0-9_-]{43})"/.exec(await page.text())?.[1];
log(`[1] bridge page: HTTP ${page.status}, bootstrap=${bootstrap ? 'obtained' : 'MISSING'}`);

// 2) create session
const res = await http('/api/v1/session', {
  method: 'POST',
  headers: { Authorization: `Bearer ${bootstrap}`, Origin: origin, 'Content-Type': 'application/octet-stream' },
  body: Buffer.from([16, 0, 0, 0, 0, 0, 0, 1, 1]),
});
let token = res.headers.get('X-Session-Token');
log(`[2] session POST: HTTP ${res.status}, carrier=${res.headers.get('X-Carrier-Mode')}, token=${token ? 'yes' : 'no'}`);

// 3) session renewal via PUT (the fix for the 5-minute expiry reconnect loop)
const put = await http('/api/v1/session', { method: 'PUT', headers: { Authorization: `Bearer ${token}`, Origin: origin } });
const renewed = put.headers.get('X-Session-Token');
log(`[3] session PUT renewal: HTTP ${put.status}, new token=${renewed ? 'yes' : 'no'}`);
if (renewed) token = renewed;

// 4) every DC 1..5 must complete a real resPQ handshake
for (let dc = 1; dc <= 5; dc++) {
  const probe = probeRequest(secret, dc);
  const sid = dc;
  await new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve(); };
    const timer = setTimeout(() => done(Error('timeout')), timeoutMs);
    const protocol = `tproxy-lane-v1.${token}.${sid}`;
    const ws = new WebSocket(`wss://${host}/api/v1/ws`, protocol);
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', () => { ws.send(frame(1, sid)); ws.send(frame(2, sid, probe.wire)); });
    ws.addEventListener('message', (e) => {
      try {
        for (const it of parseFrames(e.data)) {
          if (it.type === 2 && probe.consume(it.payload)) { done(); return; }
          if (it.type === 3) done(Error('lane closed by worker'));
        }
      } catch (err) { done(err); }
    });
    ws.addEventListener('error', () => done(Error('ws error')));
    ws.addEventListener('close', (e) => done(Error(`ws closed code=${e.code}`)));
  })
    .then(() => log(`[4] DC ${dc}: resPQ OK (nonce verified)`))
    .catch((err) => log(`[4] DC ${dc}: FAILED - ${err.message}`));
}

// 5) stability: hold one lane open with periodic traffic and confirm it stays alive
{
  const probe = probeRequest(secret, 2);
  const ws = new WebSocket(`wss://${host}/api/v1/ws`, `tproxy-lane-v1.${token}.99`);
  ws.binaryType = 'arraybuffer';
  let opened = false, got = false, closed = null;
  ws.addEventListener('open', () => { opened = true; ws.send(frame(1, 99)); ws.send(frame(2, 99, probe.wire)); });
  ws.addEventListener('message', (e) => {
    try { for (const it of parseFrames(e.data)) if (it.type === 2 && probe.consume(it.payload)) got = true; } catch {}
  });
  ws.addEventListener('close', (e) => { closed = e.code; });
  await new Promise((r) => setTimeout(r, 12000));
  log(`[5] lane stability over 12s: opened=${opened} gotResponse=${got} closed=${closed ?? 'still open'}`);
  try { ws.close(); } catch {}
}

// 6) cleanup
const del = await http('/api/v1/session', { method: 'DELETE', headers: { Authorization: `Bearer ${token}`, Origin: origin } });
log(`[6] session DELETE: HTTP ${del.status}`);
