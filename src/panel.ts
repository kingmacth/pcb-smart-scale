import { EasyEdaPort, errorText } from './adapter';
import { getCheckpoint, storeCheckpoint } from './checkpoint';
import { geometryPoints } from './geometry';
import { BUSY_KEY, PANEL_ID } from './index';
import { MIL_MM, defaults, type Anchor, type Box, type Mode, type Plan, type Settings, type Snapshot } from './model';
import { planScale } from './planner';
import { mm, reportData } from './report';
import { isTrace } from './topology';
import { execute, restore, type Hooks, type Journal, type Result } from './transaction';

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => byId<HTMLInputElement>(id);
const button = (id: string) => byId<HTMLButtonElement>(id);
const select = (id: string) => byId<HTMLSelectElement>(id);
const port = new EasyEdaPort(eda);

let snapshot: Snapshot | undefined;
let baseForReport: Snapshot | undefined;
let plan: Plan | undefined;
let planForReport: Plan | undefined;
let result: Result | undefined;
let journal: Journal | null = null;
let currentDocument: string | undefined;
let groupIds: string[][] = [];
let fixedIds: string[] = [];
let busy = false;
let cancelled = false;
let savedJournal: Journal | null = null;
let savedChanges: Journal['changes'] | undefined;
let previewForInput = '';

const options = {
  components: '元件位置', outline: '板框及内开槽', tracks: '走线', vias: '独立过孔', holes: '定位孔',
  pads: '独立焊盘', pours: '覆铜边框及铜填充', keepouts: '禁止区域', text: '独立丝印、文字及尺寸标注',
  respectLocks: '保留锁定对象', reconnect: '自动修正焊盘连接',
  optimize45: '优化局部 45° 拐角', repour: '自动重新铺铜', drc: '执行前后 DRC',
  cleanupDrcRoutes: '自动删除有 DRC 冲突的走线和过孔',
  layoutFirst: '优先完成布局，尽量保留布线',
  keepDrcIssues: '保留有新增 DRC 或飞线的结果供人工修复',
} as const;
type Option = keyof typeof options;
const optionKeys = Object.keys(options) as Option[];
for (const key of optionKeys) addOption(key, options[key]);
addOption('width-preserved', '保持原走线宽度', true);
addOption('diameter-preserved', '保持原孔径及过孔外径', true);

function addOption(key: string, label: string, fixed = false) {
  const wrap = document.createElement('label'), checkbox = document.createElement('input');
  checkbox.id = key;
  checkbox.type = 'checkbox';
  checkbox.checked = fixed;
  checkbox.disabled = fixed;
  wrap.append(checkbox, ` ${label}`);
  byId('options').append(wrap);
}

function status(message: string) { byId('status').textContent = message; }
function storageKey(key: string) { return `pcb-smart-scale:${currentDocument}:${key}`; }

function saveJournal(next: Journal | null): void {
  if (!next) {
    localStorage.removeItem(storageKey('progress'));
    localStorage.removeItem(storageKey('journal'));
  } else {
    if (savedJournal !== next || savedChanges !== next.changes || next.state === 'committed') {
      localStorage.setItem(storageKey('journal'), JSON.stringify({
        document: next.document, original: next.original, changes: next.changes, finalFingerprint: next.finalFingerprint,
      }));
    }
    localStorage.setItem(storageKey('progress'), JSON.stringify({
      ids: next.ids, attempted: next.attempted, cleanup: next.cleanup, repour: next.repour,
      state: next.state, group: next.group, nativeCommitted: next.nativeCommitted, nativeGroups: next.nativeGroups,
      routeIdentityChanged: next.routeIdentityChanged,
    }));
  }
  savedJournal = next;
  savedChanges = next?.changes;
  journal = next;
}

function loadJournal() {
  const state = localStorage.getItem(storageKey('progress'));
  const base = localStorage.getItem(storageKey('journal'));
  journal = state && base ? { ...JSON.parse(base), ...JSON.parse(state) } as Journal : null;
  savedJournal = journal;
  savedChanges = journal?.changes;
}

