import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  ActiveDimensionSpec,
  BooleanPreviewRenderData,
  CameraPreset,
  CameraProjection,
  GuideLineRecord,
  Layer,
  MeasurementRecord,
  SceneNode,
  SelectionMode,
  SelectionState,
  ShadeMode,
  SketchPlane,
  SnapKind,
  ToolMode,
  UnitSystem,
} from '../types/cad';
import {
  applyPushPullToNode,
  buildCleanEdgesGeometry,
  buildNodeGeometry,
  buildSketchOutlinePoints,
  collectCoplanarFaceTriangles,
  extractTriangleDetail,
  findNearestHardEdge,
  getSurfaceTangentBasis,
  uid,
} from '../utils/cadGeometry';
import { formatLength } from '../utils/units';
import {
  applyExtendToSketchNode,
  buildFollowMeMesh,
  buildOffsetSketchNode,
  computeSignedOffsetDistance2D,
  CoplanarFaceLoop,
  ExtendSegment3D,
  extractCoplanarBoundaryLoop,
  findBestExtendCandidate,
  isValidFollowMePath,
  isValidFollowMeProfile,
  loop2DToWorld3D,
  offsetPolygon2D,
} from '../utils/offsetAndSweep';

export interface CADViewportHandle {
  setCameraPreset: (preset: CameraPreset) => void;
  focusSelection: (nodeId?: string | null) => void;
  capturePNG: () => void;
  applyDimensionInput: (patch: {
    widthMeters?: number;
    heightMeters?: number;
    lengthMeters?: number;
    radiusMeters?: number;
    angleDeg?: number;
    sides?: number;
  }) => boolean;
}

interface CADViewportProps {
  nodes: SceneNode[];
  layers: Layer[];
  activeLayerId: string;
  selection: SelectionState;
  toolMode: ToolMode;
  selectionMode: SelectionMode;
  shadeMode: ShadeMode;
  projection: CameraProjection;
  sketchPlane: SketchPlane;
  polygonSides: number;
  snapEnabled: boolean;
  explodeFactor: number;
  unit: UnitSystem;
  measurements: MeasurementRecord[];
  guides: GuideLineRecord[];
  booleanPreview?: BooleanPreviewRenderData | null;
  onSelect: (sel: SelectionState) => void;
  onUpdateNode: (nodeId: string, updater: (node: SceneNode) => SceneNode, commitHistory?: boolean) => void;
  onAddNode: (node: SceneNode) => void;
  onAddMeasurement: (m: MeasurementRecord) => void;
  onDeleteMeasurement?: (id: string) => void;
  onAddGuide: (g: GuideLineRecord) => void;
  onDeleteGuide?: (id: string) => void;
  onToolHintChange: (hint: { cursorPos: [number, number, number] | null; liveDelta: string | null }) => void;
  onActiveDimensionChange?: (spec: ActiveDimensionSpec | null) => void;
  onToast?: (message: string) => void;
}

interface ProjectedLabel {
  id: string;
  x: number;
  y: number;
  text: string;
  kind: 'measurement' | 'guide';
}

interface SnapSegment {
  a: THREE.Vector3;
  b: THREE.Vector3;
  id?: string;
  nodeId?: string;
}

interface CrosshairOverlayState {
  active: boolean;
  fingerX: number;
  fingerY: number;
  aimX: number;
  aimY: number;
  snapLabel: string | null;
  snapColor: string;
  modeLabel: string | null;
}

const CROSSHAIR_HOLD_MS = 260;
const CROSSHAIR_OFFSET_Y = 72;

interface SnapCacheData {
  endpoints: THREE.Vector3[];
  midpoints: THREE.Vector3[];
  centers: THREE.Vector3[];
  edges: SnapSegment[];
  guides: SnapSegment[];
}

interface SnapResult {
  point: THREE.Vector3;
  kind: SnapKind;
  label: string;
  edge?: [THREE.Vector3, THREE.Vector3];
}

const SNAP_COLORS: Record<SnapKind, string> = {
  endpoint: '#06B6D4',
  midpoint: '#10B981',
  center: '#E879F9',
  edge: '#F59E0B',
  guide: '#38BDF8',
  grid: '#64748B',
  surface: '#94A3B8',
};

const SNAP_LABELS: Record<SnapKind, string> = {
  endpoint: '端点',
  midpoint: '中点',
  center: '圆心',
  edge: '边线',
  guide: '参考线',
  grid: '网格',
  surface: '表面',
};

const _vec3A = new THREE.Vector3();
const _vec3B = new THREE.Vector3();
const _vec3C = new THREE.Vector3();
const _raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

function getPlaneNormal(plane: SketchPlane): THREE.Vector3 {
  if (plane === 'XY') return new THREE.Vector3(0, 0, 1);
  if (plane === 'YZ') return new THREE.Vector3(1, 0, 0);
  return new THREE.Vector3(0, 1, 0);
}

function getDominantSketchPlane(normal: THREE.Vector3): SketchPlane {
  const ax = Math.abs(normal.x);
  const ay = Math.abs(normal.y);
  const az = Math.abs(normal.z);
  if (ay >= ax && ay >= az) return 'XZ';
  if (az >= ax && az >= ay) return 'XY';
  return 'YZ';
}

function worldToPlane2D(p: THREE.Vector3, plane: SketchPlane): [number, number] {
  if (plane === 'XZ') return [p.x, -p.z];
  if (plane === 'YZ') return [-p.z, p.y];
  return [p.x, p.y];
}

function plane2DToWorld(a: number, b: number, plane: SketchPlane, planeOffset = 0): THREE.Vector3 {
  if (plane === 'XZ') return new THREE.Vector3(a, planeOffset + 0.004, -b);
  if (plane === 'YZ') return new THREE.Vector3(planeOffset + 0.004, b, -a);
  return new THREE.Vector3(a, b, planeOffset + 0.004);
}

function getPlaneOffsetFromWorld(p: THREE.Vector3, plane: SketchPlane): number {
  if (plane === 'XZ') return p.y;
  if (plane === 'YZ') return p.x;
  return p.z;
}

function pushUniquePoint(list: THREE.Vector3[], seen: Set<string>, pt: THREE.Vector3) {
  const key = `${Math.round(pt.x * 2000)},${Math.round(pt.y * 2000)},${Math.round(pt.z * 2000)}`;
  if (!seen.has(key)) {
    seen.add(key);
    list.push(pt.clone());
  }
}

/**
 * Detects circular edge loops (e.g. cylindrical rims or CSG drilled holes) and extracts their centers.
 */
function extractCircularLoopCenters(
  edgesPos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  worldMatrix: THREE.Matrix4
): THREE.Vector3[] {
  const count = edgesPos.count;
  if (count < 16 || count > 2400) return [];
  const keyOf = (v: THREE.Vector3) =>
    `${Math.round(v.x * 1000)},${Math.round(v.y * 1000)},${Math.round(v.z * 1000)}`;

  const adj = new Map<string, { pos: THREE.Vector3; neighbors: string[] }>();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();

  for (let i = 0; i < count; i += 2) {
    a.fromBufferAttribute(edgesPos, i).applyMatrix4(worldMatrix);
    b.fromBufferAttribute(edgesPos, i + 1).applyMatrix4(worldMatrix);
    if (a.distanceToSquared(b) < 1e-8) continue;
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (!adj.has(ka)) adj.set(ka, { pos: a.clone(), neighbors: [] });
    if (!adj.has(kb)) adj.set(kb, { pos: b.clone(), neighbors: [] });
    adj.get(ka)!.neighbors.push(kb);
    adj.get(kb)!.neighbors.push(ka);
  }

  const visited = new Set<string>();
  const foundCenters: THREE.Vector3[] = [];

  for (const [startKey, startNode] of adj.entries()) {
    if (visited.has(startKey) || startNode.neighbors.length !== 2) continue;
    const loopPts: THREE.Vector3[] = [];
    let cur: string | undefined = startKey;
    let prev: string | undefined = undefined;
    let closed = false;

    for (let step = 0; step < 128 && cur; step++) {
      visited.add(cur);
      const entry = adj.get(cur);
      if (!entry) break;
      loopPts.push(entry.pos);
      if (entry.neighbors.length !== 2) break;
      const next: string = entry.neighbors[0] === prev ? entry.neighbors[1] : entry.neighbors[0];
      if (next === startKey) {
        closed = true;
        break;
      }
      if (visited.has(next)) break;
      prev = cur;
      cur = next;
    }

    if (!closed || loopPts.length < 10) continue;

    const centroid = new THREE.Vector3();
    for (const p of loopPts) centroid.add(p);
    centroid.divideScalar(loopPts.length);

    let rSum = 0;
    const radii = loopPts.map((p) => {
      const r = p.distanceTo(centroid);
      rSum += r;
      return r;
    });
    const avgR = rSum / loopPts.length;
    if (avgR < 0.01) continue;

    // Check coplanarity & constant radius
    const v1 = new THREE.Vector3().subVectors(loopPts[0], centroid);
    const v2 = new THREE.Vector3().subVectors(loopPts[Math.floor(loopPts.length / 3)], centroid);
    const normal = new THREE.Vector3().crossVectors(v1, v2).normalize();
    if (normal.lengthSq() < 0.5) continue;

    let isCircle = true;
    for (let i = 0; i < loopPts.length; i++) {
      if (Math.abs(radii[i] - avgR) > avgR * 0.04 + 0.002) {
        isCircle = false;
        break;
      }
      const planeErr = Math.abs(loopPts[i].clone().sub(centroid).dot(normal));
      if (planeErr > 0.003) {
        isCircle = false;
        break;
      }
    }

    if (isCircle) {
      foundCenters.push(centroid);
    }
  }

  return foundCenters;
}

