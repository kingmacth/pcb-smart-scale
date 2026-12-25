import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWidthOnlyTrackRule } from '../src/adapter';
import { rewriteArchivePcb } from '../src/archive';
import { chooseRouteRemovals, newCleanupViolations } from '../src/drc-cleanup';
import { identifyOutline, near, polygonCircle, polygonSource, sameGeometry } from '../src/geometry';
import { defaults, fingerprint, MIL_MM, type Geometry, type Item, type Point, type Snapshot } from '../src/model';
import { planScale } from '../src/planner';
import { reportData } from '../src/report';
import { drcDelta, execute, restore, type Hooks, type Journal, type Port } from '../src/transaction';

const p = (x: number, y: number): Point => ({ x, y });
const at = (x: number, y: number): Geometry => ({ type: 'point', at: p(x, y) });
const line = (a: Point, b: Point): Geometry => ({ type: 'segment', a, b });
function primitive(id: string, kind: Item['kind'], geometry: Geometry, extra: Partial<Item> = {}): Item {
  return { id, kind, geometry, locked: false, invariant: 'fixture', ...extra };
}
function board(): Snapshot {
  const outer = primitive('board', 'polyline', { type: 'polygon', source: ['R', 0, 320 / MIL_MM, 237 / MIL_MM, 320 / MIL_MM, 0, 0] }, { layer: 11, width: 1 });
  const inner = primitive('slot', 'polyline', { type: 'polygon', source: polygonSource([p(700, 700), p(850, 700), p(850, 750), p(700, 750), p(700, 700)], 1) }, { layer: 11, width: 1 });
  const pad = primitive('led.1', 'pad', at(1030, 1000), { layer: 12, net: 'N1', pad: { number: '1', diameter: 60, outer: 60, shapeKnown: true, mechanical: false } });
  const led = primitive('led', 'component', at(1000, 1000), { label: 'D1', layer: 1, pins: [pad] });
  const via = primitive('via', 'via', at(1600, 1000), { net: 'N1', width: 40, viaType: 0 });
  const end = primitive('smd', 'pad', at(1600, 1250), { layer: 2, net: 'N1', pad: { number: '1', diameter: 70, outer: 70, shapeKnown: true, mechanical: false } });
  const trace = (id: string, a: Point, b: Point, layer = 1) => primitive(id, 'line', line(a, b), { layer, net: 'N1', width: 10 });
  const holes = primitive('hole', 'pad', at(200, 200), { layer: 12, pad: { number: '', diameter: 0, outer: 0, shapeKnown: true, mechanical: true } });
  return { document: 'fixture/pcb', version: '4.1.140', items: [outer, inner, led, via, end, holes,
    trace('main', p(1020, 1000), p(1600, 1000)),
    trace('branch', p(1300, 1000), p(1400, 1500)),
    trace('bottom', p(1600, 1000), p(1600, 1250), 2),
  ], outline: identifyOutline([outer, inner], 1), ySign: 1, copperLayers: [1, 2], protectedNets: [],
    specialRulesKnown: true, canRepour: true, notices: [] };
}
const routing = () => ({ ...defaults('routing', 186.5, 282), layoutFirst: false });

test('外轮廓、内开槽和非等比毫米尺寸', () => {
  const b = board(), plan = planScale(b, routing());
  assert.equal(b.outline.holes.length, 1);
  assert(Math.abs(plan.box.maxX * MIL_MM - 186.5) < 1e-9);
  assert(Math.abs(plan.box.maxY * MIL_MM - 282) < 1e-9);
  assert.equal(plan.issues.filter(i => i.level === 'block').length, 0);
});

