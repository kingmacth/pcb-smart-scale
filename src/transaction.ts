import { errorText } from './adapter';
import { chooseRouteRemovals, componentConflicts, newCleanupViolations, type ComponentConflict, type RouteRemoval } from './drc-cleanup';
import { distance, sameGeometry, sub } from './geometry';
import { DIMENSION_TOLERANCE, EPS, MIL_MM, MULTI, fingerprint, type Change, type Contact, type Item, type Plan, type Snapshot } from './model';
import { contacts, isTrace, lostContacts, missingNativeContacts, reconnect, removableUnroutableLines } from './topology';

export interface Port {
  ensureDocument(document: string): Promise<void>;
  read(status?: (message: string) => void, recovery?: Snapshot): Promise<Snapshot>;
  readRoutes?(): Promise<Item[]>;
  write(id: string, kind: Change['kind'], geometry: Change['before']): Promise<void>;
  removeLine(id: string): Promise<void>;
  removeLines?(ids: string[]): Promise<void>;
  removeVias?(ids: string[]): Promise<void>;
  restoreLine(item: Item): Promise<string>;
  restoreVia?(item: Item): Promise<string>;
  rebuild(): Promise<void>;
  drc(): Promise<IPCB_DrcViolation[]>;
  ratlines?(): Promise<IPCB_Ratline[]>;
  beginGroup?(): Promise<string | undefined>;
  commitGroup?(group: string): Promise<boolean>;
  rollbackGroup?(group: string): Promise<boolean>;
  undoGroup?(): Promise<boolean>;
}

export interface Journal {
  document: string;
  original: Snapshot;
  changes: Change[];
  ids: Record<string, string>;
  attempted: number;
  cleanup?: Change[];
  repour: boolean;
  state: 'writing' | 'committed' | 'restoring';
  finalFingerprint?: string;
  group?: string;
  nativeCommitted?: boolean;
  nativeGroups?: number;
  routeIdentityChanged?: boolean;
}

export interface Progress {
  phase: string;
  done: number;
  total: number;
  failed: number;
}

export interface Result {
  status: '完成' | '已回滚' | '需恢复' | '已撤销';
  message: string;
  actual?: Snapshot;
  beforeDrc?: IPCB_DrcViolation[];
  afterDrc?: IPCB_DrcViolation[];
  newDrc?: IPCB_DrcViolation[];
  lost?: Contact[];
  newRatlines?: IPCB_Ratline[];
  remainingRatlines?: IPCB_Ratline[];
  removedRoutes?: RouteRemoval[];
  removedUnroutable?: Array<{ originalId: string; item: Item; reason: string }>;
  removedContacts?: Contact[];
  componentConflicts?: ComponentConflict[];
  terminalRetained?: number;
  manualReview?: boolean;
  processed?: number;
  routingIssues?: Plan['issues'];
  reorganizedNets?: string[];
  restoredLineIds?: Record<string, string>;
}

export interface Hooks {
  save(journal: Journal | null): void;
  progress(state: Progress): void;
  cancelled(): boolean;
}

function matches(kind: Item['kind'], before: Item['geometry'], after: Item['geometry'], ySign: Snapshot['ySign']): boolean {
  return sameGeometry(before, after, ySign) ||
    ['pad', 'via', 'text'].includes(kind) && before.type === 'point' && after.type === 'point' &&
    distance(before.at, after.at) <= 0.075;
}

function equivalentRoute(original: Item, candidate: Item): boolean {
  return candidate.kind === original.kind && candidate.net === original.net && candidate.layer === original.layer &&
    candidate.width === original.width && candidate.invariant === original.invariant && candidate.locked === original.locked;
}

function routeAt(item: Item, target: Item['geometry'], ySign: Snapshot['ySign']): boolean {
  const g = item.geometry;
  return matches(item.kind, target, g, ySign) || item.kind === 'line' && g.type === 'segment' &&
    matches(item.kind, target, { type: 'segment', a: g.b, b: g.a }, ySign);
}

function coversTrace(source: Item, target: Item['geometry'], items: Item[]): boolean {
  if (source.kind !== 'line' || target.type !== 'segment') return false;
  const axis = sub(target.b, target.a);
  const length = Math.hypot(axis.x, axis.y);
  if (length <= EPS) return false;
  const spans: Array<[number, number]> = [];
  for (const item of items) {
    const g = item.geometry;
    if (g.type !== 'segment' || !equivalentRoute(source, item)) continue;
    const a = sub(g.a, target.a), b = sub(g.b, target.a);
    if ([a, b].some(p => Math.abs(p.x * axis.y - p.y * axis.x) > EPS * length)) continue;
    const from = (a.x * axis.x + a.y * axis.y) / length;
    const to = (b.x * axis.x + b.y * axis.y) / length;
    spans.push([Math.min(from, to), Math.max(from, to)]);
  }
  let reach = 0;
  for (const [from, to] of spans.sort(([a], [b]) => a - b)) {
    if (from > reach + EPS) break;
    reach = Math.max(reach, to);
    if (reach >= length - EPS) return true;
  }
  return false;
}

