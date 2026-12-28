import * as THREE from 'three';
import { BooleanOpType, SceneNode } from '../types/cad';
import { buildNodeGeometry } from './cadGeometry';

export type { BooleanOpType };

const EPSILON = 1e-5;

const COPLANAR = 0;
const FRONT = 1;
const BACK = 2;
const SPANNING = 3;

class CSGVertex {
  pos: THREE.Vector3;
  normal: THREE.Vector3;

  constructor(pos: THREE.Vector3, normal: THREE.Vector3) {
    this.pos = pos.clone();
    this.normal = normal.clone();
  }

  clone(): CSGVertex {
    return new CSGVertex(this.pos, this.normal);
  }

  flip(): void {
    this.normal.negate();
  }

  interpolate(other: CSGVertex, t: number): CSGVertex {
    return new CSGVertex(
      this.pos.clone().lerp(other.pos, t),
      this.normal.clone().lerp(other.normal, t).normalize()
    );
  }
}

class CSGPlane {
  normal: THREE.Vector3;
  w: number;

  constructor(normal: THREE.Vector3, w: number) {
    this.normal = normal;
    this.w = w;
  }

  static fromPoints(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): CSGPlane | null {
    const ab = b.clone().sub(a);
    const ac = c.clone().sub(a);
    const n = ab.cross(ac);
    const len = n.length();
    if (len < 1e-10) return null;
    n.divideScalar(len);
    return new CSGPlane(n, n.dot(a));
  }

  clone(): CSGPlane {
    return new CSGPlane(this.normal.clone(), this.w);
  }

  flip(): void {
    this.normal.negate();
    this.w = -this.w;
  }

  splitPolygon(
    polygon: CSGPolygon,
    coplanarFront: CSGPolygon[],
    coplanarBack: CSGPolygon[],
    front: CSGPolygon[],
    back: CSGPolygon[]
  ): void {
    let polygonType = 0;
    const types: number[] = [];

    for (let i = 0; i < polygon.vertices.length; i++) {
      const t = this.normal.dot(polygon.vertices[i].pos) - this.w;
      const type = t < -EPSILON ? BACK : t > EPSILON ? FRONT : COPLANAR;
      polygonType |= type;
      types.push(type);
    }

    switch (polygonType) {
      case COPLANAR:
        if (this.normal.dot(polygon.plane.normal) > 0) {
          coplanarFront.push(polygon);
        } else {
          coplanarBack.push(polygon);
        }
        break;
      case FRONT:
        front.push(polygon);
        break;
      case BACK:
        back.push(polygon);
        break;
      case SPANNING: {
        const f: CSGVertex[] = [];
        const b: CSGVertex[] = [];
        const verts = polygon.vertices;
        for (let i = 0; i < verts.length; i++) {
          const j = (i + 1) % verts.length;
          const ti = types[i];
          const tj = types[j];
          const vi = verts[i];
          const vj = verts[j];
          if (ti !== BACK) f.push(vi);
          if (ti !== FRONT) b.push(ti !== BACK ? vi.clone() : vi);
          if ((ti | tj) === SPANNING) {
            const denom = this.normal.dot(vj.pos.clone().sub(vi.pos));
            const t = Math.abs(denom) > 1e-12 ? (this.w - this.normal.dot(vi.pos)) / denom : 0.5;
            const v = vi.interpolate(vj, Math.max(0, Math.min(1, t)));
            f.push(v);
            b.push(v.clone());
          }
        }
        if (f.length >= 3) front.push(new CSGPolygon(f, polygon.plane.clone()));
        if (b.length >= 3) back.push(new CSGPolygon(b, polygon.plane.clone()));
        break;
      }
    }
  }
}

class CSGPolygon {
  vertices: CSGVertex[];
  plane: CSGPlane;

  constructor(vertices: CSGVertex[], plane?: CSGPlane) {
    this.vertices = vertices;
    if (plane) {
      this.plane = plane;
    } else {
      const derived = CSGPlane.fromPoints(vertices[0].pos, vertices[1].pos, vertices[2].pos);
      this.plane = derived ?? new CSGPlane(new THREE.Vector3(0, 1, 0), 0);
    }
  }

  clone(): CSGPolygon {
    return new CSGPolygon(
      this.vertices.map((v) => v.clone()),
      this.plane.clone()
    );
  }

