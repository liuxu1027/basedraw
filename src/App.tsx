import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import {
  ActiveDimensionSpec,
  AICadResponse,
  BooleanOpType,
  BooleanPreviewConfig,
  BooleanPreviewRenderData,
  CADProject,
  CameraPreset,
  CameraProjection,
  GuideLineRecord,
  Layer,
  MeasurementRecord,
  PrimitiveShape,
  SceneNode,
  SelectionMode,
  SelectionState,
  ShadeMode,
  SketchPlane,
  ToolMode,
  UnitSystem,
} from './types/cad';
import {
  applySketchDimensionEdit,
  convertAIResponseToNodes,
  createBlankProject,
  createStarterProject,
  getSketchDimensionSpec,
  uid,
} from './utils/cadGeometry';
import { formatLength } from './utils/units';
import { isSolidMeshNode, runBooleanCSG, runBooleanSplitCSG } from './utils/csg';
import { buildFollowMeMesh, buildOffsetSketchNode } from './utils/offsetAndSweep';
import { parseImportedCADFile } from './utils/modelImport';
import {
  deleteProjectFromDB,
  getLastProjectId,
  listProjectsFromDB,
  loadProjectFromDB,
  saveProjectToDB,
} from './utils/storage';
import {
  exportProjectToJSON,
  exportProjectToSVG,
  exportSceneToGLB,
  exportSceneToOBJ,
  exportSceneToSTL,
} from './utils/exporters';
import { CADViewport, CADViewportHandle } from './components/CADViewport';
import { TopBar } from './components/TopBar';
import { BottomDock, DrawerTab } from './components/BottomDock';
import { InspectorDrawer } from './components/InspectorDrawer';
import { OfflineIndicator } from './components/PWAStatus';

const MAX_HISTORY = 40;

