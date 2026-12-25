import { MIL_MM, type Box, type Item, type Plan, type Snapshot } from './model';
import type { Result } from './transaction';
import { isTrace } from './topology';

export const mm = (mil: number) => (mil * MIL_MM).toFixed(3);
export const size = (box: Box) => `${mm(box.maxX - box.minX)} × ${mm(box.maxY - box.minY)} mm`;
const name = (p: Item) => p.label ? `${p.label} [${p.id}]` : p.id;

export function reportData(snapshot: Snapshot, plan?: Plan, result?: Result): object {
  const changed = new Map(plan?.changes.map(c => [c.id, c]) ?? []);
  const cleaned = new Set(result?.removedRoutes?.map(({ item }) => item.id));
  const unroutable = new Set(result?.removedUnroutable?.map(({ originalId }) => originalId));
  const counts = (items: Item[]) => ({
    总数: items.length,
    计划处理: items.filter(p => changed.has(p.id)).length,
    实际处理: result?.status === '完成' ? items.filter(p => changed.has(p.id) || cleaned.has(p.id) || unroutable.has(p.id)).length : 0,
    计划保留: items.filter(p => !changed.has(p.id)).length,
  });
  return {
    生成时间: new Date().toISOString(),
    编辑器版本: snapshot.version,
    PCB: snapshot.document,
    操作状态: result?.status ?? (plan ? '预览' : '读取'),
    待人工修复: result?.manualReview,
    结果: result?.message,
    核对处理数量: result?.processed,
    原尺寸: size(snapshot.outline.box),
    目标尺寸: plan ? `${plan.settings.width.toFixed(3)} × ${plan.settings.height.toFixed(3)} mm` : undefined,
    实际尺寸: result?.actual ? size(result.actual.outline.box) : undefined,
    缩放系数: plan?.scale,
    基准点毫米: plan ? { X: plan.anchor.x * MIL_MM, Y: plan.anchor.y * MIL_MM } : undefined,
    图元统计: {
      元件: counts(snapshot.items.filter(p => p.kind === 'component')),
      走线: counts(snapshot.items.filter(p => isTrace(p, snapshot))),
      过孔: counts(snapshot.items.filter(p => p.kind === 'via')),
      定位孔: counts(snapshot.items.filter(p => p.pad?.mechanical)),
      覆铜和填充: counts(snapshot.items.filter(p => p.kind === 'pour' || p.kind === 'fill')),
      锁定: snapshot.items.filter(p => p.locked).length,
    },
    已核对焊盘或过孔接触: plan?.contacts.filter(c => c.terminal).length,
    执行后保留接触: result?.terminalRetained,
    执行后失去接触: result?.lost,
    布线待核查: result?.routingIssues,
    无法处理而删除的走线: result?.removedUnroutable?.map(({ originalId, item, reason }) => ({
      原图元: originalId, 删除图元: item.id, 网络: item.net, 原因: reason,
    })),
    EDA重组涉及网络: result?.reorganizedNets,
    执行前DRC: result?.beforeDrc,
    执行后DRC: result?.afterDrc,
    新增DRC: result?.newDrc,
    DRC自动删除: result?.removedRoutes?.map(({ item, violations }) => ({
      图元: item.id, 类型: item.kind === 'via' ? '过孔' : '直走线', 网络: item.net, 违规记录: violations,
    })),
    自动删除涉及原连接: result?.removedContacts,
    待核查元件冲突: result?.componentConflicts?.map(({ violation, components }) => ({
      元件: components.map(({ designator, pad, net, id }) => ({ 位号: designator, 焊盘: pad, 网络: net, 图元: id })),
      规则: violation.ruleName, 类型: violation.errorType, 图层: violation.layerIds,
      位置毫米: { X: Number(mm(violation.position.x)), Y: Number(mm(violation.position.y)) },
      对方图元: [violation.obj1, violation.obj2].filter(id => id && !components.some(p => p.id === id)),
      DRC记录: violation.globalIndex,
    })),
    新增飞线: result?.newRatlines,
    剩余飞线: result?.remainingRatlines,
    图元恢复ID: result?.restoredLineIds,
    兼容性提示: snapshot.notices,
    预览与人工检查: plan?.issues,
    处理对象: snapshot.items.filter(p => changed.has(p.id) || cleaned.has(p.id) || unroutable.has(p.id)).map(p => ({
      对象: name(p), 类型: p.kind, 网络: p.net,
      操作: unroutable.has(p.id) ? '重连失败后删除' : cleaned.has(p.id) ? '按 DRC 删除' : changed.get(p.id)?.after ? '移动或变形' : '删除',
    })),
  };
}