export const CADViewport = React.forwardRef<CADViewportHandle, CADViewportProps>(function CADViewport(
  props,
  ref
) {
  const {
    nodes,
    layers,
    activeLayerId,
    selection,
    toolMode,
    selectionMode,
    shadeMode,
    projection,
    sketchPlane,
    polygonSides,
    snapEnabled,
    explodeFactor,
    unit,
    measurements,
    guides,
    booleanPreview,
    onSelect,
    onUpdateNode,
    onAddNode,
    onAddMeasurement,
    onDeleteMeasurement,
    onAddGuide,
    onDeleteGuide,
    onToolHintChange,
    onActiveDimensionChange,
  } = props;

  const mountRef = useRef<HTMLDivElement>(null);
  const [contextLost, setContextLost] = useState(false);
  const [dimLabels, setDimLabels] = useState<ProjectedLabel[]>([]);
  const [polylinePoints, setPolylinePoints] = useState<[number, number, number][]>([]);
  const [polylineSurfaceNormal, setPolylineSurfaceNormal] = useState<[number, number, number] | null>(null);
  const [polylineIs3D, setPolylineIs3D] = useState(false);
  const [followProfileId, setFollowProfileId] = useState<string | null>(null);
  const [moveSubMode, setMoveSubMode] = useState<'gizmo' | 'base_point'>('gizmo');
  const [moveBasePoint, setMoveBasePoint] = useState<[number, number, number] | null>(null);
  const [extendPickBoundary, setExtendPickBoundary] = useState(false);
  const [extendBoundaryId, setExtendBoundaryId] = useState<string | null>(null);
  const [crosshair, setCrosshair] = useState<CrosshairOverlayState>({
    active: false,
    fingerX: 0,
    fingerY: 0,
    aimX: 0,
    aimY: 0,
    snapLabel: null,
    snapColor: '#22D3EE',
    modeLabel: null,
  });

  // Mutable refs for event handlers inside Three.js lifecycle
  const propsRef = useRef(props);
  propsRef.current = props;

  const sceneRef = useRef<THREE.Scene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const perspCamRef = useRef<THREE.PerspectiveCamera | null>(null);
  const orthoCamRef = useRef<THREE.OrthographicCamera | null>(null);
  const activeCamRef = useRef<THREE.PerspectiveCamera | THREE.OrthographicCamera | null>(null);
  const orbitRef = useRef<OrbitControls | null>(null);
  const transformRef = useRef<TransformControls | null>(null);
  const cadRootRef = useRef<THREE.Group | null>(null);
  const nodeObjectsRef = useRef<Map<string, THREE.Object3D>>(new Map());
  const overlayGroupRef = useRef<THREE.Group | null>(null);
  const measureGroupRef = useRef<THREE.Group | null>(null);
  const guideGroupRef = useRef<THREE.Group | null>(null);
  const previewGroupRef = useRef<THREE.Group | null>(null);
  const booleanPreviewGroupRef = useRef<THREE.Group | null>(null);
  const snapMarkerRef = useRef<THREE.Mesh | null>(null);
  const requestRenderRef = useRef<() => void>(() => {});
  const snapCacheRef = useRef<SnapCacheData>({
    endpoints: [],
    midpoints: [],
    centers: [],
    edges: [],
    guides: [],
  });
  const tapeDraftRef = useRef<{
    waitingSecond: boolean;
    start: THREE.Vector3 | null;
    lastHover: THREE.Vector3 | null;
    baseEdge?: [THREE.Vector3, THREE.Vector3];
    planeNormal: THREE.Vector3;
    clearPreview: () => void;
  }>({
    waitingSecond: false,
    start: null,
    lastHover: null,
    planeNormal: new THREE.Vector3(0, 1, 0),
    clearPreview: () => {},
  });
  const animGoalRef = useRef<{
    active: boolean;
    pos: THREE.Vector3;
    target: THREE.Vector3;
    orthoSize?: number;
  }>({ active: false, pos: new THREE.Vector3(), target: new THREE.Vector3() });

  // Polyline ref for imperative access inside canvas pointer events
  const polylineRef = useRef<[number, number, number][]>([]);
  polylineRef.current = polylinePoints;
  const polylineIs3DRef = useRef(false);
  polylineIs3DRef.current = polylineIs3D;
  const polylineNormalRef = useRef<[number, number, number] | null>(null);
  polylineNormalRef.current = polylineSurfaceNormal;

  const followProfileIdRef = useRef<string | null>(null);
  followProfileIdRef.current = followProfileId;
  const followHoverPathRef = useRef<string | null>(null);
  const transformPivotRef = useRef<THREE.Object3D | null>(null);
  const transformDragRef = useRef<{
    active: boolean;
    nodeId: string | null;
    mode: 'translate' | 'rotate' | 'scale';
    pivotStartPos: THREE.Vector3;
    pivotStartQuat: THREE.Quaternion;
    pivotStartScale: THREE.Vector3;
    objStartWorldPos: THREE.Vector3;
    objStartWorldQuat: THREE.Quaternion;
    objStartLocalScale: THREE.Vector3;
    parentWorldInv: THREE.Matrix4;
  }>({
    active: false,
    nodeId: null,
    mode: 'translate',
    pivotStartPos: new THREE.Vector3(),
    pivotStartQuat: new THREE.Quaternion(),
    pivotStartScale: new THREE.Vector3(1, 1, 1),
    objStartWorldPos: new THREE.Vector3(),
    objStartWorldQuat: new THREE.Quaternion(),
    objStartLocalScale: new THREE.Vector3(1, 1, 1),
    parentWorldInv: new THREE.Matrix4(),
  });
  const moveSubModeRef = useRef<'gizmo' | 'base_point'>('gizmo');
  moveSubModeRef.current = moveSubMode;
  const moveBasePointRef = useRef<THREE.Vector3 | null>(null);
  moveBasePointRef.current = moveBasePoint ? new THREE.Vector3(...moveBasePoint) : null;
  const extendPickBoundaryRef = useRef(false);
  extendPickBoundaryRef.current = extendPickBoundary;
  const extendBoundaryIdRef = useRef<string | null>(null);
  extendBoundaryIdRef.current = extendBoundaryId;
  const syncPivotRef = useRef<() => void>(() => {});
  const pushDraftRef = useRef<{
    active: boolean;
    nodeId: string;
    normalLocal: THREE.Vector3;
    label: string;
    lastDelta: number;
  }>({
    active: false,
    nodeId: '',
    normalLocal: new THREE.Vector3(0, 1, 0),
    label: '',
    lastDelta: 0.2,
  });
  const offsetDraftRef = useRef<{
    active: boolean;
    kind: 'sketch' | 'face';
    node?: SceneNode;
    faceLoop?: CoplanarFaceLoop;
    sourceLabel?: string;
    lastDistance: number;
    clearPreview: () => void;
  }>({
    active: false,
    kind: 'sketch',
    lastDistance: 0.1,
    clearPreview: () => {},
  });

  useEffect(() => {
    if (toolMode !== 'draw_polyline' && polylineRef.current.length > 0) {
      setPolylinePoints([]);
      setPolylineSurfaceNormal(null);
      setPolylineIs3D(false);
    }
    if (toolMode !== 'tape_measure' && tapeDraftRef.current.waitingSecond) {
      tapeDraftRef.current.waitingSecond = false;
      tapeDraftRef.current.start = null;
      tapeDraftRef.current.baseEdge = undefined;
      tapeDraftRef.current.clearPreview();
      propsRef.current.onActiveDimensionChange?.(null);
    }
    if (toolMode !== 'offset' && offsetDraftRef.current.active) {
      offsetDraftRef.current.active = false;
      offsetDraftRef.current.node = undefined;
      offsetDraftRef.current.faceLoop = undefined;
      offsetDraftRef.current.clearPreview();
      propsRef.current.onActiveDimensionChange?.(null);
    }
    if (toolMode !== 'push_pull' && pushDraftRef.current.active) {
      pushDraftRef.current.active = false;
      propsRef.current.onActiveDimensionChange?.(null);
    }
    if (toolMode !== 'move' && (moveSubModeRef.current !== 'gizmo' || moveBasePointRef.current)) {
      setMoveSubMode('gizmo');
      setMoveBasePoint(null);
      offsetDraftRef.current.clearPreview();
    }
    if (toolMode !== 'extend' && (extendPickBoundaryRef.current || extendBoundaryIdRef.current)) {
      setExtendPickBoundary(false);
      setExtendBoundaryId(null);
      offsetDraftRef.current.clearPreview();
    }
    if (toolMode === 'extend') {
      offsetDraftRef.current.clearPreview();
      propsRef.current.onToolHintChange({
        cursorPos: null,
        liveDelta: '延伸：点选或长按十字光标瞄准待延伸的线段端头',
      });
    }
    if (toolMode === 'follow_me') {
      const selNode = propsRef.current.nodes.find((n) => n.id === propsRef.current.selection.nodeId);
      if (selNode && isValidFollowMeProfile(selNode)) {
        setFollowProfileId(selNode.id);
        propsRef.current.onToolHintChange({
          cursorPos: null,
          liveDelta: `已选截面「${selNode.name}」· 请点选引导路径`,
        });
      } else {
        setFollowProfileId(null);
        propsRef.current.onToolHintChange({
          cursorPos: null,
          liveDelta: '路径跟随：请先点选闭合 2D 截面草图',
        });
      }
      followHoverPathRef.current = null;
    } else if (followProfileIdRef.current !== null || followHoverPathRef.current !== null) {
      setFollowProfileId(null);
      followHoverPathRef.current = null;
      offsetDraftRef.current.clearPreview();
    }
  }, [toolMode]);

  const finishPolyline = (closed: boolean) => {
    const pts = polylineRef.current;
    if (pts.length >= 2) {
      const is3D = polylineIs3DRef.current;
      if (is3D) {
        onAddNode({
          id: uid('sk'),
          name: closed ? '3D 表面闭合多边形' : '3D 表面多段线',
          kind: 'sketch',
          sketchType: 'polyline',
          sketchPlane,
          parentId: null,
          layerId: activeLayerId,
          visible: true,
          locked: false,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          color: '#22D3EE',
          roughness: 0.5,
          metalness: 0.1,
          sketchPoints3D: pts,
          surfaceNormal: polylineNormalRef.current ?? [0, 1, 0],
          closed: closed && pts.length >= 3,
        });
      } else {
        const pts2D = pts.map(([x, y, z]) => worldToPlane2D(new THREE.Vector3(x, y, z), sketchPlane));
        const planeOffset = getPlaneOffsetFromWorld(new THREE.Vector3(...pts[0]), sketchPlane);
        const pos: [number, number, number] =
          sketchPlane === 'XZ'
            ? [0, planeOffset, 0]
            : sketchPlane === 'YZ'
              ? [planeOffset, 0, 0]
              : [0, 0, planeOffset];
        onAddNode({
          id: uid('sk'),
          name: closed ? '闭合多边形草图' : '多段线草图',
          kind: 'sketch',
          sketchType: 'polyline',
          sketchPlane,
          parentId: null,
          layerId: activeLayerId,
          visible: true,
          locked: false,
          position: pos,
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          color: '#22D3EE',
          roughness: 0.5,
          metalness: 0.1,
          sketchPoints: pts2D,
          closed: closed && pts2D.length >= 3,
        });
      }
    }
    setPolylinePoints([]);
    setPolylineSurfaceNormal(null);
    setPolylineIs3D(false);
    propsRef.current.onActiveDimensionChange?.(null);
  };

  useImperativeHandle(ref, () => ({
    setCameraPreset(preset: CameraPreset) {
      const cam = activeCamRef.current;
      const orbit = orbitRef.current;
      if (!cam || !orbit) return;
      const dist = cam.position.distanceTo(orbit.target) || 4.8;
      const target = orbit.target.clone();
      const offset = new THREE.Vector3();
      switch (preset) {
        case 'top':
          offset.set(0, dist, 0.001);
          break;
        case 'front':
          offset.set(0, 0, dist);
          break;
        case 'right':
          offset.set(dist, 0, 0);
          break;
        case 'iso':
        default:
          offset.set(dist * 0.62, dist * 0.54, dist * 0.62);
          break;
      }
      animGoalRef.current = {
        active: true,
        pos: target.clone().add(offset),
        target,
      };
      requestRenderRef.current();
    },
    focusSelection(nodeId?: string | null) {
      const targetId = nodeId ?? propsRef.current.selection.nodeId;
      const obj = targetId ? nodeObjectsRef.current.get(targetId) : cadRootRef.current;
      if (!obj || !orbitRef.current || !activeCamRef.current) return;
      const box = new THREE.Box3().setFromObject(obj);
      if (box.isEmpty()) return;
      const center = new THREE.Vector3();
      const size = new THREE.Vector3();
      box.getCenter(center);
      box.getSize(size);
      const radius = Math.max(size.length() * 0.65, 1.4);
      const dir = activeCamRef.current.position.clone().sub(orbitRef.current.target).normalize();
      if (dir.lengthSq() < 0.01) dir.set(0.6, 0.5, 0.6).normalize();
      animGoalRef.current = {
        active: true,
        pos: center.clone().addScaledVector(dir, radius * 2.2),
        target: center,
      };
      requestRenderRef.current();
    },
    capturePNG() {
      const renderer = rendererRef.current;
      const scene = sceneRef.current;
      const cam = activeCamRef.current;
      if (!renderer || !scene || !cam) return;
      renderer.render(scene, cam);
      const dataUrl = renderer.domElement.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `VectorForge_${Date.now()}.png`;
      a.click();
    },
    applyDimensionInput(patch) {
      const curTool = propsRef.current.toolMode;
      // 1. Mid-polyline segment placement by exact length + angle
      if (curTool === 'draw_polyline' && polylineRef.current.length >= 1) {
        const len = Math.max(0.005, patch.lengthMeters ?? 0.5);
        const rad = ((patch.angleDeg ?? 0) * Math.PI) / 180;
        const last = new THREE.Vector3(...polylineRef.current[polylineRef.current.length - 1]);
        let nextPt: THREE.Vector3;
        if (polylineIs3DRef.current) {
          const { u, v } = getSurfaceTangentBasis(polylineNormalRef.current ?? [0, 1, 0]);
          nextPt = last
            .clone()
            .addScaledVector(u, Math.cos(rad) * len)
            .addScaledVector(v, Math.sin(rad) * len);
        } else {
          const sPlane = propsRef.current.sketchPlane;
          const p2d = worldToPlane2D(last, sPlane);
          const off = getPlaneOffsetFromWorld(last, sPlane);
          nextPt = plane2DToWorld(
            p2d[0] + Math.cos(rad) * len,
            p2d[1] + Math.sin(rad) * len,
            sPlane,
            off
          );
        }
        const nextPts: [number, number, number][] = [
          ...polylineRef.current,
          [nextPt.x, nextPt.y, nextPt.z],
        ];
        setPolylinePoints(nextPts);
        propsRef.current.onActiveDimensionChange?.({
          targetType: 'polyline_next',
          sketchType: polylineIs3DRef.current ? 'line3d' : 'line',
          summary: `下一段 ${formatLength(len, propsRef.current.unit)} · ${Math.round((patch.angleDeg ?? 0) * 10) / 10}°`,
          lengthMeters: len,
          angleDeg: patch.angleDeg ?? 0,
        });
        requestRenderRef.current();
        return true;
      }

      // 2. Active Tape Measure step 2 exact distance entry
      if (curTool === 'tape_measure' && tapeDraftRef.current.waitingSecond && tapeDraftRef.current.start) {
        const dist = Math.max(0.005, patch.lengthMeters ?? 0.5);
        const p1 = tapeDraftRef.current.start.clone();
        const hover = tapeDraftRef.current.lastHover;
        const baseEdge = tapeDraftRef.current.baseEdge;

        if (baseEdge) {
          const edgeDir = baseEdge[1].clone().sub(baseEdge[0]).normalize();
          let perpDir = new THREE.Vector3().crossVectors(tapeDraftRef.current.planeNormal, edgeDir).normalize();
          if (perpDir.lengthSq() < 0.1) perpDir.set(1, 0, 0);
          if (hover) {
            const toHover = hover.clone().sub(p1);
            const along = edgeDir.clone().multiplyScalar(toHover.dot(edgeDir));
            const rawPerp = toHover.clone().sub(along);
            if (rawPerp.lengthSq() > 1e-6) perpDir = rawPerp.normalize();
          }
          const midRef = p1.clone().addScaledVector(perpDir, dist);
          const g1 = midRef.clone().addScaledVector(edgeDir, -8);
          const g2 = midRef.clone().addScaledVector(edgeDir, 8);
          propsRef.current.onAddGuide({
            id: uid('guide'),
            p1: [g1.x, g1.y, g1.z],
            p2: [g2.x, g2.y, g2.z],
            kind: 'parallel',
            distanceMeters: dist,
            origin: [p1.x, p1.y, p1.z],
            dir: [perpDir.x, perpDir.y, perpDir.z],
          });
        } else {
          let dir = new THREE.Vector3(1, 0, 0);
          if (hover && hover.distanceToSquared(p1) > 1e-6) {
            dir = hover.clone().sub(p1).normalize();
          } else {
            const { u } = getSurfaceTangentBasis([
              tapeDraftRef.current.planeNormal.x,
              tapeDraftRef.current.planeNormal.y,
              tapeDraftRef.current.planeNormal.z,
            ]);
            dir = u;
          }
          const p2 = p1.clone().addScaledVector(dir, dist);
          propsRef.current.onAddGuide({
            id: uid('guide'),
            p1: [p1.x, p1.y, p1.z],
            p2: [p2.x, p2.y, p2.z],
            kind: 'segment',
            distanceMeters: dist,
            origin: [p1.x, p1.y, p1.z],
            dir: [dir.x, dir.y, dir.z],
          });
        }

        tapeDraftRef.current.waitingSecond = false;
        tapeDraftRef.current.start = null;
        tapeDraftRef.current.baseEdge = undefined;
        tapeDraftRef.current.clearPreview();
        propsRef.current.onToolHintChange({
          cursorPos: null,
          liveDelta: `参考线 ${formatLength(dist, propsRef.current.unit)}`,
        });
        requestRenderRef.current();
        return true;
      }

      // 3. Active Offset tool exact signed distance entry
      if (curTool === 'offset' && offsetDraftRef.current.active) {
        const dist = patch.lengthMeters;
        if (typeof dist !== 'number' || !Number.isFinite(dist) || Math.abs(dist) < 0.001) {
          propsRef.current.onToast?.('请输入非零偏移距离');
          return false;
        }
        const draft = offsetDraftRef.current;
        if (draft.kind === 'sketch' && draft.node) {
          const res = buildOffsetSketchNode(draft.node, dist, propsRef.current.activeLayerId);
          if (!res.node) {
            propsRef.current.onToast?.(res.reason ?? '偏移失败：距离超出轮廓范围');
            return false;
          }
          propsRef.current.onAddNode(res.node);
          draft.lastDistance = dist;
          draft.clearPreview();
          propsRef.current.onToolHintChange({
            cursorPos: null,
            liveDelta: `已生成偏移 ${formatLength(Math.abs(dist), propsRef.current.unit)}`,
          });
          propsRef.current.onToast?.(`已生成偏移轮廓 (${dist >= 0 ? '外扩' : '内缩'} ${formatLength(Math.abs(dist), propsRef.current.unit)})`);
          requestRenderRef.current();
          return true;
        }
        if (draft.kind === 'face' && draft.faceLoop) {
          const fl = draft.faceLoop;
          const res = offsetPolygon2D(fl.loop2D, dist, true, false);
          if (!res.valid || res.points.length < 3) {
            propsRef.current.onToast?.(res.reason ?? '偏移距离过大，轮廓已折叠');
            return false;
          }
          const worldPts = loop2DToWorld3D(res.points, fl.origin, fl.u, fl.v, fl.normal, 0.003);
          propsRef.current.onAddNode({
            id: uid('sk_off'),
            name: `${draft.sourceLabel ?? '实体面'} (偏移)`,
            kind: 'sketch',
            sketchType: 'polygon',
            sketchPlane: 'XZ',
            parentId: null,
            layerId: propsRef.current.activeLayerId,
            visible: true,
            locked: false,
            position: [0, 0, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
            color: '#22D3EE',
            roughness: 0.45,
            metalness: 0.1,
            sketchPoints3D: worldPts,
            surfaceNormal: [fl.normal.x, fl.normal.y, fl.normal.z],
            closed: true,
          });
          draft.lastDistance = dist;
          draft.clearPreview();
          propsRef.current.onActiveDimensionChange?.(null);
          propsRef.current.onToast?.(`已生成表面偏移轮廓 (${dist >= 0 ? '外扩' : '内缩'} ${formatLength(Math.abs(dist), propsRef.current.unit)})`);
          requestRenderRef.current();
          return true;
        }
      }

      // 4. Active Push-Pull tool exact signed distance entry
      if (curTool === 'push_pull' && pushDraftRef.current.active) {
        const dist = patch.lengthMeters;
        if (typeof dist !== 'number' || !Number.isFinite(dist) || Math.abs(dist) < 0.001) {
          propsRef.current.onToast?.('请输入非零推拉距离');
          return false;
        }
        const pd = pushDraftRef.current;
        const targetNode = propsRef.current.nodes.find((n) => n.id === pd.nodeId);
        if (!targetNode || targetNode.locked) {
          propsRef.current.onToast?.('目标对象不可编辑');
          return false;
        }
        const updated = applyPushPullToNode(targetNode, pd.normalLocal, dist);
        propsRef.current.onUpdateNode(targetNode.id, () => updated, true);
        pd.lastDelta = dist;
        pd.active = false;
        propsRef.current.onActiveDimensionChange?.(null);
        propsRef.current.onToolHintChange({
          cursorPos: updated.position,
          liveDelta: `已执行推拉 ${dist >= 0 ? '+' : ''}${formatLength(dist, propsRef.current.unit)}`,
        });
        propsRef.current.onToast?.(
          `已完成推拉 (${dist >= 0 ? '拉出 +' : '压入 '}${formatLength(Math.abs(dist), propsRef.current.unit)})`
        );
        requestRenderRef.current();
        return true;
      }

      return false;
    },
  }));

  // Initialize Three.js WebGL scene once
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = (() => {
      const probe = document.createElement('canvas').getContext('webgl2');
      if (!probe) return true;
      const ext = probe.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
      const gpu = String(probe.getParameter(param));
      probe.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.setSize(width, height);
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.touchAction = 'none';
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0B0E14');
    scene.fog = new THREE.FogExp2('#0B0E14', 0.018);
    sceneRef.current = scene;

    // Studio RoomEnvironment reflection map
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    pmremGenerator.dispose();

    // 3-Point Engineering Lighting
    const hemi = new THREE.HemisphereLight('#B8D4F5', '#151B26', 0.65);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight('#FFF7ED', 1.45);
    keyLight.position.set(5, 9, 6);
    keyLight.castShadow = !isSoftwareGl;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.left = -6;
    keyLight.shadow.camera.right = 6;
    keyLight.shadow.camera.top = 6;
    keyLight.shadow.camera.bottom = -6;
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 25;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight('#38BDF8', 0.55);
    rimLight.position.set(-6, 4, -6);
    scene.add(rimLight);

    // Subtle ground receiver plane for contact shadows
    const groundMat = new THREE.ShadowMaterial({ opacity: 0.35 });
    const groundPlane = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), groundMat);
    groundPlane.rotation.x = -Math.PI / 2;
    groundPlane.position.y = -0.002;
    groundPlane.receiveShadow = true;
    scene.add(groundPlane);

    // Dual-resolution engineering grid (minor 0.2m, major 1m)
    const minorGrid = new THREE.GridHelper(20, 100, '#1E293B', '#141B26');
    minorGrid.position.y = -0.001;
    (minorGrid.material as THREE.Material).polygonOffset = true;
    (minorGrid.material as THREE.Material).polygonOffsetFactor = 1;
    scene.add(minorGrid);

    const majorGrid = new THREE.GridHelper(20, 20, '#334155', '#1E293B');
    majorGrid.position.y = 0;
    scene.add(majorGrid);

    // Precision origin XYZ axes lines (subtle, CAD style)
    const axesGeom = new THREE.BufferGeometry();
    axesGeom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [
          0, 0.003, 0, 10, 0.003, 0,
          0, 0, 0, 0, 4, 0,
          0, 0.003, 0, 0, 0.003, 10,
        ],
        3
      )
    );
    axesGeom.setAttribute(
      'color',
      new THREE.Float32BufferAttribute(
        [
          0.94, 0.27, 0.27, 0.94, 0.27, 0.27,
          0.06, 0.73, 0.51, 0.06, 0.73, 0.51,
          0.23, 0.51, 0.96, 0.23, 0.51, 0.96,
        ],
        3
      )
    );
    const originAxes = new THREE.LineSegments(
      axesGeom,
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.75 })
    );
    scene.add(originAxes);

    // Cameras
    const aspect = width / height;
    const perspCam = new THREE.PerspectiveCamera(45, aspect, 0.05, 200);
    perspCam.position.set(3.2, 2.5, 3.2);
    perspCamRef.current = perspCam;

    const frustum = 4.2;
    const orthoCam = new THREE.OrthographicCamera(
      (-frustum * aspect) / 2,
      (frustum * aspect) / 2,
      frustum / 2,
      -frustum / 2,
      -50,
      200
    );
    orthoCam.position.copy(perspCam.position);
    orthoCamRef.current = orthoCam;
    activeCamRef.current = perspCam;

    // OrbitControls (Touch: 1 finger rotate or drag, 2 finger pinch zoom & pan)
    const orbit = new OrbitControls(perspCam, renderer.domElement);
    orbit.enableDamping = !isSoftwareGl;
    orbit.dampingFactor = 0.08;
    orbit.target.set(0, 0.5, 0);
    orbit.minDistance = 0.4;
    orbit.maxDistance = 45;
    orbit.minZoom = 0.1;
    orbit.maxZoom = 20;
    orbit.screenSpacePanning = true;
    orbit.touches = {
      ONE: THREE.TOUCH.ROTATE,
      TWO: THREE.TOUCH.DOLLY_PAN,
    };
    orbitRef.current = orbit;

    // TransformControls + centered proxy pivot so 3D gizmo always sits on the selected object
    const transformPivot = new THREE.Object3D();
    transformPivot.name = 'TransformPivotProxy';
    scene.add(transformPivot);
    transformPivotRef.current = transformPivot;

    const transform = new TransformControls(perspCam, renderer.domElement);
    transform.setSize(1.1);
    const transformHelper = transform.getHelper();
    scene.add(transformHelper);
    transformRef.current = transform;

    const syncPivotToSelection = () => {
      const selId = propsRef.current.selection.nodeId;
      const selObj = selId ? nodeObjectsRef.current.get(selId) : undefined;
      if (!selObj) return;
      selObj.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(selObj);
      if (!box.isEmpty()) {
        box.getCenter(transformPivot.position);
      } else {
        selObj.getWorldPosition(transformPivot.position);
      }
      const mode = transform.getMode();
      if (mode === 'translate') {
        transformPivot.quaternion.identity();
      } else {
        selObj.getWorldQuaternion(transformPivot.quaternion);
      }
      transformPivot.scale.set(1, 1, 1);
      transformPivot.updateMatrixWorld(true);
    };
    syncPivotRef.current = syncPivotToSelection;

    // Root groups
    const cadRoot = new THREE.Group();
    cadRoot.name = 'CADRoot';
    scene.add(cadRoot);
    cadRootRef.current = cadRoot;

    const overlayGroup = new THREE.Group();
    overlayGroup.name = 'SelectionOverlay';
    scene.add(overlayGroup);
    overlayGroupRef.current = overlayGroup;

    const measureGroup = new THREE.Group();
    measureGroup.name = 'Measurements';
    scene.add(measureGroup);
    measureGroupRef.current = measureGroup;

    const guideGroup = new THREE.Group();
    guideGroup.name = 'TapeGuides';
    scene.add(guideGroup);
    guideGroupRef.current = guideGroup;

    const previewGroup = new THREE.Group();
    previewGroup.name = 'InteractivePreview';
    scene.add(previewGroup);
    previewGroupRef.current = previewGroup;

    const booleanPreviewGroup = new THREE.Group();
    booleanPreviewGroup.name = 'BooleanCSGPreview';
    scene.add(booleanPreviewGroup);
    booleanPreviewGroupRef.current = booleanPreviewGroup;

    // Camera-facing snap indicator ring + center dot
    const snapGeom = new THREE.RingGeometry(0.032, 0.056, 24);
    const snapMarker = new THREE.Mesh(
      snapGeom,
      new THREE.MeshBasicMaterial({ color: '#06B6D4', side: THREE.DoubleSide, depthTest: false })
    );
    const snapDot = new THREE.Mesh(
      new THREE.CircleGeometry(0.016, 16),
      new THREE.MeshBasicMaterial({ color: '#FFFFFF', side: THREE.DoubleSide, depthTest: false })
    );
    snapDot.renderOrder = 51;
    snapMarker.add(snapDot);
    snapMarker.visible = false;
    snapMarker.renderOrder = 50;
    scene.add(snapMarker);
    snapMarkerRef.current = snapMarker;

    // Coalesced On-Demand Render Loop with Software-WebGL pacing
    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let disposed = false;
    let lastTime = performance.now();

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!sync) {
        frameId = window.setTimeout(cb, 80);
        return;
      }
      gl.flush();
      const poll = () => {
        if (disposed) {
          gl.deleteSync(sync);
          return;
        }
        const state = gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function updateProjectedMeasurements() {
      const cam = activeCamRef.current;
      const cont = mountRef.current;
      if (!cam || !cont) return;
      const cw = cont.clientWidth;
      const ch = cont.clientHeight;
      const labels: ProjectedLabel[] = [];
      for (const m of propsRef.current.measurements) {
        const mid = _vec3A.set(
          (m.p1[0] + m.p2[0]) * 0.5,
          (m.p1[1] + m.p2[1]) * 0.5 + 0.06,
          (m.p1[2] + m.p2[2]) * 0.5
        );
        mid.project(cam);
        if (mid.z < 1) {
          labels.push({
            id: m.id,
            x: ((mid.x + 1) * 0.5) * cw,
            y: ((-mid.y + 1) * 0.5) * ch,
            text: formatLength(m.distanceMeters, propsRef.current.unit),
            kind: 'measurement',
          });
        }
      }
      for (const g of propsRef.current.guides) {
        const mid =
          g.kind === 'parallel' && g.origin
            ? _vec3A.set(
                g.origin[0] + (g.dir?.[0] ?? 0) * g.distanceMeters * 0.5,
                g.origin[1] + (g.dir?.[1] ?? 0) * g.distanceMeters * 0.5 + 0.05,
                g.origin[2] + (g.dir?.[2] ?? 0) * g.distanceMeters * 0.5
              )
            : _vec3A.set(
                (g.p1[0] + g.p2[0]) * 0.5,
                (g.p1[1] + g.p2[1]) * 0.5 + 0.05,
                (g.p1[2] + g.p2[2]) * 0.5
              );
        mid.project(cam);
        if (mid.z < 1) {
          labels.push({
            id: g.id,
            x: ((mid.x + 1) * 0.5) * cw,
            y: ((-mid.y + 1) * 0.5) * ch,
            text: `卷尺 ${formatLength(g.distanceMeters, propsRef.current.unit)}`,
            kind: 'guide',
          });
        }
      }
      setDimLabels(labels);
    }

    function requestRender() {
      if (disposed) return;
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame((now) => {
        if (disposed) return;
        const dt = Math.min(0.1, (now - lastTime) / 1000);
        lastTime = now;
        renderDirty = false;

        // Smooth camera preset animation
        const goal = animGoalRef.current;
        const cam = activeCamRef.current;
        if (goal.active && cam) {
          cam.position.x = THREE.MathUtils.damp(cam.position.x, goal.pos.x, 8, dt);
          cam.position.y = THREE.MathUtils.damp(cam.position.y, goal.pos.y, 8, dt);
          cam.position.z = THREE.MathUtils.damp(cam.position.z, goal.pos.z, 8, dt);
          orbit.target.x = THREE.MathUtils.damp(orbit.target.x, goal.target.x, 8, dt);
          orbit.target.y = THREE.MathUtils.damp(orbit.target.y, goal.target.y, 8, dt);
          orbit.target.z = THREE.MathUtils.damp(orbit.target.z, goal.target.z, 8, dt);
          if (
            cam.position.distanceTo(goal.pos) < 0.01 &&
            orbit.target.distanceTo(goal.target) < 0.01
          ) {
            cam.position.copy(goal.pos);
            orbit.target.copy(goal.target);
            goal.active = false;
          } else {
            renderDirty = true;
          }
        }

        const changed = orbit.update();
        if (changed && !isSoftwareGl) {
          renderDirty = true;
        }
        if (cam) {
          if (snapMarkerRef.current?.visible) {
            snapMarkerRef.current.quaternion.copy(cam.quaternion);
          }
          renderer.render(scene, cam);
          updateProjectedMeasurements();
        }

        const done = () => {
          renderBusy = false;
          if (renderDirty && !disposed) requestRender();
        };
        if (isSoftwareGl) afterDraw(done);
        else done();
      });
    }
    requestRenderRef.current = requestRender;

    // Pre-compile shaders on hardware WebGL
    if (!isSoftwareGl) {
      renderer.compile(scene, perspCam);
    }

    const clearPreview = () => {
      while (previewGroup.children.length > 0) {
        const ch = previewGroup.children[0];
        previewGroup.remove(ch);
        ch.traverse((o) => {
          if ((o as THREE.Mesh).isMesh || (o as THREE.Line).isLine || (o as THREE.LineSegments).isLineSegments) {
            (o as THREE.Mesh).geometry?.dispose();
            const m = (o as THREE.Mesh).material;
            if (Array.isArray(m)) m.forEach((mt) => mt.dispose());
            else m?.dispose();
          }
        });
      }
    };
    tapeDraftRef.current.clearPreview = clearPreview;
    offsetDraftRef.current.clearPreview = clearPreview;

    // Collect other visible objects' bounding-box centers for object-drag center alignment
    const applyCenterAlignment = (obj: THREE.Object3D, movingNodeId: string): string[] => {
      obj.updateMatrixWorld(true);
      const movingBox = new THREE.Box3().setFromObject(obj);
      if (movingBox.isEmpty()) return [];
      const movingCenter = movingBox.getCenter(new THREE.Vector3());

      // Collect excluded IDs (self + descendants)
      const excluded = new Set<string>([movingNodeId]);
      let added = true;
      while (added) {
        added = false;
        for (const n of propsRef.current.nodes) {
          if (n.parentId && excluded.has(n.parentId) && !excluded.has(n.id)) {
            excluded.add(n.id);
            added = true;
          }
        }
      }

      const targets: { center: THREE.Vector3; isOrigin?: boolean }[] = [
        { center: new THREE.Vector3(0, 0, 0), isOrigin: true },
      ];
      for (const [id, otherObj] of nodeObjectsRef.current.entries()) {
        if (excluded.has(id) || !otherObj.visible) continue;
        // Check ancestor visibility
        let vis = true;
        let cur: THREE.Object3D | null = otherObj;
        while (cur) {
          if (!cur.visible) {
            vis = false;
            break;
          }
          cur = cur.parent;
        }
        if (!vis) continue;
        const otherBox = new THREE.Box3().setFromObject(otherObj);
        if (!otherBox.isEmpty()) {
          targets.push({ center: otherBox.getCenter(new THREE.Vector3()) });
        }
      }

      const threshold = 0.065;
      const axes: readonly ('x' | 'y' | 'z')[] = ['x', 'y', 'z'];
      const alignedAxes: string[] = [];
      const guideMatches: { axis: 'x' | 'y' | 'z'; targetCenter: THREE.Vector3; isOrigin?: boolean }[] = [];

      for (const ax of axes) {
        let bestDelta = Infinity;
        let bestTarget: { center: THREE.Vector3; isOrigin?: boolean } | null = null;
        for (const t of targets) {
          // Only snap Y to non-origin object centers (origin Y=0 is ground plane, not helpful for floating objects unless near 0)
          if (ax === 'y' && t.isOrigin) continue;
          const d = t.center[ax] - movingCenter[ax];
          if (Math.abs(d) < threshold && Math.abs(d) < Math.abs(bestDelta)) {
            bestDelta = d;
            bestTarget = t;
          }
        }
        if (bestTarget && Math.abs(bestDelta) < threshold) {
          obj.position[ax] += bestDelta;
          movingCenter[ax] += bestDelta;
          alignedAxes.push(ax.toUpperCase());
          guideMatches.push({ axis: ax, targetCenter: bestTarget.center, isOrigin: bestTarget.isOrigin });
        }
      }

      clearPreview();
      if (guideMatches.length > 0) {
        for (const m of guideMatches) {
          const pA = movingCenter.clone();
          const pB = m.isOrigin
            ? new THREE.Vector3(
                m.axis === 'x' ? 0 : movingCenter.x,
                movingCenter.y,
                m.axis === 'z' ? 0 : movingCenter.z
              )
            : m.targetCenter.clone();
          const lineGeom = new THREE.BufferGeometry().setFromPoints([pA, pB]);
          const line = new THREE.Line(
            lineGeom,
            new THREE.LineDashedMaterial({
              color: '#E879F9',
              dashSize: 0.07,
              gapSize: 0.04,
              depthTest: false,
            })
          );
          line.computeLineDistances();
          line.renderOrder = 45;
          previewGroup.add(line);
        }
        // Small center crosshair at aligned center
        const crossGeom = new THREE.BufferGeometry().setFromPoints([
          movingCenter.clone().add(new THREE.Vector3(-0.08, 0, 0)),
          movingCenter.clone().add(new THREE.Vector3(0.08, 0, 0)),
          movingCenter.clone().add(new THREE.Vector3(0, 0, -0.08)),
          movingCenter.clone().add(new THREE.Vector3(0, 0, 0.08)),
        ]);
        const cross = new THREE.LineSegments(
          crossGeom,
          new THREE.LineBasicMaterial({ color: '#E879F9', depthTest: false })
        );
        cross.renderOrder = 46;
        previewGroup.add(cross);
      }

      return alignedAxes;
    };

    orbit.addEventListener('start', () => {
      animGoalRef.current.active = false;
    });
    orbit.addEventListener('change', requestRender);

    // TransformControls event wiring (pivot-centered delta application)
    transform.addEventListener('dragging-changed', (ev) => {
      const isDragging = Boolean(ev.value);
      orbit.enabled = !isDragging;
      const td = transformDragRef.current;

      if (isDragging) {
        const selId = propsRef.current.selection.nodeId;
        const selObj = selId ? nodeObjectsRef.current.get(selId) : undefined;
        if (selId && selObj) {
          selObj.updateMatrixWorld(true);
          const parentMat = selObj.parent ? selObj.parent.matrixWorld : new THREE.Matrix4();
          td.active = true;
          td.nodeId = selId;
          td.mode = transform.getMode();
          td.pivotStartPos.copy(transformPivot.position);
          td.pivotStartQuat.copy(transformPivot.quaternion);
          td.pivotStartScale.copy(transformPivot.scale);
          selObj.getWorldPosition(td.objStartWorldPos);
          selObj.getWorldQuaternion(td.objStartWorldQuat);
          td.objStartLocalScale.copy(selObj.scale);
          td.parentWorldInv.copy(parentMat).invert();
        }
      } else {
        clearPreview();
        if (td.active && td.nodeId) {
          const obj = nodeObjectsRef.current.get(td.nodeId);
          const nodeId = td.nodeId;
          if (obj) {
            propsRef.current.onUpdateNode(
              nodeId,
              (n) => ({
                ...n,
                position: [obj.position.x, obj.position.y, obj.position.z],
                rotation: [obj.rotation.x, obj.rotation.y, obj.rotation.z],
                scale: [obj.scale.x, obj.scale.y, obj.scale.z],
              }),
              true
            );
          }
        }
        td.active = false;
        td.nodeId = null;
        syncPivotToSelection();
        propsRef.current.onToolHintChange({ cursorPos: null, liveDelta: null });
      }
      requestRender();
    });

    transform.addEventListener('objectChange', () => {
      const td = transformDragRef.current;
      if (!td.active || !td.nodeId) {
        requestRender();
        return;
      }
      const obj = nodeObjectsRef.current.get(td.nodeId);
      if (!obj) return;

      let alignNote: string | null = null;

      if (td.mode === 'translate') {
        const deltaWorld = _vec3A.copy(transformPivot.position).sub(td.pivotStartPos);
        const nextWorldPos = _vec3B.copy(td.objStartWorldPos).add(deltaWorld);
        const localPos = nextWorldPos.clone().applyMatrix4(td.parentWorldInv);
        obj.position.copy(localPos);

        // Only run center-alignment snapping when user explicitly enabled Snap
        if (propsRef.current.snapEnabled) {
          const aligned = applyCenterAlignment(obj, td.nodeId);
          if (aligned.length > 0) {
            alignNote = `中心对齐 ${aligned.join('·')}`;
          }
        } else {
          clearPreview();
        }
        const actualWorld = obj.getWorldPosition(_vec3C);
        const moveDist = actualWorld.distanceTo(td.objStartWorldPos);
        propsRef.current.onToolHintChange({
          cursorPos: [actualWorld.x, actualWorld.y, actualWorld.z],
          liveDelta: alignNote
            ? `${alignNote} · Δ ${formatLength(moveDist, propsRef.current.unit)}`
            : `Δ ${formatLength(moveDist, propsRef.current.unit)}`,
        });
      } else if (td.mode === 'rotate') {
        const qInvStart = td.pivotStartQuat.clone().invert();
        const deltaQuat = transformPivot.quaternion.clone().multiply(qInvStart);
        const relWorld = td.objStartWorldPos.clone().sub(td.pivotStartPos).applyQuaternion(deltaQuat);
        const nextWorldPos = td.pivotStartPos.clone().add(relWorld);
        obj.position.copy(nextWorldPos.applyMatrix4(td.parentWorldInv));

        const nextWorldQuat = deltaQuat.clone().multiply(td.objStartWorldQuat);
        if (obj.parent) {
          const parentQuat = new THREE.Quaternion();
          obj.parent.getWorldQuaternion(parentQuat);
          obj.quaternion.copy(parentQuat.invert().multiply(nextWorldQuat));
        } else {
          obj.quaternion.copy(nextWorldQuat);
        }
        const angDeg = Math.round(((2 * Math.acos(Math.min(1, Math.abs(deltaQuat.w)))) * 180) / Math.PI);
        propsRef.current.onToolHintChange({
          cursorPos: [transformPivot.position.x, transformPivot.position.y, transformPivot.position.z],
          liveDelta: `旋转 ${angDeg}°`,
        });
      } else if (td.mode === 'scale') {
        const sx = Math.max(0.05, transformPivot.scale.x / Math.max(0.001, td.pivotStartScale.x));
        const sy = Math.max(0.05, transformPivot.scale.y / Math.max(0.001, td.pivotStartScale.y));
        const sz = Math.max(0.05, transformPivot.scale.z / Math.max(0.001, td.pivotStartScale.z));
        obj.scale.set(
          td.objStartLocalScale.x * sx,
          td.objStartLocalScale.y * sy,
          td.objStartLocalScale.z * sz
        );
        const relWorld = td.objStartWorldPos.clone().sub(td.pivotStartPos);
        const localScaleVec = new THREE.Vector3(sx, sy, sz);
        relWorld.multiply(localScaleVec);
        const nextWorldPos = td.pivotStartPos.clone().add(relWorld);
        obj.position.copy(nextWorldPos.applyMatrix4(td.parentWorldInv));
        propsRef.current.onToolHintChange({
          cursorPos: [transformPivot.position.x, transformPivot.position.y, transformPivot.position.z],
          liveDelta: `缩放 ${sx.toFixed(2)} × ${sy.toFixed(2)} × ${sz.toFixed(2)}`,
        });
      }
      requestRender();
    });

    const projectToScreen = (pt: THREE.Vector3, cam: THREE.Camera, rect: DOMRect): { x: number; y: number; z: number } => {
      _vec3C.copy(pt).project(cam);
      return {
        x: rect.left + (_vec3C.x + 1) * 0.5 * rect.width,
        y: rect.top + (-_vec3C.y + 1) * 0.5 * rect.height,
        z: _vec3C.z,
      };
    };

    // Precision Screen-Space & Occlusion-Aware Snap (Endpoints -> Circle Centers -> Midpoints -> Edges -> Guides -> Grid)
    const getPrecisionSnap = (
      clientX: number,
      clientY: number,
      rawWorldPoint: THREE.Vector3 | null,
      opts: {
        allowGrid?: boolean;
        allowEdges?: boolean;
        allowGuides?: boolean;
        hitFromSolidMesh?: boolean;
      } = {}
    ): SnapResult | null => {
      const cam = activeCamRef.current;
      if (!cam) return null;
      const rect = renderer.domElement.getBoundingClientRect();
      const cache = snapCacheRef.current;
      const maxCamDist =
        opts.hitFromSolidMesh && rawWorldPoint
          ? cam.position.distanceTo(rawWorldPoint) + 0.08
          : Infinity;

      const pickBestPoint = (
        points: THREE.Vector3[],
        maxPx: number,
        kind: SnapKind
      ): SnapResult | null => {
        let bestDistPx = maxPx;
        let bestPt: THREE.Vector3 | null = null;
        for (const p of points) {
          if (maxCamDist < Infinity && cam.position.distanceTo(p) > maxCamDist) continue;
          const scr = projectToScreen(p, cam, rect);
          if (scr.z > 1) continue;
          const dPx = Math.hypot(scr.x - clientX, scr.y - clientY);
          if (dPx < bestDistPx) {
            bestDistPx = dPx;
            bestPt = p;
          }
        }
        return bestPt ? { point: bestPt.clone(), kind, label: SNAP_LABELS[kind] } : null;
      };

      const pickBestSegment = (
        segs: SnapSegment[],
        maxPx: number,
        kind: SnapKind
      ): SnapResult | null => {
        _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
        _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
        _raycaster.setFromCamera(_ndc, cam);
        let bestDistPx = maxPx;
        let bestPt: THREE.Vector3 | null = null;
        let bestSeg: [THREE.Vector3, THREE.Vector3] | undefined;

        for (const seg of segs) {
          _raycaster.ray.distanceSqToSegment(seg.a, seg.b, _vec3A, _vec3B);
          if (maxCamDist < Infinity && cam.position.distanceTo(_vec3B) > maxCamDist) continue;
          const scr = projectToScreen(_vec3B, cam, rect);
          if (scr.z > 1) continue;
          const dPx = Math.hypot(scr.x - clientX, scr.y - clientY);
          if (dPx < bestDistPx) {
            bestDistPx = dPx;
            bestPt = _vec3B.clone();
            bestSeg = [seg.a.clone(), seg.b.clone()];
          }
        }
        return bestPt
          ? { point: bestPt, kind, label: SNAP_LABELS[kind], edge: bestSeg }
          : null;
      };

      // Priority: endpoint -> circle/geometry center -> midpoint -> hard edge -> tape guide -> grid
      const ep = pickBestPoint(cache.endpoints, 20, 'endpoint');
      if (ep) return ep;

      const ctr = pickBestPoint(cache.centers, 20, 'center');
      if (ctr) return ctr;

      const mid = pickBestPoint(cache.midpoints, 17, 'midpoint');
      if (mid) return mid;

      if (opts.allowEdges !== false) {
        const edgeHit = pickBestSegment(cache.edges, 15, 'edge');
        if (edgeHit) return edgeHit;
      }

      if (opts.allowGuides !== false) {
        const guideHit = pickBestSegment(cache.guides, 15, 'guide');
        if (guideHit) return guideHit;
      }

      if (!rawWorldPoint) return null;

      if (opts.allowGrid && propsRef.current.snapEnabled) {
        const step = 0.1;
        return {
          point: new THREE.Vector3(
            Math.round(rawWorldPoint.x / step) * step,
            Math.round(rawWorldPoint.y / step) * step,
            Math.round(rawWorldPoint.z / step) * step
          ),
          kind: 'grid',
          label: SNAP_LABELS.grid,
        };
      }

      return {
        point: rawWorldPoint.clone(),
        kind: opts.hitFromSolidMesh ? 'surface' : 'grid',
        label: opts.hitFromSolidMesh ? SNAP_LABELS.surface : SNAP_LABELS.grid,
      };
    };

    const getWorkPlaneHit = (
      clientX: number,
      clientY: number,
      plane: SketchPlane,
      planeOffset = 0
    ): THREE.Vector3 | null => {
      const cam = activeCamRef.current;
      if (!cam) return null;
      const rect = renderer.domElement.getBoundingClientRect();
      _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      _raycaster.setFromCamera(_ndc, cam);
      _plane.set(getPlaneNormal(plane), -planeOffset);
      const hit = new THREE.Vector3();
      const ok = _raycaster.ray.intersectPlane(_plane, hit);
      return ok ? hit : null;
    };

    const getCustomPlaneHit = (
      clientX: number,
      clientY: number,
      origin: THREE.Vector3,
      normal: THREE.Vector3
    ): THREE.Vector3 | null => {
      const cam = activeCamRef.current;
      if (!cam) return null;
      const rect = renderer.domElement.getBoundingClientRect();
      _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      _raycaster.setFromCamera(_ndc, cam);
      _plane.setFromNormalAndCoplanarPoint(normal, origin);
      const hit = new THREE.Vector3();
      const ok = _raycaster.ray.intersectPlane(_plane, hit);
      return ok ? hit : null;
    };

    const getSceneRaycast = (
      clientX: number,
      clientY: number,
      opts: { solidsOnly?: boolean } = {}
    ): THREE.Intersection[] => {
      const cam = activeCamRef.current;
      if (!cam) return [];
      const rect = renderer.domElement.getBoundingClientRect();
      _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      _raycaster.setFromCamera(_ndc, cam);
      _raycaster.params.Line.threshold = 0.08;
      const targets: THREE.Object3D[] = [];
      cadRoot.traverse((o) => {
        const isMesh = (o as THREE.Mesh).isMesh;
        const isLine = (o as THREE.Line).isLine;
        if (!isMesh && !isLine) return;
        if (opts.solidsOnly && (!isMesh || o.userData.isSketch)) return;
        if (o.userData.nodeId && !o.userData.locked) {
          let vis = true;
          let cur: THREE.Object3D | null = o;
          while (cur) {
            if (!cur.visible) {
              vis = false;
              break;
            }
            cur = cur.parent;
          }
          if (vis) targets.push(o);
        }
      });
      return _raycaster.intersectObjects(targets, false);
    };

    const getWorldNormalFromHit = (hit: THREE.Intersection): THREE.Vector3 => {
      if (!hit.face) return new THREE.Vector3(0, 1, 0);
      const normalMat = new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld);
      return hit.face.normal.clone().applyMatrix3(normalMat).normalize();
    };

    // Old dashed axis drawing helper removed — replaced by AutoCAD long-press crosshair cursor.

    const updateSnapIndicator = (snap: SnapResult | null, normalHint?: THREE.Vector3) => {
      const marker = snapMarkerRef.current;
      if (!marker) return;
      if (!snap) {
        marker.visible = false;
        return;
      }
      marker.visible = true;
      const offset = normalHint ? normalHint.clone().multiplyScalar(0.006) : new THREE.Vector3(0, 0.006, 0);
      marker.position.copy(snap.point).add(offset);
      const mat = marker.material as THREE.MeshBasicMaterial;
      mat.color.set(SNAP_COLORS[snap.kind]);
      if (activeCamRef.current) {
        marker.quaternion.copy(activeCamRef.current.quaternion);
      }
    };

    // Interactive pointer state for direct drag, 2D/3D sketching, push/pull, offset, follow_me, measurement, and tape measure
    const dragState: {
      mode:
        | 'none'
        | 'direct_move'
        | 'draw_drag'
        | 'push_pull'
        | 'offset_drag'
        | 'measure_wait_second'
        | 'tape_wait_second';
      startX: number;
      startY: number;
      moved: boolean;
      nodeId?: string;
      objStartPos?: THREE.Vector3;
      planeStart?: THREE.Vector3;
      drawPlane?: SketchPlane;
      drawPlaneOffset?: number;
      drawOnSurface?: boolean;
      drawSurfaceNormal?: THREE.Vector3;
      drawStart3D?: THREE.Vector3;
      drawEnd3D?: THREE.Vector3;
      drawStart2D?: [number, number];
      drawEnd2D?: [number, number];
      pushNode?: SceneNode;
      pushNormalLocal?: THREE.Vector3;
      offsetKind?: 'sketch' | 'face';
      offsetNode?: SceneNode;
      offsetFaceLoop?: CoplanarFaceLoop;
      offsetOrigin?: THREE.Vector3;
      offsetU?: THREE.Vector3;
      offsetV?: THREE.Vector3;
      offsetNormal?: THREE.Vector3;
      offsetPts2D?: [number, number][];
      offsetClosed?: boolean;
      offsetIsCircle?: boolean;
      offsetDistance?: number;
      offsetValid?: boolean;
      measureStart?: THREE.Vector3;
      tapeStart?: THREE.Vector3;
      tapeBaseEdge?: [THREE.Vector3, THREE.Vector3];
      tapePlaneNormal?: THREE.Vector3;
    } = { mode: 'none', startX: 0, startY: 0, moved: false };

    const renderOffsetPreview = (
      pts2D: [number, number][],
      closed: boolean,
      origin: THREE.Vector3,
      u: THREE.Vector3,
      v: THREE.Vector3,
      normal: THREE.Vector3,
      distance: number,
      isCircle: boolean
    ): boolean => {
      clearPreview();
      const res = offsetPolygon2D(pts2D, distance, closed, isCircle);
      const valid = res.valid && res.points.length >= (closed ? 3 : 2);
      const color = valid ? '#22D3EE' : '#EF4444';

      // Render original contour softly
      const origWorld = loop2DToWorld3D(pts2D, origin, u, v, normal, 0.004).map((p) => new THREE.Vector3(...p));
      if (closed && origWorld.length >= 3) origWorld.push(origWorld[0].clone());
      const origLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(origWorld),
        new THREE.LineBasicMaterial({ color: '#F59E0B', transparent: true, opacity: 0.7, depthTest: false })
      );
      origLine.renderOrder = 38;
      previewGroup.add(origLine);

      // Render offset contour brightly
      if (res.points.length >= 2) {
        const offWorld = loop2DToWorld3D(res.points, origin, u, v, normal, 0.006).map((p) => new THREE.Vector3(...p));
        if (closed && offWorld.length >= 3) offWorld.push(offWorld[0].clone());
        const offLine = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(offWorld),
          new THREE.LineBasicMaterial({ color, depthTest: false })
        );
        offLine.renderOrder = 40;
        previewGroup.add(offLine);

        // Translucent band preview for closed valid shapes
        if (valid && closed && res.points.length >= 3) {
          const shape = new THREE.Shape(res.points.map(([x, y]) => new THREE.Vector2(x, y)));
          const sGeom = new THREE.ShapeGeometry(shape);
          const posAttr = sGeom.attributes.position;
          for (let i = 0; i < posAttr.count; i++) {
            const x = posAttr.getX(i);
            const y = posAttr.getY(i);
            const wp = origin
              .clone()
              .addScaledVector(u, x)
              .addScaledVector(v, y)
              .addScaledVector(normal, 0.005);
            posAttr.setXYZ(i, wp.x, wp.y, wp.z);
          }
          sGeom.computeVertexNormals();
          const fill = new THREE.Mesh(
            sGeom,
            new THREE.MeshBasicMaterial({
              color: '#22D3EE',
              transparent: true,
              opacity: 0.14,
              side: THREE.DoubleSide,
              depthWrite: false,
            })
          );
          fill.renderOrder = 37;
          previewGroup.add(fill);
        }
      }

      const dirLabel = closed ? (distance >= 0 ? '外扩' : '内缩') : '偏移';
      const hint = valid
        ? `${dirLabel} ${formatLength(Math.abs(distance), propsRef.current.unit)} · 松开生成或点击右上角输入`
        : res.reason ?? '偏移距离超出边界';
      propsRef.current.onToolHintChange({ cursorPos: null, liveDelta: hint });
      propsRef.current.onActiveDimensionChange?.({
        targetType: 'offset',
        summary: `${dirLabel} ${formatLength(Math.abs(distance), propsRef.current.unit)}`,
        lengthMeters: distance,
      });
      requestRender();
      return valid;
    };

    const renderFollowMePreview = (profileNode: SceneNode, pathNode: SceneNode) => {
      clearPreview();
      const meshData = buildFollowMeMesh(profileNode, pathNode, propsRef.current.nodes, {
        smoothNormals: false,
        explodeFactor: propsRef.current.explodeFactor,
      });
      if (!meshData) return false;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(meshData.positions, 3));
      if (meshData.indices) geom.setIndex(meshData.indices);
      geom.computeVertexNormals();
      const mesh = new THREE.Mesh(
        geom,
        new THREE.MeshStandardMaterial({
          color: '#F59E0B',
          emissive: '#F59E0B',
          emissiveIntensity: 0.22,
          roughness: 0.3,
          metalness: 0.12,
          transparent: true,
          opacity: 0.56,
          side: THREE.DoubleSide,
        })
      );
      mesh.position.set(...meshData.center);
      mesh.renderOrder = 22;
      mesh.raycast = () => {};

      const eGeom = new THREE.EdgesGeometry(geom, 18);
      const eLines = new THREE.LineSegments(
        eGeom,
        new THREE.LineBasicMaterial({ color: '#FDE68A', transparent: true, opacity: 0.9 })
      );
      eLines.raycast = () => {};
      mesh.add(eLines);

      previewGroup.add(mesh);
      requestRender();
      return true;
    };

    const getWorldPointOnPlane = (
      clientX: number,
      clientY: number,
      origin: THREE.Vector3,
      normal: THREE.Vector3
    ): THREE.Vector3 | null => {
      const cam = activeCamRef.current;
      if (!cam) return null;
      const rect = renderer.domElement.getBoundingClientRect();
      _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      _raycaster.setFromCamera(_ndc, cam);
      _plane.setFromNormalAndCoplanarPoint(normal, origin);
      const hit = new THREE.Vector3();
      return _raycaster.ray.intersectPlane(_plane, hit) ? hit : null;
    };

    const renderDrawPreview = (
      p1_2d: [number, number],
      p2_2d: [number, number],
      p1_3d: THREE.Vector3,
      p2_3d: THREE.Vector3,
      tMode: ToolMode,
      plane: SketchPlane,
      planeOffset: number,
      onSurface3D: boolean,
      surfaceNormal: THREE.Vector3,
      alignGuides: Array<{ a: THREE.Vector3; b: THREE.Vector3; color: string }> = []
    ) => {
      clearPreview();
      let label = '';
      const unitSys = propsRef.current.unit;

      if (tMode === 'draw_line') {
        const lift = surfaceNormal.clone().multiplyScalar(0.003);
        const geom = new THREE.BufferGeometry().setFromPoints([
          p1_3d.clone().add(lift),
          p2_3d.clone().add(lift),
        ]);
        const line = new THREE.Line(geom, new THREE.LineBasicMaterial({ color: '#F59E0B', depthTest: false }));
        line.renderOrder = 40;
        previewGroup.add(line);
        const dist = p1_3d.distanceTo(p2_3d);
        let angDeg = 0;
        if (onSurface3D) {
          const dir = p2_3d.clone().sub(p1_3d);
          const { u, v } = getSurfaceTangentBasis([surfaceNormal.x, surfaceNormal.y, surfaceNormal.z]);
          angDeg = Math.round(((Math.atan2(dir.dot(v), dir.dot(u)) * 180) / Math.PI) * 10) / 10;
        } else {
          angDeg =
            Math.round(((Math.atan2(p2_2d[1] - p1_2d[1], p2_2d[0] - p1_2d[0]) * 180) / Math.PI) * 10) / 10;
        }
        label = `L ${formatLength(dist, unitSys)} · ${angDeg}°`;
      } else {
        let pts2D: [number, number][] = [];
        if (tMode === 'draw_rect') {
          pts2D = [p1_2d, [p2_2d[0], p1_2d[1]], p2_2d, [p1_2d[0], p2_2d[1]], p1_2d];
          label = `${formatLength(Math.abs(p2_2d[0] - p1_2d[0]), unitSys)} × ${formatLength(Math.abs(p2_2d[1] - p1_2d[1]), unitSys)}`;
        } else if (tMode === 'draw_circle' || tMode === 'draw_polygon') {
          const r = Math.hypot(p2_2d[0] - p1_2d[0], p2_2d[1] - p1_2d[1]);
          const segs = tMode === 'draw_circle' ? 36 : Math.max(3, propsRef.current.polygonSides);
          for (let i = 0; i <= segs; i++) {
            const ang = (i / segs) * Math.PI * 2;
            pts2D.push([p1_2d[0] + Math.cos(ang) * r, p1_2d[1] + Math.sin(ang) * r]);
          }
          label = `R ${formatLength(r, unitSys)}`;
        }
        if (pts2D.length >= 2) {
          const worldPts = pts2D.map(([a, b]) => plane2DToWorld(a, b, plane, planeOffset));
          const geom = new THREE.BufferGeometry().setFromPoints(worldPts);
          const line = new THREE.Line(geom, new THREE.LineBasicMaterial({ color: '#F59E0B', depthTest: false }));
          line.renderOrder = 40;
          previewGroup.add(line);
        }
      }

      for (const ag of alignGuides) {
        const gGeom = new THREE.BufferGeometry().setFromPoints([ag.a, ag.b]);
        const gLine = new THREE.Line(
          gGeom,
          new THREE.LineDashedMaterial({ color: ag.color, dashSize: 0.06, gapSize: 0.04, depthTest: false })
        );
        gLine.computeLineDistances();
        gLine.renderOrder = 42;
        previewGroup.add(gLine);
      }

      propsRef.current.onToolHintChange({
        cursorPos: p2_3d.toArray() as [number, number, number],
        liveDelta: label || null,
      });
      requestRender();
    };

    const resolveDrawPoint = (
      clientX: number,
      clientY: number,
      sPlane: SketchPlane,
      lockedPlane?: { origin: THREE.Vector3; normal: THREE.Vector3 }
    ): { raw: THREE.Vector3; normal: THREE.Vector3; hitSolid: boolean; snap: SnapResult } | null => {
      const solidHits = getSceneRaycast(clientX, clientY, { solidsOnly: true });
      if (solidHits.length > 0) {
        const hit = solidHits[0];
        const hitPt = hit.point.clone();
        const hitNorm = getWorldNormalFromHit(hit);
        const snap = getPrecisionSnap(clientX, clientY, hitPt, {
          allowGrid: false,
          allowEdges: true,
          allowGuides: true,
          hitFromSolidMesh: true,
        })!;
        return { raw: hitPt, normal: hitNorm, hitSolid: true, snap };
      }

      const fallback = lockedPlane
        ? getCustomPlaneHit(clientX, clientY, lockedPlane.origin, lockedPlane.normal)
        : getWorkPlaneHit(clientX, clientY, sPlane, 0);
      if (!fallback) return null;

      const snap = getPrecisionSnap(clientX, clientY, fallback, {
        allowGrid: true,
        allowEdges: true,
        allowGuides: true,
        hitFromSolidMesh: false,
      })!;
      return {
        raw: fallback,
        normal: lockedPlane ? lockedPlane.normal.clone() : getPlaneNormal(sPlane),
        hitSolid: false,
        snap,
      };
    };

    const canvasEl = renderer.domElement;

    // AutoCAD long-press crosshair cursor state (offset above finger so touch never obscures aim point)
    const crosshairCtrl = {
      timer: 0,
      pending: false,
      active: false,
      pointerId: null as number | null,
      activePointers: new Set<number>(),
      startX: 0,
      startY: 0,
      fingerX: 0,
      fingerY: 0,
      aimX: 0,
      aimY: 0,
      wasOrbitEnabled: true,
    };

    // Deterministic two-finger touch navigation (pinch = zoom canvas, 2-finger drag = pan canvas)
    // Works reliably across ALL drawing/edit tools and both Perspective & Orthographic cameras.
    const touchNav = {
      points: new Map<number, { x: number; y: number }>(),
      active: false,
      suppressUntilAllUp: false,
      prevDist: 0,
      prevMidX: 0,
      prevMidY: 0,
    };
    const _panRight = new THREE.Vector3();
    const _panUp = new THREE.Vector3();
    const _panDelta = new THREE.Vector3();
    const _camOffset = new THREE.Vector3();

    const beginTwoFingerNav = () => {
      const pts = Array.from(touchNav.points.values());
      if (pts.length < 2) return;
      hideCrosshair();
      if (
        dragState.mode === 'draw_drag' ||
        dragState.mode === 'direct_move' ||
        dragState.mode === 'push_pull' ||
        dragState.mode === 'offset_drag'
      ) {
        dragState.mode = 'none';
        clearPreview();
      }
      if (!touchNav.active) {
        // Flush any residual single-finger damping momentum before two-finger zoom/pan
        const prevDamping = orbit.enableDamping;
        orbit.enableDamping = false;
        orbit.update();
        orbit.enableDamping = prevDamping;
      }
      touchNav.active = true;
      touchNav.suppressUntilAllUp = true;
      orbit.enabled = false;
      const [p1, p2] = pts;
      touchNav.prevDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      touchNav.prevMidX = (p1.x + p2.x) * 0.5;
      touchNav.prevMidY = (p1.y + p2.y) * 0.5;
    };

    const computeAimCoords = (clientX: number, clientY: number) => {
      const rect = canvasEl.getBoundingClientRect();
      const localX = Math.max(12, Math.min(rect.width - 12, clientX - rect.left));
      const localY = Math.max(12, Math.min(rect.height - 12, clientY - rect.top));
      const aimLocalY = Math.max(36, localY - CROSSHAIR_OFFSET_Y);
      return {
        fingerX: localX,
        fingerY: localY,
        aimX: rect.left + localX,
        aimY: rect.top + aimLocalY,
        aimLocalX: localX,
        aimLocalY,
      };
    };

    const cancelCrosshairTimer = () => {
      if (crosshairCtrl.timer) {
        window.clearTimeout(crosshairCtrl.timer);
        crosshairCtrl.timer = 0;
      }
      crosshairCtrl.pending = false;
    };

    const hideCrosshair = () => {
      cancelCrosshairTimer();
      if (crosshairCtrl.active) {
        crosshairCtrl.active = false;
        crosshairCtrl.pointerId = null;
        if (dragState.mode === 'none') {
          orbit.enabled = true;
        }
        setCrosshair((prev) => (prev.active ? { ...prev, active: false } : prev));
      }
    };

    // Pending two-click draw anchor (set by long-press crosshair release in draw_line/rect/circle/polygon)
    let pendingDrawAnchor: {
      tMode: ToolMode;
      p1_2d: [number, number];
      p1_3d: THREE.Vector3;
      plane: SketchPlane;
      planeOffset: number;
      onSurface: boolean;
      surfaceNormal: THREE.Vector3;
    } | null = null;

    const commitDrawShape = (
      tMode: ToolMode,
      p1: [number, number],
      p2: [number, number],
      p1_3d: THREE.Vector3,
      p2_3d: THREE.Vector3,
      dPlane: SketchPlane,
      dOffset: number,
      onSurface: boolean,
      surfNorm: THREE.Vector3
    ) => {
      const dist3D = p1_3d.distanceTo(p2_3d);
      const dist2D = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
      if ((tMode === 'draw_line' ? dist3D : dist2D) <= 0.01) return false;

      const nodePos: [number, number, number] =
        dPlane === 'XZ'
          ? [0, dOffset, 0]
          : dPlane === 'YZ'
            ? [dOffset, 0, 0]
            : [0, 0, dOffset];

      if (tMode === 'draw_line') {
        if (onSurface) {
          propsRef.current.onAddNode({
            id: uid('sk'),
            name: '3D 表面线段',
            kind: 'sketch',
            sketchType: 'line',
            sketchPlane: dPlane,
            parentId: null,
            layerId: propsRef.current.activeLayerId,
            visible: true,
            locked: false,
            position: [0, 0, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
            color: '#22D3EE',
            roughness: 0.5,
            metalness: 0.1,
            sketchPoints3D: [
              [p1_3d.x, p1_3d.y, p1_3d.z],
              [p2_3d.x, p2_3d.y, p2_3d.z],
            ],
            surfaceNormal: [surfNorm.x, surfNorm.y, surfNorm.z],
            closed: false,
          });
        } else {
          propsRef.current.onAddNode({
            id: uid('sk'),
            name: '2D 线段',
            kind: 'sketch',
            sketchType: 'line',
            sketchPlane: dPlane,
            parentId: null,
            layerId: propsRef.current.activeLayerId,
            visible: true,
            locked: false,
            position: [0, 0, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
            color: '#22D3EE',
            roughness: 0.5,
            metalness: 0.1,
            sketchPoints: [p1, p2],
            closed: false,
          });
        }
      } else if (tMode === 'draw_rect') {
        propsRef.current.onAddNode({
          id: uid('sk'),
          name: onSurface ? '表面矩形草图' : '2D 矩形',
          kind: 'sketch',
          sketchType: 'rect',
          sketchPlane: dPlane,
          parentId: null,
          layerId: propsRef.current.activeLayerId,
          visible: true,
          locked: false,
          position: nodePos,
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          color: '#22D3EE',
          roughness: 0.5,
          metalness: 0.1,
          sketchPoints: [p1, [p2[0], p1[1]], p2, [p1[0], p2[1]]],
          sketchAngleDeg: 0,
          closed: true,
        });
      } else if (tMode === 'draw_circle' || tMode === 'draw_polygon') {
        const segs = tMode === 'draw_circle' ? 32 : Math.max(3, propsRef.current.polygonSides);
        const pts: [number, number][] = [];
        for (let i = 0; i < segs; i++) {
          const ang = (i / segs) * Math.PI * 2;
          pts.push([p1[0] + Math.cos(ang) * dist2D, p1[1] + Math.sin(ang) * dist2D]);
        }
        propsRef.current.onAddNode({
          id: uid('sk'),
          name: tMode === 'draw_circle' ? (onSurface ? '表面圆面' : '2D 圆面') : `2D ${segs}边形`,
          kind: 'sketch',
          sketchType: tMode === 'draw_circle' ? 'circle' : 'polygon',
          sketchPlane: dPlane,
          parentId: null,
          layerId: propsRef.current.activeLayerId,
          visible: true,
          locked: false,
          position: nodePos,
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          color: '#22D3EE',
          roughness: 0.5,
          metalness: 0.1,
          sketchPoints: pts,
          sketchAngleDeg: 0,
          closed: true,
        });
      }
      return true;
    };

    const performSelectionAt = (clientX: number, clientY: number): string | null => {
      const hits = getSceneRaycast(clientX, clientY);
      if (hits.length === 0) {
        propsRef.current.onSelect({ nodeId: null, subType: propsRef.current.selectionMode });
        return null;
      }

      const hit = hits[0];
      const nodeId = hit.object.userData.nodeId as string;
      const subMode = propsRef.current.selectionMode;
      const mesh = hit.object as THREE.Mesh;

      if (subMode === 'face' && mesh.isMesh && typeof hit.faceIndex === 'number') {
        const faceData = collectCoplanarFaceTriangles(mesh.geometry, hit.faceIndex);
        propsRef.current.onSelect({
          nodeId,
          subType: 'face',
          faceTriangleIndices: faceData.triangleIndices,
          faceNormalLocal: [faceData.normal.x, faceData.normal.y, faceData.normal.z],
          subInfo: {
            label: `多边形面 (${faceData.triangleIndices.length} 三角面)`,
            area: faceData.area,
            normal: [faceData.normal.x, faceData.normal.y, faceData.normal.z],
            triangleCount: faceData.triangleIndices.length,
          },
        });
      } else if (subMode === 'edge' && mesh.isMesh) {
        const localHit = mesh.worldToLocal(hit.point.clone());
        const edgeData = findNearestHardEdge(mesh.geometry, localHit, mesh.matrixWorld);
        if (edgeData) {
          propsRef.current.onSelect({
            nodeId,
            subType: 'edge',
            edgeVerticesLocal: [
              [edgeData.p1Local.x, edgeData.p1Local.y, edgeData.p1Local.z],
              [edgeData.p2Local.x, edgeData.p2Local.y, edgeData.p2Local.z],
            ],
            subInfo: {
              label: '几何硬边 (Edge)',
              length: edgeData.lengthWorld,
            },
          });
        } else {
          propsRef.current.onSelect({ nodeId, subType: 'object' });
        }
      } else if (subMode === 'triangle' && mesh.isMesh && typeof hit.faceIndex === 'number') {
        const tri = extractTriangleDetail(mesh.geometry, hit.faceIndex, mesh.matrixWorld);
        if (tri) {
          propsRef.current.onSelect({
            nodeId,
            subType: 'triangle',
            triangleIndex: hit.faceIndex,
            subInfo: {
              label: `三角面 #${hit.faceIndex}`,
              area: tri.area,
              normal: [tri.normal.x, tri.normal.y, tri.normal.z],
              vertices: [
                [tri.worldVertices[0].x, tri.worldVertices[0].y, tri.worldVertices[0].z],
                [tri.worldVertices[1].x, tri.worldVertices[1].y, tri.worldVertices[1].z],
                [tri.worldVertices[2].x, tri.worldVertices[2].y, tri.worldVertices[2].z],
              ],
            },
          });
        }
      } else {
        propsRef.current.onSelect({ nodeId, subType: 'object' });
      }
      return nodeId;
    };

    const getExtendBoundarySegments = (): ExtendSegment3D[] => {
      const segs: ExtendSegment3D[] = [];
      for (const e of snapCacheRef.current.edges) {
        segs.push({ a: e.a, b: e.b, nodeId: e.nodeId });
      }
      for (const g of snapCacheRef.current.guides) {
        segs.push({ a: g.a, b: g.b });
      }
      return segs;
    };

    const renderExtendPreviewAt = (clientX: number, clientY: number): {
      candidate: ReturnType<typeof findBestExtendCandidate>;
      snapLabel: string | null;
      snapColor: string;
    } => {
      const hits = getSceneRaycast(clientX, clientY);
      clearPreview();
      if (hits.length === 0) {
        propsRef.current.onToolHintChange({
          cursorPos: null,
          liveDelta: extendPickBoundaryRef.current && !extendBoundaryIdRef.current
            ? '指定边界线：请先点选一条参考边/草图'
            : '延伸：瞄准待延伸的开放线段端头',
        });
        requestRender();
        return { candidate: null, snapLabel: null, snapColor: '#22D3EE' };
      }
      const hit = hits[0];
      const nodeId = hit.object.userData.nodeId as string;
      const node = propsRef.current.nodes.find((n) => n.id === nodeId);
      if (!node) return { candidate: null, snapLabel: null, snapColor: '#22D3EE' };

      if (extendPickBoundaryRef.current && !extendBoundaryIdRef.current) {
        propsRef.current.onToolHintChange({
          cursorPos: [hit.point.x, hit.point.y, hit.point.z],
          liveDelta: `点击将「${node.name}」设为延伸边界`,
        });
        return { candidate: null, snapLabel: '边界', snapColor: '#F59E0B' };
      }

      if (node.kind !== 'sketch' || node.closed) {
        propsRef.current.onToolHintChange({
          cursorPos: null,
          liveDelta: '请选择开放的直线或多段线草图进行延伸',
        });
        return { candidate: null, snapLabel: null, snapColor: '#22D3EE' };
      }
      const obj = nodeObjectsRef.current.get(node.id);
      if (!obj) return { candidate: null, snapLabel: null, snapColor: '#22D3EE' };
      obj.updateMatrixWorld(true);

      const cand = findBestExtendCandidate(
        node,
        obj.matrixWorld,
        hit.point,
        getExtendBoundarySegments(),
        extendBoundaryIdRef.current
      );
      if (!cand) {
        propsRef.current.onToolHintChange({
          cursorPos: [hit.point.x, hit.point.y, hit.point.z],
          liveDelta: '该端头延伸方向未检测到相交边界',
        });
        return { candidate: null, snapLabel: '无交点', snapColor: '#EF4444' };
      }

      const extLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([cand.fromPoint, cand.toPoint]),
        new THREE.LineDashedMaterial({
          color: '#22D3EE',
          dashSize: 0.07,
          gapSize: 0.04,
          depthTest: false,
        })
      );
      extLine.computeLineDistances();
      extLine.renderOrder = 42;
      previewGroup.add(extLine);

      const targetDot = new THREE.Mesh(
        new THREE.SphereGeometry(0.032, 12, 12),
        new THREE.MeshBasicMaterial({ color: '#F59E0B', depthTest: false })
      );
      targetDot.position.copy(cand.toPoint);
      targetDot.renderOrder = 45;
      previewGroup.add(targetDot);

      propsRef.current.onToolHintChange({
        cursorPos: [cand.toPoint.x, cand.toPoint.y, cand.toPoint.z],
        liveDelta: `延伸 +${formatLength(cand.distance, propsRef.current.unit)}`,
      });
      requestRender();
      return { candidate: cand, snapLabel: '延伸交点', snapColor: '#F59E0B' };
    };

    const performExtendAt = (clientX: number, clientY: number) => {
      const hits = getSceneRaycast(clientX, clientY);
      if (hits.length === 0) return;
      const hit = hits[0];
      const nodeId = hit.object.userData.nodeId as string;
      const node = propsRef.current.nodes.find((n) => n.id === nodeId);
      if (!node || node.locked) return;

      if (extendPickBoundaryRef.current && !extendBoundaryIdRef.current) {
        setExtendBoundaryId(node.id);
        propsRef.current.onSelect({ nodeId: node.id, subType: 'object' });
        propsRef.current.onToast?.(`已锁定边界「${node.name}」，请点选待延伸的线段端头`);
        return;
      }

      if (node.kind !== 'sketch' || node.closed) {
        propsRef.current.onToast?.('请选择开放的直线或多段线草图进行延伸');
        return;
      }
      const obj = nodeObjectsRef.current.get(node.id);
      if (!obj) return;
      obj.updateMatrixWorld(true);

      const cand = findBestExtendCandidate(
        node,
        obj.matrixWorld,
        hit.point,
        getExtendBoundarySegments(),
        extendBoundaryIdRef.current
      );
      clearPreview();
      if (!cand) {
        propsRef.current.onToast?.('延伸方向上未找到相交的边界线');
        requestRender();
        return;
      }
      const updated = applyExtendToSketchNode(node, obj.matrixWorld, cand.endKind, cand.toPoint);
      propsRef.current.onUpdateNode(node.id, () => updated, true);
      propsRef.current.onSelect({ nodeId: node.id, subType: 'object' });
      propsRef.current.onToast?.(`已延伸 +${formatLength(cand.distance, propsRef.current.unit)}`);
      propsRef.current.onToolHintChange({
        cursorPos: [cand.toPoint.x, cand.toPoint.y, cand.toPoint.z],
        liveDelta: `已延伸 +${formatLength(cand.distance, propsRef.current.unit)}`,
      });
      requestRender();
    };

    const resolveEndpointMovePoint = (clientX: number, clientY: number): SnapResult | null => {
      const sPlane = propsRef.current.sketchPlane;
      const fallbackHit = getWorkPlaneHit(clientX, clientY, sPlane, 0);
      const solidHits = getSceneRaycast(clientX, clientY, { solidsOnly: false });
      const rawPt = solidHits.length > 0 ? solidHits[0].point.clone() : fallbackHit;
      return getPrecisionSnap(clientX, clientY, rawPt, {
        allowGrid: propsRef.current.snapEnabled,
        allowEdges: true,
        allowGuides: true,
        hitFromSolidMesh: solidHits.length > 0,
      });
    };

    const renderBasePointMovePreview = (clientX: number, clientY: number): SnapResult | null => {
      const snap = resolveEndpointMovePoint(clientX, clientY);
      updateSnapIndicator(snap);
      const base = moveBasePointRef.current;
      clearPreview();
      if (base) {
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(0.032, 12, 12),
          new THREE.MeshBasicMaterial({ color: '#F59E0B', depthTest: false })
        );
        dot.position.copy(base);
        dot.renderOrder = 45;
        previewGroup.add(dot);
      }
      if (base && snap) {
        const line = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([base, snap.point]),
          new THREE.LineDashedMaterial({ color: '#22D3EE', dashSize: 0.08, gapSize: 0.04, depthTest: false })
        );
        line.computeLineDistances();
        line.renderOrder = 44;
        previewGroup.add(line);
        const dist = base.distanceTo(snap.point);
        propsRef.current.onToolHintChange({
          cursorPos: [snap.point.x, snap.point.y, snap.point.z],
          liveDelta: `[${snap.label}] 对齐位移 Δ ${formatLength(dist, propsRef.current.unit)}`,
        });
      } else if (snap) {
        propsRef.current.onToolHintChange({
          cursorPos: [snap.point.x, snap.point.y, snap.point.z],
          liveDelta: `[${snap.label}] 点击设为移动基点`,
        });
      }
      requestRender();
      return snap;
    };

    const performBasePointMovePick = (clientX: number, clientY: number) => {
      const selId = propsRef.current.selection.nodeId;
      if (!selId) {
        propsRef.current.onToast?.('请先选择需要移动的物体');
        return;
      }
      const snap = resolveEndpointMovePoint(clientX, clientY);
      if (!snap) return;

      if (!moveBasePointRef.current) {
        setMoveBasePoint([snap.point.x, snap.point.y, snap.point.z]);
        propsRef.current.onToast?.(`已定基点 (${snap.label})，请点选目标端点对齐`);
        renderBasePointMovePreview(clientX, clientY);
        return;
      }

      const obj = nodeObjectsRef.current.get(selId);
      const node = propsRef.current.nodes.find((n) => n.id === selId);
      if (!obj || !node || node.locked) return;

      const deltaWorld = snap.point.clone().sub(moveBasePointRef.current);
      obj.updateMatrixWorld(true);
      const curWorld = obj.getWorldPosition(new THREE.Vector3());
      const nextWorld = curWorld.add(deltaWorld);
      const parentInv = obj.parent ? obj.parent.matrixWorld.clone().invert() : new THREE.Matrix4();
      const nextLocal = nextWorld.applyMatrix4(parentInv);

      clearPreview();
      propsRef.current.onUpdateNode(
        selId,
        (n) => ({
          ...n,
          position: [nextLocal.x, nextLocal.y, nextLocal.z],
        }),
        true
      );
      const dist = deltaWorld.length();
      setMoveBasePoint(null);
      propsRef.current.onToast?.(
        `已端点对齐移动 Δ ${formatLength(dist, propsRef.current.unit)} (${snap.label})`
      );
      propsRef.current.onToolHintChange({
        cursorPos: [snap.point.x, snap.point.y, snap.point.z],
        liveDelta: `已对齐 Δ ${formatLength(dist, propsRef.current.unit)}`,
      });
      requestRender();
    };

    const activatePushPullTarget = (clientX: number, clientY: number, startDrag: boolean): boolean => {
      const hits = getSceneRaycast(clientX, clientY);
      if (hits.length === 0) return false;
      const hit = hits[0];
      const nodeId = hit.object.userData.nodeId as string;
      const node = propsRef.current.nodes.find((n) => n.id === nodeId);
      if (!node || node.locked) return false;

      let localNorm = new THREE.Vector3(0, 1, 0);
      if (hit.face) {
        localNorm.copy(hit.face.normal).normalize();
      }
      pushDraftRef.current = {
        active: true,
        nodeId: node.id,
        normalLocal: localNorm.clone(),
        label: node.name,
        lastDelta: node.kind === 'extrude' ? Math.max(0.05, node.extrudeDepth ?? 0.2) : pushDraftRef.current.lastDelta,
      };
      if (startDrag) {
        dragState.mode = 'push_pull';
        dragState.pushNode = node;
        dragState.pushNormalLocal = localNorm;
        orbit.enabled = false;
      }
      propsRef.current.onSelect({ nodeId: node.id, subType: 'face' });
      propsRef.current.onActiveDimensionChange?.({
        targetType: 'push_pull',
        nodeId: node.id,
        summary: `推拉 ${node.name} · 可输入数值执行`,
        lengthMeters: pushDraftRef.current.lastDelta || 0.2,
      });
      propsRef.current.onToolHintChange({
        cursorPos: [hit.point.x, hit.point.y, hit.point.z],
        liveDelta: `已选「${node.name}」· 拖拽或输入数值推拉`,
      });
      return true;
    };

    const activateOffsetTarget = (clientX: number, clientY: number, startDrag: boolean): boolean => {
      const hits = getSceneRaycast(clientX, clientY);
      if (hits.length === 0) {
        clearPreview();
        offsetDraftRef.current.active = false;
        propsRef.current.onActiveDimensionChange?.(null);
        return false;
      }
      const hit = hits[0];
      const nodeId = hit.object.userData.nodeId as string;
      const node = propsRef.current.nodes.find((n) => n.id === nodeId);
      if (!node) return false;

      if (node.kind === 'sketch') {
        const worldPts = buildSketchOutlinePoints(node).map((p) => {
          const obj = nodeObjectsRef.current.get(node.id);
          return obj ? p.clone().applyMatrix4(obj.matrixWorld) : p.clone();
        });
        const closed = Boolean(node.closed);
        const ptsUnique = closed && worldPts.length > 2 ? worldPts.slice(0, -1) : worldPts;
        if (ptsUnique.length < (closed ? 3 : 2)) return false;

        let nVec = new THREE.Vector3(0, 1, 0);
        if (node.sketchPoints3D && node.sketchPoints3D.length >= 2 && node.surfaceNormal) {
          nVec.set(...node.surfaceNormal).normalize();
        } else {
          const plane = node.sketchPlane ?? 'XZ';
          nVec = getPlaneNormal(plane);
          const obj = nodeObjectsRef.current.get(node.id);
          if (obj) {
            const qRot = new THREE.Quaternion();
            obj.getWorldQuaternion(qRot);
            nVec.applyQuaternion(qRot).normalize();
          }
        }
        const origin = new THREE.Vector3();
        for (const p of ptsUnique) origin.add(p);
        origin.divideScalar(ptsUnique.length);
        const { u, v, n } = getSurfaceTangentBasis([nVec.x, nVec.y, nVec.z]);
        const pts2D: [number, number][] = ptsUnique.map((p) => {
          const rel = p.clone().sub(origin);
          return [rel.dot(u), rel.dot(v)];
        });

        if (startDrag) {
          dragState.mode = 'offset_drag';
          dragState.offsetKind = 'sketch';
          dragState.offsetNode = node;
          dragState.offsetOrigin = origin;
          dragState.offsetU = u;
          dragState.offsetV = v;
          dragState.offsetNormal = n;
          dragState.offsetPts2D = pts2D;
          dragState.offsetClosed = closed;
          dragState.offsetIsCircle = node.sketchType === 'circle';
          dragState.offsetDistance = offsetDraftRef.current.lastDistance;
          dragState.offsetValid = true;
          orbit.enabled = false;
        }

        offsetDraftRef.current.active = true;
        offsetDraftRef.current.kind = 'sketch';
        offsetDraftRef.current.node = node;
        offsetDraftRef.current.faceLoop = undefined;
        offsetDraftRef.current.sourceLabel = node.name;

        propsRef.current.onSelect({ nodeId: node.id, subType: 'object' });
        propsRef.current.onActiveDimensionChange?.({
          targetType: 'offset',
          nodeId: node.id,
          summary: `偏移 ${node.name} · 可输入数值执行`,
          lengthMeters: offsetDraftRef.current.lastDistance,
        });
        renderOffsetPreview(
          pts2D,
          closed,
          origin,
          u,
          v,
          n,
          offsetDraftRef.current.lastDistance || 0.05,
          node.sketchType === 'circle'
        );
        return true;
      }

      const mesh = hit.object as THREE.Mesh;
      if (mesh.isMesh && typeof hit.faceIndex === 'number') {
        const faceData = collectCoplanarFaceTriangles(mesh.geometry, hit.faceIndex);
        if (faceData.trianglePositions.length < 9) return false;
        mesh.updateMatrixWorld(true);
        const worldTris = new Float32Array(faceData.trianglePositions.length);
        const tv = new THREE.Vector3();
        for (let i = 0; i < faceData.trianglePositions.length; i += 3) {
          tv.set(
            faceData.trianglePositions[i],
            faceData.trianglePositions[i + 1],
            faceData.trianglePositions[i + 2]
          ).applyMatrix4(mesh.matrixWorld);
          worldTris[i] = tv.x;
          worldTris[i + 1] = tv.y;
          worldTris[i + 2] = tv.z;
        }
        const normalMat = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
        const worldNormal = faceData.normal.clone().applyMatrix3(normalMat).normalize();
        const loop = extractCoplanarBoundaryLoop(worldTris, worldNormal);
        if (!loop) {
          propsRef.current.onToast?.('未识别到该表面的有效闭合外边界');
          return false;
        }

        if (startDrag) {
          dragState.mode = 'offset_drag';
          dragState.offsetKind = 'face';
          dragState.offsetNode = node;
          dragState.offsetFaceLoop = loop;
          dragState.offsetOrigin = loop.origin;
          dragState.offsetU = loop.u;
          dragState.offsetV = loop.v;
          dragState.offsetNormal = loop.normal;
          dragState.offsetPts2D = loop.loop2D;
          dragState.offsetClosed = true;
          dragState.offsetIsCircle = false;
          dragState.offsetDistance = -0.05;
          dragState.offsetValid = true;
          orbit.enabled = false;
        }

        offsetDraftRef.current.active = true;
        offsetDraftRef.current.kind = 'face';
        offsetDraftRef.current.node = node;
        offsetDraftRef.current.faceLoop = loop;
        offsetDraftRef.current.sourceLabel = node.name;

        propsRef.current.onSelect({ nodeId: node.id, subType: 'face' });
        propsRef.current.onActiveDimensionChange?.({
          targetType: 'offset',
          nodeId: node.id,
          summary: `表面偏移 ${node.name} · 可输入数值执行`,
          lengthMeters: -0.05,
        });
        renderOffsetPreview(loop.loop2D, true, loop.origin, loop.u, loop.v, loop.normal, -0.05, false);
        return true;
      }
      return false;
    };

    const performPolylinePickAt = (clientX: number, clientY: number) => {
      const sPlane = propsRef.current.sketchPlane;
      const lockedPlane =
        polylineRef.current.length > 0 && polylineNormalRef.current
          ? {
              origin: new THREE.Vector3(...polylineRef.current[0]),
              normal: new THREE.Vector3(...polylineNormalRef.current),
            }
          : undefined;
      const res = resolveDrawPoint(clientX, clientY, sPlane, lockedPlane);
      if (!res) return;
      const pt3D = res.snap.point;
      const nextPts: [number, number, number][] = [
        ...polylineRef.current,
        [pt3D.x, pt3D.y, pt3D.z],
      ];
      const is3D =
        polylineIs3DRef.current ||
        res.hitSolid ||
        Math.abs(getPlaneOffsetFromWorld(pt3D, sPlane)) > 0.008;
      if (!polylineNormalRef.current) {
        setPolylineSurfaceNormal([res.normal.x, res.normal.y, res.normal.z]);
      }
      setPolylineIs3D(is3D);
      setPolylinePoints(nextPts);

      clearPreview();
      if (nextPts.length >= 2) {
        const worldPts = nextPts.map((p) => new THREE.Vector3(...p));
        const line = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(worldPts),
          new THREE.LineBasicMaterial({ color: '#F59E0B', depthTest: false })
        );
        line.renderOrder = 40;
        previewGroup.add(line);
        const segLen = worldPts[worldPts.length - 2].distanceTo(worldPts[worldPts.length - 1]);
        propsRef.current.onActiveDimensionChange?.({
          targetType: 'polyline_next',
          sketchType: is3D ? 'line3d' : 'line',
          summary: `当前段 ${formatLength(segLen, propsRef.current.unit)} · 继续点选或输入下一段`,
          lengthMeters: segLen,
          angleDeg: 0,
        });
      } else {
        propsRef.current.onActiveDimensionChange?.({
          targetType: 'polyline_next',
          sketchType: is3D ? 'line3d' : 'line',
          summary: '已定起点 · 输入长度与角度',
          lengthMeters: 0.5,
          angleDeg: 0,
        });
      }
      requestRender();
    };

    const performMeasurePickAt = (clientX: number, clientY: number) => {
      const sPlane = propsRef.current.sketchPlane;
      const res = resolveDrawPoint(clientX, clientY, sPlane);
      if (!res) return;
      const pt = res.snap.point;
      if (dragState.mode !== 'measure_wait_second' || !dragState.measureStart) {
        dragState.mode = 'measure_wait_second';
        dragState.measureStart = pt;
        clearPreview();
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(0.035, 12, 12),
          new THREE.MeshBasicMaterial({ color: '#F59E0B', depthTest: false })
        );
        dot.position.copy(pt);
        dot.renderOrder = 45;
        previewGroup.add(dot);
        propsRef.current.onToolHintChange({
          cursorPos: pt.toArray() as [number, number, number],
          liveDelta: `[${res.snap.label}] 已定起点，点击第二点完成测量`,
        });
        requestRender();
      } else {
        const p1 = dragState.measureStart;
        const p2 = pt;
        const dist = p1.distanceTo(p2);
        clearPreview();
        dragState.mode = 'none';
        dragState.measureStart = undefined;
        if (dist > 0.002) {
          propsRef.current.onAddMeasurement({
            id: uid('meas'),
            p1: [p1.x, p1.y, p1.z],
            p2: [p2.x, p2.y, p2.z],
            type: 'distance',
            distanceMeters: dist,
          });
        }
        propsRef.current.onToolHintChange({
          cursorPos: null,
          liveDelta: formatLength(dist, propsRef.current.unit),
        });
        requestRender();
      }
    };

    const performTapePickAt = (clientX: number, clientY: number) => {
      const sPlane = propsRef.current.sketchPlane;
      const res = resolveDrawPoint(clientX, clientY, sPlane);
      if (!res) return;
      const pt = res.snap.point;
      if (dragState.mode !== 'tape_wait_second' || !dragState.tapeStart) {
        dragState.mode = 'tape_wait_second';
        dragState.tapeStart = pt.clone();
        dragState.tapeBaseEdge =
          (res.snap.kind === 'edge' || res.snap.kind === 'guide') && res.snap.edge
            ? res.snap.edge
            : undefined;
        dragState.tapePlaneNormal = res.normal.clone();
        tapeDraftRef.current.waitingSecond = true;
        tapeDraftRef.current.start = pt.clone();
        tapeDraftRef.current.lastHover = pt.clone();
        tapeDraftRef.current.baseEdge = dragState.tapeBaseEdge;
        tapeDraftRef.current.planeNormal = res.normal.clone();
        clearPreview();
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(0.032, 12, 12),
          new THREE.MeshBasicMaterial({ color: '#38BDF8', depthTest: false })
        );
        dot.position.copy(pt);
        dot.renderOrder = 45;
        previewGroup.add(dot);
        propsRef.current.onToolHintChange({
          cursorPos: pt.toArray() as [number, number, number],
          liveDelta: dragState.tapeBaseEdge
            ? `[${res.snap.label}] 垂直拖出平行参考线，或输入距离`
            : `[${res.snap.label}] 点选第二点生成卷尺参考线`,
        });
        propsRef.current.onActiveDimensionChange?.({
          targetType: 'guide',
          summary: dragState.tapeBaseEdge ? '偏移距离 500 mm' : '卷尺距离 500 mm',
          lengthMeters: 0.5,
        });
        requestRender();
      } else {
        const p1 = dragState.tapeStart;
        const p2 = pt;
        const baseEdge = dragState.tapeBaseEdge;
        clearPreview();
        dragState.mode = 'none';
        dragState.tapeStart = undefined;
        dragState.tapeBaseEdge = undefined;
        tapeDraftRef.current.waitingSecond = false;
        tapeDraftRef.current.start = null;
        tapeDraftRef.current.baseEdge = undefined;
        if (baseEdge) {
          const edgeDir = baseEdge[1].clone().sub(baseEdge[0]).normalize();
          const toP2 = p2.clone().sub(p1);
          const along = edgeDir.clone().multiplyScalar(toP2.dot(edgeDir));
          const perpVec = toP2.clone().sub(along);
          const offsetDist = perpVec.length();
          if (offsetDist > 0.005) {
            const perpDir = perpVec.clone().normalize();
            const midRef = p1.clone().add(perpVec);
            const g1 = midRef.clone().addScaledVector(edgeDir, -8);
            const g2 = midRef.clone().addScaledVector(edgeDir, 8);
            propsRef.current.onAddGuide({
              id: uid('guide'),
              p1: [g1.x, g1.y, g1.z],
              p2: [g2.x, g2.y, g2.z],
              kind: 'parallel',
              distanceMeters: offsetDist,
              origin: [p1.x, p1.y, p1.z],
              dir: [perpDir.x, perpDir.y, perpDir.z],
            });
          }
        } else {
          const dist = p1.distanceTo(p2);
          if (dist > 0.005) {
            const dir = p2.clone().sub(p1).normalize();
            propsRef.current.onAddGuide({
              id: uid('guide'),
              p1: [p1.x, p1.y, p1.z],
              p2: [p2.x, p2.y, p2.z],
              kind: 'segment',
              distanceMeters: dist,
              origin: [p1.x, p1.y, p1.z],
              dir: [dir.x, dir.y, dir.z],
            });
          }
        }
        requestRender();
      }
    };

    const performFollowMePickAt = (clientX: number, clientY: number) => {
      const hits = getSceneRaycast(clientX, clientY);
      if (hits.length === 0) return;
      const nodeId = hits[0].object.userData.nodeId as string;
      const node = propsRef.current.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const curProfileId = followProfileIdRef.current;
      if (!curProfileId) {
        if (!isValidFollowMeProfile(node)) {
          propsRef.current.onToast?.('第 1 步请先点选一个闭合的 2D 截面草图（如圆、矩形或多边形）');
          return;
        }
        setFollowProfileId(node.id);
        propsRef.current.onSelect({ nodeId: node.id, subType: 'object' });
        propsRef.current.onToolHintChange({
          cursorPos: null,
          liveDelta: `已选截面「${node.name}」· 请点选引导路径草图`,
        });
        return;
      }
      if (node.id === curProfileId) {
        propsRef.current.onToast?.('引导路径不能与截面为同一草图，请点选另一条草图路径');
        return;
      }
      if (!isValidFollowMePath(node)) {
        propsRef.current.onToast?.('第 2 步请点选草图路径（直线、多段线、矩形、圆或多边形）');
        return;
      }
      const profileNode = propsRef.current.nodes.find((n) => n.id === curProfileId);
      if (!profileNode) {
        setFollowProfileId(null);
        return;
      }
      const meshData = buildFollowMeMesh(profileNode, node, propsRef.current.nodes, {
        smoothNormals: false,
        explodeFactor: propsRef.current.explodeFactor,
      });
      if (!meshData) {
        propsRef.current.onToast?.('路径跟随生成失败，请检查截面与路径几何');
        return;
      }
      clearPreview();
      const newNode: SceneNode = {
        id: uid('fm'),
        name: `${profileNode.name} 沿路径`,
        kind: 'custom_mesh',
        parentId: null,
        layerId: propsRef.current.activeLayerId,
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
      propsRef.current.onAddNode(newNode);
      propsRef.current.onSelect({ nodeId: newNode.id, subType: 'object' });
      setFollowProfileId(null);
      followHoverPathRef.current = null;
      propsRef.current.onToast?.(`已生成路径跟随实体「${newNode.name}」`);
    };

    const performDrawAimRelease = (aimX: number, aimY: number) => {
      const tMode = propsRef.current.toolMode;
      const sPlane = propsRef.current.sketchPlane;
      if (pendingDrawAnchor && pendingDrawAnchor.tMode === tMode) {
        const a = pendingDrawAnchor;
        const lockedPlane =
          tMode === 'draw_line'
            ? { origin: a.p1_3d, normal: a.surfaceNormal }
            : { origin: plane2DToWorld(0, 0, a.plane, a.planeOffset), normal: getPlaneNormal(a.plane) };
        const res = resolveDrawPoint(aimX, aimY, a.plane, lockedPlane);
        pendingDrawAnchor = null;
        clearPreview();
        if (res) {
          const end3D = res.snap.point;
          const end2D = worldToPlane2D(end3D, a.plane);
          commitDrawShape(
            tMode,
            a.p1_2d,
            end2D,
            a.p1_3d,
            end3D,
            a.plane,
            a.planeOffset,
            a.onSurface || res.hitSolid,
            a.surfaceNormal
          );
        }
        propsRef.current.onToolHintChange({ cursorPos: null, liveDelta: null });
        requestRender();
      } else {
        const res = resolveDrawPoint(aimX, aimY, sPlane);
        if (!res) return;
        const startPt = res.snap.point;
        const effPlane = res.hitSolid ? getDominantSketchPlane(res.normal) : sPlane;
        const off = getPlaneOffsetFromWorld(startPt, effPlane);
        const p2d = worldToPlane2D(startPt, effPlane);
        pendingDrawAnchor = {
          tMode,
          p1_2d: p2d,
          p1_3d: startPt.clone(),
          plane: effPlane,
          planeOffset: off,
          onSurface: res.hitSolid || Math.abs(off) > 0.008,
          surfaceNormal: res.normal.clone(),
        };
        clearPreview();
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(0.032, 12, 12),
          new THREE.MeshBasicMaterial({ color: '#F59E0B', depthTest: false })
        );
        dot.position.copy(startPt);
        dot.renderOrder = 45;
        previewGroup.add(dot);
        propsRef.current.onToolHintChange({
          cursorPos: [startPt.x, startPt.y, startPt.z],
          liveDelta: `[${res.snap.label}] 已定起点，请长按或点选终点`,
        });
        requestRender();
      }
    };

    const updateCrosshairAim = (clientX: number, clientY: number) => {
      const coords = computeAimCoords(clientX, clientY);
      crosshairCtrl.fingerX = clientX;
      crosshairCtrl.fingerY = clientY;
      crosshairCtrl.aimX = coords.aimX;
      crosshairCtrl.aimY = coords.aimY;

      const tMode = propsRef.current.toolMode;
      const sPlane = propsRef.current.sketchPlane;
      let snapLabel: string | null = null;
      let snapColor = '#22D3EE';
      let modeLabel: string | null = null;

      if (tMode === 'extend') {
        const ext = renderExtendPreviewAt(coords.aimX, coords.aimY);
        snapLabel = ext.snapLabel;
        snapColor = ext.snapColor;
        modeLabel = '延伸瞄准';
      } else if (tMode === 'move' && moveSubModeRef.current === 'base_point') {
        const snap = renderBasePointMovePreview(coords.aimX, coords.aimY);
        snapLabel = snap ? snap.label : null;
        snapColor = snap ? SNAP_COLORS[snap.kind] : '#22D3EE';
        modeLabel = moveBasePointRef.current ? '目标端点' : '移动基点';
      } else if (tMode.startsWith('draw_') || tMode === 'measure' || tMode === 'tape_measure') {
        const anchor = pendingDrawAnchor && pendingDrawAnchor.tMode === tMode ? pendingDrawAnchor : null;
        const lockedPlane =
          anchor
            ? tMode === 'draw_line'
              ? { origin: anchor.p1_3d, normal: anchor.surfaceNormal }
              : { origin: plane2DToWorld(0, 0, anchor.plane, anchor.planeOffset), normal: getPlaneNormal(anchor.plane) }
            : tMode === 'draw_polyline' && polylineRef.current.length > 0 && polylineNormalRef.current
              ? {
                  origin: new THREE.Vector3(...polylineRef.current[0]),
                  normal: new THREE.Vector3(...polylineNormalRef.current),
                }
              : undefined;
        const res = resolveDrawPoint(coords.aimX, coords.aimY, anchor?.plane ?? sPlane, lockedPlane);
        if (res) {
          updateSnapIndicator(res.snap, res.normal);
          snapLabel = res.snap.kind !== 'grid' && res.snap.kind !== 'surface' ? res.snap.label : null;
          snapColor = SNAP_COLORS[res.snap.kind];
          if (anchor) {
            const p2d = worldToPlane2D(res.snap.point, anchor.plane);
            renderDrawPreview(
              anchor.p1_2d,
              p2d,
              anchor.p1_3d,
              res.snap.point,
              tMode,
              anchor.plane,
              anchor.planeOffset,
              anchor.onSurface || res.hitSolid,
              anchor.surfaceNormal
            );
          } else if (tMode === 'draw_polyline' && polylineRef.current.length > 0) {
            clearPreview();
            const existingWorld = polylineRef.current.map((p) => new THREE.Vector3(...p));
            const line = new THREE.Line(
              new THREE.BufferGeometry().setFromPoints([...existingWorld, res.snap.point]),
              new THREE.LineBasicMaterial({ color: '#F59E0B', depthTest: false })
            );
            line.renderOrder = 40;
            previewGroup.add(line);
            const segDist = existingWorld[existingWorld.length - 1].distanceTo(res.snap.point);
            propsRef.current.onToolHintChange({
              cursorPos: [res.snap.point.x, res.snap.point.y, res.snap.point.z],
              liveDelta: `[${res.snap.label}] ${formatLength(segDist, propsRef.current.unit)}`,
            });
            requestRender();
          } else {
            propsRef.current.onToolHintChange({
              cursorPos: [res.snap.point.x, res.snap.point.y, res.snap.point.z],
              liveDelta: snapLabel ? `[${snapLabel}] 松开定位于十字光标处` : '松开定位于十字光标处',
            });
            requestRender();
          }
        }
        modeLabel = anchor ? '定终点' : '十字瞄准';
      } else {
        // Select / Offset / Push-Pull / Follow-Me / Move precision picking
        const hits = getSceneRaycast(coords.aimX, coords.aimY);
        if (hits.length > 0) {
          const hitNodeId = hits[0].object.userData.nodeId as string;
          const hitNode = propsRef.current.nodes.find((n) => n.id === hitNodeId);
          snapLabel = hitNode ? hitNode.name : '目标';
          snapColor = '#22D3EE';
          propsRef.current.onToolHintChange({
            cursorPos: [hits[0].point.x, hits[0].point.y, hits[0].point.z],
            liveDelta: hitNode ? `松开选中「${hitNode.name}」` : null,
          });
        } else {
          snapLabel = null;
          propsRef.current.onToolHintChange({ cursorPos: null, liveDelta: '移动十字光标对准物体或线条' });
        }
        modeLabel = tMode === 'select' ? '精密点选' : null;
      }

      setCrosshair({
        active: true,
        fingerX: coords.fingerX,
        fingerY: coords.fingerY,
        aimX: coords.aimLocalX,
        aimY: coords.aimLocalY,
        snapLabel,
        snapColor,
        modeLabel,
      });
    };

    const handlePointerDown = (e: PointerEvent) => {
      crosshairCtrl.activePointers.add(e.pointerId);
      if (e.pointerType === 'touch') {
        touchNav.points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (touchNav.points.size >= 2 || crosshairCtrl.activePointers.size > 1) {
        beginTwoFingerNav();
        return;
      }
      if (touchNav.suppressUntilAllUp) {
        return;
      }

      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (transform.dragging) return;

      dragState.startX = e.clientX;
      dragState.startY = e.clientY;
      dragState.moved = false;

      const tMode = propsRef.current.toolMode;
      const sPlane = propsRef.current.sketchPlane;

      // Schedule AutoCAD long-press crosshair (offset above finger) across drawing, selecting, extend, move, offset, push_pull, measure, tape_measure, follow_me
      const canCrosshair = !transform.axis;
      if (canCrosshair) {
        cancelCrosshairTimer();
        crosshairCtrl.pending = true;
        crosshairCtrl.pointerId = e.pointerId;
        crosshairCtrl.startX = e.clientX;
        crosshairCtrl.startY = e.clientY;
        crosshairCtrl.wasOrbitEnabled = orbit.enabled;
        const holdX = e.clientX;
        const holdY = e.clientY;
        crosshairCtrl.timer = window.setTimeout(() => {
          crosshairCtrl.timer = 0;
          if (!crosshairCtrl.pending || crosshairCtrl.activePointers.size > 1 || transform.dragging) return;
          crosshairCtrl.pending = false;
          // Cancel any in-flight drag start triggered immediately on pointerdown so crosshair cleanly takes over
          if (dragState.mode === 'draw_drag' || dragState.mode === 'direct_move' || dragState.mode === 'push_pull' || dragState.mode === 'offset_drag') {
            dragState.mode = 'none';
            clearPreview();
          }
          crosshairCtrl.active = true;
          orbit.enabled = false;
          updateCrosshairAim(holdX, holdY);
        }, CROSSHAIR_HOLD_MS);
      }

      // If user previously placed a start anchor via long-press crosshair, complete shape on tap!
      if (
        (tMode === 'draw_line' || tMode === 'draw_rect' || tMode === 'draw_circle' || tMode === 'draw_polygon') &&
        pendingDrawAnchor &&
        pendingDrawAnchor.tMode === tMode
      ) {
        return;
      }

      // Endpoint-to-Endpoint Move Mode
      if (tMode === 'move' && moveSubModeRef.current === 'base_point') {
        return;
      }

      // Extend Mode (commit on pointerup so long-press crosshair can aim first!)
      if (tMode === 'extend') {
        return;
      }

      // 2D & 3D Surface Sketch Drag Creation (mouse/direct drag)
      if (tMode === 'draw_line' || tMode === 'draw_rect' || tMode === 'draw_circle' || tMode === 'draw_polygon') {
        const res = resolveDrawPoint(e.clientX, e.clientY, sPlane);
        if (res) {
          const startPt = res.snap.point;
          const effectivePlane = res.hitSolid ? getDominantSketchPlane(res.normal) : sPlane;
          const planeOffset = getPlaneOffsetFromWorld(startPt, effectivePlane);
          const p2d = worldToPlane2D(startPt, effectivePlane);

          dragState.mode = 'draw_drag';
          dragState.drawPlane = effectivePlane;
          dragState.drawPlaneOffset = planeOffset;
          dragState.drawOnSurface = res.hitSolid || Math.abs(planeOffset) > 0.008;
          dragState.drawSurfaceNormal = res.normal.clone();
          dragState.drawStart3D = startPt.clone();
          dragState.drawEnd3D = startPt.clone();
          dragState.drawStart2D = p2d;
          dragState.drawEnd2D = p2d;
          orbit.enabled = false;
          renderDrawPreview(
            p2d,
            p2d,
            startPt,
            startPt,
            tMode,
            effectivePlane,
            planeOffset,
            Boolean(dragState.drawOnSurface),
            res.normal
          );
        }
        return;
      }

      // Polyline, Measure, Tape Measure (defer to pointerup so long-press crosshair can aim accurately before commit)
      if (tMode === 'draw_polyline' || tMode === 'measure' || tMode === 'tape_measure') {
        return;
      }

      // Push/Pull Tool (supports live drag OR tap-to-open immediate numeric input)
      if (tMode === 'push_pull') {
        activatePushPullTarget(e.clientX, e.clientY, true);
        return;
      }

      // Offset Tool (supports live drag OR tap-to-open immediate numeric input)
      if (tMode === 'offset') {
        activateOffsetTarget(e.clientX, e.clientY, true);
        return;
      }

      // Follow Me Tool (defer to pointerup so long-press crosshair can aim accurately)
      if (tMode === 'follow_me') {
        return;
      }

      // Direct Move Drag (smooth 1:1 on plane passing through picked point — zero jump when snap is off!)
      if (tMode === 'move' && moveSubModeRef.current === 'gizmo' && propsRef.current.selection.nodeId && !transform.axis) {
        const hits = getSceneRaycast(e.clientX, e.clientY);
        const selId = propsRef.current.selection.nodeId;
        if (hits.length > 0 && hits[0].object.userData.nodeId === selId) {
          const obj = nodeObjectsRef.current.get(selId);
          const pickWorld = hits[0].point.clone();
          const planeNormal = getPlaneNormal(sPlane);
          const planeHit = getCustomPlaneHit(e.clientX, e.clientY, pickWorld, planeNormal);
          if (obj && planeHit) {
            dragState.mode = 'direct_move';
            dragState.nodeId = selId;
            dragState.objStartPos = obj.position.clone();
            dragState.planeStart = planeHit;
            dragState.drawSurfaceNormal = planeNormal;
            orbit.enabled = false;
          }
        }
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch' && touchNav.points.has(e.pointerId)) {
        touchNav.points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (touchNav.active && touchNav.points.size >= 2) {
        const [p1, p2] = Array.from(touchNav.points.values());
        const currDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const currMidX = (p1.x + p2.x) * 0.5;
        const currMidY = (p1.y + p2.y) * 0.5;
        const cam = activeCamRef.current;
        if (!cam) return;
        const h = Math.max(1, canvasEl.clientHeight);

        // Two-finger pan in screen space (1:1 with finger midpoint motion)
        const dx = currMidX - touchNav.prevMidX;
        const dy = currMidY - touchNav.prevMidY;
        if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
          let unitsPerPx = 0.01;
          if ((cam as THREE.PerspectiveCamera).isPerspectiveCamera) {
            const pCam = cam as THREE.PerspectiveCamera;
            const dist = pCam.position.distanceTo(orbit.target);
            const targetH = 2 * dist * Math.tan(THREE.MathUtils.degToRad(pCam.fov * 0.5));
            unitsPerPx = targetH / h;
          } else {
            const oCam = cam as THREE.OrthographicCamera;
            unitsPerPx = (oCam.top - oCam.bottom) / oCam.zoom / h;
          }
          cam.updateMatrix();
          _panRight.setFromMatrixColumn(cam.matrix, 0);
          _panUp.setFromMatrixColumn(cam.matrix, 1);
          _panDelta
            .copy(_panRight)
            .multiplyScalar(-dx * unitsPerPx)
            .addScaledVector(_panUp, dy * unitsPerPx);
          cam.position.add(_panDelta);
          orbit.target.add(_panDelta);
        }

        // Two-finger pinch zoom (spread = zoom in, pinch = zoom out)
        if (touchNav.prevDist > 8 && currDist > 8) {
          const ratio = touchNav.prevDist / currDist;
          if ((cam as THREE.PerspectiveCamera).isPerspectiveCamera) {
            _camOffset.subVectors(cam.position, orbit.target);
            const nextLen = THREE.MathUtils.clamp(
              _camOffset.length() * ratio,
              orbit.minDistance,
              orbit.maxDistance
            );
            if (_camOffset.lengthSq() > 1e-10) {
              _camOffset.setLength(nextLen);
              cam.position.copy(orbit.target).add(_camOffset);
            }
          } else {
            const oCam = cam as THREE.OrthographicCamera;
            oCam.zoom = THREE.MathUtils.clamp(oCam.zoom * (currDist / touchNav.prevDist), 0.1, 20);
            oCam.updateProjectionMatrix();
          }
        }

        touchNav.prevDist = currDist;
        touchNav.prevMidX = currMidX;
        touchNav.prevMidY = currMidY;
        requestRender();
        return;
      }
      if (touchNav.suppressUntilAllUp) {
        return;
      }

      const distMoved = Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY);
      if (distMoved > 4) dragState.moved = true;

      // Active AutoCAD long-press crosshair takes priority while finger slides
      if (crosshairCtrl.active && crosshairCtrl.pointerId === e.pointerId) {
        updateCrosshairAim(e.clientX, e.clientY);
        return;
      }

      // Cancel pending long-press if user starts panning/orbiting/dragging normally
      if (crosshairCtrl.pending && distMoved > 10) {
        cancelCrosshairTimer();
      }

      const tMode = propsRef.current.toolMode;
      const sPlane = propsRef.current.sketchPlane;

      // Live drawing preview (no auto-alignment dashed helper clutter)
      if (dragState.mode === 'draw_drag' && dragState.drawStart2D && dragState.drawStart3D) {
        const dPlane = dragState.drawPlane ?? sPlane;
        const dOffset = dragState.drawPlaneOffset ?? 0;
        const dNormal = dragState.drawSurfaceNormal ?? getPlaneNormal(dPlane);
        const lockedPlane =
          tMode === 'draw_line'
            ? { origin: dragState.drawStart3D, normal: dNormal }
            : {
                origin: plane2DToWorld(0, 0, dPlane, dOffset),
                normal: getPlaneNormal(dPlane),
              };
        const res = resolveDrawPoint(e.clientX, e.clientY, dPlane, lockedPlane);
        if (res) {
          const endPt3D = res.snap.point;
          const p2d = worldToPlane2D(endPt3D, dPlane);
          dragState.drawEnd3D = endPt3D;
          dragState.drawEnd2D = p2d;
          updateSnapIndicator(res.snap, dNormal);
          renderDrawPreview(
            dragState.drawStart2D,
            p2d,
            dragState.drawStart3D,
            endPt3D,
            tMode,
            dPlane,
            dOffset,
            Boolean(dragState.drawOnSurface || res.hitSolid),
            dNormal
          );
        }
        return;
      }

      // Live rubber-band preview when completing two-click draw after long-press crosshair
      if (
        (tMode === 'draw_line' || tMode === 'draw_rect' || tMode === 'draw_circle' || tMode === 'draw_polygon') &&
        pendingDrawAnchor &&
        pendingDrawAnchor.tMode === tMode
      ) {
        const a = pendingDrawAnchor;
        const lockedPlane =
          tMode === 'draw_line'
            ? { origin: a.p1_3d, normal: a.surfaceNormal }
            : { origin: plane2DToWorld(0, 0, a.plane, a.planeOffset), normal: getPlaneNormal(a.plane) };
        const res = resolveDrawPoint(e.clientX, e.clientY, a.plane, lockedPlane);
        if (res) {
          updateSnapIndicator(res.snap, a.surfaceNormal);
          const p2d = worldToPlane2D(res.snap.point, a.plane);
          renderDrawPreview(
            a.p1_2d,
            p2d,
            a.p1_3d,
            res.snap.point,
            tMode,
            a.plane,
            a.planeOffset,
            a.onSurface || res.hitSolid,
            a.surfaceNormal
          );
        }
        return;
      }

      // Smooth 1:1 Direct Move (only snaps or center-aligns when Snap is explicitly ON!)
      if (dragState.mode === 'direct_move' && dragState.nodeId && dragState.objStartPos && dragState.planeStart) {
        const planeNorm = dragState.drawSurfaceNormal ?? getPlaneNormal(sPlane);
        const hit = getCustomPlaneHit(e.clientX, e.clientY, dragState.planeStart, planeNorm);
        const obj = nodeObjectsRef.current.get(dragState.nodeId);
        if (hit && obj) {
          const delta = hit.clone().sub(dragState.planeStart);
          obj.position.copy(dragState.objStartPos).add(delta);
          let aligned: string[] = [];
          if (propsRef.current.snapEnabled) {
            aligned = applyCenterAlignment(obj, dragState.nodeId);
            if (!aligned.includes('X')) obj.position.x = Math.round(obj.position.x * 10) / 10;
            if (!aligned.includes('Y')) obj.position.y = Math.round(obj.position.y * 10) / 10;
            if (!aligned.includes('Z')) obj.position.z = Math.round(obj.position.z * 10) / 10;
          } else {
            clearPreview();
          }
          syncPivotToSelection();
          const actualDelta = obj.position.clone().sub(dragState.objStartPos);
          propsRef.current.onToolHintChange({
            cursorPos: [obj.position.x, obj.position.y, obj.position.z],
            liveDelta:
              aligned.length > 0
                ? `中心对齐 ${aligned.join('·')} · Δ ${formatLength(actualDelta.length(), propsRef.current.unit)}`
                : `Δ ${formatLength(actualDelta.length(), propsRef.current.unit)}`,
          });
          requestRender();
        }
        return;
      }

      if (dragState.mode === 'push_pull' && dragState.pushNode && dragState.pushNormalLocal) {
        if (dragState.moved) {
          const dy = (dragState.startY - e.clientY) * 0.012;
          const snappedDy = propsRef.current.snapEnabled ? Math.round(dy * 20) / 20 : dy;
          const updated = applyPushPullToNode(dragState.pushNode, dragState.pushNormalLocal, snappedDy);
          propsRef.current.onUpdateNode(dragState.pushNode.id, () => updated, false);
          propsRef.current.onToolHintChange({
            cursorPos: updated.position,
            liveDelta: `推拉 ${snappedDy >= 0 ? '+' : ''}${formatLength(snappedDy, propsRef.current.unit)}`,
          });
        }
        return;
      }

      if (
        dragState.mode === 'offset_drag' &&
        dragState.offsetOrigin &&
        dragState.offsetU &&
        dragState.offsetV &&
        dragState.offsetNormal &&
        dragState.offsetPts2D
      ) {
        if (!dragState.moved) return;
        const onPlane = getWorldPointOnPlane(
          e.clientX,
          e.clientY,
          dragState.offsetOrigin,
          dragState.offsetNormal
        );
        if (onPlane) {
          const rel = onPlane.clone().sub(dragState.offsetOrigin);
          const cursor2D: [number, number] = [rel.dot(dragState.offsetU), rel.dot(dragState.offsetV)];
          let signedDist = computeSignedOffsetDistance2D(
            dragState.offsetPts2D,
            cursor2D,
            Boolean(dragState.offsetClosed)
          );
          if (propsRef.current.snapEnabled) {
            signedDist = Math.round(signedDist * 100) / 100;
          }
          dragState.offsetDistance = signedDist;
          dragState.offsetValid = renderOffsetPreview(
            dragState.offsetPts2D,
            Boolean(dragState.offsetClosed),
            dragState.offsetOrigin,
            dragState.offsetU,
            dragState.offsetV,
            dragState.offsetNormal,
            signedDist,
            Boolean(dragState.offsetIsCircle)
          );
        }
        return;
      }

      // Live hover preview for Extend
      if (tMode === 'extend') {
        renderExtendPreviewAt(e.clientX, e.clientY);
        return;
      }

      // Live hover preview for Endpoint-to-Endpoint Move
      if (tMode === 'move' && moveSubModeRef.current === 'base_point') {
        renderBasePointMovePreview(e.clientX, e.clientY);
        return;
      }

      // Live hover preview for Follow Me Step 2
      if (tMode === 'follow_me' && followProfileIdRef.current) {
        const hits = getSceneRaycast(e.clientX, e.clientY);
        const hoveredNodeId = hits.length > 0 ? (hits[0].object.userData.nodeId as string) : null;
        if (hoveredNodeId !== followHoverPathRef.current) {
          followHoverPathRef.current = hoveredNodeId;
          clearPreview();
          if (hoveredNodeId && hoveredNodeId !== followProfileIdRef.current) {
            const pNode = propsRef.current.nodes.find((n) => n.id === followProfileIdRef.current);
            const pathNode = propsRef.current.nodes.find((n) => n.id === hoveredNodeId);
            if (pNode && pathNode && isValidFollowMePath(pathNode)) {
              const ok = renderFollowMePreview(pNode, pathNode);
              propsRef.current.onToolHintChange({
                cursorPos: null,
                liveDelta: ok ? `点击确认沿着「${pathNode.name}」生成实体` : '路径预览失败',
              });
            }
          }
          requestRender();
        }
        return;
      }

      // Snap indicator feedback for drawing, measurement, and tape_measure modes
      if (tMode.startsWith('draw_') || tMode === 'measure' || tMode === 'tape_measure') {
        const lockedPlane =
          tMode === 'draw_polyline' && polylineRef.current.length > 0 && polylineNormalRef.current
            ? {
                origin: new THREE.Vector3(...polylineRef.current[0]),
                normal: new THREE.Vector3(...polylineNormalRef.current),
              }
            : tMode === 'tape_measure' && dragState.mode === 'tape_wait_second' && dragState.tapeStart && dragState.tapePlaneNormal
              ? {
                  origin: dragState.tapeStart,
                  normal: dragState.tapePlaneNormal,
                }
              : undefined;

        const res = resolveDrawPoint(e.clientX, e.clientY, sPlane, lockedPlane);
        if (res && snapMarkerRef.current) {
          const snap = res.snap;
          const pt = snap.point;
          updateSnapIndicator(snap, res.normal);

          if (dragState.mode === 'measure_wait_second' && dragState.measureStart) {
            const dist = dragState.measureStart.distanceTo(pt);
            clearPreview();
            const lineGeom = new THREE.BufferGeometry().setFromPoints([dragState.measureStart, pt]);
            const line = new THREE.Line(
              lineGeom,
              new THREE.LineDashedMaterial({ color: '#F59E0B', dashSize: 0.08, gapSize: 0.05, depthTest: false })
            );
            line.computeLineDistances();
            line.renderOrder = 40;
            previewGroup.add(line);
            propsRef.current.onToolHintChange({
              cursorPos: [pt.x, pt.y, pt.z],
              liveDelta: `[${snap.label}] 测距 ${formatLength(dist, propsRef.current.unit)}`,
            });
          } else if (dragState.mode === 'tape_wait_second' && dragState.tapeStart) {
            tapeDraftRef.current.lastHover = pt.clone();
            clearPreview();
            if (dragState.tapeBaseEdge) {
              const edgeDir = dragState.tapeBaseEdge[1].clone().sub(dragState.tapeBaseEdge[0]).normalize();
              const toP2 = pt.clone().sub(dragState.tapeStart);
              const along = edgeDir.clone().multiplyScalar(toP2.dot(edgeDir));
              const perpVec = toP2.clone().sub(along);
              const offsetDist = perpVec.length();
              const midRef = dragState.tapeStart.clone().add(perpVec);
              const g1 = midRef.clone().addScaledVector(edgeDir, -6);
              const g2 = midRef.clone().addScaledVector(edgeDir, 6);

              const guideLine = new THREE.Line(
                new THREE.BufferGeometry().setFromPoints([g1, g2]),
                new THREE.LineDashedMaterial({ color: '#38BDF8', dashSize: 0.08, gapSize: 0.05, depthTest: false })
              );
              guideLine.computeLineDistances();
              guideLine.renderOrder = 40;
              previewGroup.add(guideLine);

              const connLine = new THREE.Line(
                new THREE.BufferGeometry().setFromPoints([dragState.tapeStart, midRef]),
                new THREE.LineDashedMaterial({ color: '#F59E0B', dashSize: 0.04, gapSize: 0.03, depthTest: false })
              );
              connLine.computeLineDistances();
              connLine.renderOrder = 40;
              previewGroup.add(connLine);

              propsRef.current.onToolHintChange({
                cursorPos: [pt.x, pt.y, pt.z],
                liveDelta: `偏移参考线 ${formatLength(offsetDist, propsRef.current.unit)}`,
              });
            } else {
              const dist = dragState.tapeStart.distanceTo(pt);
              const line = new THREE.Line(
                new THREE.BufferGeometry().setFromPoints([dragState.tapeStart, pt]),
                new THREE.LineDashedMaterial({ color: '#38BDF8', dashSize: 0.08, gapSize: 0.05, depthTest: false })
              );
              line.computeLineDistances();
              line.renderOrder = 40;
              previewGroup.add(line);
              propsRef.current.onToolHintChange({
                cursorPos: [pt.x, pt.y, pt.z],
                liveDelta: `[${snap.label}] 卷尺 ${formatLength(dist, propsRef.current.unit)}`,
              });
            }
          } else if (tMode === 'draw_polyline' && polylineRef.current.length > 0) {
            const last = new THREE.Vector3(...polylineRef.current[polylineRef.current.length - 1]);
            clearPreview();
            const existingWorld = polylineRef.current.map((p) => new THREE.Vector3(...p));
            const fullLine = new THREE.Line(
              new THREE.BufferGeometry().setFromPoints([...existingWorld, pt]),
              new THREE.LineBasicMaterial({ color: '#F59E0B', depthTest: false })
            );
            fullLine.renderOrder = 40;
            previewGroup.add(fullLine);
            const segDist = last.distanceTo(pt);
            propsRef.current.onToolHintChange({
              cursorPos: [pt.x, pt.y, pt.z],
              liveDelta: `[${snap.label}] ${formatLength(segDist, propsRef.current.unit)}`,
            });
          } else {
            propsRef.current.onToolHintChange({
              cursorPos: [pt.x, pt.y, pt.z],
              liveDelta: snap.kind !== 'grid' && snap.kind !== 'surface' ? `[${snap.label}]` : null,
            });
          }
          requestRender();
        }
      } else if (snapMarkerRef.current && snapMarkerRef.current.visible) {
        snapMarkerRef.current.visible = false;
        requestRender();
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      crosshairCtrl.activePointers.delete(e.pointerId);
      if (e.pointerType === 'touch') {
        touchNav.points.delete(e.pointerId);
      }
      if (touchNav.suppressUntilAllUp) {
        if (touchNav.points.size < 2) {
          touchNav.active = false;
        }
        if (touchNav.points.size === 0) {
          touchNav.suppressUntilAllUp = false;
          orbit.enabled = true;
          const prevDamping = orbit.enableDamping;
          orbit.enableDamping = false;
          orbit.update();
          orbit.enableDamping = prevDamping;
        }
        return;
      }

      // Release after AutoCAD long-press crosshair commit at the offset aim point!
      if (crosshairCtrl.active && crosshairCtrl.pointerId === e.pointerId) {
        const aimX = crosshairCtrl.aimX;
        const aimY = crosshairCtrl.aimY;
        hideCrosshair();
        const tMode = propsRef.current.toolMode;
        if (tMode === 'draw_line' || tMode === 'draw_rect' || tMode === 'draw_circle' || tMode === 'draw_polygon') {
          performDrawAimRelease(aimX, aimY);
        } else if (tMode === 'draw_polyline') {
          performPolylinePickAt(aimX, aimY);
        } else if (tMode === 'measure') {
          performMeasurePickAt(aimX, aimY);
        } else if (tMode === 'tape_measure') {
          performTapePickAt(aimX, aimY);
        } else if (tMode === 'extend') {
          performExtendAt(aimX, aimY);
        } else if (tMode === 'move' && moveSubModeRef.current === 'base_point') {
          performBasePointMovePick(aimX, aimY);
        } else if (tMode === 'offset') {
          activateOffsetTarget(aimX, aimY, false);
        } else if (tMode === 'push_pull') {
          activatePushPullTarget(aimX, aimY, false);
        } else if (tMode === 'follow_me') {
          performFollowMePickAt(aimX, aimY);
        } else {
          performSelectionAt(aimX, aimY);
        }
        return;
      }

      cancelCrosshairTimer();

      const tMode = propsRef.current.toolMode;

      // Completing a previously anchored two-click draw with a normal tap
      if (
        (tMode === 'draw_line' || tMode === 'draw_rect' || tMode === 'draw_circle' || tMode === 'draw_polygon') &&
        pendingDrawAnchor &&
        pendingDrawAnchor.tMode === tMode &&
        dragState.mode === 'none' &&
        !dragState.moved
      ) {
        performDrawAimRelease(e.clientX, e.clientY);
        return;
      }

      if (dragState.mode === 'draw_drag' && dragState.drawStart2D && dragState.drawEnd2D && dragState.drawStart3D && dragState.drawEnd3D) {
        orbit.enabled = true;
        clearPreview();
        const p1 = dragState.drawStart2D;
        const p2 = dragState.drawEnd2D;
        const p1_3d = dragState.drawStart3D;
        const p2_3d = dragState.drawEnd3D;
        const dPlane = dragState.drawPlane ?? propsRef.current.sketchPlane;
        const dOffset = dragState.drawPlaneOffset ?? 0;
        const onSurface = Boolean(dragState.drawOnSurface);
        const surfNorm = dragState.drawSurfaceNormal ?? getPlaneNormal(dPlane);
        dragState.mode = 'none';
        commitDrawShape(tMode, p1, p2, p1_3d, p2_3d, dPlane, dOffset, onSurface, surfNorm);
        requestRender();
        return;
      }

      if (dragState.mode === 'direct_move' && dragState.nodeId) {
        orbit.enabled = true;
        clearPreview();
        const obj = nodeObjectsRef.current.get(dragState.nodeId);
        const nodeId = dragState.nodeId;
        dragState.mode = 'none';
        if (obj && dragState.moved) {
          propsRef.current.onUpdateNode(
            nodeId,
            (n) => ({ ...n, position: [obj.position.x, obj.position.y, obj.position.z] }),
            true
          );
        }
        syncPivotToSelection();
        propsRef.current.onToolHintChange({ cursorPos: null, liveDelta: null });
        return;
      }

      if (dragState.mode === 'push_pull' && dragState.pushNode) {
        orbit.enabled = true;
        const moved = dragState.moved;
        const node = dragState.pushNode;
        const norm = dragState.pushNormalLocal!;
        dragState.mode = 'none';
        dragState.pushNode = undefined;
        if (moved) {
          const dy = (dragState.startY - e.clientY) * 0.012;
          const snappedDy = propsRef.current.snapEnabled ? Math.round(dy * 20) / 20 : dy;
          if (Math.abs(snappedDy) >= 0.002) {
            const updated = applyPushPullToNode(node, norm, snappedDy);
            propsRef.current.onUpdateNode(node.id, () => updated, true);
            pushDraftRef.current.lastDelta = snappedDy;
            propsRef.current.onActiveDimensionChange?.(null);
            propsRef.current.onToolHintChange({ cursorPos: null, liveDelta: null });
          }
        }
        return;
      }

      if (dragState.mode === 'offset_drag') {
        orbit.enabled = true;
        const dist = dragState.offsetDistance ?? 0;
        const moved = dragState.moved;
        const valid = Boolean(dragState.offsetValid);
        const kind = dragState.offsetKind;
        const offNode = dragState.offsetNode;
        const faceLoop = dragState.offsetFaceLoop;
        dragState.mode = 'none';

        if (moved && Math.abs(dist) >= 0.002) {
          if (!valid) {
            propsRef.current.onToast?.('偏移距离超出轮廓边界，未生成结果');
            clearPreview();
          } else if (kind === 'sketch' && offNode) {
            const res = buildOffsetSketchNode(offNode, dist, propsRef.current.activeLayerId);
            clearPreview();
            if (res.node) {
              propsRef.current.onAddNode(res.node);
              offsetDraftRef.current.lastDistance = dist;
              propsRef.current.onActiveDimensionChange?.(null);
              propsRef.current.onToast?.(
                `已生成偏移轮廓 (${dist >= 0 ? '外扩' : '内缩'} ${formatLength(Math.abs(dist), propsRef.current.unit)})`
              );
            } else {
              propsRef.current.onToast?.(res.reason ?? '偏移失败');
            }
          } else if (kind === 'face' && faceLoop) {
            const res = offsetPolygon2D(faceLoop.loop2D, dist, true, false);
            clearPreview();
            if (res.valid && res.points.length >= 3) {
              const worldPts = loop2DToWorld3D(
                res.points,
                faceLoop.origin,
                faceLoop.u,
                faceLoop.v,
                faceLoop.normal,
                0.003
              );
              propsRef.current.onAddNode({
                id: uid('sk_off'),
                name: `${offNode?.name ?? '实体面'} (偏移)`,
                kind: 'sketch',
                sketchType: 'polygon',
                sketchPlane: 'XZ',
                parentId: null,
                layerId: propsRef.current.activeLayerId,
                visible: true,
                locked: false,
                position: [0, 0, 0],
                rotation: [0, 0, 0],
                scale: [1, 1, 1],
                color: '#22D3EE',
                roughness: 0.45,
                metalness: 0.1,
                sketchPoints3D: worldPts,
                surfaceNormal: [faceLoop.normal.x, faceLoop.normal.y, faceLoop.normal.z],
                closed: true,
              });
              offsetDraftRef.current.lastDistance = dist;
              propsRef.current.onActiveDimensionChange?.(null);
              propsRef.current.onToast?.(
                `已生成表面偏移轮廓 (${dist >= 0 ? '外扩' : '内缩'} ${formatLength(Math.abs(dist), propsRef.current.unit)})`
              );
            } else {
              propsRef.current.onToast?.(res.reason ?? '偏移失败');
            }
          }
          requestRender();
        } else {
          // Single tap keeps target active & inline numeric input already popped up!
          propsRef.current.onToolHintChange({
            cursorPos: null,
            liveDelta: '已选偏移目标 · 输入数值点击执行或继续拖拽',
          });
        }
        return;
      }

      // Click/Tap dispatch for tools that defer to pointerup
      if (!dragState.moved && !transform.axis) {
        if (tMode === 'draw_polyline') {
          performPolylinePickAt(e.clientX, e.clientY);
          return;
        }
        if (tMode === 'measure') {
          performMeasurePickAt(e.clientX, e.clientY);
          return;
        }
        if (tMode === 'tape_measure') {
          performTapePickAt(e.clientX, e.clientY);
          return;
        }
        if (tMode === 'extend') {
          performExtendAt(e.clientX, e.clientY);
          return;
        }
        if (tMode === 'move' && moveSubModeRef.current === 'base_point') {
          performBasePointMovePick(e.clientX, e.clientY);
          return;
        }
        if (tMode === 'follow_me') {
          performFollowMePickAt(e.clientX, e.clientY);
          return;
        }
      }

      // Click/Tap Selection (when not dragged & not clicking gizmo)
      if (!dragState.moved && !transform.axis && dragState.mode === 'none') {
        if (
          tMode.startsWith('draw_') ||
          tMode === 'measure' ||
          tMode === 'tape_measure' ||
          tMode === 'offset' ||
          tMode === 'follow_me' ||
          tMode === 'extend'
        )
          return;
        performSelectionAt(e.clientX, e.clientY);
      }
    };

    const handlePointerCancel = (e: PointerEvent) => {
      crosshairCtrl.activePointers.delete(e.pointerId);
      if (e.pointerType === 'touch') {
        touchNav.points.delete(e.pointerId);
      }
      if (touchNav.suppressUntilAllUp) {
        if (touchNav.points.size < 2) touchNav.active = false;
        if (touchNav.points.size === 0) {
          touchNav.suppressUntilAllUp = false;
          orbit.enabled = true;
        }
      }
      hideCrosshair();
      if (dragState.mode === 'draw_drag' || dragState.mode === 'direct_move' || dragState.mode === 'push_pull' || dragState.mode === 'offset_drag') {
        dragState.mode = 'none';
        orbit.enabled = true;
        clearPreview();
      }
    };

    canvasEl.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);

    const handleContextLost = (ev: Event) => {
      ev.preventDefault();
      setContextLost(true);
    };
    const handleContextRestored = () => {
      setContextLost(false);
      requestRender();
    };
    canvasEl.addEventListener('webglcontextlost', handleContextLost);
    canvasEl.addEventListener('webglcontextrestored', handleContextRestored);

    const resizeObserver = new ResizeObserver(() => {
      if (!container) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === 0 || h === 0) return;
      const asp = w / h;
      perspCam.aspect = asp;
      perspCam.updateProjectionMatrix();

      const orthoH = orthoCam.top - orthoCam.bottom;
      orthoCam.left = (-orthoH * asp) / 2;
      orthoCam.right = (orthoH * asp) / 2;
      orthoCam.updateProjectionMatrix();

      renderer.setSize(w, h);
      requestRender();
    });
    resizeObserver.observe(container);

    requestRender();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      resizeObserver.disconnect();
      cancelCrosshairTimer();
      canvasEl.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      canvasEl.removeEventListener('webglcontextlost', handleContextLost);
      canvasEl.removeEventListener('webglcontextrestored', handleContextRestored);
      transform.dispose();
      orbit.dispose();
      renderer.dispose();
      if (canvasEl.parentNode === container) {
        container.removeChild(canvasEl);
      }
    };
  }, []);

  // Sync camera projection (Perspective <-> Orthographic)
  useEffect(() => {
    const persp = perspCamRef.current;
    const ortho = orthoCamRef.current;
    const orbit = orbitRef.current;
    const transform = transformRef.current;
    const prev = activeCamRef.current;
    if (!persp || !ortho || !orbit || !transform || !prev) return;

    const targetCam = projection === 'orthographic' ? ortho : persp;
    if (prev !== targetCam) {
      targetCam.position.copy(prev.position);
      targetCam.quaternion.copy(prev.quaternion);

      if (targetCam === ortho) {
        const dist = prev.position.distanceTo(orbit.target);
        const halfH = Math.tan(THREE.MathUtils.degToRad(persp.fov * 0.5)) * dist;
        const asp = persp.aspect;
        ortho.top = halfH;
        ortho.bottom = -halfH;
        ortho.left = -halfH * asp;
        ortho.right = halfH * asp;
        ortho.zoom = 1;
        ortho.updateProjectionMatrix();
      } else {
        persp.updateProjectionMatrix();
      }

      activeCamRef.current = targetCam;
      orbit.object = targetCam;
      transform.camera = targetCam;
      orbit.update();
      requestRenderRef.current();
    }
  }, [projection]);

  const hasBooleanPreview = Boolean(
    (booleanPreview?.pieces && booleanPreview.pieces.length >= 2) ||
      (booleanPreview?.positions && booleanPreview.positions.length >= 9)
  );

  // Sync SceneNodes, Layers, Explode Factor, ShadeMode
  useEffect(() => {
    const cadRoot = cadRootRef.current;
    if (!cadRoot) return;

    // Detach TransformControls before tearing down scene objects to prevent dangling references
    transformRef.current?.detach();

    // Dispose previous geometries & materials
    while (cadRoot.children.length > 0) {
      const child = cadRoot.children[0];
      cadRoot.remove(child);
      child.traverse((o) => {
        if ((o as THREE.Mesh).isMesh || (o as THREE.Line).isLine) {
          (o as THREE.Mesh).geometry?.dispose();
          const m = (o as THREE.Mesh).material;
          if (Array.isArray(m)) m.forEach((mt) => mt.dispose());
          else m?.dispose();
        }
      });
    }
    nodeObjectsRef.current.clear();

    const layerMap = new Map(layers.map((l) => [l.id, l]));

    // Build Three.js hierarchy
    for (const node of nodes) {
      const layer = layerMap.get(node.layerId);
      const isVisible = node.visible && (layer ? layer.visible : true);
      const isLocked = node.locked || (layer ? layer.locked : false);

      let obj: THREE.Object3D;

      if (node.kind === 'group') {
        obj = new THREE.Group();
      } else if (node.kind === 'sketch') {
        const group = new THREE.Group();
        let outlinePts = buildSketchOutlinePoints(node);
        if (node.sketchPoints3D && node.sketchPoints3D.length >= 2) {
          const nVec = node.surfaceNormal
            ? new THREE.Vector3(...node.surfaceNormal).normalize()
            : new THREE.Vector3(0, 1, 0);
          outlinePts = outlinePts.map((pt) => pt.clone().addScaledVector(nVec, 0.002));
        }
        if (outlinePts.length >= 2) {
          const lineGeom = new THREE.BufferGeometry().setFromPoints(outlinePts);
          const lineMat = new THREE.LineBasicMaterial({ color: node.color });
          const line = new THREE.Line(lineGeom, lineMat);
          line.userData = { nodeId: node.id, locked: isLocked, isSketch: true };
          group.add(line);
        }
        if (node.closed && (node.sketchPoints?.length ?? 0) >= 3) {
          const fillGeom = buildNodeGeometry(node);
          const fillMat = new THREE.MeshBasicMaterial({
            color: node.color,
            transparent: true,
            opacity: 0.14,
            side: THREE.DoubleSide,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -1,
          });
          const fillMesh = new THREE.Mesh(fillGeom, fillMat);
          fillMesh.userData = { nodeId: node.id, locked: isLocked, isSketch: true };
          group.add(fillMesh);
        }
        obj = group;
      } else {
        const geom = buildNodeGeometry(node);
        const isBooleanGhost = Boolean(
          hasBooleanPreview &&
            (node.id === booleanPreview?.targetId || node.id === booleanPreview?.toolId)
        );
        const isZeroExtrude = node.kind === 'extrude' && (node.extrudeDepth ?? 0.5) <= 1e-6;
        let mat: THREE.Material;
        if (isBooleanGhost) {
          mat = new THREE.MeshBasicMaterial({
            color: node.id === booleanPreview?.toolId ? '#94A3B8' : node.color,
            transparent: true,
            opacity: 0.14,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
        } else if (shadeMode === 'wireframe') {
          mat = new THREE.MeshBasicMaterial({
            color: node.color,
            wireframe: true,
            transparent: true,
            opacity: 0.72,
          });
        } else if (shadeMode === 'xray') {
          mat = new THREE.MeshPhysicalMaterial({
            color: node.color,
            roughness: 0.3,
            metalness: 0.1,
            transparent: true,
            opacity: 0.3,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
        } else {
          mat = new THREE.MeshStandardMaterial({
            color: node.color,
            roughness: node.roughness,
            metalness: node.metalness,
            side: isZeroExtrude ? THREE.DoubleSide : THREE.FrontSide,
            polygonOffset: isZeroExtrude,
            polygonOffsetFactor: isZeroExtrude ? -1 : 0,
            polygonOffsetUnits: isZeroExtrude ? -1 : 0,
          });
        }

        const mesh = new THREE.Mesh(geom, mat);
        mesh.castShadow = !isZeroExtrude && !isBooleanGhost && shadeMode !== 'wireframe' && shadeMode !== 'xray';
        mesh.receiveShadow = !isBooleanGhost && shadeMode !== 'wireframe';
        mesh.userData = { nodeId: node.id, locked: isLocked };

        if (isBooleanGhost || shadeMode === 'solid_edges' || shadeMode === 'xray') {
          const edgeGeom =
            node.kind === 'custom_mesh'
              ? buildCleanEdgesGeometry(geom, 18)
              : new THREE.EdgesGeometry(geom, 18);
          const edgeMat = new THREE.LineBasicMaterial({
            color: isBooleanGhost ? '#64748B' : shadeMode === 'xray' ? '#38BDF8' : '#0F172A',
            transparent: true,
            opacity: isBooleanGhost ? 0.3 : shadeMode === 'xray' ? 0.85 : 0.65,
          });
          const edgeLines = new THREE.LineSegments(edgeGeom, edgeMat);
          edgeLines.raycast = () => {}; // Do not steal clicks from mesh faces
          mesh.add(edgeLines);
        }
        obj = mesh;
      }

      const exp = node.explodeOffset ?? [0, 0, 0];
      obj.position.set(
        node.position[0] + exp[0] * explodeFactor,
        node.position[1] + exp[1] * explodeFactor,
        node.position[2] + exp[2] * explodeFactor
      );
      obj.rotation.set(node.rotation[0], node.rotation[1], node.rotation[2]);
      obj.scale.set(node.scale[0], node.scale[1], node.scale[2]);
      obj.visible = isVisible;
      obj.userData = { ...obj.userData, nodeId: node.id, locked: isLocked };
      nodeObjectsRef.current.set(node.id, obj);
    }

    for (const node of nodes) {
      const obj = nodeObjectsRef.current.get(node.id);
      if (!obj) continue;
      if (node.parentId && nodeObjectsRef.current.has(node.parentId)) {
        nodeObjectsRef.current.get(node.parentId)!.add(obj);
      } else {
        cadRoot.add(obj);
      }
    }

    cadRoot.updateMatrixWorld(true);
    requestRenderRef.current();
  }, [
    nodes,
    layers,
    shadeMode,
    explodeFactor,
    booleanPreview?.targetId,
    booleanPreview?.toolId,
    hasBooleanPreview,
  ]);

  // Sync Selection Overlays & TransformControls attachment
  useEffect(() => {
    const overlayGroup = overlayGroupRef.current;
    const transform = transformRef.current;
    const scene = sceneRef.current;
    if (!overlayGroup || !transform || !scene) return;

    while (overlayGroup.children.length > 0) {
      const c = overlayGroup.children[0];
      overlayGroup.remove(c);
      (c as THREE.Mesh).geometry?.dispose();
      ((c as THREE.Mesh).material as THREE.Material)?.dispose();
    }

    const selObj = selection.nodeId ? nodeObjectsRef.current.get(selection.nodeId) : undefined;
    const selNode = selection.nodeId ? nodes.find((n) => n.id === selection.nodeId) : undefined;

    const isInSceneGraph = (obj: THREE.Object3D): boolean => {
      let cur: THREE.Object3D | null = obj;
      while (cur) {
        if (cur === scene) return true;
        cur = cur.parent;
      }
      return false;
    };

    // Attach TransformControls to centered pivot proxy in move (gizmo) / rotate / scale modes
    const pivot = transformPivotRef.current;
    const showGizmo =
      Boolean(pivot && selObj && selNode && !selNode.locked && isInSceneGraph(selObj)) &&
      ((toolMode === 'move' && moveSubMode === 'gizmo') ||
        toolMode === 'rotate' ||
        toolMode === 'scale');

    if (showGizmo && pivot && selObj) {
      transform.setMode(toolMode === 'move' ? 'translate' : toolMode);
      syncPivotRef.current();
      transform.attach(pivot);
    } else {
      transform.detach();
    }

    if (selObj && selObj.visible) {
      // Bounding box highlight for object
      const box = new THREE.Box3().setFromObject(selObj);
      if (!box.isEmpty()) {
        const boxHelper = new THREE.Box3Helper(box, new THREE.Color('#06B6D4'));
        overlayGroup.add(boxHelper);
      }

      // Find inner Mesh if sketch/group wrapper
      const targetMesh = (selObj as THREE.Mesh).isMesh
        ? (selObj as THREE.Mesh)
        : (selObj.children.find((c) => (c as THREE.Mesh).isMesh) as THREE.Mesh | undefined);

      if (targetMesh) {
        targetMesh.updateMatrixWorld(true);

        if (selection.subType === 'face' && selection.faceTriangleIndices?.length) {
          const faceData = collectCoplanarFaceTriangles(
            targetMesh.geometry,
            selection.faceTriangleIndices[0]
          );
          if (faceData.trianglePositions.length > 0) {
            const hlGeom = new THREE.BufferGeometry();
            hlGeom.setAttribute('position', new THREE.Float32BufferAttribute(faceData.trianglePositions, 3));
            const hlMesh = new THREE.Mesh(
              hlGeom,
              new THREE.MeshBasicMaterial({
                color: '#06B6D4',
                transparent: true,
                opacity: 0.45,
                side: THREE.DoubleSide,
                depthTest: false,
              })
            );
            hlMesh.applyMatrix4(targetMesh.matrixWorld);
            hlMesh.renderOrder = 25;
            overlayGroup.add(hlMesh);
          }
        } else if (selection.subType === 'edge' && selection.edgeVerticesLocal) {
          const [p1, p2] = selection.edgeVerticesLocal;
          const v1 = new THREE.Vector3(...p1).applyMatrix4(targetMesh.matrixWorld);
          const v2 = new THREE.Vector3(...p2).applyMatrix4(targetMesh.matrixWorld);
          const edgeGeom = new THREE.BufferGeometry().setFromPoints([v1, v2]);
          const edgeLine = new THREE.Line(
            edgeGeom,
            new THREE.LineBasicMaterial({ color: '#F59E0B', depthTest: false })
          );
          edgeLine.renderOrder = 30;
          overlayGroup.add(edgeLine);
        } else if (
          selection.subType === 'triangle' &&
          typeof selection.triangleIndex === 'number'
        ) {
          const tri = extractTriangleDetail(
            targetMesh.geometry,
            selection.triangleIndex,
            targetMesh.matrixWorld
          );
          if (tri) {
            const posArr = new Float32Array([
              tri.worldVertices[0].x, tri.worldVertices[0].y, tri.worldVertices[0].z,
              tri.worldVertices[1].x, tri.worldVertices[1].y, tri.worldVertices[1].z,
              tri.worldVertices[2].x, tri.worldVertices[2].y, tri.worldVertices[2].z,
            ]);
            const tGeom = new THREE.BufferGeometry();
            tGeom.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
            const tMesh = new THREE.Mesh(
              tGeom,
              new THREE.MeshBasicMaterial({
                color: '#F59E0B',
                transparent: true,
                opacity: 0.55,
                side: THREE.DoubleSide,
                depthTest: false,
              })
            );
            tMesh.renderOrder = 26;
            overlayGroup.add(tMesh);

            const loopGeom = new THREE.BufferGeometry().setFromPoints([
              tri.worldVertices[0],
              tri.worldVertices[1],
              tri.worldVertices[2],
              tri.worldVertices[0],
            ]);
            const loopLine = new THREE.Line(
              loopGeom,
              new THREE.LineBasicMaterial({ color: '#FBBF24', depthTest: false })
            );
            loopLine.renderOrder = 27;
            overlayGroup.add(loopLine);
          }
        }
      }
    }

    requestRenderRef.current();
  }, [
    selection,
    nodes,
    toolMode,
    moveSubMode,
    layers,
    shadeMode,
    explodeFactor,
    booleanPreview?.targetId,
    booleanPreview?.toolId,
    hasBooleanPreview,
  ]);

  // Rebuild Precision Snap Cache (endpoints, midpoints, circle/hole centers, hard edges, tape guides)
  useEffect(() => {
    const endpoints: THREE.Vector3[] = [];
    const midpoints: THREE.Vector3[] = [];
    const centers: THREE.Vector3[] = [];
    const edges: SnapSegment[] = [];
    const guideSegs: SnapSegment[] = [];

    const epSeen = new Set<string>();
    const midSeen = new Set<string>();
    const ctrSeen = new Set<string>();

    const layerMap = new Map(layers.map((l) => [l.id, l]));

    for (const node of nodes) {
      const layer = layerMap.get(node.layerId);
      if (!node.visible || (layer && !layer.visible)) continue;
      const obj = nodeObjectsRef.current.get(node.id);
      if (!obj) continue;
      obj.updateMatrixWorld(true);
      const mat = obj.matrixWorld;

      if (node.kind === 'sketch') {
        const worldPts = buildSketchOutlinePoints(node).map((p) => p.clone().applyMatrix4(mat));
        if (worldPts.length === 0) continue;

        const isClosed = Boolean(node.closed && worldPts.length > 2);
        const uniqueCount = isClosed ? worldPts.length - 1 : worldPts.length;

        if (node.sketchType === 'circle' && uniqueCount >= 8) {
          // Circle center + 4 cardinal quadrant endpoints + circular edge segments
          const ctr = new THREE.Vector3();
          for (let i = 0; i < uniqueCount; i++) ctr.add(worldPts[i]);
          ctr.divideScalar(uniqueCount);
          pushUniquePoint(centers, ctrSeen, ctr);
          for (let q = 0; q < 4; q++) {
            const idx = Math.floor((q / 4) * uniqueCount);
            pushUniquePoint(endpoints, epSeen, worldPts[idx]);
          }
          for (let i = 0; i < worldPts.length - 1; i++) {
            edges.push({ a: worldPts[i], b: worldPts[i + 1], nodeId: node.id });
          }
        } else {
          for (let i = 0; i < uniqueCount; i++) {
            pushUniquePoint(endpoints, epSeen, worldPts[i]);
          }
          for (let i = 0; i < worldPts.length - 1; i++) {
            const a = worldPts[i];
            const b = worldPts[i + 1];
            edges.push({ a, b, nodeId: node.id });
            pushUniquePoint(midpoints, midSeen, a.clone().add(b).multiplyScalar(0.5));
          }
          if ((node.sketchType === 'rect' || node.sketchType === 'polygon' || node.closed) && uniqueCount >= 3) {
            const ctr = new THREE.Vector3();
            for (let i = 0; i < uniqueCount; i++) ctr.add(worldPts[i]);
            ctr.divideScalar(uniqueCount);
            pushUniquePoint(centers, ctrSeen, ctr);
          }
        }
      } else if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        const geom = mesh.geometry;
        if (!geom.boundingBox) geom.computeBoundingBox();
        if (geom.boundingBox) {
          const localCenter = geom.boundingBox.getCenter(new THREE.Vector3());
          pushUniquePoint(centers, ctrSeen, localCenter.applyMatrix4(mat));
        }

        if (node.kind === 'primitive' && (node.shape === 'cylinder' || node.shape === 'cone' || node.shape === 'prism')) {
          const h = node.params?.height ?? 1.0;
          pushUniquePoint(centers, ctrSeen, new THREE.Vector3(0, h * 0.5, 0).applyMatrix4(mat));
          pushUniquePoint(centers, ctrSeen, new THREE.Vector3(0, -h * 0.5, 0).applyMatrix4(mat));
        }

        const edgeGeom =
          node.kind === 'custom_mesh' || node.kind === 'extrude'
            ? buildCleanEdgesGeometry(geom, 18)
            : new THREE.EdgesGeometry(geom, 20);
        const ePos = edgeGeom.attributes.position;
        if (ePos) {
          const isCurvedPrim =
            node.kind === 'primitive' &&
            (node.shape === 'cylinder' || node.shape === 'cone' || node.shape === 'sphere' || node.shape === 'torus');
          const holeCenters = extractCircularLoopCenters(ePos, mat);
          for (const hc of holeCenters) {
            pushUniquePoint(centers, ctrSeen, hc);
          }
          const segCount = Math.floor(ePos.count / 2);
          for (let i = 0; i < ePos.count; i += 2) {
            const a = new THREE.Vector3().fromBufferAttribute(ePos, i).applyMatrix4(mat);
            const b = new THREE.Vector3().fromBufferAttribute(ePos, i + 1).applyMatrix4(mat);
            edges.push({ a, b, nodeId: node.id });
            if (!isCurvedPrim && segCount <= 280) {
              pushUniquePoint(endpoints, epSeen, a);
              pushUniquePoint(endpoints, epSeen, b);
              pushUniquePoint(midpoints, midSeen, a.clone().add(b).multiplyScalar(0.5));
            }
          }
        }
        edgeGeom.dispose();
      }
    }

    for (const g of guides) {
      const a = new THREE.Vector3(...g.p1);
      const b = new THREE.Vector3(...g.p2);
      guideSegs.push({ a, b, id: g.id });
      if (g.kind === 'segment') {
        pushUniquePoint(endpoints, epSeen, a);
        pushUniquePoint(endpoints, epSeen, b);
        pushUniquePoint(midpoints, midSeen, a.clone().add(b).multiplyScalar(0.5));
      }
    }

    // Add guide-to-guide intersections as snap endpoints
    for (let i = 0; i < guideSegs.length; i++) {
      for (let j = i + 1; j < guideSegs.length; j++) {
        const g1 = guideSegs[i];
        const g2 = guideSegs[j];
        const d1 = g1.b.clone().sub(g1.a);
        const d2 = g2.b.clone().sub(g2.a);
        const cross = new THREE.Vector3().crossVectors(d1, d2);
        const denom = cross.lengthSq();
        if (denom < 1e-6) continue;
        const diff = g2.a.clone().sub(g1.a);
        const t = new THREE.Vector3().crossVectors(diff, d2).dot(cross) / denom;
        const u = new THREE.Vector3().crossVectors(diff, d1).dot(cross) / denom;
        if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
          const pA = g1.a.clone().addScaledVector(d1, t);
          const pB = g2.a.clone().addScaledVector(d2, u);
          if (pA.distanceTo(pB) < 0.015) {
            pushUniquePoint(endpoints, epSeen, pA);
          }
        }
      }
    }

    snapCacheRef.current = {
      endpoints,
      midpoints,
      centers,
      edges,
      guides: guideSegs,
    };
  }, [nodes, layers, explodeFactor, guides]);

  // Sync 3D Measurement Lines
  useEffect(() => {
    const mGroup = measureGroupRef.current;
    if (!mGroup) return;
    while (mGroup.children.length > 0) {
      const c = mGroup.children[0];
      mGroup.remove(c);
      (c as THREE.Mesh).geometry?.dispose();
      ((c as THREE.Mesh).material as THREE.Material)?.dispose();
    }

    for (const m of measurements) {
      const v1 = new THREE.Vector3(...m.p1);
      const v2 = new THREE.Vector3(...m.p2);
      const lineGeom = new THREE.BufferGeometry().setFromPoints([v1, v2]);
      const line = new THREE.Line(
        lineGeom,
        new THREE.LineBasicMaterial({ color: '#F59E0B', depthTest: false })
      );
      line.renderOrder = 40;
      mGroup.add(line);

      const sphereGeom = new THREE.SphereGeometry(0.025, 10, 10);
      const sphereMat = new THREE.MeshBasicMaterial({ color: '#F59E0B', depthTest: false });
      const s1 = new THREE.Mesh(sphereGeom, sphereMat);
      s1.position.copy(v1);
      s1.renderOrder = 41;
      const s2 = new THREE.Mesh(sphereGeom.clone(), sphereMat.clone());
      s2.position.copy(v2);
      s2.renderOrder = 41;
      mGroup.add(s1, s2);
    }

    requestRenderRef.current();
  }, [measurements]);

  // Sync SketchUp Tape Measure Construction Guides
  useEffect(() => {
    const gGroup = guideGroupRef.current;
    if (!gGroup) return;
    while (gGroup.children.length > 0) {
      const c = gGroup.children[0];
      gGroup.remove(c);
      (c as THREE.Mesh).geometry?.dispose();
      ((c as THREE.Mesh).material as THREE.Material)?.dispose();
    }

    for (const g of guides) {
      const v1 = new THREE.Vector3(...g.p1);
      const v2 = new THREE.Vector3(...g.p2);
      const lineGeom = new THREE.BufferGeometry().setFromPoints([v1, v2]);
      const line = new THREE.Line(
        lineGeom,
        new THREE.LineDashedMaterial({
          color: g.kind === 'parallel' ? '#38BDF8' : '#22D3EE',
          dashSize: 0.08,
          gapSize: 0.05,
          transparent: true,
          opacity: 0.9,
          depthTest: false,
        })
      );
      line.computeLineDistances();
      line.renderOrder = 35;
      gGroup.add(line);

      if (g.kind === 'segment') {
        const tickGeom = new THREE.SphereGeometry(0.02, 8, 8);
        const tickMat = new THREE.MeshBasicMaterial({ color: '#22D3EE', depthTest: false });
        const t1 = new THREE.Mesh(tickGeom, tickMat);
        t1.position.copy(v1);
        t1.renderOrder = 36;
        const t2 = new THREE.Mesh(tickGeom.clone(), tickMat.clone());
        t2.position.copy(v2);
        t2.renderOrder = 36;
        gGroup.add(t1, t2);
      } else if (g.origin && g.dir) {
        const orig = new THREE.Vector3(...g.origin);
        const dest = orig.clone().addScaledVector(new THREE.Vector3(...g.dir), g.distanceMeters);
        const connLine = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([orig, dest]),
          new THREE.LineDashedMaterial({
            color: '#64748B',
            dashSize: 0.03,
            gapSize: 0.03,
            depthTest: false,
          })
        );
        connLine.computeLineDistances();
        connLine.renderOrder = 34;
        gGroup.add(connLine);
      }
    }

    requestRenderRef.current();
  }, [guides]);

  // Sync Non-Destructive Translucent Boolean Preview Mesh
  useEffect(() => {
    const bpGroup = booleanPreviewGroupRef.current;
    if (!bpGroup) return;

    while (bpGroup.children.length > 0) {
      const c = bpGroup.children[0];
      bpGroup.remove(c);
      c.traverse((o) => {
        if ((o as THREE.Mesh).isMesh || (o as THREE.LineSegments).isLineSegments) {
          (o as THREE.Mesh).geometry?.dispose();
          const m = (o as THREE.Mesh).material;
          if (Array.isArray(m)) m.forEach((mt) => mt.dispose());
          else m?.dispose();
        }
      });
    }

    const defaultPreviewColor =
      booleanPreview?.op === 'subtract'
        ? '#F59E0B'
        : booleanPreview?.op === 'union'
          ? '#22D3EE'
          : '#10B981';

    const previewItems =
      booleanPreview?.pieces && booleanPreview.pieces.length >= 2
        ? booleanPreview.pieces.map((p) => ({
            positions: p.positions,
            center: p.center,
            color: p.color ?? defaultPreviewColor,
          }))
        : booleanPreview?.positions && booleanPreview.positions.length >= 9 && booleanPreview.center
          ? [
              {
                positions: booleanPreview.positions,
                center: booleanPreview.center,
                color: defaultPreviewColor,
              },
            ]
          : [];

    for (const item of previewItems) {
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(item.positions, 3));
      geom.computeVertexNormals();

      const mat = new THREE.MeshStandardMaterial({
        color: item.color,
        emissive: item.color,
        emissiveIntensity: 0.18,
        roughness: 0.25,
        metalness: 0.12,
        transparent: true,
        opacity: booleanPreview?.op === 'split' ? 0.64 : 0.56,
        side: THREE.DoubleSide,
        depthWrite: true,
        polygonOffset: true,
        polygonOffsetFactor: -1,
      });

      const mesh = new THREE.Mesh(geom, mat);
      mesh.position.set(...item.center);
      mesh.renderOrder = 15;
      mesh.raycast = () => {};

      const edgeGeom = buildCleanEdgesGeometry(geom, 18);
      const edgeMat = new THREE.LineBasicMaterial({
        color: item.color,
        transparent: true,
        opacity: 0.94,
      });
      const edges = new THREE.LineSegments(edgeGeom, edgeMat);
      edges.raycast = () => {};
      mesh.add(edges);

      bpGroup.add(mesh);
    }

    requestRenderRef.current();
  }, [booleanPreview]);

  // Sync Transform Snap & Rotation Snap
  useEffect(() => {
    const transform = transformRef.current;
    if (!transform) return;
    transform.setTranslationSnap(snapEnabled ? 0.1 : null);
    transform.setRotationSnap(snapEnabled ? THREE.MathUtils.degToRad(15) : null);
    transform.setScaleSnap(snapEnabled ? 0.1 : null);
  }, [snapEnabled]);

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#0B0E14]">
      <div ref={mountRef} className="absolute inset-0 w-full h-full" />

      {/* Projected Measurement & Tape Guide Dimension Labels */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden z-10">
        {dimLabels.map((lbl) => {
          const isGuide = lbl.kind === 'guide';
          const handleDelete = isGuide ? onDeleteGuide : onDeleteMeasurement;
          return (
            <div
              key={lbl.id}
              style={{ transform: `translate(-50%, -50%) translate(${lbl.x}px, ${lbl.y}px)` }}
              className={`pointer-events-auto absolute top-0 left-0 pl-2 pr-1 py-0.5 rounded bg-[#141923] text-[11px] font-mono-tabular shadow-sm whitespace-nowrap flex items-center gap-1 border ${
                isGuide
                  ? 'border-cyan-500/50 text-cyan-300'
                  : 'border-amber-500/50 text-amber-300'
              }`}
            >
              <span>{lbl.text}</span>
              {handleDelete && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDelete(lbl.id);
                  }}
                  className={`w-5 h-5 rounded flex items-center justify-center hover:text-red-300 hover:bg-white/10 transition-colors ${
                    isGuide ? 'text-cyan-400/80' : 'text-amber-400/80'
                  }`}
                  aria-label={isGuide ? '删除此参考线' : '删除此测量'}
                  title={isGuide ? '删除此参考线' : '删除此测量'}
                >
                  ×
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* Polyline Action Controls while drawing multi-segment 2D/3D path */}
      {toolMode === 'draw_polyline' && polylinePoints.length > 0 && (
        <div className="absolute bottom-[126px] left-1/2 -translate-x-1/2 z-20 max-w-[94vw] overflow-x-auto no-scrollbar flex items-center gap-1.5 bg-[#161B26] border border-white/15 rounded-xl px-2.5 py-1.5 shadow-xl">
          <span className="text-xs text-slate-300 font-mono-tabular whitespace-nowrap shrink-0">
            已定 {polylinePoints.length} 点{polylineIs3D ? ' (3D表面)' : ''}
          </span>
          <button
            type="button"
            onClick={() => finishPolyline(false)}
            className="min-h-[36px] px-3 rounded-lg bg-cyan-500 text-slate-950 text-xs font-semibold hover:bg-cyan-400 transition-colors whitespace-nowrap"
          >
            完成线段
          </button>
          {polylinePoints.length >= 3 && (
            <button
              type="button"
              onClick={() => finishPolyline(true)}
              className="min-h-[36px] px-3 rounded-lg bg-amber-500 text-slate-950 text-xs font-semibold hover:bg-amber-400 transition-colors whitespace-nowrap"
            >
              闭合多边形
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setPolylinePoints([]);
              setPolylineSurfaceNormal(null);
              setPolylineIs3D(false);
              propsRef.current.onActiveDimensionChange?.(null);
            }}
            className="min-h-[36px] px-2.5 rounded-lg bg-slate-800 text-slate-300 text-xs hover:bg-slate-700 transition-colors whitespace-nowrap"
          >
            取消
          </button>
        </div>
      )}

      {/* Follow Me Step Status Banner */}
      {toolMode === 'follow_me' && (
        <div className="absolute bottom-[126px] left-1/2 -translate-x-1/2 z-20 max-w-[94vw] overflow-x-auto no-scrollbar flex items-center gap-2 bg-[#161B26] border border-amber-500/45 rounded-xl px-3 py-1.5 shadow-xl">
          <span className="text-xs text-amber-300 font-medium whitespace-nowrap">
            {followProfileId
              ? `第 2/2 步：已选截面「${nodes.find((n) => n.id === followProfileId)?.name ?? '草图'}」· 点选路径草图`
              : '第 1/2 步：请点选闭合 2D 截面草图'}
          </span>
          {followProfileId && (
            <button
              type="button"
              onClick={() => {
                setFollowProfileId(null);
                followHoverPathRef.current = null;
                offsetDraftRef.current.clearPreview();
                requestRenderRef.current();
              }}
              className="min-h-[32px] px-2.5 rounded-lg bg-slate-800 text-slate-200 text-xs hover:bg-slate-700 transition-colors whitespace-nowrap"
            >
              重选截面
            </button>
          )}
        </div>
      )}

      {/* Move Tool Mode Switcher (Gizmo Translate vs Endpoint-to-Endpoint Align) */}
      {toolMode === 'move' && selection.nodeId && (
        <div className="absolute bottom-[126px] left-1/2 -translate-x-1/2 z-20 max-w-[94vw] overflow-x-auto no-scrollbar flex items-center gap-1.5 bg-[#161B26] border border-cyan-500/40 rounded-xl p-1.5 shadow-xl">
          <button
            type="button"
            onClick={() => {
              setMoveSubMode('gizmo');
              setMoveBasePoint(null);
              offsetDraftRef.current.clearPreview();
              requestRenderRef.current();
            }}
            className={`min-h-[32px] px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              moveSubMode === 'gizmo'
                ? 'bg-cyan-500 text-slate-950 font-semibold'
                : 'text-slate-300 hover:bg-white/10'
            }`}
          >
            自由平移
          </button>
          <button
            type="button"
            onClick={() => {
              setMoveSubMode('base_point');
              setMoveBasePoint(null);
              offsetDraftRef.current.clearPreview();
              propsRef.current.onToolHintChange({
                cursorPos: null,
                liveDelta: '第 1/2 步：点选（或长按十字光标）物体上的基点/端点',
              });
              requestRenderRef.current();
            }}
            className={`min-h-[32px] px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              moveSubMode === 'base_point'
                ? 'bg-amber-500 text-slate-950 font-semibold'
                : 'text-slate-300 hover:bg-white/10'
            }`}
          >
            端点对齐移动
          </button>
          {moveSubMode === 'base_point' && (
            <span className="px-2 text-[11px] text-amber-300 whitespace-nowrap">
              {moveBasePoint ? '2/2 点选目标端点' : '1/2 点选移动基点'}
            </span>
          )}
          {moveSubMode === 'base_point' && moveBasePoint && (
            <button
              type="button"
              onClick={() => {
                setMoveBasePoint(null);
                offsetDraftRef.current.clearPreview();
                requestRenderRef.current();
              }}
              className="min-h-[30px] px-2 rounded-lg bg-slate-800 text-slate-200 text-[11px] hover:bg-slate-700 whitespace-nowrap"
            >
              重选基点
            </button>
          )}
        </div>
      )}

      {/* Extend Tool Status Banner */}
      {toolMode === 'extend' && (
        <div className="absolute bottom-[126px] left-1/2 -translate-x-1/2 z-20 max-w-[94vw] overflow-x-auto no-scrollbar flex items-center gap-1.5 bg-[#161B26] border border-cyan-500/45 rounded-xl p-1.5 shadow-xl">
          <button
            type="button"
            onClick={() => {
              setExtendPickBoundary(false);
              setExtendBoundaryId(null);
              offsetDraftRef.current.clearPreview();
              propsRef.current.onToolHintChange({
                cursorPos: null,
                liveDelta: '自动延伸：点选或长按十字光标瞄准线段端头',
              });
            }}
            className={`min-h-[32px] px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              !extendPickBoundary
                ? 'bg-cyan-500 text-slate-950 font-semibold'
                : 'text-slate-300 hover:bg-white/10'
            }`}
          >
            自动最近边界
          </button>
          <button
            type="button"
            onClick={() => {
              setExtendPickBoundary(true);
              setExtendBoundaryId(null);
              offsetDraftRef.current.clearPreview();
              propsRef.current.onToolHintChange({
                cursorPos: null,
                liveDelta: '请先点选一条边界线/草图',
              });
            }}
            className={`min-h-[32px] px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              extendPickBoundary
                ? 'bg-amber-500 text-slate-950 font-semibold'
                : 'text-slate-300 hover:bg-white/10'
            }`}
          >
            指定边界线
          </button>
          {extendPickBoundary && extendBoundaryId && (
            <button
              type="button"
              onClick={() => setExtendBoundaryId(null)}
              className="min-h-[30px] px-2 rounded-lg bg-slate-800 text-slate-200 text-[11px] hover:bg-slate-700 whitespace-nowrap"
            >
              重选边界
            </button>
          )}
        </div>
      )}

      {/* AutoCAD-style Long-Press Crosshair Cursor (offset above finger touch position) */}
      {crosshair.active && (
        <div className="pointer-events-none absolute inset-0 z-30 overflow-hidden">
          {/* Subtle connecting stem & finger anchor ring */}
          <svg className="absolute inset-0 w-full h-full">
            <line
              x1={crosshair.fingerX}
              y1={crosshair.fingerY - 10}
              x2={crosshair.aimX}
              y2={crosshair.aimY + 76}
              stroke="rgba(34, 211, 238, 0.35)"
              strokeWidth={1}
              strokeDasharray="3 3"
            />
            <circle
              cx={crosshair.fingerX}
              cy={crosshair.fingerY}
              r={10}
              fill="rgba(34, 211, 238, 0.08)"
              stroke="rgba(34, 211, 238, 0.45)"
              strokeWidth={1}
            />
            {/* Contrast halo behind orthogonal hairline arms */}
            <g transform={`translate(${crosshair.aimX}, ${crosshair.aimY})`}>
              <line x1={-78} y1={0} x2={-6} y2={0} stroke="rgba(11,14,20,0.85)" strokeWidth={3} />
              <line x1={6} y1={0} x2={78} y2={0} stroke="rgba(11,14,20,0.85)" strokeWidth={3} />
              <line x1={0} y1={-78} x2={0} y2={-6} stroke="rgba(11,14,20,0.85)" strokeWidth={3} />
              <line x1={0} y1={6} x2={0} y2={78} stroke="rgba(11,14,20,0.85)" strokeWidth={3} />
              {/* Crisp AutoCAD orthogonal crosshair arms */}
              <line x1={-78} y1={0} x2={-6} y2={0} stroke="#F8FAFC" strokeWidth={1.25} />
              <line x1={6} y1={0} x2={78} y2={0} stroke="#F8FAFC" strokeWidth={1.25} />
              <line x1={0} y1={-78} x2={0} y2={-6} stroke="#F8FAFC" strokeWidth={1.25} />
              <line x1={0} y1={6} x2={0} y2={78} stroke="#F8FAFC" strokeWidth={1.25} />
              {/* Central square AutoCAD pickbox */}
              <rect
                x={-6}
                y={-6}
                width={12}
                height={12}
                fill="rgba(6, 182, 212, 0.08)"
                stroke="rgba(11,14,20,0.9)"
                strokeWidth={2.5}
              />
              <rect
                x={-6}
                y={-6}
                width={12}
                height={12}
                fill="none"
                stroke={crosshair.snapColor}
                strokeWidth={1.3}
              />
              <circle cx={0} cy={0} r={1.5} fill={crosshair.snapColor} />
            </g>
          </svg>
          {(crosshair.snapLabel || crosshair.modeLabel) && (
            <div
              style={{
                left: Math.min(crosshair.aimX + 14, (mountRef.current?.clientWidth ?? 400) - 96),
                top: Math.max(8, crosshair.aimY - 30),
              }}
              className="absolute rounded bg-[#0F172A]/95 border border-white/20 px-1.5 py-0.5 text-[10px] font-mono-tabular whitespace-nowrap shadow-lg"
            >
              {crosshair.snapLabel ? (
                <span style={{ color: crosshair.snapColor }}>{crosshair.snapLabel}</span>
              ) : (
                <span className="text-slate-300">{crosshair.modeLabel}</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* WebGL Context Lost Fallback */}
      {contextLost && (
        <div className="absolute inset-0 z-40 flex flex-col items-center justify-center bg-[#0B0E14] text-slate-200 p-6 text-center">
          <p className="text-base font-semibold">3D 渲染上下文已暂停</p>
          <p className="text-xs text-slate-400 mt-1">系统正在恢复 WebGL 硬件加速，请稍候或刷新页面。</p>
        </div>
      )}
    </div>
  );
});