export default function App() {
  const viewportRef = useRef<CADViewportHandle>(null);

  const [project, setProject] = useState<CADProject>(() => createBlankProject());
  const [projectsList, setProjectsList] = useState<CADProject[]>([]);
  const [activeLayerId, setActiveLayerId] = useState<string>('layer_default');
  const hydratedRef = useRef<boolean>(false);
  const [historyPast, setHistoryPast] = useState<CADProject[]>([]);
  const [historyFuture, setHistoryFuture] = useState<CADProject[]>([]);

  const [toolMode, setToolMode] = useState<ToolMode>('select');
  const [selectionMode, setSelectionMode] = useState<SelectionMode>('object');
  const [shadeMode, setShadeMode] = useState<ShadeMode>('solid_edges');
  const [projection, setProjection] = useState<CameraProjection>('perspective');
  const [sketchPlane, setSketchPlane] = useState<SketchPlane>('XZ');
  const [polygonSides, setPolygonSides] = useState<number>(6);
  const [snapEnabled, setSnapEnabled] = useState<boolean>(true);
  const [explodeFactor, setExplodeFactor] = useState<number>(0);
  const [zenMode, setZenMode] = useState<boolean>(false);
  const [activeDrawer, setActiveDrawer] = useState<DrawerTab>(null);

  const [selection, setSelection] = useState<SelectionState>({
    nodeId: null,
    subType: 'object',
  });
  const [cursorPos, setCursorPos] = useState<[number, number, number] | null>(null);
  const [liveDelta, setLiveDelta] = useState<string | null>(null);
  const [viewportDimSpec, setViewportDimSpec] = useState<ActiveDimensionSpec | null>(null);
  const [lastGuideId, setLastGuideId] = useState<string | null>(null);

  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [booleanPreview, setBooleanPreview] = useState<BooleanPreviewConfig>({
    enabled: false,
    targetId: '',
    toolId: '',
    op: 'subtract',
    keepTool: false,
  });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  // Load last user project from IndexedDB on mount (never preload the starter preset model)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const lastId = await getLastProjectId();
        const loaded = lastId ? await loadProjectFromDB(lastId) : null;
        if (!cancelled && loaded && loaded.id !== 'proj_starter_default') {
          setProject(loaded);
          if (loaded.layers[0]) setActiveLayerId(loaded.layers[0].id);
        }
        const all = await listProjectsFromDB();
        if (!cancelled) setProjectsList(all);
      } catch {
        // IndexedDB unavailable in private sandbox; continue with in-memory blank canvas
      } finally {
        if (!cancelled) hydratedRef.current = true;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced auto-save to IndexedDB (skip empty initial overwrite before hydration completes)
  useEffect(() => {
    if (!hydratedRef.current) return;
    if (
      project.nodes.length === 0 &&
      project.measurements.length === 0 &&
      (project.guides?.length ?? 0) === 0
    ) {
      return;
    }
    const timer = setTimeout(() => {
      saveProjectToDB(project)
        .then(() => listProjectsFromDB())
        .then((all) => setProjectsList(all))
        .catch(() => {});
    }, 500);
    return () => clearTimeout(timer);
  }, [project]);

  const commitProject = useCallback(
    (updater: (prev: CADProject) => CADProject, recordHistory = true) => {
      setProject((prev) => {
        const next = updater(prev);
        if (recordHistory) {
          setHistoryPast((past) => [...past.slice(-(MAX_HISTORY - 1)), prev]);
          setHistoryFuture([]);
        }
        return next;
      });
    },
    []
  );

  const handleUndo = useCallback(() => {
    setHistoryPast((past) => {
      if (past.length === 0) return past;
      const previous = past[past.length - 1];
      setHistoryFuture((fut) => [project, ...fut.slice(0, MAX_HISTORY - 1)]);
      setProject(previous);
      setSelection({ nodeId: null, subType: selectionMode });
      return past.slice(0, -1);
    });
  }, [project, selectionMode]);

  const handleRedo = useCallback(() => {
    setHistoryFuture((fut) => {
      if (fut.length === 0) return fut;
      const next = fut[0];
      setHistoryPast((past) => [...past.slice(-(MAX_HISTORY - 1)), project]);
      setProject(next);
      setSelection({ nodeId: null, subType: selectionMode });
      return fut.slice(1);
    });
  }, [project, selectionMode]);

  const selectedNode = useMemo(
    () => (selection.nodeId ? project.nodes.find((n) => n.id === selection.nodeId) ?? null : null),
    [project.nodes, selection.nodeId]
  );

  const activeDimSpec = useMemo<ActiveDimensionSpec | null>(() => {
    if (viewportDimSpec) return viewportDimSpec;
    if (selectedNode?.kind === 'sketch') {
      return getSketchDimensionSpec(selectedNode, project.unit);
    }
    if (toolMode === 'tape_measure' && lastGuideId) {
      const g = (project.guides ?? []).find((item) => item.id === lastGuideId);
      if (g) {
        return {
          targetType: 'guide',
          guideId: g.id,
          summary: `${g.kind === 'parallel' ? '平行参考线' : '卷尺'} ${formatLength(g.distanceMeters, project.unit)}`,
          lengthMeters: g.distanceMeters,
        };
      }
    }
    return null;
  }, [lastGuideId, project.guides, project.unit, selectedNode, toolMode, viewportDimSpec]);

  // Auto-disable Boolean preview if either target or tool node is removed/invalid
  useEffect(() => {
    if (!booleanPreview.enabled) return;
    const tNode = project.nodes.find((n) => n.id === booleanPreview.targetId);
    const toolNode = project.nodes.find((n) => n.id === booleanPreview.toolId);
    if (!tNode || !toolNode || tNode.id === toolNode.id || !isSolidMeshNode(tNode) || !isSolidMeshNode(toolNode)) {
      setBooleanPreview((p) => ({ ...p, enabled: false }));
    }
  }, [booleanPreview.enabled, booleanPreview.targetId, booleanPreview.toolId, project.nodes]);

  const booleanPreviewRender = useMemo<BooleanPreviewRenderData | null>(() => {
    if (!booleanPreview.enabled) return null;
    const tNode = project.nodes.find((n) => n.id === booleanPreview.targetId);
    const toolNode = project.nodes.find((n) => n.id === booleanPreview.toolId);
    if (!tNode || !toolNode || tNode.id === toolNode.id || !isSolidMeshNode(tNode) || !isSolidMeshNode(toolNode)) {
      return null;
    }
    if (booleanPreview.op === 'split') {
      const splitRes = runBooleanSplitCSG(tNode, toolNode, project.nodes, explodeFactor);
      const pieces: Array<{ positions: number[]; center: [number, number, number]; color: string }> = [];
      if (splitRes?.intersection) {
        if (splitRes.aMinusB) {
          pieces.push({ ...splitRes.aMinusB, color: '#22D3EE' });
        }
        pieces.push({ ...splitRes.intersection, color: '#F59E0B' });
        if (!booleanPreview.keepTool && splitRes.bMinusA) {
          pieces.push({ ...splitRes.bMinusA, color: '#E879F9' });
        }
      }
      if (pieces.length < 2) {
        return {
          targetId: tNode.id,
          toolId: toolNode.id,
          op: 'split',
          positions: null,
          center: null,
          pieces: [],
        };
      }
      return {
        targetId: tNode.id,
        toolId: toolNode.id,
        op: 'split',
        positions: pieces[0].positions,
        center: pieces[0].center,
        pieces,
      };
    }

    const res = runBooleanCSG(tNode, toolNode, project.nodes, booleanPreview.op, explodeFactor);
    return {
      targetId: tNode.id,
      toolId: toolNode.id,
      op: booleanPreview.op,
      positions: res?.positions ?? null,
      center: res?.center ?? null,
    };
  }, [booleanPreview, explodeFactor, project.nodes]);

  const handleUpdateNode = useCallback(
    (nodeId: string, updater: (n: SceneNode) => SceneNode, recordHistory = true) => {
      commitProject(
        (prev) => ({
          ...prev,
          nodes: prev.nodes.map((n) => (n.id === nodeId ? updater(n) : n)),
        }),
        recordHistory
      );
    },
    [commitProject]
  );

  const handleAddNode = useCallback(
    (node: SceneNode) => {
      commitProject((prev) => ({
        ...prev,
        nodes: [...prev.nodes, node],
      }));
      setSelection({ nodeId: node.id, subType: 'object' });
      showToast(`已添加: ${node.name}`);
    },
    [commitProject, showToast]
  );

  const handleAddPrimitive = useCallback(
    (shape: PrimitiveShape) => {
      const names: Record<PrimitiveShape, string> = {
        box: '立方体',
        cylinder: '圆柱体',
        cone: '圆锥体',
        sphere: '球体',
        torus: '圆环体',
        prism: '六棱柱',
      };
      const offsetX = (Math.random() - 0.5) * 0.4;
      const offsetZ = (Math.random() - 0.5) * 0.4;
      const yPos = shape === 'torus' ? 0.55 : 0.4;
      const newNode: SceneNode = {
        id: uid('prim'),
        name: names[shape],
        kind: 'primitive',
        shape,
        parentId: null,
        layerId: activeLayerId,
        visible: true,
        locked: false,
        position: [Number(offsetX.toFixed(2)), yPos, Number(offsetZ.toFixed(2))],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        color: '#38BDF8',
        roughness: 0.4,
        metalness: 0.45,
        params: {
          width: 0.8,
          height: 0.8,
          depth: 0.8,
          radiusTop: 0.4,
          radiusBottom: 0.4,
          radialSegments: 28,
          tubeRadius: 0.14,
          sides: 6,
        },
      };
      handleAddNode(newNode);
      setToolMode('move');
    },
    [activeLayerId, handleAddNode]
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      commitProject((prev) => {
        const toDelete = new Set<string>([nodeId]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const n of prev.nodes) {
            if (n.parentId && toDelete.has(n.parentId) && !toDelete.has(n.id)) {
              toDelete.add(n.id);
              changed = true;
            }
          }
        }
        return {
          ...prev,
          nodes: prev.nodes.filter((n) => !toDelete.has(n.id)),
        };
      });
      if (selection.nodeId === nodeId) {
        setSelection({ nodeId: null, subType: selectionMode });
      }
      showToast('已删除选中对象');
    },
    [commitProject, selection.nodeId, selectionMode, showToast]
  );

  // Split Assembly Group into Independent Top-Level Editable Parts
  const handleSplitGroup = useCallback(
    (groupId: string) => {
      const groupNode = project.nodes.find((n) => n.id === groupId && n.kind === 'group');
      if (!groupNode) return;
      const children = project.nodes.filter((n) => n.parentId === groupId);
      if (children.length === 0) {
        handleDeleteNode(groupId);
        return;
      }

      const parentMat = new THREE.Matrix4().compose(
        new THREE.Vector3(...groupNode.position),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...groupNode.rotation)),
        new THREE.Vector3(...groupNode.scale)
      );

      commitProject((prev) => {
        const updatedNodes = prev.nodes
          .filter((n) => n.id !== groupId)
          .map((n) => {
            if (n.parentId !== groupId) return n;
            const exp = n.explodeOffset ?? [0, 0, 0];
            const localPos = new THREE.Vector3(
              n.position[0] + exp[0] * explodeFactor,
              n.position[1] + exp[1] * explodeFactor,
              n.position[2] + exp[2] * explodeFactor
            );
            const localMat = new THREE.Matrix4().compose(
              localPos,
              new THREE.Quaternion().setFromEuler(new THREE.Euler(...n.rotation)),
              new THREE.Vector3(...n.scale)
            );
            const worldMat = new THREE.Matrix4().multiplyMatrices(parentMat, localMat);
            const wPos = new THREE.Vector3();
            const wQuat = new THREE.Quaternion();
            const wScale = new THREE.Vector3();
            worldMat.decompose(wPos, wQuat, wScale);
            const wEuler = new THREE.Euler().setFromQuaternion(wQuat);
            return {
              ...n,
              parentId: null,
              explodeOffset: [0, 0, 0] as [number, number, number],
              position: [wPos.x, wPos.y, wPos.z] as [number, number, number],
              rotation: [wEuler.x, wEuler.y, wEuler.z] as [number, number, number],
              scale: [wScale.x, wScale.y, wScale.z] as [number, number, number],
            };
          });
        return { ...prev, nodes: updatedNodes };
      });
      setExplodeFactor(0);
      setSelection({ nodeId: children[0].id, subType: 'object' });
      showToast(`已将「${groupNode.name}」拆分为 ${children.length} 个独立部件`);
    },
    [commitProject, explodeFactor, handleDeleteNode, project.nodes, showToast]
  );

  // Mirror Selected Node or Assembly across X/Y/Z axis
  const handleMirrorNode = useCallback(
    (nodeId: string, axis: 'x' | 'y' | 'z') => {
      const target = project.nodes.find((n) => n.id === nodeId);
      if (!target) return;

      const mirrorNodeData = (
        src: SceneNode,
        newId: string,
        newParentId: string | null,
        isRoot: boolean
      ): SceneNode => {
        const pos: [number, number, number] = [...src.position];
        const rot: [number, number, number] = [...src.rotation];
        const scale: [number, number, number] = [...src.scale];

        const idx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
        if (isRoot) {
          pos[idx] = -pos[idx];
          if (Math.abs(pos[idx]) < 0.01) {
            pos[idx] = axis === 'y' ? 0.5 : 1.0;
          }
          scale[idx] = -scale[idx];
        }

        // For sketches, mirror 2D/3D coordinates directly
        let sketchPoints = src.sketchPoints;
        if (src.kind === 'sketch' && src.sketchPoints) {
          sketchPoints = src.sketchPoints.map(([a, b]) => {
            if (axis === 'x') return [-a, b];
            if (axis === 'z') return [a, -b];
            return [a, b];
          });
        }
        let sketchPoints3D = src.sketchPoints3D;
        if (src.kind === 'sketch' && src.sketchPoints3D) {
          sketchPoints3D = src.sketchPoints3D.map(([x, y, z]) => [
            axis === 'x' ? -x : x,
            axis === 'y' ? -y : y,
            axis === 'z' ? -z : z,
          ]);
        }

        return {
          ...src,
          id: newId,
          name: isRoot ? `${src.name} (${axis.toUpperCase()}镜像)` : src.name,
          parentId: newParentId,
          position: pos,
          rotation: rot,
          scale,
          sketchPoints,
          sketchPoints3D,
        };
      };

      const newRootId = uid('mir');
      const created: SceneNode[] = [mirrorNodeData(target, newRootId, target.parentId, true)];
      if (target.kind === 'group') {
        const kids = project.nodes.filter((n) => n.parentId === target.id);
        for (const k of kids) {
          created.push(mirrorNodeData(k, uid('mirp'), newRootId, false));
        }
      }

      commitProject((prev) => ({
        ...prev,
        nodes: [...prev.nodes, ...created],
      }));
      setSelection({ nodeId: newRootId, subType: 'object' });
      showToast(`已生成 ${axis.toUpperCase()} 轴对称镜像`);
    },
    [commitProject, project.nodes, showToast]
  );

  const handleExtrudeSketch = useCallback(
    (nodeId: string, depth: number) => {
      handleUpdateNode(
        nodeId,
        (n) => {
          if (n.kind !== 'sketch' || !n.sketchPoints || n.sketchPoints.length < 3) return n;
          return {
            ...n,
            name: n.name.replace('(2D)', '').trim() + ' (挤出体)',
            kind: 'extrude',
            polygonPoints: n.sketchPoints.map(([x, y]) => [x, y]),
            extrudeDepth: depth,
            bevel: false,
            roughness: 0.45,
            metalness: 0.2,
          };
        },
        true
      );
      showToast(depth <= 1e-6 ? '已生成 0mm 零厚度平面' : '已将 2D 草图挤出为 3D 实体');
    },
    [handleUpdateNode, showToast]
  );

  const handleOffsetSketch = useCallback(
    (nodeId: string, distanceMeters: number) => {
      const target = project.nodes.find((n) => n.id === nodeId);
      if (!target) return;
      const res = buildOffsetSketchNode(target, distanceMeters, activeLayerId);
      if (!res.node) {
        showToast(res.reason ?? '偏移失败');
        return;
      }
      handleAddNode(res.node);
      showToast(
        `已生成偏移轮廓 (${distanceMeters >= 0 ? '外扩' : '内缩'} ${formatLength(Math.abs(distanceMeters), project.unit)})`
      );
    },
    [activeLayerId, handleAddNode, project.nodes, project.unit, showToast]
  );

  const handleFollowMe = useCallback(
    (profileId: string, pathId: string, smoothNormals: boolean) => {
      const profileNode = project.nodes.find((n) => n.id === profileId);
      const pathNode = project.nodes.find((n) => n.id === pathId);
      if (!profileNode || !pathNode) {
        showToast('请选择有效的截面与引导路径');
        return;
      }
      const meshData = buildFollowMeMesh(profileNode, pathNode, project.nodes, {
        smoothNormals,
        explodeFactor,
      });
      if (!meshData) {
        showToast('路径跟随生成失败，请检查截面与路径草图');
        return;
      }
      const newNode: SceneNode = {
        id: uid('fm'),
        name: `${profileNode.name} 沿路径`,
        kind: 'custom_mesh',
        parentId: null,
        layerId: activeLayerId,
        visible: true,
        locked: false,
        position: meshData.center,
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        color: '#38BDF8',
        roughness: 0.42,
        metalness: 0.25,
        positions: meshData.positions,
        indices: meshData.indices,
      };
      handleAddNode(newNode);
      setSelection({ nodeId: newNode.id, subType: 'object' });
      showToast(`已生成路径跟随实体「${newNode.name}」`);
    },
    [activeLayerId, explodeFactor, handleAddNode, project.nodes, showToast]
  );

  // 3D Solid Boolean CSG Operation (Subtract / Union / Intersect / Split)
  const handleBooleanOp = useCallback(
    (targetId: string, toolId: string, op: BooleanOpType, keepTool: boolean) => {
      if (targetId === toolId) return;
      const targetNode = project.nodes.find((n) => n.id === targetId);
      const toolNode = project.nodes.find((n) => n.id === toolId);
      if (!targetNode || !toolNode || !isSolidMeshNode(targetNode) || !isSolidMeshNode(toolNode)) {
        showToast('请选择两个有效的 3D 实体执行布尔运算');
        return;
      }

      const toCustomMeshNode = (
        base: SceneNode,
        name: string,
        mesh: { positions: number[]; center: [number, number, number] },
        colorOverride?: string
      ): SceneNode => ({
        ...base,
        name,
        kind: 'custom_mesh',
        parentId: null,
        position: mesh.center,
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        explodeOffset: [0, 0, 0],
        color: colorOverride ?? base.color,
        shape: undefined,
        params: undefined,
        polygonPoints: undefined,
        extrudeDepth: undefined,
        lathePoints: undefined,
        curvePoints: undefined,
        positions: mesh.positions,
        indices: undefined,
      });

      if (op === 'split') {
        const splitRes = runBooleanSplitCSG(targetNode, toolNode, project.nodes, explodeFactor);
        if (!splitRes?.intersection) {
          showToast('两个实体未产生有效相交区域，请移动使其重叠后再拆分');
          return;
        }
        const hasA = Boolean(splitRes.aMinusB);
        const hasB = !keepTool && Boolean(splitRes.bMinusA);
        const pieceCount = (hasA ? 1 : 0) + 1 + (hasB ? 1 : 0);
        if (pieceCount < 2) {
          showToast('目标实体完全位于工具实体内部，取消勾选「保留工具实体 B」后可拆出空腔');
          return;
        }

        commitProject((prev) => {
          const nextNodes: SceneNode[] = [];
          for (const n of prev.nodes) {
            if (n.id === targetId) {
              if (hasA) {
                nextNodes.push(
                  toCustomMeshNode(n, `${targetNode.name} (拆分余部)`, splitRes.aMinusB!)
                );
                nextNodes.push(
                  toCustomMeshNode(
                    { ...n, id: uid('split') },
                    `${targetNode.name} ∩ ${toolNode.name}`,
                    splitRes.intersection!,
                    '#F59E0B'
                  )
                );
              } else {
                nextNodes.push(
                  toCustomMeshNode(n, `${targetNode.name} (内芯)`, splitRes.intersection!)
                );
              }
            } else if (n.id === toolId) {
              if (keepTool) {
                nextNodes.push(n);
              } else if (hasB) {
                nextNodes.push(
                  toCustomMeshNode(
                    n,
                    hasA ? `${toolNode.name} (拆分余部)` : `${toolNode.name} (外壳)`,
                    splitRes.bMinusA!
                  )
                );
              }
            } else {
              nextNodes.push(n);
            }
          }
          return { ...prev, nodes: nextNodes };
        });

        setBooleanPreview((p) => ({ ...p, enabled: false }));
        setSelection({ nodeId: targetId, subType: 'object' });
        showToast(`已拆分为 ${pieceCount} 个独立实体，可分别选中拖动`);
        return;
      }

      const result = runBooleanCSG(targetNode, toolNode, project.nodes, op, explodeFactor);
      if (!result || result.positions.length < 9) {
        showToast('两个实体未产生有效运算区域，请移动使其重叠后再试');
        return;
      }

      const nextName =
        op === 'subtract'
          ? `${targetNode.name.replace(/ \(开孔\)$/, '')} (开孔)`
          : op === 'union'
            ? `${targetNode.name} + ${toolNode.name}`
            : `${targetNode.name} ∩ ${toolNode.name}`;

      commitProject((prev) => ({
        ...prev,
        nodes: prev.nodes
          .filter((n) => keepTool || n.id !== toolId)
          .map((n) => (n.id === targetId ? toCustomMeshNode(n, nextName, result) : n)),
      }));

      setBooleanPreview((p) => ({ ...p, enabled: false }));
      setSelection({ nodeId: targetId, subType: 'object' });
      const label = op === 'subtract' ? '差集开孔' : op === 'union' ? '并集合并' : '交集提取';
      showToast(`已完成${label}运算`);
    },
    [commitProject, explodeFactor, project.nodes, showToast]
  );

  // AI Generation Handler
  const handleAIGenerate = useCallback(
    async (prompt: string, targetMode: 'auto' | '3d' | '2d') => {
      setAiLoading(true);
      setAiError(null);
      try {
        const res = await fetch('/api/ai/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, targetMode, unit: project.unit }),
        });
        const rawText = await res.text();
        const contentType = res.headers.get('content-type') || '';
        let data: Record<string, unknown> | null = null;
        try {
          data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
        } catch {
          if (res.redirected || contentType.includes('text/html') || rawText.trimStart().startsWith('<')) {
            throw new Error(
              `预览会话已过期或请求被重定向为网页 (${res.status})，请刷新整个浏览器页面后重试。`
            );
          }
          throw new Error(
            `服务端返回了非 JSON 数据 (HTTP ${res.status} · ${contentType || '未知类型'})，请刷新页面后重试。`
          );
        }
        if (!res.ok || !data) {
          const errMsg = typeof data?.error === 'string' ? data.error : `AI 生成请求失败 (HTTP ${res.status})`;
          throw new Error(errMsg);
        }
        const aiResp = data as unknown as AICadResponse;
        const { nodes: newNodes, rootId } = convertAIResponseToNodes(aiResp, activeLayerId);
        if (newNodes.length === 0) {
          throw new Error('AI 未能生成有效几何节点，请尝试换种描述方式。');
        }
        commitProject((prev) => ({
          ...prev,
          nodes: [...prev.nodes, ...newNodes],
        }));
        if (rootId) {
          setSelection({ nodeId: rootId, subType: 'object' });
          setTimeout(() => viewportRef.current?.focusSelection(rootId), 80);
        }
        setActiveDrawer('parts');
        showToast(`AI 已生成: ${aiResp.assemblyName}`);
      } catch (err) {
        setAiError(err instanceof Error ? err.message : '生成失败，请重试');
      } finally {
        setAiLoading(false);
      }
    },
    [activeLayerId, commitProject, project.unit, showToast]
  );

  // Keyboard shortcuts for desktop CAD efficiency
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selection.nodeId) {
          e.preventDefault();
          handleDeleteNode(selection.nodeId);
        }
      } else if (e.key.toLowerCase() === 'h') {
        setZenMode((z) => !z);
      } else if (e.key.toLowerCase() === 'g') {
        setToolMode('move');
      } else if (e.key.toLowerCase() === 'r') {
        setToolMode('rotate');
      } else if (e.key.toLowerCase() === 'p') {
        setToolMode('push_pull');
      } else if (e.key === 'Escape') {
        setToolMode('select');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleDeleteNode, handleRedo, handleUndo, selection.nodeId]);

  const handleAddLayer = (name: string, color: string) => {
    const newLayer: Layer = { id: uid('layer'), name, color, visible: true, locked: false };
    commitProject((prev) => ({ ...prev, layers: [...prev.layers, newLayer] }));
    setActiveLayerId(newLayer.id);
  };

  const handleUpdateLayer = (id: string, patch: Partial<Layer>) => {
    commitProject((prev) => ({
      ...prev,
      layers: prev.layers.map((l) => (l.id === id ? { ...l, ...patch } : l)),
    }));
  };

  const handleAssignSelectionToLayer = (layerId: string) => {
    if (!selection.nodeId) return;
    handleUpdateNode(selection.nodeId, (n) => ({ ...n, layerId }), true);
    showToast('已移动至目标图层');
  };

  const handleAddMeasurement = useCallback(
    (m: MeasurementRecord) => {
      commitProject((prev) => ({
        ...prev,
        measurements: [...prev.measurements, m],
      }));
    },
    [commitProject]
  );

  const handleAddGuide = useCallback(
    (g: GuideLineRecord) => {
      commitProject((prev) => ({
        ...prev,
        guides: [...(prev.guides ?? []), g],
      }));
      setLastGuideId(g.id);
      setViewportDimSpec(null);
      showToast(`已创建卷尺参考线 (${formatLength(g.distanceMeters, project.unit)})`);
    },
    [commitProject, project.unit, showToast]
  );

  const handleDeleteGuide = useCallback(
    (id: string) => {
      commitProject((prev) => ({
        ...prev,
        guides: (prev.guides ?? []).filter((g) => g.id !== id),
      }));
      if (lastGuideId === id) setLastGuideId(null);
    },
    [commitProject, lastGuideId]
  );

  const handleApplyDimension = useCallback(
    (patch: {
      widthMeters?: number;
      heightMeters?: number;
      lengthMeters?: number;
      radiusMeters?: number;
      angleDeg?: number;
      sides?: number;
    }) => {
      if (viewportRef.current?.applyDimensionInput(patch)) {
        return;
      }
      if (selectedNode?.kind === 'sketch') {
        handleUpdateNode(selectedNode.id, (n) => applySketchDimensionEdit(n, patch), true);
        showToast('已应用尺寸与角度');
        return;
      }
      if (lastGuideId && typeof patch.lengthMeters === 'number') {
        const nextDist = Math.max(0.005, patch.lengthMeters);
        commitProject((prev) => ({
          ...prev,
          guides: (prev.guides ?? []).map((g) => {
            if (g.id !== lastGuideId || !g.origin || !g.dir) return g;
            const orig = new THREE.Vector3(...g.origin);
            const dir = new THREE.Vector3(...g.dir).normalize();
            if (g.kind === 'parallel') {
              const oldMid = orig.clone().addScaledVector(dir, g.distanceMeters);
              const newMid = orig.clone().addScaledVector(dir, nextDist);
              const shift = newMid.sub(oldMid);
              return {
                ...g,
                distanceMeters: nextDist,
                p1: [g.p1[0] + shift.x, g.p1[1] + shift.y, g.p1[2] + shift.z],
                p2: [g.p2[0] + shift.x, g.p2[1] + shift.y, g.p2[2] + shift.z],
              };
            }
            const nextP2 = orig.clone().addScaledVector(dir, nextDist);
            return {
              ...g,
              distanceMeters: nextDist,
              p2: [nextP2.x, nextP2.y, nextP2.z],
            };
          }),
        }));
        showToast(`已调整参考线距离为 ${formatLength(nextDist, project.unit)}`);
      }
    },
    [commitProject, handleUpdateNode, lastGuideId, project.unit, selectedNode, showToast]
  );

  const handleCreateBlankProject = () => {
    const blank: CADProject = {
      id: uid('proj'),
      name: '未命名 2D/3D 工程',
      updatedAt: Date.now(),
      unit: project.unit,
      layers: [{ id: 'layer_default', name: '01 默认图层', color: '#38BDF8', visible: true, locked: false }],
      nodes: [],
      measurements: [],
      guides: [],
    };
    setProject(blank);
    setActiveLayerId('layer_default');
    setHistoryPast([]);
    setHistoryFuture([]);
    setSelection({ nodeId: null, subType: 'object' });
    showToast('已创建空白工程');
  };

  const handleCreateStarterProject = () => {
    const starter = { ...createStarterProject(), id: uid('proj'), name: '精密悬臂支架工程 (副本)' };
    setProject(starter);
    setActiveLayerId(starter.layers[0].id);
    setHistoryPast([]);
    setHistoryFuture([]);
    setSelection({ nodeId: null, subType: 'object' });
    showToast('已载入示例装配体');
  };

  const handleLoadProject = async (id: string) => {
    const loaded = await loadProjectFromDB(id);
    if (loaded) {
      setProject(loaded);
      if (loaded.layers[0]) setActiveLayerId(loaded.layers[0].id);
      setHistoryPast([]);
      setHistoryFuture([]);
      setSelection({ nodeId: null, subType: 'object' });
      showToast(`已打开: ${loaded.name}`);
    }
  };

  const handleDeleteProject = async (id: string) => {
    await deleteProjectFromDB(id);
    const list = await listProjectsFromDB();
    setProjectsList(list);
    if (id === project.id && list.length > 0) {
      setProject(list[0]);
    }
  };

  const handleImportFile = async (file: File) => {
    try {
      const { project: imported, format } = await parseImportedCADFile(file, project.unit);
      setProject(imported);
      if (imported.layers[0]) setActiveLayerId(imported.layers[0].id);
      setHistoryPast([]);
      setHistoryFuture([]);
      const rootGroup = imported.nodes.find((n) => n.kind === 'group' && !n.parentId);
      const focusId = rootGroup?.id ?? imported.nodes[0]?.id ?? null;
      setSelection({ nodeId: focusId, subType: 'object' });
      setTimeout(() => viewportRef.current?.focusSelection(focusId), 80);
      const label = format === 'json' ? '工程' : `${format.toUpperCase()} 模型`;
      showToast(`已导入${label}: ${imported.name} (${imported.nodes.length} 节点)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '请检查文件格式是否正确';
      showToast(`导入失败：${msg}`);
    }
  };

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#0B0E14] text-slate-100">
      <TopBar
        projectName={project.name}
        canUndo={historyPast.length > 0}
        canRedo={historyFuture.length > 0}
        projection={projection}
        shadeMode={shadeMode}
        unit={project.unit}
        zenMode={zenMode}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onToggleProjection={() =>
          setProjection((p) => (p === 'perspective' ? 'orthographic' : 'perspective'))
        }
        onCameraPreset={(preset: CameraPreset) => viewportRef.current?.setCameraPreset(preset)}
        onFocusScene={() => viewportRef.current?.focusSelection(selection.nodeId)}
        onChangeShadeMode={setShadeMode}
        onChangeUnit={(u: UnitSystem) => commitProject((prev) => ({ ...prev, unit: u }), false)}
        onCapturePNG={() => viewportRef.current?.capturePNG()}
        onToggleZen={() => setZenMode((z) => !z)}
      />

      <OfflineIndicator />

      <main className="w-full h-full">
        <CADViewport
          ref={viewportRef}
          nodes={project.nodes}
          layers={project.layers}
          activeLayerId={activeLayerId}
          selection={selection}
          toolMode={toolMode}
          selectionMode={selectionMode}
          shadeMode={shadeMode}
          projection={projection}
          sketchPlane={sketchPlane}
          polygonSides={polygonSides}
          snapEnabled={snapEnabled}
          explodeFactor={explodeFactor}
          unit={project.unit}
          measurements={project.measurements}
          guides={project.guides ?? []}
          booleanPreview={booleanPreviewRender}
          onSelect={setSelection}
          onUpdateNode={handleUpdateNode}
          onAddNode={handleAddNode}
          onAddMeasurement={handleAddMeasurement}
          onDeleteMeasurement={(id) =>
            commitProject((prev) => ({
              ...prev,
              measurements: prev.measurements.filter((m) => m.id !== id),
            }))
          }
          onAddGuide={handleAddGuide}
          onDeleteGuide={handleDeleteGuide}
          onToolHintChange={({ cursorPos: cp, liveDelta: ld }) => {
            setCursorPos(cp);
            setLiveDelta(ld);
          }}
          onActiveDimensionChange={setViewportDimSpec}
          onToast={showToast}
        />
      </main>

      <BottomDock
        toolMode={toolMode}
        selectionMode={selectionMode}
        sketchPlane={sketchPlane}
        snapEnabled={snapEnabled}
        unit={project.unit}
        selection={selection}
        selectedNode={selectedNode}
        activeDrawer={activeDrawer}
        cursorPos={cursorPos}
        liveDelta={liveDelta}
        activeDimSpec={activeDimSpec}
        zenMode={zenMode}
        onChangeTool={setToolMode}
        onChangeSelectionMode={setSelectionMode}
        onChangeSketchPlane={setSketchPlane}
        onToggleSnap={() => setSnapEnabled((s) => !s)}
        onAddPrimitive={handleAddPrimitive}
        onMirrorSelected={(axis) => selection.nodeId && handleMirrorNode(selection.nodeId, axis)}
        onSplitSelected={() => selection.nodeId && handleSplitGroup(selection.nodeId)}
        onOpenSolidTools={() => setActiveDrawer('inspector')}
        onDeleteSelected={() => selection.nodeId && handleDeleteNode(selection.nodeId)}
        onToggleDrawer={setActiveDrawer}
        onApplyDimension={handleApplyDimension}
      />

      <InspectorDrawer
        activeDrawer={activeDrawer}
        project={project}
        projectsList={projectsList}
        activeLayerId={activeLayerId}
        selectedNode={selectedNode}
        selection={selection}
        explodeFactor={explodeFactor}
        polygonSides={polygonSides}
        onClose={() => setActiveDrawer(null)}
        onSwitchTab={setActiveDrawer}
        onSelectNode={(id) => {
          setSelection({ nodeId: id, subType: 'object' });
          viewportRef.current?.focusSelection(id);
        }}
        onUpdateNode={handleUpdateNode}
        onDeleteNode={handleDeleteNode}
        onSplitGroup={handleSplitGroup}
        onMirrorNode={handleMirrorNode}
        onExtrudeSketch={handleExtrudeSketch}
        onOffsetSketch={handleOffsetSketch}
        onFollowMe={handleFollowMe}
        onBooleanOp={handleBooleanOp}
        booleanPreview={booleanPreview}
        booleanPreviewValid={Boolean(
          (booleanPreviewRender?.pieces && booleanPreviewRender.pieces.length >= 2) ||
            (booleanPreviewRender?.positions && booleanPreviewRender.positions.length >= 9)
        )}
        onChangeBooleanPreview={setBooleanPreview}
        onExplodeChange={setExplodeFactor}
        onChangePolygonSides={setPolygonSides}
        onAddLayer={handleAddLayer}
        onUpdateLayer={handleUpdateLayer}
        onSetActiveLayer={setActiveLayerId}
        onAssignSelectionToLayer={handleAssignSelectionToLayer}
        onDeleteMeasurement={(id) =>
          commitProject((prev) => ({
            ...prev,
            measurements: prev.measurements.filter((m) => m.id !== id),
          }))
        }
        onClearMeasurements={() =>
          commitProject((prev) => ({ ...prev, measurements: [] }))
        }
        onDeleteGuide={handleDeleteGuide}
        onClearGuides={() => {
          commitProject((prev) => ({ ...prev, guides: [] }));
          setLastGuideId(null);
        }}
        onAIGenerate={handleAIGenerate}
        aiLoading={aiLoading}
        aiError={aiError}
        onExportGLB={async () => {
          await exportSceneToGLB(project.nodes, project.layers, project.name);
          showToast('已导出 GLB 模型');
        }}
        onExportOBJ={() => {
          exportSceneToOBJ(project.nodes, project.layers, project.name);
          showToast('已导出 OBJ 模型');
        }}
        onExportSTL={() => {
          exportSceneToSTL(project.nodes, project.layers, project.name);
          showToast('已导出 STL 3D打印模型');
        }}
        onExportSVG={(view) => {
          exportProjectToSVG(project.nodes, project.layers, project.measurements, project.unit, view, project.name);
          showToast(`已导出 ${view.toUpperCase()} 矢量 SVG 图纸`);
        }}
        onExportJSON={() => {
          exportProjectToJSON(JSON.stringify(project, null, 2), project.name);
          showToast('已导出 JSON 工程文件');
        }}
        onImportFile={handleImportFile}
        onCreateBlankProject={handleCreateBlankProject}
        onCreateStarterProject={handleCreateStarterProject}
        onLoadProject={handleLoadProject}
        onDeleteProject={handleDeleteProject}
        onRenameProject={(name) => commitProject((prev) => ({ ...prev, name }), false)}
      />

      {toast && (
        <div className="fixed bottom-[176px] left-1/2 -translate-x-1/2 z-50 rounded-xl bg-[#161B26] border border-cyan-500/40 px-4 py-2 text-xs font-medium text-cyan-200 shadow-2xl whitespace-nowrap max-w-[92vw] truncate">
          {toast}
        </div>
      )}
    </div>
  );
}
