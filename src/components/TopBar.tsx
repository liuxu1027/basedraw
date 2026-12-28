import React, { useState } from 'react';
import {
  Box,
  Camera,
  ChevronDown,
  Eye,
  EyeOff,
  Maximize2,
  Redo2,
  Undo2,
} from 'lucide-react';
import {
  CameraPreset,
  CameraProjection,
  ShadeMode,
  UnitSystem,
} from '../types/cad';
import { PWAInstallButton } from './PWAStatus';

interface TopBarProps {
  projectName: string;
  canUndo: boolean;
  canRedo: boolean;
  projection: CameraProjection;
  shadeMode: ShadeMode;
  unit: UnitSystem;
  zenMode: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onToggleProjection: () => void;
  onCameraPreset: (preset: CameraPreset) => void;
  onFocusScene: () => void;
  onChangeShadeMode: (mode: ShadeMode) => void;
  onChangeUnit: (u: UnitSystem) => void;
  onCapturePNG: () => void;
  onToggleZen: () => void;
}

const SHADE_LABELS: { id: ShadeMode; label: string }[] = [
  { id: 'solid_edges', label: '实体+边' },
  { id: 'solid', label: '纯实体' },
  { id: 'wireframe', label: '线框' },
  { id: 'xray', label: 'X光' },
];

const PRESET_LABELS: { id: CameraPreset; label: string }[] = [
  { id: 'iso', label: '等轴' },
  { id: 'top', label: '顶视' },
  { id: 'front', label: '前视' },
  { id: 'right', label: '右视' },
];

