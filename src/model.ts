export type Point = { x: number; y: number };
export type Box = { minX: number; minY: number; maxX: number; maxY: number };
export const MIL_MM = 0.0254;
export const EPS = 0.002;
export const DIMENSION_TOLERANCE = 0.01 / MIL_MM;
export const OUTLINE = 11;
export const MULTI = 12;

export type Kind = 'component' | 'pad' | 'via' | 'line' | 'arc' | 'polyline' | 'fill' | 'pour' | 'region' | 'text' | 'dimension' | 'image' | 'object' | 'other';
export type Shape = TPCB_PolygonSourceArray;
export type Geometry =
  | { type: 'point'; at: Point }
  | { type: 'segment'; a: Point; b: Point }
  | { type: 'polygon'; source: Shape }
  | { type: 'dimension'; coordinates: TPCB_PrimitiveDimensionCoordinateSet }
  | { type: 'unknown' };

export interface PadInfo {
  number: string;
  diameter: number;
  outer: number;
  mechanical: boolean;
  shapeKnown: boolean;
  shape?: 'ELLIPSE' | 'RECT' | 'OVAL';
  width?: number;
  height?: number;
  rotation?: number;
  corner?: number;
}

export interface Item {
  id: string;
  kind: Kind;
  geometry: Geometry;
  locked: boolean;
  layer?: number;
  net?: string;
  label?: string;
  width?: number;
  pins?: Item[];
  nativeConnections?: string[];
  pad?: PadInfo;
  viaType?: number;
  blindViaRule?: string;
  angle?: number;
  mechanical?: boolean;
  invariant: string;
}

export function hasUnknownViaSpan(item: Item): boolean {
  return item.kind === 'via' && (!!item.blindViaRule || item.viaType !== undefined && item.viaType !== 0 && item.viaType !== 2);
}

export interface Snapshot {
  document: string;
  version: string;
  items: Item[];
  outline: Outline;
  ySign: 1 | -1;
  copperLayers: number[];
  protectedNets: string[];
  specialRulesKnown: boolean;
  canRepour: boolean;
  notices: string[];
}

export interface Outline {
  box: Box;
  outer: Point[];
  holes: Point[][];
  ids: string[];
  area: number;
}

export type Mode = 'layout' | 'routing' | 'groups';
export type Anchor = 'bottomLeft' | 'topLeft' | 'topRight' | 'bottomRight' | 'center' | 'custom';
export interface Settings {
  width: number;
  height: number;
  anchor: Anchor;
  custom: Point;
  mode: Mode;
  components: boolean;
  outline: boolean;
  tracks: boolean;
  vias: boolean;
  holes: boolean;
  pads: boolean;
  pours: boolean;
  keepouts: boolean;
  text: boolean;
  respectLocks: boolean;
  reconnect: boolean;
  optimize45: boolean;
  repour: boolean;
  drc: boolean;
  layoutFirst: boolean;
  cleanupDrcRoutes: boolean;
  keepDrcIssues: boolean;
  deleteTracks: boolean;
  groups: string[][];
  fixed: string[];
  protectedNets: string[];
}

export const defaults = (mode: Mode, width: number, height: number): Settings => ({
  mode, width, height, anchor: 'bottomLeft', custom: { x: 0, y: 0 },
  components: true, outline: true, tracks: mode !== 'layout', vias: mode !== 'layout',
  holes: true, pads: mode !== 'layout', pours: mode !== 'layout', keepouts: false, text: true,
  respectLocks: true, reconnect: mode !== 'layout', optimize45: false, repour: mode !== 'layout',
  drc: true, layoutFirst: mode !== 'layout', cleanupDrcRoutes: mode !== 'layout', keepDrcIssues: false,
  deleteTracks: false, groups: [], fixed: [], protectedNets: [],
});

export interface Change {
  id: string;
  kind: Kind;
  before: Geometry;
  after: Geometry | null;
}

export interface Issue {
  level: 'block' | 'review';
  message: string;
  ids?: string[];
  net?: string;
  localRoute?: boolean;
}

export interface Contact {
  a: string;
  b: string;
  net: string;
  layers: number[];
  terminal: boolean;
  nativeOnly?: boolean;
}

export interface Plan {
  settings: Settings;
  original: Snapshot;
  changes: Change[];
  issues: Issue[];
  predicted: Item[];
  contacts: Contact[];
  box: Box;
  scale: Point;
  anchor: Point;
  requiresRepour: boolean;
  unroutableLines?: Issue[];
}

export function fingerprint(snapshot: Snapshot): string {
  return JSON.stringify([
    snapshot.document, snapshot.ySign, snapshot.copperLayers, snapshot.protectedNets, snapshot.specialRulesKnown,
    snapshot.items.map(item => ({ ...item, pins: item.pins?.slice().sort((a, b) => a.id.localeCompare(b.id)) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ]);
}
