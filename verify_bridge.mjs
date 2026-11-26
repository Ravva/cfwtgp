// Verify bridge capability signature against official PROTOCOL.md vectors.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

function cap(secretHex, host, basePath = '') {
  const secret = secretHex.trim().toLowerCase();
  const key = secret.length === 34 && secret.startsWith('dd') ? secret : secret.slice(-32);
  if (basePath && (basePath.length > 128 || !basePath.split('/').every((part) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(part)))) throw Error('invalid base path');
  const context = basePath
    ? `tdesktop-web-proxy-bridge-v2\n${host}\n${basePath}`
    : `tdesktop-web-proxy-bridge-v1\n${host}`;
  return createHmac('sha256', Buffer.from(key, 'hex')).update(context).digest('base64url');
}

const vectors = [
  ['proxy.example.com', '', '000102030405060708090a0b0c0d0e0f', 'MHLEY5PmW1GWqJkSrlmJpvJUiLhBH_QKy6yKg8a0JPk'],
  ['proxy.example.com', '', 'dd000102030405060708090a0b0c0d0e0f', 'IpJrt3e7sKtzPyoXy6w-Zj6GGEvsvclN66JzQEfPYLA'],
  ['proxy.example.com', 'tg', '000102030405060708090a0b0c0d0e0f', 'RO7Kv8Pk5hYXDcKyarN0tU8Gm2-rAUdtMjXwyob8A4s'],
  ['proxy.example.com', 'apps/Telegram_Web', 'dd000102030405060708090a0b0c0d0e0f', 'lzyyCPfoBLevEb-WC9bJmVSkUJ3h3E7lL4SOXDhP5sM'],
];

let allOk = true;
for (const [host, path, secret, want] of vectors) {
  const got = cap(secret, host, path);
  const ok = got === want;
  allOk &&= ok;
  console.log(`${ok ? 'PASS' : 'FAIL'} v${path ? 2 : 1} host=${host} base=${path || '(root)'}`);
  if (!ok) console.log(`     want=${want}\n     got =${got}`);
}
for (const invalid of ['/tg', 'tg/', 'a//b', '.', 'a/../b', 'a%20b', '-a', '_a', 'a'.repeat(129)]) {
  assert.throws(() => cap('000102030405060708090a0b0c0d0e0f', 'proxy.example.com', invalid));
}
assert.notEqual(cap('000102030405060708090a0b0c0d0e0f', 'proxy.example.com', 'tg'), cap('000102030405060708090a0b0c0d0e0f', 'proxy.example.com', 'TG'));
console.log(allOk ? '\nALL VECTORS AND BASE-PATH CHECKS PASS' : '\nVECTOR MISMATCH');
process.exit(allOk ? 0 : 1);
