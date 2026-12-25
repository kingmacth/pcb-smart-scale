if ((await eda.pcb_PrimitivePolyline.getAll()).length || (await eda.pcb_PrimitiveComponent.getAll()).length) {
  throw Error('测试脚本只适用于全新的空白 PCB');
}
const checked = (value, label) => {
  if (!value) throw Error('创建失败：' + label);
  return value;
};
const polygon = source => checked(eda.pcb_MathPolygon.createPolygon(source), '多边形');
const mil = mm => mm / 0.0254;
const component = async (uuid, label, x, y, rotation, locked) => {
  const item = checked(await eda.pcb_PrimitiveComponent.create({
    libraryType: '4', libraryUuid: '0819f05c4eef4c71ace90d822a990e87', uuid,
  }, 1, x, y, rotation, locked), label);
  return checked(await eda.pcb_PrimitiveComponent.modify(item.getState_PrimitiveId(), { designator: label }), label);
};
const pad = async (layer, label, x, y, net, hole = null, locked = false) =>
  checked(await eda.pcb_PrimitivePad.create(layer, label, x, y, 0, ['ELLIPSE', 74, 74], net, hole,
    0, 0, 0, hole === null, 0, undefined, undefined, undefined, locked), label);
const line = async (layer, a, b, c, d) =>
  checked(await eda.pcb_PrimitiveLine.create('FIXTURE_SIGNAL', layer, a, b, c, d, 15), '走线');

await eda.pcb_PrimitivePolyline.create('', 11, polygon(['R', 0, mil(320), mil(237), mil(320), 0, 0]), 1);
await eda.pcb_PrimitivePolyline.create('', 11, polygon(['R', 700, 700, 160, 60, 0, 0]), 1);
const led = await component('679fffd1ddc34b3fa7bc46296cc01a19', 'D1', 1500, 2000, 0, false);
const ic = await component('2e6932429ae745aea190762fe65ff34b', 'U1', 3500, 2600, 90, false);
const fixed = await component('679fffd1ddc34b3fa7bc46296cc01a19', 'D2', 1150, 3200, 0, true);
await pad(12, 'H1', 300, 400, '', ['ROUND', 120], true);
await pad(12, 'H2', 620, 400, '', ['ROUND', 120]);
await pad(1, 'T1', 1600, 4600, 'FIXTURE_SIGNAL');
await pad(1, 'T2', 2200, 5000, 'FIXTURE_SIGNAL');
await pad(2, 'T3', 3000, 4600, 'FIXTURE_SIGNAL');
await eda.pcb_PrimitiveVia.create('FIXTURE_SIGNAL', 2600, 4600, 20, 40);
await line(1, 1590, 4600, 2600, 4600);
await line(1, 2200, 4600, 2200, 5000);
await line(2, 2600, 4600, 3000, 4600);
await pad(1, 'G', 5600, 4100, 'FIXTURE_GND');
await eda.pcb_PrimitivePour.create(
  'FIXTURE_GND', 1, polygon(['R', 5200, 4500, 800, 800, 0, 0]), 'solid', true, 'Fixture ground', 1, 8,
);
const rebuilt = await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
if (!await eda.pcb_Document.save()) throw Error('测试 PCB 保存失败');
return {
  document: await eda.dmt_SelectControl.getCurrentDocumentInfo(),
  designators: [led, ic, fixed].map(p => p.getState_Designator()),
  pins: await Promise.all([led, ic, fixed].map(async p => (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(p.getState_PrimitiveId())).length)),
  rebuilt: rebuilt.length,
  rats: (await eda.pcb_Document.getRatlines()).items.length,
  nets: await eda.pcb_Net.getAllNetsName(),
};
