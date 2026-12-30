import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSharedCopy } from '../services/personaShare.js';

/**
 * 人格共享核心逻辑 · 纯函数单测（不读写真实 data/，不依赖进程内 cache）。
 *
 * 共享机制 = 把人格「复制」成一份 userId 留空的共享副本（所有用户可见）：
 *   1. 副本 userId 留空 + id 为 shared-<uuid> + 带 sourceUserId / publishedAt
 *   2. 原私有记录不被改动（深拷贝，不共享引用）
 *   3. 副本 isActive 恒 false（共享人格不参与「应用人格」激活态）
 *
 * 幂等/上下架/store 交互由路由层实现（依赖 data 存储），属集成行为，
 * 与既有测试基线一致只测确定性纯逻辑。
 */

function makePersona(over: Record<string, unknown> = {}) {
  const base = {
    id: 'p-1',
    userId: 'u-1',
    name: '测试人格',
    description: 'desc',
    style: 'custom',
    systemPrompt: 'sys',
    knowledgeGraph: [{ id: 'n1', type: 'root', content: '根' }],
    rules: [],
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    stats: {
      totalConversations: 0,
      successfulInteractions: 0,
      failedInteractions: 0,
      feedbackScores: [],
      lastUpdated: new Date(),
    },
    ...over,
  };
  return base as unknown as Parameters<typeof makeSharedCopy>[0];
}

test('makeSharedCopy：userId 留空 + id 为 shared- 前缀 + 带 sourceUserId/publishedAt', () => {
  const source = makePersona();
  const shared = makeSharedCopy(source as never, new Date('2026-12-29T00:00:00Z'));

  assert.equal(shared.userId, undefined);
  assert.ok(String(shared.id).startsWith('shared-'));
  assert.equal(shared.name, source.name);
  assert.equal(shared.sourceUserId, 'u-1');
  assert.ok(shared.publishedAt instanceof Date);
  assert.equal(shared.isActive, false);
});

test('makeSharedCopy：原私有记录不被改动，知识树是深拷贝（不共享引用）', () => {
  const source = makePersona();
  const shared = makeSharedCopy(source as never);

  // 原记录保持私有身份
  assert.equal((source as { userId?: string }).userId, 'u-1');
  assert.equal((source as { id: string }).id, 'p-1');
  // 深拷贝：改副本不影响原树
  assert.notEqual(shared.knowledgeGraph, (source as { knowledgeGraph: unknown }).knowledgeGraph);
  shared.knowledgeGraph[0].content = '被改动';
  assert.equal((source as { knowledgeGraph: Array<{ content: string }> }).knowledgeGraph[0].content, '根');
});

test('makeSharedCopy：每次生成不同的 shared id（不冲突）', () => {
  const source = makePersona();
  const a = makeSharedCopy(source as never);
  const b = makeSharedCopy(source as never);
  assert.notEqual(a.id, b.id);
});

/* ---------- dedupeSharedCopies：展示层去重（2026-12-30 共享重复 bug） ---------- */

test('dedupeSharedCopies：原件在列表时隐藏副本，原件标注 sharedId（克隆不改原对象）', async () => {
  const { dedupeSharedCopies } = await import('../services/personaShare.js');
  const { makeSharedCopy: mk } = await import('../services/personaShare.js');
  const original = makePersona({ id: 'p-1', userId: 'u-1', name: '知微' });
  const copy = mk(original as never, new Date('2026-12-29T00:00:00Z'));

  const out = dedupeSharedCopies([original as never, copy as never]);

  // 只剩一份（原件），且标注了 sharedId（指向副本 id）
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'p-1');
  assert.equal(out[0].sharedId, copy.id);
  // 原对象不被标注（克隆，不污染缓存）
  assert.equal((original as { sharedId?: string }).sharedId, undefined);
});

test('dedupeSharedCopies：列表无原件时副本照常显示（其他群友视角无重复）', async () => {
  const { dedupeSharedCopies } = await import('../services/personaShare.js');
  const { makeSharedCopy: mk } = await import('../services/personaShare.js');
  const original = makePersona({ id: 'p-1', userId: 'u-1', name: '知微' });
  const copy = mk(original as never, new Date('2026-12-29T00:00:00Z'));

  // 其他成员视角：只有共享副本，没有 u-1 的原件
  const out = dedupeSharedCopies([copy as never]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, copy.id);
});

test('dedupeSharedCopies：同名不同来源各配各的，不互相隐藏', async () => {
  const { dedupeSharedCopies } = await import('../services/personaShare.js');
  const { makeSharedCopy: mk } = await import('../services/personaShare.js');
  const a = makePersona({ id: 'p-a', userId: 'u-1', name: '知微' });
  const b = makePersona({ id: 'p-b', userId: 'u-2', name: '知微' });
  const copyB = mk(b as never, new Date('2026-12-29T00:00:00Z'));

  // u-2 的原件 + u-2 的副本去重；u-1 的原件不受影响
  const out = dedupeSharedCopies([a as never, b as never, copyB as never]);
  assert.equal(out.length, 2);
  assert.equal(out.some(p => p.id === 'p-a'), true);
  const bDecorated = out.find(p => p.id === 'p-b');
  assert.equal(bDecorated?.sharedId, copyB.id);
});
