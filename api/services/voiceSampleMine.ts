/**
 * 表达层样本抽取（2027-01-02 P1/P3）——「怎么说出口」的粮草。
 *
 * 从真实聊天记录（ReviewTurn[]）里挑「值得学的往返」：
 *   对方一句 → 我们一句 → 对方反应（可选）
 *
 * 为什么单独一个模块：这是 P3 反馈回路的一环（复盘 → 补样本 → 人格），
 * 纯函数、不碰盘，方便单测；落盘与合并交给路由。
 */

export interface MinedVoiceSample {
  scene?: string;
  them: string;
  us: string;
  reaction?: string;
  note?: string;
}

/** 判定「这条是不是我方发言」：speaker 名包含「我」/「自己」/「me」等 */
function isSelfSpeaker(name: string): boolean {
  const n = (name || '').trim().toLowerCase();
  return n === '我' || n === 'me' || n === 'self' || n.includes('我') || n.includes('自己');
}

/** 消息是否像「句子」：不是空、不是纯表情、不是超长段 */
function looksLikeMessage(text: string): boolean {
  const t = (text || '').trim();
  if (t.length < 2) return false;
  if (t.length > 300) return false;
  if (/^[\s\p{P}\p{S}]+$/u.test(t)) return false;
  return true;
}

/**
 * 从 turns 里挖样本：找「对方 → 我」的相邻往返；
 * 若后面紧跟对方回应（且非我方），就作为 reaction。
 *
 * 采样策略（避免挖出几百条）：
 *   - 我方回复要有「信息量」（长度在合理区间、不是「嗯」「好」这类填充）
 *   - 最多 maxSamples 条（默认 8），均匀分散取样
 *   - 自动去重（同 them+us 不重复）
 */
export function mineVoiceSamples(
  turns: Array<{ speaker: string; text: string }>,
  opts?: { maxSamples?: number; minUsLen?: number; maxUsLen?: number },
): MinedVoiceSample[] {
  const maxSamples = opts?.maxSamples ?? 8;
  const minUsLen = opts?.minUsLen ?? 4;
  const maxUsLen = opts?.maxUsLen ?? 80;
  if (!turns || turns.length < 2) return [];

  const out: MinedVoiceSample[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < turns.length - 1; i++) {
    const a = turns[i];
    const b = turns[i + 1];
    if (!a || !b) continue;
    // 需要「对方 → 我」：a 非我方、b 是我方
    if (isSelfSpeaker(a.speaker)) continue;
    if (!isSelfSpeaker(b.speaker)) continue;
    if (!looksLikeMessage(a.text) || !looksLikeMessage(b.text)) continue;

    const usLen = b.text.trim().length;
    if (usLen < minUsLen || usLen > maxUsLen) continue;

    const them = a.text.trim();
    const us = b.text.trim();
    const key = `${them}|||${us}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // 对方反应：下一条如果还是对方说的，且不是提问，就算反应
    let reaction: string | undefined;
    const c = turns[i + 2];
    if (c && !isSelfSpeaker(c.speaker) && looksLikeMessage(c.text)) {
      // 只收短反应（太长就不像「反应」）
      if (c.text.trim().length <= 60) reaction = c.text.trim();
    }

    out.push({ them, us, ...(reaction ? { reaction } : {}) });
    if (out.length >= maxSamples * 3) break; // 先多挖，后面均匀取样
  }

  // 均匀取样：从候选里均匀挑 maxSamples 条
  if (out.length <= maxSamples) return out;
  const picked: MinedVoiceSample[] = [];
  const step = out.length / maxSamples;
  for (let k = 0; k < maxSamples; k++) {
    picked.push(out[Math.floor(k * step)]);
  }
  return picked;
}
