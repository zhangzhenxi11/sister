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