  flip(): void {
    this.vertices.reverse().forEach((v) => v.flip());
    this.plane.flip();
  }
}

class BSPNode {
  plane: CSGPlane | null = null;
  front: BSPNode | null = null;
  back: BSPNode | null = null;
  polygons: CSGPolygon[] = [];

  constructor(polygons?: CSGPolygon[]) {
    if (polygons && polygons.length > 0) {
      this.build(polygons);
    }
  }

  clone(): BSPNode {
    const node = new BSPNode();
    node.plane = this.plane ? this.plane.clone() : null;
    node.front = this.front ? this.front.clone() : null;
    node.back = this.back ? this.back.clone() : null;
    node.polygons = this.polygons.map((p) => p.clone());
    return node;
  }

  invert(): void {
    for (let i = 0; i < this.polygons.length; i++) {
      this.polygons[i].flip();
    }
    if (this.plane) this.plane.flip();
    if (this.front) this.front.invert();
    if (this.back) this.back.invert();
    const tmp = this.front;
    this.front = this.back;
    this.back = tmp;
  }

  clipPolygons(polygons: CSGPolygon[]): CSGPolygon[] {
    if (!this.plane) return polygons.slice();
    let front: CSGPolygon[] = [];
    let back: CSGPolygon[] = [];
    for (let i = 0; i < polygons.length; i++) {
      this.plane.splitPolygon(polygons[i], front, back, front, back);
    }
    if (this.front) front = this.front.clipPolygons(front);
    if (this.back) back = this.back.clipPolygons(back);
    else back = [];
    return front.concat(back);
  }

  clipTo(bsp: BSPNode): void {
    this.polygons = bsp.clipPolygons(this.polygons);
    if (this.front) this.front.clipTo(bsp);
    if (this.back) this.back.clipTo(bsp);
  }

  allPolygons(): CSGPolygon[] {
    let polygons = this.polygons.slice();
    if (this.front) polygons = polygons.concat(this.front.allPolygons());
    if (this.back) polygons = polygons.concat(this.back.allPolygons());
    return polygons;
  }

  build(polygons: CSGPolygon[], depth = 0): void {
    if (polygons.length === 0) return;

    // Pick a well-distributed splitter (median/pseudorandom index) to keep BSP balanced
    if (!this.plane) {
      const pivotIdx = depth === 0 ? Math.floor(polygons.length / 2) : Math.floor((polygons.length * 37) % polygons.length);
      this.plane = polygons[pivotIdx].plane.clone();
    }

    const front: CSGPolygon[] = [];
    const back: CSGPolygon[] = [];
    for (let i = 0; i < polygons.length; i++) {
      this.plane.splitPolygon(polygons[i], this.polygons, this.polygons, front, back);
    }

    // Safety guard against degenerate deep recursion on pathological coplanar inputs
    if (depth > 96) {
      this.polygons.push(...front, ...back);
      return;
    }

    if (front.length > 0) {
      if (!this.front) this.front = new BSPNode();
      this.front.build(front, depth + 1);
    }
    if (back.length > 0) {
      if (!this.back) this.back = new BSPNode();
      this.back.build(back, depth + 1);
    }
  }
}

export class CSG {
  private polygons: CSGPolygon[];

  constructor(polygons: CSGPolygon[] = []) {
    this.polygons = polygons;
  }

  clone(): CSG {
    return new CSG(this.polygons.map((p) => p.clone()));
  }

