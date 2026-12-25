import { add, arcCenter, bounds, contains, cross, distance, geometryPoints, identifyOutline, isCurved, mapGeometry,
  near, orthogonalAxis, polygonCircle, sameGeometry, segmentDistance, sub } from './geometry';
import { DIMENSION_TOLERANCE, EPS, MIL_MM, MULTI, hasUnknownViaSpan, type Box, type Change, type Contact, type Issue, type Item, type Plan, type Point,
  type Settings, type Snapshot } from './model';
import { contacts, isTrace, keepPadViaContacts, lostContacts, reconnect, removableUnroutableLines, uncertainContacts } from './topology';

function anchorPoint(s: Settings, box: Box): Point {
  const { minX, maxX, minY, maxY } = box;
  switch (s.anchor) {
    case 'bottomLeft': return { x: minX, y: minY };
    case 'bottomRight': return { x: maxX, y: minY };
    case 'topLeft': return { x: minX, y: maxY };
    case 'topRight': return { x: maxX, y: maxY };
    case 'center': return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    case 'custom': return { x: s.custom.x / MIL_MM, y: s.custom.y / MIL_MM };
  }
}

const direction45 = (a: Point, b: Point) => {
  const delta = sub(b, a), theta = Math.round(Math.atan2(delta.y, delta.x) / (Math.PI / 4)) * Math.PI / 4;
  return { x: Math.cos(theta), y: Math.sin(theta) };
};
const on45 = (a: Point, b: Point) => Math.abs(cross(sub(b, a), direction45(a, b))) <= EPS;

function optimizeCorners(items: Item[], snapshot: Snapshot, fixed: (p: Item) => boolean, issues: Issue[]) {
  const candidates = items.filter(p => p.kind === 'line' && isTrace(p, snapshot) && !!p.net);
  const joins = new Map<string, Array<{ p: Item; end: 'a' | 'b' }>>();
  const hasCopperArea = items.some(p => p.kind === 'pour' || p.kind === 'fill' || p.kind === 'region');
  for (const p of candidates) {
    const g = p.geometry;
    if (g.type !== 'segment') continue;
    for (const end of ['a', 'b'] as const) {
      const point = g[end];
      const key = JSON.stringify([p.net, p.layer, Math.round(point.x / EPS), Math.round(point.y / EPS)]);
      const bin = joins.get(key) ?? [];
      bin.push({ p, end });
      joins.set(key, bin);
    }
  }
  const joined = new Set(contacts(items, snapshot).filter(c => c.terminal).flatMap(c => [c.a, c.b]));
  const changed = new Set<string>();
  for (const bin of joins.values()) {
    if (bin.length !== 2) continue;
    const [{ p, end }, { p: q, end: qEnd }] = bin;
    const g = p.geometry, h = q.geometry;
    if (g.type !== 'segment' || h.type !== 'segment' || [p, q].some(o => fixed(o) || joined.has(o.id) || changed.has(o.id))) continue;
    const a = g[end === 'a' ? 'b' : 'a'], b = h[qEnd === 'a' ? 'b' : 'a'], v = g[end];
    if (on45(a, v) && on45(b, v)) continue;
    const u = direction45(a, v), w = direction45(b, v), determinant = cross(u, w);
    if (Math.abs(determinant) < EPS || hasCopperArea) continue;
    const t = cross(sub(b, a), w) / determinant;
    const m = { x: a.x + t * u.x, y: a.y + t * u.y };
    if (t <= EPS || distance(m, v) > Math.min(distance(a, v), distance(b, v)) * 0.25 ||
        !contains(snapshot.outline.outer, m)) continue;
    const clearance = Math.max(p.width ?? 0, q.width ?? 0, 20);
    const collision = items.flatMap(o => [o, ...(o.pins ?? [])]).some(o => {
      if (o.id === p.id || o.id === q.id) return false;
      if (!['pad', 'via'].includes(o.kind) && !isTrace(o, snapshot)) return false;
      let points: Point[];
      try { points = geometryPoints(o, snapshot.ySign); } catch { return true; }
      if (points.length === 1) points.push(points[0]);
      for (let i = 1; i < points.length; i++) {
        const start = points[i - 1], stop = points[i];
        if (o.net === p.net && (near(a, start) || near(a, stop) || near(b, start) || near(b, stop))) continue;
        if (Math.min(segmentDistance(a, m, start, stop), segmentDistance(m, b, start, stop)) <
          clearance + (o.pad?.outer ?? o.width ?? 0) / 2) return true;
      }
      return false;
    });
    if (collision) continue;
    p.geometry = { ...g, [end]: m };
    q.geometry = { ...h, [qEnd]: m };
    changed.add(p.id);
    changed.add(q.id);
  }
  const pending = candidates.filter(p => p.geometry.type === 'segment' && !on45(p.geometry.a, p.geometry.b));
  if (pending.length) issues.push({ level: 'review', message: `${pending.length} 条斜线保留原计划路径，未找到可安全调整的 45° 拐点`, ids: pending.map(p => p.id) });
}

