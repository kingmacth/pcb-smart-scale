const classes = {
  pcb_PrimitiveComponent: ['getAll', 'modify', 'getAllPinsByPrimitiveId'],
  pcb_PrimitiveLine: ['getAll', 'modify'],
  pcb_PrimitiveVia: ['getAll', 'modify'],
  pcb_PrimitivePolyline: ['getAll', 'modify'],
  pcb_PrimitiveArc: ['getAll', 'modify'],
  pcb_PrimitivePad: ['getAll', 'modify'],
  pcb_PrimitiveFill: ['getAll', 'modify'],
  pcb_PrimitivePour: ['getAll', 'modify', 'rebuildCopperRegions', 'rebuildAllCopperRegions'],
  pcb_PrimitiveRegion: ['getAll', 'modify'],
  pcb_PrimitiveString: ['getAll', 'modify'],
  pcb_Drc: ['check', 'checkDetailed', 'getAllDifferentialPairs', 'getAllEqualLengthNetGroups'],
  pcb_Document: ['getRatlines', 'beginCommandGroup', 'commitCommandGroup', 'rollbackCommandGroup', 'undoLastCommandGroup'],
  sys_IFrame: ['openIFrame', 'closeIFrame'],
};
const available = Object.fromEntries(Object.entries(classes).map(([name, methods]) =>
  [name, Object.fromEntries(methods.map(method => [method, typeof eda[name]?.[method]]))]));
const polygon = eda.pcb_MathPolygon.createPolygon([10, -20, 'L', 100, -20, 100, -90, 10, -90, 10, -20]);
return { version: eda.sys_Environment.getEditorCurrentVersion(), available, polygon: polygon?.getSource() };