test('非等比缩放仅移动圆孔和双面圆形丝印的圆心', () => {
  const source = board();
  const circle = (id: string, layer: number, x: number, y: number) => primitive(id, 'polyline', {
    type: 'polygon', source: ['CIRCLE', x, y, 125],
  }, { layer, width: 10 });
  source.items.push(circle('round-cutout', 11, 4000, 3500), circle('top-silk', 3, 5000, 3500),
    circle('bottom-silk', 4, 5200, 5500), circle('drill-drawing', 56, 2000, 2500));
  source.items.push({ ...circle('all-layer-cutout', 12, 1500, 4500), kind: 'fill' });
  source.items.push(primitive('arc-cutout-a', 'arc', line(p(7100, 4800), p(6900, 4800)), { layer: 11, angle: 180 }),
    primitive('arc-cutout-b', 'arc', line(p(6900, 4800), p(7100, 4800)), { layer: 11, angle: 180 }));
  source.outline = identifyOutline(source.items.filter(p => p.layer === 11), source.ySign);
  const plan = planScale(source, routing());
  assert(!plan.issues.some(i => i.level === 'block'));
  for (const item of source.items.filter(p => ['round-cutout', 'top-silk', 'bottom-silk', 'drill-drawing', 'all-layer-cutout'].includes(p.id))) {
    const change = plan.changes.find(c => c.id === item.id);
    assert(change?.before.type === 'polygon' && change.after?.type === 'polygon');
    const old = polygonCircle(change.before.source, 1)!, moved = polygonCircle(change.after.source, 1)!;
    assert.equal(moved.radius, old.radius);
    assert(near(moved.center, p(old.center.x * plan.scale.x, old.center.y * plan.scale.y)));
  }
  for (const id of ['arc-cutout-a', 'arc-cutout-b']) {
    const change = plan.changes.find(c => c.id === id);
    assert(change?.before.type === 'segment' && change.after?.type === 'segment');
    assert(near(p(change.before.b.x - change.before.a.x, change.before.b.y - change.before.a.y),
      p(change.after.b.x - change.after.a.x, change.after.b.y - change.after.a.y)));
    assert(near(p((change.after.a.x + change.after.b.x) / 2, change.after.a.y), p(7000 * plan.scale.x, 4800 * plan.scale.y)));
  }
  assert.equal(plan.predicted.find(i => i.id === 'hole')?.invariant, source.items.find(i => i.id === 'hole')?.invariant);
});

test('焊盘偏心且长宽缩放比例不同时，横线与竖线仍贴合焊盘', async () => {
  const source = board();
  const addRoute = (id: string, a: Point, b: Point, first: Point, second: Point) => {
    for (const [i, center] of [first, second].entries()) {
      source.items.push(primitive(id + '-pad-' + i, 'pad', { type: 'point', at: center }, {
        layer: 1, net: id, pad: { number: String(i), diameter: 70, outer: 70, shapeKnown: true, mechanical: false },
      }));
    }
    source.items.push(primitive(id, 'line', line(a, b), { layer: 1, net: id, width: 10 }));
  };
  addRoute('horizontal', p(4600, 4200), p(5100, 4200), p(4600, 4180), p(5100, 4220));
  addRoute('vertical', p(6200, 4000), p(6200, 4700), p(6180, 4000), p(6220, 4700));
  const plan = planScale(source, { ...defaults('routing', 186.5, 282), optimize45: true });
  const { port } = testPort(source);
  const result = await execute(port, plan, makeHooks().hooks);
  assert.equal(result.status, '完成', result.message);
  for (const [id, axis] of [['horizontal', 'y'], ['vertical', 'x']] as const) {
    const g = result.actual?.items.find(i => i.id === id)?.geometry;
    assert(g?.type === 'segment');
    assert.equal(g.a[axis], g.b[axis]);
    assert(!result.lost?.some(c => c.net === id));
    assert(!sameGeometry(g, source.items.find(i => i.id === id)!.geometry, source.ySign));
  }
});

test('编辑器反转闭合轮廓的绕向及起点时仍能通过几何回读核对', () => {
  const a = p(20, 20), b = p(100, 20), c = p(100, 40), d = p(20, 40);
  const expected: Geometry = { type: 'polygon', source: polygonSource([a, b, c, d, a], 1) };
  const reversed: Geometry = { type: 'polygon', source: polygonSource([c, b, a, d, c], 1) };
  const altered: Geometry = { type: 'polygon', source: polygonSource([c, b, p(19, 20), d, c], 1) };
  assert(sameGeometry(expected, reversed, 1));
  assert(!sameGeometry(expected, altered, 1));
});

test('焊盘偏心接触、跨层过孔和 T 型分支跟随实际目标节点', () => {
  const plan = planScale(board(), routing());
  const byId = new Map(plan.predicted.map(p => [p.id, p]));
  const main = byId.get('main')!.geometry, branch = byId.get('branch')!.geometry, bottom = byId.get('bottom')!.geometry;
  const pad = byId.get('led')!.pins![0].geometry, via = byId.get('via')!.geometry;
  assert(main.type === 'segment' && branch.type === 'segment' && bottom.type === 'segment' && pad.type === 'point' && via.type === 'point');
  assert.equal(main.a.x - pad.at.x, -10);
  assert(near(main.b, via.at) && near(main.b, bottom.a));
  assert.equal(branch.a.y, main.a.y);
  assert(branch.a.x > main.a.x && branch.a.x < main.b.x);
  assert(plan.contacts.some(c => c.a === 'main' && c.b === 'branch'));
});

