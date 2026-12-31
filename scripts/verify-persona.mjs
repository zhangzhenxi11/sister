/**
 * 人格蒸馏质量验收（2026-12-31 用户要求：怎么「确定蒸馏好」）。
 *
 * 不调 LLM、只读 data/personas.json 做结构指标（需要真实 LLM 的「实战问答验收」
 * 属人工环节，见文末提示）。用法：
 *   node scripts/verify-persona.mjs              → 检查全部人格
 *   node scripts/verify-persona.mjs <人格id或名字> → 检查指定人格
 *
 * 五项指标：
 *   1. evidence 覆盖率 —— 有原文依据的叶子占比（衡量「凭空归纳」程度）
 *   2. 案例保留数     —— evidence 含对话形态的叶子数（衡量心理博弈类知识是否留住）
 *   3. 主题分布       —— branch 数/叶子数（衡量是否「全挤在一句空话」）
 *   4. 空壳节点       —— content 过短（<8 字）或纯元描述（「本文…」「资料…」）
 *   5. 抽样回查       —— 随机 3 条列出 观点+依据（人工核对是否能在原文找到出处）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data', 'personas.json');

if (!fs.existsSync(file)) {
  console.error('未找到 data/personas.json');
  process.exit(1);
}

const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
const personas = Array.isArray(raw) ? raw : raw.data || [];
const query = process.argv[2];
const targets = query
  ? personas.filter(p => p.id === query || p.name === query || (p.name || '').includes(query))
  : personas;

if (targets.length === 0) {
  console.error('没有匹配的人格。现有:', personas.map(p => p.name).join('、') || '（空）');
  process.exit(1);
}

function score(persona) {
  const kg = persona.knowledgeGraph || [];
  const hasMap = kg.some(n => n.type === 'map');
  const chapters = kg.filter(n => n.type === 'chapter');
  const leaves = kg.filter(n => !['root', 'branch', 'map', 'chapter'].includes(n.type));
  const branches = kg.filter(n => n.type === 'branch');
  // 总图下每个章覆盖的叶子数（chapter → root → branch → leaf）
  const byId = new Map(kg.map(n => [n.id, n]));
  const leafCountUnderChapter = (ch) => {
    const out = [];
    const walk = (id, depth) => {
      if (depth > 6) return;
      for (const n of kg) {
        if (n.parentId !== id) continue;
        if (['concept', 'strategy', 'example', 'rule'].includes(n.type)) out.push(n);
        else walk(n.id, depth + 1);
      }
    };
    walk(ch.id, 0);
    return out.length;
  };
  const withEv = leaves.filter(n => (n.evidence || '').trim().length > 0);
  const caseLeaves = leaves.filter(n => {
    const ev = n.evidence || '';
    return /(?:[：:]|"[^"]{2,}")/.test(ev) || /我方|对方|她说|他说|女生说|男生说/.test(ev);
  });
  const hollow = leaves.filter(n => {
    const c = (n.content || '').trim();
    return c.length < 8 || /^(本文|这份资料|资料中说|作者)/.test(c);
  });
  return {
    name: persona.name || '(未命名)',
    id: persona.id || '',
    leaves: leaves.length,
    branches: branches.length,
    hasMap,
    chapters: chapters.map(c => ({ name: c.content, leaves: leafCountUnderChapter(c) })),
    chapterCoverage: (() => {
      // 有总图时：落在「某个章之下」的叶子占比
      if (!hasMap || leaves.length === 0) return null;
      const under = new Set();
      for (const c of chapters) for (const n of leafCountUnderChapter(c)) under.add(n.id);
      return Math.round([...under].size / leaves.length * 100);
    })(),
    evidenceRate: leaves.length ? Math.round(withEv.length / leaves.length * 100) : 0,
    caseLeaves: caseLeaves.length,
    hollow: hollow.length,
    verdict: (() => {
      if (leaves.length === 0) return '❌ 无叶子节点（蒸馏失败？）';
      if (leaves.length < 5 && (kg.length < 10)) return '⚠️ 节点过少（资料可能没抽到）';
      if (scoreOf(withEv, leaves) >= 60 && caseLeaves.length > 0) return '✅ 结构达标（案例+依据都有）';
      if (scoreOf(withEv, leaves) >= 60) return '⚠️ 有依据但无案例（可能资料无对话，或案例被蒸发）';
      return '❌ evidence 覆盖率低（抽象过度，回原文核对）';
    })(),
    sample: leaves.slice(0, 3).map(n => ({ point: (n.content || '').slice(0, 70), evidence: (n.evidence || '').slice(0, 100) })),
  };
}
function scoreOf(withEv, leaves) { return leaves.length ? Math.round(withEv.length / leaves.length * 100) : 0; }

for (const p of targets) {
  const r = score(p);
  console.log('\n══════════════════════════════════════');
  console.log(`人格: ${r.name}  (${r.id})`);
  console.log('──────────────────────────────────────');
  console.log(`叶子 ${r.leaves} 条 / 分支 ${r.branches} 个`);
  console.log(`evidence 覆盖率 : ${r.evidenceRate}%`);
  console.log(`含对话案例的叶子 : ${r.caseLeaves} 条`);
  console.log(`空壳/元描述节点 : ${r.hollow} 条`);
  // 总图指标（2026-12-31）：有 map/chapter 才显示；旧人格没有总图 → 提示
  if (r.hasMap) {
    console.log(`总图章节         : ${r.chapters.length} 章（章下叶子覆盖 ${r.chapterCoverage}%）`);
    for (const c of r.chapters) console.log(`  · ${c.name}（${c.leaves} 叶）`);
  } else {
    console.log(`总图章节         : 无（旧结构：各自森林，多份资料未归章）`);
  }
  console.log(`判定             : ${r.verdict}${r.hasMap ? '' : ' · 无总图'}`);
  console.log('抽样 3 条（人工核对：观点能否在原文找到出处）:');
  for (const s of r.sample) {
    console.log(`  · 观点: ${s.point}`);
    console.log(`    依据: ${s.evidence || '（无）'}`);
  }
}

console.log('\n提示：结构指标之外，「实战问答验收」需人工/LLM —— 用真实场景提问该人格，看话术里有没有具体说法与博弈动作。');
