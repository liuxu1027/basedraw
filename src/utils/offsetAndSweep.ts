import * as THREE from 'three';
import { SceneNode, SketchPlane } from '../types/cad';
import { buildSketchOutlinePoints, getSurfaceTangentBasis, uid } from './cadGeometry';
import { getNodeWorldMatrix } from './csg';

export interface OffsetResult2D {
  valid: boolean;
  points: [number, number][];
  reason?: string;
}

export interface CoplanarFaceLoop {
  origin: THREE.Vector3;
  u: THREE.Vector3;
  v: THREE.Vector3;
  normal: THREE.Vector3;
  loop2D: [number, number][];
}

export interface FollowMeMeshResult {
  positions: number[];
  indices?: number[];
  center: [number, number, number];
}

export interface FollowMeOptions {
  autoAlign?: boolean;
  smoothNormals?: boolean;
  explodeFactor?: number;
}

function signedArea2D(pts: [number, number][]): number {
  let sum = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % n];
    sum += x0 * y1 - x1 * y0;
  }
  return sum * 0.5;
}

function dedupeSequential2D(pts: [number, number][], closed: boolean, eps = 1e-5): [number, number][] {
  const out: [number, number][] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > eps) {
      out.push([p[0], p[1]]);
    }
  }
  if (closed && out.length > 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= eps) {
      out.pop();
    }
  }
  return out;
}

function lineIntersect2D(
  p1: [number, number],
  d1: [number, number],
  p2: [number, number],
  d2: [number, number]
): [number, number] | null {
  const det = d1[0] * d2[1] - d1[1] * d2[0];
  if (Math.abs(det) < 1e-7) return null;
  const rx = p2[0] - p1[0];
  const ry = p2[1] - p1[1];
  const t = (rx * d2[1] - ry * d2[0]) / det;
  return [p1[0] + d1[0] * t, p1[1] + d1[1] * t];
}

function clampMiter(
  original: [number, number],
  candidate: [number, number],
  maxLen: number
): [number, number] {
  const dx = candidate[0] - original[0];
  const dy = candidate[1] - original[1];
  const len = Math.hypot(dx, dy);
  if (len <= maxLen || len < 1e-9) return candidate;
  const s = maxLen / len;
  return [original[0] + dx * s, original[1] + dy * s];
}

