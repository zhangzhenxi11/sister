import { useState, useRef, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft, Upload, FileText, Video, Music, Image, Brain, Check, Sparkles, File,
  RefreshCw, Clock, AlertCircle, Trash2, X, RotateCcw, Eye, Layers, GraduationCap,
  AlertTriangle, Plus, FolderPlus,
} from 'lucide-react';
import { authFetch } from '@/stores/authStore';
import { createPersonaWithStream } from '@/lib/personaStream';
import { useLearnStore, type LearningMaterial, type Persona } from '@/stores/learnStore';

/* ==================== P3 类型 ==================== */

interface QuizQuestion {
  id: string;
  question: string;
  options: string[];
  answerIndex: number;
  chunkIndex?: number;
  explanation?: string;
}

interface QuizGradeResult {
  correct: number;
  total: number;
  results: Array<{ id: string; correct: boolean; chunkIndex?: number; explanation?: string }>;
  quiz: { materialId: string; questions: QuizQuestion[] };
}

interface Conflict {
  materialA: { id: string; title: string };
  materialB: { id: string; title: string };
  topic: string;
  viewA: string;
  viewB: string;
  recommendation: string;
  confidence: number;
}

interface LearnGroup {
  groupId: string;
  title: string;
  materialIds: string[];
  types: string[];
  count: number;
  completedCount: number;
  createdAt: string;
}

const typeIcons: Record<LearningMaterial['type'], typeof FileText> = {
  video: Video,
  audio: Music,
  image: Image,
  text: FileText,
  pdf: File,
};

const typeColors: Record<LearningMaterial['type'], string> = {
  video: 'bg-red-100 text-red-600',
  audio: 'bg-blue-100 text-blue-600',
  image: 'bg-green-100 text-green-600',
  text: 'bg-indigo-100 text-indigo-700',
  pdf: 'bg-orange-100 text-orange-600',
};

const typeLabels: Record<LearningMaterial['type'], string> = {
  video: '视频',
  audio: '音频',
  image: '图片',
  text: '文本',
  pdf: 'PDF',
};

/** 与后端 detectFileType 对齐 */
const VIDEO_EXTS = ['mp4', 'avi', 'mov', 'mkv', 'webm'];
const AUDIO_EXTS = ['mp3', 'wav', 'aac', 'm4a', 'ogg'];
const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];

