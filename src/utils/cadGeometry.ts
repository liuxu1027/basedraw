import * as THREE from 'three';
import {
  ActiveDimensionSpec,
  AICadResponse,
  CADProject,
  Layer,
  SceneNode,
  SketchPlane,
  UnitSystem,
} from '../types/cad';
import { formatLength } from './units';

export function uid(prefix = 'node'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}_${Date.now().toString(36).slice(-4)}`;
}

/**
 * Convert a SceneNode into a Three.js BufferGeometry.
 * For 2D closed sketches, returns a planar ShapeGeometry on XZ (or local plane) for face picking,
 * while open sketches return a thin helper or empty geometry (outline is rendered via Line/LineLoop).
 */
export function buildNodeGeometry(node: SceneNode): THREE.BufferGeometry {
  if (node.kind === 'custom_mesh' && node.positions && node.positions.length >= 9) {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(node.positions, 3));
    if (node.indices && node.indices.length >= 3) {
      geom.setIndex(node.indices);
    }
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
    return geom;
  }

  if (node.kind === 'extrude' && node.polygonPoints && node.polygonPoints.length >= 3) {
    const shape = new THREE.Shape();
    node.polygonPoints.forEach(([x, y], idx) => {
      if (idx === 0) shape.moveTo(x, y);
      else shape.lineTo(x, y);
    });
    shape.closePath();
    const rawDepth = node.extrudeDepth ?? 0.5;
    const geom =
      rawDepth <= 1e-6
        ? new THREE.ShapeGeometry(shape)
        : new THREE.ExtrudeGeometry(shape, {
            depth: rawDepth,
            steps: 1,
            bevelEnabled: Boolean(node.bevel),
            bevelThickness: node.bevel ? 0.015 : 0,
            bevelSize: node.bevel ? 0.015 : 0,
            bevelSegments: node.bevel ? 2 : 1,
          });
    orientSketchGeometry(geom, node.sketchPlane ?? 'XZ');
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
    return geom;
  }

  if (node.kind === 'lathe' && node.lathePoints && node.lathePoints.length >= 2) {
    const pts = node.lathePoints.map(([r, y]) => new THREE.Vector2(Math.max(0.001, r), y));
    const geom = new THREE.LatheGeometry(pts, node.params?.radialSegments ?? 28);
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
    return geom;
  }

  if (node.kind === 'tube' && node.curvePoints && node.curvePoints.length >= 2) {
    const pts = node.curvePoints.map(([x, y, z]) => new THREE.Vector3(x, y, z));
    const curve = new THREE.CatmullRomCurve3(pts);
    const geom = new THREE.TubeGeometry(curve, Math.max(16, pts.length * 10), node.tubeRadius ?? 0.05, 14, false);
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
    return geom;
  }

  if (node.kind === 'sketch') {
    const pts = node.sketchPoints ?? [];
    if (node.closed && pts.length >= 3) {
      const shape = new THREE.Shape();
      pts.forEach(([x, y], idx) => {
        if (idx === 0) shape.moveTo(x, y);
        else shape.lineTo(x, y);
      });
      shape.closePath();
      const geom = new THREE.ShapeGeometry(shape);
      orientSketchGeometry(geom, node.sketchPlane ?? 'XZ');
      geom.computeVertexNormals();
      geom.computeBoundingBox();
      geom.computeBoundingSphere();
      return geom;
    }
    return new THREE.BufferGeometry();
  }

  // Primitive fallback
  const p = node.params ?? {};
  let geom: THREE.BufferGeometry;
  switch (node.shape) {
    case 'cylinder':
      geom = new THREE.CylinderGeometry(
        p.radiusTop ?? 0.4,
        p.radiusBottom ?? 0.4,
        p.height ?? 1.0,
        p.radialSegments ?? 28,
        1,
        false
      );
      break;
    case 'cone':
      geom = new THREE.ConeGeometry(p.radiusBottom ?? 0.5, p.height ?? 1.0, p.radialSegments ?? 28);
      break;
    case 'sphere':
      geom = new THREE.SphereGeometry(p.radiusTop ?? 0.5, p.radialSegments ?? 28, 20);
      break;
    case 'torus':
      geom = new THREE.TorusGeometry(p.radiusTop ?? 0.45, p.tubeRadius ?? 0.14, 16, p.radialSegments ?? 36);
      break;
    case 'prism':
      geom = new THREE.CylinderGeometry(
        p.radiusTop ?? 0.5,
        p.radiusBottom ?? 0.5,
        p.height ?? 1.0,
        Math.max(3, p.sides ?? 6),
        1,
        false
      );
      break;
    case 'box':
    default:
      geom = new THREE.BoxGeometry(p.width ?? 1.0, p.height ?? 1.0, p.depth ?? 1.0);
      break;
  }
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

function orientSketchGeometry(geom: THREE.BufferGeometry, plane: SketchPlane) {
  if (plane === 'XZ') {
    geom.rotateX(-Math.PI / 2);
  } else if (plane === 'YZ') {
    geom.rotateY(Math.PI / 2);
  }
  // XY stays as-is
}

export function buildSketchOutlinePoints(node: SceneNode): THREE.Vector3[] {
  if (node.sketchPoints3D && node.sketchPoints3D.length >= 2) {
    const res = node.sketchPoints3D.map(([x, y, z]) => new THREE.Vector3(x, y, z));
    if (node.closed && res.length > 2) {
      res.push(res[0].clone());
    }
    return res;
  }
  const pts = node.sketchPoints ?? [];
  const plane = node.sketchPlane ?? 'XZ';
  const mapPoint = (a: number, b: number): THREE.Vector3 => {
    if (plane === 'XZ') return new THREE.Vector3(a, 0.004, -b);
    if (plane === 'YZ') return new THREE.Vector3(0.004, b, -a);
    return new THREE.Vector3(a, b, 0.004);
  };
  // Note: ShapeGeometry rotated -PI/2 around X maps (x, y, 0) -> (x, 0, -y).
  // Matching that exact mapping keeps sketch outlines and faces 100% aligned!
  const result = pts.map(([a, b]) => mapPoint(a, b));
  if (node.closed && result.length > 2) {
    result.push(result[0].clone());
  }
  return result;
}

export function getSurfaceTangentBasis(normalArr?: [number, number, number]): {
  u: THREE.Vector3;
  v: THREE.Vector3;
  n: THREE.Vector3;
} {
  const n = normalArr
    ? new THREE.Vector3(...normalArr).normalize()
    : new THREE.Vector3(0, 1, 0);
  if (n.lengthSq() < 0.001) n.set(0, 1, 0);
  const ref = Math.abs(n.x) < 0.85 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, -1);
  const u = ref.clone().addScaledVector(n, -ref.dot(n)).normalize();
  const v = new THREE.Vector3().crossVectors(n, u).normalize();
  return { u, v, n };
}

function normalizeAngleDeg(deg: number): number {
  let d = Math.round(deg * 10) / 10;
  if (Object.is(d, -0)) d = 0;
  return d;
}

export function getSketchDimensionSpec(
  node: SceneNode | null | undefined,
  unit: UnitSystem
): ActiveDimensionSpec | null {
  if (!node || node.kind !== 'sketch') return null;

  if (node.sketchPoints3D && node.sketchPoints3D.length >= 2) {
    const pts = node.sketchPoints3D;
    const a = new THREE.Vector3(...pts[pts.length - 2]);
    const b = new THREE.Vector3(...pts[pts.length - 1]);
    const dir = b.clone().sub(a);
    const len = dir.length();
    const { u, v } = getSurfaceTangentBasis(node.surfaceNormal);
    const angleDeg = normalizeAngleDeg((Math.atan2(dir.dot(v), dir.dot(u)) * 180) / Math.PI);
    return {
      targetType: 'sketch',
      nodeId: node.id,
      sketchType: 'line3d',
      summary: `L ${formatLength(len, unit)} · ${angleDeg}°`,
      lengthMeters: len,
      angleDeg,
    };
  }

  const pts = node.sketchPoints ?? [];
  if (pts.length < 2) return null;

  if (node.sketchType === 'rect' && pts.length >= 4) {
    const [p0, p1, , p3] = pts;
    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const vx = p3[0] - p0[0];
    const vy = p3[1] - p0[1];
    const w = Math.hypot(ux, uy);
    const h = Math.hypot(vx, vy);
    const angleDeg = normalizeAngleDeg(
      node.sketchAngleDeg ?? (Math.atan2(uy, ux) * 180) / Math.PI
    );
    return {
      targetType: 'sketch',
      nodeId: node.id,
      sketchType: 'rect',
      summary: `${formatLength(w, unit)} × ${formatLength(h, unit)} · ${angleDeg}°`,
      widthMeters: w,
      heightMeters: h,
      angleDeg,
    };
  }

  if ((node.sketchType === 'circle' || node.sketchType === 'polygon') && pts.length >= 3) {
    let cx = 0;
    let cy = 0;
    for (const [x, y] of pts) {
      cx += x;
      cy += y;
    }
    cx /= pts.length;
    cy /= pts.length;
    const dx = pts[0][0] - cx;
    const dy = pts[0][1] - cy;
    const r = Math.hypot(dx, dy);
    const angleDeg = normalizeAngleDeg(
      node.sketchAngleDeg ?? (Math.atan2(dy, dx) * 180) / Math.PI
    );
    return {
      targetType: 'sketch',
      nodeId: node.id,
      sketchType: node.sketchType,
      summary: `R ${formatLength(r, unit)} · ${angleDeg}°`,
      radiusMeters: r,
      angleDeg,
      sides: node.sketchType === 'polygon' ? pts.length : undefined,
    };
  }

  // 2D line / polyline (last segment)
  const pA = pts[pts.length - 2];
  const pB = pts[pts.length - 1];
  const dx = pB[0] - pA[0];
  const dy = pB[1] - pA[1];
  const len = Math.hypot(dx, dy);
  const angleDeg = normalizeAngleDeg((Math.atan2(dy, dx) * 180) / Math.PI);
  return {
    targetType: 'sketch',
    nodeId: node.id,
    sketchType: node.sketchType === 'polyline' ? 'polyline' : 'line',
    summary: `L ${formatLength(len, unit)} · ${angleDeg}°`,
    lengthMeters: len,
    angleDeg,
  };
}

export function applySketchDimensionEdit(
  node: SceneNode,
  patch: {
    widthMeters?: number;
    heightMeters?: number;
    lengthMeters?: number;
    radiusMeters?: number;
    angleDeg?: number;
    sides?: number;
  }
): SceneNode {
  if (node.kind !== 'sketch') return node;

  // 3D surface line / polyline
  if (node.sketchPoints3D && node.sketchPoints3D.length >= 2) {
    const pts = node.sketchPoints3D.map((p): [number, number, number] => [...p]);
    const a = new THREE.Vector3(...pts[pts.length - 2]);
    const b = new THREE.Vector3(...pts[pts.length - 1]);
    const curDir = b.clone().sub(a);
    const { u, v } = getSurfaceTangentBasis(node.surfaceNormal);
    const curLen = curDir.length() || 0.5;
    const curAng = (Math.atan2(curDir.dot(v), curDir.dot(u)) * 180) / Math.PI;
    const nextLen = Math.max(0.005, patch.lengthMeters ?? curLen);
    const nextRad = ((patch.angleDeg ?? curAng) * Math.PI) / 180;
    const nextB = a
      .clone()
      .addScaledVector(u, Math.cos(nextRad) * nextLen)
      .addScaledVector(v, Math.sin(nextRad) * nextLen);
    pts[pts.length - 1] = [nextB.x, nextB.y, nextB.z];
    return {
      ...node,
      sketchPoints3D: pts,
      sketchAngleDeg: patch.angleDeg ?? normalizeAngleDeg(curAng),
    };
  }

  const pts = node.sketchPoints ?? [];
  if (pts.length < 2) return node;

  if (node.sketchType === 'rect' && pts.length >= 4) {
    const [p0, p1, , p3] = pts;
    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const vx = p3[0] - p0[0];
    const vy = p3[1] - p0[1];
    const curW = Math.hypot(ux, uy) || 0.5;
    const curH = Math.hypot(vx, vy) || 0.5;
    const sign = ux * vy - uy * vx >= 0 ? 1 : -1;
    const curAng = node.sketchAngleDeg ?? (Math.atan2(uy, ux) * 180) / Math.PI;
    const nextW = Math.max(0.005, patch.widthMeters ?? curW);
    const nextH = Math.max(0.005, patch.heightMeters ?? curH);
    const nextAng = patch.angleDeg ?? curAng;
    const rad = (nextAng * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const uVec: [number, number] = [cos * nextW, sin * nextW];
    const vVec: [number, number] = [-sin * nextH * sign, cos * nextH * sign];
    return {
      ...node,
      sketchAngleDeg: normalizeAngleDeg(nextAng),
      sketchPoints: [
        [p0[0], p0[1]],
        [p0[0] + uVec[0], p0[1] + uVec[1]],
        [p0[0] + uVec[0] + vVec[0], p0[1] + uVec[1] + vVec[1]],
        [p0[0] + vVec[0], p0[1] + vVec[1]],
      ],
    };
  }

  if ((node.sketchType === 'circle' || node.sketchType === 'polygon') && pts.length >= 3) {
    let cx = 0;
    let cy = 0;
    for (const [x, y] of pts) {
      cx += x;
      cy += y;
    }
    cx /= pts.length;
    cy /= pts.length;
    const curR = Math.hypot(pts[0][0] - cx, pts[0][1] - cy) || 0.5;
    const curAng = node.sketchAngleDeg ?? (Math.atan2(pts[0][1] - cy, pts[0][0] - cx) * 180) / Math.PI;
    const nextR = Math.max(0.005, patch.radiusMeters ?? curR);
    const nextAng = patch.angleDeg ?? curAng;
    const baseRad = (nextAng * Math.PI) / 180;
    const segs =
      node.sketchType === 'circle'
        ? Math.max(24, pts.length)
        : Math.max(3, Math.round(patch.sides ?? pts.length));
    const nextPts: [number, number][] = [];
    for (let i = 0; i < segs; i++) {
      const ang = baseRad + (i / segs) * Math.PI * 2;
      nextPts.push([cx + Math.cos(ang) * nextR, cy + Math.sin(ang) * nextR]);
    }
    return {
      ...node,
      sketchAngleDeg: normalizeAngleDeg(nextAng),
      sketchPoints: nextPts,
    };
  }

  // 2D line / polyline last segment
  const nextPts = pts.map((p): [number, number] => [...p]);
  const a = nextPts[nextPts.length - 2];
  const b = nextPts[nextPts.length - 1];
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const curLen = Math.hypot(dx, dy) || 0.5;
  const curAng = (Math.atan2(dy, dx) * 180) / Math.PI;
  const nextLen = Math.max(0.005, patch.lengthMeters ?? curLen);
  const nextAng = patch.angleDeg ?? curAng;
  const rad = (nextAng * Math.PI) / 180;
  nextPts[nextPts.length - 1] = [a[0] + Math.cos(rad) * nextLen, a[1] + Math.sin(rad) * nextLen];
  return {
    ...node,
    sketchAngleDeg: normalizeAngleDeg(nextAng),
    sketchPoints: nextPts,
  };
}

/**
 * Given a triangle index on a BufferGeometry, finds all connected/coplanar triangles
 * forming the same flat polygon face (SketchUp-style face picking).
 */
export function collectCoplanarFaceTriangles(
  geometry: THREE.BufferGeometry,
  seedFaceIndex: number
): {
  triangleIndices: number[];
  normal: THREE.Vector3;
  area: number;
  trianglePositions: Float32Array;
} {
  const posAttr = geometry.attributes.position;
  if (!posAttr) {
    return { triangleIndices: [], normal: new THREE.Vector3(0, 1, 0), area: 0, trianglePositions: new Float32Array(0) };
  }
  const indexAttr = geometry.index;
  const triCount = indexAttr ? indexAttr.count / 3 : posAttr.count / 3;
  if (seedFaceIndex < 0 || seedFaceIndex >= triCount) {
    return { triangleIndices: [], normal: new THREE.Vector3(0, 1, 0), area: 0, trianglePositions: new Float32Array(0) };
  }

  const getTriVerts = (ti: number): [THREE.Vector3, THREE.Vector3, THREE.Vector3] => {
    const i0 = indexAttr ? indexAttr.getX(ti * 3) : ti * 3;
    const i1 = indexAttr ? indexAttr.getX(ti * 3 + 1) : ti * 3 + 1;
    const i2 = indexAttr ? indexAttr.getX(ti * 3 + 2) : ti * 3 + 2;
    return [
      new THREE.Vector3().fromBufferAttribute(posAttr, i0),
      new THREE.Vector3().fromBufferAttribute(posAttr, i1),
      new THREE.Vector3().fromBufferAttribute(posAttr, i2),
    ];
  };

  const triNormal = (v0: THREE.Vector3, v1: THREE.Vector3, v2: THREE.Vector3): THREE.Vector3 => {
    const e1 = new THREE.Vector3().subVectors(v1, v0);
    const e2 = new THREE.Vector3().subVectors(v2, v0);
    return new THREE.Vector3().crossVectors(e1, e2).normalize();
  };

  const seedVerts = getTriVerts(seedFaceIndex);
  const seedNormal = triNormal(seedVerts[0], seedVerts[1], seedVerts[2]);
  const seedPlaneD = seedNormal.dot(seedVerts[0]);

  // Match all coplanar triangles lying on the same plane within epsilon
  const matched: number[] = [];
  let totalArea = 0;
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const cross = new THREE.Vector3();

  for (let ti = 0; ti < triCount; ti++) {
    const [a, b, c] = getTriVerts(ti);
    const n = triNormal(a, b, c);
    if (n.dot(seedNormal) > 0.992) {
      const d = n.dot(a);
      if (Math.abs(d - seedPlaneD) < 0.005) {
        matched.push(ti);
        e1.subVectors(b, a);
        e2.subVectors(c, a);
        cross.crossVectors(e1, e2);
        totalArea += 0.5 * cross.length();
      }
    }
  }

  const out = new Float32Array(matched.length * 9);
  matched.forEach((ti, idx) => {
    const [a, b, c] = getTriVerts(ti);
    const off = idx * 9;
    out[off] = a.x; out[off + 1] = a.y; out[off + 2] = a.z;
    out[off + 3] = b.x; out[off + 4] = b.y; out[off + 5] = b.z;
    out[off + 6] = c.x; out[off + 7] = c.y; out[off + 8] = c.z;
  });

  return {
    triangleIndices: matched,
    normal: seedNormal,
    area: totalArea,
    trianglePositions: out,
  };
}

function clipSegmentToTriangleInterval(
  u: THREE.Vector3,
  v: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  n: THREE.Vector3
): [number, number] | null {
  const dir = v.clone().sub(u);
  const du = n.dot(u.clone().sub(a));
  const dv = n.dot(v.clone().sub(a));
  if (Math.abs(du) > 4e-4 && Math.abs(dv) > 4e-4 && du * dv > 0) return null;

  let tMin = 0;
  let tMax = 1;
  const dDiff = dv - du;
  if (Math.abs(dDiff) > 1e-9) {
    const t0 = (-4e-4 - du) / dDiff;
    const t1 = (4e-4 - du) / dDiff;
    tMin = Math.max(tMin, Math.min(t0, t1));
    tMax = Math.min(tMax, Math.max(t0, t1));
    if (tMax <= tMin) return null;
  }

  const edges: readonly [THREE.Vector3, THREE.Vector3, THREE.Vector3][] = [
    [a, b, c],
    [b, c, a],
    [c, a, b],
  ];
  for (const [e0, e1, opp] of edges) {
    const edgeVec = e1.clone().sub(e0);
    const inN = new THREE.Vector3().crossVectors(n, edgeVec);
    const inLen = inN.length();
    if (inLen < 1e-10) continue;
    inN.divideScalar(inLen);
    if (inN.dot(opp.clone().sub(e0)) < 0) inN.negate();

    const num = inN.dot(u.clone().sub(e0)) + 2e-4;
    const den = inN.dot(dir);
    if (Math.abs(den) < 1e-10) {
      if (num < 0) return null;
    } else if (den > 0) {
      tMin = Math.max(tMin, -num / den);
    } else {
      tMax = Math.min(tMax, -num / den);
    }
    if (tMax <= tMin + 1e-4) return null;
  }
  return [tMin, tMax];
}

function subtractInterval(intervals: [number, number][], cut: [number, number]): [number, number][] {
  const [cs, ce] = cut;
  const next: [number, number][] = [];
  for (const [s, e] of intervals) {
    if (ce <= s + 1e-4 || cs >= e - 1e-4) {
      next.push([s, e]);
    } else {
      if (cs > s + 1e-4) next.push([s, cs]);
      if (ce < e - 1e-4) next.push([ce, e]);
    }
  }
  return next;
}

/**
 * Extracts crisp hard edges while stripping internal coplanar T-junction lines produced by CSG/BSP splits.
 */
export function buildCleanEdgesGeometry(
  geometry: THREE.BufferGeometry,
  thresholdAngleDeg = 18
): THREE.BufferGeometry {
  const pos = geometry.attributes.position;
  if (!pos) return new THREE.BufferGeometry();
  const idx = geometry.index;
  const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  if (triCount === 0 || triCount > 3500) {
    return new THREE.EdgesGeometry(geometry, thresholdAngleDeg);
  }

  interface TriEntry {
    a: THREE.Vector3;
    b: THREE.Vector3;
    c: THREE.Vector3;
    n: THREE.Vector3;
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  }

  const tris: TriEntry[] = [];
  for (let i = 0; i < triCount; i++) {
    const i0 = idx ? idx.getX(i * 3) : i * 3;
    const i1 = idx ? idx.getX(i * 3 + 1) : i * 3 + 1;
    const i2 = idx ? idx.getX(i * 3 + 2) : i * 3 + 2;
    const a = new THREE.Vector3().fromBufferAttribute(pos, i0);
    const b = new THREE.Vector3().fromBufferAttribute(pos, i1);
    const c = new THREE.Vector3().fromBufferAttribute(pos, i2);
    const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    if (n.lengthSq() < 1e-12) continue;
    n.normalize();
    tris.push({
      a,
      b,
      c,
      n,
      minX: Math.min(a.x, b.x, c.x) - 5e-4,
      minY: Math.min(a.y, b.y, c.y) - 5e-4,
      minZ: Math.min(a.z, b.z, c.z) - 5e-4,
      maxX: Math.max(a.x, b.x, c.x) + 5e-4,
      maxY: Math.max(a.y, b.y, c.y) + 5e-4,
      maxZ: Math.max(a.z, b.z, c.z) + 5e-4,
    });
  }

  tris.sort((p, q) => p.minX - q.minX);
  const cosT = Math.cos(THREE.MathUtils.degToRad(thresholdAngleDeg));
  const out: number[] = [];
  const seen = new Set<string>();
  const keyOf = (v: THREE.Vector3) =>
    `${Math.round(v.x * 1000)},${Math.round(v.y * 1000)},${Math.round(v.z * 1000)}`;

  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const triEdges: readonly [THREE.Vector3, THREE.Vector3][] = [
      [t.a, t.b],
      [t.b, t.c],
      [t.c, t.a],
    ];
    for (const [u, v] of triEdges) {
      if (u.distanceToSquared(v) < 1e-10) continue;
      const eMinX = Math.min(u.x, v.x);
      const eMaxX = Math.max(u.x, v.x);
      const eMinY = Math.min(u.y, v.y);
      const eMaxY = Math.max(u.y, v.y);
      const eMinZ = Math.min(u.z, v.z);
      const eMaxZ = Math.max(u.z, v.z);

      let intervals: [number, number][] = [[0, 1]];
      for (let j = 0; j < tris.length; j++) {
        if (j === i) continue;
        const nb = tris[j];
        if (nb.minX > eMaxX) break;
        if (
          nb.maxX < eMinX ||
          eMaxY < nb.minY ||
          eMinY > nb.maxY ||
          eMaxZ < nb.minZ ||
          eMinZ > nb.maxZ
        ) {
          continue;
        }
        if (t.n.dot(nb.n) <= cosT) continue;
        const cut = clipSegmentToTriangleInterval(u, v, nb.a, nb.b, nb.c, nb.n);
        if (cut) {
          intervals = subtractInterval(intervals, cut);
          if (intervals.length === 0) break;
        }
      }

      for (const [s, e] of intervals) {
        const p1 = new THREE.Vector3().lerpVectors(u, v, s);
        const p2 = new THREE.Vector3().lerpVectors(u, v, e);
        if (p1.distanceToSquared(p2) < 1e-8) continue;
        const k1 = keyOf(p1);
        const k2 = keyOf(p2);
        const ek = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
        if (seen.has(ek)) continue;
        seen.add(ek);
        out.push(p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
      }
    }
  }

  const edgeGeom = new THREE.BufferGeometry();
  edgeGeom.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  return edgeGeom;
}

/**
 * Finds the nearest hard edge on a geometry relative to a local hit point.
 */
export function findNearestHardEdge(
  geometry: THREE.BufferGeometry,
  localHitPoint: THREE.Vector3,
  worldMatrix: THREE.Matrix4
): { p1Local: THREE.Vector3; p2Local: THREE.Vector3; lengthWorld: number } | null {
  const edges = !geometry.index
    ? buildCleanEdgesGeometry(geometry, 15)
    : new THREE.EdgesGeometry(geometry, 15);
  const pos = edges.attributes.position;
  if (!pos || pos.count < 2) {
    edges.dispose();
    return null;
  }

  let bestDistSq = Infinity;
  const bestP1 = new THREE.Vector3();
  const bestP2 = new THREE.Vector3();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ap = new THREE.Vector3();
  const closest = new THREE.Vector3();

  for (let i = 0; i < pos.count; i += 2) {
    a.fromBufferAttribute(pos, i);
    b.fromBufferAttribute(pos, i + 1);
    ab.subVectors(b, a);
    const lenSq = ab.lengthSq();
    if (lenSq < 1e-8) continue;
    ap.subVectors(localHitPoint, a);
    const t = Math.max(0, Math.min(1, ap.dot(ab) / lenSq));
    closest.copy(a).addScaledVector(ab, t);
    const dSq = closest.distanceToSquared(localHitPoint);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestP1.copy(a);
      bestP2.copy(b);
    }
  }
  edges.dispose();

  if (!Number.isFinite(bestDistSq)) return null;
  const w1 = bestP1.clone().applyMatrix4(worldMatrix);
  const w2 = bestP2.clone().applyMatrix4(worldMatrix);
  return {
    p1Local: bestP1,
    p2Local: bestP2,
    lengthWorld: w1.distanceTo(w2),
  };
}

/**
 * Extracts world-space triangle info for single-triangle selection mode.
 */
export function extractTriangleDetail(
  geometry: THREE.BufferGeometry,
  faceIndex: number,
  worldMatrix: THREE.Matrix4
): {
  localVertices: [THREE.Vector3, THREE.Vector3, THREE.Vector3];
  worldVertices: [THREE.Vector3, THREE.Vector3, THREE.Vector3];
  area: number;
  normal: THREE.Vector3;
} | null {
  const pos = geometry.attributes.position;
  if (!pos) return null;
  const idx = geometry.index;
  const triCount = idx ? idx.count / 3 : pos.count / 3;
  if (faceIndex < 0 || faceIndex >= triCount) return null;

  const i0 = idx ? idx.getX(faceIndex * 3) : faceIndex * 3;
  const i1 = idx ? idx.getX(faceIndex * 3 + 1) : faceIndex * 3 + 1;
  const i2 = idx ? idx.getX(faceIndex * 3 + 2) : faceIndex * 3 + 2;

  const lv0 = new THREE.Vector3().fromBufferAttribute(pos, i0);
  const lv1 = new THREE.Vector3().fromBufferAttribute(pos, i1);
  const lv2 = new THREE.Vector3().fromBufferAttribute(pos, i2);

  const wv0 = lv0.clone().applyMatrix4(worldMatrix);
  const wv1 = lv1.clone().applyMatrix4(worldMatrix);
  const wv2 = lv2.clone().applyMatrix4(worldMatrix);

  const e1 = new THREE.Vector3().subVectors(wv1, wv0);
  const e2 = new THREE.Vector3().subVectors(wv2, wv0);
  const cross = new THREE.Vector3().crossVectors(e1, e2);
  const area = 0.5 * cross.length();
  const normal = cross.clone().normalize();

  return {
    localVertices: [lv0, lv1, lv2],
    worldVertices: [wv0, wv1, wv2],
    area,
    normal,
  };
}

/**
 * Applies SketchUp-style Push/Pull to a node (or converts a 2D closed sketch into a 3D extrude).
 */
export function applyPushPullToNode(
  node: SceneNode,
  localNormal: THREE.Vector3,
  delta: number
): SceneNode {
  // 1. Convert closed 2D sketch to 3D extrude
  if (node.kind === 'sketch' && node.closed && node.sketchPoints && node.sketchPoints.length >= 3) {
    const depth = Math.max(0.05, Math.abs(delta));
    const plane = node.sketchPlane ?? 'XZ';
    const nextPos: [number, number, number] = [...node.position];
    if (delta < 0) {
      const axisVec =
        plane === 'YZ'
          ? new THREE.Vector3(-depth, 0, 0)
          : plane === 'XY'
            ? new THREE.Vector3(0, 0, -depth)
            : new THREE.Vector3(0, -depth, 0);
      axisVec.applyEuler(new THREE.Euler(node.rotation[0], node.rotation[1], node.rotation[2]));
      nextPos[0] += axisVec.x;
      nextPos[1] += axisVec.y;
      nextPos[2] += axisVec.z;
    }
    return {
      ...node,
      kind: 'extrude',
      sketchPlane: plane,
      position: nextPos,
      polygonPoints: node.sketchPoints.map(([x, y]) => [x, y]),
      extrudeDepth: depth,
      bevel: false,
      roughness: 0.45,
      metalness: 0.2,
    };
  }

  // 2. Parametric box: adjust dimension along normal axis & shift position by delta/2
  if (node.kind === 'primitive' && (node.shape === 'box' || !node.shape)) {
    const p = { ...(node.params ?? {}) };
    const w = p.width ?? 1;
    const h = p.height ?? 1;
    const d = p.depth ?? 1;
    const ax = Math.abs(localNormal.x);
    const ay = Math.abs(localNormal.y);
    const az = Math.abs(localNormal.z);

    const nextPos: [number, number, number] = [...node.position];
    const localShift = localNormal.clone().multiplyScalar(delta * 0.5);
    const euler = new THREE.Euler(node.rotation[0], node.rotation[1], node.rotation[2]);
    localShift.applyEuler(euler);

    if (ax >= ay && ax >= az) {
      const nextW = Math.max(0.04, w + delta);
      const actualDelta = nextW - w;
      const shift = localNormal.clone().multiplyScalar(actualDelta * 0.5).applyEuler(euler);
      p.width = nextW;
      nextPos[0] += shift.x; nextPos[1] += shift.y; nextPos[2] += shift.z;
    } else if (ay >= ax && ay >= az) {
      const nextH = Math.max(0.04, h + delta);
      const actualDelta = nextH - h;
      const shift = localNormal.clone().multiplyScalar(actualDelta * 0.5).applyEuler(euler);
      p.height = nextH;
      nextPos[0] += shift.x; nextPos[1] += shift.y; nextPos[2] += shift.z;
    } else {
      const nextD = Math.max(0.04, d + delta);
      const actualDelta = nextD - d;
      const shift = localNormal.clone().multiplyScalar(actualDelta * 0.5).applyEuler(euler);
      p.depth = nextD;
      nextPos[0] += shift.x; nextPos[1] += shift.y; nextPos[2] += shift.z;
    }
    return { ...node, params: p, position: nextPos };
  }

  // 3. Cylinder / Prism top/bottom face push-pull
  if (node.kind === 'primitive' && (node.shape === 'cylinder' || node.shape === 'prism')) {
    const p = { ...(node.params ?? {}) };
    const h = p.height ?? 1;
    if (Math.abs(localNormal.y) > 0.7) {
      const nextH = Math.max(0.04, h + delta);
      const actualDelta = nextH - h;
      const euler = new THREE.Euler(node.rotation[0], node.rotation[1], node.rotation[2]);
      const shift = localNormal.clone().multiplyScalar(actualDelta * 0.5).applyEuler(euler);
      p.height = nextH;
      return {
        ...node,
        params: p,
        position: [node.position[0] + shift.x, node.position[1] + shift.y, node.position[2] + shift.z],
      };
    } else {
      const r = p.radiusTop ?? 0.4;
      const nextR = Math.max(0.03, r + delta * 0.5);
      p.radiusTop = nextR;
      p.radiusBottom = nextR;
      return { ...node, params: p };
    }
  }

  // 4. Extrude cap face push/pull (aligned to sketchPlane extrusion axis)
  if (node.kind === 'extrude') {
    const plane = node.sketchPlane ?? 'XZ';
    const normalComponent =
      plane === 'YZ' ? localNormal.x : plane === 'XY' ? localNormal.z : localNormal.y;
    if (Math.abs(normalComponent) > 0.7) {
      const curr = node.extrudeDepth ?? 0.5;
      const nextD = Math.max(0, curr + delta);
      if (normalComponent > 0) {
        return { ...node, extrudeDepth: nextD };
      } else {
        const actual = nextD - curr;
        const axisVec =
          plane === 'YZ'
            ? new THREE.Vector3(-actual, 0, 0)
            : plane === 'XY'
              ? new THREE.Vector3(0, 0, -actual)
              : new THREE.Vector3(0, -actual, 0);
        axisVec.applyEuler(new THREE.Euler(node.rotation[0], node.rotation[1], node.rotation[2]));
        return {
          ...node,
          extrudeDepth: nextD,
          position: [
            node.position[0] + axisVec.x,
            node.position[1] + axisVec.y,
            node.position[2] + axisVec.z,
          ],
        };
      }
    }
  }

  // 5. Fallback: convert to non-indexed custom_mesh and offset matching coplanar face vertices!
  const geom = buildNodeGeometry(node);
  const nonIndexed = geom.index ? geom.toNonIndexed() : geom;
  const posAttr = nonIndexed.attributes.position;
  if (!posAttr) {
    geom.dispose();
    return node;
  }

  const arr = Array.from(posAttr.array as Float32Array);
  const targetPlaneD = localNormal.dot(new THREE.Vector3()); // fallback shift vertices facing normal
  void targetPlaneD;

  // Find vertices belonging to triangles with matching normal
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const n = new THREE.Vector3();

  // Pick max projection along localNormal to move only the outermost matching face
  let maxProj = -Infinity;
  for (let i = 0; i < arr.length; i += 9) {
    v0.set(arr[i], arr[i + 1], arr[i + 2]);
    v1.set(arr[i + 3], arr[i + 4], arr[i + 5]);
    v2.set(arr[i + 6], arr[i + 7], arr[i + 8]);
    e1.subVectors(v1, v0);
    e2.subVectors(v2, v0);
    n.crossVectors(e1, e2).normalize();
    if (n.dot(localNormal) > 0.95) {
      maxProj = Math.max(maxProj, v0.dot(localNormal));
    }
  }

  const shifted = new Set<string>();
  const keyOf = (x: number, y: number, z: number) => `${x.toFixed(4)}_${y.toFixed(4)}_${z.toFixed(4)}`;
  for (let i = 0; i < arr.length; i += 9) {
    v0.set(arr[i], arr[i + 1], arr[i + 2]);
    v1.set(arr[i + 3], arr[i + 4], arr[i + 5]);
    v2.set(arr[i + 6], arr[i + 7], arr[i + 8]);
    e1.subVectors(v1, v0);
    e2.subVectors(v2, v0);
    n.crossVectors(e1, e2).normalize();
    if (n.dot(localNormal) > 0.95 && Math.abs(v0.dot(localNormal) - maxProj) < 0.02) {
      shifted.add(keyOf(v0.x, v0.y, v0.z));
      shifted.add(keyOf(v1.x, v1.y, v1.z));
      shifted.add(keyOf(v2.x, v2.y, v2.z));
    }
  }

  for (let i = 0; i < arr.length; i += 3) {
    if (shifted.has(keyOf(arr[i], arr[i + 1], arr[i + 2]))) {
      arr[i] += localNormal.x * delta;
      arr[i + 1] += localNormal.y * delta;
      arr[i + 2] += localNormal.z * delta;
    }
  }

  geom.dispose();
  if (nonIndexed !== geom) nonIndexed.dispose();

  return {
    ...node,
    kind: 'custom_mesh',
    positions: arr,
    indices: undefined,
  };
}

/**
 * Converts an AI response into editable SceneNode[] (including parent group for 3D assemblies).
 */
export function convertAIResponseToNodes(aiData: AICadResponse, activeLayerId: string): {
  nodes: SceneNode[];
  rootId: string | null;
} {
  const newNodes: SceneNode[] = [];
  let rootId: string | null = null;

  if (aiData.mode === '3d_assembly' && aiData.parts && aiData.parts.length > 0) {
    const groupId = uid('asm');
    rootId = groupId;
    newNodes.push({
      id: groupId,
      name: aiData.assemblyName || 'AI 生成装配体',
      kind: 'group',
      parentId: null,
      layerId: activeLayerId,
      visible: true,
      locked: false,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: '#06B6D4',
      roughness: 0.4,
      metalness: 0.3,
    });

    aiData.parts.forEach((part, idx) => {
      const partId = uid('part');
      const baseCommon = {
        id: partId,
        name: part.name || `部件 ${idx + 1}`,
        parentId: groupId,
        layerId: activeLayerId,
        visible: true,
        locked: false,
        position: [part.position?.[0] ?? 0, part.position?.[1] ?? 0, part.position?.[2] ?? 0] as [number, number, number],
        rotation: [part.rotation?.[0] ?? 0, part.rotation?.[1] ?? 0, part.rotation?.[2] ?? 0] as [number, number, number],
        scale: [part.scale?.[0] ?? 1, part.scale?.[1] ?? 1, part.scale?.[2] ?? 1] as [number, number, number],
        color: part.color || '#94A3B8',
        roughness: typeof part.roughness === 'number' ? part.roughness : 0.45,
        metalness: typeof part.metalness === 'number' ? part.metalness : 0.35,
        explodeOffset: part.explodeOffset
          ? ([part.explodeOffset[0] ?? 0, part.explodeOffset[1] ?? 0, part.explodeOffset[2] ?? 0] as [number, number, number])
          : ([0, 0.35 * ((idx % 3) + 1), 0] as [number, number, number]),
      };

      if (part.shape === 'extrude' && part.polygonPoints && part.polygonPoints.length >= 3) {
        newNodes.push({
          ...baseCommon,
          kind: 'extrude',
          polygonPoints: part.polygonPoints.map((pt) => [pt[0] ?? 0, pt[1] ?? 0]),
          extrudeDepth: Math.max(0.02, part.depth ?? part.height ?? 0.2),
          bevel: false,
        });
      } else if (part.shape === 'lathe' && part.polygonPoints && part.polygonPoints.length >= 2) {
        newNodes.push({
          ...baseCommon,
          kind: 'lathe',
          lathePoints: part.polygonPoints.map((pt) => [pt[0] ?? 0.2, pt[1] ?? 0]),
          params: { radialSegments: part.radialSegments ?? 28 },
        });
      } else if (part.shape === 'tube' && part.curvePoints && part.curvePoints.length >= 2) {
        newNodes.push({
          ...baseCommon,
          kind: 'tube',
          curvePoints: part.curvePoints.map((pt) => [pt[0] ?? 0, pt[1] ?? 0, pt[2] ?? 0]),
          tubeRadius: part.tubeRadius ?? 0.05,
        });
      } else {
        const shape = (['box', 'cylinder', 'cone', 'sphere', 'torus'].includes(part.shape)
          ? part.shape
          : 'box') as SceneNode['shape'];
        newNodes.push({
          ...baseCommon,
          kind: 'primitive',
          shape,
          params: {
            width: part.width ?? 0.6,
            height: part.height ?? 0.6,
            depth: part.depth ?? 0.6,
            radiusTop: part.radiusTop ?? 0.3,
            radiusBottom: part.radiusBottom ?? part.radiusTop ?? 0.3,
            radialSegments: part.radialSegments ?? 28,
            tubeRadius: part.tubeRadius ?? 0.08,
          },
        });
      }
    });
  }

  if (aiData.sketches && aiData.sketches.length > 0) {
    aiData.sketches.forEach((sk, idx) => {
      const skId = uid('sk');
      if (!rootId) rootId = skId;
      newNodes.push({
        id: skId,
        name: sk.name || `AI 草图 ${idx + 1}`,
        kind: 'sketch',
        parentId: null,
        layerId: activeLayerId,
        visible: true,
        locked: false,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        color: sk.color || '#22D3EE',
        roughness: 0.5,
        metalness: 0.1,
        sketchType: sk.sketchType || 'polyline',
        sketchPlane: 'XZ',
        sketchPoints: (sk.points || []).map((pt) => [pt[0] ?? 0, pt[1] ?? 0]),
        closed: Boolean(sk.closed),
        extrudeDepth: sk.extrudeDepth ?? 0,
      });
    });
  }

  return { nodes: newNodes, rootId };
}

/**
 * Creates a clean empty CAD project with a single default layer and no preloaded geometry.
 */
export function createBlankProject(unit: UnitSystem = 'mm'): CADProject {
  return {
    id: uid('proj'),
    name: '未命名 2D/3D 工程',
    updatedAt: Date.now(),
    unit,
    layers: [{ id: 'layer_default', name: '01 默认图层', color: '#38BDF8', visible: true, locked: false }],
    nodes: [],
    measurements: [],
    guides: [],
  };
}

/**
 * Default precision CAD starter project with a multi-part mechanical lamp/arm assembly + 2D reference footprint.
 */
export function createStarterProject(): CADProject {
  const layers: Layer[] = [
    { id: 'layer_struct', name: '01 主结构部件', color: '#38BDF8', visible: true, locked: false },
    { id: 'layer_fastener', name: '02 精密连接件', color: '#F59E0B', visible: true, locked: false },
    { id: 'layer_sketch', name: '03 2D 工程草图', color: '#22D3EE', visible: true, locked: false },
  ];

  const asmId = 'asm_starter_bracket';

  const nodes: SceneNode[] = [
    {
      id: asmId,
      name: '精密悬臂支架装配体',
      kind: 'group',
      parentId: null,
      layerId: 'layer_struct',
      visible: true,
      locked: false,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: '#38BDF8',
      roughness: 0.35,
      metalness: 0.7,
    },
    {
      id: 'part_base_plate',
      name: '底座基板',
      kind: 'extrude',
      parentId: asmId,
      layerId: 'layer_struct',
      visible: true,
      locked: false,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: '#475569',
      roughness: 0.42,
      metalness: 0.78,
      explodeOffset: [0, -0.3, 0],
      polygonPoints: [
        [-0.75, -0.5],
        [0.75, -0.5],
        [0.9, -0.35],
        [0.9, 0.35],
        [0.75, 0.5],
        [-0.75, 0.5],
        [-0.9, 0.35],
        [-0.9, -0.35],
      ],
      extrudeDepth: 0.14,
      bevel: true,
    },
    {
      id: 'part_column',
      name: '中心支撑立柱',
      kind: 'primitive',
      shape: 'cylinder',
      parentId: asmId,
      layerId: 'layer_struct',
      visible: true,
      locked: false,
      position: [-0.32, 0.69, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: '#94A3B8',
      roughness: 0.24,
      metalness: 0.88,
      explodeOffset: [-0.35, 0.35, 0],
      params: { radiusTop: 0.16, radiusBottom: 0.2, height: 1.1, radialSegments: 32 },
    },
    {
      id: 'part_collar',
      name: '锁紧法兰环',
      kind: 'primitive',
      shape: 'torus',
      parentId: asmId,
      layerId: 'layer_fastener',
      visible: true,
      locked: false,
      position: [-0.32, 0.22, 0],
      rotation: [Math.PI / 2, 0, 0],
      scale: [1, 1, 1],
      color: '#F59E0B',
      roughness: 0.28,
      metalness: 0.85,
      explodeOffset: [-0.35, 0.05, 0.45],
      params: { radiusTop: 0.23, tubeRadius: 0.045, radialSegments: 32 },
    },
    {
      id: 'part_arm_beam',
      name: '悬臂横梁',
      kind: 'primitive',
      shape: 'box',
      parentId: asmId,
      layerId: 'layer_struct',
      visible: true,
      locked: false,
      position: [0.22, 1.24, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: '#0EA5E9',
      roughness: 0.35,
      metalness: 0.65,
      explodeOffset: [0.3, 0.75, 0],
      params: { width: 1.45, height: 0.16, depth: 0.28 },
    },
    {
      id: 'part_head_housing',
      name: '光学测试探头罩',
      kind: 'primitive',
      shape: 'prism',
      parentId: asmId,
      layerId: 'layer_struct',
      visible: true,
      locked: false,
      position: [0.78, 0.98, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: '#1E293B',
      roughness: 0.52,
      metalness: 0.4,
      explodeOffset: [0.75, 0.4, 0],
      params: { radiusTop: 0.22, radiusBottom: 0.28, height: 0.36, sides: 6 },
    },
    {
      id: 'part_pivot_pin',
      name: '定位销轴',
      kind: 'primitive',
      shape: 'cylinder',
      parentId: asmId,
      layerId: 'layer_fastener',
      visible: true,
      locked: false,
      position: [-0.32, 1.24, 0],
      rotation: [Math.PI / 2, 0, 0],
      scale: [1, 1, 1],
      color: '#F59E0B',
      roughness: 0.2,
      metalness: 0.92,
      explodeOffset: [-0.32, 0.75, 0.65],
      params: { radiusTop: 0.06, radiusBottom: 0.06, height: 0.42, radialSegments: 24 },
    },
    {
      id: 'sketch_footprint',
      name: '安装基座参考框 (2D)',
      kind: 'sketch',
      sketchType: 'rect',
      sketchPlane: 'XZ',
      parentId: null,
      layerId: 'layer_sketch',
      visible: true,
      locked: false,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: '#22D3EE',
      roughness: 0.5,
      metalness: 0.1,
      closed: true,
      sketchPoints: [
        [-1.2, -0.8],
        [1.2, -0.8],
        [1.2, 0.8],
        [-1.2, 0.8],
      ],
    },
  ];

  return {
    id: 'proj_starter_default',
    name: '精密悬臂支架工程',
    updatedAt: Date.now(),
    unit: 'mm',
    layers,
    nodes,
    measurements: [
      {
        id: 'meas_starter_1',
        p1: [-0.9, 0.01, 0.5],
        p2: [0.9, 0.01, 0.5],
        type: 'distance',
        distanceMeters: 1.8,
      },
    ],
    guides: [],
  };
}
