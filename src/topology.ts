import { add, bounds, contains, distance, geometryPoints, lerp, near, orthogonalAxis, project, segmentDistance, sub } from './geometry';
import { EPS, MULTI, hasUnknownViaSpan, type Contact, type Issue, type Item, type Point, type Settings, type Snapshot } from './model';

interface CopperShape {
  item: Item;
  points: Point[];
  radius: number;
  outer: number;
  layers: number[];
  terminal: boolean;
}

export function isTrace(item: Item, snapshot: Snapshot): boolean {
  return ['line', 'arc', 'polyline'].includes(item.kind) && snapshot.copperLayers.includes(item.layer ?? -1);
}

export function removableUnroutableLines(snapshot: Snapshot, settings: Settings): Set<string> {
  const fixed = new Set([...settings.fixed, ...(settings.mode === 'groups' ? settings.groups.flat() : [])]);
  const protectedNets = new Set([...snapshot.protectedNets, ...settings.protectedNets]);
  if (!settings.layoutFirst || !settings.tracks || settings.mode === 'layout') return new Set();
  return new Set(snapshot.items.filter(p => p.kind === 'line' && isTrace(p, snapshot) && p.geometry.type === 'segment' &&
    !p.locked && !fixed.has(p.id) && (!p.net || snapshot.specialRulesKnown && !protectedNets.has(p.net))).map(p => p.id));
}

function copperShapes(items: Item[], snapshot: Snapshot): CopperShape[] {
  const shapes: CopperShape[] = [];
  for (const item of items.flatMap(p => [p, ...(p.pins ?? [])])) {
    if (item.pad?.mechanical) continue;
    if (hasUnknownViaSpan(item)) continue;
    const terminal = item.kind === 'via' || item.kind === 'pad';
    if (!terminal && !isTrace(item, snapshot)) continue;
    let points: Point[];
    try {
      points = geometryPoints(item, snapshot.ySign);
    } catch {
      continue;
    }
    const diameter = item.pad?.diameter ?? item.width ?? 0;
    const layers = item.kind === 'via' || item.layer === MULTI ? snapshot.copperLayers : [item.layer ?? -1];
    if (points.length) shapes.push({ item, points, radius: diameter / 2,
      outer: (item.pad?.outer ?? diameter) / 2, layers, terminal });
  }
  return shapes;
}

function shapeDistance(a: CopperShape, b: CopperShape): number {
  if (a.points.length === 1 && b.points.length === 1) return distance(a.points[0], b.points[0]);
  const ap = a.points.length === 1 ? [a.points[0], a.points[0]] : a.points;
  const bp = b.points.length === 1 ? [b.points[0], b.points[0]] : b.points;
  let best = Infinity;
  for (let i = 1; i < ap.length; i++) {
    for (let j = 1; j < bp.length; j++) best = Math.min(best, segmentDistance(ap[i - 1], ap[i], bp[j - 1], bp[j]));
  }
  return best;
}

function provenContact(a: CopperShape, b: CopperShape, gap: number): boolean {
  if (gap <= a.radius + b.radius + EPS) return true;
  const [pad, track] = a.item.pad ? [a, b] : [b, a];
  if (!pad.item.pad?.shape || pad.points.length !== 1) return false;
  if (track.item.pad) {
    const lhs = padEnvelope(pad);
    const rhs = padEnvelope(track);
    return !!lhs && !!rhs && lhs.error >= 0 && rhs.error >= 0 &&
      boundaryDistance(lhs.points, rhs.points) <= EPS;
  }
  if (track.points.length === 1) return padReach(pad, track.points[0], track.points[0], track.radius);
  for (let i = 1; i < track.points.length; i++) {
    if (padReach(pad, track.points[i - 1], track.points[i], track.radius)) return true;
  }
  return false;
}