function detectType(fileName: string): LearningMaterial['type'] {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  if (VIDEO_EXTS.includes(ext)) return 'video';
  if (AUDIO_EXTS.includes(ext)) return 'audio';
  if (IMAGE_EXTS.includes(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  return 'text';
}

/** 后端 Material → 前端 LearningMaterial */
interface BackendMaterial {
  id: string;
  title: string;
  description?: string;
  type: LearningMaterial['type'];
  status: LearningMaterial['status'];
  summary?: string;
  content?: string;
  chunks?: string[];
  error?: string;
  createdAt: string | Date;
}

function toFrontend(m: BackendMaterial): LearningMaterial {
  return {
    id: m.id,
    title: m.title,
    description: m.description || '',
    type: m.type,
    status: m.status,
    summary: m.summary,
    content: m.content,
    error: m.error,
    chunkCount: m.chunks?.length,
    createdAt: new Date(m.createdAt),
  };
}

/* ==================== 上传时的「内容大致相同」提醒 ==================== */

/**
 * 文本相似度（字符 bigram Jaccard）。
 *
 * 只用于「上传时提醒」，不做拦截——提示用户这份内容可能和已有资料重复，
 * 由用户自己决定要不要保留。
 * 实测区分度：同文不同空白 ≈ 1.0；加一行前缀 ≈ 0.96；截断 60% ≈ 0.51；无关 < 0.3。
 */
function textSimilarity(a: string, b: string): number {
  const norm = (t: string) => (t || '').replace(/\s+/g, '');
  const bigrams = (t: string) => {
    const s = norm(t);
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** 相似度阈值：>= 0.7 视为「内容大致相同」 */
const SIMILAR_THRESHOLD = 0.7;

/** 在已有资料中找与本次上传内容大致相同的一份（返回最相似的一条） */
function findSimilarMaterial(
  content: string,
  materials: LearningMaterial[],
): { material: LearningMaterial; score: number } | null {
  if (!content || content.replace(/\s+/g, '').length < 30) return null;
  let best: { material: LearningMaterial; score: number } | null = null;
  for (const m of materials) {
    if (m.status !== 'completed') continue;
    const score = textSimilarity(content, m.content || m.summary || '');
    if (score >= SIMILAR_THRESHOLD && (!best || score > best.score)) {
      best = { material: m, score };
    }
  }
  return best;
}

export default function Learn() {
  const { materials, personas, setMaterials, addMaterial, updateMaterial, removeMaterial, addPersona, removePersona, setActivePersona, loadPersonas } = useLearnStore();
  const [uploading, setUploading] = useState(false);
  const [uploadingName, setUploadingName] = useState('');
  const [showCreatePersona, setShowCreatePersona] = useState(false);
  const [showPersonaDetail, setShowPersonaDetail] = useState<string | null>(null);
  const [showMaterialDetail, setShowMaterialDetail] = useState<string | null>(null);
  const [detailContent, setDetailContent] = useState<string>('');
  const [showSuccessPopup, setShowSuccessPopup] = useState(false);
  const [createdPersonaName, setCreatedPersonaName] = useState('');
  const [selectedMaterials, setSelectedMaterials] = useState<string[]>([]);
  const [isCreating, setIsCreating] = useState(false);
  /** 流式创建人格的进度步骤（分块抽取「第几块/共几块」） */
  const [createSteps, setCreateSteps] = useState<Array<{ step: number; name: string; status: 'running' | 'done'; detail?: string }>>([]);
  /** 已耗时（秒）—— 让用户知道在跑多久 */
  const [createElapsed, setCreateElapsed] = useState(0);
  /** 本次创建的蒸馏统计（节点数/覆盖块数/耗时） */
  const [createDistill, setCreateDistill] = useState<{ totalChunks: number; processedChunks: number; failedChunks: number; points: number; branches: number; leaves: number; durationMs: number; rawSamples?: string[] } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reprocessingId, setReprocessingId] = useState<string | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  /* ---- P3 状态 ---- */
  const [groups, setGroups] = useState<LearnGroup[]>([]);
  const [quiz, setQuiz] = useState<QuizGradeResult['quiz'] | null>(null);
  const [quizAnswers, setQuizAnswers] = useState<number[]>([]);
  const [quizGrade, setQuizGrade] = useState<QuizGradeResult | null>(null);
  const [quizLoading, setQuizLoading] = useState(false);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [conflictLoading, setConflictLoading] = useState(false);
  /** 增量学习：当前正在「追加学习到」的人格 id */
  const [learnToPersonaId, setLearnToPersonaId] = useState<string | null>(null);
  const [learning, setLearning] = useState(false);
  /** 正在推送共享的人格 id（防重复点击） */
  const [publishingId, setPublishingId] = useState<string | null>(null);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice(null), 4000);
  }, []);

  /**
   * 拉取资料列表。
   *
   * ★ 以「后端列表」整体替换本地状态（setMaterials），而不是只增不删：
   *   - 后端已删除的条目会从 localStorage 缓存中清掉，不会"复活"；
   *   - 同 id 只保留一份，不会出现同名条目显示两个。
   * 依赖只用 setMaterials（稳定引用），不会闭包到旧的 materials。
   */
  const fetchMaterials = useCallback(async () => {
    try {
      const response = await authFetch('/api/learn/materials');
      const data = await response.json();
      if (data.success && Array.isArray(data.data)) {
        setMaterials((data.data as BackendMaterial[]).map(toFrontend));
      }
    } catch (error) {
      console.error('Failed to fetch materials:', error);
    }
  }, [setMaterials]);

  const fetchGroups = useCallback(async () => {
    try {
      const response = await authFetch('/api/learn/groups');
      const data = await response.json();
      if (data.success && Array.isArray(data.data)) setGroups(data.data as LearnGroup[]);
    } catch (error) {
      console.error('Failed to fetch groups:', error);
    }
  }, []);

  useEffect(() => {
    fetchMaterials();
    fetchGroups();
    // 人格列表必须在这里拉（2026-12-30 修）：
    // 之前 Learn 页只在「推送共享」成功后才调 loadPersonas，
    // 首次进入页面时 zustand 的 personas 是空数组 → 「已创建的人格」区永远为空
    // （Chat / ReviewPanel 都有各自的 useEffect 拉，唯独 Learn 漏了）
    void loadPersonas();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;

    setUploading(true);
    // P3-1 跨模态学习单元：同一次多选的文件归入同一个 group
    const groupId = files.length > 1 ? `grp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : undefined;
    try {
      for (const file of files) {
        setUploadingName(file.name);
        const type = detectType(file.name);

        const formData = new FormData();
        formData.append('file', file);
        formData.append('type', type);
        formData.append('title', file.name);
        if (groupId) formData.append('groupId', groupId);

        try {
          const response = await authFetch('/api/learn/upload', {
            method: 'POST',
            body: formData,
          });
          const data = await response.json();

          if (data.success) {
            const m = toFrontend(data.data as BackendMaterial);
            const exists = materials.some(x => x.id === m.id);
            if (exists) updateMaterial(m.id, m);
            else addMaterial(m);
            // 上传时提醒：新资料内容与已有资料大致相同（只提示，不拦截）
            const similar = data.deduped
              ? null
              : findSimilarMaterial(m.content || m.summary || '', materials.filter(x => x.id !== m.id));
            if (data.deduped) showNotice(`「${file.name}」已上传过，已直接复用`);
            else if (similar) {
              showNotice(
                `「${file.name}」的内容与已有资料「${similar.material.title}」大致相同（相似度 ${Math.round(similar.score * 100)}%），` +
                `如非必要可删除其中一份，避免重复占用检索。`
              );
            } else if (data.degraded) showNotice(`「${file.name}」已处理，但向量服务降级为本地模式（可稍后重建索引）`);
            else showNotice(`「${file.name}」已入库 ✓ 下一步：勾选资料 → 点「一键AI分析创建人格」`);

            // 上传完自动勾选这份新资料（省去用户再去列表里找）
            setSelectedMaterials(prev => prev.includes(m.id) ? prev : [...prev, m.id]);
          } else {
            // 处理失败：状态已落库，展示失败原因
            if (data.data) {
              const m = toFrontend(data.data as BackendMaterial);
              if (materials.some(x => x.id === m.id)) updateMaterial(m.id, m);
              else addMaterial(m);
            }
            showNotice(`「${file.name}」处理失败：${data.error || '未知错误'}`);
          }
        } catch (error) {
          console.error('Upload error:', error);
          showNotice(`「${file.name}」上传失败，请检查网络后重试`);
        }
      }
    } finally {
      setUploading(false);
      setUploadingName('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (groupId) fetchGroups();
    }
  };

  const handleDeleteMaterial = async (material: LearningMaterial) => {
    if (!window.confirm(`确定删除「${material.title}」吗？\n删除后其分块与向量索引一并清理。`)) return;
    try {
      const response = await authFetch(`/api/learn/materials/${material.id}`, { method: 'DELETE' });
      const data = await response.json();
      if (data.success) {
        removeMaterial(material.id);
        setSelectedMaterials(prev => prev.filter(id => id !== material.id));
        if (showMaterialDetail === material.id) setShowMaterialDetail(null);
        showNotice(`已删除「${material.title}」`);
      } else {
        showNotice(`删除失败：${data.error || '未知错误'}`);
      }
    } catch (error) {
      console.error('Delete material error:', error);
      showNotice('删除失败，请检查网络连接');
    }
  };

  const handleReprocess = async (material: LearningMaterial) => {
    setReprocessingId(material.id);
    try {
      const response = await authFetch(`/api/learn/materials/${material.id}/reprocess`, { method: 'POST' });
      const data = await response.json();
      if (data.success) {
        const m = toFrontend(data.data as BackendMaterial);
        updateMaterial(m.id, m);
        showNotice(data.degraded ? '重新处理完成，向量服务仍为降级模式' : `「${material.title}」重新处理完成`);
      } else {
        if (data.data) updateMaterial(material.id, toFrontend(data.data as BackendMaterial));
        showNotice(`重新处理失败：${data.error || '未知错误'}`);
      }
    } catch (error) {
      console.error('Reprocess error:', error);
      showNotice('重新处理失败，请检查网络连接');
    } finally {
      setReprocessingId(null);
    }
  };

  const handleReindex = async () => {
    setReindexing(true);
    try {
      const response = await authFetch('/api/learn/reindex', { method: 'POST' });
      const data = await response.json();
      if (data.success) {
        const ok = data.data?.results?.filter((r: { ok: boolean }) => r.ok).length ?? 0;
        showNotice(`已重建 ${ok}/${data.data?.total ?? 0} 份资料的索引${data.data?.degraded ? '（向量服务仍为降级模式）' : ''}`);
      } else {
        showNotice('重建索引失败');
      }
    } catch (error) {
      console.error('Reindex error:', error);
      showNotice('重建索引失败，请检查网络连接');
    } finally {
      setReindexing(false);
    }
  };

  const openMaterialDetail = async (material: LearningMaterial) => {
    setShowMaterialDetail(material.id);
    setDetailContent('');
    setQuiz(null);
    setQuizAnswers([]);
    setQuizGrade(null);
    try {
      const response = await authFetch(`/api/learn/materials/${material.id}`);
      const data = await response.json();
      if (data.success && data.data) {
        updateMaterial(material.id, toFrontend(data.data as BackendMaterial));
        setDetailContent(data.data.content || data.data.summary || '');
      }
    } catch (error) {
      console.error('Fetch material detail error:', error);
    }
  };

  /* ---- P3-5 学习自检 ---- */
  const handleGenerateQuiz = async (materialId: string) => {
    setQuizLoading(true);
    setQuizGrade(null);
    setQuizAnswers([]);
    try {
      const response = await authFetch(`/api/learn/materials/${materialId}/quiz`, { method: 'POST' });
      const data = await response.json();
      if (data.success && data.data?.questions?.length) {
        setQuiz(data.data as QuizGradeResult['quiz']);
        setQuizAnswers(new Array(data.data.questions.length).fill(-1));
      } else {
        showNotice(data.error || '出题失败');
      }
    } catch (error) {
      console.error('Generate quiz error:', error);
      showNotice('出题失败，请检查网络连接');
    } finally {
      setQuizLoading(false);
    }
  };

  const handleSubmitQuiz = async (materialId: string) => {
    if (!quiz) return;
    try {
      const response = await authFetch('/api/learn/quiz/grade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ materialId, answers: quizAnswers }),
      });
      const data = await response.json();
      if (data.success) {
        setQuizGrade(data.data as QuizGradeResult);
        showNotice(`自检完成：答对 ${data.data.correct}/${data.data.total} 题，答错的知识点将优先复习`);
      } else {
        showNotice(data.error || '提交失败');
      }
    } catch (error) {
      console.error('Grade quiz error:', error);
      showNotice('提交失败，请检查网络连接');
    }
  };

  /* ---- P3-6 冲突检测 ---- */
  const handleCheckConflicts = async () => {
    if (selectedMaterials.length < 2) return;
    setConflictLoading(true);
    setConflicts([]);
    try {
      const response = await authFetch('/api/learn/conflicts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ materialIds: selectedMaterials }),
      });
      const data = await response.json();
      if (data.success) {
        const list = (data.data?.conflicts || []) as Conflict[];
        setConflicts(list);
        showNotice(list.length > 0 ? `发现 ${list.length} 处观点冲突，请留意下方提示` : '未发现明显的观点冲突');
      }
    } catch (error) {
      console.error('Conflict check error:', error);
      showNotice('冲突检测失败');
    } finally {
      setConflictLoading(false);
    }
  };

  /* ---- P3-2 增量学习：把选中的资料追加到某个人格 ---- */
  const handleLearnToPersona = async () => {
    if (!learnToPersonaId || selectedMaterials.length === 0) return;
    setLearning(true);
    try {
      const response = await authFetch(`/api/learn/persona/${learnToPersonaId}/learn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ materialIds: selectedMaterials }),
      });
      const data = await response.json();
      if (data.success) {
        const target = personas.find(p => p.id === learnToPersonaId);
        const mergedIds = Array.from(new Set([...(target?.materialIds || []), ...selectedMaterials]));
        if (target) {
          useLearnStore.getState().updatePersona(target.id, { materialIds: mergedIds });
        }
        showNotice(`已把 ${selectedMaterials.length} 份资料追加到「${target?.name || '人格'}」：新增 ${data.data.added} 个知识点，更新 ${data.data.updated} 个`);
        setSelectedMaterials([]);
        setLearnToPersonaId(null);
      } else {
        showNotice('追加学习失败: ' + (data.error || '未知错误'));
      }
    } catch (error) {
      console.error('Learn to persona error:', error);
      showNotice('追加学习失败，请检查网络连接');
    } finally {
      setLearning(false);
    }
  };

  const handleCreatePersona = async () => {
    if (selectedMaterials.length === 0) return;

    setIsCreating(true);
    setCreateSteps([]);
    setCreateElapsed(0);
    const startedAt = Date.now();
    // 每秒更新耗时（让用户知道「在跑、跑了多久」）
    const timer = window.setInterval(() => setCreateElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);

    try {
      // 流式创建：分块全文蒸馏（进度按块推送）+ 生成人格画像 + 耗时统计
      const { persona: created, distill } = await createPersonaWithStream(
        selectedMaterials,
        (evt) => {
          // 以「step 序号」为键去重（同一块的 running→done 用最新覆盖）
          setCreateSteps(prev => {
            const rest = prev.filter(x => x.step !== evt.step);
            return [...rest, evt].sort((a, b) => a.step - b.step);
          });
        },
        '',
      );

      addPersona({
        id: created.id,
        name: created.name,
        description: created.description,
        style: created.style,
        isActive: true,
        materialIds: selectedMaterials,
      });
      setActivePersona(created.id);
      // 同步 Chat 的「思路」偏好（2026-12-31 修）：Chat 只读这个 key，不同步会导致
      // 新建/启用了人格，聊天却仍发 jiushu 走九术（表现为"用最新人格没效果"）
      try { localStorage.setItem('guanlan-chat-thought', created.id); } catch { /* 忽略 */ }
      setCreatedPersonaName(created.name);
      setCreateDistill(distill ?? null);
      setShowCreatePersona(false);
      setShowSuccessPopup(true);
    } catch (error) {
      console.error('Create persona error:', error);
      const msg = error instanceof Error ? error.message : '创建失败，请检查网络连接';
      showNotice('创建失败：' + msg);
    } finally {
      window.clearInterval(timer);
      setSelectedMaterials([]);
      setIsCreating(false);
    }
  };

  const handleDeletePersona = async (persona: { id: string; name: string }) => {
    if (!window.confirm(`确定删除人格「${persona.name}」吗？删除后不可恢复。`)) return;
    try {
      const res = await authFetch(`/api/learn/persona/${persona.id}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.success) {
        removePersona(persona.id);
        // 避免 Chat 的偏好残留已删人格 id 导致静默回落九术
        try {
          if (localStorage.getItem('guanlan-chat-thought') === persona.id) localStorage.setItem('guanlan-chat-thought', 'jiushu');
        } catch { /* 忽略 */ }
        showNotice(`已删除人格「${persona.name}」`);
      } else {
        showNotice('删除失败: ' + (data.error || '未知错误'));
      }
    } catch {
      showNotice('删除失败，请检查网络连接');
    }
  };

  const handleActivatePersona = async (persona: Persona) => {
    try {
      await authFetch(`/api/learn/persona/${persona.id}/activate`, {
        method: 'PUT',
      });
    } catch (error) {
      console.error('Activate error:', error);
    }
    const nextId = persona.isActive ? null : persona.id;
    setActivePersona(nextId);
    // 启用人格即同步为 Chat 当前思路；取消启用则若 Chat 正用它，回落到默认九术
    try {
      if (nextId) localStorage.setItem('guanlan-chat-thought', nextId);
      else if (localStorage.getItem('guanlan-chat-thought') === persona.id) localStorage.setItem('guanlan-chat-thought', 'jiushu');
    } catch { /* 忽略 */ }
  };

  /**
   * 推送人格到共享库（所有用户可见，无需审核）。
   * 后端 POST /api/learn/persona/:id/publish —— 仅本人可推自己的私有/已有共享人格。
   */
  const handlePublishPersona = async (persona: Persona) => {
    if (publishingId) return;
    setPublishingId(persona.id);
    try {
      const res = await authFetch(`/api/learn/persona/${persona.id}/publish`, { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        showNotice(data.message || `已推送人格「${persona.name}」，所有用户刷新后可见`);
        // 刷新人格列表（共享副本会出现在列表里，标记 shared）
        void loadPersonas();
      } else {
        showNotice(data.error || '推送失败');
      }
    } catch (error) {
      console.error('Publish persona error:', error);
      showNotice('推送失败，请检查网络');
    } finally {
      setPublishingId(null);
    }
  };

  const handleReflection = async (personaId: string) => {
    try {
      const response = await authFetch(`/api/learn/persona/${personaId}/reflect`, {
        method: 'POST',
      });
      const data = await response.json();
      if (data.success) {
        showNotice(`反思完成！\n洞察: ${data.data.insights.join('；')}\n改进: ${data.data.improvements.join('；')}`);
      }
    } catch (error) {
      console.error('Reflection error:', error);
    }
  };

  const toggleMaterialSelection = (id: string) => {
    setSelectedMaterials(prev =>
      prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]
    );
  };

  const completedMaterials = materials.filter(m => m.status === 'completed');
  const failedMaterials = materials.filter(m => m.status === 'failed');
  /** 按资料类型分组（顺序固定：视频 / 音频 / 图片 / 文本 / PDF）；未知类型兜底归入最后一组 */
  const TYPE_ORDER: LearningMaterial['type'][] = ['video', 'audio', 'image', 'text', 'pdf'];
  const groupedMaterials = TYPE_ORDER
    .map(t => ({ type: t, items: completedMaterials.filter(m => m.type === t) }))
    .filter(g => g.items.length > 0);
  const unknownTypeMaterials = completedMaterials.filter(m => !TYPE_ORDER.includes(m.type));
  if (unknownTypeMaterials.length > 0) {
    groupedMaterials.push({ type: 'text', items: unknownTypeMaterials });
  }
  const detailMaterial = showMaterialDetail ? materials.find(m => m.id === showMaterialDetail) : null;

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50 pb-20">
      <header className="bg-white shadow-sm px-4 py-3 flex items-center justify-between sticky top-0 z-10">
        <div className="flex items-center gap-3">
          <Link to="/" className="p-2 hover:bg-gray-100 rounded-full">
            <ArrowLeft className="w-5 h-5 text-gray-600" />
          </Link>
          <h1 className="font-semibold text-gray-800">多模态学习</h1>
          {/* 仅开发者可见：本机存过 DEV_KEY 才显示抓取入口 */}
          {typeof localStorage !== 'undefined' && localStorage.getItem('guanlan-dev-key') && (
            <Link
              to="/dev/crawl"
              className="text-[11px] text-indigo-500 hover:underline"
              title="开发者：网页抓取入库"
            >
              网页抓取
            </Link>
          )}
        </div>
        <Link to="/chat" className="px-4 py-2 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-full text-sm font-medium">
          开始聊天
        </Link>
      </header>

      {notice && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 max-w-md w-[calc(100%-2rem)]">
          <div className="bg-gray-900/90 text-white text-sm px-4 py-2.5 rounded-xl shadow-lg whitespace-pre-line">
            {notice}
          </div>
        </div>
      )}

      <div className="max-w-md mx-auto p-4 space-y-4">
        <div className="bg-white rounded-2xl shadow-lg p-4">
          <h2 className="font-semibold text-gray-800 mb-4 flex items-center gap-2">
            <Brain className="w-5 h-5 text-indigo-600" />
            人格塑造流程
          </h2>

          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 bg-indigo-100 rounded-full flex items-center justify-center text-indigo-700 font-bold text-sm">1</div>
              <div className="flex-1">
                <p className="text-sm font-medium text-gray-800">上传学习资料</p>
                <p className="text-xs text-gray-500">视频/语音/文章/图片/PDF</p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 bg-indigo-100 rounded-full flex items-center justify-center text-indigo-700 font-bold text-sm">2</div>
              <div className="flex-1">
                <p className="text-sm font-medium text-gray-800">选择资料创建人格</p>
                <p className="text-xs text-gray-500">AI分析内容，生成专属人格</p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 bg-indigo-100 rounded-full flex items-center justify-center text-indigo-600 font-bold text-sm">3</div>
              <div className="flex-1">
                <p className="text-sm font-medium text-gray-800">应用人格聊天</p>
                <p className="text-xs text-gray-500">对话中学习，持续优化</p>
              </div>
            </div>
          </div>
        </div>

        <div className="bg-white rounded-2xl shadow-lg p-4">
          <h2 className="font-semibold text-gray-800 mb-4">上传学习资料</h2>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={handleFileSelect}
            accept="video/*,audio/*,image/*,.txt,.md,.markdown,.pdf,.html,.htm,.xlsx,.xls,.docx"
            className="hidden"
          />

          <div
            onClick={() => !uploading && fileInputRef.current?.click()}
            className={`border-2 border-dashed rounded-xl p-6 text-center transition-colors ${
              uploading ? 'border-indigo-200 bg-indigo-50/40 cursor-not-allowed' : 'border-gray-200 hover:border-indigo-300 cursor-pointer'
            }`}
          >
            {uploading ? (
              <>
                <RefreshCw className="w-8 h-8 text-indigo-500 mx-auto mb-2 animate-spin" />
                <p className="text-gray-700 text-sm">正在处理：{uploadingName || '...'}</p>
                <p className="text-gray-400 text-xs mt-1">内容提取 → 分块 → 向量化，请稍候</p>
              </>
            ) : (
              <>
                <Upload className="w-8 h-8 text-gray-400 mx-auto mb-2" />
                <p className="text-gray-600 text-sm">点击上传学习资料（可多选）</p>
                <p className="text-gray-400 text-xs mt-1">支持视频、语音、图片、PDF、文章</p>
              </>
            )}
          </div>
        </div>

        {failedMaterials.length > 0 && (
          <div className="bg-white rounded-2xl shadow-lg p-4">
            <h2 className="font-semibold text-gray-800 mb-4 flex items-center gap-2">
              <AlertCircle className="w-5 h-5 text-red-500" />
              处理失败
            </h2>
            <div className="space-y-2">
              {failedMaterials.map(material => (
                <div key={material.id} className="p-3 bg-red-50 rounded-xl">
                  <div className="flex items-start gap-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-gray-800 truncate">{material.title}</p>
                      <p className="text-xs text-red-600 mt-1 break-all whitespace-pre-wrap">{material.error || '处理失败'}</p>
                    </div>
                    <button
                      onClick={() => handleReprocess(material)}
                      disabled={reprocessingId === material.id}
                      className="px-3 py-1.5 bg-white text-indigo-600 text-xs rounded-full border border-indigo-200 flex items-center gap-1 disabled:opacity-50 flex-shrink-0"
                    >
                      <RotateCcw className={`w-3 h-3 ${reprocessingId === material.id ? 'animate-spin' : ''}`} />
                      重试
                    </button>
                    <button
                      onClick={() => handleDeleteMaterial(material)}
                      className="p-1.5 text-gray-400 hover:text-red-500 flex-shrink-0"
                      title="删除"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                  {(material.error || '').includes('大模型') || (material.error || '').includes('API Key') || (material.error || '').includes('模型') ? (
                    <Link
                      to="/settings"
                      className="inline-block mt-2 text-xs text-indigo-600 font-medium"
                    >
                      去设置页配置大模型 →
                    </Link>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        )}

        {completedMaterials.length > 0 && (
          <div className="bg-white rounded-2xl shadow-lg p-4">
            <h2 className="font-semibold text-gray-800 mb-4 flex items-center gap-2">
              <FileText className="w-5 h-5 text-indigo-600" />
              可用的学习资料
              <span className="ml-auto text-xs text-gray-400">勾选后创建人格</span>
            </h2>

            <div className="space-y-4 max-h-96 overflow-y-auto">
              {groupedMaterials.map(group => (
                <div key={group.type}>
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <span className="text-[11px] font-medium text-gray-500">
                      {typeLabels[group.type]}
                    </span>
                    <span className="text-[10px] text-gray-400">{group.items.length}</span>
                    <span className="flex-1 h-px bg-gray-100" />
                  </div>
                  <div className="space-y-2">
                    {group.items.map(material => {
                      const Icon = typeIcons[material.type] || FileText;
                      const selected = selectedMaterials.includes(material.id);
                      return (
                        <div
                          key={material.id}
                          onClick={() => toggleMaterialSelection(material.id)}
                          className={`flex items-center gap-3 p-3 rounded-xl cursor-pointer transition-all ${
                            selected ? 'bg-indigo-50 ring-2 ring-indigo-600' : 'bg-gray-50 hover:bg-gray-100'
                          }`}
                        >
                          <div className={`p-2 rounded-lg ${typeColors[material.type]}`}>
                            <Icon className="w-4 h-4" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-gray-800 truncate">{material.title}</p>
                            <p className="text-xs text-gray-500 truncate">
                              {material.summary || '（无摘要）'}
                            </p>
                            <div className="flex items-center gap-2 mt-1">
                              <span className="text-[10px] text-gray-400">{typeLabels[material.type]}</span>
                              {material.chunkCount !== undefined && (
                                <span className="text-[10px] text-gray-400 flex items-center gap-0.5">
                                  <Layers className="w-2.5 h-2.5" /> {material.chunkCount} 块
                                </span>
                              )}
                              <span className="text-[10px] text-gray-400 flex items-center gap-0.5">
                                <Clock className="w-2.5 h-2.5" /> {new Date(material.createdAt).toLocaleDateString('zh-CN')}
                              </span>
                            </div>
                          </div>
                          <div className="flex items-center gap-1 flex-shrink-0">
                            <button
                              onClick={(e) => { e.stopPropagation(); openMaterialDetail(material); }}
                              className="p-1.5 text-gray-400 hover:text-indigo-600"
                              title="查看识别内容"
                            >
                              <Eye className="w-4 h-4" />
                            </button>
                            <button
                              onClick={(e) => { e.stopPropagation(); handleDeleteMaterial(material); }}
                              className="p-1.5 text-gray-400 hover:text-red-500"
                              title="删除资料"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                            {selected ? (
                              <Check className="w-5 h-5 text-indigo-600" />
                            ) : (
                              <div className="w-5 h-5 rounded-full border-2 border-gray-300" />
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            {selectedMaterials.length > 0 && (
              <button
                onClick={() => setShowCreatePersona(true)}
                className="w-full mt-4 py-3 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl font-medium flex items-center justify-center gap-2"
              >
                <Sparkles className="w-5 h-5" />
                一键AI分析创建人格
              </button>
            )}

            {/* P3-2 增量学习：把选中资料追加到已有人格 */}
            {selectedMaterials.length > 0 && personas.length > 0 && (
              <div className="mt-3 flex items-center gap-2">
                <select
                  value={learnToPersonaId || ''}
                  onChange={(e) => setLearnToPersonaId(e.target.value || null)}
                  className="flex-1 text-xs bg-gray-50 border border-gray-200 rounded-lg px-2 py-2 text-gray-700"
                >
                  <option value="">追加学习到已有人格…</option>
                  {personas.map(p => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
                <button
                  onClick={handleLearnToPersona}
                  disabled={!learnToPersonaId || learning}
                  className="px-3 py-2 bg-indigo-600 text-white text-xs rounded-lg disabled:opacity-40 flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {learning ? '追加中...' : '追加'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* P3-1 跨模态学习单元 */}
        {groups.length > 0 && (
          <div className="bg-white rounded-2xl shadow-lg p-4">
            <h2 className="font-semibold text-gray-800 mb-4 flex items-center gap-2">
              <FolderPlus className="w-5 h-5 text-indigo-600" />
              学习单元
              <span className="ml-auto text-xs text-gray-400">一次多选的资料归为一组</span>
            </h2>
            <div className="space-y-2">
              {groups.map(g => (
                <div key={g.groupId} className="p-3 bg-gray-50 rounded-xl">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-gray-800 truncate">{g.title}</p>
                    <span className="text-[10px] text-gray-400 flex-shrink-0">
                      {g.completedCount}/{g.count} 已完成
                    </span>
                  </div>
                  <p className="text-xs text-gray-500 mt-1">
                    {g.types.map(t => typeLabels[t as LearningMaterial['type']] || t).join(' + ')}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="bg-white rounded-2xl shadow-lg p-4">
          <h2 className="font-semibold text-gray-800 mb-4 flex items-center justify-between">
            <span>已创建的人格</span>
            {completedMaterials.length > 0 && (
              <button
                onClick={handleReindex}
                disabled={reindexing}
                className="text-xs text-gray-400 hover:text-indigo-600 flex items-center gap-1 disabled:opacity-50"
                title="重建全部分块与向量索引"
              >
                <RefreshCw className={`w-3 h-3 ${reindexing ? 'animate-spin' : ''}`} />
                重建索引
              </button>
            )}
          </h2>

          {personas.length === 0 ? (
            <p className="text-gray-400 text-sm text-center py-4">
              暂无人格模板<br />
              <span className="text-xs">上传资料后可创建专属人格</span>
            </p>
          ) : (
            <div className="space-y-3">
              {personas.map(persona => (
                <div
                  key={persona.id}
                  className={`p-4 rounded-xl transition-all ${
                    persona.isActive
                      ? 'bg-gradient-to-r from-indigo-600 to-indigo-700 text-white'
                      : 'bg-gray-50'
                  }`}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-3">
                      <div className={`p-2 rounded-lg ${persona.isActive ? 'bg-white/20' : 'bg-indigo-100'}`}>
                        <Brain className={`w-5 h-5 ${persona.isActive ? 'text-white' : 'text-indigo-700'}`} />
                      </div>
                      <div>
                        <h3 className="font-semibold flex items-center gap-1.5">
                          {persona.name}
                          {(persona.shared || persona.sharedId) && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-normal">
                              共享
                            </span>
                          )}
                        </h3>
                        <p className={`text-xs mt-1 ${persona.isActive ? 'text-indigo-100' : 'text-gray-500'}`}>
                          {persona.description?.slice(0, 50) || '暂无描述'}...
                        </p>
                      </div>
                    </div>

                    <div className="flex gap-2">
                      {!persona.isActive && (
                        <button
                          onClick={() => handleActivatePersona(persona)}
                          className="px-3 py-1 bg-indigo-600 text-white text-xs rounded-full"
                        >
                          应用
                        </button>
                      )}
                      {persona.isActive && (
                        <span className="px-3 py-1 bg-white/20 text-white text-xs rounded-full flex items-center gap-1">
                          <Check className="w-3 h-3" />应用中
                        </span>
                      )}
                    </div>
                  </div>

                  {persona.materialIds && persona.materialIds.length > 0 && (
                    <div className={`mt-3 pt-3 border-t ${persona.isActive ? 'border-white/20' : 'border-gray-200'}`}>
                      <p className={`text-xs ${persona.isActive ? 'text-indigo-100' : 'text-gray-500'}`}>
                        已学习 {persona.materialIds.length} 个资料
                      </p>
                    </div>
                  )}

                  <div className={`mt-3 flex gap-2 ${persona.isActive ? 'opacity-80' : ''}`}>
                    <button
                      onClick={() => handleReflection(persona.id)}
                      className={`flex-1 py-2 rounded-lg text-xs flex items-center justify-center gap-1 ${
                        persona.isActive
                          ? 'bg-white/20 hover:bg-white/30'
                          : 'bg-gray-200 hover:bg-gray-300'
                      }`}
                    >
                      <RefreshCw className="w-3 h-3" />
                      反思优化
                    </button>
                    {/* 推送共享：所有用户可见（无需审核）。已共享（副本或原件已推送）的显示「已共享」 */}
                    <button
                      onClick={() => handlePublishPersona(persona)}
                      disabled={publishingId === persona.id || persona.shared || Boolean(persona.sharedId)}
                      className={`flex-1 py-2 rounded-lg text-xs flex items-center justify-center gap-1 disabled:opacity-60 ${
                        persona.shared || persona.sharedId
                          ? 'bg-emerald-500/20 text-emerald-700'
                          : persona.isActive
                            ? 'bg-white/20 hover:bg-white/30'
                            : 'bg-indigo-50 text-indigo-600 hover:bg-indigo-100'
                      }`}
                      title={persona.shared || persona.sharedId ? '已共享给所有用户' : '推送到共享库，所有用户可见'}
                    >
                      <Upload className="w-3 h-3" />
                      {persona.shared || persona.sharedId ? '已共享' : publishingId === persona.id ? '推送中…' : '推送共享'}
                    </button>
                    <button
                      onClick={() => setShowPersonaDetail(persona.id)}
                      className={`flex-1 py-2 rounded-lg text-xs ${
                        persona.isActive
                          ? 'bg-white/20 hover:bg-white/30'
                          : 'bg-gray-200 hover:bg-gray-300'
                      }`}
                    >
                      查看详情
                    </button>
                    <button
                      onClick={() => handleDeletePersona(persona)}
                      className={`px-3 py-2 rounded-lg text-xs flex items-center justify-center gap-1 ${
                        persona.isActive
                          ? 'bg-white/20 hover:bg-red-500/40 text-white'
                          : 'bg-red-50 text-red-600 hover:bg-red-100'
                      }`}
                      title="删除人格"
                    >
                      <Trash2 className="w-3 h-3" />
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 创建人格弹窗 */}
      {showCreatePersona && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl w-full max-w-md p-6">
            <h3 className="font-semibold text-gray-800 mb-4 flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-indigo-600" />
              AI分析创建人格
            </h3>

            <div className="space-y-3">
              <p className="text-sm text-gray-600">AI将分析以下 {selectedMaterials.length} 个学习资料，自动生成专属人格：</p>

              <div className="space-y-2 max-h-40 overflow-y-auto bg-gray-50 p-3 rounded-xl">
                {selectedMaterials.map(id => {
                  const material = materials.find(m => m.id === id);
                  return material ? (
                    <div key={id} className="flex items-center gap-2 text-sm">
                      <Check className="w-4 h-4 text-green-500 flex-shrink-0" />
                      <span className="truncate">{material.title}</span>
                    </div>
                  ) : null;
                })}
              </div>

              <div className="bg-gradient-to-r from-slate-100 to-slate-50 p-4 rounded-xl">
                <p className="text-xs text-gray-600">
                  <Sparkles className="w-4 h-4 inline text-indigo-600 mr-1" />
                  AI将自动生成：人格名称、性格描述、说话风格、对话规则
                </p>
              </div>

              {/* P3-6 冲突检测 */}
              {selectedMaterials.length >= 2 && (
                <div>
                  <button
                    onClick={handleCheckConflicts}
                    disabled={conflictLoading}
                    className="w-full py-2 bg-amber-50 hover:bg-amber-100 text-amber-700 rounded-lg text-xs flex items-center justify-center gap-1 disabled:opacity-50"
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    {conflictLoading ? '正在检查资料冲突…' : '检测选中的资料是否有矛盾观点'}
                  </button>
                  {conflicts.length > 0 && (
                    <div className="mt-2 space-y-2 max-h-40 overflow-y-auto">
                      {conflicts.map((c, i) => (
                        <div key={i} className="p-2.5 bg-amber-50 border border-amber-200 rounded-xl text-xs">
                          <p className="font-medium text-amber-800">冲突主题：{c.topic}</p>
                          <p className="text-amber-700 mt-1">「{c.materialA.title}」：{c.viewA}</p>
                          <p className="text-amber-700">「{c.materialB.title}」：{c.viewB}</p>
                          {c.recommendation && <p className="text-amber-600 mt-1">建议：{c.recommendation}</p>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {isCreating && (
              <div className="mt-4 rounded-xl bg-indigo-50 border border-indigo-100 p-3 space-y-2">
                <div className="flex items-center justify-between text-[11px] text-indigo-700">
                  <span className="flex items-center gap-1">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    正在分块全文蒸馏（抽取观点 → 合并主题 → 建知识树）
                  </span>
                  <span className="tabular-nums text-indigo-500">{createElapsed}s</span>
                </div>
                <div className="max-h-28 overflow-y-auto space-y-1">
                  {createSteps.slice(-8).map((st, i) => (
                    <div key={`${st.step}-${i}`} className="flex items-center gap-1.5 text-[11px]">
                      {st.status === 'done'
                        ? <Check className="w-3 h-3 text-emerald-500 flex-shrink-0" />
                        : <RefreshCw className="w-3 h-3 text-indigo-400 animate-spin flex-shrink-0" />}
                      <span className="text-gray-700 truncate">{st.name}</span>
                      {st.detail && <span className="text-gray-400 flex-shrink-0">· {st.detail}</span>}
                    </div>
                  ))}
                  {createSteps.length === 0 && (
                    <p className="text-[11px] text-gray-400">准备中…</p>
                  )}
                </div>
                <p className="text-[10px] text-indigo-500/70">
                  全量蒸馏：约 200+ 块，全书正文一次跑完 ≈ 1~3 分钟（每块一个 LLM 调用，并发 4）
                </p>
              </div>
            )}

            <div className="flex gap-3 mt-6">
              <button
                onClick={() => {
                  setShowCreatePersona(false);
                  setSelectedMaterials([]);
                }}
                className="flex-1 py-3 text-gray-600"
                disabled={isCreating}
              >
                取消
              </button>
              <button
                onClick={handleCreatePersona}
                disabled={isCreating}
                className="flex-1 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white py-3 rounded-xl font-medium disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {isCreating ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    蒸馏中…{createElapsed > 0 ? ` ${createElapsed}s` : ''}
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    开始创建
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {showSuccessPopup && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl w-full max-w-sm p-6 text-center">
            <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
              <Check className="w-8 h-8 text-green-500" />
            </div>
            <h3 className="text-xl font-semibold text-gray-800 mb-2">创建成功！</h3>
            <p className="text-gray-600 mb-2">人格 <span className="font-semibold text-indigo-600">{createdPersonaName}</span> 已创建</p>
            {createDistill && (
              <>
                <div className="mb-3 rounded-xl bg-slate-50 p-2.5 text-left text-[11px] text-gray-600 space-y-0.5">
                  <p>📚 已蒸馏 {createDistill.processedChunks}/{createDistill.totalChunks} 块（失败 {createDistill.failedChunks}）</p>
                  <p>🌿 知识树：{createDistill.branches} 个主题 · {createDistill.leaves} 条观点</p>
                  <p>⏱ 耗时 {(createDistill.durationMs / 1000).toFixed(1)}s</p>
                </div>
                {createDistill.leaves === 0 && (
                  <div className="mb-3 rounded-xl bg-amber-50 border border-amber-200 p-2.5 text-left text-[11px] text-amber-700">
                    ⚠️ 这次没有抽到任何观点（知识树是空的）——人格只有壳、没有内学到资料内容。
                    可能是模型返回的格式不符合要求或中途异常，建议删掉重试（或换一个模型）。
                    {createDistill.rawSamples && createDistill.rawSamples.length > 0 && (
                      <div className="mt-1.5 rounded bg-white/70 p-1.5 text-[10px] text-gray-500 break-all">
                        <p className="font-medium mb-0.5">模型原始返回样本：</p>
                        {createDistill.rawSamples.map((r, i) => <p key={i} className="mb-0.5">· {r}</p>)}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
            <p className="text-sm text-gray-500 mb-4">已自动应用该人格</p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowSuccessPopup(false)}
                className="flex-1 py-3 bg-gray-100 text-gray-700 rounded-xl font-medium"
              >
                留在本页
              </button>
              <Link
                to="/chat"
                onClick={() => setShowSuccessPopup(false)}
                className="flex-1 py-3 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl font-medium text-center"
              >
                开始聊天
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* 资料详情弹窗 */}
      {detailMaterial && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50"
          onClick={() => setShowMaterialDetail(null)}
        >
          <div
            className="bg-white rounded-2xl w-full max-w-md p-6 space-y-4 max-h-[80vh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="font-semibold text-gray-800 truncate">{detailMaterial.title}</h3>
                <p className="text-xs text-gray-400 mt-1">
                  {typeLabels[detailMaterial.type]} · {detailMaterial.chunkCount ?? 0} 个分块 · {new Date(detailMaterial.createdAt).toLocaleString('zh-CN')}
                </p>

              </div>
              <button
                onClick={() => setShowMaterialDetail(null)}
                className="text-gray-400 hover:text-gray-600 flex-shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {detailMaterial.summary && (
              <div>
                <p className="text-xs text-gray-400 mb-1">摘要</p>
                <p className="text-sm text-gray-700 leading-relaxed">{detailMaterial.summary}</p>
              </div>
            )}

            <div>
              <p className="text-xs text-gray-400 mb-1">识别内容（可校对识别是否准确）</p>
              <div className="bg-gray-50 rounded-xl p-3 text-xs text-gray-600 whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                {detailContent || '加载中...'}
              </div>
            </div>

            {/* P3-5 学习自检 */}
            <div className="border-t border-gray-100 pt-3">
              <div className="flex items-center justify-between mb-2">
                <p className="text-xs text-gray-400">学习自检（答错的知识点会优先复习）</p>
                <button
                  onClick={() => handleGenerateQuiz(detailMaterial.id)}
                  disabled={quizLoading}
                  className="text-xs text-indigo-600 hover:text-indigo-700 flex items-center gap-1 disabled:opacity-50"
                >
                  <GraduationCap className="w-3.5 h-3.5" />
                  {quizLoading ? '出题中...' : quiz ? '重新出题' : '出题检测'}
                </button>
              </div>

              {quiz && (
                <div className="space-y-3">
                  {quiz.questions.map((q, qi) => {
                    const graded = quizGrade?.results?.[qi];
                    return (
                      <div key={q.id} className="p-3 bg-gray-50 rounded-xl">
                        <p className="text-xs font-medium text-gray-800 mb-2">{qi + 1}. {q.question}</p>
                        <div className="space-y-1.5">
                          {q.options.map((opt, oi) => {
                            const selected = quizAnswers[qi] === oi;
                            const isCorrect = graded ? oi === q.answerIndex : false;
                            const isWrongSelected = graded && selected && !graded.correct;
                            return (
                              <button
                                key={oi}
                                disabled={Boolean(quizGrade)}
                                onClick={() => setQuizAnswers(prev => {
                                  const next = [...prev];
                                  next[qi] = oi;
                                  return next;
                                })}
                                className={`w-full text-left text-xs px-2.5 py-1.5 rounded-lg border transition-colors ${
                                  isCorrect
                                    ? 'bg-emerald-50 border-emerald-300 text-emerald-700'
                                    : isWrongSelected
                                      ? 'bg-red-50 border-red-300 text-red-700'
                                      : selected
                                        ? 'bg-indigo-50 border-indigo-300 text-indigo-700'
                                        : 'bg-white border-gray-200 text-gray-600 hover:border-indigo-200'
                                }`}
                              >
                                {String.fromCharCode(65 + oi)}. {opt}
                              </button>
                            );
                          })}
                        </div>
                        {graded && q.explanation && (
                          <p className="text-[11px] text-gray-500 mt-2">解析：{q.explanation}</p>
                        )}
                      </div>
                    );
                  })}
                  {!quizGrade ? (
                    <button
                      onClick={() => handleSubmitQuiz(detailMaterial.id)}
                      className="w-full py-2 bg-indigo-600 text-white rounded-lg text-xs font-medium"
                    >
                      提交答案
                    </button>
                  ) : (
                    <p className="text-xs text-center text-emerald-700 font-medium">
                      答对 {quizGrade.correct}/{quizGrade.total} 题
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="flex gap-2">
              <button
                onClick={() => handleReprocess(detailMaterial)}
                disabled={reprocessingId === detailMaterial.id}
                className="flex-1 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl text-sm font-medium flex items-center justify-center gap-1 disabled:opacity-50"
              >
                <RotateCcw className={`w-4 h-4 ${reprocessingId === detailMaterial.id ? 'animate-spin' : ''}`} />
                重新识别
              </button>
              <button
                onClick={() => handleDeleteMaterial(detailMaterial)}
                className="flex-1 py-2.5 bg-red-50 hover:bg-red-100 text-red-600 rounded-xl text-sm font-medium flex items-center justify-center gap-1"
              >
                <Trash2 className="w-4 h-4" />
                删除资料
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 人格详情弹窗 */}
      {showPersonaDetail && (() => {
        const p = personas.find(x => x.id === showPersonaDetail);
        if (!p) return null;
        const related = materials.filter(m => (p.materialIds || []).includes(m.id));
        return (
          <div
            className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50"
            onClick={() => setShowPersonaDetail(null)}
          >
            <div
              className="bg-white rounded-2xl w-full max-w-md p-6 space-y-4"
              onClick={e => e.stopPropagation()}
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="font-semibold text-gray-800 flex items-center gap-2">
                    <Brain className="w-5 h-5 text-indigo-600" />
                    {p.name}
                  </h3>
                  {p.isActive && (
                    <span className="text-[10px] bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded-full mt-1 inline-block">
                      当前使用中
                    </span>
                  )}
                </div>
                <button
                  onClick={() => setShowPersonaDetail(null)}
                  className="text-gray-400 hover:text-gray-600 text-sm"
                >
                  关闭
                </button>
              </div>

              <div>
                <p className="text-xs text-gray-400 mb-1">人格描述</p>
                <p className="text-sm text-gray-700 leading-relaxed">
                  {p.description || '（暂无描述）'}
                </p>
              </div>

              <div>
                <p className="text-xs text-gray-400 mb-1">风格</p>
                <p className="text-sm text-gray-700">{p.style || '自定义'}</p>
              </div>

              <div>
                <p className="text-xs text-gray-400 mb-1">
                  基于 {related.length} 份学习资料
                </p>
                {related.length > 0 ? (
                  <ul className="space-y-1">
                    {related.map(m => (
                      <li key={m.id} className="text-xs text-gray-600 bg-gray-50 rounded-lg px-3 py-1.5 truncate">
                        {m.title}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-gray-400">（未关联资料或资料已删除）</p>
                )}
              </div>

              <button
                onClick={() => handleDeletePersona(p)}
                className="w-full py-2.5 bg-red-50 hover:bg-red-100 text-red-600 rounded-xl text-sm font-medium flex items-center justify-center gap-1"
              >
                <Trash2 className="w-4 h-4" />
                删除人格
              </button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