function pointInPolygon2D(pt: [number, number], poly: [number, number][]): boolean {
  const [px, py] = pt;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distPointToSegment2D(
  p: [number, number],
  a: [number, number],
  b: [number, number]
): { dist: number; crossSign: number } {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const lenSq = abx * abx + aby * aby;
  let t = 0;
  if (lenSq > 1e-12) {
    t = Math.max(0, Math.min(1, ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / lenSq));
  }
  const cx = a[0] + abx * t;
  const cy = a[1] + aby * t;
  const dist = Math.hypot(p[0] - cx, p[1] - cy);
  const cross = abx * (p[1] - a[1]) - aby * (p[0] - a[0]);
  return { dist, crossSign: cross >= 0 ? 1 : -1 };
}

/**
 * Signed distance from a 2D cursor point to a sketch outline.
 * Closed shapes: positive = outward, negative = inward.
 * Open paths: positive = left side of segment direction, negative = right side.
 */
export function computeSignedOffsetDistance2D(
  pts: [number, number][],
  cursor: [number, number],
  closed: boolean
): number {
  const clean = dedupeSequential2D(pts, closed);
  if (clean.length < 2) return 0;
  const segCount = closed ? clean.length : clean.length - 1;
  let bestDist = Infinity;
  let bestSign = 1;
  for (let i = 0; i < segCount; i++) {
    const a = clean[i];
    const b = clean[(i + 1) % clean.length];
    const r = distPointToSegment2D(cursor, a, b);
    if (r.dist < bestDist) {
      bestDist = r.dist;
      bestSign = r.crossSign;
    }
  }
  if (!Number.isFinite(bestDist)) return 0;
  if (closed && clean.length >= 3) {
    return pointInPolygon2D(cursor, clean) ? -bestDist : bestDist;
  }
  return bestDist * bestSign;
}

/**
 * Analytic miter-clamped 2D offset for closed polygons, exact radial offset for circles,
 * and parallel miter offset for open lines/polylines.
 */
export function offsetPolygon2D(
  rawPts: [number, number][],
  distance: number,
  closed: boolean,
  isCircle = false
): OffsetResult2D {
  const pts = dedupeSequential2D(rawPts, closed);
  if (closed && pts.length < 3) {
    return { valid: false, points: [], reason: '闭合轮廓至少需要 3 个顶点' };
  }
  if (!closed && pts.length < 2) {
    return { valid: false, points: [], reason: '开放轮廓至少需要 2 个顶点' };
  }
  if (Math.abs(distance) < 1e-6) {
    return { valid: true, points: pts.map((p) => [p[0], p[1]]) };
  }

  // Exact radial scaling for circular sketches
  if (closed && isCircle && pts.length >= 8) {
    let cx = 0;
    let cy = 0;
    for (const [x, y] of pts) {
      cx += x;
      cy += y;
    }
    cx /= pts.length;
    cy /= pts.length;
    let avgR = 0;
    for (const [x, y] of pts) {
      avgR += Math.hypot(x - cx, y - cy);
    }
    avgR /= pts.length;
    const nextR = avgR + distance;
    if (nextR < 0.002) {
      return { valid: false, points: [], reason: '内缩距离超过圆半径' };
    }
    const scale = nextR / Math.max(avgR, 1e-6);
    const out: [number, number][] = pts.map(([x, y]) => [
      cx + (x - cx) * scale,
      cy + (y - cy) * scale,
    ]);
    return { valid: true, points: out };
  }

  const miterLimit = Math.max(Math.abs(distance) * 4, Math.abs(distance) + 0.05);

  if (!closed) {
    const segCount = pts.length - 1;
    const dirs: [number, number][] = [];
    const normals: [number, number][] = [];
    const shiftedStarts: [number, number][] = [];
    for (let i = 0; i < segCount; i++) {
      const dx = pts[i + 1][0] - pts[i][0];
      const dy = pts[i + 1][1] - pts[i][1];
      const len = Math.max(1e-8, Math.hypot(dx, dy));
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      dirs.push([ux, uy]);
      normals.push([nx, ny]);
      shiftedStarts.push([pts[i][0] + nx * distance, pts[i][1] + ny * distance]);
    }
    const out: [number, number][] = [];
    out.push([shiftedStarts[0][0], shiftedStarts[0][1]]);
    for (let i = 1; i < segCount; i++) {
      const inter = lineIntersect2D(
        shiftedStarts[i - 1],
        dirs[i - 1],
        shiftedStarts[i],
        dirs[i]
      );
      if (inter) {
        out.push(clampMiter(pts[i], inter, miterLimit));
      } else {
        out.push([
          pts[i][0] + (normals[i - 1][0] + normals[i][0]) * 0.5 * distance,
          pts[i][1] + (normals[i - 1][1] + normals[i][1]) * 0.5 * distance,
        ]);
      }
    }
    const last = segCount - 1;
    out.push([
      pts[pts.length - 1][0] + normals[last][0] * distance,
      pts[pts.length - 1][1] + normals[last][1] * distance,
    ]);
    return { valid: true, points: out };
  }

  // Closed polygon offset
  const origArea = signedArea2D(pts);
  if (Math.abs(origArea) < 1e-8) {
    return { valid: false, points: [], reason: '轮廓面积过小，无法偏移' };
  }
  const isCCW = origArea > 0;
  const n = pts.length;
  const dirs: [number, number][] = [];
  const normals: [number, number][] = [];
  const shiftedStarts: [number, number][] = [];
  const origEdges: [number, number][] = [];

  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    origEdges.push([dx, dy]);
    const len = Math.max(1e-8, Math.hypot(dx, dy));
    const ux = dx / len;
    const uy = dy / len;
    // Outward normal: CCW -> (uy, -ux), CW -> (-uy, ux)
    const nx = isCCW ? uy : -uy;
    const ny = isCCW ? -ux : ux;
    dirs.push([ux, uy]);
    normals.push([nx, ny]);
    shiftedStarts.push([a[0] + nx * distance, a[1] + ny * distance]);
  }

  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const prev = (i - 1 + n) % n;
    const inter = lineIntersect2D(shiftedStarts[prev], dirs[prev], shiftedStarts[i], dirs[i]);
    if (inter) {
      out.push(clampMiter(pts[i], inter, miterLimit));
    } else {
      const mx = (normals[prev][0] + normals[i][0]) * 0.5;
      const my = (normals[prev][1] + normals[i][1]) * 0.5;
      const mLen = Math.hypot(mx, my) || 1;
      out.push([pts[i][0] + (mx / mLen) * distance, pts[i][1] + (my / mLen) * distance]);
    }
  }

  const nextArea = signedArea2D(out);
  if (Math.sign(nextArea) !== Math.sign(origArea) || Math.abs(nextArea) < 1e-6) {
    return { valid: false, points: out, reason: '偏移距离过大，轮廓已反转或折叠' };
  }

  // Guard against edge reversal on inward offsets (catches thin rectangles collapsing)
  if (distance < 0) {
    for (let i = 0; i < n; i++) {
      const [ox, oy] = origEdges[i];
      const oLen = Math.hypot(ox, oy);
      if (oLen < 1e-4) continue;
      const a = out[i];
      const b = out[(i + 1) % n];
      const nx = b[0] - a[0];
      const ny = b[1] - a[1];
      const dot = nx * ox + ny * oy;
      if (dot <= 1e-7 * oLen) {
        return { valid: false, points: out, reason: '内缩距离超过轮廓边界' };
      }
    }
  }

  return { valid: true, points: out };
}