  static fromBufferGeometry(geom: THREE.BufferGeometry, worldMatrix?: THREE.Matrix4): CSG {
    const pos = geom.attributes.position;
    if (!pos) return new CSG([]);

    const idx = geom.index;
    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    const polygons: CSGPolygon[] = [];

    const flipWinding = worldMatrix ? worldMatrix.determinant() < 0 : false;

    const v0 = new THREE.Vector3();
    const v1 = new THREE.Vector3();
    const v2 = new THREE.Vector3();
    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();

    for (let ti = 0; ti < triCount; ti++) {
      const i0 = idx ? idx.getX(ti * 3) : ti * 3;
      const i1 = idx ? idx.getX(ti * 3 + 1) : ti * 3 + 1;
      const i2 = idx ? idx.getX(ti * 3 + 2) : ti * 3 + 2;

      v0.fromBufferAttribute(pos, i0);
      v1.fromBufferAttribute(pos, i1);
      v2.fromBufferAttribute(pos, i2);

      if (worldMatrix) {
        v0.applyMatrix4(worldMatrix);
        v1.applyMatrix4(worldMatrix);
        v2.applyMatrix4(worldMatrix);
      }

      if (flipWinding) {
        const tmp = v1.clone();
        v1.copy(v2);
        v2.copy(tmp);
      }

      e1.subVectors(v1, v0);
      e2.subVectors(v2, v0);
      const faceNormal = new THREE.Vector3().crossVectors(e1, e2);
      const area2 = faceNormal.length();
      if (area2 < 1e-10) continue;
      faceNormal.divideScalar(area2);

      const plane = new CSGPlane(faceNormal.clone(), faceNormal.dot(v0));
      polygons.push(
        new CSGPolygon(
          [
            new CSGVertex(v0, faceNormal),
            new CSGVertex(v1, faceNormal),
            new CSGVertex(v2, faceNormal),
          ],
          plane
        )
      );
    }

    // Deterministic Fisher-Yates shuffle to avoid sorted-primitive worst-case BSP depth
    for (let i = polygons.length - 1; i > 0; i--) {
      const j = (i * 1103515245 + 12345) % (i + 1);
      const tmp = polygons[i];
      polygons[i] = polygons[j];
      polygons[j] = tmp;
    }

    return new CSG(polygons);
  }

  union(other: CSG): CSG {
    const a = new BSPNode(this.clone().polygons);
    const b = new BSPNode(other.clone().polygons);
    a.clipTo(b);
    b.clipTo(a);
    b.invert();
    b.clipTo(a);
    b.invert();
    a.build(b.allPolygons());
    return new CSG(a.allPolygons());
  }

  subtract(other: CSG): CSG {
    const a = new BSPNode(this.clone().polygons);
    const b = new BSPNode(other.clone().polygons);
    a.invert();
    a.clipTo(b);
    b.clipTo(a);
    b.invert();
    b.clipTo(a);
    b.invert();
    a.build(b.allPolygons());
    a.invert();
    return new CSG(a.allPolygons());
  }

  intersect(other: CSG): CSG {
    const a = new BSPNode(this.clone().polygons);
    const b = new BSPNode(other.clone().polygons);
    a.invert();
    b.clipTo(a);
    b.invert();
    a.clipTo(b);
    b.clipTo(a);
    a.build(b.allPolygons());
    a.invert();
    return new CSG(a.allPolygons());
  }

  toCenteredPositions(): { positions: number[]; center: [number, number, number] } | null {
    const raw: number[] = [];
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();
    const cross = new THREE.Vector3();

    for (const poly of this.polygons) {
      const verts = poly.vertices;
      if (verts.length < 3) continue;
      for (let i = 2; i < verts.length; i++) {
        const a = verts[0].pos;
        const b = verts[i - 1].pos;
        const c = verts[i].pos;

        e1.subVectors(b, a);
        e2.subVectors(c, a);
        cross.crossVectors(e1, e2);
        if (cross.lengthSq() < 1e-12) continue;

        raw.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);

        minX = Math.min(minX, a.x, b.x, c.x);
        minY = Math.min(minY, a.y, b.y, c.y);
        minZ = Math.min(minZ, a.z, b.z, c.z);
        maxX = Math.max(maxX, a.x, b.x, c.x);
        maxY = Math.max(maxY, a.y, b.y, c.y);
        maxZ = Math.max(maxZ, a.z, b.z, c.z);
      }
    }

    if (raw.length < 9 || !Number.isFinite(minX)) return null;

    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;

    for (let i = 0; i < raw.length; i += 3) {
      raw[i] -= cx;
      raw[i + 1] -= cy;
      raw[i + 2] -= cz;
    }

    return {
      positions: raw,
      center: [cx, cy, cz],
    };
  }
}

export function isSolidMeshNode(node: SceneNode): boolean {
  if (node.kind === 'extrude' && (node.extrudeDepth ?? 0.5) <= 1e-6) {
    return false;
  }
  return (
    node.kind === 'primitive' ||
    node.kind === 'extrude' ||
    node.kind === 'lathe' ||
    node.kind === 'tube' ||
    node.kind === 'custom_mesh'
  );
}