const hooks: Hooks = {
  save: saveJournal,
  cancelled: () => cancelled,
  progress: ({ phase, done, total, failed }) => {
    const progress = byId<HTMLProgressElement>('progress');
    progress.max = Math.max(1, total);
    progress.value = done;
    status(`${phase} · 已处理 ${done}/${total} · 失败 ${failed}`);
  },
};

function mode() { return select('mode').value as Mode; }
function settings(): Settings {
  const value = defaults(mode(), input('width').valueAsNumber, input('height').valueAsNumber);
  for (const key of optionKeys) value[key] = input(key).checked;
  return { ...value, anchor: select('anchor').value as Anchor,
    custom: { x: input('custom-x').valueAsNumber, y: input('custom-y').valueAsNumber },
    deleteTracks: mode() === 'layout' && input('delete-tracks').checked,
    groups: groupIds.map(group => group.slice()), fixed: fixedIds.slice(),
    protectedNets: byId<HTMLTextAreaElement>('nets').value.split('\n').map(net => net.trim()).filter(Boolean),
  };
}

function refreshButtons() {
  const unresolved = !!journal && journal.state !== 'committed';
  for (const id of ['read','backup','close','preview','add-group','clear-groups','add-fixed','clear-fixed']) {
    button(id).disabled = busy || id === 'preview' && (!snapshot || unresolved);
  }
  button('report').disabled = busy || !snapshot && !baseForReport;
  button('recovery-log').hidden = !unresolved;
  button('recovery-log').disabled = busy;
  button('backup').textContent = unresolved || journal?.routeIdentityChanged ? '导出执行前备份' : '导出工程备份';
  button('undo').disabled = busy || !journal;
  button('undo').textContent = unresolved ? '恢复中断的缩放' : '撤销本次缩放';
  button('execute').disabled = busy || unresolved || !plan?.changes.length ||
    !!plan?.issues.some(issue => issue.level === 'block') || !!plan?.settings.deleteTracks && !input('delete-confirm').checked;
}

function live(axis?: 'width' | 'height') {
  byId('custom').hidden = select('anchor').value !== 'custom';
  byId('layout-options').hidden = mode() !== 'layout';
  byId('group-options').hidden = mode() !== 'groups';
  byId('group-info').textContent = groupIds.length ?
    groupIds.map((group, i) => `第 ${i + 1} 组 ${group.length} 项`).join(' · ') : '请在 PCB 编辑器中选取元件和局部布线。';
  byId('fixed-info').textContent = fixedIds.length ? `已固定 ${fixedIds.length} 项` : '尚未添加固定对象';
  byId('delete-confirm-wrap').hidden = !(mode() === 'layout' && input('delete-tracks').checked);
  const layout = mode() === 'layout';
  for (const id of ['tracks', 'vias', 'pads', 'pours', 'reconnect', 'optimize45']) input(id).disabled = layout || busy;
  input('cleanupDrcRoutes').disabled = layout || busy;
  input('layoutFirst').disabled = layout || busy;
  input('keepDrcIssues').disabled = layout || busy || input('cleanupDrcRoutes').checked || input('layoutFirst').checked;
  input('repour').disabled = busy || !snapshot?.canRepour;
  if (snapshot && !snapshot.canRepour && !busy) input('repour').checked = false;
  if (!snapshot) { refreshButtons(); return; }
  const b = snapshot.outline.box, w = (b.maxX - b.minX) * MIL_MM, h = (b.maxY - b.minY) * MIL_MM;
  const width = input('width'), height = input('height');
  if (input('ratio').checked && axis === 'width' && width.valueAsNumber > 0) height.value = (width.valueAsNumber * h / w).toFixed(3);
  if (input('ratio').checked && axis === 'height' && height.valueAsNumber > 0) width.value = (height.valueAsNumber * w / h).toFixed(3);
  byId('old-x').textContent = `${w.toFixed(3)} mm`;
  byId('old-y').textContent = `${h.toFixed(3)} mm`;
  const ratio = (next: number, original: number) => next > 0 ? `${(100 * next / original).toFixed(3)}%` : '—';
  const delta = (next: number, original: number) => {
    if (!(next > 0)) return '—';
    const change = next - original;
    if (Math.abs(change) < 0.0005) return '0.000 mm';
    return `${change > 0 ? '+' : ''}${change.toFixed(3)} mm`;
  };
  byId('scale-x').textContent = ratio(width.valueAsNumber, w);
  byId('scale-y').textContent = ratio(height.valueAsNumber, h);
  byId('delta-x').textContent = delta(width.valueAsNumber, w);
  byId('delta-y').textContent = delta(height.valueAsNumber, h);
  const area = snapshot.outline.area * MIL_MM * MIL_MM;
  const targetArea = area * width.valueAsNumber / w * height.valueAsNumber / h;
  byId('area').textContent = targetArea > 0 ? `板面积 ${area.toFixed(1)} → ${targetArea.toFixed(1)} mm²` : '目标宽高须大于零';
  const state = JSON.stringify(settings());
  if (state !== previewForInput && plan) {
    plan = undefined;
    input('delete-confirm').checked = false;
    status('设置已变更，请重新预览。');
    showPreview();
  }
  refreshButtons();
}