test('刚性组只平移，手动固定定位孔', () => {
  const config = { ...routing(), layoutFirst: true, mode: 'groups' as const, groups: [['led', 'main', 'via']], fixed: ['hole'] };
  const plan = planScale(board(), config);
  assert.equal(plan.issues.filter(i => i.level === 'block').length, 0);
  const main = plan.changes.find(p => p.id === 'main')!;
  assert(main.before.type === 'segment' && main.after?.type === 'segment');
  assert(Math.abs((main.before.b.x - main.before.a.x) - (main.after.b.x - main.after.a.x)) < 1e-9);
  assert(!plan.changes.some(c => c.id === 'hole'));
  assert.equal(plan.changes.find(c => c.id === 'bottom')?.after, null);
  assert(!plan.predicted.some(p => p.id === 'bottom'));
  assert(plan.issues.some(i => i.localRoute && i.ids?.includes('bottom') && i.level === 'review'));
});

test('批量删除预览中无法重连的线段，刚性组布线和固定定位孔仍保留', async () => {
  const source = board();
  const plan = planScale(source, { ...defaults('groups', 186.5, 282),
    groups: [['led', 'main', 'via']], fixed: ['hole'], cleanupDrcRoutes: false });
  assert.equal(plan.changes.find(c => c.id === 'bottom')?.after, null);
  const fake = testPort(source), state = makeHooks();
  const result = await execute(fake.port, plan, state.hooks);
  assert.equal(result.status, '完成', result.message);
  assert.deepEqual(result.removedUnroutable?.map(r => [r.originalId, r.item.net]), [['bottom', 'N1']]);
  assert(!result.actual?.items.some(p => p.id === 'bottom'));
  for (const id of ['main', 'hole']) assert(result.actual?.items.some(p => p.id === id));
  const restored = await restore(fake.port, state.current()!, state.hooks);
  const recreated = restored.actual.items.find(p => p.id === restored.ids.bottom);
  assert.deepEqual(recreated?.geometry, source.items.find(p => p.id === 'bottom')?.geometry);
});

test('无法写入的旧线段批量删除，保留连通的线段和受保护线段', async () => {
  const source = board(), state = makeHooks();
  source.items.find(p => p.id === 'branch')!.locked = true;
  const fake = testPort(source);
  const base = { ...defaults('routing', 186.5, 282), reconnect: false, cleanupDrcRoutes: false };
  const attempts: string[][] = [];
  const port: Port = {
    ...fake.port,
    async write(id, kind, target) {
      if (id === 'main') throw Error('模拟原线段无法移动');
      await fake.port.write(id, kind, target);
    },
    async removeLines(ids) {
      attempts.push(ids);
      for (const id of ids) await fake.port.removeLine(id);
    },
  };
  const result = await execute(port, planScale(source, base), state.hooks);
  assert.equal(result.status, '完成', result.message);
  assert.deepEqual(attempts, [['main']]);
  assert.equal(result.removedUnroutable?.[0].originalId, 'main');
  assert(!result.actual?.items.some(p => p.id === 'main'));
  for (const id of ['bottom', 'branch']) assert(result.actual?.items.some(p => p.id === id));
  assert.match(JSON.stringify(reportData(source, undefined, result)), /模拟原线段无法移动/);
});

test('锁定板框和受保护网络阻止改写，无效输入拒绝预览', () => {
  const fixture = board();
  fixture.items[0].locked = true;
  fixture.protectedNets = ['N1'];
  const plan = planScale(fixture, routing());
  assert(plan.issues.some(i => i.level === 'block' && i.ids?.includes('board')));
  assert(plan.issues.some(i => i.level === 'block' && i.net === 'N1'));
  assert.throws(() => planScale(fixture, { ...routing(), width: 0 }), /有效/);
  assert.throws(() => planScale(fixture, { ...routing(), height: Number.NaN }), /有效/);
});

test('缝合通孔可移动，盲埋孔及未知跨度仍阻止改写', () => {
  const fixture = board();
  const via = fixture.items.find(p => p.id === 'via')!;
  via.viaType = 2;
  const plan = planScale(fixture, routing());
  assert.equal(plan.issues.filter(i => i.level === 'block').length, 0);
  assert(plan.changes.some(c => c.id === 'via'));
  via.blindViaRule = 'Layer 1 to 2';
  assert(planScale(fixture, routing()).issues.some(i => i.level === 'block' && i.ids?.includes('via')));
});

test('仅包含线宽上下限的明确规则可保留，其他轨迹约束维持保护', () => {
  const widthRule = { editName: '12V', unit: 'mil', isSetDefault: false, form: { status: 1, data: {
    1: { minValue: 20, defaultValue: 30, maxValue: 100 },
  } } };
  assert.equal(isWidthOnlyTrackRule({ Physics: { Track: { '12V': widthRule } } }, '12V'), true);
  assert.equal(isWidthOnlyTrackRule({ Physics: { Track: { '12V': { ...widthRule, impedance: 50 } } } }, '12V'), false);
  assert.equal(isWidthOnlyTrackRule(undefined, '12V'), false);
});