export const TopBar: React.FC<TopBarProps> = ({
  projectName,
  canUndo,
  canRedo,
  projection,
  shadeMode,
  unit,
  zenMode,
  onUndo,
  onRedo,
  onToggleProjection,
  onCameraPreset,
  onFocusScene,
  onChangeShadeMode,
  onChangeUnit,
  onCapturePNG,
  onToggleZen,
}) => {
  const [viewMenuOpen, setViewMenuOpen] = useState(false);

  if (zenMode) {
    return (
      <div className="fixed top-3 right-3 z-30">
        <button
          type="button"
          onClick={onToggleZen}
          className="min-h-[44px] px-3.5 rounded-xl bg-[#161B26] border border-white/15 text-slate-100 text-xs font-medium flex items-center gap-2 shadow-lg hover:bg-[#1E2533] transition-colors whitespace-nowrap"
        >
          <Eye className="w-4 h-4 text-cyan-400" />
          <span>显示工具栏</span>
        </button>
      </div>
    );
  }

  return (
    <header className="fixed top-0 left-0 right-0 z-30 h-12 bg-[#121620] border-b border-white/10 px-2.5 sm:px-4 flex items-center justify-between gap-2">
      {/* Brand + Project Name */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="w-7 h-7 rounded-lg bg-cyan-500/15 border border-cyan-500/40 flex items-center justify-center shrink-0">
          <Box className="w-4 h-4 text-cyan-400" />
        </div>
        <span className="text-sm font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
          VectorForge
        </span>
        <span className="hidden md:inline text-slate-600" aria-hidden="true">/</span>
        <span className="hidden md:inline text-xs text-slate-400 truncate max-w-[160px]">
          {projectName}
        </span>
      </div>

      {/* Center Compact CAD Controls */}
      <div className="flex items-center gap-1 sm:gap-1.5 overflow-x-auto no-scrollbar">
        <button
          type="button"
          onClick={onUndo}
          disabled={!canUndo}
          title="撤销"
          className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 disabled:opacity-30 transition-colors shrink-0"
        >
          <Undo2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={onRedo}
          disabled={!canRedo}
          title="重做"
          className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 disabled:opacity-30 transition-colors shrink-0"
        >
          <Redo2 className="w-4 h-4" />
        </button>

        <div className="h-5 w-px bg-white/10 mx-0.5 shrink-0" />

        {/* Projection Toggle */}
        <button
          type="button"
          onClick={onToggleProjection}
          className="min-h-[36px] px-2.5 rounded-lg bg-[#1B2230] border border-white/10 text-xs font-medium text-cyan-300 hover:bg-[#232C3E] transition-colors whitespace-nowrap shrink-0"
        >
          {projection === 'perspective' ? '透视' : '正交'}
        </button>

        {/* Desktop quick shade mode */}
        <div className="hidden lg:flex items-center bg-[#1B2230] border border-white/10 rounded-lg p-0.5 shrink-0">
          {SHADE_LABELS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => onChangeShadeMode(s.id)}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                shadeMode === s.id
                  ? 'bg-cyan-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              {s.label}
            </button>
          ))}
        </div>

        {/* Desktop quick presets */}
        <div className="hidden xl:flex items-center bg-[#1B2230] border border-white/10 rounded-lg p-0.5 shrink-0">
          {PRESET_LABELS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => onCameraPreset(p.id)}
              className="px-2 py-1 rounded-md text-xs text-slate-300 hover:bg-white/10 hover:text-white transition-colors whitespace-nowrap"
            >
              {p.label}
            </button>
          ))}
        </div>

        {/* Mobile/Tablet View & Shade Popover Trigger */}
        <div className="relative lg:hidden shrink-0">
          <button
            type="button"
            onClick={() => setViewMenuOpen((v) => !v)}
            className="min-h-[36px] px-2.5 rounded-lg bg-[#1B2230] border border-white/10 text-xs font-medium text-slate-200 flex items-center gap-1 whitespace-nowrap"
          >
            <span>视图·渲染</span>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
          </button>

          {viewMenuOpen && (
            <div className="fixed right-2 top-13 z-50 w-60 rounded-xl bg-[#161B26] border border-white/15 p-3 shadow-2xl space-y-3">
              <div>
                <div className="text-[11px] text-slate-400 mb-1.5">渲染模式</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {SHADE_LABELS.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        onChangeShadeMode(s.id);
                        setViewMenuOpen(false);
                      }}
                      className={`min-h-[36px] rounded-lg text-xs font-medium ${
                        shadeMode === s.id
                          ? 'bg-cyan-500 text-slate-950'
                          : 'bg-[#1F2737] text-slate-300'
                      }`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-400 mb-1.5">标准工程视角</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {PRESET_LABELS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        onCameraPreset(p.id);
                        setViewMenuOpen(false);
                      }}
                      className="min-h-[36px] rounded-lg bg-[#1F2737] text-slate-200 text-xs hover:bg-slate-700"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-400 mb-1.5">测量单位</div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['mm', 'cm', 'm'] as UnitSystem[]).map((u) => (
                    <button
                      key={u}
                      type="button"
                      onClick={() => {
                        onChangeUnit(u);
                        setViewMenuOpen(false);
                      }}
                      className={`min-h-[36px] rounded-lg text-xs font-mono-tabular ${
                        unit === u ? 'bg-amber-500 text-slate-950 font-semibold' : 'bg-[#1F2737] text-slate-300'
                      }`}
                    >
                      {u}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Desktop Unit Switcher */}
        <div className="hidden lg:flex items-center bg-[#1B2230] border border-white/10 rounded-lg p-0.5 shrink-0">
          {(['mm', 'cm', 'm'] as UnitSystem[]).map((u) => (
            <button
              key={u}
              type="button"
              onClick={() => onChangeUnit(u)}
              className={`px-2 py-1 rounded-md text-xs font-mono-tabular transition-colors ${
                unit === u ? 'bg-amber-500 text-slate-950 font-semibold' : 'text-slate-300 hover:text-white'
              }`}
            >
              {u}
            </button>
          ))}
        </div>
      </div>

      {/* Right Utility Actions */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={onFocusScene}
          title="居中聚焦模型"
          className="hidden sm:flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 transition-colors"
        >
          <Maximize2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={onCapturePNG}
          title="截图保存 PNG"
          className="hidden sm:flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 transition-colors"
        >
          <Camera className="w-4 h-4" />
        </button>
        <PWAInstallButton />
        <button
          type="button"
          onClick={onToggleZen}
          title="纯净预览模式"
          className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 transition-colors"
        >
          <EyeOff className="w-4 h-4" />
        </button>
      </div>
    </header>
  );
};