function showPreview() {
  const host = byId('notices');
  host.replaceChildren();
  if (!snapshot) return;
  const original = snapshot;
  const count = original.items.filter(p => p.kind === 'component').length;
  const traces = original.items.filter(p => isTrace(p, original)).length;
  const vias = original.items.filter(p => p.kind === 'via').length;
  const locked = original.items.filter(p => p.locked).length;
  const changes = plan?.changes.length;
  const removals = plan?.changes.filter(c => !c.after).length ?? 0;
  byId('counts').textContent = `${count} 元件 · ${traces} 走线 · ${vias} 过孔 · ${locked} 锁定` +
    (changes !== undefined ? ` · 计划修改 ${changes - removals} 项，删除 ${removals} 条` : '');
  const issues = plan?.issues ?? original.notices.map(message => ({ level: 'review', message, ids: [], net: undefined }));
  if (issues.length || removals) {
    const list = document.createElement('ul');
    const labels = new Map(original.items.flatMap(p => [[p.id, p.label ?? p.id] as const,
      ...(p.pins ?? []).map(pin => [pin.id, `${p.label ?? p.id}/${pin.label ?? pin.id}`] as const)]));
    if (issues.length) {
      const title = document.createElement('p');
      title.textContent = `${issues.filter(i => i.level === 'block').length} 项阻止执行 · ${issues.filter(i => i.level === 'review').length} 项需核查`;
      host.append(title);
    }
    const ordered = [...issues.filter(i => i.level === 'block'), ...issues.filter(i => i.level !== 'block')];
    for (const issue of ordered.slice(0, 80)) {
      const row = document.createElement('li');
      row.className = issue.level === 'block' ? 'block' : 'review-item';
      row.textContent = [issue.message, issue.net, issue.ids?.slice(0, 8).map(id => labels.get(id) ?? id).join('、')].filter(Boolean).join(' · ');
      list.append(row);
    }
    if (removals) {
      const row = document.createElement('li');
      const ids = plan!.changes.filter(c => !c.after).map(c => c.id);
      row.textContent = `删除范围：${ids.join('、')}`;
      list.append(row);
    }
    host.append(list);
    if (issues.length > 80) host.append('其余问题见处理报告。');
  }
  const conflicts = result?.status === '完成' && !plan ? result.componentConflicts ?? [] : [];
  if (result?.status === '完成' && !plan) {
    const networks = [...new Set([
      ...(result.routingIssues ?? []).map(issue => issue.net),
      ...(result.removedUnroutable ?? []).map(({ item }) => item.net),
      ...(result.lost ?? []).map(contact => contact.net),
      ...(result.remainingRatlines ?? []).map(flyline => flyline.net),
    ].filter(Boolean))].sort();
    if (networks.length) {
      const note = document.createElement('p');
      note.textContent = `待核查网络（${networks.length}）：${networks.slice(0, 20).join('、')}${networks.length > 20 ? '，其余见处理报告' : ''}`;
      host.append(note);
    }
  }
  if (conflicts.length) {
    const title = document.createElement('p');
    title.textContent = `${conflicts.length} 条涉及元件的 DRC，位号与坐标见处理报告`;
    const list = document.createElement('ul');
    for (const { violation, components } of conflicts.slice(0, 40)) {
      const row = document.createElement('li');
      row.className = 'review-item';
      const pads = components.map(p => p.pad ? `${p.designator}/${p.pad}` : p.designator).join('、');
      row.textContent = `${pads} · ${violation.errorType} · (${mm(violation.position.x)}, ${mm(violation.position.y)}) mm`;
      list.append(row);
    }
    host.append(title, list);
  }
  drawPreview();
}

