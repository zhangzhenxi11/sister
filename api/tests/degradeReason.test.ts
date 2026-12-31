import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDegradeReason } from '../services/analysis/llm.js';

test('classifyDegradeReason：限流类错误 → rate_limit', () => {
  assert.equal(classifyDegradeReason({ status: 429, message: 'Too Many Requests' }), 'rate_limit');
  assert.equal(classifyDegradeReason(new Error('quota exceeded')), 'rate_limit');
});

test('classifyDegradeReason：网关抖动类 → gateway', () => {
  assert.equal(classifyDegradeReason({ status: 502, message: 'Bad Gateway' }), 'gateway');
  assert.equal(classifyDegradeReason(new Error('fetch failed')), 'gateway');
  assert.equal(classifyDegradeReason(new Error('ECONNRESET socket hang up')), 'gateway');
});

test('classifyDegradeReason：鉴权失败 → auth；超时 → timeout；未知 → unknown', () => {
  assert.equal(classifyDegradeReason({ status: 401, message: 'invalid api key' }), 'auth');
  assert.equal(classifyDegradeReason(new Error('request timed out')), 'timeout');
  assert.equal(classifyDegradeReason(new Error('something weird')), 'unknown');
});