// Curved shapes are inscribed; error bounds the distance to the actual outline.
// Rounded rectangles use their enclosing rectangle for rejection only.
function padEnvelope(shape: CopperShape): { points: Point[]; error: number } | undefined {
  const p = shape.item.pad;
  if (!p?.shape || !p.width || !p.height) return undefined;
  const w = p.width / 2, h = p.height / 2, count = 32;
  const angle = (p.rotation ?? 0) * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const radius = p.shape === 'OVAL' ? Math.min(w, h) : Math.max(w, h);
  let error = radius * (1 - Math.cos(Math.PI / count));
  let local: Point[];
  if (p.shape === 'RECT') {
    local = [{ x: -w, y: -h }, { x: w, y: -h }, { x: w, y: h }, { x: -w, y: h }];
    error = p.corner ? -1 : 0;
  } else if (p.shape === 'ELLIPSE') {
    local = Array.from({ length: count }, (_, i) => {
      const t = i * 2 * Math.PI / count;
      return { x: w * Math.cos(t), y: h * Math.sin(t) };
    });
  } else {
    const axis = w >= h ? 0 : Math.PI / 2;
    const offset = Math.abs(w - h);
    local = [1, -1].flatMap(sign => Array.from({ length: count / 2 + 1 }, (_, i) => {
      const t = axis - Math.PI / 2 + (sign === 1 ? 0 : Math.PI) + i * 2 * Math.PI / count;
      return { x: sign * offset * Math.cos(axis) + radius * Math.cos(t),
        y: sign * offset * Math.sin(axis) + radius * Math.sin(t) };
    }));
  }
  const vertices = local.map(v => add(shape.points[0], { x: cos * v.x - sin * v.y, y: sin * v.x + cos * v.y }));
  return { points: [...vertices, vertices[0]], error };
}

function boundaryDistance(a: Point[], b: Point[]): number {
  if (a.some(p => contains(b, p)) || b.some(p => contains(a, p))) return 0;
  let gap = Infinity;
  for (let i = 1; i < a.length; i++) {
    for (let j = 1; j < b.length; j++) gap = Math.min(gap, segmentDistance(a[i - 1], a[i], b[j - 1], b[j]));
  }
  return gap;
}

function possiblyTouch(a: CopperShape, b: CopperShape): boolean {
  const lhs = padEnvelope(a), rhs = padEnvelope(b);
  if (!lhs && !rhs) return true;
  const pointsA = lhs?.points ?? (a.points.length === 1 ? [a.points[0], a.points[0]] : a.points);
  const pointsB = rhs?.points ?? (b.points.length === 1 ? [b.points[0], b.points[0]] : b.points);
  const tolerance = (lhs ? Math.max(lhs.error, 0) : a.outer) + (rhs ? Math.max(rhs.error, 0) : b.outer);
  return boundaryDistance(pointsA, pointsB) <= tolerance + EPS;
}

function padReach(shape: CopperShape, a: Point, b: Point, r: number): boolean {
  const pad = shape.item.pad;
  if (!pad?.shape || !pad.width || !pad.height) return false;
  const center = shape.points[0];
  const theta = (pad.rotation ?? 0) * Math.PI / 180;
  const cosine = Math.cos(theta), sine = Math.sin(theta);
  const local = (p: Point) => {
    const v = sub(p, center);
    return { x: v.x * cosine + v.y * sine, y: -v.x * sine + v.y * cosine };
  };
  const start = local(a), end = local(b), w = pad.width / 2, h = pad.height / 2;
  const origin = { x: 0, y: 0 };
  if (pad.shape === 'OVAL') {
    const axis = w > h ? { x: w - h, y: 0 } : { x: 0, y: h - w };
    return segmentDistance(start, end, axis, { x: -axis.x, y: -axis.y }) <= Math.min(w, h) + r + EPS;
  }
  if (pad.shape === 'ELLIPSE') {
    const normalize = (p: Point) => ({ x: p.x / (w + r / 1.415), y: p.y / (h + r / 1.415) });
    return project(origin, normalize(start), normalize(end)).distance <= 1;
  }
  if (pad.corner) return false;
  const inside = (p: Point) => Math.abs(p.x) <= w && Math.abs(p.y) <= h;
  if (inside(start) || inside(end)) return true;
  const vertices = [{ x: -w, y: -h }, { x: w, y: -h }, { x: w, y: h }, { x: -w, y: h }];
  return vertices.some((p, i) => segmentDistance(start, end, p, vertices[(i + 1) % 4]) <= r + EPS);
}