test('旋转长圆焊盘的外接圆相交时，用实际焊盘几何排除误报', () => {
  const fixture = board();
  for (const [id, x] of [['pad-a', 3000], ['pad-b', 3090]] as const) {
    fixture.items.push(primitive(id, 'pad', at(x, 3000), { layer: 1, net: 'VCC', pad: {
      number: id, diameter: 20, outer: 150, shapeKnown: true, mechanical: false,
      shape: 'OVAL', width: 150, height: 20, rotation: 90,
    } }));
  }
  const plan = planScale(fixture, routing());
  assert(!plan.issues.some(issue => issue.ids?.includes('pad-a') || issue.ids?.includes('pad-b')));
});

test('走线中段接触偏心焊盘时，可以移动自由节点保留连接', () => {
  const fixture = board();
  fixture.items.push(primitive('extra-component', 'component', at(4000, 2000), { pins: [
    primitive('interior-pad', 'pad', at(4080, 2000), { layer: 1, net: 'MID', pad: {
      number: '1', diameter: 20, outer: 20, shapeKnown: true, mechanical: false, shape: 'ELLIPSE', width: 20, height: 20,
    } }),
  ] }));
  fixture.items.push(primitive('passing-track', 'line', line(p(4080, 1850), p(4080, 2150)), { layer: 1, net: 'MID', width: 4 }));
  const plan = planScale(fixture, routing());
  assert(plan.contacts.some(c => [c.a, c.b].includes('interior-pad')));
  assert(!plan.issues.some(i => i.level === 'block' && i.ids?.includes('interior-pad')));
});

test('直接贴焊盘的过孔跟随焊盘并保留原来的相对位置', () => {
  const fixture = board();
  fixture.items.push(primitive('via-component', 'component', at(4000, 2000), { pins: [
    primitive('via-pad', 'pad', at(4100, 2000), { layer: 1, net: 'DIRECT', pad: {
      number: '1', diameter: 20, outer: 20, shapeKnown: true, mechanical: false, shape: 'ELLIPSE', width: 20, height: 20,
    } }),
  ] }));
  fixture.items.push(primitive('direct-via', 'via', at(4090, 2000), { net: 'DIRECT', width: 10, viaType: 2 }));
  const plan = planScale(fixture, routing());
  const pad = plan.predicted.find(p => p.id === 'via-component')!.pins![0].geometry;
  const via = plan.predicted.find(p => p.id === 'direct-via')!.geometry;
  assert(pad.type === 'point' && via.type === 'point');
  assert.equal(pad.at.x - via.at.x, 10);
  assert(!plan.issues.some(i => i.level === 'block' && i.ids?.includes('via-pad')));
});

test('断开及多块外框拒绝识别', () => {
  const fixture = board();
  assert.throws(() => identifyOutline([primitive('bad', 'line', line(p(0, 0), p(1, 1)))], 1), /断口/);
  const extra = primitive('extra', 'polyline', { type: 'polygon', source: ['R', 20000, 0, 100, 100, 0, 0] });
  assert.throws(() => identifyOutline([fixture.items[0], extra], 1), /多个外轮廓/);
});

function testPort(source: Snapshot) {
  let active = structuredClone(source);
  let writes = 0, failAt = -1, id = 0;
  function updateOutline() {
    active.outline = identifyOutline(active.items.filter(p => p.layer === 11), active.ySign);
  }
  const port: Port = {
    async ensureDocument(doc) { assert.equal(doc, active.document); },
    async read(_status, recovery) {
      if (!recovery) updateOutline();
      return structuredClone(active);
    },
    async write(id, _kind, target) {
      writes++;
      const item = active.items.find(p => p.id === id)!;
      const before = item.geometry;
      item.geometry = structuredClone(target);
      if (before.type === 'point' && target.type === 'point') {
        for (const pin of item.pins ?? []) if (pin.geometry.type === 'point') {
          pin.geometry.at.x += target.at.x - before.at.x;
          pin.geometry.at.y += target.at.y - before.at.y;
        }
      }
      if (writes === failAt) throw Error('模拟写入后异常');
    },
    async removeLine(id) { active.items = active.items.filter(p => p.id !== id); writes++; },
    async restoreLine(p) { const key = `recreated-${++id}`; active.items.push({ ...structuredClone(p), id: key }); return key; },
    async rebuild() {},
    async drc() { return []; },
    async ratlines() { return []; },
  };
  return { port, failAt(n: number) { failAt = n; }, writes: () => writes };
}