export function planScale(snapshot: Snapshot, settings: Settings): Plan {
  const { minX, maxX, minY, maxY } = snapshot.outline.box;
  if (![settings.width, settings.height].every(n => Number.isFinite(n) && n > 0) ||
      settings.anchor === 'custom' && ![settings.custom.x, settings.custom.y].every(Number.isFinite)) {
    throw Error('请输入有效的目标宽高与基准坐标');
  }
  const scale = { x: settings.width / MIL_MM / (maxX - minX), y: settings.height / MIL_MM / (maxY - minY) };
  if (![scale.x, scale.y].every(n => Number.isFinite(n) && n > 0)) throw Error('目标缩放比例无效');
  const anchor = anchorPoint(settings, snapshot.outline.box);
  const map = (p: Point): Point => ({ x: anchor.x + (p.x - anchor.x) * scale.x, y: anchor.y + (p.y - anchor.y) * scale.y });
  const issues: Issue[] = snapshot.notices.map(message => ({ level: 'review', message }));
  const block = (message: string, p?: Item) => issues.push({ level: 'block', message, ids: p ? [p.id] : undefined, net: p?.net });
  const review = (message: string, p?: Item) => issues.push({ level: 'review', message, ids: p ? [p.id] : undefined, net: p?.net });
  const outlineIds = new Set(snapshot.outline.ids);
  const circularCutout = (center: Point, radius: number) => snapshot.outline.holes.some(loop =>
    loop.every(point => Math.abs(distance(point, center) - radius) <= EPS));
  const byId = new Map(snapshot.items.map(p => [p.id, p]));
  const fixed = new Set(settings.fixed);
  const isFixed = (p: Item) => fixed.has(p.id) || settings.respectLocks && p.locked;
  const protectedNets = new Set([...snapshot.protectedNets, ...settings.protectedNets]);
  const groupOffsets = new Map<string, Point>();
  const rigid = new Set<string>();
  if (settings.mode === 'groups') {
    for (const group of settings.groups) {
      const members = [...new Set(group)].map(id => byId.get(id));
      if (!members.length || members.some(p => !p || outlineIds.has(p.id) || p.geometry.type === 'unknown' ||
        ['pour', 'region', 'fill', 'dimension'].includes(p.kind))) {
        block('刚性组包含已删除或不支持分组的对象');
        continue;
      }
      const parts = members as Item[];
      if (parts.some(p => rigid.has(p.id))) { block('同一图元只能属于一个刚性组'); continue; }
      const box = bounds(parts.flatMap(p => geometryPoints(p, snapshot.ySign)));
      const center = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
      const offset = parts.some(isFixed) ? { x: 0, y: 0 } : sub(map(center), center);
      if (parts.some(isFixed)) review('刚性组含固定图元，整组保留原位置');
      for (const p of parts) { groupOffsets.set(p.id, offset); rigid.add(p.id); }
    }
  }
  const layout = settings.mode === 'layout';
  const layoutFirst = !layout && settings.layoutFirst;
  const eligibleForRemoval = removableUnroutableLines(snapshot, settings);
  const traceSelected = !layout && settings.tracks;
  const deferredRoute = (p: Item) => layoutFirst && (p.kind === 'via' || isTrace(p, snapshot)) &&
    (hasUnknownViaSpan(p) || !!p.net && (protectedNets.has(p.net) || !snapshot.specialRulesKnown));
  const deleted = new Set<string>();
  let predicted = snapshot.items.map(p => {
    const next = { ...p };
    const isOutline = outlineIds.has(p.id);
    const trace = isTrace(p, snapshot);
    const silk = p.layer === 3 || p.layer === 4;
    const mechanicalDrawing = p.layer === 14 || p.layer === 56;
    const boardCutout = p.kind === 'fill' && p.layer === MULTI;
    const drawing = ['line', 'arc', 'polyline', 'fill'].includes(p.kind);
    if (layout && settings.deleteTracks && trace && !isFixed(p)) {
      if (p.kind === 'line' && !protectedNets.has(p.net ?? '')) deleted.add(p.id);
      else review('该走线保留，类型或设计约束不支持可恢复地删除', p);
    }
    const selected = isOutline ? settings.outline :
      p.kind === 'component' ? settings.components :
      p.kind === 'pad' ? (p.pad?.mechanical ? settings.holes : !layout && settings.pads) :
      p.kind === 'via' ? !layout && settings.vias :
      trace ? traceSelected :
      boardCutout ? settings.outline || settings.holes :
      mechanicalDrawing && (p.kind === 'arc' || p.geometry.type === 'polygon' && isCurved(p.geometry.source)) ? settings.holes :
      drawing && silk ? settings.text :
      p.kind === 'fill' || p.kind === 'pour' ? !layout && settings.pours :
      p.kind === 'region' ? settings.keepouts :
      (p.kind === 'text' || p.kind === 'dimension') && settings.text;
    const offset = groupOffsets.get(p.id);
    if (!selected && !offset || deleted.has(p.id)) return next;
    if (deferredRoute(p)) {
      review('该布线受约束或过孔跨度待核查，保留原位置', p);
      return next;
    }
    if (isFixed(p)) {
      if (isOutline && settings.outline && (scale.x !== 1 || scale.y !== 1)) block('外形或内开槽含固定板框图元', p);
      else review('锁定或手动固定的图元保留原位置', p);
      return next;
    }
    if (!offset && Math.abs(scale.x - 1) < 1e-12 && Math.abs(scale.y - 1) < 1e-12) return next;
    if (offset && near(offset, { x: 0, y: 0 })) return next;
    if (p.mechanical && p.kind === 'region') { review('带约束规则的机械区域保留，需人工检查', p); return next; }
    if (trace && p.kind !== 'line' && !offset) {
      review('铜层圆弧或折线保留，端点和电气约束由连接校验与 DRC 检查', p);
      return next;
    }
    const transform = offset ? (v: Point) => add(v, offset) : map;
    try {
      const circle = p.geometry.type === 'polygon' && (isOutline || boardCutout || silk || mechanicalDrawing) ?
        polygonCircle(p.geometry.source, snapshot.ySign) : undefined;
      const isInnerCircle = circle && isOutline && circularCutout(circle.center, circle.radius);
      if (circle && (isInnerCircle || !isOutline && (boardCutout || silk || mechanicalDrawing))) {
        const center = transform(circle.center);
        next.geometry = { type: 'polygon', source: ['CIRCLE', center.x, center.y * snapshot.ySign, circle.radius] };
      } else if (p.kind === 'arc' && p.geometry.type === 'segment') {
        const center = arcCenter(p.geometry.a, p.geometry.b, p.angle ?? 0);
        if (silk || mechanicalDrawing || isOutline && circularCutout(center, distance(center, p.geometry.a))) {
          const delta = sub(transform(center), center);
          next.geometry = mapGeometry(p.geometry, point => add(point, delta), snapshot.ySign);
        } else if (!offset && Math.abs(scale.x - scale.y) > 1e-10) {
          if (isOutline) block('独立板框圆弧需要转换为折线后才能进行非等比缩放', p);
          else review('独立圆弧保留，需手工确认位置', p);
        } else {
          next.geometry = mapGeometry(p.geometry, transform, snapshot.ySign);
        }
      } else if (p.kind === 'text' || !trace && !isOutline && drawing && silk) {
        const box = bounds(geometryPoints(p, snapshot.ySign));
        const base = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
        const delta = sub(transform(base), base);
        next.geometry = mapGeometry(p.geometry, v => add(v, delta), snapshot.ySign);
      } else if (!mechanicalDrawing) {
        if (p.geometry.type === 'polygon' && isCurved(p.geometry.source)) {
          if (!isOutline && p.geometry.source.includes('CARC')) {
            review('中心圆弧边界待手工处理', p);
            return next;
          }
          review('曲线边界使用折线近似，按最大缩放方向限制弦误差', p);
        }
        next.geometry = mapGeometry(p.geometry, transform, snapshot.ySign, 0.05 / Math.max(1, scale.x, scale.y));
      }
    } catch (error) {
      if (isOutline || offset) block(String(error), p);
      else review(String(error), p);
      return next;
    }
    if (p.geometry.type === 'point' && next.geometry.type === 'point' && p.pins) {
      const delta = sub(next.geometry.at, p.geometry.at);
      next.pins = p.pins.map(pin => ({ ...pin, geometry: mapGeometry(pin.geometry, at => add(at, delta), snapshot.ySign) }));
    }
    return next;
  }).filter(p => !deleted.has(p.id));
  const immutableRoute = (p: Item) => isFixed(p) || rigid.has(p.id) || !traceSelected || deferredRoute(p);
  const unresolvedNets = new Set<string | undefined>();
  const unresolvedRoutes = new Set<string>();
  const unroutableLines: Issue[] = [];
  let native: Contact[] = [];
  if (traceSelected && settings.reconnect) {
    if (settings.vias) keepPadViaContacts(snapshot.items, predicted, snapshot, p => !immutableRoute(p));
    const routingIssues: Issue[] = [];
    native = reconnect(snapshot.items, predicted, snapshot, immutableRoute, routingIssues);
    if (layoutFirst) {
      for (const issue of routingIssues) {
        if (issue.level !== 'block') continue;
        const deletions = issue.ids?.filter(id => eligibleForRemoval.has(id)) ?? [];
        if (deletions.length) unroutableLines.push({ ...issue, level: 'review', ids: deletions });
        for (const id of issue.ids ?? []) unresolvedRoutes.add(id);
        if (!issue.localRoute) unresolvedNets.add(issue.net);
      }
      for (const p of predicted) {
        if (p.kind === 'line' && isTrace(p, snapshot) && !rigid.has(p.id) && unresolvedRoutes.has(p.id)) {
          p.geometry = byId.get(p.id)!.geometry;
        }
      }
    }
    issues.push(...routingIssues.map(issue => layoutFirst && issue.level === 'block' ?
      { ...issue, level: 'review' as const, message: `${issue.message}，无法重连的可删除线段将移除` } : issue));
  }
  if (traceSelected && settings.optimize45) optimizeCorners(predicted, snapshot,
    p => immutableRoute(p) || protectedNets.has(p.net ?? '') || unresolvedNets.has(p.net) || unresolvedRoutes.has(p.id) ||
      !!orthogonalAxis(byId.get(p.id)!.geometry), issues);

  let scaledOutline = snapshot.outline;
  try {
    scaledOutline = identifyOutline(predicted.filter(p => outlineIds.has(p.id)), snapshot.ySign);
    if (settings.outline && (Math.abs(scaledOutline.box.maxX - scaledOutline.box.minX - settings.width / MIL_MM) > DIMENSION_TOLERANCE ||
      Math.abs(scaledOutline.box.maxY - scaledOutline.box.minY - settings.height / MIL_MM) > DIMENSION_TOLERANCE)) {
      block('预览板框无法达到目标宽高（允许误差 0.01 mm）');
    }
  } catch (error) { block(String(error)); }

  const originalContacts = contacts(snapshot.items, snapshot);
  const lost = lostContacts(originalContacts, contacts(predicted, snapshot));
  if (layoutFirst && settings.reconnect) {
    const planned = new Set(unroutableLines.flatMap(issue => issue.ids ?? []));
    const traceIds = new Set(snapshot.items.filter(item => isTrace(item, snapshot)).map(item => item.id));
    for (const contact of lost) {
      // A lost terminal contact identifies its own trace. Do not infer a deletion from two disconnected tracks.
      if (!contact.terminal || planned.has(contact.a) || planned.has(contact.b)) continue;
      const line = eligibleForRemoval.has(contact.a) && !traceIds.has(contact.b) ? contact.a :
        eligibleForRemoval.has(contact.b) && !traceIds.has(contact.a) ? contact.b : undefined;
      if (!line) continue;
      planned.add(line);
      const issue: Issue = { level: 'review', message: '无法保留与焊盘或过孔的原连接，将删除该直走线供补线',
        ids: [line], net: contact.net };
      unroutableLines.push(issue);
      issues.push(issue);
    }
    predicted = predicted.filter(item => !planned.has(item.id));
  }
  const after = new Map(predicted.map(p => [p.id, p]));
  const changes: Change[] = [];
  for (const original of snapshot.items) {
    const current = after.get(original.id);
    if (!current || !sameGeometry(original.geometry, current.geometry, snapshot.ySign)) {
      changes.push({ id: original.id, kind: original.kind, before: original.geometry, after: current?.geometry ?? null });
    }
  }
  const changed = new Set(changes.map(c => c.id));
  for (const c of lost) {
    issues.push({ level: layout || layoutFirst ? 'review' : 'block', message: layout ? '仅布局后需重新布线：原物理接触将断开' : '原物理接触无法在目标位置保留',
      ids: [c.a, c.b], net: c.net });
  }
  if (!layout) issues.push(...uncertainContacts(snapshot.items, predicted, snapshot, native)
    .map(issue => layoutFirst ? { ...issue, level: 'review' as const } : issue));

  for (const p of snapshot.items) {
    if (!changed.has(p.id)) {
      if (['image', 'object', 'other'].includes(p.kind)) review('该特殊图元保留，需核对位置', p);
      if (p.kind === 'region' && !settings.keepouts) review('禁止或机械区域保留原位置', p);
      continue;
    }
    const nets = [p.net, ...(p.pins?.map(pin => pin.net) ?? [])].filter((net): net is string => !!net);
    if (nets.some(net => protectedNets.has(net))) {
      (layoutFirst ? review : block)(`目标会改变受保护网络：${nets.filter(net => protectedNets.has(net)).join('、')}`, p);
    }
    if (!layout && hasUnknownViaSpan(p)) block('盲埋孔或未知过孔的跨层连接无法可靠核对', p);
    if (!layout && (p.pins?.some(pin => pin.net && !pin.pad?.shapeKnown) || p.net && p.pad && !p.pad.shapeKnown)) {
      (layoutFirst ? review : block)('自定义焊盘的物理连接无法可靠核对', p);
    }
    if (!layout && !snapshot.specialRulesKnown && nets.length) (layoutFirst ? review : block)('存在无法核对的布线约束', p);
  }
  const allCopper = snapshot.items.filter(p => p.kind === 'pour');
  const requiresRepour = allCopper.length > 0 && changes.some(c => c.kind !== 'text' && c.kind !== 'dimension');
  if (requiresRepour && (!settings.repour || !snapshot.canRepour)) {
    if (layout || layoutFirst) review('缩放后需使用编辑器原生命令重新铺铜');
    else block('保留布线需要可用的原生覆铜重建接口与自动铺铜选项');
  }
  if (!layout && !layoutFirst && changes.length && !settings.drc) block('保留布线模式需要执行前后详细 DRC');
  if (!layout && changes.length && settings.cleanupDrcRoutes) {
    review('自动清理仅处理缩放后新增且可识别的 DRC 冲突，可能产生需要人工补线的飞线');
  }
  if (!layout && changes.length && snapshot.items.some(p => p.kind === 'fill' && snapshot.copperLayers.includes(p.layer ?? -1))) {
    (layoutFirst ? review : block)('固体铜填充可能承担网络连通，当前无法独立验证填充内的物理连接');
  }
  for (const p of predicted.flatMap(p => [p, ...(p.pins ?? [])])) {
    if (!['component', 'pad', 'via'].includes(p.kind) || p.geometry.type !== 'point') continue;
    const position = p.geometry.at;
    if (!contains(scaledOutline.outer, position) || scaledOutline.holes.some(hole => contains(hole, position))) {
      review('中心位于板外或内开槽，请核查机械位置', p);
    }
  }
  return { settings, original: snapshot, changes, issues, predicted, contacts: [...originalContacts, ...native], box: scaledOutline.box, scale, anchor,
    requiresRepour: requiresRepour && settings.repour && snapshot.canRepour, unroutableLines };
}