function pairContacts(items: Item[], snapshot: Snapshot, visit: (a: CopperShape, b: CopperShape, layers: number[], gap: number) => void): void {
  const bins = new Map<string, CopperShape[]>();
  for (const shape of copperShapes(items, snapshot)) {
    if (!shape.item.net) continue;
    const bin = bins.get(shape.item.net) ?? [];
    bin.push(shape);
    bins.set(shape.item.net, bin);
  }
  for (const bin of bins.values()) {
    const sorted = bin.map(shape => {
      const box = bounds(shape.points), r = shape.outer + EPS;
      return { shape, minX: box.minX - r, maxX: box.maxX + r, minY: box.minY - r, maxY: box.maxY + r };
    }).sort((a, b) => a.minX - b.minX);
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      for (let j = i + 1; j < sorted.length && sorted[j].minX <= a.maxX; j++) {
        const b = sorted[j];
        if (b.maxY < a.minY || b.minY > a.maxY || a.shape.terminal && b.shape.terminal && !a.shape.item.pad && !b.shape.item.pad) continue;
        const layers = a.shape.layers.filter(l => b.shape.layers.includes(l));
        if (layers.length) visit(a.shape, b.shape, layers, shapeDistance(a.shape, b.shape));
      }
    }
  }
}

const contactKey = (a: string, b: string) => a < b ? JSON.stringify([a, b]) : JSON.stringify([b, a]);

export function contacts(items: Item[], snapshot: Snapshot): Contact[] {
  const result: Contact[] = [];
  pairContacts(items, snapshot, (a, b, layers, gap) => {
    const valid = provenContact(a, b, gap);
    if (valid) result.push({ a: a.item.id, b: b.item.id, net: a.item.net!, layers, terminal: a.terminal || b.terminal });
  });
  return result;
}

export function lostContacts(before: Contact[], after: Contact[]): Contact[] {
  const lookup = new Map(after.map(c => [contactKey(c.a, c.b), c.layers]));
  return before.filter(c => !c.layers.every(layer => lookup.get(contactKey(c.a, c.b))?.includes(layer)));
}

export function uncertainContacts(original: Item[], current: Item[], snapshot: Snapshot, native: Contact[] = []): Issue[] {
  const moved = new Map(current.flatMap(p => [p, ...(p.pins ?? [])]).map(p => [p.id, p.geometry]));
  const guarded = new Set(native.map(({ a, b }) => contactKey(a, b)));
  const result: Issue[] = [];
  pairContacts(original, snapshot, (a, b, _layers, gap) => {
    if (guarded.has(contactKey(a.item.id, b.item.id))) return;
    if (provenContact(a, b, gap) || gap > a.outer + b.outer + EPS || !possiblyTouch(a, b)) return;
    if (JSON.stringify(a.item.geometry) === JSON.stringify(moved.get(a.item.id)) &&
        JSON.stringify(b.item.geometry) === JSON.stringify(moved.get(b.item.id))) return;
    const [terminal, track] = a.terminal ? [a, b] : [b, a];
    if (terminal.points.length === 1 && track.points.length === 2 && track.points.some(p =>
      distance(p, terminal.points[0]) <= terminal.radius + track.radius + EPS)) return;
    result.push({ level: 'block', net: a.item.net, ids: [a.item.id, b.item.id], message: '存在焊盘边缘接触，无法仅凭当前 API 几何确认连续性' });
  });
  return result;
}

export function missingNativeContacts(before: Contact[], actual: Item[]): Contact[] {
  const readback = new Map(actual.flatMap(p => [p, ...(p.pins ?? [])]).map(p => [p.id, p]));
  return before.filter(c => c.nativeOnly &&
    (readback.get(c.a)?.net !== c.net || readback.get(c.b)?.net !== c.net ||
      !readback.get(c.a)?.nativeConnections?.includes(c.b)));
}