/**
 * Extracts the outer boundary polygon loop from coplanar face triangles (local or world space).
 */
export function extractCoplanarBoundaryLoop(
  trianglePositions: Float32Array,
  normal: THREE.Vector3
): CoplanarFaceLoop | null {
  if (trianglePositions.length < 9) return null;
  const nVec = normal.clone().normalize();
  if (nVec.lengthSq() < 0.01) return null;

  const keyOf = (v: THREE.Vector3) =>
    `${Math.round(v.x * 2000)},${Math.round(v.y * 2000)},${Math.round(v.z * 2000)}`;

  const vertMap = new Map<string, THREE.Vector3>();
  const edgeCounts = new Map<string, { a: string; b: string; count: number }>();

  const triCount = Math.floor(trianglePositions.length / 9);
  for (let i = 0; i < triCount; i++) {
    const off = i * 9;
    const va = new THREE.Vector3(trianglePositions[off], trianglePositions[off + 1], trianglePositions[off + 2]);
    const vb = new THREE.Vector3(trianglePositions[off + 3], trianglePositions[off + 4], trianglePositions[off + 5]);
    const vc = new THREE.Vector3(trianglePositions[off + 6], trianglePositions[off + 7], trianglePositions[off + 8]);
    const verts = [va, vb, vc];
    const keys = verts.map((v) => {
      const k = keyOf(v);
      if (!vertMap.has(k)) vertMap.set(k, v);
      return k;
    });
    for (let e = 0; e < 3; e++) {
      const k0 = keys[e];
      const k1 = keys[(e + 1) % 3];
      if (k0 === k1) continue;
      const eKey = k0 < k1 ? `${k0}|${k1}` : `${k1}|${k0}`;
      const existing = edgeCounts.get(eKey);
      if (existing) {
        existing.count += 1;
      } else {
        edgeCounts.set(eKey, { a: k0, b: k1, count: 1 });
      }
    }
  }

  const adj = new Map<string, string[]>();
  const addAdj = (from: string, to: string) => {
    const list = adj.get(from);
    if (list) list.push(to);
    else adj.set(from, [to]);
  };

  let boundaryEdgeCount = 0;
  for (const entry of edgeCounts.values()) {
    if (entry.count === 1) {
      boundaryEdgeCount += 1;
      addAdj(entry.a, entry.b);
      addAdj(entry.b, entry.a);
    }
  }
  if (boundaryEdgeCount < 3) return null;

  const visitedEdges = new Set<string>();
  const undirKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  let bestLoop: THREE.Vector3[] = [];
  let bestPerimeter = 0;

  for (const startKey of adj.keys()) {
    const nbrs = adj.get(startKey) ?? [];
    for (const firstNext of nbrs) {
      const firstEK = undirKey(startKey, firstNext);
      if (visitedEdges.has(firstEK)) continue;

      const loopKeys: string[] = [startKey];
      visitedEdges.add(firstEK);
      let prev = startKey;
      let curr = firstNext;
      let guard = 0;

      while (curr !== startKey && guard < boundaryEdgeCount + 4) {
        guard += 1;
        loopKeys.push(curr);
        const candidates = adj.get(curr) ?? [];
        const next = candidates.find(
          (c) => c !== prev && !visitedEdges.has(undirKey(curr, c))
        );
        if (!next) break;
        visitedEdges.add(undirKey(curr, next));
        prev = curr;
        curr = next;
      }

      if (loopKeys.length >= 3) {
        const pts3D = loopKeys.map((k) => vertMap.get(k)!);
        let perim = 0;
        for (let i = 0; i < pts3D.length; i++) {
          perim += pts3D[i].distanceTo(pts3D[(i + 1) % pts3D.length]);
        }
        if (perim > bestPerimeter) {
          bestPerimeter = perim;
          bestLoop = pts3D;
        }
      }
    }
  }

  if (bestLoop.length < 3) return null;

  const origin = new THREE.Vector3();
  for (const p of bestLoop) origin.add(p);
  origin.divideScalar(bestLoop.length);

  const { u, v, n } = getSurfaceTangentBasis([nVec.x, nVec.y, nVec.z]);
  const raw2D: [number, number][] = bestLoop.map((p) => {
    const rel = p.clone().sub(origin);
    return [rel.dot(u), rel.dot(v)];
  });

  // Remove collinear intermediate vertices created by face triangulation
  const simplified: [number, number][] = [];
  const len = raw2D.length;
  for (let i = 0; i < len; i++) {
    const prev = raw2D[(i - 1 + len) % len];
    const curr = raw2D[i];
    const next = raw2D[(i + 1) % len];
    const d1x = curr[0] - prev[0];
    const d1y = curr[1] - prev[1];
    const d2x = next[0] - curr[0];
    const d2y = next[1] - curr[1];
    const l1 = Math.hypot(d1x, d1y);
    const l2 = Math.hypot(d2x, d2y);
    if (l1 < 1e-5 || l2 < 1e-5) continue;
    const cross = Math.abs(d1x * d2y - d1y * d2x) / (l1 * l2);
    const dot = (d1x * d2x + d1y * d2y) / (l1 * l2);
    if (cross < 0.01 && dot > 0.99) continue;
    simplified.push(curr);
  }

  if (simplified.length < 3) return null;
  return { origin, u, v, normal: n, loop2D: simplified };
}

