import * as THREE from 'three';
import {
  AICadResponse,
  CADProject,
  GuideLineRecord,
  Layer,
  MeasurementRecord,
  PrimitiveShape,
  SceneNode,
  UnitSystem,
} from '../types/cad';
import { convertAIResponseToNodes, uid } from './cadGeometry';

function normalizeUnit(raw: unknown): UnitSystem {
  if (typeof raw !== 'string') return 'm';
  const u = raw.trim().toLowerCase();
  if (u === 'mm' || u === 'millimeter' || u === 'millimeters' || u === '毫米') return 'mm';
  if (u === 'cm' || u === 'centimeter' || u === 'centimeters' || u === '厘米') return 'cm';
  if (u === 'm' || u === 'meter' || u === 'meters' || u === '米') return 'm';
  return 'm';
}

function normalizeColor(raw: unknown, fallback = '#94A3B8'): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
    if (/^0x[0-9a-fA-F]{6}$/i.test(trimmed)) return `#${trimmed.slice(2)}`;
    return trimmed;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return `#${Math.max(0, Math.min(0xffffff, Math.round(raw)))
      .toString(16)
      .padStart(6, '0')}`;
  }
  if (Array.isArray(raw) && raw.length >= 3) {
    const [r, g, b] = raw.map((v) => Number(v) || 0);
    const scale = r <= 1 && g <= 1 && b <= 1 ? 255 : 1;
    const hex = [r, g, b]
      .map((c) => Math.max(0, Math.min(255, Math.round(c * scale))).toString(16).padStart(2, '0'))
      .join('');
    return `#${hex}`;
  }
  return fallback;
}

function toVec3(raw: unknown, fallback: [number, number, number]): [number, number, number] {
  if (Array.isArray(raw) && raw.length >= 3) {
    return [
      Number(raw[0]) || 0,
      Number(raw[1]) || 0,
      Number(raw[2]) || 0,
    ];
  }
  return fallback;
}

function extractNumberArray(raw: unknown): number[] | null {
  if (Array.isArray(raw)) {
    return raw.map((v) => Number(v) || 0);
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { array?: unknown }).array)) {
    return ((raw as { array: unknown[] }).array).map((v) => Number(v) || 0);
  }
  return null;
}

function getVerticesBounds(vertices: number[]): {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
} | null {
  if (vertices.length < 3) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    const x = vertices[i];
    const y = vertices[i + 1];
    const z = vertices[i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return null;
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
  };
}

function centerVertices(
  vertices: number[],
  center: [number, number, number]
): number[] {
  const out = new Array<number>(vertices.length);
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    out[i] = vertices[i] - center[0];
    out[i + 1] = vertices[i + 1] - center[1];
    out[i + 2] = vertices[i + 2] - center[2];
  }
  return out;
}

function buildDefaultLayer(): Layer {
  return {
    id: uid('layer'),
    name: '导入图层',
    color: '#06B6D4',
    visible: true,
    locked: false,
  };
}

function normalizeNativeProject(
  parsed: Record<string, unknown>,
  fallbackName: string
): CADProject {
  const rawLayers = Array.isArray(parsed.layers) ? parsed.layers : [];
  const layers: Layer[] =
    rawLayers.length > 0
      ? rawLayers.map((l, idx) => {
          const item = (l && typeof l === 'object' ? l : {}) as Record<string, unknown>;
          return {
            id: typeof item.id === 'string' && item.id ? item.id : uid('layer'),
            name: typeof item.name === 'string' && item.name ? item.name : `图层 ${idx + 1}`,
            color: normalizeColor(item.color, '#06B6D4'),
            visible: typeof item.visible === 'boolean' ? item.visible : true,
            locked: typeof item.locked === 'boolean' ? item.locked : false,
          };
        })
      : [buildDefaultLayer()];

  const defaultLayerId = layers[0].id;
  const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const nodes: SceneNode[] = rawNodes.map((raw, idx) => {
    const n = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return {
      ...(n as Partial<SceneNode>),
      id: typeof n.id === 'string' && n.id ? n.id : uid('node'),
      name: typeof n.name === 'string' && n.name ? n.name : `部件 ${idx + 1}`,
      kind: (typeof n.kind === 'string' ? n.kind : 'primitive') as SceneNode['kind'],
      parentId: typeof n.parentId === 'string' ? n.parentId : null,
      layerId: typeof n.layerId === 'string' && n.layerId ? n.layerId : defaultLayerId,
      visible: typeof n.visible === 'boolean' ? n.visible : true,
      locked: typeof n.locked === 'boolean' ? n.locked : false,
      position: toVec3(n.position, [0, 0, 0]),
      rotation: toVec3(n.rotation, [0, 0, 0]),
      scale: toVec3(n.scale, [1, 1, 1]),
      color: normalizeColor(n.color, '#38BDF8'),
      roughness: typeof n.roughness === 'number' ? n.roughness : 0.45,
      metalness: typeof n.metalness === 'number' ? n.metalness : 0.3,
    };
  });

  return {
    id: uid('proj'),
    name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : fallbackName,
    updatedAt: Date.now(),
    unit: normalizeUnit(parsed.unit),
    layers,
    nodes,
    measurements: Array.isArray(parsed.measurements)
      ? (parsed.measurements as MeasurementRecord[])
      : [],
    guides: Array.isArray(parsed.guides) ? (parsed.guides as GuideLineRecord[]) : [],
  };
}