function makeHooks(cancel = () => false) {
  let journal: Journal | null = null;
  const hooks: Hooks = { save: value => { journal = value; }, progress() {}, cancelled: cancel };
  return { hooks, current: () => journal };
}

test('真实回读模型、撤销及重复执行', async () => {
  const original = board(), { port } = testPort(original), state = makeHooks();
  for (let i = 0; i < 2; i++) {
    const plan = planScale(await port.read(), routing());
    const result = await execute(port, plan, state.hooks);
    assert.equal(result.status, '完成', result.message);
    const undone = await restore(port, state.current()!, state.hooks);
    assert.equal(fingerprint(undone.actual), fingerprint(original));
    assert.equal(state.current(), null);
  }
});

test('中途出错和用户取消均核对原始状态', async () => {
  for (const reason of ['failure', 'cancel']) {
    const fixture = board(), fake = testPort(fixture);
    if (reason === 'failure') fake.failAt(2);
    const state = makeHooks(() => reason === 'cancel' && fake.writes() >= 2);
    const result = await execute(fake.port, planScale(fixture, routing()), state.hooks);
    assert.equal(result.status, '已回滚', result.message);
    assert.equal(fingerprint(result.actual!), fingerprint(fixture));
    assert.equal(state.current(), null);
  }
});

test('原生确认的偏心接触保留端点偏移，写后未确认时回滚', async () => {
  const original = board();
  const id = 'native-edge';
  original.items.push(primitive('edge-component', 'component', at(4000, 2000), { pins: [
    primitive('edge-pin', 'pad', at(4000, 2000), { layer: 1, net: 'EDGE', nativeConnections: [id], pad: {
      number: '1', diameter: 2, outer: 40, shapeKnown: true, mechanical: false, shape: 'ELLIPSE', width: 2, height: 40,
    } }),
  ] }));
  original.items.push(primitive(id, 'line', line(p(4009, 2016), p(4050, 2050)), { layer: 1, net: 'EDGE', width: 8 }));
  const plan = planScale(original, routing());
  assert(plan.contacts.some(c => c.nativeOnly && c.a === 'edge-pin' && c.b === id));
  const lineAfter = plan.predicted.find(p => p.id === id)!.geometry;
  const pinAfter = plan.predicted.find(p => p.id === 'edge-component')!.pins![0].geometry;
  assert(lineAfter.type === 'segment' && pinAfter.type === 'point');
  assert(near(lineAfter.a, p(pinAfter.at.x + 9, pinAfter.at.y + 16)));
  const { port } = testPort(original), state = makeHooks();
  const losingPort = { ...port, async read(...args: Parameters<Port['read']>) {
    const snapshot = await port.read(...args);
    const pin = snapshot.items.find(p => p.id === 'edge-component')!.pins![0];
    if (pin.geometry.type === 'point' && pin.geometry.at.x !== 4000) pin.nativeConnections = [];
    return snapshot;
  } };
  const result = await execute(losingPort, plan, state.hooks);
  assert.equal(result.status, '已回滚', result.message);
  assert(result.lost?.some(c => c.nativeOnly));
  assert.equal(fingerprint(result.actual!), fingerprint(original));
});

test('仅布局删除可以按原网络和线宽重建，并列出新 ID', async () => {
  const original = board(), { port } = testPort(original), state = makeHooks();
  const config = { ...defaults('layout', 186.5, 282), deleteTracks: true };
  const plan = planScale(original, config);
  assert.equal(plan.changes.filter(c => !c.after).length, 3);
  const result = await execute(port, plan, state.hooks);
  assert.equal(result.status, '完成', result.message);
  const undone = await restore(port, state.current()!, state.hooks);
  assert.equal(Object.keys(undone.ids).length, 3);
});

test('原生回滚后仍缺少改写图元时，恢复预检先停止', async () => {
  const original = board(), fake = testPort(original), state = makeHooks();
  const plan = planScale(original, routing());
  const missing = plan.changes.find(change => change.id === 'main')!;
  const moved = plan.changes.find(change => change.id === 'led')!;
  await fake.port.removeLine(missing.id);
  await fake.port.write(moved.id, moved.kind, moved.after!);
  const journal: Journal = {
    document: original.document, original, changes: [missing, moved], ids: {}, attempted: 2, repour: false, state: 'restoring',
  };
  const previousWrites = fake.writes();
  await assert.rejects(restore(fake.port, journal, state.hooks), /图元 main/);
  assert.equal(fake.writes(), previousWrites);
});

