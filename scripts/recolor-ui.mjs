/**
 * UI 换色脚本：粉色恋爱风 → 沉稳助手风
 * 基底 slate 中性灰，主色 indigo-600，保留语义色（emerald 成功 / amber 警告 / rose 负面 / red 危险）。
 * 用法：node scripts/recolor-ui.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { globSync } from 'node:fs';
import { execSync } from 'node:child_process';

// 先长串（渐变组合）后短串（单词 token），避免部分匹配冲突
const MAP = [
  // 页面背景渐变
  ['from-pink-50 to-purple-50', 'from-slate-100 to-slate-50'],
  // 主按钮/头像渐变
  ['from-pink-500 to-purple-600', 'from-indigo-600 to-indigo-700'],
  ['from-pink-500 to-purple-500', 'from-indigo-600 to-indigo-700'],
  ['from-pink-400 to-purple-500', 'from-indigo-500 to-indigo-600'],
  ['from-fuchsia-400 to-pink-600', 'from-indigo-500 to-indigo-700'],
  ['from-purple-400 to-purple-600', 'from-indigo-500 to-indigo-700'],
  ['from-violet-400 to-violet-600', 'from-indigo-500 to-indigo-700'],
  ['from-pink-400 to-pink-600', 'from-indigo-500 to-indigo-600'],
  // 单词 token（长前缀先行无关，按完整词替换）
  ['pink-800', 'indigo-800'],
  ['pink-700', 'indigo-800'],
  ['pink-600', 'indigo-700'],
  ['pink-500', 'indigo-600'],
  ['pink-400', 'indigo-500'],
  ['pink-300', 'indigo-300'],
  ['pink-200', 'indigo-200'],
  ['pink-100', 'indigo-100'],
  ['pink-50', 'indigo-50'],
  ['purple-700', 'indigo-800'],
  ['purple-600', 'indigo-700'],
  ['purple-500', 'indigo-600'],
  ['purple-400', 'indigo-500'],
  ['purple-100', 'indigo-100'],
  ['purple-50', 'indigo-50'],
  ['fuchsia-400', 'indigo-500'],
  ['violet-600', 'indigo-600'],
  ['violet-500', 'indigo-600'],
  ['violet-400', 'indigo-500'],
  ['violet-100', 'indigo-100'],
];

const files = execSync('git ls-files "src/*.tsx" "src/*.css"', { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

let total = 0;
for (const file of files) {
  let src = readFileSync(file, 'utf8');
  const before = src;
  for (const [from, to] of MAP) {
    src = src.split(from).join(to);
  }
  if (src !== before) {
    const count = MAP.reduce((n, [f]) => n + before.split(f).length - 1, 0);
    writeFileSync(file, src);
    total += count;
    console.log(`${file}: ${count} 处`);
  }
}
console.log(`完成，共替换 ${total} 处`);
