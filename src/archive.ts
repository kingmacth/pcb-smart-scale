import { distance } from './geometry';
import { EPS, type Change, type Plan, type Point } from './model';

type Fields = Record<string, unknown>;
const sourceKinds: Partial<Record<Change['kind'], string>> = {
  component: 'COMPONENT', pad: 'PAD', via: 'VIA', text: 'STRING', line: 'LINE',
  arc: 'ARC', polyline: 'POLY', fill: 'FILL', pour: 'POUR', region: 'REGION', dimension: 'DIMENSION',
};

function movePoint(fields: Fields, x: string, y: string, before: Point, after: Point, tolerance = EPS): void {
  const currentX = fields[x], currentY = fields[y];
  if (typeof currentX !== 'number' || typeof currentY !== 'number' ||
      distance({ x: currentX, y: currentY }, before) > tolerance) throw Error('归档坐标与预览快照不一致');
  fields[x] = after.x;
  fields[y] = after.y;
}

function sameArray(a: unknown, b: unknown[]): boolean {
  return Array.isArray(a) && a.length === b.length && a.every((value, i) => {
    const expected = b[i];
    return typeof value === 'number' && typeof expected === 'number' ? Math.abs(value - expected) <= EPS : value === expected;
  });
}

function applyChange(change: Change, fields: Fields): void {
  const { before, after, kind } = change;
  if (!after) return;
  if (before.type === 'point' && after.type === 'point') {
    const [x, y] = kind === 'pad' || kind === 'via' ? ['centerX', 'centerY'] : ['x', 'y'];
    movePoint(fields, x, y, before.at, after.at, kind === 'pad' || kind === 'via' || kind === 'text' ? 0.075 : EPS);
  } else if (before.type === 'segment' && after.type === 'segment') {
    movePoint(fields, 'startX', 'startY', before.a, after.a);
    movePoint(fields, 'endX', 'endY', before.b, after.b);
  } else if (before.type === 'polygon' && after.type === 'polygon') {
    const path = fields.path;
    if (sameArray(path, before.source)) fields.path = after.source;
    else if (Array.isArray(path) && path.length === 1 && sameArray(path[0], before.source)) fields.path = [after.source];
    else throw Error('归档边界与预览快照不一致，或包含多个路径');
  } else if (before.type === 'dimension' && after.type === 'dimension' && sameArray(fields.coords, before.coordinates)) {
    fields.coords = after.coordinates;
  } else {
    throw Error('归档图元使用了当前未支持的坐标表示');
  }
}

