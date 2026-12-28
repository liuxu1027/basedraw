import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/addons/exporters/OBJExporter.js';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { Layer, MeasurementRecord, SceneNode, UnitSystem } from '../types/cad';
import { buildCleanEdgesGeometry, buildNodeGeometry, buildSketchOutlinePoints } from './cadGeometry';
import { formatLength } from './units';

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Builds a clean temporary export Group containing only visible meshes/lines (no grid, helpers, or gizmos).
 */
export function buildExportGroup(nodes: SceneNode[], layers: Layer[]): THREE.Group {
  const exportRoot = new THREE.Group();
  const layerMap = new Map(layers.map((l) => [l.id, l]));
  const objMap = new Map<string, THREE.Object3D>();

  for (const node of nodes) {
    const layer = layerMap.get(node.layerId);
    if (!node.visible || (layer && !layer.visible)) continue;

    let obj: THREE.Object3D;
    if (node.kind === 'group') {
      obj = new THREE.Group();
    } else if (node.kind === 'sketch') {
      const pts = buildSketchOutlinePoints(node);
      const geom = new THREE.BufferGeometry().setFromPoints(pts);
      obj = new THREE.Line(geom, new THREE.LineBasicMaterial({ color: node.color }));
    } else {
      const geom = buildNodeGeometry(node);
      const mat = new THREE.MeshStandardMaterial({
        color: node.color,
        roughness: node.roughness,
        metalness: node.metalness,
      });
      obj = new THREE.Mesh(geom, mat);
    }
    obj.name = node.name;
    obj.position.set(node.position[0], node.position[1], node.position[2]);
    obj.rotation.set(node.rotation[0], node.rotation[1], node.rotation[2]);
    obj.scale.set(node.scale[0], node.scale[1], node.scale[2]);
    objMap.set(node.id, obj);
  }

  for (const node of nodes) {
    const obj = objMap.get(node.id);
    if (!obj) continue;
    if (node.parentId && objMap.has(node.parentId)) {
      objMap.get(node.parentId)!.add(obj);
    } else {
      exportRoot.add(obj);
    }
  }
  exportRoot.updateMatrixWorld(true);
  return exportRoot;
}

function disposeGroup(group: THREE.Object3D) {
  group.traverse((child) => {
    if ((child as THREE.Mesh).isMesh || (child as THREE.Line).isLine) {
      const m = child as THREE.Mesh;
      m.geometry?.dispose();
      if (Array.isArray(m.material)) m.material.forEach((mt) => mt.dispose());
      else m.material?.dispose();
    }
  });
}

export async function exportSceneToGLB(nodes: SceneNode[], layers: Layer[], baseName: string): Promise<void> {
  const group = buildExportGroup(nodes, layers);
  const exporter = new GLTFExporter();
  const result = await exporter.parseAsync(group, { binary: true });
  disposeGroup(group);
  if (result instanceof ArrayBuffer) {
    triggerDownload(new Blob([result], { type: 'model/gltf-binary' }), `${baseName}.glb`);
  } else {
    triggerDownload(
      new Blob([JSON.stringify(result, null, 2)], { type: 'model/gltf+json' }),
      `${baseName}.gltf`
    );
  }
}

export function exportSceneToOBJ(nodes: SceneNode[], layers: Layer[], baseName: string): void {
  const group = buildExportGroup(nodes, layers);
  const exporter = new OBJExporter();
  const objText = exporter.parse(group);
  disposeGroup(group);
  triggerDownload(new Blob([objText], { type: 'text/plain;charset=utf-8' }), `${baseName}.obj`);
}

export function exportSceneToSTL(nodes: SceneNode[], layers: Layer[], baseName: string): void {
  const group = buildExportGroup(nodes, layers);
  const exporter = new STLExporter();
  const stlBuffer = exporter.parse(group, { binary: true }) as DataView;
  disposeGroup(group);
  const arrayCopy = new Uint8Array(stlBuffer.byteLength);
  arrayCopy.set(new Uint8Array(stlBuffer.buffer, stlBuffer.byteOffset, stlBuffer.byteLength));
  triggerDownload(new Blob([arrayCopy], { type: 'model/stl' }), `${baseName}.stl`);
}

/**
 * Projects all visible 2D sketches and 3D hard edges onto a clean vector SVG drawing.
 */
