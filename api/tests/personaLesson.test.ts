import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLessonsFromProblems, mergeLessons } from '../services/personaLesson.js';

/**
 * P2（2027-01-02）：复盘教训沉淀 · 纯函数单测（不读写真实 data/）。
 *   problemPoints → lessons；同一问题反复出现 → hitCount+1 / weight↑
 */

const problems = [
  { point: '对方用开放式提问递来话题时，我没有顺着聊反而把球踢回对方', basis: '聊天原则', fix: '接住话题再抛回' },
  { point: '全程没有自我暴露，两条回复都在点评和要求', basis: '互动原则', fix: '每次调侃后补一句自己的真实状态' },
  { point: '对方回「这么厉害」已降温，我没接情绪也没给台阶', basis: '沟通应对', fix: '先自嘲拉回气氛再给低门槛邀约' },
];

test('extractLessonsFromProblems 把 problemPoints 转成 lessons（带 fix/basis/scene/from）', () => {
  const out = extractLessonsFromProblems(problems, { from: 'rev-1', now: '2027-01-02T00:00:00.000Z' });
  assert.equal(out.length, 3);
  for (const l of out) {
    assert.ok(l.point);
    assert.equal(l.from, 'rev-1');
    assert.equal(l.hitCount, 1);
    assert.equal(l.weight, 1);
    assert.ok(l.fix);
    assert.ok(l.basis);
  }
  // scene 靠关键词猜（「邀约」出现在第 3 条 fix 里）
  assert.ok(out.some(l => l.scene === '邀约'));
});

test('extractLessonsFromProblems 跳过空 point、去重', () => {
  const out = extractLessonsFromProblems([
    { point: '' },
    { point: '   ' },
    { point: '对方用开放式提问递来话题时，我没有顺着聊' },
    { point: '对方用开放式提问递来话题时，我没有顺着聊' },
  ]);
  assert.equal(out.length, 1);
});

test('mergeLessons 同一问题再次出现 → hitCount+1、weight 上升', () => {
  const first = extractLessonsFromProblems(problems.slice(0, 1), { from: 'rev-1' });
  const merged1 = mergeLessons(undefined, first);
  assert.equal(merged1.length, 1);
  assert.equal(merged1[0].hitCount, 1);

  const again = extractLessonsFromProblems(problems.slice(0, 1), { from: 'rev-2' });
  const merged2 = mergeLessons(merged1, again);
  assert.equal(merged2.length, 1, '同一条不新增，只累加');
  assert.equal(merged2[0].hitCount, 2);
  assert.ok((merged2[0].weight || 1) > 1, 'weight 应上升');
});

test('mergeLessons 新问题追加，保留已有', () => {
  const base = mergeLessons(undefined, extractLessonsFromProblems(problems.slice(0, 1)));
  const merged = mergeLessons(base, extractLessonsFromProblems(problems.slice(1, 2)));
  assert.equal(merged.length, 2);
});

test('mergeLessons 措辞不同但关键词重合 → 合并并累加 hitCount', () => {
  const a = extractLessonsFromProblems([
    { point: '把对方普通的周末安排问句框成想约我，并用得提前说设条件，制造了不必要的框架压力', fix: '先接住再邀约' },
  ]);
  const b = extractLessonsFromProblems([
    { point: '对方问周末有什么安排本来是一个低门槛的邀约机会，我却用你要是想约我得提前说推了回去', fix: '顺势转成具体邀约' },
  ]);
  const merged = mergeLessons(mergeLessons(undefined, a), b);
  // 两条语义是同一问题（周末/邀约/提前说 三个词重合），应合并为 1 条并 hitCount=2
  assert.equal(merged.length, 1, '近似问题应合并');
  assert.equal(merged[0].hitCount, 2);
  assert.ok((merged[0].weight || 1) > 1);
});

test('mergeLessons 不相干的两条不合并', () => {
  const a = extractLessonsFromProblems([{ point: '对方冷淡时连发三条追问原因，显得很急切' }]);
  const b = extractLessonsFromProblems([{ point: '约会当天临时改时间，没有提前告知对方' }]);
  const merged = mergeLessons(mergeLessons(undefined, a), b);
  assert.equal(merged.length, 2);
});