function verifyItems(expected: Item[], actual: Snapshot, remap: Record<string, string> = {}): void {
  // getAllPinsByPrimitiveId rounds global pad positions to 0.1 mil on 4.1.140.
  const pinTolerance = 0.15;
  if (expected.length !== actual.items.length) throw Error(`图元数量变化：预计 ${expected.length}，实际 ${actual.items.length}`);
  const byId = new Map(actual.items.map(p => [p.id, p]));
  for (const p of expected) {
    const q = byId.get(remap[p.id] ?? p.id);
    const geometryMatches = q && matches(p.kind, p.geometry, q.geometry, actual.ySign);
    if (!q || p.kind !== q.kind || p.label !== q.label || p.layer !== q.layer || p.net !== q.net || p.locked !== q.locked ||
        p.invariant !== q.invariant || p.width !== q.width || !geometryMatches) {
      throw Error(`写后核对失败：${p.label ?? p.id}（${p.kind}）`);
    }
    if (!p.pins) continue;
    const pins = new Map(q.pins?.map(pin => [pin.id, pin]));
    if (pins.size !== p.pins.length) throw Error(`元件焊盘数量变化：${p.label ?? p.id}`);
    for (const pin of p.pins) {
      const current = pins.get(pin.id);
      const positionsMatch = current && pin.geometry.type === 'point' && current.geometry.type === 'point' &&
        distance(pin.geometry.at, current.geometry.at) <= pinTolerance;
      if (!current || current.net !== pin.net || current.layer !== pin.layer || current.label !== pin.label ||
          current.invariant !== pin.invariant || !positionsMatch) {
        throw Error(`实际焊盘位置、网络或封装属性与预计不符：${p.label ?? p.id} / ${pin.label ?? pin.id}`);
      }
      if (pin.geometry.type === 'point' && current.geometry.type === 'point' && q.geometry.type === 'point' && p.geometry.type === 'point' &&
          distance(sub(pin.geometry.at, p.geometry.at), sub(current.geometry.at, q.geometry.at)) > pinTolerance) {
        throw Error(`封装内相对位置变化：${p.label ?? p.id} / ${pin.label ?? pin.id}`);
      }
    }
  }
}

export function drcDelta(before: IPCB_DrcViolation[], after: IPCB_DrcViolation[]): IPCB_DrcViolation[] {
  function key(v: IPCB_DrcViolation) {
    const objects = [v.obj1, v.obj2].filter(Boolean).sort();
    return JSON.stringify([v.ruleName, v.errorType, v.layerIds.slice().sort(), objects,
      objects.length ? null : v.position]);
  }
  const counts = new Map<string, number>();
  for (const v of before) counts.set(key(v), (counts.get(key(v)) ?? 0) + 1);
  return after.filter(v => {
    const k = key(v), count = counts.get(k) ?? 0;
    if (count) counts.set(k, count - 1);
    return !count;
  });
}

function increasedRatlines(before: IPCB_Ratline[], after: IPCB_Ratline[]): IPCB_Ratline[] {
  const counts = new Map<string, number>();
  for (const line of before) counts.set(line.net, 1 + (counts.get(line.net) ?? 0));
  return after.filter(line => {
    const remaining = counts.get(line.net) ?? 0;
    counts.set(line.net, remaining - 1);
    return remaining <= 0;
  });
}

