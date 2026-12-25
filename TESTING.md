# API 兼容性与测试记录

## 本机环境

- 嘉立创 EDA 专业版桌面客户端 `4.1.140.8cc86230`，客户端文件版本 `4.1.140`。
- 官方扩展类型定义 `@jlceda/pro-api-types@0.4.34`。扩展清单的最低版本为 `4.1.140`。其他客户端及在线版待测。
- 使用客户端自带 CLI 在独立的离线测试会话验证 API。插件写入通过官方接口完成。

| API | 本机核对结果 |
|---|---|
| `pcb_PrimitiveComponent.getAll / modify / getAllPinsByPrimitiveId` | 已实测读写整体坐标，LED 两焊盘和旋转 SOIC-8 八焊盘的图元属性保持一致。焊盘全局坐标读数舍入至 0.1 mil。 |
| `pcb_PrimitiveLine / Via / Polyline / Pad` | 已实测枚举、修改及回读。定位孔保持孔径。直走线使用批量删除，避免逐段删除时编辑器自动整理分支并替换剩余图元 ID。 |
| `pcb_PrimitiveArc / Fill / Region / String` | 已核对 SDK 签名和本机方法存在性。复杂曲线、特殊填充、约束区及混合丝印的批量写入待实板验证。 |
| `pcb_PrimitivePour` | 已核对边界接口。实测优先使用 `rebuildAllCopperRegions`。本机 `rebuildCopperRegions` 缺失，实例 `rebuildCopperRegion` 在试验中返回空结果。 |
| `pcb_Drc.checkDetailed` 和 `pcb_Document.getRatlines` | 已实测读取违规明细与飞线。原有违规按规则、图层和关联图元比较，飞线按网络增量统计；走线接触单独核对。 |
| `pcb_Document.beginCommandGroup / commitCommandGroup / rollbackCommandGroup / undoLastCommandGroup` | 已实测分组、取消及撤销。扩展先校验当前文档和快照，原生操作后回读；不完整时尝试快照恢复。 |

PCB 点坐标单位为 mil，1 mil = 0.0254 mm。所测客户端的 `L` 多边形输入与图元坐标使用同号 Y，`R` 的高度从其上边沿向下展开。SDK 文档描述的多边形坐标约定与客户端读数有差异，适配器使用板框图元的官方包围盒核对 Y 方向。板宽和板高使用板框中心线的极值。线宽、元件、走线和丝印的包围盒不参与板尺寸计算。