function drawPreview() {
  const canvas = byId<HTMLCanvasElement>('preview-board'), ctx = canvas.getContext('2d');
  if (!ctx || !snapshot) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  ctx.scale(dpr, dpr);
  const b = snapshot.outline.box, t: Box = plan?.box ?? b;
  const minX = Math.min(b.minX, t.minX), maxX = Math.max(b.maxX, t.maxX), minY = Math.min(b.minY, t.minY), maxY = Math.max(b.maxY, t.maxY);
  const s = Math.min((w - 42) / (maxX - minX), (h - 42) / (maxY - minY));
  const x = (v: number) => w / 2 + (v - (maxX + minX) / 2) * s;
  const y = (v: number) => h / 2 - (v - (maxY + minY) / 2) * s;
  const render = (items: Snapshot['items'], color: string, outlineColor: string) => {
    const original = snapshot!;
    for (const p of items) {
      if (!['line', 'arc', 'polyline', 'component', 'via', 'pad', 'pour', 'region'].includes(p.kind)) continue;
      let points;
      try { points = geometryPoints(p, original.ySign); } catch { continue; }
      if (!points.length) continue;
      const outline = original.outline.ids.includes(p.id);
      ctx.beginPath();
      ctx.strokeStyle = outline ? outlineColor : color;
      ctx.fillStyle = color;
      ctx.lineWidth = outline ? 1.6 : 0.65;
      if (points.length === 1) {
        ctx.arc(x(points[0].x), y(points[0].y), p.kind === 'via' ? 1.4 : 2.2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.moveTo(x(points[0].x), y(points[0].y));
        for (const v of points.slice(1)) ctx.lineTo(x(v.x), y(v.y));
        ctx.stroke();
      }
    }
  };
  render(snapshot.items, '#93a9b37a', '#94aabb');
  if (plan) {
    render(plan.predicted, '#44d3b098', '#39d8aa');
    ctx.fillStyle = '#f0d687';
    ctx.fillRect(x(plan.anchor.x) - 2, y(plan.anchor.y) - 2, 4, 4);
  }
}

async function task(fn: () => Promise<void>, cancellable = false) {
  if (busy) return;
  busy = true;
  cancelled = false;
  button('cancel').hidden = !cancellable;
  button('cancel').disabled = false;
  const controls = cancellable ? Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
    'input, select, textarea',
  )).map(control => ({ control, disabled: control.disabled })) : [];
  for (const { control } of controls) control.disabled = true;
  refreshButtons();
  try {
    if (cancellable) await eda.sys_Storage.setExtensionUserConfig(BUSY_KEY, true);
    await fn();
  } catch (error) {
    status(errorText(error));
  } finally {
    if (cancellable) {
      try { await eda.sys_Storage.setExtensionUserConfig(BUSY_KEY, false); } catch (error) { status(errorText(error)); }
    }
    busy = false;
    button('cancel').hidden = true;
    for (const { control, disabled } of controls) control.disabled = disabled;
    live();
  }
}

function renderRead(p: Snapshot, reset: boolean) {
  snapshot = p;
  plan = undefined;
  previewForInput = '';
  if (reset) {
    input('width').value = mm(p.outline.box.maxX - p.outline.box.minX);
    input('height').value = mm(p.outline.box.maxY - p.outline.box.minY);
  }
  byId('document-info').textContent = `嘉立创 EDA ${p.version} · ${p.outline.holes.length} 个内开槽`;
  live();
  showPreview();
}