export function loop2DToWorld3D(
  loop2D: [number, number][],
  origin: THREE.Vector3,
  u: THREE.Vector3,
  v: THREE.Vector3,
  normal: THREE.Vector3,
  lift = 0.003
): [number, number, number][] {
  return loop2D.map(([x, y]) => {
    const p = origin
      .clone()
      .addScaledVector(u, x)
      .addScaledVector(v, y)
      .addScaledVector(normal, lift);
    return [p.x, p.y, p.z];
  });
}

/**
 * Generates an offset SceneNode from an existing 2D or 3D planar sketch node.
 */
export function buildOffsetSketchNode(
  source: SceneNode,
  distance: number,
  activeLayerId: string
): { node: SceneNode | null; reason?: string } {
  if (source.kind !== 'sketch') {
    return { node: null, reason: '请选择草图轮廓或 3D 表面执行偏移' };
  }
  const closed = Boolean(source.closed);
  const isCircle = source.sketchType === 'circle';

  if (source.sketchPoints3D && source.sketchPoints3D.length >= 2) {
    const pts3D = source.sketchPoints3D.map((p) => new THREE.Vector3(...p));
    const origin = pts3D[0].clone();
    const { u, v, n } = getSurfaceTangentBasis(source.surfaceNormal ?? [0, 1, 0]);
    const local2D: [number, number][] = pts3D.map((p) => {
      const rel = p.clone().sub(origin);
      return [rel.dot(u), rel.dot(v)];
    });
    const res = offsetPolygon2D(local2D, distance, closed, isCircle);
    if (!res.valid || res.points.length < (closed ? 3 : 2)) {
      return { node: null, reason: res.reason ?? '偏移失败' };
    }
    const worldPts = loop2DToWorld3D(res.points, origin, u, v, n, 0.002);
    return {
      node: {
        id: uid('sk_off'),
        name: `${source.name} (偏移)`,
        kind: 'sketch',
        sketchType: closed ? (isCircle ? 'circle' : 'polygon') : 'polyline',
        sketchPlane: source.sketchPlane ?? 'XZ',
        parentId: source.parentId,
        layerId: activeLayerId,
        visible: true,
        locked: false,
        position: [...source.position],
        rotation: [...source.rotation],
        scale: [...source.scale],
        color: '#22D3EE',
        roughness: 0.45,
        metalness: 0.1,
        sketchPoints3D: worldPts,
        surfaceNormal: [n.x, n.y, n.z],
        closed,
      },
    };
  }

  const pts2D = source.sketchPoints ?? [];
  const res = offsetPolygon2D(pts2D, distance, closed, isCircle);
  if (!res.valid || res.points.length < (closed ? 3 : 2)) {
    return { node: null, reason: res.reason ?? '偏移失败' };
  }

  return {
    node: {
      id: uid('sk_off'),
      name: `${source.name} (偏移)`,
      kind: 'sketch',
      sketchType: source.sketchType ?? (closed ? 'polygon' : 'polyline'),
      sketchPlane: (source.sketchPlane ?? 'XZ') as SketchPlane,
      parentId: source.parentId,
      layerId: activeLayerId,
      visible: true,
      locked: false,
      position: [...source.position],
      rotation: [...source.rotation],
      scale: [...source.scale],
      color: '#22D3EE',
      roughness: 0.45,
      metalness: 0.1,
      sketchPoints: res.points,
      sketchAngleDeg: source.sketchAngleDeg ?? 0,
      closed,
    },
  };
}

