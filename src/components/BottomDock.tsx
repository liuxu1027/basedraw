import React, { useEffect, useState } from 'react';
import {
  ArrowRightToLine,
  ArrowUpDown,
  Box,
  Check,
  Circle,
  Combine,
  Cone,
  Copy,
  Cylinder,
  Download,
  DraftingCompass,
  FlipHorizontal2,
  GitBranch,
  Hexagon,
  Layers,
  Magnet,
  Maximize,
  Minus,
  MousePointer,
  Move,
  Pencil,
  RotateCw,
  Route,
  Ruler,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Triangle,
  Spline,
  X,
} from 'lucide-react';
import {
  ActiveDimensionSpec,
  PrimitiveShape,
  SceneNode,
  SelectionMode,
  SelectionState,
  SketchPlane,
  ToolMode,
  UnitSystem,
} from '../types/cad';
import { formatArea, formatCoord, formatLength, fromDisplayUnit, toDisplayUnit } from '../utils/units';

export type DrawerTab = 'inspector' | 'parts' | 'layers' | 'ai' | 'export' | null;

interface BottomDockProps {
  toolMode: ToolMode;
  selectionMode: SelectionMode;
  sketchPlane: SketchPlane;
  snapEnabled: boolean;
  unit: UnitSystem;
  selection: SelectionState;
  selectedNode: SceneNode | null;
  activeDrawer: DrawerTab;
  cursorPos: [number, number, number] | null;
  liveDelta: string | null;
  activeDimSpec: ActiveDimensionSpec | null;
  zenMode: boolean;
  onChangeTool: (t: ToolMode) => void;
  onChangeSelectionMode: (m: SelectionMode) => void;
  onChangeSketchPlane: (p: SketchPlane) => void;
  onToggleSnap: () => void;
  onAddPrimitive: (shape: PrimitiveShape) => void;
  onMirrorSelected: (axis: 'x' | 'y' | 'z') => void;
  onSplitSelected: () => void;
  onOpenSolidTools: () => void;
  onDeleteSelected: () => void;
  onToggleDrawer: (tab: DrawerTab) => void;
  onApplyDimension: (patch: {
    widthMeters?: number;
    heightMeters?: number;
    lengthMeters?: number;
    radiusMeters?: number;
    angleDeg?: number;
    sides?: number;
  }) => void;
}

type DockGroup = 'edit' | 'sketch2d' | 'add3d';

