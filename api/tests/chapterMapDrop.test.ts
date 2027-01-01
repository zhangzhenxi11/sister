import test from 'node:test';
import assert from 'node:assert/strict';
import { dropChapterMapNodes } from '../services/personaDistill.js';

/**
 * P0（2027-01-02）：增量喂资料（/persona/:id/learn）后重建总图前，
 * 要把旧的总图节点（map / chapter）摘掉，否则会残留指向已替换资料的章。
 */

test('dropChapterMapNodes 只摘掉 map 与 chapter，保留 root/branch/leaf', () => {
  const nodes = [
    { id: 'map-root', type: 'map', parentId: undefined },
    { id: 'chapter-0', type: 'chapter', parentId: 'map-root' },
    { id: 'root-a', type: 'root', parentId: 'chapter-0' },
    { id: 'branch-1', type: 'branch', parentId: 'root-a' },
    { id: 'leaf-1', type: 'leaf', parentId: 'branch-1' },
  ] as Array<{ id: string; type?: string; parentId?: string }>;
  const out = dropChapterMapNodes(nodes);
  assert.deepEqual(
    out.map(n => n.id),
    ['root-a', 'branch-1', 'leaf-1'],
  );
  assert.ok(out.every(n => n.type !== 'map' && n.type !== 'chapter'));
});

test('dropChapterMapNodes 不修改原数组（纯函数）', () => {
  const nodes = [
    { id: 'm', type: 'map' },
    { id: 'r', type: 'root' },
  ] as Array<{ id: string; type?: string }>;
  const copy = [...nodes];
  const out = dropChapterMapNodes(nodes);
  assert.equal(out.length, 1);
  assert.equal(nodes.length, 2);
  assert.deepEqual(nodes, copy);
});

test('dropChapterMapNodes 处理缺 type 的节点（保留）', () => {
  const nodes = [{ id: 'x' }, { id: 'y', type: 'chapter' }] as Array<{ id: string; type?: string }>;
  const out = dropChapterMapNodes(nodes);
  assert.deepEqual(out.map(n => n.id), ['x']);
});
