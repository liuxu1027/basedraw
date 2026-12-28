export type UnitSystem = 'mm' | 'cm' | 'm';

export type SelectionMode = 'object' | 'face' | 'edge' | 'triangle';

export type ToolMode =
  | 'select'
  | 'move'
  | 'rotate'
  | 'scale'
  | 'push_pull'
  | 'draw_line'
  | 'draw_polyline'
  | 'draw_rect'
  | 'draw_circle'
  | 'draw_polygon'
  | 'measure'
  | 'tape_measure'
  | 'offset'
  | 'follow_me'
  | 'extend';

export type ShadeMode = 'solid_edges' | 'solid' | 'wireframe' | 'xray';

export type CameraProjection = 'perspective' | 'orthographic';

export type CameraPreset = 'iso' | 'top' | 'front' | 'right';

export type SketchPlane = 'XZ' | 'XY' | 'YZ';

export type PrimitiveShape = 'box' | 'cylinder' | 'cone' | 'sphere' | 'torus' | 'prism';

export type SnapKind = 'endpoint' | 'midpoint' | 'center' | 'edge' | 'guide' | 'grid' | 'surface';

export interface Layer {
  id: string;
  name: string;
  color: string;
  visible: boolean;
  locked: boolean;
}

export interface PrimitiveParams {
  width?: number;
  height?: number;
  depth?: number;
  radiusTop?: number;
  radiusBottom?: number;
  radialSegments?: number;
  tubeRadius?: number;
  sides?: number;
}

export type NodeKind = 'group' | 'primitive' | 'extrude' | 'lathe' | 'tube' | 'custom_mesh' | 'sketch';

export interface SceneNode {
  id: string;
  name: string;
  kind: NodeKind;
  parentId: string | null;
  layerId: string;
  visible: boolean;
  locked: boolean;
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
  color: string;
  roughness: number;
  metalness: number;
  explodeOffset?: [number, number, number];
  // Primitive
  shape?: PrimitiveShape;
  params?: PrimitiveParams;
  // Extrude
  polygonPoints?: [number, number][];
  extrudeDepth?: number;
  bevel?: boolean;
  // Lathe
  lathePoints?: [number, number][];
  // Tube
  curvePoints?: [number, number, number][];
  tubeRadius?: number;
  // Custom mesh (indexed or non-indexed triangles)
  positions?: number[];
  indices?: number[];
  // 2D / 3D Surface Sketch
  sketchType?: 'line' | 'polyline' | 'rect' | 'circle' | 'polygon';
  sketchPlane?: SketchPlane;
  sketchPoints?: [number, number][];
  sketchPoints3D?: [number, number, number][];
  surfaceNormal?: [number, number, number];
  sketchAngleDeg?: number;
  closed?: boolean;
}

export interface SubElementInfo {
  label: string;
  area?: number;
  length?: number;
  normal?: [number, number, number];
  triangleCount?: number;
  vertices?: [number, number, number][];
}

export interface SelectionState {
  nodeId: string | null;
  subType: SelectionMode;
  faceTriangleIndices?: number[];
  faceNormalLocal?: [number, number, number];
  edgeVerticesLocal?: [[number, number, number], [number, number, number]];
  triangleIndex?: number;
  subInfo?: SubElementInfo;
}

export interface MeasurementRecord {
  id: string;
  p1: [number, number, number];
  p2: [number, number, number];
  type: 'distance';
  distanceMeters: number;
}

export interface GuideLineRecord {
  id: string;
  p1: [number, number, number];
  p2: [number, number, number];
  kind: 'segment' | 'parallel';
  distanceMeters: number;
  origin?: [number, number, number];
  dir?: [number, number, number];
}

export interface ActiveDimensionSpec {
  targetType: 'sketch' | 'guide' | 'polyline_next' | 'offset' | 'push_pull';
  nodeId?: string;
  guideId?: string;
  sketchType?: 'line' | 'polyline' | 'rect' | 'circle' | 'polygon' | 'line3d';
  summary: string;
  widthMeters?: number;
  heightMeters?: number;
  lengthMeters?: number;
  radiusMeters?: number;
  angleDeg?: number;
  sides?: number;
}

export interface CADProject {
  id: string;
  name: string;
  updatedAt: number;
  unit: UnitSystem;
  layers: Layer[];
  nodes: SceneNode[];
  measurements: MeasurementRecord[];
  guides?: GuideLineRecord[];
}

export interface AICadPart {
  name: string;
  shape: 'box' | 'cylinder' | 'cone' | 'sphere' | 'torus' | 'extrude' | 'lathe' | 'tube';
  color: string;
  roughness?: number;
  metalness?: number;
  position: [number, number, number];
  rotation: [number, number, number];
  scale?: [number, number, number];
  explodeOffset?: [number, number, number];
  width?: number;
  height?: number;
  depth?: number;
  radiusTop?: number;
  radiusBottom?: number;
  radialSegments?: number;
  tubeRadius?: number;
  polygonPoints?: [number, number][];
  curvePoints?: [number, number, number][];
}

export interface AICadSketch {
  name: string;
  sketchType: 'line' | 'polyline' | 'rect' | 'circle' | 'polygon';
  closed: boolean;
  color?: string;
  points: [number, number][];
  extrudeDepth?: number;
}

export interface AICadResponse {
  assemblyName: string;
  mode: '3d_assembly' | '2d_sketch';
  summary: string;
  parts: AICadPart[];
  sketches: AICadSketch[];
}

export type BooleanOpType = 'subtract' | 'union' | 'intersect' | 'split';

export interface BooleanPreviewConfig {
  enabled: boolean;
  targetId: string;
  toolId: string;
  op: BooleanOpType;
  keepTool: boolean;
}

export interface BooleanPreviewPiece {
  positions: number[];
  center: [number, number, number];
  color?: string;
}

export interface BooleanPreviewRenderData {
  targetId: string;
  toolId: string;
  op: BooleanOpType;
  positions: number[] | null;
  center: [number, number, number] | null;
  pieces?: BooleanPreviewPiece[];
}