async function read() {
  const doc = await port.document();
  if (doc !== currentDocument) {
    currentDocument = doc;
    snapshot = undefined;
    groupIds = [];
    fixedIds = [];
    input('delete-confirm').checked = false;
    loadJournal();
  }
  if (journal && journal.state !== 'committed') {
    baseForReport = journal.original;
    status('发现未完整恢复的缩放。可导出执行前备份，或导出恢复记录供核对。');
    return;
  }
  const pcb = await port.read(status);
  baseForReport = pcb;
  planForReport = undefined;
  result = undefined;
  renderRead(pcb, true);
  status('已读取 PCB。输入目标宽高后可预览。');
}

button('read').onclick = () => void task(read);
button('preview').onclick = () => {
  if (!snapshot || busy) return;
  try {
    const current = settings();
    plan = planScale(snapshot, current);
    baseForReport = snapshot;
    planForReport = plan;
    result = undefined;
    previewForInput = JSON.stringify(current);
    input('delete-confirm').checked = false;
    showPreview();
    status(plan.issues.some(i => i.level === 'block') ? '预览发现阻止执行的问题。' : '预览完成。');
  } catch (error) { plan = undefined; status(errorText(error)); showPreview(); }
  refreshButtons();
};
const executeDialog = byId<HTMLDialogElement>('execute-confirm');

async function getProjectBackup() {
  const id = currentDocument ?? '';
  await port.ensureDocument(id);
  const file = await eda.sys_FileManager.getProjectFile('PCB智能缩放-执行前备份', undefined, 'epro2');
  if (!file?.size) throw Error('编辑器未返回有效的工程备份');
  await port.ensureDocument(id);
  return file;
}

