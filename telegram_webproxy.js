// Derived from ToiCF/CF-Workers-TGProxy, commit 9089a0496219.
// Modified 2026-10-11: coordinated sessions, renewal, bounded queues, WebKit origins.
// SPDX-License-Identifier: GPL-3.0-only. See LICENSE.
const CFG = {
  dnPack: 32 * 1024,
  upPack: 20 * 1024,
  dnMs: 1,
  tokenMs: 30 * 60 * 1000,
  idleMs: 15 * 60 * 1000,
  renewMs: 5 * 60 * 1000,
  maxSessions: 16,
  maxRecords: 256,
  maxLanes: 32,
  maxUsed: 4096,
  laneBytes: 8 * 1024 * 1024,
  laneItems: 1024,
  totalBytes: 32 * 1024 * 1024,
  totalItems: 8192,
  openMs: 30000,
  carrierBytes: 2 * 1024 * 1024,
  pollMs: 20000,
};
export default { fetch: (req, env) => route(req, env) };
const txt = new TextEncoder(),
  dec = new TextDecoder(),
  nil = new Uint8Array(0),
  badHead = new Set(["HEAD", "POST", "GET ", "OPTI"]);
const CRYPTO = globalThis.crypto,
  macKeys = new Map();
function mkBudget(bytesLimit = CFG.totalBytes, itemsLimit = CFG.totalItems) {
  let bytes = 0,
    items = 0;
  return {
    reserve(n, count = 1) {
      if (
        n < 0 ||
        count < 0 ||
        bytes + n > bytesLimit ||
        items + count > itemsLimit
      )
        throw Error("queue limit");
      bytes += n;
      items += count;
    },
    release(n, count = 1) {
      bytes -= n;
      items -= count;
      if (bytes < 0 || items < 0) throw Error("queue accounting");
    },
    get bytes() {
      return bytes;
    },
    get items() {
      return items;
    },
  };
}
const reply = (body = null, status = 404) => new Response(body, { status });
function u8(v) {
  if (v instanceof Uint8Array && v.constructor === Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v))
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw TypeError();
}
const dup = (v) => u8(v).slice();
function cat(...args) {
  const parts = args.filter((v) => v?.byteLength).map(u8);
  const out = new Uint8Array(
    parts.reduce((total, part) => total + part.byteLength, 0),
  );
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.byteLength;
  }
  return out;
}
const hex = (v) =>
  Uint8Array.from({ length: v.length / 2 }, (_, i) =>
    Number.parseInt(v.slice(i * 2, i * 2 + 2), 16),
  );
function b64(v) {
  const b = v instanceof Uint8Array ? v : new Uint8Array(v);
  return btoa(String.fromCharCode(...b))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
const un64 = (v) => {
  const s = v.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) =>
    c.charCodeAt(0),
  );
};
const rand = (n) => CRYPTO.getRandomValues(new Uint8Array(n));
const wake = (st) => {
  const { wake: ok } = st;
  st.wake = null;
  ok?.();
};
const isType = (t) =>
  t === 1 || t === 2 || t === 3 || t === 4 || t === 5 || t === 6 || t === 17;
