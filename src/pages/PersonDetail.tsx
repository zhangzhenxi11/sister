/**
 * 人物详情页（关系工作台）
 *
 * 信息架构的核心容器：围绕一个具体的人，聚合
 *  - 档案信息（备注/认识渠道/见面次数/当前目标）
 *  - TA 的画像（M3 落地生成+确认流；当前展示已有画像）
 *  - 复盘历史（嵌入 ReviewPanel，fixedPersonId 锁定归档）
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Pencil, Check, MessageCircle, UserRound } from 'lucide-react';
import { usePersonStore, avatarClass, stageProgress, STAGE_ORDER } from '@/stores/personStore';
import ReviewPanel from '@/components/ReviewPanel';

export default function PersonDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { persons, load, update, setActive } = usePersonStore();
  const [editing, setEditing] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [goalInput, setGoalInput] = useState('');

  useEffect(() => {
    if (persons.length === 0) void load();
  }, [persons.length, load]);

  const person = useMemo(() => persons.find(p => p.id === id) ?? null, [persons, id]);

  if (!person) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50 flex items-center justify-center px-6">
        <div className="text-center">
          <UserRound className="w-12 h-12 text-indigo-300 mx-auto mb-4" />
          <p className="text-sm text-gray-500 mb-4">人物不存在或已删除</p>
          <Link to="/chat" className="text-sm text-indigo-600">返回顾问</Link>
        </div>
      </div>
    );
  }

  const progress = stageProgress(person.stage);
  const profile = person.profile;

  const startEdit = () => {
    setNameInput(person.name);
    setNoteInput(person.note ?? '');
    setGoalInput(person.goal ?? '');
    setEditing(true);
  };

  const saveEdit = async () => {
    await update(person.id, {
      name: nameInput.trim() || person.name,
      note: noteInput.trim(),
      goal: goalInput.trim(),
    });
    setEditing(false);
  };

  const gotoChat = () => {
    setActive(person.id);
    navigate('/chat');
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50">
      <div className="max-w-md mx-auto px-4 py-6 pb-28">
        {/* 头部 */}
        <div className="flex items-center justify-between mb-5">
          <Link to="/chat" className="p-2 -ml-2 text-gray-500">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <h1 className="text-lg font-bold text-gray-800">人物详情</h1>
          <button onClick={startEdit} className="p-2 -mr-2 text-gray-400">
            <Pencil className="w-4 h-4" />
          </button>
        </div>

        {/* 档案卡片 */}
        <div className="bg-white rounded-2xl p-5 shadow-lg mb-4">
          <div className="flex items-center gap-3 mb-4">
            <div className={`w-14 h-14 rounded-full bg-gradient-to-br ${avatarClass(person.colorIndex)} flex items-center justify-center text-white text-lg font-medium`}>
              {person.avatarText}
            </div>
            <div className="flex-1 min-w-0">
              {editing ? (
                <input
                  value={nameInput}
                  onChange={e => setNameInput(e.target.value)}
                  maxLength={20}
                  className="w-full bg-gray-100 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              ) : (
                <h2 className="text-lg font-semibold text-gray-800 truncate">{person.name}</h2>
              )}
              <p className="text-xs text-gray-400 truncate mt-0.5">
                {person.note || '暂无备注'}
              </p>
            </div>
            <div className="text-right flex-shrink-0">
              <p className="text-[10px] text-gray-400">对话</p>
              <p className="text-base font-semibold text-gray-700 tabular-nums">{person.messageCount}</p>
            </div>
          </div>

          {editing ? (
            <div className="space-y-2.5">
              <div>
                <label className="text-[11px] text-gray-500 block mb-1">备注（怎么认识的）</label>
                <input
                  value={noteInput}
                  onChange={e => setNoteInput(e.target.value)}
                  maxLength={60}
                  className="w-full bg-gray-100 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              </div>
              <div>
                <label className="text-[11px] text-gray-500 block mb-1">当前目标</label>
                <input
                  value={goalInput}
                  onChange={e => setGoalInput(e.target.value)}
                  placeholder="如：先聊熟 / 约出来 / 确认关系"
                  maxLength={30}
                  className="w-full bg-gray-100 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              </div>
              <button
                onClick={saveEdit}
                className="w-full py-2 rounded-xl bg-gradient-to-r from-indigo-600 to-indigo-700 text-white text-sm font-medium flex items-center justify-center gap-1.5"
              >
                <Check className="w-4 h-4" /> 保存
              </button>
            </div>
          ) : (
            <>
              {/* 阶段进度 */}
              <div className="mb-3">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[11px] text-gray-500">关系阶段</span>
                  <span className="text-xs font-medium text-indigo-700">{person.stage}</span>
                </div>
                <div className="flex gap-1">
                  {STAGE_ORDER.map((s, i) => (
                    <div
                      key={s}
                      className={`flex-1 h-1.5 rounded-full ${i <= progress ? 'bg-indigo-500' : 'bg-gray-100'}`}
                      title={s}
                    />
                  ))}
                </div>
                {person.stageReason && (
                  <p className="text-[10px] text-gray-400 mt-1.5 leading-relaxed">{person.stageReason}</p>
                )}
              </div>
              {/* 元信息 */}
              <div className="flex flex-wrap gap-1.5">
                {person.source && (
                  <span className="text-[10px] bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">{person.source}</span>
                )}
                {typeof person.meetCount === 'number' && (
                  <span className="text-[10px] bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">
                    {person.meetCount === 0 ? '仅线上' : `见过 ${person.meetCount} 次`}
                  </span>
                )}
                {person.goal && (
                  <span className="text-[10px] bg-indigo-50 text-indigo-700 px-2 py-0.5 rounded-full">目标：{person.goal}</span>
                )}
              </div>
            </>
          )}
        </div>

        {/* TA 的画像 */}
        <div className="bg-white rounded-2xl p-5 shadow-lg mb-4">
          <h3 className="font-semibold text-gray-800 text-sm mb-3">TA 的画像</h3>
          {profile ? (
            <div className="space-y-2.5">
              {profile.traits.length > 0 && (
                <div>
                  <p className="text-[11px] text-gray-500 mb-1">性格特质</p>
                  <div className="flex flex-wrap gap-1">
                    {profile.traits.map(t => (
                      <span key={t} className="text-[10px] bg-indigo-50 text-indigo-700 px-2 py-0.5 rounded-full">{t}</span>
                    ))}
                  </div>
                </div>
              )}
              {profile.needs.length > 0 && (
                <div>
                  <p className="text-[11px] text-gray-500 mb-1">核心需求</p>
                  <div className="flex flex-wrap gap-1">
                    {profile.needs.map(n => (
                      <span key={n} className="text-[10px] bg-amber-50 text-amber-700 px-2 py-0.5 rounded-full">{n}</span>
                    ))}
                  </div>
                </div>
              )}
              {profile.communicationStyle && (
                <p className="text-[11px] text-gray-500 leading-relaxed">
                  <span className="text-gray-400">沟通风格：</span>{profile.communicationStyle}
                </p>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-gray-400 bg-gray-50 rounded-lg px-3 py-2.5 leading-relaxed">
              还没有画像。上传聊天记录文件做复盘后，可以从记录中刻画 TA 的思维逻辑、心理、三观、性格与处世态度（画像刻画即将上线）。
            </p>
          )}
        </div>

        {/* 复盘（锁定归档到本人物） */}
        <ReviewPanel fixedPersonId={person.id} />

        {/* 底部操作 */}
        <button
          onClick={gotoChat}
          className="w-full py-3 rounded-2xl bg-gradient-to-r from-indigo-600 to-indigo-700 text-white font-medium flex items-center justify-center gap-2 shadow-lg"
        >
          <MessageCircle className="w-4 h-4" />
          继续和 TA 的聊天
        </button>
      </div>
    </div>
  );
}
