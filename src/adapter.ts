import { bounds, geometryPoints, identifyOutline } from './geometry';
import { OUTLINE, type Geometry, type Item, type Kind, type Snapshot } from './model';

type Primitive = { getState_PrimitiveId(): string; getState_PrimitiveLock(): boolean };
type XY = { getState_X(): number; getState_Y(): number };
type Segment = { getState_StartX(): number; getState_StartY(): number; getState_EndX(): number; getState_EndY(): number };
type OnLayer = { getState_Layer(): number | undefined };
type Net = { getState_Net(): string | undefined };
type Width = { getState_LineWidth(): number };
type Polygon = { getState_ComplexPolygon(): IPCB_Polygon };
const stable = (input: unknown): string => JSON.stringify(input, (_, value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ?
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);

function item(kind: Kind, p: Primitive, geometry: Geometry, invariant: unknown[], extras: Partial<Item> = {}): Item {
  return { kind, id: p.getState_PrimitiveId(), locked: p.getState_PrimitiveLock() === true,
    geometry, invariant: stable(invariant), ...extras };
}
const point = (p: XY): Geometry => ({ type: 'point', at: { x: p.getState_X(), y: p.getState_Y() } });
const segment = (p: Segment): Geometry => ({ type: 'segment',
  a: { x: p.getState_StartX(), y: p.getState_StartY() }, b: { x: p.getState_EndX(), y: p.getState_EndY() } });
const polygon = (p: IPCB_Polygon): Geometry => ({ type: 'polygon', source: p.getSource() });
const layer = (p: OnLayer) => ({ layer: p.getState_Layer() });
const copper = (p: OnLayer & Net & Width) => ({ ...layer(p), net: p.getState_Net() ?? '', width: p.getState_LineWidth() });

function pad(p: IPCB_PrimitivePad): Item {
  const shape = p.getState_Pad(), special = p.getState_SpecialPad(), hole = p.getState_Hole();
  const supported = !special?.length && (shape?.[0] === 'ELLIPSE' || shape?.[0] === 'RECT' || shape?.[0] === 'OVAL') &&
    typeof shape[1] === 'number' && typeof shape[2] === 'number';
  const w = supported ? Number(shape[1]) : 0, h = supported ? Number(shape[2]) : 0;
  const mechanical = !!hole && !p.getState_Metallization();
  const number = p.getState_PadNumber();
  return item('pad', p, point(p), [
    number, p.getState_Rotation(), shape, special, hole, p.getState_Metallization(), p.getState_PadType(),
    p.getState_HoleOffsetX(), p.getState_HoleOffsetY(), p.getState_HoleRotation(),
    p.getState_SolderMaskAndPasteMaskExpansion(), p.getState_HeatWelding(),
  ], { ...layer(p), net: p.getState_Net() ?? '', label: number,
    pad: { number, mechanical, shapeKnown: supported || mechanical,
      diameter: mechanical ? 0 : Math.min(w, h), outer: mechanical ? 0 : shape?.[0] === 'RECT' ? Math.hypot(w, h) : Math.max(w, h),
      shape: supported ? shape[0] as 'ELLIPSE' | 'RECT' | 'OVAL' : undefined,
      width: w, height: h, rotation: p.getState_Rotation(), corner: shape?.[0] === 'RECT' ? shape[3] : undefined } });
}

const line = (p: IPCB_PrimitiveLine) => item('line', p, segment(p), [], copper(p));
const arc = (p: IPCB_PrimitiveArc) => item('arc', p, segment(p), [p.getState_ArcAngle()],
  { ...copper(p), angle: p.getState_ArcAngle() });
const polyline = (p: IPCB_PrimitivePolyline) => item('polyline', p, polygon(p.getState_Polygon()), [], copper(p));
const region = (p: IPCB_PrimitiveRegion) => item('region', p, polygon(p.getState_ComplexPolygon()),
  [p.getState_RuleType(), p.getState_RegionName(), p.getState_LineWidth()],
  { ...layer(p), label: p.getState_RegionName(), mechanical: p.getState_RuleType().includes(9) });
const via = (p: IPCB_PrimitiveVia) => item('via', p, point(p),
  [p.getState_HoleDiameter(), p.getState_Diameter(), p.getState_ViaType(), p.getState_DesignRuleBlindViaName(), p.getState_SolderMaskExpansion()],
  { net: p.getState_Net() ?? '', width: p.getState_Diameter(), viaType: p.getState_ViaType(),
    blindViaRule: p.getState_DesignRuleBlindViaName() || undefined });
const fill = (p: IPCB_PrimitiveFill) => item('fill', p, polygon(p.getState_ComplexPolygon()), [p.getState_FillMode()], copper(p));
const pour = (p: IPCB_PrimitivePour) => item('pour', p, polygon(p.getState_ComplexPolygon()),
  [p.getState_PourPriority(), p.getState_PourFillMethod(), p.getState_PreserveSilos(), p.getState_PourName()], copper(p));
const text = (p: IPCB_PrimitiveString) => item('text', p, point(p),
  [p.getState_Text(), p.getState_FontSize(), p.getState_Rotation(), p.getState_LineWidth()], { ...layer(p), label: p.getState_Text() });
const dimension = (p: IPCB_PrimitiveDimension) => item('dimension', p,
  { type: 'dimension', coordinates: p.getState_CoordinateSet() }, [p.getState_DimensionType()], layer(p));
const unsupported = (kind: Kind, p: Primitive & OnLayer) => item(kind, p, { type: 'unknown' }, [], layer(p));

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function isWidthOnlyTrackRule(configuration: unknown, name: string): boolean {
  const track = record(record(record(configuration)?.Physics)?.Track);
  const rule = record(track?.[name]), form = record(rule?.form);
  const layers = record(form?.data);
  if (!rule || !form || !layers || !['mil', 'mm'].includes(String(rule.unit))) return false;
  if (Object.keys(rule).some(key => !['editName', 'unit', 'isSetDefault', 'form'].includes(key)) ||
    Object.keys(form).some(key => !['status', 'data'].includes(key))) return false;
  return Object.keys(layers).length > 0 && Object.values(layers).every(value => {
    const range = record(value);
    return !!range && Object.keys(range).length === 3 && ['minValue', 'defaultValue', 'maxValue'].every(key =>
      typeof range[key] === 'number' && Number.isFinite(range[key]));
  });
}

export class EasyEdaPort {
  constructor(private readonly api: EDA) {}

  async document(): Promise<string> {
    const doc = await this.api.dmt_SelectControl.getCurrentDocumentInfo();
    if (doc?.documentType !== 3 || !doc.uuid || !doc.parentProjectUuid) throw Error('请打开工程副本的 PCB 编辑页');
    return `${doc.parentProjectUuid}/${doc.uuid}`;
  }

  async ensureDocument(document: string): Promise<void> {
    if (document !== await this.document()) throw Error('活动 PCB 已切换，请返回此次操作的 PCB 页');
  }

  private async pins(p: IPCB_PrimitiveComponent): Promise<Item> {
    const id = p.getState_PrimitiveId();
    const pins = await this.api.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id);
    if (!Array.isArray(pins)) throw Error(`无法读取封装焊盘：${p.getState_Designator() ?? id}`);
    if (pins.some(pin => pin.getState_ParentComponentPrimitiveId() !== id)) throw Error(`焊盘归属校验失败：${id}`);
    const observed = await Promise.all(pins.map(async source => {
      const pin = pad(source);
      if (pin.net && !pin.pad?.mechanical && typeof source.getConnectedPrimitives === 'function') {
        try {
          const connected = await source.getConnectedPrimitives(false);
          if (Array.isArray(connected)) pin.nativeConnections = connected.map(trace => trace.getState_PrimitiveId()).sort();
        } catch {
          // Geometry checks still apply when the optional editor topology API is unavailable.
        }
      }
      return pin;
    }));
    return item('component', p, point(p),
      [p.getState_Rotation(), p.getState_Component(), p.getState_Footprint(), p.getState_AddIntoBom(),
        p.getState_UniqueId(), p.getState_Name(), p.getState_OtherProperty(), p.getState_Manufacturer(),
        p.getState_ManufacturerId(), p.getState_Supplier(), p.getState_SupplierId()],
      { ...layer(p), label: p.getState_Designator(), pins: observed });
  }

  async read(status: (message: string) => void = () => {}, recovery?: Snapshot): Promise<Snapshot> {
    const api = this.api;
    const document = await this.document();
    const version = api.sys_Environment.getEditorCurrentVersion();
    status('读取板框及独立图元');
    const notices: string[] = [];
    async function readList<T>(label: string, get: () => Promise<T[]>): Promise<T[]> {
      try {
        const values = await get();
        if (!Array.isArray(values)) throw Error('返回值不是图元列表');
        return values;
      } catch (error) {
        throw Error(`读取 ${label} 失败：${errorText(error)}`);
      }
    }
    const [components, pads, vias, lines, arcs, polylines, fills, pours, regions, strings, dimensions, images, objects, layers] =
      await Promise.all([
        readList('元件', () => api.pcb_PrimitiveComponent.getAll()), readList('焊盘', () => api.pcb_PrimitivePad.getAll()),
        readList('过孔', () => api.pcb_PrimitiveVia.getAll()), readList('直线', () => api.pcb_PrimitiveLine.getAll()),
        readList('圆弧', () => api.pcb_PrimitiveArc.getAll()), readList('折线', () => api.pcb_PrimitivePolyline.getAll()),
        readList('填充', () => api.pcb_PrimitiveFill.getAll()), readList('覆铜', () => api.pcb_PrimitivePour.getAll()),
        readList('区域', () => api.pcb_PrimitiveRegion.getAll()), readList('文字', () => api.pcb_PrimitiveString.getAll()),
        readList('尺寸标注', () => api.pcb_PrimitiveDimension.getAll()), readList('图像', () => api.pcb_PrimitiveImage.getAll()),
        readList('嵌入对象', () => api.pcb_PrimitiveObject.getAll()), readList('图层', () => api.pcb_Layer.getAllLayers()),
      ]);
    const componentItems: Item[] = [];
    for (let i = 0; i < components.length; i += 12) {
      status(`读取封装焊盘 ${i}/${components.length}`);
      componentItems.push(...await Promise.all(components.slice(i, i + 12).map(p => this.pins(p))));
    }
    const pinIds = new Set(componentItems.flatMap(c => c.pins?.map(p => p.id) ?? []));
    const all = [
      ...componentItems, ...pads.map(pad), ...vias.map(via), ...lines.map(line), ...arcs.map(arc),
      ...polylines.map(polyline), ...fills.map(fill), ...pours.map(pour), ...regions.map(region),
      ...strings.map(text), ...dimensions.map(dimension), ...images.map(p => unsupported('image', p)),
      ...objects.map(p => unsupported('object', p)),
    ].filter(p => !pinIds.has(p.id));
    const seen = new Map<string, Item>();
    const lockedLayers = new Set(layers.filter(l => l.locked).map(l => l.id));
    for (const p of all) {
      if (!p.id || seen.has(p.id)) throw Error(`图元 ID 重复或无效：${p.id}`);
      if (p.layer !== undefined && lockedLayers.has(p.layer)) p.locked = true;
      seen.set(p.id, p);
    }
    const onOutline = all.filter(p => p.layer === OUTLINE && ['line', 'polyline', 'arc'].includes(p.kind));
    if (all.some(p => p.layer === OUTLINE && !['line', 'polyline', 'arc', 'text'].includes(p.kind))) {
      throw Error('板框层包含未识别图元，请检查板框');
    }
    let ySign: 1 | -1 = recovery?.ySign ?? 1;
    for (const p of recovery ? [] : onOutline.filter(p => p.geometry.type === 'polygon')) {
      const box = await api.pcb_Primitive.getPrimitivesBBox([p.id]);
      if (!box) throw Error(`无法校核板框图元坐标：${p.id}`);
      const geom = bounds(geometryPoints(p, 1));
      const center = (box.minY + box.maxY) / 2, source = (geom.minY + geom.maxY) / 2;
      if (Math.abs(center - source) < 0.2 && Math.abs(center + source) < 0.2) continue;
      if (Math.abs(center - source) < 0.2) ySign = 1;
      else if (Math.abs(center + source) < 0.2) ySign = -1;
      else throw Error(`板框几何与编辑器边界不一致：${p.id}`);
      break;
    }
    const outline = recovery?.outline ?? identifyOutline(onOutline, ySign);
    const copperCount = await api.pcb_Layer.getTheNumberOfCopperLayers();
    const copperLayers = layers.filter(l => l.id === 1 || l.id === 2 || l.id >= 15 && l.id < 15 + copperCount - 2).map(l => l.id);
    if (!copperLayers.includes(1) || !copperLayers.includes(2)) throw Error('无法识别 PCB 铜层');
    const protectedNets = new Set<string>();
    let specialRulesKnown = true;
    try {
      const [diff, equal, pairs, netRules] = await Promise.all([
        api.pcb_Drc.getAllDifferentialPairs(), api.pcb_Drc.getAllEqualLengthNetGroups(), api.pcb_Drc.getAllPadPairGroups(),
        api.pcb_Drc.getNetRules(),
      ]);
      if (!Array.isArray(diff) || !Array.isArray(equal) || !Array.isArray(pairs) || !Array.isArray(netRules)) {
        throw Error('存在焊盘对长度规则或规则列表格式异常');
      }
      const constraints = await Promise.all(pairs.map(pair => api.pcb_Drc.getPadPairGroupMinWireLength(pair.name)));
      if (constraints.some(values => !Array.isArray(values) || values.length)) throw Error('存在焊盘对最短导线长度约束');
      for (const pair of diff) {
        if (!pair.positiveNet || !pair.negativeNet) throw Error('差分规则缺少网络字段');
        protectedNets.add(pair.positiveNet);
        protectedNets.add(pair.negativeNet);
      }
      for (const group of equal) for (const net of group.nets) protectedNets.add(net);
      const custom = (value: unknown) => value !== null && value !== undefined && value !== 'default' && value !== '';
      let ruleConfiguration: unknown;
      if (netRules.some(rule => custom(rule.Track))) {
        try {
          const configured = (await api.pcb_Drc.getCurrentRuleConfiguration())?.config;
          ruleConfiguration = typeof configured === 'string' ? JSON.parse(configured) : configured;
        } catch {
          // Leave unclassified track rules protected.
        }
      }
      const classes = new Set<string>();
      for (const rule of netRules) {
        const trackProtected = custom(rule.Track) &&
          (typeof rule.Track !== 'string' || !isWidthOnlyTrackRule(ruleConfiguration, rule.Track));
        if (!trackProtected && !['Net Length Range', 'Net Length Tolerance', 'Impedance'].some(key => custom(rule[key]))) continue;
        if (typeof rule.name !== 'string') throw Error('网络规则缺少名称');
        if (rule.type === 'net') protectedNets.add(rule.name);
        else classes.add(rule.name);
      }
      if (classes.size) {
        const listed = await api.pcb_Drc.getAllNetClasses();
        for (const name of classes) {
          const group = listed.find(item => item.name === name);
          if (!group) throw Error(`无法解析自定义网络规则：${name}`);
          for (const net of group.nets) protectedNets.add(net);
        }
      }
    } catch (error) {
      specialRulesKnown = false;
      notices.push(`无法确认差分、等长或焊盘对约束：${errorText(error)}`);
    }
    await this.ensureDocument(document);
    return { document, version, items: all, outline, ySign, copperLayers,
      protectedNets: [...protectedNets].sort(), specialRulesKnown,
      canRepour: typeof api.pcb_PrimitivePour.rebuildAllCopperRegions === 'function' ||
        typeof api.pcb_PrimitivePour.rebuildCopperRegions === 'function', notices };
  }

  async write(id: string, kind: Kind, g: Geometry): Promise<void> {
    const api = this.api;
    let result: unknown;
    if (g.type === 'point') {
      if (kind === 'component') result = await api.pcb_PrimitiveComponent.modify(id, g.at);
      if (kind === 'pad') result = await api.pcb_PrimitivePad.modify(id, g.at);
      if (kind === 'via') result = await api.pcb_PrimitiveVia.modify(id, g.at);
      if (kind === 'text') result = await api.pcb_PrimitiveString.modify(id, g.at);
    } else if (g.type === 'segment') {
      const endpoints = { startX: g.a.x, startY: g.a.y, endX: g.b.x, endY: g.b.y };
      if (kind === 'line') {
        const current = await api.pcb_PrimitiveLine.get(id);
        if (!current) throw Error('原图元已被编辑器移除或替换');
        result = await api.pcb_PrimitiveLine.modify(id, endpoints);
      }
      if (kind === 'arc') result = await api.pcb_PrimitiveArc.modify(id, endpoints);
    } else if (g.type === 'polygon') {
      const p = api.pcb_MathPolygon.createPolygon(g.source);
      if (!p) throw Error(`无法创建多边形：${id}`);
      if (kind === 'polyline') result = await api.pcb_PrimitivePolyline.modify(id, { polygon: p });
      if (kind === 'fill') result = await api.pcb_PrimitiveFill.modify(id, { complexPolygon: p });
      if (kind === 'pour') result = await api.pcb_PrimitivePour.modify(id, { complexPolygon: p });
      if (kind === 'region') result = await api.pcb_PrimitiveRegion.modify(id, { complexPolygon: p });
    } else if (g.type === 'dimension' && kind === 'dimension') {
      result = await api.pcb_PrimitiveDimension.modify(id, { coordinateSet: g.coordinates });
    }
    if (!result) throw Error(`图元修改失败：${kind} ${id}`);
  }

  async readRoutes(): Promise<Item[]> {
    const [lines, vias] = await Promise.all([
      this.api.pcb_PrimitiveLine.getAll(), this.api.pcb_PrimitiveVia.getAll(),
    ]);
    return [...lines.map(line), ...vias.map(via)];
  }

  async removeLine(id: string): Promise<void> {
    if (!await this.api.pcb_PrimitiveLine.delete(id)) throw Error(`走线删除失败：${id}`);
  }

  async removeLines(ids: string[]): Promise<void> {
    if (!await this.api.pcb_PrimitiveLine.delete(ids)) throw Error(`所选直走线批量删除失败（${ids.length} 条）`);
  }

  async removeVias(ids: string[]): Promise<void> {
    if (!await this.api.pcb_PrimitiveVia.delete(ids)) throw Error(`所选过孔批量删除失败（${ids.length} 个）`);
  }

  async restoreVia(original: Item): Promise<string> {
    if (original.kind !== 'via' || original.geometry.type !== 'point') throw Error('快照不包含可恢复的过孔');
    const { x, y } = original.geometry.at;
    const [hole, diameter, type, rule, mask] = JSON.parse(original.invariant) as [
      number, number, EPCB_PrimitiveViaType, string | null, IPCB_PrimitiveSolderMaskAndPasteMaskExpansion | null,
    ];
    const result = await this.api.pcb_PrimitiveVia.create(original.net ?? '', x, y, hole, diameter,
      type, rule || null, mask ?? null, original.locked);
    if (!result) throw Error(`重建过孔失败：${original.id}`);
    return result.getState_PrimitiveId();
  }

  async restoreLine(original: Item): Promise<string> {
    const g = original.geometry;
    if (original.kind !== 'line' || g.type !== 'segment' || original.layer === undefined) throw Error('快照不包含可恢复的直走线');
    const result = await this.api.pcb_PrimitiveLine.create(original.net ?? '', original.layer as TPCB_LayersOfLine,
      g.a.x, g.a.y, g.b.x, g.b.y, original.width, original.locked);
    if (!result) throw Error(`重建走线失败：${original.id}`);
    return result.getState_PrimitiveId();
  }

  async rebuild(): Promise<void> {
    const api = this.api.pcb_PrimitivePour;
    const pours = await api.getAll();
    if (!pours.length) return;
    if (typeof api.rebuildAllCopperRegions === 'function') {
      const results = await api.rebuildAllCopperRegions();
      if (!Array.isArray(results) || pours.some(p => !results.some(r => r.getState_PourPrimitiveId() === p.getState_PrimitiveId()))) {
        throw Error('原生铺铜没有确认所有覆铜边框生成了铜箔，请核查孤岛和网络');
      }
      return;
    }
    if (typeof api.rebuildCopperRegions === 'function') {
      const results = await api.rebuildCopperRegions(pours.map(p => p.getState_PrimitiveId()));
      if (!Array.isArray(results) || results.length !== pours.length) throw Error('批量铺铜未返回全部覆铜结果');
      return;
    }
    throw Error('当前版本未提供已验证的批量覆铜重建入口');
  }

  async beginGroup(): Promise<string | undefined> {
    const doc = this.api.pcb_Document;
    if (typeof doc.beginCommandGroup !== 'function' || typeof doc.rollbackCommandGroup !== 'function' ||
        typeof doc.commitCommandGroup !== 'function') return undefined;
    const result = await doc.beginCommandGroup('PCB 智能缩放');
    return result?.groupId;
  }

  async commitGroup(group: string): Promise<boolean> {
    return this.api.pcb_Document.commitCommandGroup(group);
  }

  async rollbackGroup(group: string): Promise<boolean> {
    return this.api.pcb_Document.rollbackCommandGroup(group);
  }

  async undoGroup(): Promise<boolean> {
    const doc = this.api.pcb_Document;
    return typeof doc.undoLastCommandGroup === 'function' && await doc.undoLastCommandGroup();
  }

  async drc(): Promise<IPCB_DrcViolation[]> {
    if (typeof this.api.pcb_Drc.checkDetailed !== 'function') throw Error('当前版本未提供详细 DRC 接口');
    const result = await this.api.pcb_Drc.checkDetailed();
    if (!['passed', 'failed'].includes(result.state) || result.failedItems || result.totalCount !== result.violations.length) {
      throw Error('DRC 未完整执行或返回的违规数量不一致');
    }
    return result.violations;
  }

  async ratlines(): Promise<IPCB_Ratline[]> {
    const result: IPCB_Ratline[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    if (typeof this.api.pcb_Document.getRatlines !== 'function') throw Error('缺少编辑器飞线检查接口');
    do {
      const page: IPCB_PageResult<IPCB_Ratline> = await this.api.pcb_Document.getRatlines({ cursor, limit: 200 });
      if (!Array.isArray(page.items)) throw Error('飞线接口返回格式无效');
      result.push(...page.items);
      cursor = page.hasMore ? page.nextCursor : undefined;
      if (page.hasMore && (!cursor || cursors.has(cursor))) throw Error('飞线分页不完整');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return result;
  }
}