function enc(type, sid, data = nil) {
  const body = u8(data);
  if (!isType(type)) throw RangeError();
  if (!Number.isInteger(sid) || sid < 0 || sid > 0xffffff) {
    throw RangeError();
  }
  if (body.byteLength > 1024 * 1024) throw RangeError();
  const frame = new Uint8Array(8 + body.byteLength);
  frame[0] = type;
  frame[1] = sid >>> 16;
  frame[2] = sid >>> 8;
  frame[3] = sid;
  new DataView(frame.buffer).setUint32(4, body.byteLength, false);
  frame.set(body, 8);
  return frame;
}
function getFrame(b, o) {
  if (b.byteLength - o < 8) return null;
  const type = b[o];
  if (!isType(type)) throw Error();
  const view = new DataView(b.buffer, b.byteOffset + o, b.byteLength - o);
  const sid = (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
  const n = view.getUint32(4, false);
  if (n > 1024 * 1024) throw Error();
  const total = 8 + n;
  if (b.byteLength - o < total) return null;
  return {
    frame: { type, sid, payload: b.subarray(o + 8, o + total) },
    consumed: total,
  };
}
function frames(v) {
  const src = u8(v),
    out = [];
  for (let o = 0; o < src.byteLength;) {
    const part = getFrame(src, o);
    if (!part) throw Error();
    if (out.length >= 4096) throw Error();
    out.push(part.frame);
    o += part.consumed;
  }
  return out;
}
function win(data) {
  const body = u8(data);
  if (body.byteLength !== 4) throw Error();
  const n = new DataView(body.buffer, body.byteOffset, 4).getUint32(0, false);
  if (!n) throw Error();
  return n;
}
function check(frame) {
  const { type, payload: data } = frame;
  if (type === 1 || type === 3) {
    if (data.byteLength) throw Error();
    return 0;
  }
  if (type === 2) {
    if (!data.byteLength) throw Error();
    return 0;
  }
  if (type === 4) return win(data);
  if (type === 6) {
    if (frame.sid !== 0) throw Error();
    return 0;
  }
  throw Error();
}
const i16 = (b, o) => ((b[o] | (b[o + 1] << 8)) << 16) >> 16;
function headOf(head) {
  const tag = new DataView(
    head.buffer,
    head.byteOffset,
    head.byteLength,
  ).getUint32(56, true);
  const mode =
    tag === 0xefefefef
      ? 0xef
      : tag === 0xeeeeeeee
        ? 0xee
        : tag === 0xdddddddd
          ? 0xdd
          : 0;
  if (!mode) throw Error();
  const dc = i16(head, 60);
  const target = Math.abs(dc) - 1;
  if (target < 0 || target >= 5) throw Error();
  return { mode, target, media: dc < 0 };
}
function mkHead(mode, target, media) {
  const head = new Uint8Array(64);
  do {
    CRYPTO.getRandomValues(head);
  } while (
    head[0] === 0xef ||
    badHead.has(dec.decode(head.subarray(0, 4))) ||
    head.subarray(4, 8).every((v) => v === 0)
  );
  head.fill(mode, 56, 60);
  new DataView(head.buffer).setInt16(60, (target + 1) * (media ? -1 : 1), true);
  return head;
}
function getKey(v, keepTag = false) {
  const str = String(v || "")
    .trim()
    .toLowerCase();
  if (!/^(?:[0-9a-f]{32}|dd[0-9a-f]{32})$/.test(str)) {
    throw Error();
  }
  return hex(
    keepTag && str.length === 34 && str.startsWith("dd") ? str : str.slice(-32),
  );
}
function hostOf(v) {
  const host = String(v || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  const labels = host.split(".");
  if (
    !host.includes(".") ||
    host.length > 253 ||
    host.includes(":") ||
    labels.some(
      (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
    )
  ) {
    throw Error();
  }
  return host;
}
const macKey = (raw, id) => {
  let key = macKeys.get(id);
  if (!key)
    macKeys.set(
      id,
      (key = CRYPTO.subtle.importKey(
        "raw",
        u8(raw),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      )),
    );
  return key;
};
const sign = async (key, v) =>
  new Uint8Array(await CRYPTO.subtle.sign("HMAC", await key, u8(v)));
async function mac(boot, kind, body) {
  const prefix = txt.encode(`${kind}\n`);
  const msg = new Uint8Array(prefix.byteLength + body.byteLength);
  msg.set(prefix);
  msg.set(body, prefix.byteLength);
  return (await sign(macKey(txt.encode(boot), `token:${boot}`), msg)).slice(
    0,
    16,
  );
}
async function mkToken(boot, kind, expAt, nonce) {
  const body = new Uint8Array(4 + 12);
  const exp = Math.ceil(expAt / 1000);
  new DataView(body.buffer).setUint32(0, exp, false);
  body.set(nonce, 4);
  body.set(rand(3), 13);
  const token = new Uint8Array(32);
  token.set(body);
  token.set(await mac(boot, kind, body), body.byteLength);
  return b64(token);
}
const mkBoot = async (boot) =>
  mkToken(boot, "bootstrap", Date.now() + 2 * 60 * 1000, rand(12));
async function verify(v, boot, kind, allowExpired = false, expected = null) {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(v)) return false;
  if (expected !== null && v !== expected) return false;
  let token;
  try {
    token = un64(v);
  } catch {
    return false;
  }
  if (token.byteLength !== 32 || b64(token) !== v) return false;
  const body = token.slice(0, 4 + 12);
  const sig = token.slice(body.byteLength);
  const exp = new DataView(
    body.buffer,
    body.byteOffset,
    body.byteLength,
  ).getUint32(0, false);
  if (!allowExpired && exp <= Math.floor(Date.now() / 1000)) return false;
  const want = await mac(boot, kind, body);
  let diff = sig.byteLength ^ want.byteLength;
  for (let i = 0; i < want.length; i++) diff |= sig[i] ^ want[i];
  return diff === 0;
}
const bearer = (v) => /^Bearer ([^\s]+)$/.exec(v || "")?.[1] ?? null;
const binary = (req) =>
  req.headers.get("Content-Type")?.trim().toLowerCase() ===
  "application/octet-stream";
// Sandboxed WKWebView requests can send Origin: null even with allow-same-origin.
// This metadata check is followed by signed bootstrap/session/lane authentication;
// an opaque origin alone never authorizes a request. Keep other origins rejected.
const originAllowed = (req, url, publicHost = "") => {
  const origin = req.headers.get("Origin");
  if (origin === null || origin === "null" || origin === url.origin) return true;
  if (!publicHost) return false;
  return origin === `https://${publicHost}` || origin === `http://${publicHost}`;
};
function hello(body) {
  if (
    body.byteLength !== 9 ||
    body[0] !== 0x10 ||
    body[1] !== 0 ||
    body[2] !== 0 ||
    body[3] !== 0 ||
    new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(
      4,
      false,
    ) !== 1 ||
    body[8] !== 1
  ) {
    throw Error();
  }
}
function basePathOf(value) {
  const path = String(value ?? "").trim();
  if (!path) return "";
  if (
    path.length > 128 ||
    !path
      .split("/")
      .every((part) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(part))
  )
    throw Error();
  return path;
}
const baseOf = (path) => (path ? `/${path}/` : "/");
const mkCfg = ({ SECRET, BOOT, BASE_PATH, PUBLIC_HOST }) => {
  const secret = String(SECRET || "").trim(),
    boot = String(BOOT || "").trim(),
    basePath = basePathOf(BASE_PATH);
  if (!secret) throw Error();
  if (boot.length < 16) throw Error();
  if (!SECRET || !BOOT) throw Error();
  let publicHost = "";
  if (PUBLIC_HOST) {
    publicHost = hostOf(String(PUBLIC_HOST).trim().toLowerCase());
  }
  return {
    secret,
    key: getKey(secret),
    boot,
    basePath,
    base: baseOf(basePath),
    publicHost,
  };
};
async function mkCap(secret, host, basePath = "") {
  const path = basePathOf(basePath);
  const key = macKey(
    getKey(secret, true),
    `bridge:${String(secret).trim().toLowerCase()}`,
  );
  const context = path
    ? `tdesktop-web-proxy-bridge-v2\n${hostOf(host)}\n${path}`
    : `tdesktop-web-proxy-bridge-v1\n${hostOf(host)}`;
  return b64(await sign(key, txt.encode(context)));
}
async function bridge(url, secret, basePath = "", publicHost = "") {
  const path = basePathOf(basePath);
  if (url.pathname !== baseOf(path) || url.search.length !== 51) return null;
  const cand = url.search.slice(8);
  if (url.search !== `?bridge=${cand}` || !/^[A-Za-z0-9_-]{43}$/.test(cand))
    return null;
  const host = hostOf(url.hostname);
  let diff = 0;
  const want = await mkCap(secret, host, path);
  if (cand.length === want.length) {
    for (let i = 0; i < want.length; i++)
      diff |= cand.charCodeAt(i) ^ want.charCodeAt(i);
  } else diff = 1;
  if (!diff) return host;
  // A fronting proxy may rewrite the Host header, so the client signs the
  // public hostname while the worker only sees the upstream one.
  if (publicHost) {
    const alt = await mkCap(secret, publicHost, path);
    let altDiff = 0;
    if (cand.length !== alt.length) return null;
    for (let i = 0; i < alt.length; i++)
      altDiff |= cand.charCodeAt(i) ^ alt.charCodeAt(i);
    if (!altDiff) return publicHost;
  }
  return null;
}
const sha = async (v) =>
  new Uint8Array(await CRYPTO.subtle.digest("SHA-256", u8(v)));
function step(ctr, n) {
  let carry = n;
  for (let i = ctr.length - 1; i >= 0 && carry; i--) {
    const next = ctr[i] + (carry & 0xff);
    ctr[i] = next & 0xff;
    carry = Math.floor(carry / 256) + Math.floor(next / 256);
  }
  if (carry) throw Error();
}
const mkCtr = (key, ctr) => {
  let iv = dup(ctr),
    tail = nil;
  const ready = CRYPTO.subtle.importKey(
    "raw",
    u8(key),
    { name: "AES-CTR" },
    false,
    ["encrypt"],
  );
  const crypt = async (v) => {
    const b = u8(v);
    if (!b.byteLength) return new Uint8Array(0);
    const key = await ready;
    if (!tail.byteLength && !(b.byteLength % 16)) {
      const raw = new Uint8Array(
        await CRYPTO.subtle.encrypt(
          { name: "AES-CTR", counter: iv.slice(), length: 128 },
          key,
          b,
        ),
      );
      step(iv, b.byteLength / 16);
      return raw;
    }
    if (b.byteLength <= tail.byteLength) {
      const out = new Uint8Array(b.byteLength);
      for (let i = 0; i < b.byteLength; i++) out[i] = b[i] ^ tail[i];
      tail = tail.slice(b.byteLength);
      return out;
    }
    const skip = tail.byteLength ? 16 - tail.byteLength : 0;
    const ctr = iv.slice();
    if (skip) {
      for (let i = ctr.length - 1; i >= 0; i--) if (ctr[i]--) break;
    }
    const end = skip + b.byteLength;
    const block = new Uint8Array(Math.ceil(end / 16) * 16);
    block.set(b, skip);
    const raw = new Uint8Array(
      await CRYPTO.subtle.encrypt(
        { name: "AES-CTR", counter: ctr, length: 128 },
        key,
        block,
      ),
    );
    tail = raw.slice(end);
    step(iv, block.byteLength / 16 - (skip ? 1 : 0));
    return raw.subarray(skip, end);
  };
  return { crypt };
};
async function cipher(head, secret, reverse) {
  const mat = dup(u8(head).subarray(8, 56));
  if (reverse) mat.reverse();
  const key = secret.byteLength
    ? await sha(cat(mat.subarray(0, 32), secret))
    : mat.subarray(0, 32);
  return mkCtr(key, mat.subarray(32, 48));
}
async function wireHead(head) {
  const ctr = await cipher(head, nil, false);
  const raw = await ctr.crypt(head);
  raw.set(u8(head).subarray(0, 56));
  return { wire: raw, cipher: ctr };
}
const hosts = (dc, media) => [
  `kws${dc}${media ? "-1" : ""}.web.telegram.org`,
  `kws${dc}${media ? "" : "-1"}.web.telegram.org`,
];
async function dial({ target, media, signal, budget }) {
  for (const host of hosts(target + 1, media)) {
    if (signal?.aborted) throw Error();
    const url = `wss://${host}/apiws`;
    let kws;
    try {
      kws = mkWire(new WebSocket(url, "binary"), 7500, signal, budget);
      await kws.ready;
      if (signal?.aborted) throw Error();
      return kws;
    } catch (err) {
      kws?.close();
      if (signal?.aborted) throw err;
    }
  }
  throw Error();
}
const mkWire = (ws, ms, signal, budget = mkBudget()) => {
  const q = [],
    wait = [],
    held = new Map();
  let h = 0,
    qBytes = 0,
    heldBytes = 0,
    heldItems = 0,
    closed = false,
    dead = false,
    up = false,
    fault = null;
  let pWake = null,
    pNeed,
    openTimer,
    readyOk,
    readyBad;
  const ready = new Promise((ok, bad) => {
    readyOk = ok;
    readyBad = bad;
  });
  const onAbort = () => {
    end(Error());
    close();
  };
  const onOpen = () => {
    if (closed) return;
    if (ws.protocol !== "binary") {
      end(Error());
      close();
      return;
    }
    up = true;
    clearTimeout(openTimer);
    readyOk(api);
  };
  const onData = (v) => {
    if (closed) return;
    let b;
    try {
      if (typeof v === "string") throw Error();
      b = u8(v);
    } catch {
      end(Error());
      close();
      return;
    }
    if (!b.byteLength) return;
    if (b.byteLength > CFG.laneBytes) {
      end(Error());
      close();
      return;
    }
    if (
      qBytes + heldBytes + b.byteLength > CFG.laneBytes ||
      q.length - h + heldItems >= CFG.laneItems
    ) {
      end(Error());
      close();
      return;
    }
    try {
      budget.reserve(b.byteLength, 1);
    } catch {
      end(Error());
      close();
      return;
    }
    const waiter = wait.shift();
    if (waiter) {
      held.set(b, 1);
      heldBytes += b.byteLength;
      heldItems++;
      waiter.resolve(b);
    } else {
      q.push(b);
      qBytes += b.byteLength;
      if (pWake && (qBytes >= pNeed || b.byteLength >= CFG.dnPack)) pWake();
    }
  };
  const end = (err = null) => {
    if (closed) return;
    closed = true;
    fault = err;
    clearTimeout(openTimer);
    signal?.removeEventListener("abort", onAbort);
    if (!up) readyBad(err || Error());
    pWake?.();
    for (const waiter of wait.splice(0))
      err ? waiter.reject(err) : waiter.resolve(null);
  };
  const write = async (v) => {
    await ready;
    if (closed) throw fault || Error();
    ws.send(u8(v));
  };
  const take = async () => {
    await ready;
    if (h < q.length) {
      const msg = q[h];
      q[h++] = null;
      qBytes -= msg.byteLength;
      held.set(msg, 1);
      heldBytes += msg.byteLength;
      heldItems++;
      trim();
      return msg;
    }
    if (fault) throw fault;
    if (closed) return null;
    return new Promise((ok, bad) => wait.push({ resolve: ok, reject: bad }));
  };
  const pack = async () => {
    const first = await take();
    if (dead) return null;
    if (!first || first.byteLength >= CFG.dnPack) return first;
    if (!closed && qBytes < CFG.dnPack - first.byteLength) {
      await new Promise((ok) => {
        pNeed = CFG.dnPack - first.byteLength;
        const timer = setTimeout(() => pWake?.(), CFG.dnMs);
        pWake = () => {
          clearTimeout(timer);
          pWake = null;
          ok();
        };
      });
    }
    if (dead) return null;
    let n = first.byteLength,
      end = h;
    while (end < q.length && n + q[end].byteLength <= CFG.dnPack) {
      n += q[end++].byteLength;
    }
    if (end === h) return first;
    const b = new Uint8Array(n);
    b.set(first);
    let items = held.get(first);
    held.delete(first);
    let o = first.byteLength;
    while (h < end) {
      const part = q[h];
      q[h++] = null;
      b.set(part, o);
      o += part.byteLength;
      qBytes -= part.byteLength;
      heldBytes += part.byteLength;
      heldItems++;
      items++;
    }
    held.set(b, items);
    trim();
    return b;
  };
  const trim = () => {
    if (h === q.length) {
      q.length = 0;
      h = 0;
    } else if (h >= 256 && h * 2 >= q.length) {
      q.splice(0, h);
      h = 0;
    }
  };
  const releasePack = (b) => {
    const items = held.get(b);
    if (!items) return;
    held.delete(b);
    heldBytes -= b.byteLength;
    heldItems -= items;
    budget.release(b.byteLength, items);
  };
  const close = () => {
    if (dead) return;
    dead = true;
    if (!closed) end();
    budget.release(qBytes + heldBytes, q.length - h + heldItems);
    held.clear();
    heldBytes = heldItems = 0;
    q.length = h = qBytes = 0;
    try {
      ws.close(1000);
    } catch {}
  };
  const api = {
    ready,
    write,
    readPack: pack,
    releasePack,
    close,
    get closed() {
      return closed;
    },
    get queuedBytes() {
      return qBytes;
    },
  };
  ws.binaryType = "arraybuffer";
  ws.addEventListener("open", onOpen);
  ws.addEventListener("message", (e) => onData(e.data));
  ws.addEventListener("error", () => end(Error()));
  ws.addEventListener("close", (e) =>
    end(e?.code && e.code !== 1000 ? Error() : null),
  );
  openTimer = setTimeout(() => {
    end(Error());
    close();
  }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  return api;
};
const mkPkt = (mode, budget = mkBudget()) => {
  let tail = nil;
  const held = new Set();
  const push = (v) => {
    const b = u8(v);
    if (b.byteLength) {
      budget.reserve(b.byteLength, 0);
      tail = tail.byteLength ? cat(tail, b) : b;
    }
    const pkts = [];
    let o = 0;
    try {
      for (;;) {
        const avail = tail.byteLength - o;
        let hLen;
        let pLen;
        if (mode === 0xef) {
          if (avail < 1) break;
          let words = tail[o] & 0x7f;
          if (words === 0x7f) {
            if (avail < 4) break;
            words = tail[o + 1] | (tail[o + 2] << 8) | (tail[o + 3] << 16);
            hLen = 4;
          } else hLen = 1;
          pLen = words * 4;
        } else {
          if (avail < 4) break;
          pLen =
            new DataView(tail.buffer, tail.byteOffset + o, 4).getUint32(
              0,
              true,
            ) & 0x7fffffff;
          hLen = 4;
        }
        if (!pLen || pLen > 8 * 1024 * 1024) throw Error();
        const total = hLen + pLen;
        if (avail < total) break;
        if (held.size >= CFG.laneItems) throw Error("packet item limit");
        budget.reserve(0, 1);
        const packet = tail.subarray(o, o + total);
        held.add(packet);
        pkts.push(packet);
        o += total;
      }
    } finally {
      if (o) {
        tail = o === tail.byteLength ? nil : tail.slice(o);
      }
    }
    if (tail.byteLength > 8 * 1024 * 1024 + 4) throw Error();
    return pkts;
  };
  const clear = () => {
    budget.release(
      tail.byteLength +
        [...held].reduce((n, packet) => n + packet.byteLength, 0),
      held.size,
    );
    held.clear();
    tail = nil;
  };
  const releasePacket = (packet) => {
    if (held.delete(packet)) budget.release(packet.byteLength, 1);
  };
  return { push, clear, releasePacket };
};
const mkStream = ({ secret, emit, onClose, budget = mkBudget() }) => {
  let hdr = nil,
    cIn = null,
    cOut = null,
    kIn = null,
    kOut = null,
    peer = null,
    pkt = null;
  let init = false,
    closed = false,
    chain = Promise.resolve();
  const ac = new AbortController(),
    uq = new Set();
  const push = (v) => {
    if (closed) return Promise.reject(Error());
    const job = { bytes: u8(v) };
    uq.add(job);
    chain = chain.then(async () => {
      if (closed) throw Error();
      if (!job.bytes) return job.result;
      const jobs = [job];
      let n = job.bytes.byteLength;
      for (const next of uq) {
        if (next === job) continue;
        if (n >= CFG.upPack || n + next.bytes.byteLength > CFG.upPack) break;
        n += next.bytes.byteLength;
        jobs.push(next);
      }
      const b =
        jobs.length === 1 ? job.bytes : cat(...jobs.map((x) => x.bytes));
      for (const item of jobs) {
        uq.delete(item);
        item.bytes = null;
      }
      const out = await feed(b);
      for (const item of jobs) item.result = out;
      return out;
    });
    return chain;
  };
  const feed = async (b) => {
    if (closed) throw Error();
    if (init && peer.closed) return false;
    if (!b.byteLength) return;
    if (!init) {
      const need = 64 - hdr.byteLength;
      if (b.byteLength < need) {
        hdr = cat(hdr, b);
        return;
      }
      hdr = cat(hdr, b.subarray(0, need));
      await start();
      const rest = b.subarray(need);
      if (rest.byteLength) return write(rest);
      return;
    }
    return write(b);
  };
  const start = async () => {
    const raw = hdr;
    const cr = await cipher(raw, secret, false);
    const plain = await cr.crypt(raw);
    if (closed) return;
    const info = headOf(plain);
    const head = mkHead(info.mode, info.target, info.media);
    const [cw, out, kr] = await Promise.all([
      cipher(raw, secret, true),
      wireHead(head),
      cipher(head, nil, true),
    ]);
    if (closed) return;
    const kws = await dial({
      target: info.target,
      media: info.media,
      signal: ac.signal,
      budget,
    });
    if (closed) {
      kws.close();
      return;
    }
    peer = kws;
    cIn = cr;
    cOut = cw;
    kOut = out.cipher;
    kIn = kr;
    pkt = mkPkt(info.mode, budget);
    await kws.write(out.wire);
    if (closed) return;
    hdr = nil;
    init = true;
    pump().catch(() => close());
  };
  const write = async (raw) => {
    if (closed || peer.closed) return false;
    const parser = pkt;
    let pkts;
    budget.reserve(raw.byteLength, 0);
    try {
      const plain = await cIn.crypt(raw);
      if (closed || peer.closed) return false;
      pkts = parser.push(plain);
    } finally {
      budget.release(raw.byteLength, 0);
    }
    try {
      for (let start = 0; start < pkts.length;) {
        let end = start + 1,
          n = pkts[start].byteLength;
        while (end < pkts.length && n + pkts[end].byteLength <= CFG.upPack) {
          n += pkts[end++].byteLength;
        }
        const first = pkts[start];
        const b =
          end === start + 1
            ? first
            : new Uint8Array(first.buffer, first.byteOffset, n);
        if (closed || peer.closed) return false;
        budget.reserve(n, 0);
        try {
          const wire = await kOut.crypt(b);
          for (let o = 0; start < end; start++) {
            if (closed || peer.closed) return false;
            const n = pkts[start].byteLength;
            try {
              await peer.write(wire.subarray(o, o + n));
            } catch (err) {
              if (closed || peer.closed) return false;
              throw err;
            }
            o += n;
            parser.releasePacket(pkts[start]);
          }
        } finally {
          budget.release(n, 0);
        }
      }
    } finally {
      for (const packet of pkts) parser.releasePacket(packet);
    }
  };
  const pump = async () => {
    while (!closed) {
      const source = peer;
      const b = await source.readPack();
      if (closed) return;
      if (!b) return close();
      let scratch = 0;
      try {
        budget.reserve(b.byteLength * 2, 0);
        scratch = b.byteLength * 2;
        const plain = await kIn.crypt(b);
        if (closed) return;
        const raw = await cOut.crypt(plain);
        if (closed) return;
        await emit(raw);
      } finally {
        if (scratch) budget.release(scratch, 0);
        source.releasePack(b);
      }
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    ac.abort();
    try {
      peer?.close();
    } catch {}
    for (const job of uq) job.bytes = null;
    uq.clear();
    hdr = nil;
    pkt?.clear();
    cIn = cOut = kIn = kOut = peer = null;
    try {
      onClose();
    } catch {}
  };
  return { push, close };
};
const mkSession = ({
  secret,
  sid,
  onClose,
  lease,
  budget = mkBudget(),
  onActivity = () => {},
  output,
}) => {
  if (typeof output !== "function") throw Error();
  let closed = false,
    tx = Promise.resolve(),
    cur = null;
  const openTimer = setTimeout(() => close(), CFG.openMs);
  const receive = (body) => {
    if (closed) return;
    if (lease?.deleted) return close();
    const b = u8(body);
    if (!b.byteLength || b.byteLength > CFG.carrierBytes) throw Error();
    for (const frame of frames(b)) {
      if (closed) return;
      const delta = check(frame);
      onActivity();
      if (frame.sid !== sid || sid === 0) throw Error();
      if (!cur && frame.type !== 1) throw Error();
      if (frame.type !== 1 && cur?.closed) continue;
      if (frame.type === 1) open();
      else if (frame.type === 2) write(frame.payload);
      else if (frame.type === 4) grant(delta);
      else if (frame.type === 3) end(false);
      else throw Error();
    }
  };
  const send = (type, data = nil) => {
    const out = enc(type, sid, data);
    const st = type === 2 || type === 4 ? cur : null;
    tx = tx.then(async () => {
      if (closed) throw Error();
      if ((type === 2 || type === 4) && (!st || st.closed)) return;
      await output(out);
    });
    return tx;
  };
  const open = () => {
    if (closed) return;
    if (cur) throw Error();
    const st = {
      in: 4 * 1024 * 1024,
      out: 4 * 1024 * 1024,
      wake: null,
      closed: false,
      proxy: null,
      pItems: 0,
      pBytes: 0,
    };
    st.proxy = mkStream({
      secret,
      budget,
      emit: (b) => emitDn(st, b),
      onClose: () => {
        if (!closed && !st.closed) end(true);
      },
    });
    cur = st;
  };
  const write = (data) => {
    if (closed || cur?.closed) return;
    const st = cur;
    if (!st || st.closed) throw Error();
    const n = data.byteLength;
    if (n > st.in || st.pItems >= CFG.laneItems) throw Error();
    budget.reserve(n, 1);
    st.in -= n;
    st.pItems++;
    st.pBytes += n;
    st.proxy
      .push(data)
      .then(
        (accepted) => {
          freeUp(st, n);
          if (closed || st.closed || accepted === false) return;
          st.in += n;
          const delta = new Uint8Array(4);
          new DataView(delta.buffer).setUint32(0, n);
          send(4, delta).catch(() => close());
        },
        () => {
          freeUp(st, n);
          if (!closed && !st.closed) st.proxy.close();
        },
      )
      .catch(() => close());
  };
  const freeUp = (st, n) => {
    if (st.closed) return;
    st.pItems--;
    st.pBytes -= n;
    budget.release(n, 1);
  };
  const emitDn = async (st, b) => {
    onActivity();
    clearTimeout(openTimer);
    for (let o = 0; o < b.byteLength;) {
      while (!closed && !st.closed && st.out === 0) {
        await new Promise((ok) => {
          st.wake = ok;
        });
      }
      if (closed || st.closed) throw Error();
      const n = Math.min(64 * 1024, b.byteLength - o, st.out);
      st.out -= n;
      await send(2, b.subarray(o, o + n));
      o += n;
    }
  };
  const grant = (n) => {
    if (closed || cur?.closed) return;
    const st = cur;
    if (!st || st.closed) throw Error();
    if (n > 4 * 1024 * 1024 - st.out) throw Error();
    st.out += n;
    wake(st);
  };
  const stop = (st) => {
    st.closed = true;
    budget.release(st.pBytes, st.pItems);
    st.pBytes = st.pItems = 0;
    wake(st);
    st.proxy.close();
  };
  const end = (notify) => {
    if (closed || cur?.closed) return;
    const st = cur;
    if (!st) throw Error();
    stop(st);
    if (notify)
      send(3).then(
        () => close(),
        () => close(),
      );
    else close();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(openTimer);
    if (cur) stop(cur);
    cur = null;
    onClose?.();
    onClose = null;
  };
  return { receive, close, get closed() { return closed; } };
};
const protocolError = () => Object.assign(Error("protocol"), { protocol: true });
const sameBytes = (a, b) => {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
};
const mkCarrier = ({
  sid,
  secret,
  lease,
  budget,
  onActivity,
  onProtocol,
}) => {
  const pending = [];
  let head = 0,
    pendingBytes = 0,
    pendingItems = 0,
    unacked = null,
    unackedBytes = 0,
    unackedItems = 0,
    unackedBase = 0n,
    cursor = 0n,
    lastSequence = 0n,
    lastDigest = null,
    closed = false,
    destroyed = false,
    activePoll = null;
  const trim = () => {
    if (head === pending.length) {
      pending.length = head = 0;
    } else if (head >= 256 && head * 2 >= pending.length) {
      pending.splice(0, head);
      head = 0;
    }
  };
  const releaseUnacked = () => {
    if (!unacked) return;
    budget.release(unackedBytes, unackedItems);
    unacked = null;
    unackedBytes = unackedItems = 0;
  };
  const releasePending = () => {
    if (pendingBytes || pendingItems)
      budget.release(pendingBytes, pendingItems);
    pending.length = head = pendingBytes = pendingItems = 0;
  };
  const empty = (value) => ({
    body: null,
    cursor: String(value),
    closed: false,
  });
  const cleanupPoll = (token) => {
    if (activePoll !== token) return;
    activePoll = null;
    clearTimeout(token.timer);
    token.signal?.removeEventListener("abort", token.abort);
  };
  const finishPoll = (token, result) => {
    if (activePoll !== token) return;
    cleanupPoll(token);
    token.resolve(result);
  };
  const takeBatch = () => {
    let size = 0,
      items = 0,
      end = head;
    while (end < pending.length && items < 4096) {
      const next = pending[end];
      if (items && size + next.byteLength > CFG.carrierBytes) break;
      size += next.byteLength;
      items++;
      end++;
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (let i = head; i < end; i++) {
      body.set(pending[i], offset);
      offset += pending[i].byteLength;
    }
    for (let i = head; i < end; i++) pending[i] = null;
    head = end;
    pendingBytes -= size;
    pendingItems -= items;
    trim();
    unacked = body;
    unackedBytes = size;
    unackedItems = items;
    unackedBase = cursor;
    cursor++;
    return { body, cursor: String(cursor), closed: false };
  };
  const checkPoll = (token) => {
    if (activePoll !== token) return;
    if (pending.length) return finishPoll(token, takeBatch());
    if (closed)
      return finishPoll(token, {
        body: null,
        cursor: String(token.cursor),
        closed: sid !== 0,
      });
  };
  const queue = (out) => {
    const bytes = u8(out);
    if (
      bytes.byteLength > CFG.carrierBytes ||
      pendingBytes + unackedBytes + bytes.byteLength > CFG.laneBytes ||
      pendingItems + unackedItems >= CFG.laneItems
    )
      throw Error("lane queue limit");
    budget.reserve(bytes.byteLength, 1);
    pending.push(bytes);
    pendingBytes += bytes.byteLength;
    pendingItems++;
    trim();
    activePoll?.check();
  };
  let session = null;
  if (sid)
    session = mkSession({
      secret,
      sid,
      lease,
      budget,
      onActivity,
      output: (out) => {
        try {
          queue(out);
        } catch (error) {
          fail();
          throw error;
        }
      },
      onClose: () => {
        closed = true;
        activePoll?.check();
      },
    });
  const fail = () => {
    if (destroyed) return;
    closed = true;
    releasePending();
    releaseUnacked();
    session?.close();
    activePoll?.check();
    onProtocol();
  };
  const up = async (body, values, sequence) => {
    const digest = await sha(body);
    if (sequence === lastSequence) {
      if (!sameBytes(digest, lastDigest)) fail();
      else return;
      throw protocolError();
    }
    if (sequence !== lastSequence + 1n) {
      fail();
      throw protocolError();
    }
    if (sid && !closed) {
      try {
        session.receive(body);
      } catch {
        fail();
        throw protocolError();
      }
    }
    lastSequence = sequence;
    lastDigest = digest;
  };
  const down = async (value, signal) => {
    if (unacked) {
      if (value === unackedBase)
        return { body: unacked, cursor: String(cursor), closed: false };
      if (value !== cursor) {
        fail();
        throw protocolError();
      }
      releaseUnacked();
    } else if (value !== cursor) {
      fail();
      throw protocolError();
    }
    if (activePoll) finishPoll(activePoll, empty(activePoll.cursor));
    if (pending.length) return takeBatch();
    if (closed) return { body: null, cursor: String(value), closed: sid !== 0 };
    if (signal?.aborted) throw signal.reason || Error();
    return new Promise((resolve, reject) => {
      const token = {
        cursor: value,
        signal,
        resolve,
        reject,
        timer: null,
        abort: null,
        check: null,
      };
      token.check = () => checkPoll(token);
      token.abort = () => {
        if (activePoll !== token) return;
        cleanupPoll(token);
        reject(signal.reason || Error());
      };
      activePoll = token;
      token.timer = setTimeout(() => {
        if (activePoll !== token) return;
        checkPoll(token);
        if (activePoll === token) finishPoll(token, empty(token.cursor));
      }, CFG.pollMs);
      signal?.addEventListener("abort", token.abort, { once: true });
      checkPoll(token);
    });
  };
  const close = () => {
    if (destroyed) return;
    destroyed = true;
    closed = true;
    session?.close();
    releasePending();
    releaseUnacked();
    activePoll && finishPoll(activePoll, empty(activePoll.cursor));
  };
  const reject = () => {
    queue(enc(3, sid));
    closed = true;
    activePoll?.check();
  };
  return {
    sid,
    up,
    down,
    close,
    reject,
    parse: (body) => parseLaneBody(body, sid),
    get closed() { return closed; },
  };
};
function mkPage(host, boot, basePath = "") {
  const nonce = b64(rand(18));
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connection</title></head><body><script nonce="__NONCE__">
(()=>{'use strict';
const relayBase=__RELAY_BASE__,boot=__BOOTSTRAP__,batchLimit=__BATCH_LIMIT__;
const aNonce=/^#android=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1]??'';history.replaceState(null,'',location.pathname);
let init=false,closed=false,port=null,sessionToken='',createStarted=false,delSent=false,refreshJob=null,refreshTimer=0,qBytes=0,qItems=0;
const pending=[],lanes=new Map(),closedLanes=new Set(),closedOrder=[],qMax=33554432,iMax=16384,msgMax=2097152,laneMax=8388608,laneItems=1024,closedLaneLimit=4096;
const state=st=>port&&!closed&&port.postMessage({t:'status',state:st});
const opts=(method,token,body,headers,signal,keepalive)=>({method,body,signal,keepalive:!!keepalive,mode:'same-origin',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',headers:Object.assign(token?{Authorization:'Bearer '+token}:{},body?{'Content-Type':'application/octet-stream'}:{},headers||{})});
function check(v){if(!(v instanceof ArrayBuffer)||!v.byteLength||v.byteLength>msgMax)throw Error();const view=new DataView(v);let o=0,n=0;while(o<v.byteLength){if(v.byteLength-o<8||n++>=4096)throw Error();const type=view.getUint8(o),size=view.getUint32(o+4),end=o+8+size;if(size>1048576||end>v.byteLength||(type===2&&!size))throw Error();o=end;}return v;}
function split(v){check(v);const view=new DataView(v),out=[];let o=0;while(o<v.byteLength){const size=view.getUint32(o+4),end=o+8+size;out.push({type:view.getUint8(o),id:(view.getUint8(o+1)<<16)|(view.getUint8(o+2)<<8)|view.getUint8(o+3),data:o===0&&end===v.byteLength?v:v.slice(o,end)});o=end;}return out;}
function reserve(v,lane){if(!v.byteLength||qBytes>qMax-v.byteLength||qItems>=iMax||lane&&(lane.bytes>laneMax-v.byteLength||lane.items>=laneItems))return false;qBytes+=v.byteLength;qItems++;if(lane){lane.bytes+=v.byteLength;lane.items++;}return true;}
function release(size,count,lane){qBytes-=size;qItems-=count;if(lane){lane.bytes-=size;lane.items-=count;}}
function join(values,lane){let total=0,count=0;while(count<values.length&&count<4096){const next=values[count];if(count&&total+next.byteLength>batchLimit)break;total+=next.byteLength;count++;}const body=new Uint8Array(total);let o=0;for(const value of values.splice(0,count)){body.set(new Uint8Array(value),o);o+=value.byteLength;}return{body:body.buffer,total,count};}
function retryAfter(res){const value=res.headers.get('Retry-After');if(!value)return 0;const seconds=Number(value);if(Number.isFinite(seconds)&&seconds>=0)return Math.min(seconds*1000,30000);const when=Date.parse(value);return Number.isFinite(when)?Math.max(0,Math.min(when-Date.now(),30000)):0;}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function request(path,makeOpts){let delay=250,attempt=0;const deadline=Date.now()+90000;for(;;){const options=makeOpts(),controller=new AbortController(),external=options.signal,abort=()=>controller.abort();if(external)external.addEventListener('abort',abort,{once:true});options.signal=controller.signal;const timer=setTimeout(abort,90000);let wait=0,unavailable=false;try{const res=await fetch(relayBase+path,options);if(res.status!==503)return res;unavailable=true;wait=retryAfter(res);await res.arrayBuffer();}catch(error){if(closed||(external&&external.aborted))throw error;if(++attempt===9)throw Error('carrier retry limit');}finally{clearTimeout(timer);if(external)external.removeEventListener('abort',abort);}if(unavailable&&Date.now()>=deadline)throw Error('carrier retry limit');state('reconnecting');await pause(wait||delay+Math.floor(Math.random()*Math.max(1,delay/4)));if(!unavailable)delay=Math.min(delay*2,5000);}}
function fail(){if(closed)return;state('failed');port?.postMessage({t:'close'});close(true);}
function drop(){if(delSent||!sessionToken)return;delSent=true;fetch(relayBase+'api/v1/session',opts('DELETE',sessionToken,null,null,null,true)).catch(()=>{});}
function ensureLane(id){let lane=lanes.get(id);if(!lane){lane={id,sequence:1,cursor:'0',pending:[],bytes:0,items:0,running:false,polling:false,controller:null,finished:false};lanes.set(id,lane);}return lane;}
function rememberClosed(id){if(!id||closedLanes.has(id))return;if(closedOrder.length===closedLaneLimit)closedLanes.delete(closedOrder.shift());closedLanes.add(id);closedOrder.push(id);}
function finishLane(lane,notify){if(lane.finished||lanes.get(lane.id)!==lane)return;lane.finished=true;lane.controller?.abort();release(lane.bytes,lane.items,lane);lane.bytes=lane.items=0;lane.pending.length=0;lanes.delete(lane.id);rememberClosed(lane.id);if(notify&&port&&!closed){const frame=new ArrayBuffer(8),b=new Uint8Array(frame);b[0]=3;b[1]=lane.id>>>16;b[2]=lane.id>>>8;b[3]=lane.id;port.postMessage(frame,[frame]);}}
function queueLane(value){let lane=lanes.get(value.id);if(!lane&&(value.type===2||value.type===3||value.type===4))return;if(!lane&&value.id===0&&value.type===6)lane=ensureLane(0);if(!lane&&closedLanes.has(value.id))throw Error();if(!lane&&(value.type!==1||value.id===0))throw Error();lane=lane||ensureLane(value.id);if(lane.finished||value.id===0&&value.type!==6)throw Error();if(!reserve(value.data,lane)){fail();return;}lane.pending.push(value.data);runLaneUp(lane);}
async function runLaneUp(lane){if(lane.running||lane.finished)return;lane.running=true;try{while(!closed&&sessionToken&&lane.pending.length){const batch=join(lane.pending,lane),sequence=String(lane.sequence),id=String(lane.id);const res=await request('api/v1/up',()=>opts('POST',sessionToken,batch.body,{'X-Up-Seq':sequence,'X-Lane-ID':id}));if(res.status!==204||res.headers.get('X-Up-Ack')!==sequence)throw Error();if(lanes.get(lane.id)===lane){release(batch.total,batch.count,lane);port.postMessage({t:'traffic',up:batch.total,down:0});lane.sequence++;if(!lane.polling)pollLane(lane);}}}catch(error){if(!closed)fail();}finally{lane.running=false;}}
async function pollLane(lane){if(lane.polling||lane.finished)return;lane.polling=true;try{while(!closed&&sessionToken&&lanes.get(lane.id)===lane){const controller=new AbortController(),id=String(lane.id);lane.controller=controller;const res=await request('api/v1/down',()=>opts('POST',sessionToken,null,{'X-Down-Cursor':lane.cursor,'X-Lane-ID':id},controller.signal));if(res.status===204){if(res.headers.get('X-Lane-Closed')==='1'){finishLane(lane,false);return;}state('connected');continue;}if(res.status!==200)throw Error();const next=res.headers.get('X-Down-Cursor')||'',data=await res.arrayBuffer();if(!next||!data.byteLength)throw Error();const values=split(data);if(values.some(value=>value.id!==lane.id))throw Error();if(closed)return;port.postMessage({t:'traffic',up:0,down:data.byteLength});port.postMessage(data,[data]);lane.cursor=next;state('connected');}}catch(error){if(!closed)fail();}finally{lane.polling=false;lane.controller=null;}}
async function create(first){try{state('connecting');const res=await request('api/v1/session',()=>opts('POST',boot,first));if(res.status!==200||res.headers.get('X-Carrier-Mode')!=='https-lanes')throw Error();sessionToken=res.headers.get('X-Session-Token')||'';if(!sessionToken)throw Error();const welcome=await res.arrayBuffer();check(welcome);if(closed){drop();return;}port.postMessage(welcome,[welcome]);ensureLane(0);for(const data of pending.splice(0)){release(data.byteLength,1,null);queueCarrier(data);}for(const lane of lanes.values()){runLaneUp(lane);pollLane(lane);}state('connected');scheduleRefresh();}catch(error){fail();}}
function queueCarrier(data){try{for(const value of split(data))queueLane(value);}catch(error){fail();}}
function tokenExpiry(){try{const raw=atob(sessionToken.replace(/-/g,'+').replace(/_/g,'/')+'=');return new DataView(Uint8Array.from(raw,c=>c.charCodeAt(0)).buffer).getUint32(0)*1000;}catch{return 0;}}
async function ensureToken(force=false){if(closed||!sessionToken)throw Error();if(!force&&tokenExpiry()-Date.now()>300000)return;if(refreshJob)return refreshJob;refreshJob=(async()=>{const current=sessionToken,res=await request('api/v1/session',()=>opts('PUT',current));if(res.status!==200)throw Error();const next=res.headers.get('X-Session-Token');if(!next||next===current)throw Error();if(!closed)sessionToken=next;})().finally(()=>{refreshJob=null;});return refreshJob;}
function scheduleRefresh(delay=300000){clearTimeout(refreshTimer);if(closed)return;refreshTimer=setTimeout(async()=>{try{await ensureToken(true);scheduleRefresh();}catch{if(!closed)scheduleRefresh(15000);}},delay);}
function close(notify){if(closed)return;closed=true;clearTimeout(refreshTimer);for(const lane of [...lanes.values()])finishLane(lane,false);closedLanes.clear();closedOrder.length=0;if(notify)drop();port?.close();}
function start(next){init=true;port=next;port.onmessage=msg=>{const data=msg.data;if(data instanceof ArrayBuffer){if(!createStarted){try{check(data);}catch{fail();return;}createStarted=true;create(data);}else if(!sessionToken){if(!reserve(data,null)){fail();return;}pending.push(data);}else queueCarrier(data);}else if(data&&data.t==='close')close(true);};port.start();state('connecting');}
addEventListener('message',e=>{if(init||e.source!==parent||e.data===null||typeof e.data!=='object')return;const keys=Object.keys(e.data).sort();if(keys.length!==2||keys[0]!=='t'||keys[1]!=='v'||e.data.t!=='tproxy-init'||e.data.v!==1||e.ports.length!==1)return;let src;try{src=new URL(e.origin);}catch{return;}if(src.protocol!=='http:'||src.hostname!=='127.0.0.1'||!src.port||src.origin!==e.origin)return;start(e.ports[0]);});
const android=globalThis.TelegramWebProxy;
if(!init&&aNonce&&android&&typeof android.postMessage==='function'){const aPort={onmessage:null,start(){},close(){android.onmessage=null;},postMessage(value){if(value instanceof ArrayBuffer){let values;try{values=split(value);}catch{fail();return;}for(const frame of values)android.postMessage(frame.data);}else android.postMessage(JSON.stringify(value));}};android.onmessage=e=>{let data=e.data;if(typeof data==='string'){try{data=JSON.parse(data);}catch{return;}}aPort.onmessage?.({data});};start(aPort);android.postMessage(JSON.stringify({t:'tproxy-android-init',v:1,nonce:aNonce}));}
addEventListener('pagehide',()=>close(true),{once:true});})();
</script></body></html>`
    .replaceAll("__NONCE__", nonce)
    .replace("__RELAY_BASE__", JSON.stringify(`https://${host}${baseOf(basePath)}`))
    .replace("__BOOTSTRAP__", JSON.stringify(String(boot)))
    .replace("__BATCH_LIMIT__", String(CFG.carrierBytes));
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "child-src 'none'",
    "connect-src 'self'",
    "font-src 'none'",
    "form-action 'none'",
    "frame-ancestors http://127.0.0.1:*",
    "frame-src 'none'",
    "img-src 'none'",
    "manifest-src 'none'",
    "media-src 'none'",
    "object-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'none'",
    "worker-src 'none'",
    "sandbox allow-same-origin allow-scripts",
  ].join("; ");
  return { body, csp };
}

// Stateful coordination lives in exactly one object per hostname/base/SECRET.
// Live KWS sockets and CTR state cannot survive hibernation; durable storage
// preserves session tokens, stream IDs and revocation.
export class ProxyCoordinator {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.records = new Map();
    this.dirty = new Set();
    this.removed = new Set();
    this.budget = mkBudget();
    this.serial = Promise.resolve();
    this.nextAlarm = 0;
    this.ready = state.blockConcurrencyWhile(async () => {
      const ids = (await state.storage.get("recordIds")) || [];
      const rows = await Promise.all(
        ids.map((id) => state.storage.get(`record:${id}`)),
      );
      for (const row of rows)
        if (row)
          this.records.set(row.id, {
            ...row,
            used: new Set(row.used),
            handles: new Map(),
          });
    });
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.search || req.headers.get("Cookie")) return reply();
    if (req.method === "POST" && url.pathname === "/api/v1/session") {
      const cfg = mkCfg(this.env),
        token = bearer(req.headers.get("Authorization"));
      if (!binary(req) || !(await verify(token, cfg.boot, "bootstrap")))
        return reply();
      try {
        const body = await readBounded(req, 9);
        hello(body);
        req = new Request(req, { body });
      } catch {
        return reply();
      }
    } else if (req.method === "POST" && url.pathname === "/api/v1/up") {
      const cfg = mkCfg(this.env),
        token = bearer(req.headers.get("Authorization")),
        sequence = canonicalUint(req.headers.get("X-Up-Seq")),
        sid = laneId(req.headers.get("X-Lane-ID"));
      if (
        !binary(req) ||
        sid === null ||
        sequence === null ||
        sequence === 0n ||
        !(await verify(token, cfg.boot, "session"))
      )
        return reply();
      try {
        const body = await readBounded(req, CFG.carrierBytes, false);
        req = new Request(req, { body });
      } catch {
        return reply();
      }
    }
    if (req.method === "POST" && url.pathname === "/api/v1/down") {
      await this.serial;
      return this.handleDown(req);
    }
    await this.ready;
    const result = this.serial.then(() => this.handle(req));
    this.serial = result.catch(() => {});
    return result;
  }
  async persist() {
    const ids = [...this.records.keys()];
    const dirty = [...this.dirty];
    const removed = [...this.removed];
    const rows = dirty
      .map((id) => this.records.get(id))
      .filter(Boolean)
      .map(({ id, token, previous, expires, keepUntil, used, deleted }) => ({
        id,
        token,
        previous,
        expires,
        keepUntil,
        used: [...used],
        deleted,
      }));
    this.dirty.clear();
    this.removed.clear();
    try {
      for (const row of rows)
        await this.state.storage.put(`record:${row.id}`, row);
      await this.state.storage.put("recordIds", ids);
      for (const id of removed) await this.state.storage.delete(`record:${id}`);
    } catch (error) {
      for (const id of dirty) this.dirty.add(id);
      for (const id of removed) this.removed.add(id);
      throw error;
    }
    if (ids.length && !this.nextAlarm) {
      this.nextAlarm = Date.now() + CFG.renewMs;
      await this.state.storage.setAlarm(this.nextAlarm);
    } else if (!ids.length) {
      this.nextAlarm = 0;
      await this.state.storage.deleteAlarm();
    }
  }
  queuePersist() {
    const result = this.serial.then(() => this.persist());
    this.serial = result.catch(() => {});
    return result;
  }
  revoke(record) {
    record.deleted = true;
    record.used.clear();
    this.dirty.add(record.id);
    record.expires = Math.max(record.keepUntil, Date.now() + 2 * 60 * 1000);
    for (const lane of [...record.handles.values()]) lane.close();
    record.handles.clear();
  }
  reap() {
    const now = Date.now();
    for (const [id, record] of this.records) {
      if (!record.deleted && record.expires <= now) this.revoke(record);
      if (record.deleted && record.expires <= now) {
        for (const [sid, lane] of record.handles) {
          if (sid !== 0 && lane.closed) lane.close();
        }
        this.records.delete(id);
        this.dirty.delete(id);
        this.removed.add(id);
      }
    }
  }
  async alarm() {
    const result = this.serial.then(async () => {
      await this.ready;
      this.nextAlarm = 0;
      this.reap();
      await this.persist();
    });
    this.serial = result.catch(() => {});
    return result;
  }
  makeCarrier(record, sid, cfg) {
    const carrier = mkCarrier({
      sid,
      secret: cfg.key,
      lease: record,
      budget: this.budget,
      onActivity: () => {
        if (!record.deleted) {
          record.expires = Date.now() + CFG.idleMs;
          this.dirty.add(record.id);
        }
      },
      onProtocol: () => {
        this.revoke(record);
        this.queuePersist();
      },
    });
    record.handles.set(sid, carrier);
    return carrier;
  }
  ensureControl(record, cfg) {
    return record.handles.get(0) || this.makeCarrier(record, 0, cfg);
  }
  rememberLane(record, sid) {
    if (record.used.has(sid)) return false;
    if (record.used.size >= CFG.maxUsed) return false;
    record.used.add(sid);
    this.dirty.add(record.id);
    return true;
  }
  async handleDown(req) {
    await this.ready;
    const cfg = mkCfg(this.env),
      url = new URL(req.url),
      token = bearer(req.headers.get("Authorization")),
      candidate = this.records.get(token ? tokenId(token) : null),
      sid = laneId(req.headers.get("X-Lane-ID")),
      cursor = canonicalUint(req.headers.get("X-Down-Cursor"));
    this.reap();
    if (
      url.pathname !== "/api/v1/down" ||
      req.method !== "POST" ||
      req.headers.get("Content-Type") ||
      sid === null ||
      cursor === null ||
      !(await verify(token, cfg.boot, "session", false)) ||
      !(token === candidate?.token || token === candidate?.previous)
    )
      return reply();
    const record = candidate;
    if (
      !record ||
      record.deleted ||
      (record.token !== token && record.previous !== token)
    ) return reply();
    if (!(await emptyBody(req))) return reply();
    const carrier =
      record.handles.get(sid) || (sid === 0 ? this.ensureControl(record, cfg) : null);
    if (!carrier) return reply();
    let result;
    try {
      result = await carrier.down(cursor, req.signal);
    } catch (error) {
      if (error?.protocol) {
        this.revoke(record);
        await this.queuePersist();
        return reply();
      }
      return reply(null, 204);
    }
    record.expires = Date.now() + CFG.idleMs;
    this.dirty.add(record.id);
    return new Response(result.body, {
      status: result.body ? 200 : 204,
      headers: {
        "Cache-Control": "no-store",
        "X-Down-Cursor": result.cursor,
        ...(result.closed ? { "X-Lane-Closed": "1" } : {}),
        ...(result.body ? { "Content-Type": "application/octet-stream" } : {}),
      },
    });
  }
  async handle(req) {
    await this.ready;
    const cfg = mkCfg(this.env),
      url = new URL(req.url),
      method = req.method;
    this.reap();
    if (!originAllowed(req, url, cfg.publicHost)) return reply();
    if (url.pathname === "/api/v1/session") {
      const token = bearer(req.headers.get("Authorization"));
      if (method === "POST") {
        if (!binary(req) || !(await verify(token, cfg.boot, "bootstrap")))
          return reply();
        try {
          hello(await readBounded(req, 9));
        } catch {
          return reply();
        }
        const id = tokenId(token);
        let record = this.records.get(id);
        if (record?.deleted) return reply(null, 409);
        if (!record) {
          const live = [...this.records.values()].filter(
            (v) => !v.deleted,
          ).length;
          if (live >= CFG.maxSessions || this.records.size >= CFG.maxRecords)
            return new Response(null, {
              status: 503,
              headers: { "Retry-After": "30" },
            });
          const expires = Date.now() + CFG.tokenMs;
          record = {
            id,
            token: await mkToken(
              cfg.boot,
              "session",
              expires,
              un64(token).slice(4, 13),
            ),
            previous: null,
            expires: Date.now() + CFG.idleMs,
            keepUntil: Math.ceil(expires / 1000) * 1000,
            used: new Set(),
            handles: new Map(),
            deleted: false,
          };
          this.records.set(id, record);
          this.dirty.add(id);
        }
        this.ensureControl(record, cfg);
        await this.persist();
        return welcome(record.token);
      }
      if (method !== "PUT" && method !== "DELETE") return reply();
      // Expired signatures are permitted only for stateful renewal/revocation;
      // the matching live record must still exist and be within its idle lease.
      const id = tokenId(token),
        record = this.records.get(id);
      if (
        !record ||
        !(token === record.token || token === record.previous) ||
        !(await verify(token, cfg.boot, "session", true))
      ) return reply();
      if (method === "DELETE") {
        if (!record.deleted) this.revoke(record);
        await this.persist();
        return reply(null, 204);
      }
      if (record.deleted) return reply(null, 409);
      const expires = Date.now() + CFG.tokenMs;
      const next = await mkToken(
        cfg.boot,
        "session",
        expires,
        un64(record.token).slice(4, 13),
      );
      record.previous = record.token;
      record.token = next;
      record.id = id;
      record.keepUntil = Math.max(
        record.keepUntil,
        Math.ceil(expires / 1000) * 1000,
      );
      record.expires = Date.now() + CFG.idleMs;
      this.dirty.add(record.id);
      await this.persist();
      return welcome(record.token);
    }
    if (url.pathname !== "/api/v1/up" || method !== "POST" || !binary(req))
      return reply();
    const token = bearer(req.headers.get("Authorization")),
      candidate = this.records.get(token ? tokenId(token) : null),
      sequence = canonicalUint(req.headers.get("X-Up-Seq")),
      sid = laneId(req.headers.get("X-Lane-ID"));
    if (
      sid === null ||
      sequence === null ||
      sequence === 0n ||
      !(await verify(token, cfg.boot, "session", false)) ||
      !(token === candidate?.token || token === candidate?.previous)
    )
      return reply();
    const record = candidate;
    if (
      !record ||
      record.deleted ||
      (record.token !== token && record.previous !== token)
    ) return reply();
    let body, values;
    try {
      body = await readBounded(req, CFG.carrierBytes, false);
    } catch {
      return reply();
    }
    try {
      values = parseLaneBody(body, sid);
    } catch {
      this.revoke(record);
      await this.persist();
      return reply();
    }
    let carrier = record.handles.get(sid);
    if (!carrier) {
      if (sid === 0) carrier = this.ensureControl(record, cfg);
      else if (record.used.has(sid) &&
        values.every((frame) => frame.type === 3))
        return upAck(sequence);
      else {
        if (values[0].type !== 1) {
          this.revoke(record);
          await this.persist();
          return reply();
        }
        const reused = record.used.has(sid),
          live = [...record.handles.values()].filter(
            (lane) => lane.sid !== 0 && !lane.closed,
          ).length;
        if (!reused && !this.rememberLane(record, sid)) {
          this.revoke(record);
          await this.persist();
          return reply();
        }
        carrier = this.makeCarrier(record, sid, cfg);
        if (reused || live >= CFG.maxLanes) carrier.reject();
        await this.persist();
      }
    }
    try {
      await carrier.up(body, values, sequence);
    } catch (error) {
      if (error?.protocol) {
        this.revoke(record);
        await this.persist();
        return reply();
      }
      throw error;
    }
    record.expires = Date.now() + CFG.idleMs;
    this.dirty.add(record.id);
    return upAck(sequence);
  }
}
const tokenId = (token) => b64(un64(token).slice(4, 13));
const welcome = (token) =>
  new Response(enc(0x11, 0), {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Session-Token": token,
      "X-Down-Cursor": "0",
      "X-Carrier-Mode": "https-lanes",
    },
  });
const upAck = (sequence) =>
  new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store", "X-Up-Ack": String(sequence) },
  });
async function readBounded(req, size, exact = true) {
  if (!req.body) throw Error();
  const reader = req.body.getReader(),
    out = new Uint8Array(size);
  let n = 0;
  let timer;
  const consume = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (n + value.byteLength > size) throw Error();
      out.set(value, n);
      n += value.byteLength;
    }
    if (!n || (exact && n !== size)) throw Error();
    return exact ? out : out.slice(0, n);
  })();
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error("body timeout")), 5000);
  });
  try {
    return await Promise.race([consume, deadline]);
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function emptyBody(req) {
  const length = Number(req.headers.get("Content-Length") || 0);
  if (length > 0) return false;
  if (!req.body) return true;
  const reader = req.body.getReader();
  try {
    const { value, done } = await reader.read();
    return done || !value?.byteLength;
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
const canonicalUint = (value) => {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value)) return null;
  if (value.length > 20) return null;
  const number = BigInt(value);
  return number > 0xffffffffffffffffn ? null : number;
};
const laneId = (value) => {
  const number = canonicalUint(value);
  return number !== null && number <= 0xffffffn ? Number(number) : null;
};
const parseLaneBody = (body, sid) => {
  const bytes = u8(body);
  if (!bytes.byteLength || bytes.byteLength > CFG.carrierBytes) throw protocolError();
  const values = frames(bytes);
  if (!values.length) throw protocolError();
  for (const frame of values) {
    check(frame);
    if (frame.sid !== sid || (sid === 0 ? frame.type !== 6 : frame.type === 6))
      throw protocolError();
  }
  return values;
};
const SITE_PAGE = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ravva — личная страница</title>
<meta name="description" content="Личная страница: заметки о работе, небольшие проекты и контакты.">
<meta name="author" content="Ravva">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%232f6f4f'/%3E%3Ctext x='16' y='22' font-family='Georgia,serif' font-size='17' fill='%23fff' text-anchor='middle'%3ER%3C/text%3E%3C/svg%3E">
<style>
:root{--ink:#1f2328;--muted:#5b6570;--line:#e3e6e8;--bg:#fbfbfa;--card:#fff;--accent:#2f6f4f}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:720px;margin:0 auto;padding:0 24px}
header{border-bottom:1px solid var(--line);background:var(--card)}
.bar{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px 0;flex-wrap:wrap}
.brand{font-weight:650;letter-spacing:-.01em;font-size:17px;color:var(--ink);text-decoration:none}
nav{display:flex;gap:20px;flex-wrap:wrap}
nav a{color:var(--muted);text-decoration:none;font-size:15px}
nav a:hover{color:var(--accent)}
main{padding:44px 0 8px}
h1{font-size:30px;line-height:1.25;letter-spacing:-.02em;margin:0 0 14px;font-weight:650}
.lede{font-size:17px;color:var(--muted);margin:0 0 40px;max-width:60ch}
section{margin:0 0 38px}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.09em;color:var(--muted);font-weight:650;margin:0 0 16px;padding-bottom:9px;border-bottom:1px solid var(--line)}
p{margin:0 0 14px}
ul{margin:0;padding-left:20px}
li{margin:0 0 9px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px;margin:0 0 12px}
.card h3{margin:0 0 6px;font-size:16px;font-weight:620}
.card p{margin:0;color:var(--muted);font-size:15px}
.tag{display:inline-block;font-size:12px;color:var(--accent);background:#eef4f0;border-radius:20px;padding:2px 10px;margin:0 6px 6px 0}
a{color:var(--accent)}
footer{border-top:1px solid var(--line);margin-top:20px;padding:24px 0 40px;color:var(--muted);font-size:14px}
@media(max-width:520px){h1{font-size:25px}main{padding:32px 0 4px}.bar{padding:15px 0}}
</style>
</head>
<body>
<header>
<div class="wrap bar">
<a class="brand" href="/">Ravva</a>
<nav>
<a href="#about">О себе</a>
<a href="#projects">Проекты</a>
<a href="#notes">Заметки</a>
<a href="#contact">Контакты</a>
</nav>
</div>
</header>
<main class="wrap">
<h1>Заметки, проекты и всё, что доведено до конца</h1>
<p class="lede">Личная страница. Здесь я собираю то, чем занимаюсь: небольшие инструменты, рабочие записи и вещи, которые пригодилось довести до конца.</p>

<section id="about">
<h2>О себе</h2>
<p>Занимаюсь преподаванием и понемногу — техническими проектами. Люблю, когда инструмент простой, понятный и не требует инструкции на двадцать страниц. Большая часть того, что здесь лежит, выросла из какой-нибудь бытовой задачи.</p>
<p>Предпочитаю доводить начатое до рабочего состояния, а не бросать на половине. Поэтому проектов немного, зато каждый используется.</p>
</section>

<section id="projects">
<h2>Проекты</h2>
<div class="card">
<h3>Отчёты и таблицы</h3>
<p>Набор шаблонов для подготовки сводок и отчётов: единая разметка, аккуратные диаграммы, понятные подписи. Собрано под собственные задачи, но оказалось удобно и другим.</p>
</div>
<div class="card">
<h3>Мелкие утилиты</h3>
<p>Небольшие скрипты для повседневных задач — обработка файлов, проверки, автоматизация рутины. Ничего громоздкого, каждый решает одну конкретную задачу.</p>
</div>
<div class="card">
<h3>Эта страница</h3>
<p>Статичная, без сборщиков и внешних зависимостей. Один файл, открывается быстро, читается с телефона.</p>
</div>
</section>

<section id="notes">
<h2>Заметки</h2>
<ul>
<li>Хороший инструмент тот, которым можно пользоваться, не думая о том, как он устроен.</li>
<li>Если задачу приходится объяснять дважды — стоит переписать формулировку, а не повторять громче.</li>
<li>Простое решение, которое работает, лучше сложного, которое почти работает.</li>
<li>Записывать вывод сразу, пока помнишь, откуда он взялся.</li>
</ul>
</section>

<section id="contact">
<h2>Контакты</h2>
<p>Пишите на почту — отвечаю не сразу, но отвечаю.</p>
<p><span class="tag">почта</span><a href="mailto:hello@ravva.su">hello@ravva.su</a></p>
</section>
</main>
<footer>
<div class="wrap">© Ravva. Страница обновляется по мере появления того, что стоит записать.</div>
</footer>
</body>
</html>`;
const route = async (req, env) => {
  const url = new URL(req.url),
    { pathname: path } = url,
    { method, headers } = req;
  let cfg;
  try {
    cfg = mkCfg(env);
    if (!env.SESSIONS) throw Error();
  } catch {
    return ["/", "/health"].includes(path) || path.startsWith("/api/v1/")
      ? reply(null, 500)
      : reply();
  }
  if (path === "/health" && method === "GET")
    return new Response('{"ok":true,"variant":"personal-fixed"}', {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  if (path === "/robots.txt" && method === "GET")
    return new Response("User-agent: *\nAllow: /\n", {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
      },
    });
  if (path === "/favicon.ico") return reply(null, 204);
  if (
    (path === "/" || path === cfg.base) &&
    (method === "GET" || method === "HEAD")
  ) {
    let host = null;
    if (method === "GET" && path === cfg.base) {
      try {
        host = await bridge(url, cfg.secret, cfg.basePath, cfg.publicHost);
      } catch {}
    }
    if (!host) {
      if (cfg.basePath && path !== "/") return reply();
      return new Response(method === "HEAD" ? null : SITE_PAGE, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "strict-origin-when-cross-origin",
        },
      });
    }
    const page = mkPage(host, await mkBoot(cfg.boot), cfg.basePath);
    return new Response(page.body, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": page.csp,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-DNS-Prefetch-Control": "off",
        "Permissions-Policy":
          "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()",
      },
    });
  }
  const apiBase = `${cfg.base}api/v1/`;
  if (!path.startsWith(apiBase) || url.search || headers.get("Cookie"))
    return reply();
  const endpoint = path.slice(apiBase.length);
  if (!["session", "up", "down"].includes(endpoint)) return reply();
  if (!originAllowed(req, url, cfg.publicHost)) return reply();
  const token = bearer(headers.get("Authorization"));
  if (endpoint === "session") {
    if (method === "POST") {
      if (!binary(req) || !(await verify(token, cfg.boot, "bootstrap")))
        return reply();
    } else if (method === "PUT" || method === "DELETE") {
      if (!(await verify(token, cfg.boot, "session", true))) return reply();
    } else return reply();
  } else {
    if (
      method !== "POST" ||
      laneId(headers.get("X-Lane-ID")) === null ||
      !(await verify(token, cfg.boot, "session"))
    )
      return reply();
    if (endpoint === "up") {
      const sequence = canonicalUint(headers.get("X-Up-Seq"));
      if (!binary(req) || sequence === null || sequence === 0n) return reply();
    } else if (canonicalUint(headers.get("X-Down-Cursor")) === null)
      return reply();
  }
  const target = new URL(req.url);
  target.pathname = `/api/v1/${endpoint}`;
  target.search = "";
  const key = await mkCap(cfg.secret, url.hostname, cfg.basePath);
  const scope = cfg.basePath
    ? `personal-v2:${url.hostname}:${cfg.basePath}:${key}`
    : `personal-v1:${url.hostname}:${key}`;
  const id = env.SESSIONS.idFromName(scope);
  return env.SESSIONS.get(id).fetch(new Request(target, req));
};