function parseAssemblyPartsJson(
  parsed: Record<string, unknown>,
  fallbackName: string
): CADProject {
  const layer = buildDefaultLayer();
  const rawParts = Array.isArray(parsed.parts) ? parsed.parts : [];
  const projectName =
    (typeof parsed.name === 'string' && parsed.name.trim()) ||
    (typeof parsed.assemblyName === 'string' && parsed.assemblyName.trim()) ||
    fallbackName;

  // Detect AI CAD format when sketches exist or parts strictly match AICadResponse
  const hasAiSketches = Array.isArray(parsed.sketches) && parsed.sketches.length > 0;
  const isAiMode = parsed.mode === '3d_assembly' || parsed.mode === '2d_sketch';
  const partsLookLikeAi =
    rawParts.length > 0 &&
    rawParts.every((p) => {
      const obj = p as Record<string, unknown>;
      return typeof obj.shape === 'string' && !obj.geometry && !obj.type && !obj.profile;
    });

  if (isAiMode || hasAiSketches || partsLookLikeAi) {
    const aiResp: AICadResponse = {
      assemblyName: projectName,
      mode: parsed.mode === '2d_sketch' ? '2d_sketch' : '3d_assembly',
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      parts: rawParts as AICadResponse['parts'],
      sketches: Array.isArray(parsed.sketches) ? (parsed.sketches as AICadResponse['sketches']) : [],
    };
    const { nodes } = convertAIResponseToNodes(aiResp, layer.id);
    if (nodes.length > 0) {
      return {
        id: uid('proj'),
        name: projectName,
        updatedAt: Date.now(),
        unit: normalizeUnit(parsed.unit),
        layers: [layer],
        nodes,
        measurements: [],
        guides: [],
      };
    }
  }

  const nodes: SceneNode[] = [];
  const useGroup = rawParts.length > 1;
  const groupId = useGroup ? uid('asm') : null;

  if (groupId) {
    nodes.push({
      id: groupId,
      name: projectName,
      kind: 'group',
      parentId: null,
      layerId: layer.id,
      visible: true,
      locked: false,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: '#06B6D4',
      roughness: 0.4,
      metalness: 0.3,
    });
  }

  const partCentersY: number[] = [];
  const createdParts: SceneNode[] = [];

  rawParts.forEach((rawPart, idx) => {
    if (!rawPart || typeof rawPart !== 'object') return;
    const part = rawPart as Record<string, unknown>;
    const mat =
      part.material && typeof part.material === 'object'
        ? (part.material as Record<string, unknown>)
        : {};

    const name =
      typeof part.name === 'string' && part.name.trim()
        ? part.name.trim()
        : `部件 ${idx + 1}`;
    const color = normalizeColor(mat.color ?? part.color, '#94A3B8');
    const metalness =
      typeof mat.metalness === 'number'
        ? mat.metalness
        : typeof part.metalness === 'number'
          ? part.metalness
          : 0.45;
    const roughness =
      typeof mat.roughness === 'number'
        ? mat.roughness
        : typeof part.roughness === 'number'
          ? part.roughness
          : 0.4;

    const rotation = toVec3(part.rotation, [
      Number(part.rx) || 0,
      Number(part.ry) || 0,
      Number(part.rz) || 0,
    ]);
    const scale = toVec3(part.scale, [1, 1, 1]);

    const geomObj =
      part.geometry && typeof part.geometry === 'object'
        ? (part.geometry as Record<string, unknown>)
        : null;
    const geomVertices = geomObj
      ? extractNumberArray(geomObj.vertices ?? geomObj.position)
      : null;
    const geomIndices = geomObj
      ? extractNumberArray(geomObj.indices ?? geomObj.index)
      : null;
    const geomBounds = geomVertices ? getVerticesBounds(geomVertices) : null;

    const hasExplicitPosition = Array.isArray(part.position);
    const explicitPos: [number, number, number] = hasExplicitPosition
      ? toVec3(part.position, [0, 0, 0])
      : [Number(part.x) || 0, Number(part.y) || 0, Number(part.z) || 0];

    const rawType = String(part.type ?? part.shape ?? '').trim().toLowerCase();

    const baseNode = {
      id: uid('part'),
      name,
      parentId: groupId,
      layerId: layer.id,
      visible: true,
      locked: false,
      rotation,
      scale,
      color,
      roughness,
      metalness,
    };

    if (rawType === 'lathe') {
      const rawProfile = Array.isArray(part.profile)
        ? part.profile
        : Array.isArray(part.lathePoints)
          ? part.lathePoints
          : Array.isArray(part.polygonPoints)
            ? part.polygonPoints
            : null;
      if (rawProfile && rawProfile.length >= 2) {
        const lathePoints: [number, number][] = rawProfile.map((pt) => {
          const arr = Array.isArray(pt) ? pt : [0.1, 0];
          return [Math.max(0.001, Number(arr[0]) || 0.001), Number(arr[1]) || 0];
        });
        const inferredSegs =
          typeof part.radialSegments === 'number'
            ? part.radialSegments
            : geomVertices && lathePoints.length > 0
              ? Math.max(16, Math.round(geomVertices.length / 3 / lathePoints.length) - 1)
              : 32;
        const centerY = geomBounds
          ? geomBounds.center[1]
          : (Math.min(...lathePoints.map((p) => p[1])) + Math.max(...lathePoints.map((p) => p[1]))) * 0.5;
        partCentersY.push(explicitPos[1] + centerY);
        createdParts.push({
          ...baseNode,
          kind: 'lathe',
          position: explicitPos,
          lathePoints,
          params: { radialSegments: inferredSegs },
        });
        return;
      }
    }

    if (rawType === 'cylinder') {
      const radiusTop = Number(part.radiusTop ?? part.radius) || 0.4;
      const radiusBottom = Number(part.radiusBottom ?? part.radius ?? radiusTop) || radiusTop;
      const height = Number(part.height) || 1.0;
      const radialSegments =
        typeof part.radialSegments === 'number'
          ? part.radialSegments
          : geomVertices && geomVertices.length >= 24
            ? Math.max(12, Math.round(geomVertices.length / 3 / 2) - 1)
            : 28;
      // When Three.js generator exports `y` as bottom coordinate alongside `geometry`, geomBounds.center places it accurately.
      const pos: [number, number, number] =
        !hasExplicitPosition && geomBounds ? geomBounds.center : explicitPos;
      partCentersY.push(pos[1]);
      createdParts.push({
        ...baseNode,
        kind: 'primitive',
        shape: 'cylinder',
        position: pos,
        params: { radiusTop, radiusBottom, height, radialSegments },
      });
      return;
    }

    if (rawType === 'torus') {
      const radiusTop = Number(part.radiusTop ?? part.radius) || 0.45;
      const tubeRadius = Number(part.tubeRadius ?? part.tube) || 0.14;
      const radialSegments = Number(part.radialSegments) || 32;
      const pos: [number, number, number] =
        !hasExplicitPosition && geomBounds ? geomBounds.center : explicitPos;
      partCentersY.push(pos[1]);
      createdParts.push({
        ...baseNode,
        kind: 'primitive',
        shape: 'torus',
        position: pos,
        params: { radiusTop, tubeRadius, radialSegments },
      });
      return;
    }

    if (rawType === 'box' || rawType === 'cube' || rawType === 'sphere' || rawType === 'cone' || rawType === 'prism') {
      const shape: PrimitiveShape = rawType === 'cube' ? 'box' : (rawType as PrimitiveShape);
      const pos: [number, number, number] =
        !hasExplicitPosition && geomBounds ? geomBounds.center : explicitPos;
      const sizeArr = Array.isArray(part.size) ? part.size : null;
      const radius = Number(part.radiusTop ?? part.radius) || 0.5;
      partCentersY.push(pos[1]);
      createdParts.push({
        ...baseNode,
        kind: 'primitive',
        shape,
        position: pos,
        params: {
          width: Number(part.width ?? sizeArr?.[0]) || (geomBounds ? geomBounds.max[0] - geomBounds.min[0] : 1),
          height: Number(part.height ?? sizeArr?.[1]) || (geomBounds ? geomBounds.max[1] - geomBounds.min[1] : 1),
          depth: Number(part.depth ?? sizeArr?.[2]) || (geomBounds ? geomBounds.max[2] - geomBounds.min[2] : 1),
          radiusTop: radius,
          radiusBottom: Number(part.radiusBottom ?? part.radius) || radius,
          radialSegments: Number(part.radialSegments) || 28,
          sides: Number(part.sides) || 6,
        },
      });
      return;
    }

    if (rawType === 'extrude' && Array.isArray(part.polygonPoints) && part.polygonPoints.length >= 3) {
      partCentersY.push(explicitPos[1]);
      createdParts.push({
        ...baseNode,
        kind: 'extrude',
        position: explicitPos,
        polygonPoints: part.polygonPoints.map((pt) => {
          const arr = Array.isArray(pt) ? pt : [0, 0];
          return [Number(arr[0]) || 0, Number(arr[1]) || 0];
        }),
        extrudeDepth: Math.max(0.01, Number(part.extrudeDepth ?? part.depth ?? part.height) || 0.2),
        bevel: Boolean(part.bevel),
      });
      return;
    }

    if (rawType === 'tube') {
      const rawCurve = Array.isArray(part.curvePoints) ? part.curvePoints : Array.isArray(part.points) ? part.points : null;
      if (rawCurve && rawCurve.length >= 2) {
        partCentersY.push(explicitPos[1]);
        createdParts.push({
          ...baseNode,
          kind: 'tube',
          position: explicitPos,
          curvePoints: rawCurve.map((pt) => toVec3(pt, [0, 0, 0])),
          tubeRadius: Number(part.tubeRadius ?? part.radius) || 0.05,
        });
        return;
      }
    }

    // Fallback: raw geometry BufferGeometry mesh
    if (geomVertices && geomVertices.length >= 9 && geomBounds) {
      const centered = centerVertices(geomVertices, geomBounds.center);
      const pos: [number, number, number] = [
        explicitPos[0] + geomBounds.center[0],
        explicitPos[1] + geomBounds.center[1],
        explicitPos[2] + geomBounds.center[2],
      ];
      partCentersY.push(pos[1]);
      createdParts.push({
        ...baseNode,
        kind: 'custom_mesh',
        position: pos,
        positions: centered,
        indices: geomIndices && geomIndices.length >= 3 ? geomIndices : undefined,
      });
    }
  });

  if (createdParts.length === 0) {
    throw new Error('JSON 中未包含可识别的 3D 部件或几何数据');
  }

  // Assign smooth axial explodeOffsets around assembly vertical midpoint
  if (createdParts.length > 1) {
    const minY = Math.min(...partCentersY);
    const maxY = Math.max(...partCentersY);
    const midY = (minY + maxY) * 0.5;
    const spanY = Math.max(0.2, maxY - minY);
    createdParts.forEach((p, idx) => {
      const rel = (partCentersY[idx] - midY) / spanY;
      p.explodeOffset = [0, Number((rel * 0.6).toFixed(3)), 0];
    });
  }

  nodes.push(...createdParts);

  return {
    id: uid('proj'),
    name: projectName,
    updatedAt: Date.now(),
    unit: normalizeUnit(parsed.unit),
    layers: [layer],
    nodes,
    measurements: [],
    guides: [],
  };
}

