import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSelfStateFromSelfReport } from '../services/analysis/selfState.js';

/**
 * Chat 自述版内核觉察 · 确定性分支测试。
 *
 * 只测零 LLM 的分支（空输入早退）；LLM 路径属于集成行为，
 * 与既有测试基线一致（analysis.test.ts 也只测确定性层）。
 */
test('自述为空时不做判断，保守返回 man', async () => {
  const result = await checkSelfStateFromSelfReport([]);
  assert.equal(result.mode, 'man');
  assert.deepEqual(result.symptoms, []);
  assert.equal(result.theme, undefined);
});

test('自述全是空白时同样保守返回 man', async () => {
  const result = await checkSelfStateFromSelfReport(['', '   ', '\n']);
  assert.equal(result.mode, 'man');
  assert.deepEqual(result.symptoms, []);
});