export function isValidFollowMeProfile(node: SceneNode): boolean {
  if (node.kind !== 'sketch' || !node.closed) return false;
  if (node.sketchPoints && node.sketchPoints.length >= 3) return true;
  if (node.sketchPoints3D && node.sketchPoints3D.length >= 3) return true;
  return false;
}

export function isValidFollowMePath(node: SceneNode): boolean {
  if (node.kind !== 'sketch') return false;
  if (node.sketchPoints && node.sketchPoints.length >= 2) return true;
  if (node.sketchPoints3D && node.sketchPoints3D.length >= 2) return true;
  return false;
}

export function extractProfileLoop2D(node: SceneNode): [number, number][] | null {
  if (!isValidFollowMeProfile(node)) return null;
  let pts: [number, number][];
  if (node.sketchPoints && node.sketchPoints.length >= 3) {
    pts = node.sketchPoints.map(([x, y]) => [x * node.scale[0], y * node.scale[1]]);
  } else if (node.sketchPoints3D && node.sketchPoints3D.length >= 3) {
    const pts3 = node.sketchPoints3D.map((p) => new THREE.Vector3(...p));
    const origin = pts3[0];
    const { u, v } = getSurfaceTangentBasis(node.surfaceNormal ?? [0, 1, 0]);
    pts = pts3.map((p) => {
      const rel = p.clone().sub(origin);
      return [rel.dot(u), rel.dot(v)];
    });
  } else {
    return null;
  }

  const clean = dedupeSequential2D(pts, true);
  if (clean.length < 3) return null;

  // Center profile around its 2D bounding box center
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of clean) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const centered: [number, number][] = clean.map(([x, y]) => [x - cx, y - cy]);

  // Ensure CCW winding
  if (signedArea2D(centered) < 0) centered.reverse();
  return centered;
}

export function extractPathPoints3D(
  node: SceneNode,
  allNodes: SceneNode[],
  explodeFactor = 0
): { points: THREE.Vector3[]; closed: boolean } | null {
  if (!isValidFollowMePath(node)) return null;
  const rawLocal = buildSketchOutlinePoints(node);
  if (rawLocal.length < 2) return null;
  const worldMat = getNodeWorldMatrix(node, allNodes, explodeFactor);
  const worldPts = rawLocal.map((p) => p.clone().applyMatrix4(worldMat));

  // Deduplicate consecutive points
  const clean: THREE.Vector3[] = [];
  for (const p of worldPts) {
    const prev = clean[clean.length - 1];
    if (!prev || prev.distanceTo(p) > 1e-4) {
      clean.push(p);
    }
  }

  const closed = Boolean(node.closed);
  if (closed && clean.length >= 4 && clean[0].distanceTo(clean[clean.length - 1]) < 1e-3) {
    clean.pop();
  }
  if (closed && clean.length < 3) return null;
  if (!closed && clean.length < 2) return null;

  return { points: clean, closed };
}

function computeSignedMeshVolume(positions: number[]): number {
  let vol = 0;
  for (let i = 0; i + 8 < positions.length; i += 9) {
    const ax = positions[i];
    const ay = positions[i + 1];
    const az = positions[i + 2];
    const bx = positions[i + 3];
    const by = positions[i + 4];
    const bz = positions[i + 5];
    const cx = positions[i + 6];
    const cy = positions[i + 7];
    const cz = positions[i + 8];
    const crossX = by * cz - bz * cy;
    const crossY = bz * cx - bx * cz;
    const crossZ = bx * cy - by * cx;
    vol += (ax * crossX + ay * crossY + az * crossZ) / 6;
  }
  return vol;
}

/**
 * Builds a watertight Follow Me (sweep) mesh along a 2D/3D sketch path using
 * Rotation-Minimizing Frames (Parallel Transport) and exact corner plane miter intersections.
 */
