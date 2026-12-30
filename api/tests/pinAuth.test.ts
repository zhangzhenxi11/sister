import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPin, verifyPin, pinFormatOk } from '../services/pinAuth.js';

/**
 * 个人口令鉴权 · 纯函数单测（不碰 data/，不依赖进程内 cache）。
 *
 * 覆盖方案 A 的三个确定性支点：
 *   1. hashPin 单向且稳定（同输入同哈希；不同输入不同哈希）
 *   2. verifyPin 常量时间比较（正确通过、错误拒绝、空哈希拒绝）
 *   3. pinFormatOk 只收 4-12 位字母数字（与前端/接口共用口径）
 */
test('hashPin：同输入同哈希（确定性），不同输入不同哈希', () => {
  const h1 = hashPin('abc123');
  const h2 = hashPin('abc123');
  const h3 = hashPin('abc124');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.ok(h1.length > 20);
});

test('verifyPin：正确口令通过、错误口令拒绝、空哈希拒绝', () => {
  const h = hashPin('mypin8');
  assert.equal(verifyPin('mypin8', h), true);
  assert.equal(verifyPin('mypin9', h), false);
  assert.equal(verifyPin('mypin8', undefined), false);
  assert.equal(verifyPin('', h), false);
});

test('pinFormatOk：只收 4-12 位字母数字', () => {
  assert.equal(pinFormatOk('abcd'), true);
  assert.equal(pinFormatOk('ABC123'), true);
  assert.equal(pinFormatOk('123456789012'), true);
  assert.equal(pinFormatOk('abc'), false);
  assert.equal(pinFormatOk('1234567890123'), false);
  assert.equal(pinFormatOk('ab-c'), false);
  assert.equal(pinFormatOk('口令 1234'), false);
  assert.equal(pinFormatOk(''), false);
});
