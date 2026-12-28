import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  ChevronRight,
  Combine,
  Copy,
  Download,
  DraftingCompass,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  FolderOpen,
  Lock,
  Plus,
  RotateCcw,
  Route,
  Ruler,
  Scissors,
  Sparkles,
  Trash2,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import {
  BooleanOpType,
  BooleanPreviewConfig,
  CADProject,
  Layer,
  PrimitiveParams,
  SceneNode,
  SelectionState,
  UnitSystem,
} from '../types/cad';
import { fromDisplayUnit, formatArea, formatLength, toDisplayUnit } from '../utils/units';
import { getNodeWorldMatrix, isSolidMeshNode } from '../utils/csg';
import { isValidFollowMePath, isValidFollowMeProfile } from '../utils/offsetAndSweep';
import { DrawerTab } from './BottomDock';

interface InspectorDrawerProps {
  activeDrawer: DrawerTab;
  project: CADProject;
  projectsList: CADProject[];
  activeLayerId: string;
  selectedNode: SceneNode | null;
  selection: SelectionState;
  explodeFactor: number;
  polygonSides: number;
  onClose: () => void;
  onSwitchTab: (tab: DrawerTab) => void;
  onSelectNode: (id: string) => void;
  onUpdateNode: (id: string, updater: (n: SceneNode) => SceneNode, commit?: boolean) => void;
  onDeleteNode: (id: string) => void;
  onSplitGroup: (groupId: string) => void;
  onMirrorNode: (id: string, axis: 'x' | 'y' | 'z') => void;
  onExtrudeSketch: (id: string, depth: number) => void;
  onOffsetSketch: (id: string, distanceMeters: number) => void;
  onFollowMe: (profileId: string, pathId: string, smoothNormals: boolean) => void;
  onBooleanOp: (targetId: string, toolId: string, op: BooleanOpType, keepTool: boolean) => void;
  booleanPreview: BooleanPreviewConfig;
  booleanPreviewValid: boolean;
  onChangeBooleanPreview: React.Dispatch<React.SetStateAction<BooleanPreviewConfig>>;
  onExplodeChange: (val: number) => void;
  onChangePolygonSides: (sides: number) => void;
  onAddLayer: (name: string, color: string) => void;
  onUpdateLayer: (id: string, patch: Partial<Layer>) => void;
  onSetActiveLayer: (id: string) => void;
  onAssignSelectionToLayer: (layerId: string) => void;
  onDeleteMeasurement: (id: string) => void;
  onClearMeasurements: () => void;
  onDeleteGuide: (id: string) => void;
  onClearGuides: () => void;
  onAIGenerate: (prompt: string, targetMode: 'auto' | '3d' | '2d') => Promise<void>;
  aiLoading: boolean;
  aiError: string | null;
  onExportGLB: () => void;
  onExportOBJ: () => void;
  onExportSTL: () => void;
  onExportSVG: (view: 'top' | 'front' | 'right' | 'iso') => void;
  onExportJSON: () => void;
  onImportFile: (file: File) => void;
  onCreateBlankProject: () => void;
  onCreateStarterProject: () => void;
  onLoadProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onRenameProject: (name: string) => void;
}

const COLOR_SWATCHES = ['#38BDF8', '#0EA5E9', '#22D3EE', '#F59E0B', '#10B981', '#EF4444', '#94A3B8', '#475569', '#E2E8F0'];

const AI_PRESETS = [
  { label: '可拆分现代木质餐桌', prompt: '生成一个带4条微斜桌腿、横梁框架和倒角桌面的现代餐桌，所有部件独立可拆分', mode: '3d' as const },
  { label: '工业法兰盘 2D 草图', prompt: '绘制一个外径160cm带中心圆孔和6个均匀分布安装孔的工业法兰盘2D工程草图', mode: '2d' as const },
  { label: '现代双层建筑体块', prompt: '生成一个带悬挑二层平台、落地柱网与坡屋顶的现代建筑体块组合模型', mode: '3d' as const },
  { label: '精密机械散热器组件', prompt: '生成一个带铝合金底座、6片垂直散热鳍片和顶部双风扇罩的散热器装配体', mode: '3d' as const },
];

