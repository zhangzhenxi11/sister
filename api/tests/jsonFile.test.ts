import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonArrayFile, readJsonFile, writeJsonAtomic } from '../data/jsonFile.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guanlan-json-test-'));
const file = path.join(tempDir, 'sample.json');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('原子写入保留上一版 bak 和当天快照，且不残留临时文件', () => {
  writeJsonAtomic(file, [{ id: 1, value: 'old' }]);
  writeJsonAtomic(file, [{ id: 2, value: 'new' }]);

  assert.deepEqual(readJsonFile(file), [{ id: 2, value: 'new' }]);
  assert.deepEqual(readJsonFile(`${file}.bak`), [{ id: 1, value: 'old' }]);

  const backupDir = path.join(tempDir, 'backups');
  const snapshots = fs.readdirSync(backupDir).filter(name => name.startsWith('sample.'));
  assert.equal(snapshots.length, 1);
  assert.deepEqual(readJsonFile(path.join(backupDir, snapshots[0])), [{ id: 1, value: 'old' }]);
  assert.equal(fs.readdirSync(tempDir).filter(name => name.endsWith('.tmp')).length, 0);
});

test('同一天重复写入不会用新版本覆盖当天初始快照', () => {
  writeJsonAtomic(file, [{ id: 3, value: 'third' }]);
  const backupDir = path.join(tempDir, 'backups');
  const snapshots = fs.readdirSync(backupDir).filter(name => name.startsWith('sample.'));
  assert.equal(snapshots.length, 1);
  assert.deepEqual(readJsonFile(path.join(backupDir, snapshots[0])), [{ id: 1, value: 'old' }]);
  assert.deepEqual(readJsonFile(`${file}.bak`), [{ id: 2, value: 'new' }]);
});

test('JSON 损坏或顶层不是数组时明确报错，不静默返回空数组', () => {
  fs.writeFileSync(file, '{broken', 'utf-8');
  assert.throws(() => readJsonArrayFile(file));
  fs.writeFileSync(file, '{"id":1}', 'utf-8');
  assert.throws(() => readJsonArrayFile(file), /不是数组/);
});