export function rewriteArchivePcb(source: string, plan: Pick<Plan, 'original' | 'changes' | 'issues'>): string {
  if (plan.issues.some(i => i.level === 'block')) throw Error('预览含阻止执行的问题');
  const uuid = plan.original.document.split('/').at(-1);
  const outstanding = new Map(plan.changes.map(change => [change.id, change]));
  const originals = new Map(plan.original.items.map(p => [p.id, p]));
  const invalidateCopper = plan.changes.some(change => change.kind !== 'text' && change.kind !== 'dimension');
  let target = false, matchingDocuments = 0;
  const latest = new Map<string, { index: number; ticket: number }>();
  const rows = source.split('\n');
  const records = rows.map((row, index) => {
    if (!row.trim()) return row;
    const delimiter = row.indexOf('||');
    const content = row.trimEnd();
    const end = content.endsWith('|') ? content.length - 1 : content.length;
    const tail = row.slice(end);
    if (delimiter < 0) throw Error('工程归档记录格式不受支持');
    const header = JSON.parse(row.slice(0, delimiter));
    if (header.type === 'DOCHEAD') {
      const body = JSON.parse(row.slice(delimiter + 2, end));
      target = body.docType === 'PCB' && body.uuid === uuid;
      if (target) matchingDocuments++;
      return row;
    }
    if (!target) return row;
    if (outstanding.has(header.id)) {
      const previous = latest.get(header.id);
      if (!previous || header.ticket >= previous.ticket) latest.set(header.id, { index, ticket: header.ticket });
    }
    return { header, row, delimiter, end, tail };
  });
  const updated = records.map((entry, index) => {
    if (typeof entry === 'string') return entry;
    const { header, row, delimiter, end, tail } = entry;
    if (header.type === 'POURED' && invalidateCopper) return null;
    const change = outstanding.get(header.id);
    if (!change || latest.get(header.id)?.index !== index) return row;
    if (header.type !== sourceKinds[change.kind]) throw Error(`归档图元类型与预览不一致：${change.id}`);
    try {
      const fields: Fields = JSON.parse(row.slice(delimiter + 2, end));
      const original = originals.get(change.id);
      if (original?.layer !== undefined && fields.layerId !== original.layer) throw Error('图层与预览不一致');
      if (original?.net !== undefined && (fields.netName ?? '') !== original.net) throw Error('网络与预览不一致');
      applyChange(change, fields);
      outstanding.delete(change.id);
      return `${row.slice(0, delimiter + 2)}${change.after ? JSON.stringify(fields) : ''}${tail}`;
    } catch (error) {
      throw Error(`处理归档图元 ${change.id} 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  if (matchingDocuments !== 1) throw Error('归档未包含唯一的目标 PCB');
  if (outstanding.size) throw Error(`归档缺少 ${outstanding.size} 个计划图元，例如 ${outstanding.keys().next().value}`);
  return updated.filter(row => row !== null).join('\n');
}

export interface OfflineDogleg { id: string; points: Point[] }

export function insertArchiveDoglegs(source: string, snapshot: Plan['original'], doglegs: OfflineDogleg[]) {
  const boardId = snapshot.document.split('/').at(-1);
  const originals = new Map(snapshot.items.map(item => [item.id, item]));
  const changes: Change[] = doglegs.map(({ id, points }) => {
    const original = originals.get(id);
    if (original?.kind !== 'line' || original.locked || original.geometry.type !== 'segment' ||
        points.length < 3 || distance(points[0], original.geometry.a) > EPS ||
        distance(points[points.length - 1], original.geometry.b) > EPS ||
        points.slice(1).some((p, i) => distance(p, points[i]) < 0.1)) {
      throw Error(`离线改线需要保留有效走线的原端点：${id}`);
    }
    return { id, kind: 'line', before: original.geometry, after: { type: 'segment', a: points[0], b: points[1] } };
  });
  const rewritten = rewriteArchivePcb(source, { original: snapshot, changes, issues: [] });
  const paths = new Map(doglegs.map(path => [path.id, path]));
  const latest = new Map<string, { index: number; ticket: number; fields: Fields }>();
  const rows = rewritten.split('\n');
  let ticket = 0, active = false;
  for (let index = 0; index < rows.length; index++) {
    const content = rows[index].trimEnd();
    const split = content.indexOf('||');
    if (split < 0) continue;
    const h = JSON.parse(content.slice(0, split));
    ticket = Math.max(ticket, Number(h.ticket) || 0);
    const body = content.slice(split + 2, content.endsWith('|') ? -1 : undefined);
    if (h.type === 'DOCHEAD') {
      const head = JSON.parse(body);
      active = head.docType === 'PCB' && head.uuid === boardId;
    } else if (active && h.type === 'LINE' && paths.has(h.id) && body) {
      const previous = latest.get(h.id);
      if (!previous || h.ticket >= previous.ticket) latest.set(h.id, { index, ticket: h.ticket, fields: JSON.parse(body) });
    }
  }
  if (latest.size !== paths.size) throw Error('归档缺少待改线的图元');
  const replacements: Record<string, string[]> = {};
  for (const [id, { index, fields }] of latest) {
    const points = paths.get(id)!.points;
    replacements[id] = [id];
    for (let i = 2; i < points.length; i++) {
      const newId = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
      const [a, b] = points.slice(i - 1, i + 1);
      const record = { ...fields, startX: a.x, startY: a.y, endX: b.x, endY: b.y };
      replacements[id].push(newId);
      rows[index] += `\n${JSON.stringify({ type: 'LINE', ticket: ++ticket, id: newId })}||${JSON.stringify(record)}|`;
    }
  }
  return { source: rows.join('\n'), replacements };
}