export async function restore(port: Port, journal: Journal, hooks: Hooks, strict = true): Promise<{ actual: Snapshot; ids: Record<string, string> }> {
  await port.ensureDocument(journal.document);
  let canUndoNative = true;
  if (journal.group && journal.state !== 'committed') {
    let native = false;
    try { native = await port.rollbackGroup?.(journal.group) === true; } catch { /* verify and attempt snapshot recovery */ }
    journal.group = undefined;
    canUndoNative = native;
    hooks.save(journal);
    if (native) {
      try {
        const actual = await port.read();
        verifyItems(journal.original.items, actual);
        hooks.save(null);
        return { actual, ids: {} };
      } catch {
        // Some delete operations are not replayed by the native command group.
      }
    }
  }
  let current = await port.read(undefined, journal.original);
  if (strict && journal.state === 'committed' && journal.finalFingerprint !== fingerprint(current)) {
    throw Error('缩放后 PCB 已有其他修改。请使用独立工程备份恢复，避免覆盖后续改动');
  }
  if (canUndoNative && journal.nativeCommitted && port.undoGroup) {
    journal.state = 'restoring';
    let undone = true;
    for (let count = journal.nativeGroups ?? 1; count > 0 && undone; count--) {
      await port.ensureDocument(journal.document);
      journal.nativeGroups = count - 1;
      journal.nativeCommitted = count > 1;
      hooks.save(journal);
      try { undone = await port.undoGroup(); } catch { undone = false; }
    }
    journal.nativeGroups = 0;
    journal.nativeCommitted = false;
    hooks.save(journal);
    if (undone) {
      try {
        const actual = await port.read();
        verifyItems(journal.original.items, actual);
        hooks.save(null);
        return { actual, ids: {} };
      } catch {
        // Rebuild deleted items from the snapshot if the editor only partially undid the groups.
      }
    }
    current = await port.read(undefined, journal.original);
  }
  const byId = new Map(current.items.map(p => [p.id, p]));
  const original = new Map(journal.original.items.map(p => [p.id, p]));
  const restoredIds = new Set(Object.values(journal.ids));
  if (journal.routeIdentityChanged && current.items.some(p => !original.has(p.id) && !restoredIds.has(p.id))) {
    throw Error('EDA 已重组布线，当前无法逐一还原。请使用执行前工程备份恢复');
  }
  const attemptedById = new Map(journal.changes.slice(0, journal.attempted).map(change => [change.id, change]));
  const cleaned = new Map(journal.cleanup?.map(change => [change.id, change.before]));
  for (const change of journal.cleanup ?? []) {
    attemptedById.set(change.id, { ...change, before: original.get(change.id)!.geometry });
  }
  const attempted = [...attemptedById.values()];
  for (const change of attempted) {
    const present = byId.get(journal.ids[change.id] ?? change.id);
    if (!present && change.after) {
      throw Error(`EDA 已移除或替换 ${change.kind} 图元 ${change.id}。请导出执行前备份恢复，避免继续写入残缺 PCB`);
    }
    const intermediate = cleaned.get(change.id);
    if (strict && present && !matches(change.kind, present.geometry, change.before, current.ySign) &&
        (!intermediate || !matches(change.kind, present.geometry, intermediate, current.ySign)) &&
        (!change.after || !matches(change.kind, present.geometry, change.after, current.ySign))) {
      throw Error(`图元状态与变更记录不一致：${change.id}`);
    }
  }
  journal.state = 'restoring';
  hooks.save(journal);
  for (let i = attempted.length - 1; i >= 0; i--) {
    const change = attempted[i];
    hooks.progress({ phase: '恢复原始图元', done: attempted.length - 1 - i, total: attempted.length, failed: 0 });
    await port.ensureDocument(journal.document);
    const present = byId.get(journal.ids[change.id] ?? change.id);
    if (!present && !change.after) {
      const item = original.get(change.id)!;
      if (item.kind === 'via' && !port.restoreVia) throw Error(`缺少恢复过孔的接口：${item.id}`);
      journal.ids[change.id] = item.kind === 'via' ? await port.restoreVia!(item) : await port.restoreLine(item);
      hooks.save(journal);
    } else if (present && !matches(change.kind, present.geometry, change.before, current.ySign)) {
      await port.write(present.id, change.kind, change.before);
    }
  }
  if (journal.repour) { await port.ensureDocument(journal.document); await port.rebuild(); }
  const actual = await port.read();
  verifyItems(journal.original.items, actual, journal.ids);
  hooks.save(null);
  return { actual, ids: journal.ids };
}

