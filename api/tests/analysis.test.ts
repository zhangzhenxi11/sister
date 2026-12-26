import test from 'node:test';
import assert from 'node:assert/strict';
import { computeIodStreak, type TurnSignalTag } from '../services/analysis/signals.js';
import { decideStrategy } from '../services/analysis/strategy.js';
import type { ChatTurn, RivalProfile, SignalSummary } from '../services/analysis/types.js';

const profile: RivalProfile = {
  traits: [], needs: [], defenseLevel: 'medium', communicationStyle: '', confidence: 1,
};

function summary(patch: Partial<SignalSummary>): SignalSummary {
  return {
    ioi: [], iod: [], ioiScore: 0, iodScore: 0, netScore: 0, iodStreak: 0, assessment: '',
    ...patch,
  };
}

test('连续 IOD 只统计对方尾部消息，跳过中间的我方消息', () => {
  const turns: ChatTurn[] = [
    { speaker: 'rival', text: '嗯' },
    { speaker: 'user', text: '那你先忙' },
    { speaker: 'rival', text: '哦' },
    { speaker: 'user', text: '好' },
    { speaker: 'rival', text: '哈哈' },
  ];
  const tags: TurnSignalTag[] = [
    { index: 0, label: 'iod', signals: [] },
    { index: 2, label: 'iod', signals: [] },
    { index: 4, label: 'iod', signals: [] },
  ];
  assert.equal(computeIodStreak(tags, turns), 3);
});

test('尾部出现 IOI 时连续 IOD 归零', () => {
  const turns: ChatTurn[] = [{ speaker: 'rival', text: '嗯' }, { speaker: 'rival', text: '下次一起呀' }];
  const tags: TurnSignalTag[] = [
    { index: 0, label: 'iod', signals: [] },
    { index: 1, label: 'ioi', signals: [] },
  ];
  assert.equal(computeIodStreak(tags, turns), 0);
});

test('连续三轮 IOD 且净分非正时命中冷冻规则', () => {
  const result = decideStrategy({
    stage: '破冰', profile,
    summary: summary({ iodScore: 3, netScore: -3, iodStreak: 3 }),
  });
  assert.equal(result.ruleId, 'iod-streak-retreat');
  assert.equal(result.strategy, 'retreat_freeze');
});

test('轻微负分且没有连续 IOD 时优先观察', () => {
  const result = decideStrategy({
    stage: '熟悉', profile,
    summary: summary({ iodScore: 2, ioiScore: 1, netScore: -1, iodStreak: 0 }),
  });
  assert.equal(result.ruleId, 'mild-negative-hold');
  assert.equal(result.strategy, 'hold');
});

test('暧昧阶段强 IOI 可以推进且要求知识引用', () => {
  const result = decideStrategy({
    stage: '暧昧', profile,
    summary: summary({ ioiScore: 3, netScore: 3 }),
  });
  assert.equal(result.ruleId, 'ioi-strong-advance');
  assert.equal(result.strategy, 'advance');
  assert.equal(result.requireCitation, true);
});
