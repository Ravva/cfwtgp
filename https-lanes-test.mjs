// Local protocol tests; no deployment or Telegram credentials required.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import worker, { ProxyCoordinator } from './telegram_webproxy.js';
const workerSource = readFileSync(new URL('./telegram_webproxy.js', import.meta.url), 'utf8');

const host = 'proxy.example.com';
const secret = '000102030405060708090a0b0c0d0e0f';
const boot = 'local-test-bootstrap-not-a-secret';
const env = { SECRET: secret, BOOT: boot, BASE_PATH: '' };
let sessions;
class SharedSessions {
  constructor() { this.states = new Map(); this.objects = new Map(); }
  idFromName(name) { return name; }
  get(id) {
    if (!this.states.has(id)) this.states.set(id, new MemoryState());
    const state = this.states.get(id);
    if (!this.objects.has(id)) this.objects.set(id, new ProxyCoordinator(state, { ...env, SESSIONS: this }));
    return { fetch: (request) => this.objects.get(id).fetch(request) };
  }
}
sessions = new SharedSessions();
env.SESSIONS = sessions;
const origin = `https://${host}`;
const call = (path, init = {}) => worker.fetch(new Request(origin + path, init), env);
const bytes = (values) => Buffer.from(values);
const frame = (type, sid, payload = Buffer.alloc(0)) => {
  const out = Buffer.alloc(8 + payload.length);
  out[0] = type;
  out.writeUIntBE(sid, 1, 3);
  out.writeUInt32BE(payload.length, 4);
  payload.copy(out, 8);
  return out;
};
const capability = (basePath = '') => createHmac('sha256', Buffer.from(secret, 'hex'))
  .update(basePath ? `tdesktop-web-proxy-bridge-v2\n${host}\n${basePath}` : `tdesktop-web-proxy-bridge-v1\n${host}`)
  .digest('base64url');
const bridge = async (basePath = '') => {
  const path = basePath ? `/${basePath}/` : '/';
  env.SESSIONS = sessions;
  const response = await call(`${path}?bridge=${capability(basePath)}`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(response.headers.get('Content-Security-Policy'), /connect-src 'self'/);
  assert.doesNotMatch(html, /new WebSocket/);
  assert.ok(html.includes(`https://${host}${path}`));
  return html;
};
const session = async (basePath = '') => {
  const html = await bridge(basePath);
  const token = /boot="([A-Za-z0-9_-]{43})"/.exec(html)?.[1];
  assert.ok(token);
  const prefix = basePath ? `/${basePath}` : '';
  const response = await call(`${prefix}/api/v1/session`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: origin,
      'Content-Type': 'application/octet-stream',
    },
    body: bytes([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Carrier-Mode'), 'https-lanes');
  assert.deepEqual(bytes(await response.arrayBuffer()), bytes([0x11, 0, 0, 0, 0, 0, 0, 0]));
  return { token: response.headers.get('X-Session-Token'), prefix };
};
const up = async ({ token, prefix = '', sid = 1, sequence = 1, body }) => call(`${prefix}/api/v1/up`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    Origin: origin,
    'Content-Type': 'application/octet-stream',
    'X-Lane-ID': String(sid),
    'X-Up-Seq': String(sequence),
  },
  body,
});
const down = async ({ token, prefix = '', sid = 1, cursor = '0', signal }) => call(`${prefix}/api/v1/down`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    Origin: origin,
    'X-Lane-ID': String(sid),
    'X-Down-Cursor': String(cursor),
  },
  signal,
});

class MemoryStorage {
  data = new Map();
  alarm = null;
  async get(key) { return this.data.get(key); }
  async put(key, value) { this.data.set(key, structuredClone(value)); }
  async delete(key) { this.data.delete(key); }
  async setAlarm(value) { this.alarm = value; }
  async deleteAlarm() { this.alarm = null; }
}
class MemoryState {
  storage = new MemoryStorage();
  blockConcurrencyWhile(callback) { return callback(); }
}
class MemorySessions {
  constructor() { this.objects = new Map(); this.states = new Map(); }
  idFromName(name) { return name; }
  get(id) {
    if (!this.objects.has(id)) {
      const state = new MemoryState();
      this.states.set(id, state);
      this.objects.set(id, new ProxyCoordinator(state, { ...env, SESSIONS: this }));
    }
    return { fetch: (request) => this.objects.get(id).fetch(request) };
  }
}