export function keepPadViaContacts(original: Item[], predicted: Item[], snapshot: Snapshot, canMove: (p: Item) => boolean): void {
  const target = new Map(predicted.flatMap(p => [p, ...(p.pins ?? [])]).map(p => [p.id, p]));
  const pairs = new Map<string, { via: CopperShape; pads: Array<{ shape: CopperShape; before: Point }> }>();
  pairContacts(original, snapshot, (a, b, _layers, gap) => {
    const [via, pad] = a.item.kind === 'via' ? [a, b] : [b, a];
    if (via.item.kind !== 'via' || !pad.item.pad || !canMove(via.item) || !provenContact(via, pad, gap)) return;
    const moved = target.get(pad.item.id)?.geometry;
    if (moved?.type !== 'point') return;
    const entry = pairs.get(via.item.id) ?? { via, pads: [] };
    entry.pads.push({ shape: { ...pad, points: [moved.at] }, before: pad.points[0] });
    pairs.set(via.item.id, entry);
  });
  for (const { via, pads } of pairs.values()) {
    const p = target.get(via.item.id);
    if (p?.geometry.type !== 'point') continue;
    const desired = p.geometry.at;
    const works = (candidate: Point) => pads.every(({ shape }) => provenContact(
      { ...via, points: [candidate] }, shape, distance(candidate, shape.points[0]),
    ));
    if (works(desired)) continue;
    const candidate = pads.map(({ shape, before }) => add(via.points[0], sub(shape.points[0], before)))
      .sort((a, b) => distance(a, desired) - distance(b, desired)).find(works);
    if (candidate) p.geometry = { type: 'point', at: candidate };
  }
}

interface Node {
  at: Point;
  base: Point[];
  anchors: Point[];
  terminalAnchors: Array<{ preferred: Point; terminal: CopperShape; radius: number }>;
  incident: Route[];
  dependencies: Array<{ route: Route; t: number; offset: Point }>;
  done?: Point;
  active?: boolean;
}

interface Route {
  original: Item;
  predicted: Item;
  a: Node;
  b: Node;
  fixed: boolean;
}

function touchesTerminals(node: Node, point: Point): boolean {
  return node.terminalAnchors.every(({ terminal, radius }) =>
    distance(point, terminal.points[0]) <= radius + terminal.radius + EPS || padReach(terminal, point, point, radius));
}

function keepOrthogonal(nodes: Node[], routes: Route[], nativeFixed: Set<Node>, issues: Issue[]): void {
  function routeAxis(route: Route) { return orthogonalAxis(route.original.geometry); }
  for (const axis of ['x', 'y'] as const) {
    const links = new Map<Node, Node[]>();
    function join(a: Node, b: Node) {
      if (!links.has(a)) links.set(a, []);
      if (!links.has(b)) links.set(b, []);
      links.get(a)!.push(b);
      links.get(b)!.push(a);
    }
    const fixed = new Set(nativeFixed);
    for (const route of routes) if (routeAxis(route) === axis) join(route.a, route.b);
    for (const node of nodes) {
      if (node.anchors.length) fixed.add(node);
      for (const { route } of node.dependencies) {
        if (routeAxis(route) === axis) join(node, route.a);
        else {
          fixed.add(node);
          if (!routeAxis(route)) { fixed.add(route.a); fixed.add(route.b); }
        }
      }
    }
    const visited = new Set<Node>();
    for (const start of links.keys()) {
      if (visited.has(start)) continue;
      const group = [start];
      visited.add(start);
      for (let i = 0; i < group.length; i++) {
        for (const peer of links.get(group[i])!) {
          if (visited.has(peer)) continue;
          visited.add(peer);
          group.push(peer);
        }
      }
      const anchored = group.filter(node => fixed.has(node)).map(node => node.done![axis]);
      const preferred = [...new Set(group.flatMap(node => [node.done![axis], ...node.base.map(point => point[axis])]))]
        .sort((a, b) => a - b);
      const middle = preferred[Math.floor(preferred.length / 2)];
      const candidates = anchored.length ? [anchored[0]] :
        [middle, ...preferred, ...preferred.slice(1).map((value, i) => (value + preferred[i]) / 2)];
      const shared = candidates.find(value => anchored.every(anchor => Math.abs(anchor - value) <= EPS) &&
        group.every(node => fixed.has(node) || touchesTerminals(node, { ...node.done!, [axis]: value })));
      if (shared === undefined) {
        const affected = [...new Set(group.flatMap(node => node.incident))]
          .filter(route => !route.fixed && routeAxis(route) === axis);
        if (affected.length) issues.push({ level: 'block', message: '保持原横竖方向时无法同时满足焊盘或分支连接',
          ids: affected.map(route => route.original.id), net: affected[0].original.net, localRoute: true });
        continue;
      }
      for (const node of group) if (!fixed.has(node)) node.done = { ...node.done!, [axis]: shared };
    }
  }
}