export function exportProjectToSVG(
  nodes: SceneNode[],
  layers: Layer[],
  measurements: MeasurementRecord[],
  unit: UnitSystem,
  view: 'top' | 'front' | 'right' | 'iso',
  baseName: string
): void {
  const group = buildExportGroup(nodes, layers);
  const projectPt = (v: THREE.Vector3): [number, number] => {
    switch (view) {
      case 'front':
        return [v.x, -v.y];
      case 'right':
        return [-v.z, -v.y];
      case 'iso': {
        const px = (v.x - v.z) * 0.866;
        const py = (v.x + v.z) * 0.5 - v.y;
        return [px, py];
      }
      case 'top':
      default:
        return [v.x, v.z];
    }
  };

  interface SvgSegment {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    color: string;
    dashed?: boolean;
    strokeWidth: number;
  }

  const segments: SvgSegment[] = [];
  const layerMap = new Map(layers.map((l) => [l.id, l]));

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const track = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  group.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      const edges = !mesh.geometry.index
        ? buildCleanEdgesGeometry(mesh.geometry, 15)
        : new THREE.EdgesGeometry(mesh.geometry, 15);
      const pos = edges.attributes.position;
      const matColor = (mesh.material as THREE.MeshStandardMaterial).color?.getStyle() || '#38BDF8';
      for (let i = 0; i < pos.count; i += 2) {
        const p1 = new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
        const p2 = new THREE.Vector3().fromBufferAttribute(pos, i + 1).applyMatrix4(mesh.matrixWorld);
        const [x1, y1] = projectPt(p1);
        const [x2, y2] = projectPt(p2);
        track(x1, y1);
        track(x2, y2);
        segments.push({ x1, y1, x2, y2, color: matColor, strokeWidth: 1.5 });
      }
      edges.dispose();
    } else if ((obj as THREE.Line).isLine) {
      const line = obj as THREE.Line;
      const pos = line.geometry.attributes.position;
      const color = (line.material as THREE.LineBasicMaterial).color?.getStyle() || '#22D3EE';
      for (let i = 0; i < pos.count - 1; i++) {
        const p1 = new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(line.matrixWorld);
        const p2 = new THREE.Vector3().fromBufferAttribute(pos, i + 1).applyMatrix4(line.matrixWorld);
        const [x1, y1] = projectPt(p1);
        const [x2, y2] = projectPt(p2);
        track(x1, y1);
        track(x2, y2);
        segments.push({ x1, y1, x2, y2, color, strokeWidth: 2 });
      }
    }
  });

  const dimLabels: { x: number; y: number; text: string }[] = [];
  for (const m of measurements) {
    const [x1, y1] = projectPt(new THREE.Vector3(...m.p1));
    const [x2, y2] = projectPt(new THREE.Vector3(...m.p2));
    track(x1, y1);
    track(x2, y2);
    segments.push({ x1, y1, x2, y2, color: '#F59E0B', dashed: true, strokeWidth: 1.5 });
    dimLabels.push({ x: (x1 + x2) / 2, y: (y1 + y2) / 2, text: formatLength(m.distanceMeters, unit) });
  }

  disposeGroup(group);
  void layerMap;

  if (!Number.isFinite(minX)) {
    minX = -2; maxX = 2; minY = -2; maxY = 2;
  }
  const pad = 40;
  const span = Math.max(maxX - minX, maxY - minY, 0.5);
  const scale = 720 / span;
  const w = Math.max(400, Math.round((maxX - minX) * scale + pad * 2));
  const h = Math.max(400, Math.round((maxY - minY) * scale + pad * 2));
  const tx = (x: number) => ((x - minX) * scale + pad).toFixed(2);
  const ty = (y: number) => ((y - minY) * scale + pad).toFixed(2);

  const linesMarkup = segments
    .map(
      (s) =>
        `<line x1="${tx(s.x1)}" y1="${ty(s.y1)}" x2="${tx(s.x2)}" y2="${ty(s.y2)}" stroke="${s.color}" stroke-width="${s.strokeWidth}" stroke-linecap="round"${s.dashed ? ' stroke-dasharray="6 4"' : ''}/>`
    )
    .join('\n  ');

  const labelsMarkup = dimLabels
    .map(
      (d) =>
        `<text x="${tx(d.x)}" y="${Number(ty(d.y)) - 6}" fill="#F59E0B" font-family="monospace" font-size="13" text-anchor="middle">${d.text}</text>`
    )
    .join('\n  ');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <rect width="100%" height="100%" fill="#0B0E14"/>
  <text x="20" y="26" fill="#94A3B8" font-family="sans-serif" font-size="12">VectorForge CAD · ${view.toUpperCase()} · ${unit}</text>
  ${linesMarkup}
  ${labelsMarkup}
</svg>`;

  triggerDownload(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), `${baseName}_${view}.svg`);
}

export function exportProjectToJSON(projectJson: string, baseName: string): void {
  triggerDownload(new Blob([projectJson], { type: 'application/json;charset=utf-8' }), `${baseName}.vfcad.json`);
}