async function coordinatorTests() {
  env.BASE_PATH = '';
  const binding = new MemorySessions();
  const localEnv = { ...env, SESSIONS: binding };
  const fetchDO = (request) => worker.fetch(request, localEnv);
  const direct = (path, init = {}) => fetchDO(new Request(origin + path, init));
  const page = await direct(`/?bridge=${capability()}`);
  const bootstrap = /boot="([A-Za-z0-9_-]{43})"/.exec(await page.text())[1];
  const created = await direct('/api/v1/session', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bootstrap}`, Origin: origin, 'Content-Type': 'application/octet-stream' },
    body: bytes([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
  });
  assert.equal(created.status, 200);
  const token = created.headers.get('X-Session-Token');
  const open = frame(1, 1);
  assert.equal((await direct('/api/v1/up', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-Lane-ID': '1', 'X-Up-Seq': '1' }, body: open,
  })).status, 204);
  const state = [...binding.states.values()][0];
  const stored = state.storage.data.get('recordIds');
  const recordId = stored.find((id) => state.storage.data.get(`record:${id}`).token === token);
  const record = binding.objects.values().next().value.records.get(recordId);
  const carrier = record.handles.get(1);
  const protocolFailure = await direct('/api/v1/down', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Lane-ID': '1', 'X-Down-Cursor': '2' },
  });
  assert.equal(protocolFailure.status, 404);
  assert.equal(record.deleted, true);
  assert.equal(state.storage.data.get(`record:${record.id}`).deleted, true);
  valuesForTest = [];
  const localCarrier = mkCarrierForTest({ sid: 0 });
  await localCarrier.up(bytes([]), [], 1n);
  const replay = await queueSourceForTest.down(0n);
  assert.deepEqual(bytes(replay.body), bytes([0xaa]));
  assert.equal(replay.cursor, '1');
  assert.deepEqual(await queueSourceForTest.down(0n), replay);
  assert.equal((await queueSourceForTest.down(1n)).body, null);
  await assert.rejects(queueSourceForTest.down(2n), (error) => error.protocol);
  assert.equal(bufferedForTest.budget.bytes, 0);
  queueSourceForTest.close();

  const pollingCarrier = mkCarrierForTest({ sid: 1 });
  queueSourceForTest.close();
  const firstPoll = pollingCarrier.down(0n);
  const newestPoll = pollingCarrier.down(0n);
  assert.equal((await firstPoll).body, null, 'newest downlink poll supersedes the older poll');
  pollingCarrier.queueOutput(bytes([0xaa]));
  const delivered = await newestPoll;
  assert.deepEqual(bytes(delivered.body), bytes([0xaa]));
  assert.equal(delivered.cursor, '1');
  assert.deepEqual(await pollingCarrier.down(0n), delivered, 'unacknowledged batch replays');
  pollingCarrier.queueOutput(bytes([0xbb]));
  const following = await pollingCarrier.down(1n);
  assert.deepEqual(bytes(following.body), bytes([0xbb]));
  assert.equal(following.cursor, '2');
  pollingCarrier.close();
  assert.equal(bufferedForTest.budget.bytes, 0);

  const overflowEnv = { ...env, SESSIONS: binding };
  const overflowFetch = (request) => worker.fetch(request, overflowEnv);
  const overflowPage = await direct(`/?bridge=${capability()}`);
  const overflowBoot = /boot="([A-Za-z0-9_-]{43})"/.exec(await overflowPage.text())[1];
  const overflowCreated = await direct('/api/v1/session', {
    method: 'POST', headers: { Authorization: `Bearer ${overflowBoot}`, Origin: origin, 'Content-Type': 'application/octet-stream' }, body: bytes([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
  });
  const overflowToken = overflowCreated.headers.get('X-Session-Token');
  for (let sid = 1; sid <= 33; sid++) {
    const response = await direct('/api/v1/up', {
      method: 'POST', headers: { Authorization: `Bearer ${overflowToken}`, 'Content-Type': 'application/octet-stream', 'X-Lane-ID': String(sid), 'X-Up-Seq': '1' }, body: frame(1, sid),
    });
    assert.equal(response.status, 204, `lane ${sid}`);
  }
  const overflowRecordId = state.storage.data.get('recordIds').find((id) => state.storage.data.get(`record:${id}`).token === overflowToken);
  const overflowRecord = binding.objects.values().next().value.records.get(overflowRecordId);
  assert.equal(overflowRecord.deleted, false);
  const rejected = await carrierFor(overflowRecord, 33).down(0n);
  assert.deepEqual(bytes(rejected.body), frame(3, 33));
  assert.equal(overflowRecord.handles.size, 34);
  for (const lane of overflowRecord.handles.values()) lane.close();

  const staleEnv = { ...env, SESSIONS: binding };
  const staleFetch = (request) => worker.fetch(request, staleEnv);
  const stalePage = await direct(`/?bridge=${capability()}`);
  const staleBoot = /boot="([A-Za-z0-9_-]{43})"/.exec(await stalePage.text())[1];
  const staleCreated = await direct('/api/v1/session', {
    method: 'POST', headers: { Authorization: `Bearer ${staleBoot}`, Origin: origin, 'Content-Type': 'application/octet-stream' }, body: bytes([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
  });
  const oldToken = staleCreated.headers.get('X-Session-Token');
  const renewed = await direct('/api/v1/session', {
    method: 'PUT', headers: { Authorization: `Bearer ${oldToken}`, Origin: origin },
  });
  assert.equal(renewed.status, 200);
  const newToken = renewed.headers.get('X-Session-Token');
  assert.ok(newToken);
  assert.notEqual(newToken, oldToken);
  assert.equal((await direct('/api/v1/up', {
    method: 'POST', headers: { Authorization: `Bearer ${oldToken}`, 'Content-Type': 'application/octet-stream', 'X-Lane-ID': '2', 'X-Up-Seq': '1' }, body: frame(1, 2),
  })).status, 204, 'in-flight uplink survives token rotation');
  const renewedAgain = await direct('/api/v1/session', {
    method: 'PUT', headers: { Authorization: `Bearer ${oldToken}`, Origin: origin },
  });
  assert.equal(renewedAgain.status, 200, 'lost renewal response can be retried');
  const latest = renewedAgain.headers.get('X-Session-Token');
  assert.ok(latest && latest !== newToken && latest !== oldToken);
  assert.equal((await direct('/api/v1/up', {
    method: 'POST', headers: { Authorization: `Bearer ${newToken}`, 'Content-Type': 'application/octet-stream', 'X-Lane-ID': '3', 'X-Up-Seq': '1' }, body: frame(1, 3),
  })).status, 204, 'previous token remains valid for in-flight requests');
  assert.equal((await direct('/api/v1/up', {
    method: 'POST', headers: { Authorization: `Bearer ${latest}`, 'Content-Type': 'application/octet-stream', 'X-Lane-ID': '4', 'X-Up-Seq': '1' }, body: frame(1, 4),
  })).status, 204);
  const staleRecordId = state.storage.data.get('recordIds').find((id) => state.storage.data.get(`record:${id}`).token === latest);
  const restored = await reloadRecord(state, staleRecordId);
  assert.equal(restored.previous, newToken, 'previous token survives Durable Object reload');
  const object = binding.objects.values().next().value;
  const tombstoneRecord = { id: 'full', used: new Set(Array.from({ length: 4096 }, (_, i) => i)), handles: new Map() };
  assert.equal(object.rememberLane(tombstoneRecord, 5000), false);
  assert.equal(tombstoneRecord.used.has(5000), false);
  assert.equal(tombstoneRecord.used.size, 4096);

  const malformedPage = await direct(`/?bridge=${capability()}`);
  const malformedBoot = /boot="([A-Za-z0-9_-]{43})"/.exec(await malformedPage.text())[1];
  const malformedCreated = await direct('/api/v1/session', {
    method: 'POST', headers: { Authorization: `Bearer ${malformedBoot}`, Origin: origin, 'Content-Type': 'application/octet-stream' }, body: bytes([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
  });
  const malformedToken = malformedCreated.headers.get('X-Session-Token');
  assert.equal((await direct('/api/v1/up', {
    method: 'POST', headers: { Authorization: `Bearer ${malformedToken}`, 'Content-Type': 'application/octet-stream', 'X-Lane-ID': '1', 'X-Up-Seq': '1' }, body: bytes([0xff]),
  })).status, 404);
  const malformedId = state.storage.data.get('recordIds').find((id) => state.storage.data.get(`record:${id}`).token === malformedToken);
  assert.equal(state.storage.data.get(`record:${malformedId}`).deleted, true, 'malformed uplink revocation is durable');
  console.log('PASS coordinator replay, durable revocation, lane limit, token rotation and grace');
}

async function reloadRecord(state, id) {
  const object = new ProxyCoordinator(state, { ...env, SESSIONS: { idFromName: (name) => name } });
  await object.ready;
  return object.records.get(id);
}

function carrierFor(record, sid) {
  const lane = record.handles.get(sid);
  assert.ok(lane);
  return lane;
}

async function localRouteTests() {
  const { token, prefix } = await session();
  assert.equal((await up({ token, sid: 0, sequence: 1, body: frame(6, 0, bytes([1, 2, 3])) })).status, 204, 'lane-zero PONG');
  const open = await up({ token, body: frame(1, 1) });
  assert.equal(open.status, 204);
  assert.equal(open.headers.get('X-Up-Ack'), '1');
  assert.equal((await up({ token, body: frame(1, 1) })).status, 204);
  assert.equal((await up({ token, body: frame(2, 1, bytes([1])) })).status, 404, 'same sequence with changed bytes');
  assert.equal((await down({ token, sid: 999 })).status, 404);
  const removed = await call('/api/v1/session', { method: 'DELETE', headers: { Authorization: `Bearer ${token}`, Origin: origin } });
  assert.equal(removed.status, 204);

  env.BASE_PATH = 'tg';
  const prefixed = await session('tg');
  const wrong = await up({ token: prefixed.token, body: frame(1, 1) });
  assert.equal(wrong.status, 404);
  assert.equal((await call('/')).status, 200);
  assert.equal((await call('/tg/')).status, 404);
  assert.equal((await up({ ...prefixed, body: frame(1, 1) })).status, 204);
  const closed = await down({ ...prefixed });
  assert.equal(closed.status, 204);
  await call('/tg/api/v1/session', { method: 'DELETE', headers: { Authorization: `Bearer ${prefixed.token}`, Origin: origin } });
  console.log('PASS HTTPS routes, retry mismatch rejection, base-path isolation, root site');
}

async function clientTests() {
  env.BASE_PATH = '';
  const html = await bridge();
  const source = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)[1];
  new Function(source);
  const messages = [];
  let closed = false;
  const port = {
    onmessage: null,
    postMessage(value) { messages.push(value); },
    close() { closed = true; },
    start() {},
  };
  const handlers = new Map();
  const contextParent = {};
  const context = {
    ArrayBuffer, Uint8Array, DataView, Error, Math, Number, Object, String, Promise, Set, Map, Date, JSON, URL,
    location: { hash: '', pathname: '/' },
    history: { replaceState() {} },
    parent: contextParent,
    addEventListener(type, fn) { handlers.set(type, fn); },
    setTimeout, clearTimeout,
    fetch: async (url, options) => {
      const result = await call(new URL(url).pathname, {
        method: options.method,
        body: options.body,
        headers: { ...options.headers, Origin: origin },
      });
      if (result.status >= 400) throw Error(`HTTP ${result.status}`);
      return result;
    },
  };
  context.globalThis = context;
  new Function(...Object.keys(context), source)(...Object.values(context));
  handlers.get('message')({ source: contextParent, origin: 'http://127.0.0.1:8080', data: { t: 'tproxy-init', v: 1 }, ports: [port] });
  port.onmessage({ data: Uint8Array.from([0x10, 0, 0, 0, 0, 0, 0, 1, 1]).buffer });
  for (let i = 0; i < 100 && !messages.some((value) => value instanceof ArrayBuffer && bytes(value)[0] === 0x11); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(messages.some((value) => value instanceof ArrayBuffer && bytes(value)[0] === 0x11), `WELCOME: ${JSON.stringify(messages.map((value) => value instanceof ArrayBuffer ? [...bytes(value)] : value))}`);
  port.onmessage({ data: frame(1, 1).buffer });
  for (let i = 0; i < 100 && !messages.some((value) => value && value.t === 'traffic' && value.up > 0); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(messages.some((value) => value && value.t === 'traffic' && value.up > 0), 'uplink ACK accounting');
  assert.ok(!messages.some((value) => value && value.t === 'close'), 'bridge remains open');
  const status = messages.filter((value) => value?.t === 'status').at(-1);
  const active = [...sessions.objects.values()].flatMap((object) => [...object.records.values()]).filter((record) => !record.deleted);
  assert.equal(active.length, 1, 'only the generated bridge session remains');
  for (const record of active) {
    const removed = await call('/api/v1/session', { method: 'DELETE', headers: { Authorization: `Bearer ${record.token}`, Origin: origin } });
    assert.equal(removed.status, 204);
  }
  assert.ok(!closed, `bridge remains open: ${status?.state}`);
  console.log('PASS generated bridge syntax and first OPEN/uplink ACK');
}

async function clientAccountingTest() {
  const source = workerSource;
  const accountingSource = source.slice(source.indexOf('function reserve('), source.indexOf('function retryAfter('));
  const finishSource = source.slice(source.indexOf('function finishLane('), source.indexOf('function queueLane('));
  const upSource = source.slice(source.indexOf('async function runLaneUp('), source.indexOf('async function pollLane('));
  const lane = { id: 1, pending: [new ArrayBuffer(8)], bytes: 8, items: 1, sequence: 1, polling: false, finished: false };
  const lanes = new Map([[1, lane]]);
  const traffic = [];
  let resolveUp;
  const api = new Function(
    'port', 'lanes', 'rememberClosed', 'closedLanes', 'closedOrder', 'closedLaneLimit', 'qMax', 'iMax', 'msgMax',
    'laneMax', 'laneItems', 'batchLimit', 'request', 'opts', 'pollLane', 'fail', 'sessionToken', 'closed',
    `let qBytes=8,qItems=1;
     ${accountingSource}
     ${finishSource}
     ${upSource}
     return { runLaneUp, finishLane, get bytes(){return qBytes;}, get items(){return qItems;} };`,
  )(
    { postMessage: (value) => traffic.push(value) }, lanes, () => {}, new Set(), [], 4096,
    33554432, 16384, 2097152, 8388608, 1024, 2097152,
    () => new Promise((resolve) => { resolveUp = resolve; }), () => ({}), () => {},
    () => { throw Error('unexpected bridge failure'); }, 'session-token', false,
  );
  const job = api.runLaneUp(lane);
  api.finishLane(lane, false);
  resolveUp({ status: 204, headers: new Headers({ 'X-Up-Ack': '1' }) });
  await job;
  assert.equal(api.bytes, 0);
  assert.equal(api.items, 0);
  assert.equal(lane.bytes, 0);
  assert.equal(lane.items, 0);
  assert.equal(traffic.some((value) => value?.t === 'traffic'), false, 'closed in-flight batch is not released twice');
  console.log('PASS newest-poll-wins and in-flight uplink accounting');
}

let bufferedForTest, valuesForTest, queueSourceForTest, carrierSessionForTest;
function mkCarrierForTest({ sid }) {
  const source = awaitImportSource();
  const values = source.slice(source.indexOf('const mkCarrier ='), source.indexOf('function mkPage('))
    .replace('const pending = [];', 'const pending = []; const outputForTest = (value) => { pending.push(u8(value)); };');
  const env = {
    secret: new Uint8Array(32),
    mkSession: (options) => {
      carrierSessionForTest = options;
      return { receive() {}, close() {} };
    },
    enc: frame,
    sha: async (value) => new Uint8Array(await crypto.subtle.digest('SHA-256', value)),
    u8: (value) => new Uint8Array(value),
    protocolError: () => Object.assign(Error('protocol'), { protocol: true }),
    sameBytes: (a, b) => Buffer.from(a).equals(Buffer.from(b)),
    parseLaneBody: () => [],
    CFG: { carrierBytes: 2 * 1024 * 1024, laneBytes: 8 * 1024 * 1024, laneItems: 1024, pollMs: 20000 },
    setTimeout, clearTimeout,
  };
  const budget = {
    bytes: 0, items: 0,
    reserve(size, count = 1) { this.bytes += size; this.items += count; },
    release(size, count = 1) { this.bytes -= size; this.items -= count; },
  };
  bufferedForTest = { budget };
  const carrier = new Function(...Object.keys(env), `${values}; return mkCarrier;`)(...Object.values(env))({
    sid,
    secret: new Uint8Array(32),
    lease: { deleted: false },
    budget,
    onActivity() {},
    onProtocol() {},
  });
  const originalUp = carrier.up;
  const inject = new Function('carrier', 'CFG', 'queueSource', 'bytes', 'return (body, values, sequence) => { queueSource(bytes([0xaa])); return carrier.up(body, values, sequence); }');
  const queueSource = new Function(...Object.keys(env), 'budget', 'sid', 'onProtocol', `
    ${source.slice(source.indexOf('  const pending = [];', source.indexOf('const mkCarrier =')), source.indexOf('  const reject = () => {', source.indexOf('const mkCarrier =')))
      .replace('const pending = [];', 'const pending = [];')}
    return { queue, down, close };
  `)(...Object.values(env), budget, 0, () => {});
  queueSourceForTest = queueSource;
  queueSourceForTest.queue(bytes([0xaa]));
  carrier.inject = inject(carrier, env.CFG, queueSource, bytes);
  const sessionOptions = carrierSessionForTest;
  carrier.queueOutput = (value) => sessionOptions.output(value);
  return carrier;
}

let cachedSource;
function awaitImportSource() {
  if (!cachedSource) cachedSource = requireSource();
  return cachedSource;
}
function requireSource() {
  return sourceText;
}

const sourceText = workerSource;

async function publicHostTests() {
  env.BASE_PATH = '';
  const publicHost = 'proxy.example.com';
  const localEnv = { ...env, SESSIONS: sessions, PUBLIC_HOST: publicHost };
  const localFetch = (request) => worker.fetch(request, localEnv);
  const signed = createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(`tdesktop-web-proxy-bridge-v1\n${publicHost}`)
    .digest('base64url');
  const page = await localFetch(new Request(`${origin}/?bridge=${signed}`));
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes(`https://${publicHost}/`), 'bridge page points at the public host');
  assert.match(html, /boot="[A-Za-z0-9_-]{43}"/);
  const boot = /boot="([A-Za-z0-9_-]{43})"/.exec(html)[1];
  const created = await localFetch(new Request(`${origin}/api/v1/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boot}`, Origin: `https://${publicHost}`, 'Content-Type': 'application/octet-stream' },
    body: bytes([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
  }));
  assert.equal(created.status, 200, 'public Origin is accepted');
  const token = created.headers.get('X-Session-Token');
  const up = await localFetch(new Request(`${origin}/api/v1/up`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: `https://${publicHost}`, 'Content-Type': 'application/octet-stream', 'X-Lane-ID': '1', 'X-Up-Seq': '1' }, body: frame(1, 1),
  }));
  assert.equal(up.status, 204);
  const foreign = await localFetch(new Request(`${origin}/api/v1/session`, {
    method: 'POST', headers: { Authorization: `Bearer ${boot}`, Origin: 'https://evil.example', 'Content-Type': 'application/octet-stream' }, body: bytes([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
  }));
  assert.equal(foreign.status, 404, 'foreign Origin stays rejected');
  await localFetch(new Request(`${origin}/api/v1/session`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}`, Origin: `https://${publicHost}` } }));
  console.log('PASS public host bridge, Origin and API routing');
}

await localRouteTests();
await publicHostTests();
await coordinatorTests();
await clientTests();
await clientAccountingTest();
console.log('ALL HTTPS-LANE TESTS PASS');
