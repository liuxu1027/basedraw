import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { CADProject, Layer, SceneNode, UnitSystem } from '../types/cad';
import { uid } from './cadGeometry';
import { parseImportedCADJson } from './jsonImport';

export type SupportedImportFormat = 'glb' | 'gltf' | 'obj' | 'stl' | 'json';

export interface ImportedCADResult {
  project: CADProject;
  format: SupportedImportFormat;
}

const DEFAULT_PART_PALETTE = [
  '#38BDF8',
  '#94A3B8',
  '#22D3EE',
  '#64748B',
  '#0EA5E9',
  '#CBD5E1',
];

function stripModelExtension(fileName: string): string {
  return (
    fileName
      .trim()
      .replace(/\.(vfcad\.)?(json|glb|gltf|obj|stl)$/i, '') || '导入模型'
  );
}

function buildImportLayer(): Layer {
  return {
    id: uid('layer'),
    name: '导入图层',
    color: '#06B6D4',
    visible: true,
    locked: false,
  };
}

function computeBoundsCenter(vertices: number[]): [number, number, number] | null {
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
  return [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
}

function centerVertices(vertices: number[], center: [number, number, number]): number[] {
  const out = new Array<number>(vertices.length);
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    out[i] = vertices[i] - center[0];
    out[i + 1] = vertices[i + 1] - center[1];
    out[i + 2] = vertices[i + 2] - center[2];
  }
  return out;
}