test('离线缩放只改目标 PCB 生效图元，保留其他文档并清除过期覆铜缓存', () => {
  const fixture = board();
  const plan = planScale(fixture, routing());
  plan.changes = plan.changes.filter(change => change.id === 'main');
  const change = plan.changes[0];
  assert(change.before.type === 'segment' && change.after?.type === 'segment');
  const row = (header: object, body?: object) => `${JSON.stringify(header)}||${body ? JSON.stringify(body) : ''}|`;
  const doc = (uuid: string) => row({ type: 'DOCHEAD' }, { docType: 'PCB', uuid });
  const { a, b } = change.before;
  const body = { startX: a.x, startY: a.y, endX: b.x, endY: b.y, netName: 'N1', layerId: 1, width: 10 };
  const line = (ticket: number) => ({ type: 'LINE', id: 'main', ticket });
  const history = row(line(1));
  const latest = row(line(2), body);
  const final = row({ type: 'META' }, { title: 'test' }).slice(0, -1);
  const other = [doc('other'), latest, row({ type: 'POURED' }, { cached: true })].join('\n');
  const source = [other, doc('pcb'), history, latest, row({ type: 'POURED' }, { cached: true }), final].join('\n');
  const updated = rewriteArchivePcb(source, plan);
  assert(updated.startsWith(other));
  assert(updated.includes(history));
  assert(updated.endsWith(final));
  const geometry = change.after;
  assert(updated.includes(row(line(2), {
    ...body, startX: geometry.a.x, startY: geometry.a.y, endX: geometry.b.x, endY: geometry.b.y,
  })));
  assert.equal(updated.match(/"type":"POURED"/g)?.length, 1);
});

test('新 DRC 和过期预览：分别回滚与拒绝写入', async () => {
  const original = board(), fake = testPort(original), state = makeHooks();
  const violation: IPCB_DrcViolation = {
    ruleName: 'spacing', errorType: 'Clearance', layerIds: [1], position: p(0, 0), obj1: 'main', obj1Type: 'line',
    obj2: 'via', obj2Type: 'via', explanation: '', globalIndex: 'error1',
  };
  assert.equal(drcDelta([violation], [{ ...violation, position: p(5, 6), globalIndex: 'updated' }]).length, 0);
  const port = { ...fake.port, async drc() { return fake.writes() ? [violation] : []; } };
  const plan = planScale(original, { ...routing(), cleanupDrcRoutes: false });
  const result = await execute(port, plan, state.hooks);
  assert.equal(result.status, '已回滚', result.message);
  assert.equal(result.newDrc?.length, 1);
  await port.write('led', 'component', at(1100, 1000));
  await assert.rejects(execute(port, plan, state.hooks), /预览快照/);
});

test('用户选择保留时，新增 DRC 和飞线进入报告且仍可撤销', async () => {
  const original = board(), fake = testPort(original), state = makeHooks();
  const violation: IPCB_DrcViolation = {
    ruleName: 'spacing', errorType: 'Clearance', layerIds: [1], position: p(0, 0), obj1: 'main', obj1Type: 'line',
    explanation: '', globalIndex: 'new-spacing',
  };
  const ratline = { primitiveId: 'new-flyline', net: 'N1', startId: 'led.1', endId: 'smd',
    start: p(1030, 1000), end: p(1600, 1250), length: 622, locked: false };
  const port = {
    ...fake.port,
    async drc() { return fake.writes() ? [violation] : []; },
    async ratlines() { return fake.writes() ? [ratline] : []; },
  };
  const plan = planScale(original, { ...routing(), cleanupDrcRoutes: false, keepDrcIssues: true });
  const result = await execute(port, plan, state.hooks);
  assert.equal(result.status, '完成', result.message);
  assert.equal(result.manualReview, true);
  assert.deepEqual(result.newDrc, [violation]);
  assert.deepEqual(result.newRatlines, [ratline]);
  assert.equal(state.current()?.state, 'committed');
  await restore(port, state.current()!, state.hooks);
  assert.equal(fingerprint(await port.read()), fingerprint(original));
});

const spacing = (id: string, obj1: string, obj2: string): IPCB_DrcViolation => ({
  ruleName: 'copperThickness1oz', errorType: 'Safe Spacing', layerIds: [1],
  position: p(1000, 1000), obj1, obj2, obj1Type: '', obj2Type: '', explanation: '', globalIndex: id,
});