export const BottomDock: React.FC<BottomDockProps> = ({
  toolMode,
  selectionMode,
  sketchPlane,
  snapEnabled,
  unit,
  selection,
  selectedNode,
  activeDrawer,
  cursorPos,
  liveDelta,
  activeDimSpec,
  zenMode,
  onChangeTool,
  onChangeSelectionMode,
  onChangeSketchPlane,
  onToggleSnap,
  onAddPrimitive,
  onMirrorSelected,
  onSplitSelected,
  onOpenSolidTools,
  onDeleteSelected,
  onToggleDrawer,
  onApplyDimension,
}) => {
  const [group, setGroup] = useState<DockGroup>('edit');
  const [dimEditorOpen, setDimEditorOpen] = useState(false);
  const [wDraft, setWDraft] = useState('');
  const [hDraft, setHDraft] = useState('');
  const [lenDraft, setLenDraft] = useState('');
  const [radDraft, setRadDraft] = useState('');
  const [angDraft, setAngDraft] = useState('0');
  const [sidesDraft, setSidesDraft] = useState('6');

  const fmtDraft = (meters?: number) => {
    if (typeof meters !== 'number' || Number.isNaN(meters)) return '';
    const v = toDisplayUnit(meters, unit);
    return unit === 'mm' ? String(Math.round(v)) : unit === 'cm' ? v.toFixed(1) : v.toFixed(3);
  };

  const autoOpenedKeyRef = React.useRef<string | null>(null);

  // Sync draft fields whenever activeDimSpec changes while editor is closed, or when target node changes
  useEffect(() => {
    if (!activeDimSpec) {
      setDimEditorOpen(false);
      autoOpenedKeyRef.current = null;
      return;
    }
    const isAutoInput =
      activeDimSpec.targetType === 'offset' || activeDimSpec.targetType === 'push_pull';
    const key = `${activeDimSpec.targetType}:${activeDimSpec.nodeId ?? ''}:${activeDimSpec.summary}`;
    if (isAutoInput && autoOpenedKeyRef.current !== key) {
      autoOpenedKeyRef.current = key;
      setWDraft(fmtDraft(activeDimSpec.widthMeters));
      setHDraft(fmtDraft(activeDimSpec.heightMeters));
      setLenDraft(fmtDraft(activeDimSpec.lengthMeters));
      setRadDraft(fmtDraft(activeDimSpec.radiusMeters));
      setAngDraft(
        typeof activeDimSpec.angleDeg === 'number' ? String(activeDimSpec.angleDeg) : '0'
      );
      setSidesDraft(
        typeof activeDimSpec.sides === 'number' ? String(activeDimSpec.sides) : '6'
      );
      setDimEditorOpen(true);
      return;
    }
    if (!dimEditorOpen) {
      setWDraft(fmtDraft(activeDimSpec.widthMeters));
      setHDraft(fmtDraft(activeDimSpec.heightMeters));
      setLenDraft(fmtDraft(activeDimSpec.lengthMeters));
      setRadDraft(fmtDraft(activeDimSpec.radiusMeters));
      setAngDraft(
        typeof activeDimSpec.angleDeg === 'number' ? String(activeDimSpec.angleDeg) : '0'
      );
      setSidesDraft(
        typeof activeDimSpec.sides === 'number' ? String(activeDimSpec.sides) : '6'
      );
    }
  }, [activeDimSpec, unit, dimEditorOpen]);

  const openDimEditor = () => {
    if (!activeDimSpec) return;
    setWDraft(fmtDraft(activeDimSpec.widthMeters));
    setHDraft(fmtDraft(activeDimSpec.heightMeters));
    setLenDraft(fmtDraft(activeDimSpec.lengthMeters));
    setRadDraft(fmtDraft(activeDimSpec.radiusMeters));
    setAngDraft(typeof activeDimSpec.angleDeg === 'number' ? String(activeDimSpec.angleDeg) : '0');
    setSidesDraft(typeof activeDimSpec.sides === 'number' ? String(activeDimSpec.sides) : '6');
    setDimEditorOpen((prev) => !prev);
  };

  const submitDimEditor = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!activeDimSpec) return;
    const parseLen = (raw: string): number | undefined => {
      const n = parseFloat(raw);
      if (Number.isNaN(n) || n <= 0) return undefined;
      return fromDisplayUnit(n, unit);
    };
    const parseSignedLen = (raw: string): number | undefined => {
      const n = parseFloat(raw);
      if (Number.isNaN(n) || n === 0) return undefined;
      return fromDisplayUnit(n, unit);
    };
    const angNum = parseFloat(angDraft);
    const sidesNum = parseInt(sidesDraft, 10);

    const isSignedTarget =
      activeDimSpec.targetType === 'offset' || activeDimSpec.targetType === 'push_pull';
    onApplyDimension({
      widthMeters: parseLen(wDraft),
      heightMeters: parseLen(hDraft),
      lengthMeters: isSignedTarget ? parseSignedLen(lenDraft) : parseLen(lenDraft),
      radiusMeters: parseLen(radDraft),
      angleDeg: Number.isNaN(angNum) ? undefined : angNum,
      sides: Number.isNaN(sidesNum) ? undefined : sidesNum,
    });
    setDimEditorOpen(false);
  };

  if (zenMode) return null;

  const canSplit = selectedNode?.kind === 'group';
  const dimText = activeDimSpec?.summary || liveDelta;

  return (
    <>
      {/* Top-Left / Top-Right Edge Telemetry Strip */}
      <div className="fixed top-14 left-2.5 right-2.5 z-20 pointer-events-none flex flex-wrap items-start justify-between gap-2">
        <div className="pointer-events-auto flex items-center gap-2 rounded-lg bg-[#141923] border border-white/10 px-2.5 py-1.5 text-xs text-slate-300 shadow-lg max-w-full overflow-hidden">
          {selectedNode ? (
            <>
              <span className="font-medium text-cyan-300 truncate max-w-[140px] sm:max-w-[220px]">
                {selectedNode.name}
              </span>
              {selection.subInfo && (
                <>
                  <span className="text-slate-600" aria-hidden="true">·</span>
                  <span className="text-amber-300 whitespace-nowrap">
                    {selection.subInfo.label}
                  </span>
                </>
              )}
              {typeof selection.subInfo?.length === 'number' && (
                <>
                  <span className="text-slate-600" aria-hidden="true">·</span>
                  <span className="font-mono-tabular text-white whitespace-nowrap">
                    长 {formatLength(selection.subInfo.length, unit)}
                  </span>
                </>
              )}
              {typeof selection.subInfo?.area === 'number' && (
                <>
                  <span className="text-slate-600" aria-hidden="true">·</span>
                  <span className="font-mono-tabular text-white whitespace-nowrap">
                    面积 {formatArea(selection.subInfo.area, unit)}
                  </span>
                </>
              )}
            </>
          ) : (
            <span className="text-slate-400 truncate max-w-[90vw]">
              {liveDelta || '点选部件编辑 · 单指旋转 / 双指缩放与平移 · 底部切换2D/3D工具'}
            </span>
          )}
        </div>

        {(cursorPos || dimText) && (
          <div className="flex flex-col items-end gap-1.5 max-w-full">
            {activeDimSpec ? (
              <button
                type="button"
                onClick={openDimEditor}
                title="点击输入精确尺寸与角度"
                className={`pointer-events-auto rounded-lg bg-[#141923] border px-2.5 py-1.5 text-[11px] font-mono-tabular text-slate-200 shadow-lg flex flex-wrap items-center justify-end gap-x-2 gap-y-1 max-w-[94vw] transition-colors ${
                  dimEditorOpen
                    ? 'border-cyan-400 ring-1 ring-cyan-400/40'
                    : 'border-amber-500/45 hover:border-cyan-400'
                }`}
              >
                {dimText && <span className="text-amber-400 font-semibold">{dimText}</span>}
                {cursorPos && (
                  <span className="hidden sm:inline text-slate-300">
                    X:{formatCoord(cursorPos[0], unit)} Y:{formatCoord(cursorPos[1], unit)} Z:{formatCoord(cursorPos[2], unit)}
                  </span>
                )}
                <span className="inline-flex items-center gap-1 rounded bg-cyan-500/15 border border-cyan-500/40 px-1.5 py-0.5 text-[10px] text-cyan-300">
                  <Pencil className="w-2.5 h-2.5" />
                  <span>
                    {activeDimSpec.targetType === 'offset' || activeDimSpec.targetType === 'push_pull'
                      ? '输入数值执行'
                      : '改尺寸/角度'}
                  </span>
                </span>
              </button>
            ) : (
              <div className="pointer-events-none rounded-lg bg-[#141923] border border-white/10 px-2.5 py-1.5 text-[11px] font-mono-tabular text-slate-200 shadow-lg flex items-center gap-2">
                {dimText && <span className="text-amber-400 font-semibold">{dimText}</span>}
                {cursorPos && (
                  <span>
                    X:{formatCoord(cursorPos[0], unit)} Y:{formatCoord(cursorPos[1], unit)} Z:{formatCoord(cursorPos[2], unit)}
                  </span>
                )}
              </div>
            )}

            {/* Inline Immediate Dimension & Angle Input Popover */}
            {dimEditorOpen && activeDimSpec && (
              <form
                onSubmit={submitDimEditor}
                className="pointer-events-auto rounded-xl bg-[#141923] border border-cyan-500/45 p-2.5 shadow-2xl flex flex-wrap items-end gap-2 max-w-[92vw]"
              >
                {activeDimSpec.sketchType === 'rect' && (
                  <>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[10px] text-slate-400">宽度 ({unit})</span>
                      <input
                        type="number"
                        step="any"
                        min="0.001"
                        autoFocus
                        value={wDraft}
                        onChange={(e) => setWDraft(e.target.value)}
                        className="w-20 min-h-[36px] rounded-lg bg-[#0B0E14] border border-white/15 px-2 text-xs font-mono-tabular text-cyan-300 focus:outline-none focus:border-cyan-400"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[10px] text-slate-400">高度 ({unit})</span>
                      <input
                        type="number"
                        step="any"
                        min="0.001"
                        value={hDraft}
                        onChange={(e) => setHDraft(e.target.value)}
                        className="w-20 min-h-[36px] rounded-lg bg-[#0B0E14] border border-white/15 px-2 text-xs font-mono-tabular text-cyan-300 focus:outline-none focus:border-cyan-400"
                      />
                    </label>
                  </>
                )}

                {(activeDimSpec.sketchType === 'circle' || activeDimSpec.sketchType === 'polygon') && (
                  <>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[10px] text-slate-400">半径 ({unit})</span>
                      <input
                        type="number"
                        step="any"
                        min="0.001"
                        autoFocus
                        value={radDraft}
                        onChange={(e) => setRadDraft(e.target.value)}
                        className="w-20 min-h-[36px] rounded-lg bg-[#0B0E14] border border-white/15 px-2 text-xs font-mono-tabular text-cyan-300 focus:outline-none focus:border-cyan-400"
                      />
                    </label>
                    {activeDimSpec.sketchType === 'polygon' && (
                      <label className="flex flex-col gap-0.5">
                        <span className="text-[10px] text-slate-400">边数</span>
                        <input
                          type="number"
                          min={3}
                          max={24}
                          step={1}
                          value={sidesDraft}
                          onChange={(e) => setSidesDraft(e.target.value)}
                          className="w-14 min-h-[36px] rounded-lg bg-[#0B0E14] border border-white/15 px-2 text-xs font-mono-tabular text-white focus:outline-none focus:border-cyan-400"
                        />
                      </label>
                    )}
                  </>
                )}

                {(activeDimSpec.targetType === 'guide' ||
                  activeDimSpec.targetType === 'offset' ||
                  activeDimSpec.targetType === 'push_pull' ||
                  activeDimSpec.sketchType === 'line' ||
                  activeDimSpec.sketchType === 'line3d' ||
                  activeDimSpec.sketchType === 'polyline') && (
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-slate-400">
                      {activeDimSpec.targetType === 'offset'
                        ? `偏移 (+外/-内, ${unit})`
                        : activeDimSpec.targetType === 'push_pull'
                          ? `推拉 (+拉出/-压入, ${unit})`
                          : activeDimSpec.targetType === 'guide'
                            ? `偏移/距离 (${unit})`
                            : `长度 (${unit})`}
                    </span>
                    <input
                      type="number"
                      step="any"
                      min={
                        activeDimSpec.targetType === 'offset' ||
                        activeDimSpec.targetType === 'push_pull'
                          ? undefined
                          : '0.001'
                      }
                      autoFocus
                      value={lenDraft}
                      onChange={(e) => setLenDraft(e.target.value)}
                      className="w-24 min-h-[36px] rounded-lg bg-[#0B0E14] border border-white/15 px-2 text-xs font-mono-tabular text-cyan-300 focus:outline-none focus:border-cyan-400"
                    />
                  </label>
                )}

                {activeDimSpec.targetType !== 'guide' &&
                  activeDimSpec.targetType !== 'offset' &&
                  activeDimSpec.targetType !== 'push_pull' && (
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[10px] text-slate-400">角度 (°)</span>
                      <input
                        type="number"
                        step="1"
                        value={angDraft}
                        onChange={(e) => setAngDraft(e.target.value)}
                        className="w-16 min-h-[36px] rounded-lg bg-[#0B0E14] border border-white/15 px-2 text-xs font-mono-tabular text-amber-300 focus:outline-none focus:border-amber-400"
                      />
                    </label>
                  )}

                <div className="flex items-center gap-1">
                  <button
                    type="submit"
                    className="min-h-[36px] px-3 rounded-lg bg-cyan-500 text-slate-950 text-xs font-semibold hover:bg-cyan-400 flex items-center gap-1"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>
                      {activeDimSpec.targetType === 'offset'
                        ? '执行偏移'
                        : activeDimSpec.targetType === 'push_pull'
                          ? '执行推拉'
                          : '应用'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDimEditorOpen(false)}
                    className="min-h-[36px] min-w-[36px] rounded-lg bg-[#1C2333] text-slate-300 hover:text-white flex items-center justify-center"
                    aria-label="取消"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>

      {/* Unified Touch-First Bottom Thumb Dock */}
      <div className="fixed bottom-2.5 left-1/2 -translate-x-1/2 z-30 w-[96vw] max-w-[960px] flex flex-col gap-1.5">
        {/* Compact Sub-mode & Drawer Bar */}
        <div className="flex items-center justify-between gap-1.5 px-2 py-1 rounded-xl bg-[#141923] border border-white/10 shadow-xl overflow-x-auto no-scrollbar">
          {/* Selection Mode: Object / Face / Edge / Triangle */}
          <div className="flex items-center gap-1 shrink-0">
            {(
              [
                { id: 'object', label: '体', icon: Box },
                { id: 'face', label: '面', icon: Square },
                { id: 'edge', label: '边', icon: Minus },
                { id: 'triangle', label: '三角', icon: Triangle },
              ] as const
            ).map((m) => {
              const Icon = m.icon;
              const active = selectionMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    onChangeSelectionMode(m.id);
                    if (
                      toolMode.startsWith('draw_') ||
                      toolMode === 'measure' ||
                      toolMode === 'tape_measure' ||
                      toolMode === 'extend'
                    ) {
                      onChangeTool('select');
                    }
                  }}
                  className={`min-h-[34px] px-2.5 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-cyan-500 text-slate-950 font-semibold'
                      : 'text-slate-300 hover:bg-white/10'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>

          <div className="h-4 w-px bg-white/10 shrink-0" />

          {/* Snap & Sketch Plane */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onToggleSnap}
              className={`min-h-[34px] px-2.5 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors whitespace-nowrap ${
                snapEnabled
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                  : 'text-slate-400 hover:bg-white/10'
              }`}
            >
              <Magnet className="w-3.5 h-3.5" />
              <span>吸附</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const order: SketchPlane[] = ['XZ', 'XY', 'YZ'];
                const next = order[(order.indexOf(sketchPlane) + 1) % order.length];
                onChangeSketchPlane(next);
              }}
              className="min-h-[34px] px-2.5 rounded-lg bg-[#1C2333] text-slate-200 text-xs font-mono-tabular hover:bg-[#252E42] transition-colors whitespace-nowrap"
              title="切换工作平面 (XZ地平面 / XY立面 / YZ侧面)"
            >
              平面:{sketchPlane}
            </button>
          </div>

          <div className="h-4 w-px bg-white/10 shrink-0" />

          {/* Panel Drawers: AI / Parts / Layers / Inspector / Export */}
          <div className="flex items-center gap-1 shrink-0">
            {(
              [
                { id: 'ai', label: 'AI建模', icon: Sparkles, highlight: true },
                { id: 'parts', label: '部件树', icon: GitBranch, highlight: false },
                { id: 'layers', label: '图层', icon: Layers, highlight: false },
                { id: 'inspector', label: '属性', icon: SlidersHorizontal, highlight: false },
                { id: 'export', label: '导出', icon: Download, highlight: false },
              ] as const
            )
              .filter((d) => d.id !== 'ai' || import.meta.env.VITE_ENABLE_AI !== 'false')
              .map((d) => {
              const Icon = d.icon;
              const open = activeDrawer === d.id;
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => onToggleDrawer(open ? null : d.id)}
                  className={`min-h-[34px] px-2.5 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors whitespace-nowrap ${
                    open
                      ? 'bg-cyan-500 text-slate-950 font-semibold'
                      : d.highlight
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 hover:bg-amber-500/30'
                        : 'text-slate-300 hover:bg-white/10'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{d.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Main Thumb-Zone Tool Dock */}
        <div className="rounded-2xl bg-[#141923] border border-white/12 p-1.5 shadow-2xl flex items-center gap-1.5">
          {/* Category Switcher */}
          <div className="flex items-center bg-[#0E121A] rounded-xl p-0.5 shrink-0">
            <button
              type="button"
              onClick={() => setGroup('edit')}
              className={`min-h-[42px] px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                group === 'edit' ? 'bg-[#1F293B] text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              编辑
            </button>
            <button
              type="button"
              onClick={() => setGroup('sketch2d')}
              className={`min-h-[42px] px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                group === 'sketch2d' ? 'bg-[#1F293B] text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              2D草图
            </button>
            <button
              type="button"
              onClick={() => setGroup('add3d')}
              className={`min-h-[42px] px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                group === 'add3d' ? 'bg-[#1F293B] text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              3D体块
            </button>
          </div>

          <div className="h-7 w-px bg-white/10 shrink-0" />

          {/* Tool Strip (horizontally scrollable on narrow phones, >=44px hitboxes) */}
          <div className="flex-1 flex items-center gap-1 overflow-x-auto cad-scroll">
            {group === 'edit' && (
              <>
                <ToolBtn
                  active={toolMode === 'select'}
                  icon={MousePointer}
                  label="点选"
                  onClick={() => onChangeTool('select')}
                />
                <ToolBtn
                  active={toolMode === 'move'}
                  icon={Move}
                  label="平移"
                  onClick={() => onChangeTool('move')}
                />
                <ToolBtn
                  active={toolMode === 'rotate'}
                  icon={RotateCw}
                  label="旋转"
                  onClick={() => onChangeTool('rotate')}
                />
                <ToolBtn
                  active={toolMode === 'scale'}
                  icon={Maximize}
                  label="缩放"
                  onClick={() => onChangeTool('scale')}
                />
                <ToolBtn
                  active={toolMode === 'push_pull'}
                  icon={ArrowUpDown}
                  label="推拉"
                  onClick={() => onChangeTool('push_pull')}
                />
                <ToolBtn
                  active={toolMode === 'offset'}
                  icon={Copy}
                  label="偏移"
                  onClick={() => onChangeTool('offset')}
                />
                <ToolBtn
                  active={toolMode === 'follow_me'}
                  icon={Route}
                  label="路径跟随"
                  onClick={() => onChangeTool('follow_me')}
                />
                <ToolBtn
                  active={toolMode === 'extend'}
                  icon={ArrowRightToLine}
                  label="延伸"
                  onClick={() => onChangeTool('extend')}
                />
                <ToolBtn
                  active={toolMode === 'measure'}
                  icon={Ruler}
                  label="测距"
                  onClick={() => onChangeTool('measure')}
                />
                <ToolBtn
                  active={toolMode === 'tape_measure'}
                  icon={DraftingCompass}
                  label="卷尺"
                  onClick={() => onChangeTool('tape_measure')}
                />
                <ToolBtn
                  active={false}
                  disabled={!selectedNode}
                  icon={FlipHorizontal2}
                  label="X镜像"
                  onClick={() => onMirrorSelected('x')}
                />
                {canSplit && (
                  <ToolBtn
                    active={false}
                    icon={Scissors}
                    label="拆分部件"
                    accent="amber"
                    onClick={onSplitSelected}
                  />
                )}
                <ToolBtn
                  active={activeDrawer === 'inspector'}
                  disabled={!selectedNode}
                  icon={Combine}
                  label="实体工具"
                  onClick={onOpenSolidTools}
                />
                <ToolBtn
                  active={false}
                  disabled={!selectedNode}
                  icon={Trash2}
                  label="删除"
                  onClick={onDeleteSelected}
                />
              </>
            )}

            {group === 'sketch2d' && (
              <>
                <ToolBtn
                  active={toolMode === 'draw_line'}
                  icon={Minus}
                  label="直线"
                  onClick={() => onChangeTool('draw_line')}
                />
                <ToolBtn
                  active={toolMode === 'draw_polyline'}
                  icon={Spline}
                  label="多段线"
                  onClick={() => onChangeTool('draw_polyline')}
                />
                <ToolBtn
                  active={toolMode === 'draw_rect'}
                  icon={Square}
                  label="矩形"
                  onClick={() => onChangeTool('draw_rect')}
                />
                <ToolBtn
                  active={toolMode === 'draw_circle'}
                  icon={Circle}
                  label="圆"
                  onClick={() => onChangeTool('draw_circle')}
                />
                <ToolBtn
                  active={toolMode === 'draw_polygon'}
                  icon={Hexagon}
                  label="多边形"
                  onClick={() => onChangeTool('draw_polygon')}
                />
                <ToolBtn
                  active={toolMode === 'push_pull'}
                  icon={ArrowUpDown}
                  label="挤出3D"
                  onClick={() => onChangeTool('push_pull')}
                />
                <ToolBtn
                  active={toolMode === 'offset'}
                  icon={Copy}
                  label="偏移"
                  onClick={() => onChangeTool('offset')}
                />
                <ToolBtn
                  active={toolMode === 'follow_me'}
                  icon={Route}
                  label="路径跟随"
                  onClick={() => onChangeTool('follow_me')}
                />
                <ToolBtn
                  active={toolMode === 'extend'}
                  icon={ArrowRightToLine}
                  label="延伸"
                  onClick={() => onChangeTool('extend')}
                />
                <ToolBtn
                  active={toolMode === 'measure'}
                  icon={Ruler}
                  label="测距"
                  onClick={() => onChangeTool('measure')}
                />
                <ToolBtn
                  active={toolMode === 'tape_measure'}
                  icon={DraftingCompass}
                  label="卷尺"
                  onClick={() => onChangeTool('tape_measure')}
                />
                <ToolBtn
                  active={toolMode === 'select'}
                  icon={Pencil}
                  label="完成"
                  onClick={() => onChangeTool('select')}
                />
              </>
            )}

            {group === 'add3d' && (
              <>
                <ToolBtn active={false} icon={Box} label="立方体" onClick={() => onAddPrimitive('box')} />
                <ToolBtn active={false} icon={Cylinder} label="圆柱" onClick={() => onAddPrimitive('cylinder')} />
                <ToolBtn active={false} icon={Cone} label="圆锥" onClick={() => onAddPrimitive('cone')} />
                <ToolBtn active={false} icon={Circle} label="球体" onClick={() => onAddPrimitive('sphere')} />
                <ToolBtn active={false} icon={Hexagon} label="六棱柱" onClick={() => onAddPrimitive('prism')} />
                <ToolBtn active={false} icon={RotateCw} label="圆环" onClick={() => onAddPrimitive('torus')} />
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
};

interface ToolBtnProps {
  active: boolean;
  disabled?: boolean;
  icon: React.FC<{ className?: string }>;
  label: string;
  accent?: 'cyan' | 'amber';
  onClick: () => void;
}

const ToolBtn: React.FC<ToolBtnProps> = ({
  active,
  disabled,
  icon: Icon,
  label,
  accent = 'cyan',
  onClick,
}) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    className={`min-h-[44px] min-w-[56px] px-2.5 py-1 rounded-xl flex flex-col items-center justify-center gap-0.5 transition-colors shrink-0 disabled:opacity-30 ${
      active
        ? 'bg-cyan-500 text-slate-950 font-semibold'
        : accent === 'amber'
          ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 hover:bg-amber-500/30'
          : 'text-slate-300 hover:bg-white/10 active:bg-white/15'
    }`}
  >
    <Icon className="w-4 h-4" />
    <span className="text-[10px] leading-none whitespace-nowrap">{label}</span>
  </button>
);
