import test from 'node:test';
import assert from 'node:assert/strict';
import { mineVoiceSamples } from '../services/voiceSampleMine.js';

/**
 * 表达层样本抽取 · 纯函数单测（不读写真实 data/）。
 * 2027-01-02 P1/P3：从真实聊天往返里挖「怎么说出口」的 few-shot 样本。
 */

const turns = [
  { speaker: '小A', text: '在干嘛' },
  { speaker: '我', text: '刚忙完，手机里有个人，一打开就问我干嘛' },
  { speaker: '小A', text: '哈哈' },
  { speaker: '小A', text: '你吃饭了吗' },
  { speaker: '我', text: '嗯' },
  { speaker: '小A', text: '周末有什么安排' },
  { speaker: '我', text: '看情况，你要是想约我，得提前说' },
];

test('mineVoiceSamples 只挖「对方 → 我」的相邻往返', () => {
  const out = mineVoiceSamples(turns);
  assert.ok(out.length >= 1);
  for (const s of out) {
    assert.ok(s.them && s.us);
    assert.notEqual(s.us, '嗯');
  }
  const first = out.find(s => s.them === '在干嘛');
  assert.ok(first, '应挖到「在干嘛」那条');
  assert.equal(first.us, '刚忙完，手机里有个人，一打开就问我干嘛');
  assert.equal(first.reaction, '哈哈');
});

test('mineVoiceSamples 过滤太短的回复与超长回复', () => {
  const out = mineVoiceSamples(turns);
  assert.ok(!out.some(s => s.us === '嗯'), '「嗯」不该被当样本');
  const long = 'a'.repeat(100);
  const out2 = mineVoiceSamples(
    [
      { speaker: '对方', text: '在干嘛' },
      { speaker: '我', text: long },
    ],
    { maxUsLen: 80 },
  );
  assert.equal(out2.length, 0, '超长回复应被过滤');
});

test('mineVoiceSamples 去重且遵守 maxSamples', () => {
  const dup = [
    { speaker: '对方', text: '在干嘛' },
    { speaker: '我', text: '刚忙完，手机里有个人' },
    { speaker: '对方', text: '在干嘛' },
    { speaker: '我', text: '刚忙完，手机里有个人' },
  ];
  const out = mineVoiceSamples(dup, { maxSamples: 5 });
  assert.equal(out.length, 1, '同一段往返只保留一次');

  const many: Array<{ speaker: string; text: string }> = [];
  for (let i = 0; i < 30; i++) {
    many.push({ speaker: '对方', text: `话题${i}聊一下` });
    many.push({ speaker: '我', text: `这个我会这么回${i}` });
  }
  const picked = mineVoiceSamples(many, { maxSamples: 3 });
  assert.equal(picked.length, 3, '最多返回 maxSamples 条');
});
