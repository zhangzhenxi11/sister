import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'guanlan-secret-test-'));
process.env.DATA_ENCRYPTION_KEY = 'unit-test-data-key';
process.env.AUTH_SECRET = 'unit-test-auth-secret';

import { encryptSecret, decryptSecret, isEncrypted } from '../services/crypto.js';
import { maskKey, saveLlmSecrets, getLlmSecrets, describeSecrets } from '../services/secretStore.js';
import { redactSecrets, errorMessage } from '../services/errors.js';

test('AES-GCM 加密后可还原，且密文不含明文', () => {
  const key = 'sk-tp-test-1234567890abcdefghijklmnop';
  const enc = encryptSecret(key);
  assert.ok(isEncrypted(enc));
  assert.ok(!enc.includes(key));
  assert.equal(decryptSecret(enc), key);
});

test('同一明文两次加密结果不同（随机 IV），但都能解回原文', () => {
  const key = 'sk-same-value-000000000000000000';
  const a = encryptSecret(key);
  const b = encryptSecret(key);
  assert.notEqual(a, b);
  assert.equal(decryptSecret(a), key);
  assert.equal(decryptSecret(b), key);
});

test('非密文原样返回（兼容历史明文）；密钥错误解密返回空串', () => {
  assert.equal(decryptSecret('sk-plain-text'), 'sk-plain-text');
  const enc = encryptSecret('sk-secret-value-0000000000');
  process.env.DATA_ENCRYPTION_KEY = 'wrong-key';
  assert.equal(decryptSecret(enc), '');
  process.env.DATA_ENCRYPTION_KEY = 'unit-test-data-key';
  assert.equal(decryptSecret(enc), 'sk-secret-value-0000000000');
});

test('掩码只保留前 3 位与后 4 位', () => {
  assert.equal(maskKey('sk-tp-abcd1234GH1vu'), 'sk-…H1vu');
  assert.equal(maskKey(''), '');
  assert.equal(maskKey('short'), '****');
});

test('redactSecrets 抹掉报错里的 API Key 与 Bearer 令牌', () => {
  const raw = 'HTTP 401: {"error":{"message":"Incorrect API key provided: sk-tp-r2tCHel7HuEM9OIjxY2psghaJMxd51gD1cf7yGuvlXkGH1vu"},"authorization":"Bearer abcdef1234567890"}';
  const safe = redactSecrets(raw);
  assert.ok(!safe.includes('r2tCHel7HuEM9OIjxY2psghaJMxd51gD1cf7yGuvlXkGH1vu'));
  assert.ok(!safe.includes('abcdef1234567890'));
  assert.ok(safe.includes('sk-***'));
  assert.ok(errorMessage(new Error(raw)).includes('sk-***'));
});

test('secretStore：saveLlmSecrets 返回脱敏状态，describeSecrets 不回显完整 Key', () => {
  const key = 'sk-tp-unit-test-value-1234567890';
  const r = saveLlmSecrets({ apiKey: key, baseUrl: 'https://example.com/v1', model: 'deepseek-v4.1-flash-1017' });
  assert.equal(r.ok, true);
  assert.equal(getLlmSecrets().apiKey, key);
  const d = describeSecrets();
  assert.equal(d.hasKey, true);
  assert.equal(d.keyEncrypted, true);
  assert.equal(d.keySource, 'store');
  assert.ok(!d.keyMask.includes(key));
  assert.ok(d.keyMask.startsWith('sk-') && d.keyMask.endsWith('7890'));
});

test('落盘的 secrets.json 中只有密文，不含明文 Key', () => {
  saveLlmSecrets({ apiKey: 'sk-on-disk-plaintext-0000000000' });
  const raw = fs.readFileSync(path.join(process.env.DATA_DIR as string, 'secrets.json'), 'utf-8');
  assert.ok(!raw.includes('sk-on-disk-plaintext-0000000000'));
  assert.ok(raw.includes('enc:v1:'));
});