function clamp01(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function disposeObjectResources(root: THREE.Object3D) {
  root.traverse((obj) => {
    const withGeom = obj as THREE.Mesh;
    if (withGeom.geometry) {
      withGeom.geometry.dispose();
    }
    if (withGeom.material) {
      const mats = Array.isArray(withGeom.material) ? withGeom.material : [withGeom.material];
      mats.forEach((mat) => {
        const record = mat as unknown as Record<string, unknown>;
        for (const value of Object.values(record)) {
          if (value && typeof value === 'object' && (value as THREE.Texture).isTexture) {
            (value as THREE.Texture).dispose();
          }
        }
        mat.dispose();
      });
    }
  });
}

function extractMaterialProps(
  material: THREE.Material | THREE.Material[] | undefined,
  fallbackColor: string,
  useDefaultPalette: boolean
): { color: string; roughness: number; metalness: number } {
  const mat = Array.isArray(material) ? material[0] : material;
  const stdMat = mat as THREE.MeshStandardMaterial | undefined;
  let color = fallbackColor;

  if (stdMat?.color) {
    const hex = `#${stdMat.color.getHexString()}`.toUpperCase();
    // OBJLoader creates a white default material when no MTL is attached
    if (!(useDefaultPalette && hex === '#FFFFFF' && !stdMat.map)) {
      color = hex;
    }
  }

  return {
    color,
    roughness: clamp01(stdMat?.roughness, 0.45),
    metalness: clamp01(stdMat?.metalness, 0.3),
  };
}

function extractProjectFromObject3D(
  rootObj: THREE.Object3D,
  projectName: string,
  defaultUnit: UnitSystem,
  options: { useDefaultPalette?: boolean; includeLines?: boolean } = {}
): CADProject {
  const { useDefaultPalette = false, includeLines = true } = options;
  const layer = buildImportLayer();
  const meshes: THREE.Mesh[] = [];
  const lines: THREE.Line[] = [];

  rootObj.updateMatrixWorld(true);
  rootObj.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      meshes.push(child as THREE.Mesh);
    } else if (
      includeLines &&
      (child as THREE.Line).isLine &&
      !(child as THREE.LineSegments).isLineSegments
    ) {
      lines.push(child as THREE.Line);
    }
  });

  const createdNodes: SceneNode[] = [];
  const partCentersY: number[] = [];
  const v = new THREE.Vector3();

  meshes.forEach((mesh, idx) => {
    const posAttr = mesh.geometry?.attributes?.position;
    if (!posAttr || posAttr.count < 3) return;

    const worldVerts = new Array<number>(posAttr.count * 3);
    let hasInvalid = false;
    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
      if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) {
        hasInvalid = true;
        break;
      }
      const base = i * 3;
      worldVerts[base] = v.x;
      worldVerts[base + 1] = v.y;
      worldVerts[base + 2] = v.z;
    }
    if (hasInvalid) return;

    const center = computeBoundsCenter(worldVerts);
    if (!center) return;

    const idxAttr = mesh.geometry.index;
    let indices: number[] | undefined;
    if (idxAttr && idxAttr.count >= 3) {
      indices = Array.from(idxAttr.array as ArrayLike<number>);
    }

    const fallbackColor = useDefaultPalette
      ? DEFAULT_PART_PALETTE[idx % DEFAULT_PART_PALETTE.length]
      : '#38BDF8';
    const matProps = extractMaterialProps(mesh.material, fallbackColor, useDefaultPalette);

    const meshName = mesh.name?.trim() || (meshes.length === 1 ? projectName : `部件 ${idx + 1}`);
    partCentersY.push(center[1]);
    createdNodes.push({
      id: uid('part'),
      name: meshName,
      kind: 'custom_mesh',
      parentId: null,
      layerId: layer.id,
      visible: true,
      locked: false,
      position: center,
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: matProps.color,
      roughness: matProps.roughness,
      metalness: matProps.metalness,
      positions: centerVertices(worldVerts, center),
      indices,
    });
  });

  lines.forEach((line, idx) => {
    const posAttr = line.geometry?.attributes?.position;
    if (!posAttr || posAttr.count < 2) return;
    const pts3D: [number, number, number][] = [];
    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i).applyMatrix4(line.matrixWorld);
      if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) continue;
      pts3D.push([v.x, v.y, v.z]);
    }
    if (pts3D.length < 2) return;

    const lineMat = (Array.isArray(line.material) ? line.material[0] : line.material) as
      | THREE.LineBasicMaterial
      | undefined;
    const color = lineMat?.color ? `#${lineMat.color.getHexString()}`.toUpperCase() : '#22D3EE';
    const first = pts3D[0];
    const last = pts3D[pts3D.length - 1];
    const closed =
      Boolean((line as THREE.LineLoop).isLineLoop) ||
      (pts3D.length >= 4 &&
        Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) < 1e-4);

    partCentersY.push(first[1]);
    createdNodes.push({
      id: uid('sketch'),
      name: line.name?.trim() || `草图线 ${idx + 1}`,
      kind: 'sketch',
      sketchType: 'polyline',
      sketchPlane: 'XZ',
      parentId: null,
      layerId: layer.id,
      visible: true,
      locked: false,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color,
      roughness: 0.4,
      metalness: 0.1,
      sketchPoints3D: pts3D,
      closed,
    });
  });

  if (createdNodes.length === 0) {
    throw new Error('文件中未找到有效的 3D 网格或线条数据');
  }

  const nodes: SceneNode[] = [];
  if (createdNodes.length > 1) {
    const groupId = uid('asm');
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

    const minY = Math.min(...partCentersY);
    const maxY = Math.max(...partCentersY);
    const midY = (minY + maxY) * 0.5;
    const spanY = Math.max(0.2, maxY - minY);
    createdNodes.forEach((node, idx) => {
      node.parentId = groupId;
      const rel = (partCentersY[idx] - midY) / spanY;
      node.explodeOffset = [0, Number((rel * 0.6).toFixed(3)), 0];
    });
  }

  nodes.push(...createdNodes);

  return {
    id: uid('proj'),
    name: projectName,
    updatedAt: Date.now(),
    unit: defaultUnit,
    layers: [layer],
    nodes,
    measurements: [],
    guides: [],
  };
}

function isGlbMagicHeader(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 4) return false;
  const view = new DataView(buffer);
  // ASCII "glTF" in little-endian: 0x46546C67
  return view.getUint32(0, true) === 0x46546c67;
}

function parseGLTFData(
  data: ArrayBuffer | string,
  projectName: string,
  defaultUnit: UnitSystem
): Promise<CADProject> {
  return new Promise((resolve, reject) => {
    const loader = new GLTFLoader();
    try {
      loader.parse(
        data,
        '',
        (gltf) => {
          try {
            const project = extractProjectFromObject3D(gltf.scene, projectName, defaultUnit, {
              useDefaultPalette: false,
              includeLines: true,
            });
            resolve(project);
          } catch (err) {
            reject(err);
          } finally {
            disposeObjectResources(gltf.scene);
          }
        },
        (error) => {
          const detail = error instanceof Error ? error.message : '';
          reject(
            new Error(
              detail
                ? `GLB/GLTF 解析失败：${detail}`
                : 'GLB/GLTF 解析失败，请确认文件完整且为内嵌资源格式'
            )
          );
        }
      );
    } catch (err) {
      reject(err instanceof Error ? err : new Error('GLB/GLTF 解析失败'));
    }
  });
}