button('execute').onclick = () => {
  if (button('execute').disabled) return;
  byId('backup-status').textContent = '';
  byId('unroutable-warning').hidden = !plan?.settings.layoutFirst || !plan.settings.tracks || plan.settings.mode === 'layout';
  byId('cleanup-warning').hidden = !plan?.settings.cleanupDrcRoutes || plan.settings.mode === 'layout';
  executeDialog.showModal();
};
button('confirm-cancel').onclick = () => executeDialog.close();
button('confirm-backup').onclick = async () => {
  const state = byId('backup-status');
  button('confirm-backup').disabled = true;
  button('confirm-continue').disabled = true;
  button('confirm-cancel').disabled = true;
  try {
    state.textContent = '正在生成备份…';
    await eda.sys_FileSystem.saveFile(await getProjectBackup());
    state.textContent = '已提交备份下载。确认文件保存后可继续。';
  } catch (error) {
    state.textContent = errorText(error);
  } finally {
    button('confirm-backup').disabled = false;
    button('confirm-continue').disabled = false;
    button('confirm-cancel').disabled = false;
  }
};
executeDialog.addEventListener('cancel', event => {
  if (button('confirm-backup').disabled) event.preventDefault();
});
button('confirm-continue').onclick = () => {
  executeDialog.close();
  void task(runScale, true);
};
async function runScale() {
  if (!plan || plan.settings.deleteTracks && !input('delete-confirm').checked ||
      previewForInput !== JSON.stringify(settings())) throw Error('请重新预览并确认操作范围');
  const selected = plan;
  status('正在保存执行前工程备份…');
  try {
    await storeCheckpoint(selected.original.document, await getProjectBackup());
  } catch (error) {
    throw Error(`执行前备份未能保存，PCB 未被缩放：${errorText(error)}`);
  }
  status('核对活动 PCB、预览快照和原始 DRC…');
  baseForReport = selected.original;
  planForReport = selected;
  result = await execute(port, selected, hooks);
  if (result.status === '已回滚' && result.newDrc?.length && selected.settings.optimize45 && !cancelled && result.actual) {
    const fallback = planScale(result.actual, { ...selected.settings, optimize45: false });
    if (!fallback.issues.some(issue => issue.level === 'block')) {
      fallback.issues.push({ level: 'review', message: '45° 优化触发新增 DRC；已回滚并按未优化路径重试' });
      planForReport = fallback;
      result = await execute(port, fallback, hooks);
    }
  }
  if (result.actual) renderRead(result.actual, result.status === '完成');
  else { plan = undefined; showPreview(); }
  const drcStatus = result.afterDrc ? `剩余 DRC ${result.afterDrc.length} 项` : '缩放后 DRC 未执行';
  const flylines = result.newRatlines ? ` · 新增飞线 ${result.newRatlines.length} 条` : '';
  const removed = result.removedRoutes?.length ?
    ` · 已清理 ${result.removedRoutes.filter(r => r.item.kind === 'line').length} 条走线、${result.removedRoutes.filter(r => r.item.kind === 'via').length} 个过孔` : '';
  const routing = result.routingIssues?.length ? ` · 布线待核查 ${result.routingIssues.length} 项` : '';
  const unroutable = result.removedUnroutable?.length ? ` · 已删除 ${result.removedUnroutable.length} 条无法处理的走线` : '';
  status(`${result.status} · ${result.message}${unroutable}${removed} · ${drcStatus}${flylines}${routing}`);
}
button('undo').onclick = () => void task(async () => {
  if (!journal) return;
  const original = journal.original;
  const restored = await restore(port, journal, hooks);
  baseForReport = original;
  result = { status: '已撤销', message: '已重新读取并核对恢复后的 PCB', actual: restored.actual, restoredLineIds: restored.ids };
  renderRead(restored.actual, true);
  status('已恢复原始位置。重建走线和过孔的 ID 见处理报告。');
}, true);
button('cancel').onclick = () => { cancelled = true; button('cancel').disabled = true; status('已请求取消，等待当前 API 调用返回…'); };
button('close').onclick = () => { if (!busy) void eda.sys_IFrame.closeIFrame(PANEL_ID); };
button('backup').onclick = () => void task(async () => {
  const recovering = journal && (journal.state !== 'committed' || journal.routeIdentityChanged);
  const file = recovering ? await getCheckpoint(journal!.document) : await getProjectBackup();
  if (!file) throw Error('没有找到本次执行前的工程备份。可导出恢复记录，或查看执行前的工程历史');
  await eda.sys_FileSystem.saveFile(file);
  status('已提交工程备份下载。');
});
button('recovery-log').onclick = () => void task(async () => {
  if (!journal) return;
  const file = new Blob([JSON.stringify(journal, null, 2)], { type: 'application/json;charset=utf-8' });
  await eda.sys_FileSystem.saveFile(file, 'PCB智能缩放-恢复记录.json');
  status('已提交恢复记录下载。此 JSON 供核对，工程恢复请使用 .epro2 备份或工程历史。');
});
button('report').onclick = () => void task(async () => {
  if (!baseForReport) throw Error('请先读取 PCB');
  const report = JSON.stringify(reportData(baseForReport, planForReport, result), null, 2);
  await eda.sys_FileSystem.saveFile(new Blob([report], { type: 'application/json;charset=utf-8' }), 'PCB智能缩放-处理报告.json');
  status('已提交处理报告下载。');
});
async function captureSelection(group: boolean) {
  await port.ensureDocument(currentDocument ?? '');
  const ids = await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId();
  if (!snapshot || !ids.length) throw Error('请先在 PCB 编辑器中选择图元');
  const valid = new Set(snapshot.items.map(p => p.id));
  const selected = [...new Set(ids.filter(id => valid.has(id)))];
  if (!selected.length) throw Error('选区没有可处理的独立图元');
  if (group) groupIds.push(selected);
  else fixedIds = [...new Set([...fixedIds, ...selected])];
  live();
}
button('add-group').onclick = () => void task(() => captureSelection(true));
button('add-fixed').onclick = () => void task(() => captureSelection(false));
button('clear-groups').onclick = () => { groupIds = []; live(); };
button('clear-fixed').onclick = () => { fixedIds = []; live(); };
select('mode').onchange = () => {
  const config = defaults(mode(), 0, 0);
  for (const key of optionKeys) input(key).checked = config[key];
  input('retain-tracks').checked = true;
  live();
};
document.addEventListener('input', event => {
  const target = event.target as HTMLElement;
  live(target.id === 'width' || target.id === 'height' ? target.id : undefined);
});
window.addEventListener('resize', drawPreview);
select('mode').dispatchEvent(new Event('change'));
void task(read);
