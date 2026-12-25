import { EPS, type Box, type Geometry, type Item, type Outline, type Point, type Shape } from './model';

export const add = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
export const near = (a: Point, b: Point) => distance(a, b) <= EPS;
export const lerp = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
export const cross = (a: Point, b: Point) => a.x * b.y - a.y * b.x;

export function bounds(points: Point[]): Box {
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const { x, y } of points) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error('图元坐标无效');
    box.minX = Math.min(box.minX, x);
    box.maxX = Math.max(box.maxX, x);
    box.minY = Math.min(box.minY, y);
    box.maxY = Math.max(box.maxY, y);
  }
  if (!points.length) throw Error('缺少几何顶点');
  return box;
}

export function project(p: Point, a: Point, b: Point) {
  const d = sub(b, a);
  const v = sub(p, a);
  const magnitude = d.x * d.x + d.y * d.y;
  const t = magnitude ? Math.max(0, Math.min(1, (v.x * d.x + v.y * d.y) / magnitude)) : 0;
  return { t, distance: distance(p, lerp(a, b, t)) };
}

export function segmentDistance(a: Point, b: Point, c: Point, d: Point): number {
  const u = sub(b, a), v = sub(d, c), w = sub(c, a);
  const det = cross(u, v);
  if (det) {
    const t = cross(w, v) / det, s = cross(w, u) / det;
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) return 0;
  }
  return Math.min(project(a, c, d).distance, project(b, c, d).distance, project(c, a, b).distance, project(d, a, b).distance);
}

function samples(center: Point, radius: number, start: number, sweep: number, tolerance: number): Point[] {
  const step = Math.min(Math.PI / 8, 2 * Math.acos(Math.max(-1, 1 - tolerance / radius)));
  const count = Math.ceil(Math.abs(sweep) / step);
  if (!Number.isFinite(count) || count > 12000) throw Error('曲线离散精度超出处理范围');
  const ts = Array.from({ length: count + 1 }, (_, i) => i / count);
  const low = Math.min(start, start + sweep), high = Math.max(start, start + sweep);
  for (let i = Math.ceil(low / (Math.PI / 2)); i <= Math.floor(high / (Math.PI / 2)); i++) {
    const t = (i * Math.PI / 2 - start) / sweep;
    if (t > 0 && t < 1 && ts.every(value => Math.abs(t - value) > 1e-9)) ts.push(t);
  }
  return ts.sort((a, b) => a - b).map(t => {
    const angle = start + t * sweep;
    return { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) };
  });
}

export function arcCenter(a: Point, b: Point, degrees: number): Point {
  const sweep = degrees * Math.PI / 180;
  if (!sweep || Math.abs(sweep) >= 2 * Math.PI || near(a, b)) throw Error('无法解释圆弧');
  const offset = 0.5 / Math.tan(sweep / 2);
  return add(lerp(a, b, 0.5), { x: (a.y - b.y) * offset, y: (b.x - a.x) * offset });
}

export function arcPoints(a: Point, b: Point, degrees: number, tolerance = 0.05): Point[] {
  const sweep = degrees * Math.PI / 180;
  const center = arcCenter(a, b, degrees);
  const radius = distance(center, a);
  const points = samples(center, radius, Math.atan2(a.y - center.y, a.x - center.x), sweep, tolerance);
  points[0] = a;
  points[points.length - 1] = b;
  return points;
}