function parseOBJText(
  text: string,
  projectName: string,
  defaultUnit: UnitSystem
): CADProject {
  const loader = new OBJLoader();
  const group = loader.parse(text);
  try {
    return extractProjectFromObject3D(group, projectName, defaultUnit, {
      useDefaultPalette: true,
      includeLines: true,
    });
  } finally {
    disposeObjectResources(group);
  }
}

function parseSTLBuffer(
  buffer: ArrayBuffer,
  projectName: string,
  defaultUnit: UnitSystem
): CADProject {
  const loader = new STLLoader();
  const geometry = loader.parse(buffer);
  try {
    const posAttr = geometry.attributes?.position;
    if (!posAttr || posAttr.count < 3) {
      throw new Error('STL 文件不包含有效三角形');
    }
    const worldVerts = Array.from(posAttr.array as ArrayLike<number>);
    const center = computeBoundsCenter(worldVerts);
    if (!center) {
      throw new Error('STL 文件顶点坐标无效');
    }

    const layer = buildImportLayer();
    return {
      id: uid('proj'),
      name: projectName,
      updatedAt: Date.now(),
      unit: defaultUnit,
      layers: [layer],
      nodes: [
        {
          id: uid('part'),
          name: projectName,
          kind: 'custom_mesh',
          parentId: null,
          layerId: layer.id,
          visible: true,
          locked: false,
          position: center,
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          color: '#38BDF8',
          roughness: 0.42,
          metalness: 0.35,
          positions: centerVertices(worldVerts, center),
        },
      ],
      measurements: [],
      guides: [],
    };
  } finally {
    geometry.dispose();
  }
}

function detectFormat(fileName: string, buffer: ArrayBuffer): SupportedImportFormat | null {
  const ext = fileName.trim().toLowerCase().split('.').pop() || '';
  if (ext === 'glb') return 'glb';
  if (ext === 'gltf') return 'gltf';
  if (ext === 'obj') return 'obj';
  if (ext === 'stl') return 'stl';
  if (ext === 'json') return 'json';

  if (isGlbMagicHeader(buffer)) return 'glb';

  const head = new TextDecoder('utf-8', { fatal: false }).decode(
    buffer.slice(0, Math.min(256, buffer.byteLength))
  ).replace(/^\uFEFF/, '').trimStart();

  if (head.startsWith('{')) {
    try {
      const sample = new TextDecoder('utf-8').decode(buffer).replace(/^\uFEFF/, '').trim();
      const parsed = JSON.parse(sample) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && 'asset' in parsed && 'meshes' in parsed) {
        return 'gltf';
      }
      return 'json';
    } catch {
      return null;
    }
  }
  if (/^solid\b/i.test(head)) return 'stl';
  if (/^(#|v\s|vt\s|vn\s|o\s|g\s|mtllib\s)/m.test(head)) return 'obj';
  return null;
}

export async function parseImportedCADFile(
  file: File,
  defaultUnit: UnitSystem = 'm'
): Promise<ImportedCADResult> {
  const buffer = await file.arrayBuffer();
  const format = detectFormat(file.name, buffer);
  const projectName = stripModelExtension(file.name);

  if (!format) {
    throw new Error('不支持的文件格式，请选择 GLB、GLTF、OBJ、STL 或 JSON 文件');
  }

  if (format === 'glb') {
    return {
      format,
      project: await parseGLTFData(buffer, projectName, defaultUnit),
    };
  }

  if (format === 'stl') {
    return {
      format,
      project: parseSTLBuffer(buffer, projectName, defaultUnit),
    };
  }

  const text = new TextDecoder('utf-8').decode(buffer);

  if (format === 'gltf') {
    return {
      format,
      project: await parseGLTFData(text, projectName, defaultUnit),
    };
  }

  if (format === 'obj') {
    return {
      format,
      project: parseOBJText(text, projectName, defaultUnit),
    };
  }

  return {
    format: 'json',
    project: parseImportedCADJson(text, file.name),
  };
}