export function getNodeWorldMatrix(
  node: SceneNode,
  allNodes: SceneNode[],
  explodeFactor = 0
): THREE.Matrix4 {
  const localPos = new THREE.Vector3(
    node.position[0] + (node.explodeOffset?.[0] ?? 0) * explodeFactor,
    node.position[1] + (node.explodeOffset?.[1] ?? 0) * explodeFactor,
    node.position[2] + (node.explodeOffset?.[2] ?? 0) * explodeFactor
  );
  const localMat = new THREE.Matrix4().compose(
    localPos,
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...node.rotation)),
    new THREE.Vector3(...node.scale)
  );

  if (!node.parentId) return localMat;
  const parent = allNodes.find((n) => n.id === node.parentId);
  if (!parent) return localMat;

  const parentMat = getNodeWorldMatrix(parent, allNodes, explodeFactor);
  return new THREE.Matrix4().multiplyMatrices(parentMat, localMat);
}

function computeSignedVolume(positions: number[]): number {
  let vol = 0;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const cross = new THREE.Vector3();
  for (let i = 0; i < positions.length; i += 9) {
    a.set(positions[i], positions[i + 1], positions[i + 2]);
    b.set(positions[i + 3], positions[i + 4], positions[i + 5]);
    c.set(positions[i + 6], positions[i + 7], positions[i + 8]);
    cross.crossVectors(b, c);
    vol += a.dot(cross) / 6;
  }
  return vol;
}

function validateSolidPiece(
  res: { positions: number[]; center: [number, number, number] } | null
): { positions: number[]; center: [number, number, number] } | null {
  if (!res || res.positions.length < 12) return null;
  if (computeSignedVolume(res.positions) <= 1e-7) return null;
  return res;
}

export interface SplitCSGResult {
  aMinusB: { positions: number[]; center: [number, number, number] } | null;
  intersection: { positions: number[]; center: [number, number, number] } | null;
  bMinusA: { positions: number[]; center: [number, number, number] } | null;
}

export function runBooleanSplitCSG(
  targetNode: SceneNode,
  toolNode: SceneNode,
  allNodes: SceneNode[],
  explodeFactor = 0
): SplitCSGResult | null {
  if (!isSolidMeshNode(targetNode) || !isSolidMeshNode(toolNode)) return null;

  const geomA = buildNodeGeometry(targetNode);
  const geomB = buildNodeGeometry(toolNode);
  const matA = getNodeWorldMatrix(targetNode, allNodes, explodeFactor);
  const matB = getNodeWorldMatrix(toolNode, allNodes, explodeFactor);

  try {
    const csgA = CSG.fromBufferGeometry(geomA, matA);
    const csgB = CSG.fromBufferGeometry(geomB, matB);
    return {
      aMinusB: validateSolidPiece(csgA.subtract(csgB).toCenteredPositions()),
      intersection: validateSolidPiece(csgA.intersect(csgB).toCenteredPositions()),
      bMinusA: validateSolidPiece(csgB.subtract(csgA).toCenteredPositions()),
    };
  } finally {
    geomA.dispose();
    geomB.dispose();
  }
}

export function runBooleanCSG(
  targetNode: SceneNode,
  toolNode: SceneNode,
  allNodes: SceneNode[],
  op: BooleanOpType,
  explodeFactor = 0
): { positions: number[]; center: [number, number, number] } | null {
  if (!isSolidMeshNode(targetNode) || !isSolidMeshNode(toolNode)) return null;

  const geomA = buildNodeGeometry(targetNode);
  const geomB = buildNodeGeometry(toolNode);
  const matA = getNodeWorldMatrix(targetNode, allNodes, explodeFactor);
  const matB = getNodeWorldMatrix(toolNode, allNodes, explodeFactor);

  try {
    const csgA = CSG.fromBufferGeometry(geomA, matA);
    const csgB = CSG.fromBufferGeometry(geomB, matB);

    let result: CSG;
    if (op === 'subtract' || op === 'split') {
      result = csgA.subtract(csgB);
    } else if (op === 'union') {
      result = csgA.union(csgB);
    } else {
      result = csgA.intersect(csgB);
    }

    return result.toCenteredPositions();
  } finally {
    geomA.dispose();
    geomB.dispose();
  }
}