接口签名与行为以安装版本为准。可参考 [官方扩展 API](https://prodocs.lceda.cn/cn/api/reference/pro-api.html)、[坐标与单位说明](https://prodocs.lceda.cn/en/api/guide/)、[折线接口](https://prodocs.lceda.cn/cn/api/reference/pro-api.pcb_primitivepolyline.html)、[覆铜接口](https://prodocs.lceda.cn/cn/api/reference/pro-api.pcb_primitivepour.html)和 [DRC 接口](https://prodocs.lceda.cn/cn/api/reference/pro-api.pcb_drc.html)。

## 实际测试

`npm run check` 通过，`npm test` 的 27 个用例全部通过。测试覆盖毫米换算、闭合外形和内开槽、非等比缩放、偏心焊盘接触、T 型分支、双层过孔、刚性组、锁定、非法输入、过期预览、重复执行、异常回滚和删除恢复。

实际测试 PCB 由脚本通过官方 API 生成，包含两颗直插 LED（含锁定样本）、一颗旋转的 SOIC-8、两处定位孔（含锁定样本）、内开槽、双层走线、独立电气焊盘、分支与过孔，以及一个生成了铜箔的覆铜区。原始 DRC 为 0。结果通过客户端重新读取获取。

| 真实 PCB 测试 | 实测结果 |
|---|---|
| 仅布局，保留旧线 | 实际 186.50000038 × 281.99999988 mm。新增 DRC 0，新增飞线 0。撤销后快照与执行前一致。 |
| 保留布线 | 实际尺寸同上。5 处焊盘或过孔接触得到保留，已核对接触丢失 0。新增 DRC 0，新增飞线 0。撤销后快照一致。 |
| 手动刚性组 | 实际尺寸同上。5 处焊盘或过孔接触得到保留，新增 DRC 0，新增飞线 0。撤销后快照一致。 |
| 仅布局，删除旧线 | 实际尺寸同上。报告 8 处原接触丢失、4 项新增 DRC 和 3 条新增飞线，均待重新布线。原生命令组撤销后快照一致。 |
| 写入阶段取消 | 测试在首批写入期间提出取消。回滚后板框和快照与执行前一致。 |
| 扩展管理器和中文面板 | v0.1.1 通过桌面扩展管理器导入，确认菜单、尺寸读取、叠加预览、执行及撤销。导出的处理报告记录新增 DRC 和飞线均为 0。CLI 本地安装返回 `false`，桌面扩展管理器可正常导入。 |

测试板通过接口核对封装焊盘的坐标和几何，真实编辑器上的导通测试使用独立焊盘。封装焊盘接入现有布线的偏心端点及 T 型关系另有算法用例覆盖。

独立测试板验证了无盲埋孔规则的缝合通孔在移动及原生铺铜后仍保持类型、孔径和外径。

v0.1.3 在 Chromium 中用模拟的 EDA 接口验证了安装包内的面板。预览通过后可以打开备份提醒，导出建议备份或取消，取消和备份失败均不调用图元写入。继续执行前已确认缓存中的工程备份可完整读回。新版也测试了恢复快照缺少原图元时，会在继续写入前停止。

测试复现过原生写入或命令组回滚时，EDA 重组线段并更换图元 ID。v0.1.3 起提供执行前备份和诊断记录。失败发生在旧版时，可以使用此前导出的工程文件或执行前的工程历史。

### v0.1.5 原生 DRC 清理

在嘉立创 EDA 4.1.140 的独立离线测试板上，以 186.5 × 282 mm 为目标缩放。缩放前只有一条未连接记录。缩放后原生 DRC 找到一条直走线和一个通孔过孔的间距冲突。插件删除了这两个图元，重新铺铜后原生 DRC 返回 0 条。撤销后重新读取并核对了原直走线和过孔。自动化测试另覆盖了焊盘冲突报告、保留飞线及过孔批量删除部分失败后的恢复。

### v0.1.6 布局优先与线段重组

嘉立创 EDA 4.1.140 的隔离测试复现了线段换号。布局优先流程核对板框和元件后，继续处理其余布线、清理间距违规、重新铺铜并执行 DRC。失败线段进入对应网络的人工复核项。自动化测试覆盖同网络换号后的重试与清理、不同网络的几何重合、缺失线段、未知过孔跨度及闭合轮廓反向回写。

### v0.1.8 增量 DRC 清理

在独立的嘉立创 EDA 4.1.140 测试板中保留一处原有走线间距违规，并安排缩放后出现一处走线间距违规和一处过孔间距违规。插件仅删除新增违规关联的走线和过孔。重新铺铜后的原生 DRC 仍报告原有间距违规，原走线也通过回读确认存在。自动化测试另覆盖原有冲突坐标和标记变化、换号图元以及缺少完整 DRC 基线的情况。

### v0.1.9 圆形与正交走线

在独立的嘉立创 EDA 4.1.140 测试板上执行非等比缩放。回读确认圆形板内开孔、顶层和底层圆形丝印只改变圆心坐标，原生定位孔的孔径与属性也保持一致。两条偏心接入焊盘的横线和竖线缩放后仍与原轴平行，并保持原有焊盘接触。测试还覆盖双半圆弧开孔和刚性组外无法同时保持原方向及连接时的人工核查。

### 复现编辑器测试

在装有嘉立创 EDA 的 Windows 上运行。安装路径不同时可设置 `PCB_SCALE_EDA_EXE`。每个脚本只应对本次创建的独立测试会话执行。

```powershell
npm ci
node scripts/build-live.mjs
./scripts/eda-cli.ps1 open --mode offline
$pcbTestSession = '<上一步返回的 sessionId>'
./scripts/eda-cli.ps1 invoke --session $pcbTestSession --code-file (Resolve-Path tests/probe.eda.js).Path
./scripts/eda-cli.ps1 invoke --session $pcbTestSession --code-file (Resolve-Path tests/create-fixture-project.eda.js).Path
./scripts/eda-cli.ps1 invoke --session $pcbTestSession --code-file (Resolve-Path tests/populate-fixture.eda.js).Path
./scripts/eda-cli.ps1 invoke --session $pcbTestSession --code-file (Resolve-Path dist/live.eda.js).Path --timeout 120000
```

## 处理边界

- 板框需要单一闭合外轮廓，允许独立的封闭内开槽。断开、自交、多外轮廓以及无法解释的外形会阻止执行。圆形多边形可以离散为折线，旋转和圆角矩形需要兼容表示；非等比的独立板框圆弧会阻止执行并提示转换。
- 保留布线以直走线、同网络同图层的节点、通孔过孔及可判断几何的焊盘为主。偏心接触可以由铜面几何或原生接口确认。存在无法确认的边缘接触、盲埋孔、自定义焊盘、固体铜填充导通或冲突的锁定节点时，计划会报告限制或阻止写入。
- 45° 选项处理有足够空间的小范围已有拐点。像素预览只能查看总体布局，设计间距由原生 DRC 核对。自动优化引入新问题时，撤销后按未优化路径重试。
- 差分、等长、阻抗和未知轨迹规则采用保守保护。明确只约束线宽的规则由原线宽与原生 DRC 继续校验。未以规则声明的阻抗或大电流网络可在面板登记；最终规格和制造约束需要人工确认。
- 仅布局允许故意留下重新布线工作。执行后的 DRC、飞线和已知断线会进入报告。无法恢复时保留日志并提示使用独立工程备份。
