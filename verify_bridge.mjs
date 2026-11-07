// Verify bridge capability signature against official PROTOCOL.md vectors.
import { createHmac } from 'node:crypto';

function cap(secretHex, host) {
  // getKey(secret, keepTag=true): if 34 chars and starts with 'dd', keep the 'dd' prefix bytes
  const s = secretHex.trim().toLowerCase();
  const useTag = s.length === 34 && s.startsWith('dd');
  const bytes = Buffer.from(useTag ? s : s.slice(-32), 'hex');
  return createHmac('sha256', bytes)
    .update(`tdesktop-web-proxy-bridge-v1\n${host}`)
    .digest('base64url');
}

const vectors = [
  ['proxy.example.com', '000102030405060708090a0b0c0d0e0f', 'MHLEY5PmW1GWqJkSrlmJpvJUiLhBH_QKy6yKg8a0JPk'],
  ['proxy.example.com', 'dd000102030405060708090a0b0c0d0e0f', 'IpJrt3e7sKtzPyoXy6w-Zj6GGEvsvclN66JzQEfPYLA'],
];

let allOk = true;
for (const [host, secret, want] of vectors) {
  const got = cap(secret, host);
  const ok = got === want;
  allOk &&= ok;
  console.log(`${ok ? 'PASS' : 'FAIL'} host=${host} secret=${secret}`);
  console.log(`     want=${want}`);
  console.log(`     got =${got}`);
}
console.log(allOk ? '\nALL VECTORS PASS' : '\nVECTOR MISMATCH');
process.exit(allOk ? 0 : 1);