export function polygonPoints(source: Shape, ySign: 1 | -1, tolerance = 0.05): Point[] {
  function number(i: number): number {
    const value = source[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw Error('多边形坐标格式不受支持');
    return value;
  }
  const point = (i: number): Point => ({ x: number(i), y: number(i + 1) * ySign });
  if (source[0] === 'R') {
    // The 4.1.140 editor expands R downwards from the stored top edge.
    const p = point(1), w = number(3), h = -number(4) * ySign;
    if (source.length !== 7 || number(5) || number(6) || w <= 0 || !h) throw Error('旋转或圆角矩形需手工处理');
    return [p, add(p, { x: w, y: 0 }), add(p, { x: w, y: h }), add(p, { x: 0, y: h }), p];
  }
  if (source[0] === 'CIRCLE') {
    const radius = number(3);
    if (source.length !== 4 || radius <= 0) throw Error('圆形边界无效');
    return samples(point(1), radius, 0, 2 * Math.PI, tolerance);
  }
  const points = [point(0)];
  let mode: 'L' | 'ARC' | 'CARC' | undefined;
  for (let index = 2; index < source.length;) {
    const token = source[index];
    if (token === 'L' || token === 'ARC' || token === 'CARC') {
      mode = token;
      index++;
    }
    if (mode === 'L') {
      points.push(point(index));
      index += 2;
    } else if (mode === 'ARC' || mode === 'CARC') {
      points.push(...arcPoints(points[points.length - 1], point(index + 1), -number(index) * ySign, tolerance).slice(1));
      index += 3;
    } else {
      throw Error('多边形包含未支持的命令');
    }
  }
  if (points.length < 2) throw Error('多边形缺少线段');
  return points;
}

export function polygonSource(points: Point[], ySign: 1 | -1): Shape {
  const [first, ...rest] = points;
  return [first.x, first.y * ySign, 'L', ...rest.flatMap(p => [p.x, p.y * ySign])];
}

export function isCurved(source: Shape): boolean {
  return source.includes('CIRCLE') || source.includes('ARC') || source.includes('CARC');
}

export function polygonCircle(source: Shape, ySign: 1 | -1): { center: Point; radius: number } | undefined {
  if (source[0] === 'CIRCLE') {
    const [, x, y, radius] = source;
    if (source.length !== 4 || typeof x !== 'number' || typeof y !== 'number' || typeof radius !== 'number' ||
        ![x, y, radius].every(Number.isFinite) || radius <= 0) throw Error('圆形边界无效');
    return { center: { x, y: y * ySign }, radius };
  }
  if (!source.includes('ARC') || source.includes('L') || source.includes('CARC')) return undefined;
  const points = polygonPoints(source, ySign);
  if (!near(points[0], points[points.length - 1])) return undefined;
  const box = bounds(points);
  const center = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
  const radius = distance(center, points[0]);
  if (radius <= EPS || points.some(p => Math.abs(distance(center, p) - radius) > EPS)) return undefined;
  return { center, radius };
}

export function orthogonalAxis(g: Geometry): 'x' | 'y' | undefined {
  if (g.type !== 'segment' || near(g.a, g.b)) return undefined;
  if (Math.abs(g.a.x - g.b.x) <= EPS) return 'x';
  if (Math.abs(g.a.y - g.b.y) <= EPS) return 'y';
  return undefined;
}

export function geometryPoints(item: Item, ySign: 1 | -1): Point[] {
  const g = item.geometry;
  if (g.type === 'point') return [g.at];
  if (g.type === 'segment') return item.kind === 'arc' ? arcPoints(g.a, g.b, item.angle ?? 0) : [g.a, g.b];
  if (g.type === 'polygon') return polygonPoints(g.source, ySign);
  return [];
}

export function contains(loop: Point[], p: Point): boolean {
  let inside = false;
  for (let i = 1; i < loop.length; i++) {
    const a = loop[i - 1], b = loop[i];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

const signedArea = (points: Point[]) => points.slice(1).reduce((sum, p, i) => sum + cross(points[i], p), 0) / 2;

function loopsTouch(a: Point[], b: Point[], same = false): boolean {
  for (let i = 1; i < a.length; i++) {
    for (let j = same ? i + 2 : 1; j < b.length; j++) {
      if (same && i === 1 && j === b.length - 1) continue;
      if (segmentDistance(a[i - 1], a[i], b[j - 1], b[j]) <= EPS) return true;
    }
  }
  return false;
}

export function identifyOutline(items: Item[], ySign: 1 | -1): Outline {
  if (!items.length) throw Error('未找到板框层图元');
  const paths = items.map(item => ({ id: item.id, points: geometryPoints(item, ySign) }));
  const loops: Point[][] = [];
  while (paths.length) {
    const initial = paths.shift()!;
    const chain = initial.points.slice();
    if (chain.length < 2) throw Error(`无法读取板框图元 ${initial.id}`);
    while (!near(chain[0], chain[chain.length - 1])) {
      const end = chain[chain.length - 1];
      const candidates = paths.flatMap((path, index) => {
        const first = near(path.points[0], end);
        const last = near(path.points[path.points.length - 1], end);
        return first === last ? [] : [{ index, reverse: last }];
      });
      if (candidates.length !== 1) throw Error('板框存在断口或分支，请检查板框层');
      const { index, reverse } = candidates[0];
      const next = paths.splice(index, 1)[0].points;
      chain.push(...(reverse ? next.slice().reverse() : next).slice(1));
    }
    chain[chain.length - 1] = chain[0];
    if (chain.length < 4 || Math.abs(signedArea(chain)) <= EPS || loopsTouch(chain, chain, true)) throw Error('板框轮廓退化或自交');
    loops.push(chain);
  }
  loops.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
  const [outer, ...holes] = loops;
  for (let i = 0; i < holes.length; i++) {
    const hole = holes[i];
    if (!contains(outer, hole[0]) || loopsTouch(outer, hole) || holes.slice(0, i).some(other =>
      contains(other, hole[0]) || contains(hole, other[0]) || loopsTouch(hole, other))) {
      throw Error('板框有多个外轮廓、相交轮廓或嵌套开槽');
    }
  }
  return { box: bounds(outer), outer, holes, ids: items.map(item => item.id),
    area: Math.abs(signedArea(outer)) - holes.reduce((sum, hole) => sum + Math.abs(signedArea(hole)), 0) };
}

export function mapGeometry(g: Geometry, map: (p: Point) => Point, ySign: 1 | -1, tolerance = 0.05): Geometry {
  switch (g.type) {
    case 'point': return { type: 'point', at: map(g.at) };
    case 'segment': return { type: 'segment', a: map(g.a), b: map(g.b) };
    case 'polygon': return { type: 'polygon', source: polygonSource(polygonPoints(g.source, ySign, tolerance).map(map), ySign) };
    case 'dimension': {
      const coordinates = g.coordinates.slice();
      for (let i = 0; i < coordinates.length; i += 2) {
        const p = map({ x: coordinates[i], y: coordinates[i + 1] });
        coordinates[i] = p.x;
        coordinates[i + 1] = p.y;
      }
      return { type: 'dimension', coordinates: coordinates as TPCB_PrimitiveDimensionCoordinateSet };
    }
    case 'unknown': return g;
  }
}

export function sameGeometry(a: Geometry, b: Geometry, ySign: 1 | -1): boolean {
  if (a.type !== b.type) return false;
  if (JSON.stringify(a) === JSON.stringify(b)) return true;
  if (a.type === 'point' && b.type === 'point') return near(a.at, b.at);
  if (a.type === 'segment' && b.type === 'segment') return near(a.a, b.a) && near(a.b, b.b);
  if (a.type === 'polygon' && b.type === 'polygon') {
    const circleA = polygonCircle(a.source, ySign), circleB = polygonCircle(b.source, ySign);
    if (circleA && circleB) return near(circleA.center, circleB.center) && Math.abs(circleA.radius - circleB.radius) <= EPS;
    const lhs = polygonPoints(a.source, ySign), rhs = polygonPoints(b.source, ySign);
    if (lhs.length !== rhs.length) return false;
    if (lhs.every((p, i) => near(p, rhs[i]))) return true;
    const last = lhs.length - 1;
    // The editor may reverse the winding or choose a different first vertex.
    if (!near(lhs[0], lhs[last]) || !near(rhs[0], rhs[last])) {
      return lhs.every((p, i) => near(p, rhs[last - i]));
    }
    for (let start = 0; start < last; start++) {
      if (!near(lhs[0], rhs[start])) continue;
      if (lhs.slice(0, last).every((p, i) => near(p, rhs[(start + i) % last])) ||
          lhs.slice(0, last).every((p, i) => near(p, rhs[(start + last - i) % last]))) return true;
    }
    return false;
  }
  if (a.type === 'dimension' && b.type === 'dimension') {
    return a.coordinates.length === b.coordinates.length && a.coordinates.every((n, i) => Math.abs(n - b.coordinates[i]) <= EPS);
  }
  return false;
}