test('DRC 清理优先解决必删项，同一冲突保留可用的另一侧', () => {
  const source = board();
  const locked = source.items.find(p => p.id === 'bottom')!;
  locked.locked = true;
  const chosen = chooseRouteRemovals(source, { ...routing(), fixed: ['branch'] }, [
    spacing('pair', 'main', 'via'), spacing('mandatory', 'branch', 'main'),
    spacing('fixed', 'bottom', 'led.1'),
    { ...spacing('flyline', 'via', 'smd'), errorType: 'No Connection' },
  ]);
  assert.deepEqual(chosen.map(r => r.item.id), ['main']);
  assert.deepEqual(chosen[0].violations.map(r => r.globalIndex), ['pair', 'mandatory']);
});

test('已有冲突的坐标和顺序变化不算新增，缺少明确对方图元时不清理', () => {
  const source = board();
  const existing = spacing('old', 'main', 'led.1');
  const updated = { ...spacing('updated', 'led.1', 'main'), layerIds: [2], position: p(700, 650) };
  const ambiguous = spacing('before-unknown', 'via', 'unknown-before');
  const added = spacing('new', 'bottom', 'smd');
  const after = [updated, { ...updated, globalIndex: 'duplicate' }, spacing('unknown', 'branch', 'unknown-after'),
    spacing('missing-peer', 'branch', ''), spacing('potential-old', 'via', 'smd'), added];
  assert.deepEqual(newCleanupViolations(source, source, [existing, ambiguous], after), [added]);
});

test('缩放后自动删除冲突走线和过孔，保留元件冲突及飞线并可撤销', async () => {
  const source = board();
  source.items.push(primitive('pour', 'pour', {
    type: 'polygon', source: ['R', 2500, 2000, 300, 100, 0, 0],
  }, { layer: 1, net: 'GND' }));
  source.items.push(primitive('next-component', 'component', at(1800, 1200), {
    label: 'U2', pins: [primitive('next-pin', 'pad', at(1810, 1200), {
      label: '3', layer: 1, net: 'N2',
      pad: { number: '3', diameter: 40, outer: 40, shapeKnown: true, mechanical: false },
    })],
  }));
  const fake = testPort(source), state = makeHooks();
  let pours = 0, groupOpen = false;
  const flyline: IPCB_Ratline = { primitiveId: 'rat1', net: 'N1', startId: 'led.1', endId: 'smd',
    start: p(1030, 1000), end: p(1600, 1250), length: 622, locked: false };
  const component = spacing('components', 'led.1', 'next-pin');
  const existing = spacing('existing', 'branch', 'smd');
  const existingMoved = { ...existing, position: p(720, 710), globalIndex: 'moved' };
  const port: Port = {
    ...fake.port,
    async beginGroup() { assert(!groupOpen); groupOpen = true; return 'fixture-group'; },
    async commitGroup() { assert(groupOpen); groupOpen = false; return true; },
    async removeVias(ids) { for (const id of ids) await fake.port.removeLine(id); },
    restoreVia: fake.port.restoreLine,
    async rebuild() { pours++; },
    async drc() {
      assert(!groupOpen, '原生 DRC 必须读取已提交的变更');
      if (!fake.writes()) return [existing];
      const { items } = await fake.port.read();
      return [component, existingMoved,
        ...items.some(p => p.id === 'main') ? [spacing('line', 'main', 'led.1')] : [],
        ...items.some(p => p.id === 'via') ? [spacing('via', 'via', 'next-pin')] : [],
      ];
    },
    async ratlines() { return (await fake.port.read()).items.some(p => p.id === 'via') ? [] : [flyline]; },
  };
  const plan = planScale(source, routing());
  const result = await execute(port, plan, state.hooks);
  assert.equal(result.status, '完成', result.message);
  assert.equal(pours, 2);
  assert.deepEqual(result.removedRoutes?.map(r => r.item.id), ['main', 'via']);
  assert.deepEqual(result.afterDrc, [component, existingMoved]);
  assert(result.actual?.items.some(p => p.id === 'branch'));
  assert.deepEqual(result.newRatlines, [flyline]);
  assert.deepEqual(result.remainingRatlines, [flyline]);
  assert(result.removedContacts?.some(p => p.a === 'via' || p.b === 'via'));
  assert.deepEqual(result.lost, []);
  assert.deepEqual(result.componentConflicts?.[0].components.map(p => [p.designator, p.pad]), [['D1', '1'], ['U2', '3']]);
  assert.deepEqual(result.actual?.items.filter(p => p.kind === 'component'), plan.predicted.filter(p => p.kind === 'component'));
  assert.match(JSON.stringify(reportData(source, plan, result)), /待核查元件冲突/);
  const restored = await restore(port, structuredClone(state.current()!), state.hooks);
  assert.deepEqual(Object.keys(restored.ids).sort(), ['main', 'via']);
  for (const original of source.items) {
    assert.deepEqual(restored.actual.items.find(p => p.id === (restored.ids[original.id] ?? original.id)),
      { ...original, id: restored.ids[original.id] ?? original.id });
  }
});