export function buildFollowMeMesh(
  profileNode: SceneNode,
  pathNode: SceneNode,
  allNodes: SceneNode[],
  options: FollowMeOptions = {}
): FollowMeMeshResult | null {
  const { smoothNormals = false, explodeFactor = 0 } = options;
  const profile2D = extractProfileLoop2D(profileNode);
  const pathData = extractPathPoints3D(pathNode, allNodes, explodeFactor);
  if (!profile2D || !pathData) return null;

  const { points: pathPts, closed } = pathData;
  const N = pathPts.length;
  const M = profile2D.length;

  // Segment tangents
  const segCount = closed ? N : N - 1;
  const segTangents: THREE.Vector3[] = [];
  for (let i = 0; i < segCount; i++) {
    const t = pathPts[(i + 1) % N].clone().sub(pathPts[i]);
    const len = t.length();
    if (len < 1e-6) {
      segTangents.push(segTangents[segTangents.length - 1]?.clone() ?? new THREE.Vector3(1, 0, 0));
    } else {
      segTangents.push(t.divideScalar(len));
    }
  }

  // Build vertex frame tangents and miter plane normals
  const vTangents: THREE.Vector3[] = [];
  const miterNormals: THREE.Vector3[] = [];
  const incomingTangents: THREE.Vector3[] = [];
  const isCorner: boolean[] = [];

  for (let i = 0; i < N; i++) {
    if (!closed && i === 0) {
      const t = segTangents[0].clone();
      vTangents.push(t);
      miterNormals.push(t.clone());
      incomingTangents.push(t.clone());
      isCorner.push(false);
    } else if (!closed && i === N - 1) {
      const t = segTangents[segCount - 1].clone();
      vTangents.push(t);
      miterNormals.push(t.clone());
      incomingTangents.push(t.clone());
      isCorner.push(false);
    } else {
      const tIn = segTangents[(i - 1 + segCount) % segCount];
      const tOut = segTangents[i % segCount];
      const bisector = tIn.clone().add(tOut);
      if (bisector.lengthSq() < 1e-6) {
        vTangents.push(tIn.clone());
        miterNormals.push(tIn.clone());
        incomingTangents.push(tIn.clone());
        isCorner.push(false);
      } else {
        bisector.normalize();
        vTangents.push(bisector);
        miterNormals.push(bisector);
        incomingTangents.push(tIn.clone());
        isCorner.push(tIn.dot(tOut) < 0.999);
      }
    }
  }

  // Initialize parallel transport frame aligned upright with world Y when possible
  const upRef = new THREE.Vector3(0, 1, 0);
  const t0 = segTangents[0];
  let u0 = new THREE.Vector3().crossVectors(upRef, t0);
  if (u0.lengthSq() < 0.01) {
    u0 = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 0, 1), t0);
  }
  u0.normalize();
  const v0 = new THREE.Vector3().crossVectors(t0, u0).normalize();

  // Propagate frame along segments using minimal rotation quaternions
  const segFrames: { u: THREE.Vector3; v: THREE.Vector3; t: THREE.Vector3 }[] = [
    { u: u0.clone(), v: v0.clone(), t: t0.clone() },
  ];
  const q = new THREE.Quaternion();
  for (let i = 1; i < segCount; i++) {
    const prev = segFrames[i - 1];
    const nextT = segTangents[i];
    q.setFromUnitVectors(prev.t, nextT);
    const nextU = prev.u.clone().applyQuaternion(q);
    // Re-orthonormalize
    nextU.addScaledVector(nextT, -nextU.dot(nextT)).normalize();
    const nextV = new THREE.Vector3().crossVectors(nextT, nextU).normalize();
    segFrames.push({ u: nextU, v: nextV, t: nextT.clone() });
  }

  // Closed-loop twist correction so the seam welds cleanly with zero twist
  if (closed && segCount >= 3) {
    const last = segFrames[segCount - 1];
    q.setFromUnitVectors(last.t, t0);
    const wrappedU = last.u.clone().applyQuaternion(q);
    wrappedU.addScaledVector(t0, -wrappedU.dot(t0)).normalize();
    const sinA = new THREE.Vector3().crossVectors(wrappedU, u0).dot(t0);
    const cosA = wrappedU.dot(u0);
    const twistErr = Math.atan2(sinA, cosA);
    if (Math.abs(twistErr) > 1e-4) {
      const rot = new THREE.Quaternion();
      for (let i = 0; i < segCount; i++) {
        const ang = (twistErr * i) / segCount;
        rot.setFromAxisAngle(segFrames[i].t, ang);
        segFrames[i].u.applyQuaternion(rot).normalize();
        segFrames[i].v.copy(segFrames[i].t).cross(segFrames[i].u).normalize();
      }
    }
  }

  // Compute profile max radius for miter clamp safety
  let maxProfileR = 0.05;
  for (const [px, py] of profile2D) {
    maxProfileR = Math.max(maxProfileR, Math.hypot(px, py));
  }
  const maxMiterShift = maxProfileR * 3.5;

  // Build ring vertices using exact corner plane miter intersection
  const rings: THREE.Vector3[][] = [];
  for (let i = 0; i < N; i++) {
    const center = pathPts[i];
    const segIdx = closed ? (i - 1 + segCount) % segCount : Math.max(0, i - 1);
    const frame = segFrames[segIdx];
    const ring: THREE.Vector3[] = [];
    const nPlane = miterNormals[i];
    const tIn = incomingTangents[i];
    const denom = tIn.dot(nPlane);
    const doMiter = isCorner[i] && Math.abs(denom) > 0.25;

    for (let j = 0; j < M; j++) {
      const [px, py] = profile2D[j];
      const offset = frame.u.clone().multiplyScalar(px).addScaledVector(frame.v, py);
      if (doMiter) {
        let k = -offset.dot(nPlane) / denom;
        if (k > maxMiterShift) k = maxMiterShift;
        if (k < -maxMiterShift) k = -maxMiterShift;
        offset.addScaledVector(tIn, k);
      }
      ring.push(center.clone().add(offset));
    }
    rings.push(ring);
  }

  // Build vertex array and triangle indices
  const flatVerts: number[] = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < M; j++) {
      const p = rings[i][j];
      flatVerts.push(p.x, p.y, p.z);
    }
  }

  const triIndices: number[] = [];
  const ringSegs = closed ? N : N - 1;
  for (let i = 0; i < ringSegs; i++) {
    const iNext = (i + 1) % N;
    for (let j = 0; j < M; j++) {
      const jNext = (j + 1) % M;
      const a = i * M + j;
      const b = iNext * M + j;
      const c = iNext * M + jNext;
      const d = i * M + jNext;
      triIndices.push(a, c, b);
      triIndices.push(a, d, c);
    }
  }

  // End caps for open paths (makes solid watertight for CSG booleans & 3D printing export)
  if (!closed) {
    const contour = profile2D.map(([x, y]) => new THREE.Vector2(x, y));
    const capTris = THREE.ShapeUtils.triangulateShape(contour, []);
    const lastRingOff = (N - 1) * M;
    for (const [i0, i1, i2] of capTris) {
      // Start cap (reverse winding)
      triIndices.push(i0, i2, i1);
      // End cap (forward winding)
      triIndices.push(lastRingOff + i0, lastRingOff + i1, lastRingOff + i2);
    }
  }

  // Expand to non-indexed positions to check signed volume & optionally produce flat CAD facets
  const expanded: number[] = new Array(triIndices.length * 3);
  for (let t = 0; t < triIndices.length; t++) {
    const vi = triIndices[t] * 3;
    expanded[t * 3] = flatVerts[vi];
    expanded[t * 3 + 1] = flatVerts[vi + 1];
    expanded[t * 3 + 2] = flatVerts[vi + 2];
  }

  // Flip winding if signed volume is negative so outward normals always face out
  const vol = computeSignedMeshVolume(expanded);
  if (vol < 0) {
    for (let i = 0; i + 2 < triIndices.length; i += 3) {
      const tmp = triIndices[i + 1];
      triIndices[i + 1] = triIndices[i + 2];
      triIndices[i + 2] = tmp;
    }
    for (let i = 0; i + 8 < expanded.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const tmp = expanded[i + 3 + k];
        expanded[i + 3 + k] = expanded[i + 6 + k];
        expanded[i + 6 + k] = tmp;
      }
    }
  }

  // Center around bounding box center
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 2 < flatVerts.length; i += 3) {
    const x = flatVerts[i];
    const y = flatVerts[i + 1];
    const z = flatVerts[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  if (smoothNormals) {
    const centeredVerts = new Array<number>(flatVerts.length);
    for (let i = 0; i + 2 < flatVerts.length; i += 3) {
      centeredVerts[i] = flatVerts[i] - cx;
      centeredVerts[i + 1] = flatVerts[i + 1] - cy;
      centeredVerts[i + 2] = flatVerts[i + 2] - cz;
    }
    return {
      positions: centeredVerts,
      indices: triIndices,
      center: [cx, cy, cz],
    };
  }

  for (let i = 0; i + 2 < expanded.length; i += 3) {
    expanded[i] -= cx;
    expanded[i + 1] -= cy;
    expanded[i + 2] -= cz;
  }
  return {
    positions: expanded,
    center: [cx, cy, cz],
  };
}

export interface ExtendSegment3D {
  a: THREE.Vector3;
  b: THREE.Vector3;
  nodeId?: string;
}

export interface ExtendCandidate {
  nodeId: string;
  endKind: 'start' | 'end';
  fromPoint: THREE.Vector3;
  toPoint: THREE.Vector3;
  distance: number;
  targetNodeId?: string;
  is3D: boolean;
}

/**
 * Closest point intersection between a forward ray (origin + t * dir, t > 0)
 * and a finite 3D line segment [segA, segB].
 */
export function rayToSegmentIntersection3D(
  origin: THREE.Vector3,
  dir: THREE.Vector3,
  segA: THREE.Vector3,
  segB: THREE.Vector3,
  maxSkew = 0.035
): { t: number; u: number; point: THREE.Vector3; skew: number } | null {
  const d = dir.clone().normalize();
  if (d.lengthSq() < 0.5) return null;
  const v = segB.clone().sub(segA);
  const c = v.lengthSq();
  if (c < 1e-10) return null;

  const w0 = origin.clone().sub(segA);
  const a = 1; // d is normalized
  const b = d.dot(v);
  const denom = a * c - b * b;
  if (Math.abs(denom) < 1e-8) return null;

  const dDotW0 = d.dot(w0);
  const vDotW0 = v.dot(w0);
  const t = (b * vDotW0 - c * dDotW0) / denom;
  const uRaw = (a * vDotW0 - b * dDotW0) / denom;

  if (t <= 0.0025) return null;
  if (uRaw < -0.005 || uRaw > 1.005) return null;

  const u = Math.max(0, Math.min(1, uRaw));
  const pRay = origin.clone().addScaledVector(d, t);
  const pSeg = segA.clone().addScaledVector(v, u);
  const skew = pRay.distanceTo(pSeg);
  if (skew > maxSkew) return null;

  return { t, u, point: pSeg, skew };
}

/**
 * Finds the nearest forward intersection to extend an open sketch line or polyline
 * from the endpoint closest to `pickWorldPoint`.
 */
export function findBestExtendCandidate(
  node: SceneNode,
  nodeWorldMatrix: THREE.Matrix4,
  pickWorldPoint: THREE.Vector3,
  boundarySegments: ExtendSegment3D[],
  boundaryNodeIdFilter?: string | null
): ExtendCandidate | null {
  if (node.kind !== 'sketch' || node.closed) return null;
  const is3D = Boolean(node.sketchPoints3D && node.sketchPoints3D.length >= 2);
  const localPts = buildSketchOutlinePoints(node);
  if (localPts.length < 2) return null;

  const worldPts = localPts.map((p) => p.clone().applyMatrix4(nodeWorldMatrix));
  const pStart = worldPts[0];
  const pEnd = worldPts[worldPts.length - 1];
  const distStart = pickWorldPoint.distanceToSquared(pStart);
  const distEnd = pickWorldPoint.distanceToSquared(pEnd);
  const endKind: 'start' | 'end' = distStart <= distEnd ? 'start' : 'end';

  const fromPoint = endKind === 'start' ? pStart : pEnd;
  const neighborPoint = endKind === 'start' ? worldPts[1] : worldPts[worldPts.length - 2];
  const dir = fromPoint.clone().sub(neighborPoint);
  if (dir.lengthSq() < 1e-10) return null;
  dir.normalize();

  let best: ExtendCandidate | null = null;
  for (const seg of boundarySegments) {
    // Do not extend a line onto itself
    if (seg.nodeId && seg.nodeId === node.id) continue;
    if (boundaryNodeIdFilter && seg.nodeId !== boundaryNodeIdFilter) continue;

    // Skip collinear segments that already share our endpoint
    const hit = rayToSegmentIntersection3D(fromPoint, dir, seg.a, seg.b, is3D ? 0.045 : 0.035);
    if (!hit) continue;
    if (hit.t < 0.004) continue;

    if (!best || hit.t < best.distance) {
      best = {
        nodeId: node.id,
        endKind,
        fromPoint: fromPoint.clone(),
        toPoint: hit.point.clone(),
        distance: hit.t,
        targetNodeId: seg.nodeId,
        is3D,
      };
    }
  }
  return best;
}

/**
 * Extends the start or end vertex of an open sketch node to `targetWorldPoint`.
 */
export function applyExtendToSketchNode(
  node: SceneNode,
  nodeWorldMatrix: THREE.Matrix4,
  endKind: 'start' | 'end',
  targetWorldPoint: THREE.Vector3
): SceneNode {
  const inv = nodeWorldMatrix.clone().invert();
  const localPt = targetWorldPoint.clone().applyMatrix4(inv);

  if (node.sketchPoints3D && node.sketchPoints3D.length >= 2) {
    const next3D = node.sketchPoints3D.map((p): [number, number, number] => [p[0], p[1], p[2]]);
    const idx = endKind === 'start' ? 0 : next3D.length - 1;
    next3D[idx] = [localPt.x, localPt.y, localPt.z];
    return {
      ...node,
      sketchPoints3D: next3D,
    };
  }

  if (node.sketchPoints && node.sketchPoints.length >= 2) {
    const plane: SketchPlane = node.sketchPlane ?? 'XZ';
    const next2D = node.sketchPoints.map((p): [number, number] => [p[0], p[1]]);
    const idx = endKind === 'start' ? 0 : next2D.length - 1;
    let pt2D: [number, number];
    if (plane === 'XZ') pt2D = [localPt.x, -localPt.z];
    else if (plane === 'YZ') pt2D = [-localPt.z, localPt.y];
    else pt2D = [localPt.x, localPt.y];
    next2D[idx] = pt2D;
    return {
      ...node,
      sketchPoints: next2D,
    };
  }

  return node;
}

