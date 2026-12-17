import { useState, useRef, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft, Upload, FileText, Video, Music, Image, Brain, Check, Sparkles, File,
  RefreshCw, Clock, AlertCircle, Trash2, X, RotateCcw, Eye, Layers,
} from 'lucide-react';
import { authFetch } from '@/stores/authStore';
import { useLearnStore, type LearningMaterial, type Persona } from '@/stores/learnStore';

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
    error: m.error,
    chunkCount: m.chunks?.length,
    createdAt: new Date(m.createdAt),
  };
}

export default function Learn() {
  const { materials, personas, addMaterial, updateMaterial, removeMaterial, addPersona, setActivePersona } = useLearnStore();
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
  const [notice, setNotice] = useState<string | null>(null);
  const [reprocessingId, setReprocessingId] = useState<string | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice(null), 4000);
  }, []);

  const fetchMaterials = useCallback(async () => {
    try {
      const response = await authFetch('/api/learn/materials');
      const data = await response.json();
      if (data.success && Array.isArray(data.data)) {
        const list = (data.data as BackendMaterial[]).map(toFrontend);
        const existingIds = new Set(materials.map(m => m.id));
        // 后端为权威：已有项用后端最新状态覆盖，新增项加入
        list.forEach(m => {
          if (existingIds.has(m.id)) updateMaterial(m.id, m);
          else addMaterial(m);
        });
      }
    } catch (error) {
      console.error('Failed to fetch materials:', error);
    }
  }, [addMaterial, updateMaterial, materials]);

  useEffect(() => {
    fetchMaterials();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;

    setUploading(true);
    try {
      for (const file of files) {
        setUploadingName(file.name);
        const type = detectType(file.name);

        const formData = new FormData();
        formData.append('file', file);
        formData.append('type', type);
        formData.append('title', file.name);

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
            if (data.deduped) showNotice(`「${file.name}」已上传过，已直接复用`);
            else if (data.degraded) showNotice(`「${file.name}」已处理，但向量服务降级为本地模式（可稍后重建索引）`);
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

  const handleCreatePersona = async () => {
    if (selectedMaterials.length === 0) return;

    setIsCreating(true);

    try {
      const response = await authFetch('/api/learn/persona', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '',
          description: '',
          style: 'custom',
          materialIds: selectedMaterials,
        }),
      });

      const data = await response.json();

      if (data.success) {
        addPersona({
          id: data.data.id,
          name: data.data.name,
          description: data.data.description,
          style: data.data.style,
          isActive: true,
          materialIds: selectedMaterials,
        });
        setActivePersona(data.data.id);
        setCreatedPersonaName(data.data.name);
        setShowSuccessPopup(true);
      } else {
        showNotice('创建失败: ' + (data.error || '未知错误'));
      }
    } catch (error) {
      console.error('Create persona error:', error);
      showNotice('创建失败，请检查网络连接');
    }

    setShowCreatePersona(false);
    setSelectedMaterials([]);
    setIsCreating(false);
  };

  const handleActivatePersona = async (persona: Persona) => {
    try {
      await authFetch(`/api/learn/persona/${persona.id}/activate`, {
        method: 'PUT',
      });
    } catch (error) {
      console.error('Activate error:', error);
    }
    setActivePersona(persona.isActive ? null : persona.id);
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
  const detailMaterial = showMaterialDetail ? materials.find(m => m.id === showMaterialDetail) : null;

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50 pb-20">
      <header className="bg-white shadow-sm px-4 py-3 flex items-center justify-between sticky top-0 z-10">
        <div className="flex items-center gap-3">
          <Link to="/" className="p-2 hover:bg-gray-100 rounded-full">
            <ArrowLeft className="w-5 h-5 text-gray-600" />
          </Link>
          <h1 className="font-semibold text-gray-800">多模态学习</h1>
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
            accept="video/*,audio/*,image/*,.txt,.md,.pdf"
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
                <div key={material.id} className="flex items-start gap-3 p-3 bg-red-50 rounded-xl">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-gray-800 truncate">{material.title}</p>
                    <p className="text-xs text-red-600 mt-1 break-all">{material.error || '处理失败'}</p>
                  </div>
                  <button
                    onClick={() => handleReprocess(material)}
                    disabled={reprocessingId === material.id}
                    className="px-3 py-1.5 bg-white text-indigo-600 text-xs rounded-full border border-indigo-200 flex items-center gap-1 disabled:opacity-50"
                  >
                    <RotateCcw className={`w-3 h-3 ${reprocessingId === material.id ? 'animate-spin' : ''}`} />
                    重试
                  </button>
                  <button
                    onClick={() => handleDeleteMaterial(material)}
                    className="p-1.5 text-gray-400 hover:text-red-500"
                    title="删除"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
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

            <div className="space-y-2 max-h-72 overflow-y-auto">
              {completedMaterials.map(material => {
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

            {selectedMaterials.length > 0 && (
              <button
                onClick={() => setShowCreatePersona(true)}
                className="w-full mt-4 py-3 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl font-medium flex items-center justify-center gap-2"
              >
                <Sparkles className="w-5 h-5" />
                一键AI分析创建人格
              </button>
            )}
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
                        <h3 className="font-semibold">{persona.name}</h3>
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
            </div>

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
                    AI分析中...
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
            </div>
          </div>
        );
      })()}
    </div>
  );
}
