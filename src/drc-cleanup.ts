import { distance } from './geometry';
import { hasUnknownViaSpan, type Item, type Settings, type Snapshot } from './model';
import { isTrace } from './topology';

export interface RouteRemoval {
  item: Item & { kind: 'line' | 'via' };
  violations: IPCB_DrcViolation[];
}

// Only direct clearance, short and manufacturing violations justify deleting copper.
// Connectivity and network-wide constraints stay in the manual review report.
const removableErrors = new Set([
  'safe spacing', 'other spacing', 'clearance', 'short circuit', 'short',
  'track width', 'line width', 'trace width', 'hole diameter', 'via diameter', 'annular ring',
  '安全间距', '其他间距', '短路', '线宽', '走线宽度', '孔径', '过孔直径', '焊环',
]);

const pairErrors = new Set([
  'safe spacing', 'other spacing', 'clearance', 'short circuit', 'short', '安全间距', '其他间距', '短路',
]);
const errorType = (v: IPCB_DrcViolation) => v.errorType.trim().toLowerCase();

function objectIds(v: IPCB_DrcViolation): string[] {
  return [...new Set([v.obj1, v.obj2].filter((id): id is string => !!id))];
}

export function newCleanupViolations(
  original: Snapshot, actual: Snapshot, before: IPCB_DrcViolation[], after: IPCB_DrcViolation[],
): IPCB_DrcViolation[] {
  const index = (s: Snapshot) => new Map(s.items.flatMap(p => [p, ...(p.pins ?? [])]).map(p => [p.id, p] as const));
  const originalItems = index(original), actualItems = index(actual);
  const byRule = (v: IPCB_DrcViolation) => JSON.stringify([v.ruleName, errorType(v)]);
  const byObject = (v: IPCB_DrcViolation) => JSON.stringify([byRule(v), objectIds(v).sort()]);
  const requiresPeer = (v: IPCB_DrcViolation) => pairErrors.has(errorType(v)) || !!v.obj2Type;
  const hasRequiredIds = (v: IPCB_DrcViolation) => !!v.obj1 && (!requiresPeer(v) || !!v.obj2);
  const seen = new Set<string>();
  const uncertainObjects = new Map<string, Set<string>>();
  const uncertainRules = new Set<string>();
  for (const violation of before) {
    if (!removableErrors.has(errorType(violation))) continue;
    const ids = objectIds(violation), rule = byRule(violation);
    const known = ids.filter(id => originalItems.has(id));
    if (hasRequiredIds(violation) && known.length === ids.length) {
      // Positions, layer subsets and duplicate marker counts can change for the same conflict.
      seen.add(byObject(violation));
    } else if (known.length) {
      const uncertain = uncertainObjects.get(rule) ?? new Set<string>();
      for (const id of known) uncertain.add(id);
      uncertainObjects.set(rule, uncertain);
    } else {
      uncertainRules.add(rule);
    }
  }
  return after.filter(violation => {
    if (!removableErrors.has(errorType(violation)) || !hasRequiredIds(violation) ||
        seen.has(byObject(violation)) || uncertainRules.has(byRule(violation))) return false;
    return objectIds(violation).every(id => {
      const from = originalItems.get(id), to = actualItems.get(id);
      return from && to && from.kind === to.kind && from.net === to.net && from.layer === to.layer &&
        from.width === to.width && from.invariant === to.invariant && !uncertainObjects.get(byRule(violation))?.has(id);
    });
  });
}

export function chooseRouteRemovals(snapshot: Snapshot, settings: Settings, violations: IPCB_DrcViolation[]): RouteRemoval[] {
  if (!snapshot.specialRulesKnown) return [];
  const fixed = new Set([...settings.fixed, ...(settings.mode === 'groups' ? settings.groups.flat() : [])]);
  const protectedNets = new Set([...snapshot.protectedNets, ...settings.protectedNets]);
  const allowed = new Map<string, RouteRemoval['item']>();
  for (const p of snapshot.items) {
    if (p.locked || fixed.has(p.id) || protectedNets.has(p.net ?? '')) continue;
    if (p.kind === 'line' && p.geometry.type === 'segment' && settings.tracks && isTrace(p, snapshot) ||
        p.kind === 'via' && p.geometry.type === 'point' && settings.vias && !hasUnknownViaSpan(p)) {
      allowed.set(p.id, { ...p, kind: p.kind });
    }
  }
  const pending = new Map<number, string[]>();
  const byId = new Map<string, Set<number>>();
  for (const [index, violation] of violations.entries()) {
    if (!removableErrors.has(errorType(violation))) continue;
    const ids = objectIds(violation).filter(id => allowed.has(id));
    if (!ids.length) continue;
    pending.set(index, ids);
    for (const id of ids) {
      if (!byId.has(id)) byId.set(id, new Set());
      byId.get(id)!.add(index);
    }
  }
  const length = (id: string) => {
    const g = allowed.get(id)!.geometry;
    return g.type === 'segment' ? distance(g.a, g.b) : Infinity;
  };
  const chosen: RouteRemoval[] = [];
  const remove = (id: string) => {
    const covered = [...(byId.get(id) ?? [])];
    if (!covered.length) return;
    chosen.push({ item: allowed.get(id)!, violations: covered.map(index => violations[index]) });
    for (const index of covered) {
      for (const other of pending.get(index)!) {
        const entries = byId.get(other)!;
        entries.delete(index);
        if (!entries.size) byId.delete(other);
      }
      pending.delete(index);
    }
  };
  // Resolve mandatory deletions first, then prefer the object that clears the most
  // remaining violations. Preserve vias and longer wires when the coverage ties.
  const mandatory = new Set([...pending.values()].filter(ids => ids.length === 1).flat());
  for (const id of mandatory) remove(id);
  while (byId.size) {
    const [id] = [...byId.keys()].sort((a, b) =>
      byId.get(b)!.size - byId.get(a)!.size || length(a) - length(b) || a.localeCompare(b));
    remove(id);
  }
  return chosen;
}

export interface DrcComponent {
  id: string;
  designator: string;
  pad?: string;
  net?: string;
}

export interface ComponentConflict {
  violation: IPCB_DrcViolation;
  components: DrcComponent[];
}

export function componentConflicts(snapshot: Snapshot, violations: IPCB_DrcViolation[]): ComponentConflict[] {
  const components = new Map<string, DrcComponent>();
  for (const part of snapshot.items) {
    if (part.kind !== 'component') continue;
    const designator = part.label || part.id;
    components.set(part.id, { id: part.id, designator });
    for (const pad of part.pins ?? []) {
      components.set(pad.id, { id: pad.id, designator, pad: pad.label ?? pad.pad?.number, net: pad.net });
    }
  }
  return violations.flatMap(violation => {
    // Missing connections have their own report and are often the result of cleanup.
    if (/^(no connection|unconnected|未连接|未布线)$/i.test(violation.errorType.trim())) return [];
    const found = objectIds(violation).map(id => components.get(id)).filter((p): p is DrcComponent => !!p);
    return found.length ? [{ violation, components: found }] : [];
  });
}