export async function execute(port: Port, plan: Plan, hooks: Hooks): Promise<Result> {
  if (plan.issues.some(i => i.level === 'block')) throw Error('预览含阻止执行的问题');
  if (!plan.changes.length) throw Error('预览没有待执行的变更');
  const { original, settings } = plan;
  const layoutFirst = settings.mode !== 'layout' && settings.layoutFirst;
  const cleanupEnabled = settings.mode !== 'layout' && settings.drc && settings.cleanupDrcRoutes;
  const current = await port.read();
  if (fingerprint(current) !== fingerprint(original)) throw Error('PCB 与预览快照不一致，请重新读取并预览');
  if (hooks.cancelled()) throw Error('操作已取消');
  const routingIssues: Plan['issues'] = [];
  const originals = new Map(original.items.map(p => [p.id, p]));
  const routeItem = (p: Item) => p.kind === 'via' || isTrace(p, original);
  const outlineIds = new Set(original.outline.ids);
  const layoutItem = (p: Item) => p.kind === 'component' || p.kind === 'pad' || outlineIds.has(p.id) ||
    p.kind === 'fill' && p.layer === MULTI;
  function routeReview(message: string, id?: string) {
    routingIssues.push({ level: 'review', message, ids: id ? [id] : undefined, net: id ? originals.get(id)?.net : undefined });
  }
  async function inspect<T>(message: string, run: () => Promise<T>): Promise<T | undefined> {
    try { return await run(); } catch (error) {
      if (!layoutFirst) throw error;
      routeReview(`${message}：${errorText(error)}`);
      return undefined;
    }
  }
  const beforeDrc = settings.drc ? await inspect(
    cleanupEnabled ? '缩放前 DRC 未完成，已跳过自动清理' : '缩放前 DRC 未完成', () => port.drc(),
  ) : undefined;
  const beforeRatlines = port.ratlines ? await inspect('缩放前飞线未能读取', () => port.ratlines!()) : undefined;
  if (hooks.cancelled()) throw Error('操作已取消');
  const first = new Set(['component', 'pad', 'via']);
  const order = (change: Change) => layoutFirst ?
    layoutItem(originals.get(change.id)!) ? 0 : !routeItem(originals.get(change.id)!) ? 1 : change.kind === 'via' ? 2 : 3 :
    !change.after ? 2 : first.has(change.kind) ? 0 : 1;
  const changes = plan.changes.map(change => ({ ...change })).sort((a, b) => order(a) - order(b));
  const journal: Journal = { document: original.document, original, changes, ids: {}, attempted: 0, repour: false, state: 'writing' };
  let afterDrc: IPCB_DrcViolation[] | undefined, newDrc: IPCB_DrcViolation[] | undefined, lost: Contact[] | undefined;
  let newRatlines: IPCB_Ratline[] | undefined;
  let remainingRatlines: IPCB_Ratline[] | undefined;
  let removedRoutes: RouteRemoval[] | undefined, removedContacts: Contact[] | undefined;
  let removedUnroutable: Result['removedUnroutable'];
  const expected = plan.predicted.map(p => ({ ...p }));
  const affected = new Map(changes.map(c => [c.id, c]));
  let layoutVerified = false;
  let poursReady = !original.items.some(p => p.kind === 'pour');
  const aliases = new Map<string, string>();
  const eligibleUnroutable = removableUnroutableLines(original, settings);
  const plannedUnroutable = new Map((plan.unroutableLines ?? []).flatMap(issue =>
    (issue.ids ?? []).filter(id => eligibleUnroutable.has(id)).map(id => [id, issue.message] as const)));
  const failedWrites = new Map<string, string>();
  const routingConflicts = new Map<string, string>();
  const skipped = new Set<string>();
  const reorganizedNets = new Set<string>();
  function verifyLayout(actual: Snapshot) {
    if (layoutFirst) verifyItems(expected.filter(layoutItem), { ...actual, items: actual.items.filter(layoutItem) });
    if (!settings.outline) return;
    const { minX, maxX, minY, maxY } = actual.outline.box;
    if (Math.abs(maxX - minX - settings.width / MIL_MM) > DIMENSION_TOLERANCE ||
        Math.abs(maxY - minY - settings.height / MIL_MM) > DIMENSION_TOLERANCE) throw Error('实际板框误差超过 0.01 mm');
  }
  hooks.save(journal);
  async function startGroup() {
    if (port.beginGroup) {
      journal.group = await port.beginGroup();
      hooks.save(journal);
    }
  }
  async function commitGroup() {
    if (hooks.cancelled() && !layoutVerified) throw Error('操作已取消');
    await port.ensureDocument(original.document);
    if (!journal.group) return;
    if (!await port.commitGroup?.(journal.group)) throw Error('编辑器未能提交命令组');
    journal.group = undefined;
    journal.nativeCommitted = true;
    journal.nativeGroups = (journal.nativeGroups ?? 0) + 1;
    hooks.save(journal);
  }
  try {
    await startGroup();
    async function write(change: Change, index: number, bestEffort = false) {
      if (hooks.cancelled() && !bestEffort) throw Error('操作已取消');
      await port.ensureDocument(original.document);
      journal.attempted = index + 1;
      hooks.save(journal);
      hooks.progress({ phase: `写入 ${change.kind}`, done: index, total: changes.length, failed: 0 });
      try {
        if (change.after) await port.write(change.id, change.kind, change.after);
        else await port.removeLine(change.id);
      } catch (error) {
        if (!bestEffort || !change.after) throw Error(`编辑器写入 ${change.kind} 图元 ${change.id} 失败：${errorText(error)}`);
        const source = originals.get(change.id)!;
        if (!routeItem(source)) {
          routeReview(`该图元留待人工检查：${errorText(error)}`, change.id);
          return;
        }
        await port.ensureDocument(original.document);
        const inventory = await inspect('未能识别 EDA 重组后的走线或过孔', async () =>
          port.readRoutes ? await port.readRoutes() : (await port.read()).items);
        const occupied = new Set(aliases.values());
        const candidates = (inventory ?? []).filter(p => equivalentRoute(source, p) &&
          (p.id === source.id || !originals.has(p.id) && !occupied.has(p.id)));
        const originalStillPresent = inventory?.some(p => p.id === source.id);
        const target = candidates.filter(p => routeAt(p, change.after!, original.ySign));
        const prior = candidates.filter(p => p.id !== source.id && routeAt(p, change.before, original.ySign));
        if (target.length === 1 && (!originalStillPresent || target[0].id === source.id)) {
          aliases.set(change.id, target[0].id);
          journal.routeIdentityChanged ||= target[0].id !== change.id;
          return;
        }
        if (!originalStillPresent && coversTrace(source, change.after, inventory ?? [])) return;
        if (!originalStillPresent && prior.length === 1) {
          await port.ensureDocument(original.document);
          try {
            await port.write(prior[0].id, change.kind, change.after);
            aliases.set(change.id, prior[0].id);
            journal.routeIdentityChanged = true;
            return;
          } catch (retryError) {
            failedWrites.set(change.id, `同网络换号图元写入失败：${errorText(retryError)}`);
            return;
          }
        }
        failedWrites.set(change.id, errorText(error));
      }
    }
    let index = 0;
    if (layoutFirst) {
      while (index < changes.length && order(changes[index]) === 0) {
        await write(changes[index], index);
        index++;
      }
      verifyLayout(await port.read());
      await commitGroup();
      verifyLayout(await port.read());
      layoutVerified = true;
      if (index < changes.length && !hooks.cancelled()) await startGroup();
      while (index < changes.length && order(changes[index]) === 1 && !hooks.cancelled()) {
        await write(changes[index], index, true);
        index++;
      }
      while (index < changes.length && changes[index].kind === 'via' && !hooks.cancelled()) {
        await write(changes[index], index, true);
        index++;
      }
      if (index < changes.length && !hooks.cancelled() && settings.reconnect) {
        const placed = await port.read();
        verifyLayout(placed);
        const byId = new Map(placed.items.map(p => [p.id, p]));
        const targets = expected.map(p => first.has(p.kind) ? { ...(byId.get(aliases.get(p.id) ?? p.id) ?? p), id: p.id } : { ...p });
        const input = new Set(settings.mode === 'groups' ? settings.groups.flat() : []);
        const issues: Plan['issues'] = [];
        reconnect(original.items, targets, original, p => !affected.has(p.id) || input.has(p.id), issues);
        const blockedRoutes = new Set(issues.filter(issue => issue.level === 'block')
          .flatMap(issue => issue.ids ?? []));
        for (const p of targets) {
          const change = affected.get(p.id);
          if (!change || !isTrace(p, original)) continue;
          if (!input.has(p.id) && blockedRoutes.has(p.id)) {
            skipped.add(p.id);
            routingConflicts.set(p.id, '按实际焊盘和过孔位置重连时出现冲突');
          } else {
            change.after = p.geometry;
          }
        }
        journal.changes = changes.slice();
        hooks.save(journal);
      }
      for (; index < changes.length && !hooks.cancelled(); index++) {
        if (skipped.has(changes[index].id) || plannedUnroutable.has(changes[index].id)) continue;
        await write(changes[index], index, true);
      }
      if (hooks.cancelled()) routeReview('已停止后续布线处理，保留已核对的缩放布局');
    }
    while (!layoutFirst && index < changes.length && first.has(changes[index].kind)) {
      await write(changes[index], index);
      index++;
    }
    if (!layoutFirst && index && settings.mode !== 'layout') {
      hooks.progress({ phase: '重读实际焊盘和过孔位置', done: index, total: changes.length, failed: 0 });
      const placed = await port.read();
      const byId = new Map(placed.items.map(p => [p.id, p]));
      const piece = expected.filter(p => first.has(p.kind));
      verifyItems(piece, { ...placed, items: placed.items.filter(p => first.has(p.kind)) });
      for (const p of piece) {
        p.geometry = byId.get(p.id)!.geometry;
        p.pins = byId.get(p.id)!.pins;
      }
      if (settings.tracks && settings.reconnect) {
        const input = new Set(settings.groups.flat());
        const issues: Plan['issues'] = [];
        reconnect(original.items, expected, original, p => !affected.has(p.id) || settings.mode === 'groups' && input.has(p.id), issues);
        const blocker = issues.find(issue => issue.level === 'block');
        if (blocker) throw Error(blocker.message);
        for (const p of expected) {
          const change = affected.get(p.id);
          if (change && isTrace(p, original)) change.after = p.geometry;
        }
      }
    }
    for (; !layoutFirst && index < changes.length && (changes[index].after || !port.removeLines); index++) await write(changes[index], index);
    if (!layoutFirst && index < changes.length) {
      if (hooks.cancelled() && !layoutFirst) throw Error('操作已取消');
      await port.ensureDocument(original.document);
      journal.attempted = changes.length;
      hooks.save(journal);
      hooks.progress({ phase: '批量删除已确认的直走线', done: index, total: changes.length, failed: 0 });
      await port.removeLines!(changes.slice(index).map(change => change.id));
    }
    let fallbackBatch: NonNullable<Result['removedUnroutable']> = [];
    if (layoutFirst && !hooks.cancelled() && (eligibleUnroutable.size || failedWrites.size || routingConflicts.size)) {
      await commitGroup();
      const readback = await port.read();
      verifyLayout(readback);
      const readById = new Map(readback.items.map(p => [p.id, p]));
      const claimed = new Set<string>();
      const unsuccessful = new Map([...failedWrites, ...plannedUnroutable, ...routingConflicts]);
      for (const change of changes) {
        if (!change.after || !eligibleUnroutable.has(change.id) || unsuccessful.has(change.id)) continue;
        const source = originals.get(change.id)!;
        const existing = readById.get(aliases.get(change.id) ?? change.id);
        if (existing && equivalentRoute(source, existing) && routeAt(existing, change.after, readback.ySign)) continue;
        unsuccessful.set(change.id, '回读走线未达到目标几何');
      }
      for (const [id, reason] of unsuccessful) {
        const source = originals.get(id)!;
        const target = affected.get(id)?.after;
        const existing = readById.get(aliases.get(id) ?? id);
        const forced = plannedUnroutable.has(id) || routingConflicts.has(id);
        if (!forced && target && (existing ? equivalentRoute(source, existing) && routeAt(existing, target, readback.ySign) :
          coversTrace(source, target, readback.items))) continue;
        if (!eligibleUnroutable.has(id)) {
          routeReview(`图元留待人工检查：${reason}`, id);
          continue;
        }
        const otherOwners = !existing && original.items.some(p => p.id !== id &&
          equivalentRoute(source, p) && routeAt(p, source.geometry, original.ySign));
        const prior = existing ? [existing] : otherOwners ? [] :
          readback.items.filter(p => !originals.has(p.id) && routeAt(p, source.geometry, readback.ySign));
        const matches = prior.filter(p => !p.locked && equivalentRoute(source, p));
        if (matches.length !== 1 || claimed.has(matches[0].id)) {
          routeReview(`无法确认待删除的线段：${reason}`, id);
          continue;
        }
        claimed.add(matches[0].id);
        fallbackBatch.push({ originalId: id, item: matches[0], reason });
      }
      if (fallbackBatch.length && !hooks.cancelled()) {
        await startGroup();
        await port.ensureDocument(original.document);
        journal.cleanup ??= [];
        journal.cleanup.push(...fallbackBatch.map(({ item, originalId }) => ({
          id: originalId, kind: 'line' as const, before: item.geometry, after: null,
        })));
        journal.routeIdentityChanged ||= fallbackBatch.some(({ item, originalId }) => item.id !== originalId);
        hooks.save(journal);
        hooks.progress({ phase: `删除无法处理的直走线（${fallbackBatch.length} 条）`,
          done: changes.length, total: changes.length, failed: 0 });
        await inspect('部分直走线未能删除', async () => {
          if (port.removeLines) await port.removeLines(fallbackBatch.map(({ item }) => item.id));
          else for (const { item } of fallbackBatch) {
            if (hooks.cancelled()) break;
            await port.ensureDocument(original.document);
            await port.removeLine(item.id);
          }
        });
      } else fallbackBatch = [];
    }
    if (plan.requiresRepour || fallbackBatch.length && settings.repour && original.canRepour && !poursReady) {
      if (hooks.cancelled() && !layoutFirst) throw Error('操作已取消');
      await port.ensureDocument(original.document);
      journal.repour = true;
      hooks.save(journal);
      hooks.progress({ phase: '重新铺铜', done: changes.length, total: changes.length, failed: 0 });
      poursReady = !!await inspect('重新铺铜未完成', async () => { await port.rebuild(); return true; });
    }
    hooks.progress({ phase: '回读 PCB 并检查物理连接', done: changes.length, total: changes.length, failed: 0 });
    let actual = await port.read();
    if (!layoutFirst) verifyItems(expected, actual);
    verifyLayout(actual);
    // The editor's DRC may see the previous board until the native group is committed.
    if (cleanupEnabled || layoutFirst) {
      await commitGroup();
      actual = await port.read();
      if (layoutFirst) verifyLayout(actual);
      else verifyItems(expected, actual);
    }
    const fallbackIds = new Set<string>();
    if (fallbackBatch.length) {
      const present = new Set(actual.items.map(p => p.id));
      removedUnroutable = fallbackBatch.filter(({ item }) => !present.has(item.id));
      for (const { originalId } of removedUnroutable) fallbackIds.add(originalId);
      for (const { originalId } of fallbackBatch) {
        if (!fallbackIds.has(originalId)) routeReview('编辑器未确认删除该直走线', originalId);
      }
    }
    const retainedContacts = plan.contacts.filter(c => !fallbackIds.has(c.a) && !fallbackIds.has(c.b));
    removedContacts = plan.contacts.filter(c => fallbackIds.has(c.a) || fallbackIds.has(c.b));
    lost = [...lostContacts(retainedContacts.filter(c => !c.nativeOnly), contacts(actual.items, actual)),
      ...missingNativeContacts(retainedContacts, actual.items)];
    if (settings.drc) {
      hooks.progress({ phase: '执行缩放后 DRC', done: changes.length, total: changes.length, failed: 0 });
      afterDrc = await inspect('缩放后 DRC 未完成', () => port.drc());
      newDrc = beforeDrc && afterDrc ? drcDelta(beforeDrc, afterDrc) : undefined;
    }
    if (cleanupEnabled && (layoutFirst || !lost.length) && poursReady && beforeDrc && afterDrc && !hooks.cancelled()) {
      const unverifiedRoutes = new Set(actual.items.filter(item => {
        if (!routeItem(item)) return false;
        const source = originals.get(item.id);
        const geometry = affected.get(item.id)?.after ?? source?.geometry;
        return !geometry || !routeAt(item, geometry, actual.ySign);
      }).map(item => item.id));
      const eligible = newCleanupViolations(original, actual, beforeDrc, afterDrc)
        .filter(v => !unverifiedRoutes.has(v.obj1) && (!v.obj2 || !unverifiedRoutes.has(v.obj2)));
      const selected = chooseRouteRemovals(actual, { ...settings,
        vias: settings.vias && !!port.removeVias && !!port.restoreVia,
      }, eligible);
      if (selected.length) {
        const removedIds = new Set(selected.map(({ item }) => item.id));
        const retained = expected.filter(p => !removedIds.has(p.id));
        const requiresRepour = actual.items.some(p => p.kind === 'pour');
        if (requiresRepour && (!settings.repour || !actual.canRepour)) throw Error('清理布线需要自动重新铺铜');
        await startGroup();
        for (const kind of ['line', 'via'] as const) {
          const batch = selected.filter(({ item }) => item.kind === kind);
          if (!batch.length) continue;
          if (hooks.cancelled()) {
            if (layoutFirst) break;
            throw Error('操作已取消');
          }
          await port.ensureDocument(original.document);
          journal.cleanup ??= [];
          journal.cleanup.push(...batch.map(({ item }) => ({
            id: item.id, kind, before: item.geometry, after: null,
          })));
          journal.repour ||= requiresRepour;
          hooks.save(journal);
          const ids = batch.map(({ item }) => item.id);
          hooks.progress({ phase: `删除 DRC 冲突${kind === 'line' ? '走线' : '过孔'}（${ids.length} 项）`,
            done: changes.length, total: changes.length, failed: 0 });
          await inspect('部分 DRC 冲突图元未能删除', async () => {
            if (kind === 'via') await port.removeVias!(ids);
            else if (port.removeLines) await port.removeLines(ids);
            else for (const id of ids) {
              if (hooks.cancelled()) break;
              await port.ensureDocument(original.document);
              await port.removeLine(id);
            }
          });
        }
        if (hooks.cancelled() && !layoutFirst) throw Error('操作已取消');
        if (requiresRepour) {
          await port.ensureDocument(original.document);
          hooks.progress({ phase: '清理后重新铺铜', done: changes.length, total: changes.length, failed: 0 });
          await inspect('清理后重新铺铜未完成', () => port.rebuild());
        }
        actual = await port.read();
        if (layoutFirst) verifyLayout(actual);
        else {
          verifyItems(retained, actual);
          expected.splice(0, expected.length, ...retained);
        }
        const actualIds = new Set(actual.items.map(p => p.id));
        removedRoutes = selected.filter(({ item }) => !actualIds.has(item.id));
        removedIds.clear();
        for (const { item } of removedRoutes) removedIds.add(item.id);
        removedContacts.push(...retainedContacts.filter(c => removedIds.has(c.a) || removedIds.has(c.b)));
        const stillPresent = retainedContacts.filter(c => !removedIds.has(c.a) && !removedIds.has(c.b));
        lost = [...lostContacts(stillPresent.filter(c => !c.nativeOnly), contacts(actual.items, actual)),
          ...missingNativeContacts(stillPresent, actual.items)];
      }
    }
    async function readRatlines() {
      if (!port.ratlines) return;
      remainingRatlines = await inspect('缩放后飞线未能读取', () => port.ratlines!());
      if (remainingRatlines && beforeRatlines) newRatlines = increasedRatlines(beforeRatlines, remainingRatlines);
    }
    if (!cleanupEnabled) await readRatlines();
    if (!layoutFirst && settings.mode !== 'layout' && (lost.length ||
        !cleanupEnabled && !settings.keepDrcIssues && (newDrc?.length || newRatlines?.length))) {
      throw Error(`新增 DRC ${newDrc?.length ?? 0} 项，失去已核对接触 ${lost.length} 处，新增飞线 ${newRatlines?.length ?? 0} 条`);
    }
    await commitGroup();
    const final = await port.read();
    if (layoutFirst) verifyLayout(final);
    else verifyItems(expected, final);
    const deleted = new Set([...fallbackIds, ...(removedRoutes ?? []).map(({ item }) => item.id)]);
    if (!layoutFirst && settings.mode !== 'layout' &&
        missingNativeContacts(plan.contacts.filter(c => !deleted.has(c.a) && !deleted.has(c.b)), final.items).length) {
      throw Error('命令组提交后，EDA 无法确认原有偏心接触');
    }
    if (settings.drc && (removedRoutes?.length || layoutFirst && journal.cleanup?.some(c => !fallbackIds.has(c.id)))) {
      hooks.progress({ phase: '执行清理后 DRC', done: changes.length, total: changes.length, failed: 0 });
      afterDrc = await inspect('清理后 DRC 未完成', () => port.drc());
      newDrc = beforeDrc && afterDrc ? drcDelta(beforeDrc, afterDrc) : undefined;
    }
    if (cleanupEnabled) await readRatlines();
    if (hooks.cancelled() && !layoutFirst) throw Error('操作已取消');
    let processed = new Set([...changes.map(c => c.id), ...deleted]).size;
    if (layoutFirst) {
      const known = new Map(final.items.map(p => [p.id, p]));
      const reported = new Set(routingIssues.flatMap(issue => issue.ids ?? []));
      const replacements = new Map<string, string>();
      const claimed = new Set<string>();
      const newRoutes = final.items.filter(p => routeItem(p) && !originals.has(p.id));
      for (const p of newRoutes) if (p.net) reorganizedNets.add(p.net);
      journal.routeIdentityChanged ||= newRoutes.length > 0;
      for (const p of original.items.filter(routeItem)) {
        if (deleted.has(p.id) || known.has(p.id)) continue;
        journal.routeIdentityChanged = true;
        if (p.net) reorganizedNets.add(p.net);
        const target = affected.get(p.id)?.after ?? p.geometry;
        const equivalent = newRoutes.filter(q => !claimed.has(q.id) &&
          equivalentRoute(p, q) && routeAt(q, target, final.ySign));
        if (equivalent.length === 1) {
          replacements.set(p.id, equivalent[0].id);
          claimed.add(equivalent[0].id);
        }
      }
      const completed = new Set(deleted);
      for (const change of changes) {
        const source = originals.get(change.id)!;
        if (layoutItem(source)) { completed.add(change.id); continue; }
        const item = known.get(replacements.get(change.id) ?? change.id);
        if (change.after && (item && equivalentRoute(source, item) && routeAt(item, change.after, final.ySign) ||
            routeItem(source) && coversTrace(source, change.after, final.items))) completed.add(change.id);
        if (completed.has(change.id) || reported.has(change.id)) continue;
        routeReview('实际布线未达到预览位置，按网络人工检查', change.id);
      }
      processed = completed.size;
      const retained = plan.contacts.filter(c => !deleted.has(c.a) && !deleted.has(c.b))
        .map(c => ({ ...c, a: replacements.get(c.a) ?? c.a, b: replacements.get(c.b) ?? c.b }));
      lost = [...lostContacts(retained.filter(c => !c.nativeOnly), contacts(final.items, final)),
        ...missingNativeContacts(retained, final.items)];
    }
    journal.state = 'committed';
    journal.finalFingerprint = fingerprint(final);
    hooks.save(journal);
    const manualReview = !!(routingIssues.length || removedUnroutable?.length || newDrc?.length || newRatlines?.length) || lost.length > 0 ||
      cleanupEnabled && !!(afterDrc?.length || removedRoutes?.length || remainingRatlines?.length);
    return { status: '完成', message: manualReview ? (layoutFirst ? '布局缩放完成，布线余项见处理报告' : '已保留缩放结果，需人工修复报告中的问题') : '已写入并重新读取 PCB',
      actual: final, beforeDrc, afterDrc, newDrc, lost, newRatlines, remainingRatlines, removedRoutes, removedUnroutable, removedContacts,
      componentConflicts: afterDrc && componentConflicts(final, afterDrc),
      routingIssues, reorganizedNets: [...reorganizedNets].sort(),
      manualReview, processed,
      terminalRetained: plan.contacts.filter(c => c.terminal).length -
        [...lost, ...(removedContacts ?? [])].filter(c => c.terminal).length };
  } catch (error) {
    if (layoutVerified) {
      routeReview(`布局已完成，后续布线操作中断：${errorText(error)}`);
      try {
        await port.ensureDocument(original.document);
        if (journal.group) {
          if (!await port.rollbackGroup?.(journal.group)) throw Error('后续布线命令组未能关闭');
          journal.group = undefined;
        }
        const final = await port.read();
        verifyLayout(final);
        journal.routeIdentityChanged = true;
        journal.state = 'committed';
        journal.finalFingerprint = fingerprint(final);
        hooks.save(journal);
        return { status: '完成', message: '布局缩放完成，布线处理中断，余项见处理报告',
          actual: final, beforeDrc, routingIssues, manualReview: true };
      } catch (verifyError) {
        return { status: '需恢复', message: `布局已提交，后续操作无法核对：${errorText(verifyError)}`,
          beforeDrc, routingIssues, manualReview: true };
      }
    }
    const done = journal.attempted;
    hooks.progress({ phase: '执行中止，正在恢复', done, total: changes.length, failed: 1 });
    try {
      const restored = await restore(port, journal, hooks, false);
      return { status: '已回滚', message: errorText(error), actual: restored.actual, restoredLineIds: restored.ids,
        beforeDrc, afterDrc, newDrc, lost, newRatlines };
    } catch (recoveryError) {
      return { status: '需恢复', message: `${errorText(error)}。恢复中断：${errorText(recoveryError)}`, beforeDrc, afterDrc, newDrc, lost, newRatlines };
    }
  }
}