function parseThreeObjectJson(
  parsed: Record<string, unknown>,
  fallbackName: string
): CADProject | null {
  // Single Three.js BufferGeometry JSON
  const singleAttrs = (parsed.data as Record<string, unknown> | undefined)?.attributes as
    | Record<string, unknown>
    | undefined;
  if (singleAttrs?.position) {
    const verts = extractNumberArray(singleAttrs.position);
    if (verts && verts.length >= 9) {
      const layer = buildDefaultLayer();
      const idx = extractNumberArray((parsed.data as Record<string, unknown>).index);
      const bounds = getVerticesBounds(verts);
      const center = bounds?.center ?? [0, 0, 0];
      return {
        id: uid('proj'),
        name: fallbackName,
        updatedAt: Date.now(),
        unit: 'm',
        layers: [layer],
        nodes: [
          {
            id: uid('mesh'),
            name: fallbackName,
            kind: 'custom_mesh',
            parentId: null,
            layerId: layer.id,
            visible: true,
            locked: false,
            position: center,
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
            color: '#38BDF8',
            roughness: 0.45,
            metalness: 0.35,
            positions: centerVertices(verts, center),
            indices: idx && idx.length >= 3 ? idx : undefined,
          },
        ],
        measurements: [],
        guides: [],
      };
    }
  }

  // Three.js Object3D.toJSON() scene
  if (parsed.object && typeof parsed.object === 'object') {
    const loader = new THREE.ObjectLoader();
    const rootObj = loader.parse(parsed);
    const layer = buildDefaultLayer();
    const nodes: SceneNode[] = [];
    const meshes: THREE.Mesh[] = [];

    rootObj.updateMatrixWorld(true);
    rootObj.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        meshes.push(child as THREE.Mesh);
      }
    });

    if (meshes.length === 0) return null;

    const groupId = meshes.length > 1 ? uid('asm') : null;
    if (groupId) {
      nodes.push({
        id: groupId,
        name: fallbackName,
        kind: 'group',
        parentId: null,
        layerId: layer.id,
        visible: true,
        locked: false,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        color: '#06B6D4',
        roughness: 0.4,
        metalness: 0.3,
      });
    }

    meshes.forEach((mesh, idx) => {
      const posAttr = mesh.geometry?.attributes?.position;
      if (!posAttr || posAttr.count < 3) return;
      const worldVerts: number[] = [];
      const v = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i++) {
        v.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
        worldVerts.push(v.x, v.y, v.z);
      }
      const idxAttr = mesh.geometry.index;
      const indices = idxAttr ? Array.from(idxAttr.array as ArrayLike<number>) : undefined;
      const bounds = getVerticesBounds(worldVerts);
      const center = bounds?.center ?? [0, 0, 0];
      const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      const stdMat = mat as THREE.MeshStandardMaterial | undefined;

      nodes.push({
        id: uid('part'),
        name: mesh.name || `网格部件 ${idx + 1}`,
        kind: 'custom_mesh',
        parentId: groupId,
        layerId: layer.id,
        visible: true,
        locked: false,
        position: center,
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        color: stdMat?.color ? `#${stdMat.color.getHexString()}` : '#38BDF8',
        roughness: typeof stdMat?.roughness === 'number' ? stdMat.roughness : 0.45,
        metalness: typeof stdMat?.metalness === 'number' ? stdMat.metalness : 0.35,
        positions: centerVertices(worldVerts, center),
        indices,
      });
    });

    if (nodes.length === 0) return null;

    return {
      id: uid('proj'),
      name: fallbackName,
      updatedAt: Date.now(),
      unit: 'm',
      layers: [layer],
      nodes,
      measurements: [],
      guides: [],
    };
  }

  return null;
}

export function parseImportedCADJson(rawText: string, fileName = '导入模型'): CADProject {
  const cleanJsonText = rawText.replace(/^\uFEFF/, '').trim();
  const parsed = JSON.parse(cleanJsonText) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 根节点必须是对象');
  }

  const record = parsed as Record<string, unknown>;
  const fallbackName = fileName.replace(/\.(vfcad\.)?json$/i, '') || '导入模型';

  if (Array.isArray(record.nodes)) {
    return normalizeNativeProject(record, fallbackName);
  }

  if (Array.isArray(record.parts) || Array.isArray(record.sketches)) {
    return parseAssemblyPartsJson(record, fallbackName);
  }

  const threeProject = parseThreeObjectJson(record, fallbackName);
  if (threeProject) {
    return threeProject;
  }

  throw new Error('未识别的 CAD JSON 结构，请提供工程文件或包含 parts/geometry 的模型 JSON');
}