export const InspectorDrawer: React.FC<InspectorDrawerProps> = (props) => {
  const {
    activeDrawer,
    project,
    projectsList,
    activeLayerId,
    selectedNode,
    selection,
    explodeFactor,
    polygonSides,
    onClose,
    onSwitchTab,
    onSelectNode,
    onUpdateNode,
    onDeleteNode,
    onSplitGroup,
    onMirrorNode,
    onExtrudeSketch,
    onOffsetSketch,
    onFollowMe,
    onBooleanOp,
    booleanPreview,
    booleanPreviewValid,
    onChangeBooleanPreview,
    onExplodeChange,
    onChangePolygonSides,
    onAddLayer,
    onUpdateLayer,
    onSetActiveLayer,
    onAssignSelectionToLayer,
    onDeleteMeasurement,
    onClearMeasurements,
    onDeleteGuide,
    onClearGuides,
    onAIGenerate,
    aiLoading,
    aiError,
    onExportGLB,
    onExportOBJ,
    onExportSTL,
    onExportSVG,
    onExportJSON,
    onImportFile,
    onCreateBlankProject,
    onCreateStarterProject,
    onLoadProject,
    onDeleteProject,
    onRenameProject,
  } = props;

  const [aiPrompt, setAiPrompt] = useState('');
  const [aiTargetMode, setAiTargetMode] = useState<'auto' | '3d' | '2d'>('auto');
  const [newLayerName, setNewLayerName] = useState('');
  const [extrudeInput, setExtrudeInput] = useState('0.5');
  const [offsetDistInput, setOffsetDistInput] = useState('100');
  const [fmProfileId, setFmProfileId] = useState<string>('');
  const [fmPathId, setFmPathId] = useState<string>('');
  const [fmSmooth, setFmSmooth] = useState<boolean>(false);
  const [svgView, setSvgView] = useState<'top' | 'front' | 'right' | 'iso'>('top');
  const [uniformScale, setUniformScale] = useState<boolean>(true);
  const [selectedToolId, setSelectedToolId] = useState<string>('');
  const [previewOp, setPreviewOp] = useState<BooleanOpType>('subtract');
  const [keepToolSolid, setKeepToolSolid] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const unit: UnitSystem = project.unit;

  const profileCandidates = useMemo(
    () => project.nodes.filter((n) => n.visible && isValidFollowMeProfile(n)),
    [project.nodes]
  );
  const pathCandidates = useMemo(
    () => project.nodes.filter((n) => n.visible && isValidFollowMePath(n) && n.id !== fmProfileId),
    [project.nodes, fmProfileId]
  );

  useEffect(() => {
    if (selectedNode && isValidFollowMeProfile(selectedNode)) {
      setFmProfileId(selectedNode.id);
    } else if (!profileCandidates.some((p) => p.id === fmProfileId)) {
      setFmProfileId(profileCandidates[0]?.id ?? '');
    }
  }, [profileCandidates, selectedNode]);

  useEffect(() => {
    if (!pathCandidates.some((p) => p.id === fmPathId)) {
      setFmPathId(pathCandidates[0]?.id ?? '');
    }
  }, [pathCandidates, fmPathId]);

  // Keep offset shortcut default sensible per unit
  useEffect(() => {
    setOffsetDistInput(unit === 'mm' ? '100' : unit === 'cm' ? '10' : '0.1');
  }, [unit]);

  // Candidate tool solids for Boolean CSG (other visible 3D solid nodes, sorted by proximity)
  const solidCandidates = useMemo(() => {
    if (!selectedNode || !isSolidMeshNode(selectedNode)) return [];
    const targetMat = getNodeWorldMatrix(selectedNode, project.nodes, explodeFactor);
    const targetPos = targetMat.elements.slice(12, 15);
    return project.nodes
      .filter((n) => n.id !== selectedNode.id && n.visible && isSolidMeshNode(n))
      .map((n) => {
        const m = getNodeWorldMatrix(n, project.nodes, explodeFactor);
        const dx = m.elements[12] - targetPos[0];
        const dy = m.elements[13] - targetPos[1];
        const dz = m.elements[14] - targetPos[2];
        return { node: n, distSq: dx * dx + dy * dy + dz * dz };
      })
      .sort((a, b) => a.distSq - b.distSq)
      .map((item) => item.node);
  }, [explodeFactor, project.nodes, selectedNode]);

  useEffect(() => {
    if (solidCandidates.length === 0) {
      setSelectedToolId('');
    } else if (!solidCandidates.some((c) => c.id === selectedToolId)) {
      setSelectedToolId(solidCandidates[0].id);
    }
  }, [solidCandidates, selectedToolId]);

  if (!activeDrawer) return null;

  const handleAiSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiPrompt.trim() || aiLoading) return;
    await onAIGenerate(aiPrompt.trim(), aiTargetMode);
  };

  const updateParam = (patch: Partial<PrimitiveParams>, commit: boolean) => {
    if (!selectedNode) return;
    onUpdateNode(
      selectedNode.id,
      (n) => ({
        ...n,
        params: {
          ...(n.params ?? {}),
          ...patch,
        },
      }),
      commit
    );
  };

  const renderLengthSliderField = (
    label: string,
    metersVal: number,
    minMeters: number,
    maxMeters: number,
    onCommitMeters: (meters: number, commit: boolean) => void
  ) => {
    const displayVal = toDisplayUnit(metersVal, unit);
    const minDisp = toDisplayUnit(minMeters, unit);
    const maxDisp = toDisplayUnit(maxMeters, unit);
    const stepDisp = unit === 'mm' ? 10 : unit === 'cm' ? 1 : 0.02;
    const sliderMax = Math.max(maxDisp, displayVal * 1.25);

    return (
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-300">{label}</span>
          <div className="flex items-center gap-1">
            <DraftNumberInput
              value={Number(displayVal.toFixed(unit === 'mm' ? 0 : 2))}
              min={minDisp}
              step={stepDisp}
              onCommit={(val) => {
                const clamped = Math.max(minDisp, val);
                onCommitMeters(fromDisplayUnit(clamped, unit), true);
              }}
              className="w-20 min-h-[32px] rounded-lg bg-[#141923] border border-white/12 px-2 text-xs font-mono-tabular text-cyan-300 text-right focus:outline-none focus:border-cyan-400"
            />
            <span className="text-[10px] text-slate-500 w-5">{unit}</span>
          </div>
        </div>
        <input
          type="range"
          min={minDisp}
          max={sliderMax}
          step={stepDisp}
          value={displayVal}
          onChange={(e) => {
            const num = parseFloat(e.target.value);
            if (!Number.isNaN(num)) {
              onCommitMeters(fromDisplayUnit(Math.max(minDisp, num), unit), false);
            }
          }}
          className="w-full accent-cyan-400 cursor-pointer"
        />
      </div>
    );
  };

  const renderIntSliderField = (
    label: string,
    val: number,
    min: number,
    max: number,
    onCommitInt: (next: number, commit: boolean) => void
  ) => (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-slate-300">{label}</span>
        <DraftNumberInput
          value={val}
          min={min}
          max={max}
          step={1}
          onCommit={(num) => onCommitInt(Math.max(min, Math.min(max, Math.round(num))), true)}
          className="w-16 min-h-[32px] rounded-lg bg-[#141923] border border-white/12 px-2 text-xs font-mono-tabular text-cyan-300 text-right focus:outline-none focus:border-cyan-400"
        />
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={1}
        value={val}
        onChange={(e) => onCommitInt(Math.max(min, Math.min(max, Math.round(Number(e.target.value)))), false)}
        className="w-full accent-cyan-400 cursor-pointer"
      />
    </div>
  );

  const renderPositionInput = (axisIdx: 0 | 1 | 2, label: string) => {
    if (!selectedNode) return null;
    const displayVal = Number(toDisplayUnit(selectedNode.position[axisIdx], unit).toFixed(2));
    return (
      <label className="flex flex-col gap-1">
        <span className="text-[11px] text-slate-400">{label} ({unit})</span>
        <DraftNumberInput
          value={displayVal}
          step={unit === 'mm' ? 10 : unit === 'cm' ? 1 : 0.05}
          onCommit={(num) => {
            const meters = fromDisplayUnit(num, unit);
            onUpdateNode(
              selectedNode.id,
              (n) => {
                const pos: [number, number, number] = [...n.position];
                pos[axisIdx] = meters;
                return { ...n, position: pos };
              },
              true
            );
          }}
          className="w-full min-h-[38px] rounded-lg bg-[#0D1119] border border-white/10 px-2.5 text-xs font-mono-tabular text-white focus:outline-none focus:border-cyan-400"
        />
      </label>
    );
  };

  const renderRotationInput = (axisIdx: 0 | 1 | 2, label: string) => {
    if (!selectedNode) return null;
    const deg = Math.round((selectedNode.rotation[axisIdx] * 180) / Math.PI);
    return (
      <label className="flex flex-col gap-1">
        <span className="text-[11px] text-slate-400">{label} (°)</span>
        <DraftNumberInput
          value={deg}
          step={5}
          onCommit={(val) => {
            const rad = (val * Math.PI) / 180;
            onUpdateNode(
              selectedNode.id,
              (n) => {
                const rot: [number, number, number] = [...n.rotation];
                rot[axisIdx] = rad;
                return { ...n, rotation: rot };
              },
              true
            );
          }}
          className="w-full min-h-[38px] rounded-lg bg-[#0D1119] border border-white/10 px-2.5 text-xs font-mono-tabular text-white focus:outline-none focus:border-cyan-400"
        />
      </label>
    );
  };

  const topLevelNodes = project.nodes.filter((n) => !n.parentId);
  const childrenOf = (pid: string) => project.nodes.filter((n) => n.parentId === pid);

  return (
    <aside className="fixed left-0 right-0 bottom-0 z-40 max-h-[68vh] rounded-t-3xl bg-[#141923] border-t border-white/15 shadow-2xl flex flex-col lg:left-auto lg:right-3 lg:top-14 lg:bottom-32 lg:w-[340px] lg:max-h-none lg:rounded-2xl lg:border">
      {/* Mobile Grab Handle */}
      <div className="lg:hidden flex justify-center pt-2.5 pb-1">
        <div className="w-10 h-1 rounded-full bg-slate-600" />
      </div>

      {/* Drawer Header & Tabs */}
      <div className="px-3.5 py-2 border-b border-white/10 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
          {(
            [
              { id: 'ai', label: 'AI建模' },
              { id: 'parts', label: '部件树' },
              { id: 'layers', label: '图层' },
              { id: 'inspector', label: '属性' },
              { id: 'export', label: '导出' },
            ] as const
          )
            .filter((t) => t.id !== 'ai' || import.meta.env.VITE_ENABLE_AI !== 'false')
            .map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => onSwitchTab(t.id)}
              className={`min-h-[34px] px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                activeDrawer === t.id
                  ? 'bg-cyan-500 text-slate-950 font-semibold'
                  : 'text-slate-300 hover:bg-white/10'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-white/10 shrink-0"
          aria-label="关闭面板"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Drawer Scrollable Body */}
      <div className="flex-1 overflow-y-auto cad-scroll p-3.5 space-y-4">
        {/* TAB 1: AI PROMPT STUDIO */}
        {activeDrawer === 'ai' && import.meta.env.VITE_ENABLE_AI !== 'false' && (
          <div className="space-y-3.5">
            <div>
              <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-amber-400" />
                <span>自然语言 AI 结构生成</span>
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                描述复杂机械结构、建筑体块或 2D 工程图纸，AI 将生成可拆分的部件树或 2D 草图。
              </p>
            </div>

            <div className="grid grid-cols-3 gap-1.5 bg-[#0D1119] p-1 rounded-xl border border-white/10">
              {(
                [
                  { id: 'auto', label: '自动识别' },
                  { id: '3d', label: '3D 部件树' },
                  { id: '2d', label: '2D 草图' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setAiTargetMode(m.id)}
                  className={`min-h-[34px] rounded-lg text-xs font-medium transition-colors ${
                    aiTargetMode === m.id
                      ? 'bg-[#1E293B] text-cyan-300 border border-cyan-500/40'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <form onSubmit={handleAiSubmit} className="space-y-2.5">
              <textarea
                rows={3}
                value={aiPrompt}
                onChange={(e) => setAiPrompt(e.target.value)}
                placeholder="例如：生成一个带四条腿和双层搁板的工业风工作台，或画一个直径100cm带中心孔的法兰盘..."
                className="w-full rounded-xl bg-[#0D1119] border border-white/12 p-3 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400 resize-none"
              />
              <button
                type="submit"
                disabled={aiLoading || !aiPrompt.trim()}
                className="w-full min-h-[44px] rounded-xl bg-cyan-500 text-slate-950 text-sm font-semibold hover:bg-cyan-400 disabled:opacity-40 transition-colors flex items-center justify-center gap-2"
              >
                <Sparkles className="w-4 h-4" />
                <span>{aiLoading ? '正在解析几何结构...' : '生成并置入画布'}</span>
              </button>
            </form>

            {aiError && (
              <div className="rounded-xl bg-red-500/15 border border-red-500/40 p-3 text-xs text-red-200">
                {aiError}
              </div>
            )}

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-400">工程提示词示例</div>
              <div className="grid grid-cols-1 gap-1.5">
                {AI_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => {
                      setAiPrompt(p.prompt);
                      setAiTargetMode(p.mode);
                    }}
                    className="min-h-[40px] text-left px-3 py-2 rounded-xl bg-[#0D1119] border border-white/10 hover:border-cyan-500/40 transition-colors"
                  >
                    <div className="text-xs font-medium text-cyan-300">{p.label}</div>
                    <div className="text-[11px] text-slate-400 truncate mt-0.5">{p.prompt}</div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: PARTS HIERARCHY & EXPLODE / SPLIT */}
        {activeDrawer === 'parts' && (
          <div className="space-y-3.5">
            <div className="rounded-xl bg-[#0D1119] border border-white/10 p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-200">部件爆炸拆解预览</span>
                <span className="font-mono-tabular text-cyan-300">{Math.round(explodeFactor * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={explodeFactor}
                onChange={(e) => onExplodeChange(parseFloat(e.target.value))}
                className="w-full accent-cyan-400 cursor-pointer"
              />
            </div>

            {selectedNode?.kind === 'group' && (
              <button
                type="button"
                onClick={() => onSplitGroup(selectedNode.id)}
                className="w-full min-h-[44px] rounded-xl bg-amber-500 text-slate-950 text-xs font-semibold flex items-center justify-center gap-2 hover:bg-amber-400 transition-colors"
              >
                <Scissors className="w-4 h-4" />
                <span>一键拆分为独立部件</span>
              </button>
            )}

            <div className="space-y-1">
              {topLevelNodes.length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center">当前场景为空，可从底部添加 2D/3D 图元或使用 AI 生成。</p>
              ) : (
                topLevelNodes.map((node) => {
                  const kids = childrenOf(node.id);
                  return (
                    <div key={node.id} className="space-y-1">
                      <PartRow
                        node={node}
                        selected={selection.nodeId === node.id}
                        depth={0}
                        onSelect={() => onSelectNode(node.id)}
                        onToggleVis={() => onUpdateNode(node.id, (n) => ({ ...n, visible: !n.visible }), true)}
                        onToggleLock={() => onUpdateNode(node.id, (n) => ({ ...n, locked: !n.locked }), true)}
                        onDelete={() => onDeleteNode(node.id)}
                        onSplit={node.kind === 'group' ? () => onSplitGroup(node.id) : undefined}
                      />
                      {kids.map((kid) => (
                        <PartRow
                          key={kid.id}
                          node={kid}
                          selected={selection.nodeId === kid.id}
                          depth={1}
                          onSelect={() => onSelectNode(kid.id)}
                          onToggleVis={() => onUpdateNode(kid.id, (n) => ({ ...n, visible: !n.visible }), true)}
                          onToggleLock={() => onUpdateNode(kid.id, (n) => ({ ...n, locked: !n.locked }), true)}
                          onDelete={() => onDeleteNode(kid.id)}
                        />
                      ))}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* TAB 3: LAYERS */}
        {activeDrawer === 'layers' && (
          <div className="space-y-3.5">
            <div className="flex gap-2">
              <input
                type="text"
                value={newLayerName}
                onChange={(e) => setNewLayerName(e.target.value)}
                placeholder="新图层名称..."
                className="flex-1 min-h-[40px] rounded-xl bg-[#0D1119] border border-white/10 px-3 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
              />
              <button
                type="button"
                onClick={() => {
                  const name = newLayerName.trim() || `图层 ${project.layers.length + 1}`;
                  const col = COLOR_SWATCHES[project.layers.length % COLOR_SWATCHES.length];
                  onAddLayer(name, col);
                  setNewLayerName('');
                }}
                className="min-h-[40px] px-3 rounded-xl bg-cyan-500 text-slate-950 text-xs font-semibold flex items-center gap-1 hover:bg-cyan-400"
              >
                <Plus className="w-4 h-4" />
                <span>新建</span>
              </button>
            </div>

            <div className="space-y-1.5">
              {project.layers.map((layer) => {
                const isActive = layer.id === activeLayerId;
                const count = project.nodes.filter((n) => n.layerId === layer.id).length;
                return (
                  <div
                    key={layer.id}
                    className={`rounded-xl border p-2.5 flex items-center justify-between gap-2 ${
                      isActive
                        ? 'bg-[#1A2232] border-cyan-500/50'
                        : 'bg-[#0D1119] border-white/10'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSetActiveLayer(layer.id)}
                      className="flex items-center gap-2 min-w-0 flex-1 text-left min-h-[36px]"
                    >
                      <span
                        className="w-3 h-3 rounded-sm shrink-0"
                        style={{ backgroundColor: layer.color }}
                      />
                      <span className="text-xs font-medium text-white truncate">{layer.name}</span>
                      <span className="text-[11px] font-mono-tabular text-slate-500 shrink-0">
                        {count}
                      </span>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      {selectedNode && (
                        <button
                          type="button"
                          onClick={() => onAssignSelectionToLayer(layer.id)}
                          className="min-h-[34px] px-2 rounded-lg bg-white/5 text-[11px] text-cyan-300 hover:bg-white/10 whitespace-nowrap"
                        >
                          移入
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onUpdateLayer(layer.id, { visible: !layer.visible })}
                        className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-slate-300 hover:bg-white/10"
                        aria-label="图层显隐"
                      >
                        {layer.visible ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5 text-slate-500" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => onUpdateLayer(layer.id, { locked: !layer.locked })}
                        className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-slate-300 hover:bg-white/10"
                        aria-label="图层锁定"
                      >
                        {layer.locked ? <Lock className="w-3.5 h-3.5 text-amber-400" /> : <Unlock className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* TAB 4: INSPECTOR / MIRROR / MEASUREMENTS */}
        {activeDrawer === 'inspector' && (
          <div className="space-y-4">
            {/* Polygon sides setting for 2D polygon tool */}
            <div className="rounded-xl bg-[#0D1119] border border-white/10 p-3 flex items-center justify-between gap-3">
              <span className="text-xs text-slate-300">正多边形边数设置</span>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={3}
                  max={24}
                  value={polygonSides}
                  onChange={(e) => onChangePolygonSides(Math.max(3, Math.min(24, Number(e.target.value) || 6)))}
                  className="w-16 min-h-[34px] rounded-lg bg-[#141923] border border-white/10 px-2 text-xs font-mono-tabular text-white text-center"
                />
              </div>
            </div>

            {selectedNode ? (
              <div className="space-y-3.5">
                <div>
                  <span className="text-[11px] text-slate-400">部件名称</span>
                  <input
                    type="text"
                    value={selectedNode.name}
                    onChange={(e) =>
                      onUpdateNode(selectedNode.id, (n) => ({ ...n, name: e.target.value }), false)
                    }
                    className="mt-1 w-full min-h-[38px] rounded-lg bg-[#0D1119] border border-white/10 px-3 text-xs text-white focus:outline-none focus:border-cyan-400"
                  />
                </div>

                {/* Sub-element info readout */}
                {selection.subInfo && (
                  <div className="rounded-xl bg-cyan-500/10 border border-cyan-500/30 p-3 space-y-1 text-xs">
                    <div className="font-semibold text-cyan-300">{selection.subInfo.label}</div>
                    {typeof selection.subInfo.length === 'number' && (
                      <div className="font-mono-tabular text-slate-200">
                        长度: {formatLength(selection.subInfo.length, unit)}
                      </div>
                    )}
                    {typeof selection.subInfo.area === 'number' && (
                      <div className="font-mono-tabular text-slate-200">
                        面积: {formatArea(selection.subInfo.area, unit)}
                      </div>
                    )}
                    {selection.subInfo.normal && (
                      <div className="font-mono-tabular text-slate-400 text-[11px]">
                        法向: ({selection.subInfo.normal.map((v) => v.toFixed(2)).join(', ')})
                      </div>
                    )}
                  </div>
                )}

                {/* Convert 2D closed sketch to 3D Extrude */}
                {selectedNode.kind === 'sketch' && selectedNode.closed && (
                  <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 space-y-2">
                    <div className="text-xs font-medium text-amber-300">2D 闭合草图转 3D 挤出实体</div>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min="0"
                        step="0.05"
                        value={extrudeInput}
                        onChange={(e) => setExtrudeInput(e.target.value)}
                        className="w-24 min-h-[38px] rounded-lg bg-[#0D1119] border border-white/10 px-2.5 text-xs font-mono-tabular text-white"
                      />
                      <span className="text-xs text-slate-400">m</span>
                      <button
                        type="button"
                        onClick={() => {
                          const parsed = parseFloat(extrudeInput);
                          const depth = Number.isFinite(parsed) ? Math.max(0, parsed) : 0.5;
                          onExtrudeSketch(selectedNode.id, depth);
                        }}
                        className="flex-1 min-h-[38px] rounded-lg bg-amber-500 text-slate-950 text-xs font-semibold hover:bg-amber-400"
                      >
                        挤出生成 3D
                      </button>
                    </div>
                  </div>
                )}

                {/* Quick Offset Card for Selected Sketch */}
                {selectedNode.kind === 'sketch' && (
                  <div className="rounded-xl bg-cyan-500/10 border border-cyan-500/30 p-3 space-y-2">
                    <div className="text-xs font-medium text-cyan-300 flex items-center gap-1.5">
                      <Copy className="w-3.5 h-3.5" />
                      <span>草图偏移 (Offset)</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min="0.001"
                        step="any"
                        value={offsetDistInput}
                        onChange={(e) => setOffsetDistInput(e.target.value)}
                        className="w-20 min-h-[36px] rounded-lg bg-[#0D1119] border border-white/10 px-2 text-xs font-mono-tabular text-white"
                      />
                      <span className="text-[11px] text-slate-400 shrink-0">{unit}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const raw = Math.abs(parseFloat(offsetDistInput) || 0);
                          if (raw > 0) onOffsetSketch(selectedNode.id, -fromDisplayUnit(raw, unit));
                        }}
                        className="flex-1 min-h-[36px] rounded-lg bg-[#141923] border border-cyan-500/40 text-cyan-300 text-xs font-medium hover:bg-cyan-500/20"
                      >
                        内缩
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const raw = Math.abs(parseFloat(offsetDistInput) || 0);
                          if (raw > 0) onOffsetSketch(selectedNode.id, fromDisplayUnit(raw, unit));
                        }}
                        className="flex-1 min-h-[36px] rounded-lg bg-cyan-500 text-slate-950 text-xs font-semibold hover:bg-cyan-400"
                      >
                        外扩
                      </button>
                    </div>
                  </div>
                )}

                {/* Geometry Dimensions & Parametric Size Editor */}
                <div className="rounded-xl bg-[#0D1119] border border-white/10 p-3 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-cyan-300">几何尺寸参数</span>
                    <span className="text-[10px] text-slate-500 font-mono-tabular">
                      {selectedNode.kind === 'primitive' ? selectedNode.shape?.toUpperCase() : selectedNode.kind.toUpperCase()}
                    </span>
                  </div>

                  {selectedNode.kind === 'primitive' && (selectedNode.shape === 'box' || !selectedNode.shape) && (
                    <div className="space-y-2">
                      {renderLengthSliderField('宽度 W', selectedNode.params?.width ?? 1.0, 0.02, 4.0, (m, c) =>
                        updateParam({ width: m }, c)
                      )}
                      {renderLengthSliderField('高度 H', selectedNode.params?.height ?? 1.0, 0.02, 4.0, (m, c) =>
                        updateParam({ height: m }, c)
                      )}
                      {renderLengthSliderField('深度 D', selectedNode.params?.depth ?? 1.0, 0.02, 4.0, (m, c) =>
                        updateParam({ depth: m }, c)
                      )}
                    </div>
                  )}

                  {selectedNode.kind === 'primitive' && selectedNode.shape === 'sphere' && (
                    <div className="space-y-2">
                      {renderLengthSliderField('球体半径 R', selectedNode.params?.radiusTop ?? 0.5, 0.02, 3.0, (m, c) =>
                        updateParam({ radiusTop: m, radiusBottom: m }, c)
                      )}
                      <div className="text-[11px] font-mono-tabular text-slate-400 flex justify-between">
                        <span>球体直径 (2R)</span>
                        <span className="text-slate-200">
                          {formatLength((selectedNode.params?.radiusTop ?? 0.5) * 2, unit)}
                        </span>
                      </div>
                      {renderIntSliderField('细分段数', selectedNode.params?.radialSegments ?? 28, 8, 64, (v, c) =>
                        updateParam({ radialSegments: v }, c)
                      )}
                    </div>
                  )}

                  {selectedNode.kind === 'primitive' && selectedNode.shape === 'cylinder' && (
                    <div className="space-y-2">
                      {renderLengthSliderField('顶面半径 R1', selectedNode.params?.radiusTop ?? 0.4, 0.01, 3.0, (m, c) =>
                        updateParam({ radiusTop: m }, c)
                      )}
                      {renderLengthSliderField('底面半径 R2', selectedNode.params?.radiusBottom ?? 0.4, 0.01, 3.0, (m, c) =>
                        updateParam({ radiusBottom: m }, c)
                      )}
                      {renderLengthSliderField('圆柱高度 H', selectedNode.params?.height ?? 1.0, 0.02, 4.0, (m, c) =>
                        updateParam({ height: m }, c)
                      )}
                      {renderIntSliderField('圆周分段数', selectedNode.params?.radialSegments ?? 28, 8, 64, (v, c) =>
                        updateParam({ radialSegments: v }, c)
                      )}
                    </div>
                  )}

                  {selectedNode.kind === 'primitive' && selectedNode.shape === 'cone' && (
                    <div className="space-y-2">
                      {renderLengthSliderField('底面半径 R', selectedNode.params?.radiusBottom ?? 0.5, 0.02, 3.0, (m, c) =>
                        updateParam({ radiusBottom: m }, c)
                      )}
                      {renderLengthSliderField('圆锥高度 H', selectedNode.params?.height ?? 1.0, 0.02, 4.0, (m, c) =>
                        updateParam({ height: m }, c)
                      )}
                      {renderIntSliderField('圆周分段数', selectedNode.params?.radialSegments ?? 28, 8, 64, (v, c) =>
                        updateParam({ radialSegments: v }, c)
                      )}
                    </div>
                  )}

                  {selectedNode.kind === 'primitive' && selectedNode.shape === 'torus' && (
                    <div className="space-y-2">
                      {renderLengthSliderField('主环半径 R', selectedNode.params?.radiusTop ?? 0.45, 0.05, 3.0, (m, c) =>
                        updateParam({ radiusTop: m }, c)
                      )}
                      {renderLengthSliderField('管截半径 r', selectedNode.params?.tubeRadius ?? 0.14, 0.01, 1.0, (m, c) =>
                        updateParam({ tubeRadius: m }, c)
                      )}
                      {renderIntSliderField('环向分段数', selectedNode.params?.radialSegments ?? 36, 10, 64, (v, c) =>
                        updateParam({ radialSegments: v }, c)
                      )}
                    </div>
                  )}

                  {selectedNode.kind === 'primitive' && selectedNode.shape === 'prism' && (
                    <div className="space-y-2">
                      {renderLengthSliderField('外接半径 R', selectedNode.params?.radiusTop ?? 0.5, 0.02, 3.0, (m, c) =>
                        updateParam({ radiusTop: m, radiusBottom: m }, c)
                      )}
                      {renderLengthSliderField('棱柱高度 H', selectedNode.params?.height ?? 1.0, 0.02, 4.0, (m, c) =>
                        updateParam({ height: m }, c)
                      )}
                      {renderIntSliderField('棱柱边数', selectedNode.params?.sides ?? 6, 3, 24, (v, c) =>
                        updateParam({ sides: v }, c)
                      )}
                    </div>
                  )}

                  {selectedNode.kind === 'extrude' && (
                    <div className="space-y-2">
                      {renderLengthSliderField('挤出厚度 H', selectedNode.extrudeDepth ?? 0.5, 0, 4.0, (m, c) =>
                        onUpdateNode(selectedNode.id, (n) => ({ ...n, extrudeDepth: m }), c)
                      )}
                      {(selectedNode.extrudeDepth ?? 0.5) <= 1e-6 && (
                        <p className="text-[11px] text-amber-300/90 leading-relaxed">
                          当前为 0mm 零厚度平面（双面可见），调高厚度或使用「推拉」即可恢复实体。
                        </p>
                      )}
                      <label className="flex items-center justify-between pt-1 text-xs text-slate-300 cursor-pointer">
                        <span>启用边缘倒角</span>
                        <input
                          type="checkbox"
                          checked={Boolean(selectedNode.bevel)}
                          onChange={(e) =>
                            onUpdateNode(selectedNode.id, (n) => ({ ...n, bevel: e.target.checked }), true)
                          }
                          className="accent-cyan-400 w-4 h-4"
                        />
                      </label>
                    </div>
                  )}

                  {selectedNode.kind === 'tube' && (
                    <div className="space-y-2">
                      {renderLengthSliderField('管道半径 r', selectedNode.tubeRadius ?? 0.05, 0.01, 0.6, (m, c) =>
                        onUpdateNode(selectedNode.id, (n) => ({ ...n, tubeRadius: m }), c)
                      )}
                    </div>
                  )}

                  {selectedNode.kind === 'lathe' && (
                    <div className="space-y-2">
                      {renderIntSliderField('旋转分段数', selectedNode.params?.radialSegments ?? 28, 8, 64, (v, c) =>
                        updateParam({ radialSegments: v }, c)
                      )}
                    </div>
                  )}

                  {(selectedNode.kind === 'custom_mesh' || selectedNode.kind === 'group' || selectedNode.kind === 'sketch') && (
                    <p className="text-[11px] text-slate-400">
                      {selectedNode.kind === 'group'
                        ? '装配体组：可缩放整体比例，或在「部件树」拆分为独立部件后单独调节尺寸。'
                        : selectedNode.kind === 'sketch'
                          ? '2D 草图可通过下方缩放比例调整尺寸，或点击「挤出生成 3D」转为三维实体。'
                          : '复合/布尔实体可通过下方「XYZ 缩放比例」自由放大或缩小。'}
                    </p>
                  )}

                  {/* Universal Scale X / Y / Z */}
                  <div className="pt-2 border-t border-white/10 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-slate-300">XYZ 缩放比例</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setUniformScale((u) => !u)}
                          className={`min-h-[26px] px-2 rounded-md text-[10px] font-medium flex items-center gap-1 border transition-colors ${
                            uniformScale
                              ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                              : 'bg-[#141923] border-white/10 text-slate-400'
                          }`}
                        >
                          {uniformScale ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                          <span>等比</span>
                        </button>
                        {(Math.abs(selectedNode.scale[0] - 1) > 0.001 ||
                          Math.abs(selectedNode.scale[1] - 1) > 0.001 ||
                          Math.abs(selectedNode.scale[2] - 1) > 0.001) && (
                          <button
                            type="button"
                            onClick={() =>
                              onUpdateNode(selectedNode.id, (n) => ({ ...n, scale: [1, 1, 1] }), true)
                            }
                            className="min-h-[26px] px-2 rounded-md bg-[#141923] border border-white/10 text-[10px] text-slate-300 hover:text-white flex items-center gap-1"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>重置</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {uniformScale && (
                      <input
                        type="range"
                        min={0.1}
                        max={4}
                        step={0.05}
                        value={Math.abs(selectedNode.scale[0])}
                        onChange={(e) => {
                          const mag = Math.max(0.05, parseFloat(e.target.value) || 1);
                          onUpdateNode(
                            selectedNode.id,
                            (n) => ({
                              ...n,
                              scale: [
                                n.scale[0] < 0 ? -mag : mag,
                                n.scale[1] < 0 ? -mag : mag,
                                n.scale[2] < 0 ? -mag : mag,
                              ],
                            }),
                            false
                          );
                        }}
                        className="w-full accent-cyan-400 cursor-pointer"
                      />
                    )}

                    <div className="grid grid-cols-3 gap-2">
                      {(['X', 'Y', 'Z'] as const).map((axisLabel, idx) => (
                        <label key={axisLabel} className="flex flex-col gap-1">
                          <span className="text-[10px] text-slate-400">比例 {axisLabel}</span>
                          <DraftNumberInput
                            value={Number(selectedNode.scale[idx].toFixed(2))}
                            step={0.1}
                            onCommit={(val) => {
                              const nextVal = Math.abs(val) < 0.02 ? (val < 0 ? -0.02 : 0.02) : val;
                              onUpdateNode(
                                selectedNode.id,
                                (n) => {
                                  if (uniformScale) {
                                    const mag = Math.abs(nextVal);
                                    return {
                                      ...n,
                                      scale: [
                                        n.scale[0] < 0 ? -mag : mag,
                                        n.scale[1] < 0 ? -mag : mag,
                                        n.scale[2] < 0 ? -mag : mag,
                                      ],
                                    };
                                  }
                                  const sc: [number, number, number] = [...n.scale];
                                  sc[idx] = nextVal;
                                  return { ...n, scale: sc };
                                },
                                true
                              );
                            }}
                            className="w-full min-h-[34px] rounded-lg bg-[#141923] border border-white/10 px-2 text-xs font-mono-tabular text-white focus:outline-none focus:border-cyan-400"
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Position */}
                <div className="grid grid-cols-3 gap-2">
                  {renderPositionInput(0, 'X')}
                  {renderPositionInput(1, 'Y')}
                  {renderPositionInput(2, 'Z')}
                </div>

                {/* Rotation */}
                <div className="grid grid-cols-3 gap-2">
                  {renderRotationInput(0, '旋转 X')}
                  {renderRotationInput(1, '旋转 Y')}
                  {renderRotationInput(2, '旋转 Z')}
                </div>

                {/* Follow Me (Sweep Profile Along Path) Panel */}
                {profileCandidates.length > 0 && (
                  <div className="rounded-xl bg-[#0D1119] border border-cyan-500/30 p-3 space-y-2.5">
                    <div className="text-xs font-semibold text-cyan-300 flex items-center gap-1.5">
                      <Route className="w-3.5 h-3.5" />
                      <span>路径跟随扫掠</span>
                    </div>
                    <label className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="text-slate-400 shrink-0">截面轮廓</span>
                      <select
                        value={fmProfileId}
                        onChange={(e) => setFmProfileId(e.target.value)}
                        className="max-w-[165px] min-h-[32px] rounded-md bg-[#141923] border border-white/12 px-2 text-[11px] text-white"
                      >
                        {profileCandidates.map((cand) => (
                          <option key={cand.id} value={cand.id}>
                            {cand.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="text-slate-400 shrink-0">引导路径</span>
                      <select
                        value={fmPathId}
                        onChange={(e) => setFmPathId(e.target.value)}
                        className="max-w-[165px] min-h-[32px] rounded-md bg-[#141923] border border-white/12 px-2 text-[11px] text-white"
                      >
                        {pathCandidates.length === 0 ? (
                          <option value="">需先绘制另一条路径</option>
                        ) : (
                          pathCandidates.map((cand) => (
                            <option key={cand.id} value={cand.id}>
                              {cand.name}
                            </option>
                          ))
                        )}
                      </select>
                    </label>
                    <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer">
                      <span>平滑法线着色</span>
                      <input
                        type="checkbox"
                        checked={fmSmooth}
                        onChange={(e) => setFmSmooth(e.target.checked)}
                        className="accent-cyan-400 w-4 h-4"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={!fmProfileId || !fmPathId}
                      onClick={() => onFollowMe(fmProfileId, fmPathId, fmSmooth)}
                      className="w-full min-h-[38px] rounded-lg bg-cyan-500 text-slate-950 text-xs font-semibold hover:bg-cyan-400 disabled:opacity-40"
                    >
                      生成扫掠实体
                    </button>
                  </div>
                )}

                {/* Solid Boolean Tools (CSG Subtract / Union / Intersect + Live Translucent Preview) */}
                {(isSolidMeshNode(selectedNode) || booleanPreview.enabled) && (
                  <div className="rounded-xl bg-[#0D1119] border border-amber-500/30 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-amber-300 flex items-center gap-1.5">
                        <Combine className="w-3.5 h-3.5" />
                        <span>实体布尔工具</span>
                      </span>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={booleanPreview.enabled}
                        disabled={!booleanPreview.enabled && (!isSolidMeshNode(selectedNode) || !selectedToolId)}
                        onClick={() => {
                          if (booleanPreview.enabled) {
                            onChangeBooleanPreview((p) => ({ ...p, enabled: false }));
                          } else if (isSolidMeshNode(selectedNode) && selectedToolId) {
                            onChangeBooleanPreview({
                              enabled: true,
                              targetId: selectedNode.id,
                              toolId: selectedToolId,
                              op: previewOp,
                              keepTool: keepToolSolid,
                            });
                          }
                        }}
                        className="flex items-center gap-2 min-h-[30px] px-2 rounded-lg bg-[#141923] border border-white/10 disabled:opacity-40 transition-colors"
                      >
                        <span className="text-[11px] text-slate-300 whitespace-nowrap">实时预览</span>
                        <span
                          className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                            booleanPreview.enabled ? 'bg-amber-500' : 'bg-slate-600'
                          }`}
                        >
                          <span
                            className={`inline-block h-3 w-3 transform rounded-full bg-slate-950 transition-transform ${
                              booleanPreview.enabled ? 'translate-x-3.5' : 'translate-x-0.5'
                            }`}
                          />
                        </span>
                      </button>
                    </div>

                    {booleanPreview.enabled ? (
                      (() => {
                        const targetObj = project.nodes.find((n) => n.id === booleanPreview.targetId);
                        const toolObj = project.nodes.find((n) => n.id === booleanPreview.toolId);
                        const previewCandidates = project.nodes.filter(
                          (n) => n.id !== booleanPreview.targetId && n.visible && isSolidMeshNode(n)
                        );
                        return (
                          <div className="space-y-2.5">
                            <div className="rounded-lg bg-[#141923] border border-white/10 p-2 text-[11px] space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-slate-400">目标主体 A</span>
                                <span className="text-cyan-300 font-medium truncate">
                                  {targetObj?.name ?? '未知'}
                                </span>
                              </div>
                              <label className="flex items-center justify-between gap-2">
                                <span className="text-slate-400 shrink-0">工具实体 B</span>
                                <select
                                  value={booleanPreview.toolId}
                                  onChange={(e) => {
                                    const nextTool = e.target.value;
                                    setSelectedToolId(nextTool);
                                    onChangeBooleanPreview((p) => ({ ...p, toolId: nextTool }));
                                  }}
                                  className="max-w-[155px] min-h-[30px] rounded-md bg-[#0D1119] border border-white/12 px-2 text-[11px] text-white focus:outline-none focus:border-amber-400"
                                >
                                  {previewCandidates.map((cand) => (
                                    <option key={cand.id} value={cand.id}>
                                      {cand.name}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            </div>

                            <div className="grid grid-cols-2 gap-1 bg-[#141923] p-1 rounded-lg border border-white/10">
                              {(
                                [
                                  { id: 'subtract', label: '差集开孔' },
                                  { id: 'union', label: '并集合并' },
                                  { id: 'intersect', label: '交集提取' },
                                  { id: 'split', label: '拆分' },
                                ] as const
                              ).map((mode) => (
                                <button
                                  key={mode.id}
                                  type="button"
                                  onClick={() => {
                                    setPreviewOp(mode.id);
                                    onChangeBooleanPreview((p) => ({ ...p, op: mode.id }));
                                  }}
                                  className={`min-h-[36px] rounded-md text-[11px] font-medium transition-colors ${
                                    booleanPreview.op === mode.id
                                      ? 'bg-amber-500 text-slate-950 font-semibold'
                                      : 'text-slate-300 hover:bg-white/5'
                                  }`}
                                >
                                  {mode.label}
                                </button>
                              ))}
                            </div>

                            <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={booleanPreview.keepTool}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setKeepToolSolid(checked);
                                  onChangeBooleanPreview((p) => ({ ...p, keepTool: checked }));
                                }}
                                className="accent-amber-400 w-4 h-4"
                              />
                              <span>确认后保留工具实体 B（{toolObj?.name ?? ''}）</span>
                            </label>

                            <div
                              className={`rounded-lg px-2.5 py-2 text-[11px] border ${
                                booleanPreviewValid
                                  ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
                                  : 'bg-red-500/10 border-red-500/30 text-red-200'
                              }`}
                            >
                              {booleanPreviewValid
                                ? booleanPreview.op === 'split'
                                  ? '视口已按不同颜色预览拆分后的独立实体（青：主体余部、琥珀：相交部分、洋红：工具余部），确认后可分别拖动。'
                                  : '视口已半透明叠加预期结果（原模型未修改），可直接拖动调整位置后确认。'
                                : booleanPreview.op === 'split'
                                  ? '当前两实体未产生有效相交区域（或无法拆出多个部分），请调整位置后重试。'
                                  : '当前两实体未产生有效相交区域，请移动使其重叠或切换工具体。'}
                            </div>

                            <div className="grid grid-cols-2 gap-2">
                              <button
                                type="button"
                                disabled={!booleanPreviewValid}
                                onClick={() =>
                                  onBooleanOp(
                                    booleanPreview.targetId,
                                    booleanPreview.toolId,
                                    booleanPreview.op,
                                    booleanPreview.keepTool
                                  )
                                }
                                className="min-h-[42px] rounded-lg bg-amber-500 text-slate-950 text-xs font-semibold hover:bg-amber-400 disabled:opacity-40 transition-colors"
                              >
                                确认应用
                              </button>
                              <button
                                type="button"
                                onClick={() => onChangeBooleanPreview((p) => ({ ...p, enabled: false }))}
                                className="min-h-[42px] rounded-lg bg-[#1C2433] border border-white/10 text-slate-300 text-xs font-medium hover:text-white transition-colors"
                              >
                                退出预览
                              </button>
                            </div>
                          </div>
                        );
                      })()
                    ) : (
                      <>
                        <p className="text-[11px] text-slate-400 leading-relaxed">
                          将球体、圆柱、立方体或推拉体与目标重叠，开启右上角「实时预览」可先查看半透明效果再确认。
                        </p>

                        {solidCandidates.length > 0 ? (
                          <>
                            <div className="space-y-1.5">
                              <div className="text-[11px] text-slate-400">
                                目标主体 A：<span className="text-cyan-300 font-medium">{selectedNode.name}</span>
                              </div>
                              <label className="flex flex-col gap-1">
                                <span className="text-[11px] text-slate-400">工具实体 B（默认按距离最近优先）</span>
                                <select
                                  value={selectedToolId}
                                  onChange={(e) => setSelectedToolId(e.target.value)}
                                  className="w-full min-h-[38px] rounded-lg bg-[#141923] border border-white/12 px-2.5 text-xs text-white focus:outline-none focus:border-amber-400"
                                >
                                  {solidCandidates.map((cand) => (
                                    <option key={cand.id} value={cand.id}>
                                      {cand.name}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer pt-0.5">
                                <input
                                  type="checkbox"
                                  checked={keepToolSolid}
                                  onChange={(e) => setKeepToolSolid(e.target.checked)}
                                  className="accent-amber-400 w-4 h-4"
                                />
                                <span>运算后保留工具实体 B</span>
                              </label>
                            </div>

                            <div className="grid grid-cols-2 gap-1.5">
                              <button
                                type="button"
                                disabled={!selectedToolId}
                                onClick={() => {
                                  setPreviewOp('subtract');
                                  if (selectedToolId) {
                                    onBooleanOp(selectedNode.id, selectedToolId, 'subtract', keepToolSolid);
                                  }
                                }}
                                className="min-h-[42px] rounded-lg bg-amber-500 text-slate-950 text-xs font-semibold hover:bg-amber-400 disabled:opacity-40 transition-colors px-1.5"
                              >
                                差集开孔
                              </button>
                              <button
                                type="button"
                                disabled={!selectedToolId}
                                onClick={() => {
                                  setPreviewOp('union');
                                  if (selectedToolId) {
                                    onBooleanOp(selectedNode.id, selectedToolId, 'union', keepToolSolid);
                                  }
                                }}
                                className="min-h-[42px] rounded-lg bg-[#1C2433] border border-white/10 text-slate-100 text-xs font-medium hover:border-cyan-400 disabled:opacity-40 transition-colors px-1.5"
                              >
                                并集合并
                              </button>
                              <button
                                type="button"
                                disabled={!selectedToolId}
                                onClick={() => {
                                  setPreviewOp('intersect');
                                  if (selectedToolId) {
                                    onBooleanOp(selectedNode.id, selectedToolId, 'intersect', keepToolSolid);
                                  }
                                }}
                                className="min-h-[42px] rounded-lg bg-[#1C2433] border border-white/10 text-slate-100 text-xs font-medium hover:border-emerald-400 disabled:opacity-40 transition-colors px-1.5"
                              >
                                交集提取
                              </button>
                              <button
                                type="button"
                                disabled={!selectedToolId}
                                onClick={() => {
                                  setPreviewOp('split');
                                  if (selectedToolId) {
                                    onBooleanOp(selectedNode.id, selectedToolId, 'split', keepToolSolid);
                                  }
                                }}
                                className="min-h-[42px] rounded-lg bg-[#1C2433] border border-white/10 text-slate-100 text-xs font-medium hover:border-fuchsia-400 disabled:opacity-40 transition-colors px-1.5"
                              >
                                拆分
                              </button>
                            </div>
                          </>
                        ) : (
                          <div className="text-[11px] text-slate-500 bg-[#141923] rounded-lg p-2.5 border border-white/5">
                            当前没有其他可见的 3D 实体可供运算，请先从底部「3D体块」添加一个圆柱或球体并与当前物体相交。
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* Mirror Actions */}
                <div className="space-y-1.5">
                  <div className="text-[11px] text-slate-400">对称镜像复制</div>
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      onClick={() => onMirrorNode(selectedNode.id, 'x')}
                      className="min-h-[38px] rounded-lg bg-[#0D1119] border border-white/10 text-xs text-slate-200 hover:border-cyan-400 flex items-center justify-center gap-1"
                    >
                      <FlipHorizontal2 className="w-3.5 h-3.5 text-red-400" />
                      <span>X 镜像</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onMirrorNode(selectedNode.id, 'y')}
                      className="min-h-[38px] rounded-lg bg-[#0D1119] border border-white/10 text-xs text-slate-200 hover:border-cyan-400 flex items-center justify-center gap-1"
                    >
                      <FlipVertical2 className="w-3.5 h-3.5 text-emerald-400" />
                      <span>Y 镜像</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onMirrorNode(selectedNode.id, 'z')}
                      className="min-h-[38px] rounded-lg bg-[#0D1119] border border-white/10 text-xs text-slate-200 hover:border-cyan-400 flex items-center justify-center gap-1"
                    >
                      <FlipHorizontal2 className="w-3.5 h-3.5 text-blue-400" />
                      <span>Z 镜像</span>
                    </button>
                  </div>
                </div>

                {/* Color & PBR Material */}
                <div className="space-y-2">
                  <div className="text-[11px] text-slate-400">工程配色与材质</div>
                  <div className="flex flex-wrap gap-1.5">
                    {COLOR_SWATCHES.map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => onUpdateNode(selectedNode.id, (n) => ({ ...n, color: c }), true)}
                        className={`w-7 h-7 rounded-lg border transition-transform ${
                          selectedNode.color.toUpperCase() === c
                            ? 'border-white scale-110'
                            : 'border-white/20'
                        }`}
                        style={{ backgroundColor: c }}
                        aria-label={`颜色 ${c}`}
                      />
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <label className="text-[11px] text-slate-400 space-y-1">
                      <div className="flex justify-between">
                        <span>粗糙度</span>
                        <span className="font-mono-tabular text-slate-200">{selectedNode.roughness.toFixed(2)}</span>
                      </div>
                      <input
                        type="range"
                        min={0.05}
                        max={1}
                        step={0.05}
                        value={selectedNode.roughness}
                        onChange={(e) =>
                          onUpdateNode(selectedNode.id, (n) => ({ ...n, roughness: parseFloat(e.target.value) }), false)
                        }
                        className="w-full accent-cyan-400"
                      />
                    </label>
                    <label className="text-[11px] text-slate-400 space-y-1">
                      <div className="flex justify-between">
                        <span>金属度</span>
                        <span className="font-mono-tabular text-slate-200">{selectedNode.metalness.toFixed(2)}</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={selectedNode.metalness}
                        onChange={(e) =>
                          onUpdateNode(selectedNode.id, (n) => ({ ...n, metalness: parseFloat(e.target.value) }), false)
                        }
                        className="w-full accent-cyan-400"
                      />
                    </label>
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-xs text-slate-400 text-center py-3">请在画布点选对象、面、边或三角面查看属性。</p>
            )}

            {/* Measurements List */}
            <div className="pt-2 border-t border-white/10 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
                  <Ruler className="w-3.5 h-3.5 text-amber-400" />
                  <span>尺寸测量记录 ({project.measurements.length})</span>
                </span>
                {project.measurements.length > 0 && (
                  <button
                    type="button"
                    onClick={onClearMeasurements}
                    className="text-[11px] text-slate-400 hover:text-red-400"
                  >
                    全部清空
                  </button>
                )}
              </div>
              {project.measurements.map((m, idx) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between rounded-lg bg-[#0D1119] border border-white/10 px-2.5 py-1.5 text-xs"
                >
                  <span className="text-slate-400">测距 #{idx + 1}</span>
                  <span className="font-mono-tabular text-amber-300 font-medium">
                    {formatLength(m.distanceMeters, unit)}
                  </span>
                  <button
                    type="button"
                    onClick={() => onDeleteMeasurement(m.id)}
                    className="min-h-[30px] min-w-[30px] flex items-center justify-center text-slate-500 hover:text-red-400"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>

            {/* Tape Measure Guides List */}
            <div className="pt-2 border-t border-white/10 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
                  <DraftingCompass className="w-3.5 h-3.5 text-cyan-400" />
                  <span>卷尺参考线 ({(project.guides ?? []).length})</span>
                </span>
                {(project.guides ?? []).length > 0 && (
                  <button
                    type="button"
                    onClick={onClearGuides}
                    className="text-[11px] text-slate-400 hover:text-red-400"
                  >
                    全部清空
                  </button>
                )}
              </div>
              {(project.guides ?? []).map((g, idx) => (
                <div
                  key={g.id}
                  className="flex items-center justify-between rounded-lg bg-[#0D1119] border border-white/10 px-2.5 py-1.5 text-xs"
                >
                  <span className="text-slate-400">
                    {g.kind === 'parallel' ? `平行线 #${idx + 1}` : `卷尺段 #${idx + 1}`}
                  </span>
                  <span className="font-mono-tabular text-cyan-300 font-medium">
                    {formatLength(g.distanceMeters, unit)}
                  </span>
                  <button
                    type="button"
                    onClick={() => onDeleteGuide(g.id)}
                    className="min-h-[30px] min-w-[30px] flex items-center justify-center text-slate-500 hover:text-red-400"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 5: PROJECTS & EXPORT */}
        {activeDrawer === 'export' && (
          <div className="space-y-4">
            {/* Export 3D / 2D Formats */}
            <div className="space-y-2">
              <div className="text-xs font-semibold text-white">工业与矢量导出</div>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={onExportGLB}
                  className="min-h-[44px] rounded-xl bg-cyan-500 text-slate-950 text-xs font-semibold hover:bg-cyan-400 flex items-center justify-center gap-1"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>GLB</span>
                </button>
                <button
                  type="button"
                  onClick={onExportOBJ}
                  className="min-h-[44px] rounded-xl bg-[#1E293B] border border-white/10 text-white text-xs font-medium hover:bg-slate-700 flex items-center justify-center gap-1"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>OBJ</span>
                </button>
                <button
                  type="button"
                  onClick={onExportSTL}
                  className="min-h-[44px] rounded-xl bg-[#1E293B] border border-white/10 text-white text-xs font-medium hover:bg-slate-700 flex items-center justify-center gap-1"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>STL</span>
                </button>
              </div>

              <div className="rounded-xl bg-[#0D1119] border border-white/10 p-2.5 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-300">2D / 正交投影矢量 SVG</span>
                  <select
                    value={svgView}
                    onChange={(e) => setSvgView(e.target.value as 'top' | 'front' | 'right' | 'iso')}
                    className="rounded-lg bg-[#161B26] border border-white/10 px-2 py-1 text-xs text-cyan-300"
                  >
                    <option value="top">俯视图 (Top)</option>
                    <option value="front">正视图 (Front)</option>
                    <option value="right">右视图 (Right)</option>
                    <option value="iso">等轴测 (Iso)</option>
                  </select>
                </div>
                <button
                  type="button"
                  onClick={() => onExportSVG(svgView)}
                  className="w-full min-h-[40px] rounded-lg bg-[#1B2230] border border-cyan-500/30 text-cyan-300 text-xs font-medium hover:bg-[#232D40] flex items-center justify-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>导出矢量图纸 (.svg)</span>
                </button>
              </div>
            </div>

            {/* Project Name & Local Offline Library */}
            <div className="pt-2 border-t border-white/10 space-y-2.5">
              <div className="text-xs font-semibold text-white">离线工程库 (IndexedDB 自动保存)</div>
              <input
                type="text"
                value={project.name}
                onChange={(e) => onRenameProject(e.target.value)}
                className="w-full min-h-[38px] rounded-lg bg-[#0D1119] border border-white/10 px-3 text-xs text-white"
              />
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={onCreateBlankProject}
                  className="min-h-[40px] rounded-xl bg-[#1E293B] text-slate-200 text-xs font-medium hover:bg-slate-700"
                >
                  + 新建空白工程
                </button>
                <button
                  type="button"
                  onClick={onCreateStarterProject}
                  className="min-h-[40px] rounded-xl bg-[#1E293B] text-slate-200 text-xs font-medium hover:bg-slate-700"
                >
                  + 载入示例装配体
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={onExportJSON}
                  className="min-h-[38px] rounded-xl bg-[#0D1119] border border-white/10 text-slate-300 text-xs flex items-center justify-center gap-1.5 hover:border-white/25"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>备份 JSON</span>
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="min-h-[38px] rounded-xl bg-[#0D1119] border border-white/10 text-slate-300 text-xs flex items-center justify-center gap-1.5 hover:border-white/25"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>导入模型/工程</span>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,.glb,.gltf,.obj,.stl,application/json,model/gltf-binary,model/gltf+json,model/stl"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onImportFile(f);
                    e.target.value = '';
                  }}
                />
              </div>
              <div className="text-[11px] text-slate-500">
                支持导入 GLB、GLTF、OBJ、STL 模型及 JSON 工程文件
              </div>

              <div className="space-y-1.5 max-h-44 overflow-y-auto cad-scroll">
                {projectsList.map((p) => (
                  <div
                    key={p.id}
                    className={`rounded-xl border p-2 flex items-center justify-between gap-2 ${
                      p.id === project.id ? 'bg-[#1A2232] border-cyan-500/40' : 'bg-[#0D1119] border-white/10'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onLoadProject(p.id)}
                      className="flex items-center gap-2 min-w-0 flex-1 text-left"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-white truncate">{p.name}</div>
                        <div className="text-[10px] text-slate-500 font-mono-tabular">
                          {p.nodes.length} 部件 · {new Date(p.updatedAt).toLocaleDateString()}
                        </div>
                      </div>
                    </button>
                    {projectsList.length > 1 && (
                      <button
                        type="button"
                        onClick={() => onDeleteProject(p.id)}
                        className="min-h-[34px] min-w-[34px] flex items-center justify-center text-slate-500 hover:text-red-400"
                        aria-label="删除工程"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};

interface PartRowProps {
  node: SceneNode;
  selected: boolean;
  depth: number;
  onSelect: () => void;
  onToggleVis: () => void;
  onToggleLock: () => void;
  onDelete: () => void;
  onSplit?: () => void;
}

const PartRow: React.FC<PartRowProps> = ({
  node,
  selected,
  depth,
  onSelect,
  onToggleVis,
  onToggleLock,
  onDelete,
  onSplit,
}) => (
  <div
    style={{ paddingLeft: `${depth * 14 + 8}px` }}
    className={`rounded-xl border pr-1.5 py-1 flex items-center justify-between gap-1 ${
      selected ? 'bg-[#1A2436] border-cyan-500/50' : 'bg-[#0D1119] border-white/10'
    }`}
  >
    <button
      type="button"
      onClick={onSelect}
      className="flex items-center gap-2 min-w-0 flex-1 text-left min-h-[36px]"
    >
      {depth > 0 && <ChevronRight className="w-3 h-3 text-slate-600 shrink-0" />}
      <Box className="w-3.5 h-3.5 shrink-0" style={{ color: node.color }} />
      <span className="text-xs font-medium text-white truncate">{node.name}</span>
    </button>

    <div className="flex items-center shrink-0">
      {onSplit && (
        <button
          type="button"
          onClick={onSplit}
          title="拆分为独立部件"
          className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg text-amber-400 hover:bg-white/10"
        >
          <Scissors className="w-3.5 h-3.5" />
        </button>
      )}
      <button
        type="button"
        onClick={onToggleVis}
        className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg text-slate-300 hover:bg-white/10"
      >
        {node.visible ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5 text-slate-500" />}
      </button>
      <button
        type="button"
        onClick={onToggleLock}
        className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg text-slate-300 hover:bg-white/10"
      >
        {node.locked ? <Lock className="w-3.5 h-3.5 text-amber-400" /> : <Unlock className="w-3.5 h-3.5" />}
      </button>
      <button
        type="button"
        onClick={onDelete}
        className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg text-slate-500 hover:text-red-400"
      >
        <Trash2 className="w-3.5 h-3.5" />
      </button>
    </div>
  </div>
);

interface DraftNumberInputProps {
  value: number;
  min?: number;
  max?: number;
  step?: number | string;
  className?: string;
  onCommit: (val: number) => void;
}

const DraftNumberInput: React.FC<DraftNumberInputProps> = ({
  value,
  min,
  max,
  step = 'any',
  className,
  onCommit,
}) => {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(() => String(value));

  useEffect(() => {
    if (!focused) {
      setDraft(String(value));
    }
  }, [value, focused]);

  const tryCommit = (raw: string) => {
    const num = parseFloat(raw);
    if (!Number.isNaN(num)) {
      onCommit(num);
    }
  };

  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      value={focused ? draft : String(value)}
      onFocus={() => {
        setFocused(true);
        setDraft(String(value));
      }}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        const num = parseFloat(next);
        if (!Number.isNaN(num)) {
          onCommit(num);
        }
      }}
      onBlur={() => {
        setFocused(false);
        tryCommit(draft);
        setDraft(String(value));
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          tryCommit(draft);
          (e.target as HTMLInputElement).blur();
        }
      }}
      className={className}
    />
  );
};