export function reconnect(original: Item[], predicted: Item[], snapshot: Snapshot,
  isFixed: (item: Item) => boolean, issues: Issue[]): Contact[] {
  const target = new Map(predicted.flatMap(p => [p, ...(p.pins ?? [])]).map(p => [p.id, p]));
  const buckets = new Map<string, Node[]>();
  const nodes: Node[] = [];
  const routeMap = new Map<string, Route>();
  const interior: Array<{ route: Route; terminal: CopperShape; at: Point }> = [];
  const nativeEdges: Array<{ route: Route; pad: CopperShape; at: Point; node: Node; layers: number[] }> = [];
  const grid = (net: string, layer: number, x: number, y: number) => JSON.stringify([net, layer, x, y]);
  function nodeFor(item: Item, point: Point, guess: Point, fixed: boolean): Node {
    const x = Math.floor(point.x / EPS), y = Math.floor(point.y / EPS);
    const key = grid(item.net!, item.layer!, x, y);
    let node: Node | undefined;
    for (let i = x - 1; i <= x + 1 && !node; i++) {
      for (let j = y - 1; j <= y + 1 && !node; j++) {
        node = buckets.get(grid(item.net!, item.layer!, i, j))?.find(candidate => near(candidate.at, point));
      }
    }
    if (!node) {
      node = { at: point, base: [], anchors: [], terminalAnchors: [], incident: [], dependencies: [] };
      nodes.push(node);
      const bin = buckets.get(key) ?? [];
      bin.push(node);
      buckets.set(key, bin);
    }
    node.base.push(guess);
    if (fixed) node.anchors.push(guess);
    return node;
  }

  for (const p of original) {
    const q = target.get(p.id);
    if (!q || p.kind !== 'line' || !p.net || !isTrace(p, snapshot) || p.geometry.type !== 'segment' || q.geometry.type !== 'segment') continue;
    const fixed = isFixed(p);
    const a = nodeFor(p, p.geometry.a, q.geometry.a, fixed), b = nodeFor(p, p.geometry.b, q.geometry.b, fixed);
    const route = { original: p, predicted: q, a, b, fixed };
    a.incident.push(route);
    b.incident.push(route);
    routeMap.set(p.id, route);
  }

  pairContacts(original, snapshot, (lhs, rhs, layers, gap) => {
    const proven = provenContact(lhs, rhs, gap);
    for (const [one, other] of [[lhs, rhs], [rhs, lhs]]) {
      const route = routeMap.get(one.item.id);
      if (!route) continue;
      const otherRoute = routeMap.get(other.item.id);
      const q = target.get(other.item.id);
      if (!proven) {
        if (q?.geometry.type === 'point' && other.item.nativeConnections?.includes(one.item.id)) {
          const point = other.points[0];
          const nearest = distance(route.a.at, point) <= distance(route.b.at, point) ? route.a : route.b;
          if (distance(nearest.at, point) <= other.outer + one.radius + EPS) {
            nativeEdges.push({ route, pad: other, at: q.geometry.at, node: nearest, layers });
          }
        }
        continue;
      }
      if (other.terminal && q?.geometry.type === 'point' &&
          ![route.a, route.b].some(node => distance(node.at, other.points[0]) <= one.radius + other.radius + EPS ||
            padReach(other, node.at, node.at, one.radius))) {
        const t = project(other.points[0], route.a.at, route.b.at).t;
        if (t > EPS && t < 1 - EPS) interior.push({ route, terminal: other, at: q.geometry.at });
      }
      for (const node of [route.a, route.b]) {
        if (other.terminal && q?.geometry.type === 'point' && other.points.length === 1) {
          const center = other.points[0];
          const pointReaches = (p: Point) => distance(p, center) <= one.radius + other.radius + EPS ||
            padReach(other, p, p, one.radius);
          if (pointReaches(node.at)) {
            node.terminalAnchors.push({
              preferred: add(q.geometry.at, sub(node.at, center)),
              terminal: { ...other, points: [q.geometry.at] }, radius: one.radius,
            });
          }
        } else if (otherRoute && node !== otherRoute.a && node !== otherRoute.b) {
          const a = otherRoute.a.at, b = otherRoute.b.at;
          const connection = project(node.at, a, b);
          if (connection.t > EPS && connection.t < 1 - EPS && connection.distance <= EPS) {
            node.dependencies.push({ route: otherRoute, t: connection.t, offset: sub(node.at, lerp(a, b, connection.t)) });
          }
        }
      }
    }
  });

  function solve(node: Node): Point {
    if (node.done) return node.done;
    const affected = node.incident.map(r => r.original.id);
    const net = node.incident[0]?.original.net;
    if (node.active) {
      issues.push({ level: 'block', message: 'T 型分支约束形成循环', ids: affected, net });
      return node.base[0];
    }
    node.active = true;
    const required = [...node.anchors, ...node.dependencies.map(({ route, t, offset }) =>
      add(lerp(solve(route.a), solve(route.b), t), offset))];
    const choices = required.length ? required : [...node.terminalAnchors.map(anchor => anchor.preferred), ...node.base];
    const position = choices.find(p => touchesTerminals(node, p));
    node.done = position ?? choices[0];
    node.active = false;
    if (!position || required.some(candidate => !near(candidate, node.done!))) {
      issues.push({ level: 'block', message: '共享节点、锁定走线或焊盘的目标位置冲突', ids: affected, net });
    }
    return node.done;
  }

  for (const node of nodes) solve(node);
  // Preserve a pad reached through the middle of a trace when its free junctions can move locally.
  const referenced = new Set(nodes.flatMap(node => node.dependencies.flatMap(({ route }) => [route.a, route.b])));
  const free = (node: Node) => !node.anchors.length && !node.terminalAnchors.length && !node.dependencies.length && !referenced.has(node);
  const pending: Contact[] = [];
  const nativeFixed = new Set<Node>();
  for (const { route, terminal, at } of interior) {
    const a = route.a.done!, b = route.b.done!;
    const nearest = project(at, a, b);
    const radius = (route.original.width ?? 0) / 2;
    const expected = { ...terminal, points: [at] };
    if (nearest.distance <= terminal.radius + radius + EPS || padReach(expected, a, b, radius)) continue;
    const canMoveA = free(route.a), canMoveB = free(route.b);
    const influence = (canMoveA ? 1 - nearest.t : 0) + (canMoveB ? nearest.t : 0);
    if (influence <= EPS) continue;
    const nudge = sub(at, lerp(a, b, nearest.t));
    const magnitude = Math.hypot(nudge.x, nudge.y);
    const factor = Math.min(1 / influence, Math.min(terminal.outer, distance(a, b) / 4) / magnitude);
    const offset = { x: nudge.x * factor, y: nudge.y * factor };
    const nextA = canMoveA ? add(a, offset) : a, nextB = canMoveB ? add(b, offset) : b;
    if (project(at, nextA, nextB).distance > terminal.radius + radius + EPS && !padReach(expected, nextA, nextB, radius)) continue;
    if (canMoveA) { route.a.done = nextA; referenced.add(route.a); }
    if (canMoveB) { route.b.done = nextB; referenced.add(route.b); }
  }
  for (const { route, pad, at, node, layers } of nativeEdges) {
    const desired = add(at, sub(node.at, pad.points[0]));
    if (!near(node.done!, desired)) {
      const limit = pad.outer + (route.original.width ?? 0) / 2;
      if (!free(node) || distance(node.done!, desired) > limit) continue;
      node.done = desired;
      referenced.add(node);
    }
    const contact: Contact = { a: pad.item.id, b: route.original.id, net: pad.item.net!, layers,
      terminal: true, nativeOnly: true };
    pending.push(contact);
    nativeFixed.add(node);
    issues.push({ level: 'review', message: 'EDA 已确认原有偏心接触，缩放后须再次由 EDA 确认',
      ids: [contact.a, contact.b], net: contact.net });
  }
  keepOrthogonal(nodes, [...routeMap.values()], nativeFixed, issues);
  for (const route of routeMap.values()) {
    route.predicted.geometry = { type: 'segment', a: route.a.done!, b: route.b.done! };
    if (near(route.a.done!, route.b.done!)) {
      issues.push({ level: 'block', message: '重连产生零长度走线', ids: [route.original.id], net: route.original.net });
    }
  }
  return pending;
}
