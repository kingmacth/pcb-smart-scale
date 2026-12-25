import { EasyEdaPort } from '../src/adapter';
import { defaults, fingerprint, MIL_MM } from '../src/model';
import { planScale } from '../src/planner';
import { execute, restore, type Hooks, type Journal } from '../src/transaction';

export async function run() {
  const port = new EasyEdaPort(eda);
  const original = await port.read();
  const { box } = original.outline;
  if (Math.abs((box.maxX - box.minX) * MIL_MM - 237) > 0.01 ||
      Math.abs((box.maxY - box.minY) * MIL_MM - 320) > 0.01 ||
      !original.items.some(p => p.label === 'D1') || !original.items.some(p => p.label === 'U1')) {
    throw Error('测试仅允许在测试脚本生成的 PCB 上运行');
  }
  const results: object[] = [];
  for (const mode of ['layout', 'routing', 'groups', 'layout-delete', 'cancel'] as const) {
    const fresh = await port.read();
    const settings = defaults(mode === 'layout-delete' || mode === 'cancel' ? 'layout' : mode, 186.5, 282);
    if (mode === 'groups') {
      const items = fresh.items.filter(p => p.label === 'D1' || p.label === 'U1');
      settings.groups = [items.map(p => p.id)];
    }
    if (mode === 'layout-delete') settings.deleteTracks = true;
    const plan = planScale(fresh, settings);
    let journal: Journal | null = null;
    let cancelled = false;
    const hooks: Hooks = {
      save(next) { journal = next; },
      cancelled: () => cancelled,
      progress(progress) { if (mode === 'cancel' && progress.done >= 1 && progress.phase.startsWith('写入')) cancelled = true; },
    };
    const blocks = plan.issues.filter(i => i.level === 'block');
    if (blocks.length) {
      results.push({ mode, blocks, issues: plan.issues });
      continue;
    }
    const result = await execute(port, plan, hooks);
    const actual = result.actual?.outline.box;
    const size = actual && [(actual.maxX - actual.minX) * MIL_MM, (actual.maxY - actual.minY) * MIL_MM];
    const row: Record<string, unknown> = {
      mode, status: result.status, message: result.message, size, changes: plan.changes.length, terminal: result.terminalRetained,
      lostContacts: result.lost?.length, originalDRC: result.beforeDrc?.length, afterDRC: result.afterDrc?.length,
      newDRC: result.newDrc?.map(v => [v.ruleName, v.obj1, v.obj2]), newRatlines: result.newRatlines?.length,
    };
    if (result.status === '完成') {
      try {
        const undone = await restore(port, journal!, hooks);
        row.undo = fingerprint(undone.actual) === fingerprint(fresh);
        row.recreated = Object.keys(undone.ids).length;
      } catch (error) {
        row.undo = false;
        row.undoError = String(error);
        results.push(row);
        break;
      }
    } else if (result.status === '已回滚') {
      row.undo = fingerprint(result.actual!) === fingerprint(fresh);
    }
    results.push(row);
    if (result.status === '需恢复') break;
  }
  return { version: original.version, initial: [237, 320], outlineSlots: original.outline.holes.length, results };
}