test('过孔批量删除中断后恢复已删与尚未删除的图元', async () => {
  const source = board(), state = makeHooks();
  const second = primitive('via2', 'via', at(2800, 1000), { net: 'N2', width: 40, viaType: 0 });
  const original = { ...source, items: [...source.items, second] };
  const boardPort = testPort(original);
  const port: Port = {
    ...boardPort.port,
    async removeVias([id]) { await boardPort.port.removeLine(id); throw Error('模拟部分删除'); },
    restoreVia: boardPort.port.restoreLine,
    async drc() {
      return boardPort.writes() ? [spacing('v1', 'via', 'led.1'), spacing('v2', 'via2', 'smd')] : [];
    },
  };
  const result = await execute(port, planScale(original, routing()), state.hooks);
  assert.equal(result.status, '已回滚', result.message);
  assert.match(result.message, /模拟部分删除/);
  assert.deepEqual(Object.keys(result.restoredLineIds ?? {}), ['via']);
  assert.deepEqual(result.actual?.items.find(p => p.id === 'via2'), second);
  assert.equal(state.current(), null);
});

test('布局优先在走线被换号或丢失后继续，按网络审核并执行 DRC', async () => {
  const source = board(), state = makeHooks();
  const sameNet = source.items.find(p => p.id === 'branch')!;
  const wrongNet = primitive('other-net', 'line', sameNet.geometry, { layer: 1, net: 'N2', width: 10 });
  source.items.push(wrongNet);
  const fixture = testPort(source);
  let newId = '', afterDrc = false;
  const opened: Array<[string, string]> = [];
  const port: Port = {
    ...fixture.port,
    async write(id, kind, g) {
      if (id === 'main') {
        const snapshot = await fixture.port.read();
        assert.equal(Math.round((snapshot.outline.box.maxX - snapshot.outline.box.minX) * MIL_MM * 10), 1865);
        await fixture.port.write(id, kind, g);
        newId = await fixture.port.restoreLine(sameNet);
        await fixture.port.removeLine('branch');
        await fixture.port.removeLine('bottom');
        return;
      }
      const exists = (await fixture.port.read()).items.find(p => p.id === id);
      if (!exists) throw Error('原图元已被编辑器移除或替换');
      opened.push([id, exists.net ?? '']);
      await fixture.port.write(id, kind, g);
    },
    async readRoutes() { return (await fixture.port.read()).items; },
    async drc() {
      if (fixture.writes()) afterDrc = true;
      const present = (await fixture.port.read()).items.some(p => p.id === newId);
      return present ? [spacing('rekeyed-line-conflict', newId, 'led.1')] : [];
    },
  };
  const plan = planScale(source, { ...defaults('routing', 186.5, 282), reconnect: false });
  const result = await execute(port, plan, state.hooks);
  assert.equal(result.status, '完成', result.message);
  assert(opened.some(([id, net]) => id === newId && net === 'N1'));
  assert(opened.some(([id, net]) => id === 'other-net' && net === 'N2'));
  assert(result.routingIssues?.some(issue => issue.net === 'N1' && issue.ids?.includes('bottom')));
  assert.equal(result.removedRoutes, undefined);
  assert.deepEqual(result.afterDrc, [spacing('rekeyed-line-conflict', newId, 'led.1')]);
  assert(result.actual?.items.some(p => p.id === newId));
  assert.deepEqual(result.reorganizedNets, ['N1']);
  assert.equal(afterDrc, true);
  assert.equal(state.current()?.routeIdentityChanged, true);
});

test('布局优先将重连冲突、孔跨度约束和不可用 DRC 留作核查', async () => {
  const source = board();
  source.items.find(p => p.id === 'via')!.viaType = 1;
  const fake = testPort(source), state = makeHooks();
  const plan = planScale(source, defaults('routing', 186.5, 282));
  assert(!plan.issues.some(p => p.level === 'block'));
  assert(!plan.changes.some(p => p.id === 'via'));
  const after = spacing('without-baseline', 'main', 'smd');
  const result = await execute({ ...fake.port, async drc() {
    if (!fake.writes()) throw Error('DRC 正在检查中');
    return [after];
  } }, plan, state.hooks);
  assert.equal(result.status, '完成', result.message);
  assert.deepEqual(result.actual?.items.find(p => p.id === 'via'), source.items.find(p => p.id === 'via'));
  assert(result.routingIssues?.some(issue => issue.message.includes('已跳过自动清理')));
  assert.deepEqual(result.afterDrc, [after]);
  assert(result.actual?.items.some(p => p.id === 'main'));
});
