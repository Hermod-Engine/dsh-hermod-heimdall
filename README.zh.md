<p align="center"><img src="https://raw.githubusercontent.com/Hermod-Engine/.github/main/docs/portal/assets/hermod.jpeg" alt="Hermod logo" width="96" height="96"></p>

# dsh-hermod-heimdall

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Docs portal](https://hermod-engine.github.io/.github/)

> 预发布：Hermod 0.1.0 已发布到 npm（`dsh-hermod@0.1.0` 及七个插件包）；内测仍可通过本地 tarball 安装。

Hermod 的编排与门禁插件：维护设计阶段状态机、校验阶段契约、生成 CCS 决策节点，并维护画布状态。它不包含任何电子或机械设计逻辑。

## 架构

[![Heimdall 门禁与画布状态图](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.zh.svg)](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.zh.svg)

*Draft → Proposed → Accepted / Rejected，确定性门禁证据，以及 revision 安全的 JSON/SQLite 持久化。*

## 当前状态（M25-G：生成固件物化）

- DSH/Cordis 插件骨架：`name = 'hermod-heimdall'`，`inject = ['tools']`
- 12 个工具：`hermod_advance_stage`、`hermod_check_cross_domain`、`hermod_generate_design_spec`、`hermod_generate_design`、`hermod_generate_board`、`hermod_generate_step`、`hermod_generate_enclosure`、`hermod_generate_firmware`、`hermod_get_canvas`、`hermod_resolve_decision`、`hermod_resolve_canvas`、`hermod_revise_proposal`
- 跨域一致性门禁（M19-A）：`cross_domain` 阶段在契约字段齐全后，对设计树的 `provides` / `interface` / `depends` 显式连接做确定性检查——端口方向、端口类型、电源轨电压（源 `voltageOut` 对目标 `voltageMin`/`voltageMax`，0.05 V 容差）、数据协议（特定端口与选型 `interfaces` 必须同时支持），并把契约 `powerBudget` 峰值电流与已绑定电源的最大 `currentMax` 对照。冲突生成 CCS 决策节点（`interfaces.<edgeId>`）与 `Critical` 热点，阻断阶段推进；无选型快照或缺少端口时只记录“未检查”，不猜测。检查不解析自然语言、不访问网络。
- 固件引脚一致性（M19-A2）：`hermod.firmware.json` 新增可选 `mcuRef` 与 `pins[]{pin,net,function?}`；`firmware.check` 在声明 `pins[]` 时读取契约 `schematicPath`，调用 Thor 原理图导出的 `pins[]`，按 `mcuRef` 过滤 MCU 引脚并逐条比对网络。错误码 `FIRMWARE_MCU_MISSING`/`FIRMWARE_PIN_DUPLICATE`/`FIRMWARE_PIN_MISSING`/`FIRMWARE_PIN_NET_MISMATCH`/`FIRMWARE_SCHEMATIC_MISSING`/`FIRMWARE_SCHEMATIC_UNAVAILABLE`；结果带 `pinCheck{mcuRef,declared,matched,mismatched,missing,unused}`。只做确定性比对，不执行构建。
- 模拟供应商报价（M19-B1）：`quotes.refresh` 对已绑定主选型调用 Mimir 的供应商适配器（当前为确定性模拟器），把报价写入 `DesignSelection.offers`，由既有 BOM 规则重算库存/MOQ/交期风险。支持 `normal`/`shortage`/`price-spike`/`long-lead`/`no-offer` 场景；适配器缺失返回 `CANVAS_QUOTES_UNAVAILABLE`，非法载荷或调用失败同样结构化返回且不写 revision。真实立创 API 适配器待凭证配置后替换，协议不变。
- DFM 与交付清单（M19-D）：`manufacturing.generate`/`manufacturing.check` 会调用 Thor `checkDfm` 解析板框与可选拼板/阻抗规格，把 `dfm{board,panel,impedance,checks,errors,warnings}` 写入制造包记录；DFM 失败通过 `check.errors` 阻断就绪。`manufacturing.handoff` 仅在就绪时生成带 SHA-256 的本地交付清单（板文件 + Gerber + 钻孔 + 坐标），`transport:'local'`，**不做任何网络上传**。缺源/执行器失败仍结构化返回；交付清单未就绪返回 `CANVAS_MANUFACTURING_NOT_READY`。
- 模拟板厂（M19-E）：`src/board-house.ts` 定义可替换的 `BoardHouseAdapter`，默认实现 `SimulatedBoardHouse` 按板框尺寸、层数、数量与 `normal`/`express`/`economy` 场景确定性生成单价、合计、拼板数与交期，`libraryVersion = hermod-board-house@0.1.0`。`manufacturing.quote({canvasId,quantity?,scenario?,expectedRevision?})` 读取 DFM 板框并写入 `contract.manufacturingQuote`；`manufacturing.order({canvasId,expectedRevision?})` 要求就绪制造包、交付清单与已保存报价，对交付清单文件校验和计算组合 SHA-256 后生成模拟回执并写入 `contract.manufacturingOrderReceipt`。两者均 CAS 打回 `Draft` 并发出 `revised` 事件；未就绪返回 `CANVAS_MANUFACTURING_NOT_READY`，适配器缺失/失败返回 `CANVAS_BOARD_HOUSE_UNAVAILABLE`。**不联网、不产生真实订单、不上传任何文件**；真实板厂适配器需凭证与显式授权后接入，接口保持不变。
- 制造包与就绪门禁（M19-C）：`manufacturing.generate` 从契约 `boardPath` 调用 Thor `exportManufacturing` 生成 Gerber/钻孔/贴片坐标，把文件索引写入 `contract.manufacturing` 并经 CAS 打回 `Draft`；`manufacturing.check` 重新核对磁盘文件、Edge.Cuts、钻孔与坐标行数。缺源返回 `CANVAS_MANUFACTURING_SOURCE_MISSING`，执行器缺失/失败返回 `CANVAS_MANUFACTURING_UNAVAILABLE`/`CANVAS_MANUFACTURING_FAILED`，均不改 revision。BOM 缺口与 DRC 失败只作为 warning，不替代既有设计门禁。
- 画布持久化当前契约：决策解答可把 `fieldValue` 写回契约，后续门禁可省略 `contract` 直接校验画布
- CCS 下游影响预览：决策选项携带 `thor` / `magni` 将触发的校验项
- Mimir 推荐：决策节点自动带 `recommendation{optionId,tier,confidence,basis,downstream}`，并保留 `recommendedOptionId` / `recommendationBasis` / `recommendationTier` 兼容字段（策展 S/A + 人工批准的 A 级晋升；P/Rejected 不参与）
- 画布状态机：`Draft → Proposed → Accepted / Rejected`；在 `Accepted` / `Rejected` 下修改决策自动打回 `Draft`
- 风险热点：`Critical / Warning / Info`，按严重程度排序
- 发布 `hermod/canvas-event` 供 Kvasir 留痕；`DecisionResolution` 可供 Mimir 后续推荐
- `CanvasStore` 默认原子持久化到 `$DSH_HOME/hermod-canvases.json`（无 `DSH_HOME` 时 `.hermod/hermod-canvases.json`），DSH 重启后画布、契约、决策解答、风险热点与历史均可恢复
- 持久化文件损坏时插件启动日志报错并**禁用本次会话的持久化**，不会覆盖未知数据；单个非法画布条目会被跳过并告警，合法条目照常加载
- 画布备份：每次成功持久化前把上一版快照复制到 `hermod-canvases.json.bak`，主文件损坏时可人工检查恢复（DSH 不会自动覆盖）
- 本地指标：`MetricsRecorder` 把 `gate.run` 与 `canvas.event` 追加到 `$DSH_HOME/hermod-metrics.jsonl`（默认 5 MB，轮转为 `.1`）；只在本机，不上传
- 诊断包：`canvas.diagnostics` 本地组装画布快照、工程图投影、画布列表、运行时信息、最近 200 条指标、Kvasir 留痕与 `hermodKnowledge.recommendationStats`（Mimir 缺失时为 `null`），返回 `{filename,bundle}` 供画布下载；纯读，不改 revision
- 共享存储（M23-A）：`canvasBackend: 'file' | 'sqlite'`（默认 `file`）与 `canvasDatabasePath`（默认 `$DSH_HOME/hermod-canvases.sqlite`）。SQLite 后端使用 Node 内置 `node:sqlite`，每个画布一行（`id/revision/state/stage/updated_at/snapshot`），每次变更在 `BEGIN IMMEDIATE` 事务中重写，WAL + `busy_timeout=5000`；初始化失败返回 `CANVAS_STORE_INVALID` 并降级为内存模式，不覆盖未知文件。`CanvasStore` 的 revision CAS 与状态机不因后端改变；JSON 文件模式保留 `.bak` 与原子写入。决策见 `.github/docs/adr/0001-shared-canvas-sqlite.zh.md`。单身份共享（M23-B）：DSH 0.2.2-rc.5 仅提供 `owner` principal，所有已认证客户端共享同一 SQLite 画布；画布客户端轮询 `canvas.list` 自动同步 revision，actor 归属与成员权限留待后续
- 迁移与备份（M23-C）：`scripts/migrate-store.mjs --source <hermod-canvases.json> --db <db.sqlite> [--dry-run] [--force] [--json]` 把 JSON 画布导入 SQLite（写入后逐画布校验，源文件不动）；`scripts/backup-store.mjs --db <db.sqlite> --out <backup.sqlite> [--force] [--json]` 用 `VACUUM INTO` 生成并读回校验备份。正常保存只 upsert、不删除未见画布。多进程写协调（M23-D）：SQLite `save` 使用按行 CAS（`UPDATE ... WHERE id = ? AND revision = ?`，新行 INSERT），冲突整批回滚并抛 `CanvasCasConflictError`，`CanvasStore` 重新加载权威快照后返回 `CANVAS_REVISION_CONFLICT`；`dispatchCanvas` 在每个请求前调用 `syncFromPersistence()` 采纳其他进程的更高 revision。JSON 文件后端仍为单进程
- 变更推送（M23-E / M30）：`subscribe(canvasId, since, handlers)` 向持久订阅者推送 revision，需认证的 SSE 端点 `GET /hermod/events?canvasId=<id>&since=<revision>` 流式发送与 `canvas.watch` 载荷相同的 `revision` 事件（每 15 秒 `: ping` 心跳；客户端断开或插件卸载时关闭流）。本地写入通过事件唤醒订阅者，外部 revision 由服务端按 `watchIntervalMs`（默认 1000 ms）检测。`watch({canvasId, since, timeoutMs?})` 保留为只读长轮询兼容端点：revision 变化立即返回 `{changed:true, revision, state, stage, updatedAt}`，超时返回 `changed:false`，均不写 revision、不发事件。画布优先 SSE，失败回退 `canvas.watch`；插件卸载时 `dispose()` 清理计时器、关闭订阅并唤醒等待者。

## 固件构建（M22-B）

- `firmware.build({canvasId, build?, expectedRevision?})`：先运行与 `firmware.check` 相同的清单与可选引脚校验，再读取契约 `firmwareBuild{projectDir,environment,clean,timeoutSeconds,pioPath}`（调用参数可覆盖）调用 `hermodFirmware` 的 `buildFirmware`（Brokkr），把 `contract.firmwareCheck` 与 `contract.firmwareBuildResult` 一次 CAS 写入并打回 `Draft`。清单失败时不执行构建，`firmwareBuildResult` 置 `null`；Brokkr 缺失返回 `CANVAS_FIRMWARE_UNAVAILABLE` 且不改 revision。
- `debug` 阶段新增证据规则 `brokkr/firmware`（`pathField: firmwarePath`，`inputField: firmwareBuild`，`requiredWhenPresent: true`）：清单/引脚检查失败即阻断；提供 `firmwareBuild` 时还会真实执行 PlatformIO 构建，失败返回 `executor_failed` 并生成 `Critical` 热点。构建结果中的 `artifacts`、`exitCode`、`outputTail` 保留在证据 `details.build`。
- 工作区固件产物状态由 `firmwareCheck` 与 `firmwareBuildResult` 共同派生；构建配置已存在但无结果或构建失败时，`nextActions` 提供「运行固件构建 / 修复并重新构建固件」。
- 执行器证据门禁：`electrical` 阶段由 Heimdall 真实调用 Thor 的 ERC/DRC，`mechanical` 阶段真实调用 Magni 的 STEP 几何检查；失败阻断推进并自动生成 `Critical` 热点
- 执行器服务按 key 解析：`hermodElectrical`（Thor）与 `hermodMechanical`（Magni），Heimdall 不 import 下游源码，只校验统一证据信封
- 设计树（Design Tree）：`CanvasSnapshot.tree` 以「树形功能卡 + 类型化依赖边」组织工程建议，17 张卡/10 条连接的确定性模板从提案契约生成；结构校验覆盖唯一根、父子环、重复 ID 与端口引用
- 设计树编辑：`tree.move`（改父级/排序，禁止根移动与移入后代）、`tree.connect`/`tree.disconnect`（端口类型/方向校验）、`tree.card.status`（Proposed ↔ Accepted/Rejected）；`cardReadiness` 按父卡片与入边状态计算就绪/阻塞原因
- 选型与 BOM（P2）：卡片带 `selectionType`（支持 `sense.temperature.i2c` 等多级类型）、一个主选型 `selection` 与最多 8 个替代料 `alternates`；`selection.candidates` 合并 Mimir 候选池与契约 BOM，`selection.bind` / `selection.alternate` 校验类型兼容性；`bom.aggregate` 按 MPN+厂商去重汇总数量/报价/风险，`bom.completeness` 对缺选型与库存/MOQ/交期给出门禁结果
- 升级提案窗口（P4）：调试会话通过后，`createUpgradeProposals` 按候选功能卡生成确定性升级提案（供电余量、采样精度、接口保护、装配间隙、自检日志等，ID 由 case+card 固定）；`debug.upgrades` 只读列出，`debug.apply-upgrades` 把选中的提案转换为 `upgrade.<cardId>` CCS 决策节点（apply/defer），写回后打回 `Draft`
- 选型复核（M20-A）：升级 apply 且卡片已有替代料时，自动生成 `selection-review.<cardId>` 决策节点。选项为 `keep`、`switch:<mpn>`（主选型锁定时不提供）与 `defer`；切换复用 `promoteAlternate` 的 Mimir 候选重取与卡片硬约束校验，失败在解答前拒绝，不会留下已解答但未切换的决策。结果写入卡片契约 `selectionReviews[]`；`defer`/自由方案额外生成 Warning 热点（`contract-field: selection-review.<cardId>`）。`hermod_resolve_decision` 与画布 RPC 共用同一服务路径，workspace 将复核节点挂到所属卡片并作为最高优先级决策动作。
- 复核批量、撤销与历史（M20-B）：`selection.reviews` 只读返回逐卡复核历史、待处理节点与可撤销的最近切换；`selection.review.batch` 以 `keep`/`defer` 批量解答待处理复核（`switch` 必须逐卡处理），任一卡片缺失会在写入前拒绝；`selection.review.undo` 仅撤销最近一次仍对应当前主选型的切换，要求主选型已解锁，并复用替代料晋升的候选重取与硬约束复检。撤销写入 `choice:'undo'` 与 `undoesDecisionId`；`keep`/`switch`/`undo` 在没有未决复核时清除该卡的暂缓/自由方案 Warning 热点。workspace 节点新增只读 `selectionReviews[]` 供画布历史展示，无持久化 Schema 迁移。
- 批量撤销与跨画布对比（M20-C）：`selection.review.undo.batch` 在一次调用中撤销多张卡最近的切换；显式 `cardIds` 时任一卡片不可撤销即在写入前拒绝，未指定时跳过锁定/已失效的卡片并在 `skipped[]` 返回原因。`selection.reviews.compare` 只读对比 1 个以上画布的卡片主选型与最近复核结果，按 `标题 + 选型类型` 对齐，返回 `selection` / `history` / `missing` 三类差异。两者都不新增持久化字段。
- 跨画布回放（M20-D）：`selection.reviews.replay.plan` 只读生成回放计划——以源画布的主选型与替代料为目标，逐卡给出 `copy` / `skip` 与原因（目标锁定、类型不一致、源选型快照不满足目标 `selectionConstraints`、已一致、目标缺卡）。`selection.reviews.replay.apply` 在目标画布 CAS 下一次性写入所有可回放卡片：复制主选型（保留锁定状态、更新 `boundAt` 与回放来源说明）与替代料，并追加 `choice:'sync'` 的 `selectionReviews` 留痕（`decisionId = sync:<sourceCanvasId>:<sourceCardId>`），返回 `{snapshot,applied,skipped}`。全部跳过时不写 revision；不复制源画布历史、不解析自然语言、不新增持久化 Schema。
- 工程图读模型（M16-A）：`canvas.workspace` 从快照确定性投影 `product → domain → card → artifact` 四层图，卡片/产物带阶段数组、证据徽标、就绪度与稳定 ID 的 `nextActions`；纯读，不写 revision、不发事件。产物节点附带 `source{field,path}`（解析自 `schematicPath` / `boardPath` / `stepPath|parts`）与 `drawing`（`contract.drawings[artifact]` 记录）
- 图纸生成工作流（M16-B）：`drawings.generate` 按产物解析源路径、调用 Thor `exportSchematic`/`exportPcb`/`exportBom`/`exportStep` 或 Magni `exportDrawing`，成功后写入 `contract.drawings[artifact]`（`step` 同时写回 `stepPath`），经 CAS 打回 `Draft` 并发出既有 `revised` 事件；`drawings.preview` 只读返回内联 SVG（上限 2 MB）。源缺失返回 `DRAWING_SOURCE_MISSING` 且不改 revision，执行器缺失返回 `DRAWING_EXECUTOR_UNAVAILABLE`，执行失败返回 `DRAWING_GENERATION_FAILED`
- 知识飞轮度量（M21-F）：`knowledge.metrics` 只读调用 `hermodKnowledge.recommendationStats`，返回 Mimir 的确定性采纳统计（总量/分档/目标/偏离/过期/分歧）并做 JSON 归一化；Mimir 缺失或度量失败返回 `CANVAS_KNOWLEDGE_UNAVAILABLE`。不写 revision、不发事件、不读取画布。画布顶部「知识飞轮」面板消费该端点。
- 实机调试（P3）：`CanvasSnapshot.debugCases` 持久化调试会话；`debug.report` 把自由文本症状确定性定位到最多 5 张候选功能卡并为每卡生成建议；`debug.confirm` 通过建议时必须提供证据，全部通过才把会话置为 `confirmed`；`debug.resolve` 支持工程师整体确认。会话首次确认时发布 `debug-confirmed` 事件，供 Kvasir 静默写入 B 级留痕

## 与 DSH 平台的契约

DSH 插件是 Cordis 插件（`apply(ctx, config)`），模型可见工具用 `ctx.tools.register(defineTool(...))` 注册。

- 工具参数与输出 Schema 使用 DSH 原生 `ParameterSchemaSpec` / `ValueSchemaSpec`，**不是 Zod**。
- 插件配置使用 `@deepseek-ai/schemastery`。
- 注册即 effect：插件卸载时工具自动注销；`defineTool` 会在 `execute` 前校验模型参数。
- 版本锁定：`@deepseek-ai/dsh-tools@0.2.2-rc.5`（npm `latest` 指向旧版 `0.0.1-rc.1`）。

## 工具

| 工具 | 作用 |
|---|---|
| `hermod_advance_stage` | 校验阶段契约；缺失字段返回 `clarification_required` + 决策节点；`cross_domain` 还会运行跨域一致性检查；通过后推进画布 |
| `hermod_check_cross_domain` | 只读运行跨域一致性检查，返回 `passed` / `library_version` / `errors` / `evidence` / `checks`，不写画布 |
| `hermod_generate_design_spec` | 把需求编译为确定性设计规格（功能块、选型类型、电源树、接口、机械包络、固件目标、产物计划与缺口）；只读 |
| `hermod_generate_design` | 经 Thor 把设计规格物化为真实 KiCad 原理图、运行 ERC、写回 `schematicPath` 并回到 `Draft`；调用执行器前拒绝必填缺口 |
| `hermod_generate_board` | 经 Thor 把同一规格物化为真实双层 KiCad PCB、运行 DRC、写回 `boardPath` 并回到 `Draft`；未连接或 error 级 DRC 使工具失败 |
| `hermod_generate_step` | 经 Thor 把生成的板导出为 STEP、写回 `stepPath` 并回到 `Draft`；`boardPath` 缺失或导出失败时失败 |
| `hermod_get_canvas` | 读取画布：状态、契约、决策节点、解答、风险热点 |
| `hermod_resolve_decision` | 记录工程师选择：`optionId` / `freeText` / `fieldValue`，可写回契约 |
| `hermod_resolve_canvas` | 对 `Proposed` 画布执行 `accept` / `reject` |
| `hermod_revise_proposal` | 应用结构化提案 patch，返回变更字段清单；自动打回 `Draft` |

## 画布模型

```ts
interface CanvasSnapshot {
  id: string
  stage: DesignStage
  state: 'Draft' | 'Proposed' | 'Accepted' | 'Rejected'
  revision: number
  contract: Record<string, JsonValue>
  graph: { slots: CanvasSlot[]; modules: CanvasModule[] }
  decisionNodes: DecisionNode[]
  riskHotspots: RiskHotspot[]
  gateReports: CanvasGateReport[]
  tree?: DesignTree
  history: CanvasHistoryEntry[]
  createdAt: string
  updatedAt: string
}
```

- **决策节点**：证据摘要、2-4 个选项、每个选项的成本/风险/下游影响、强制自由文本逃生舱、可选结构化推荐载荷 `recommendation{optionId,tier,confidence,basis,downstream}`（由 Mimir 填充，旧字段保留兼容）、可选 `resolution`。
- **状态机**：任何在 `Accepted` / `Rejected` 状态下的决策编辑都会自动打回 `Draft`，并在 `history` 中记录 `reopened`。
- **契约写回**：`hermod_resolve_decision` 提供 `fieldValue` 时，用点路径写回 `contract`；下一次 `hermod_advance_stage` 可省略 `contract`。
- **去重**：同一字段重复门禁不会重复生成未解决的决策节点。
- **设计图**：`graph` 保存槽位与已放置模块；拖放模块、应用修订都会 `revision + 1` 并把 `Accepted` / `Rejected` 打回 `Draft`。每个写操作接受可选的 `expectedRevision`，版本不一致返回 `CANVAS_REVISION_CONFLICT`。
- **修订 diff**：`revise` 在合并契约后返回 `changes[{path,before,after}]`，供 UI 展示变更后再重新校验。
- **证据卡**：`gateReports` 按阶段保存最近一次门禁的 `checks`（tool / passed / library_version / errors / evidence / details）与门禁证据，供画布跨会话展示。
- **设计树**：`tree` 保存 `{rootId,cards,edges,source}`。卡片带 `kind`（function/interface/selection/electrical/mechanical/code/test/risk）、`status`（Proposed → … → Frozen）、端口（power/data/mechanical）与卡片契约；`edges` 表达 depends/provides/interface/mechanical，端口引用必须存在于两端卡片。`designTreeErrors` 是确定性结构校验，非法树不会落盘。卡片还可带 `selectionType`、`selection`（主选型）与 `alternates`（替代料），绑定与 BOM 汇总都走确定性校验。

## 设计树生成

`HermodCanvasService.proposeTree(canvasId, proposal?, expectedRevision?)` 从契约 `requirement`（可由显式 `proposal` 覆盖）读取需求，调用 `createDesignTree` 生成确定性模板：根功能卡下分「供电与能源 / 主控与感知 / 人机交互 / 结构与装配 / 固件与逻辑」，并建立 5V/3.3V 供电、I2C/UART、机械装配与测试依赖边。生成结果通过 `CanvasStore.attachTree` 写入 `tree`，`revision + 1`，`Accepted` / `Rejected` 自动打回 `Draft`，同时发出 `revised` 画布事件供 Kvasir 留痕。相同需求生成相同骨架，便于后续编辑产生可审阅的 diff。

设计树编辑是纯函数 + 原子写回：`moveCard` 改父级/顺序并重排兄弟 `order`，拒绝根移动、自指与移入后代；`connectCards` 校验边类型（provides→power / interface→data / mechanical→mechanical）、端口存在性与方向（源不得为 in、目标不得为 out），重复连接拒绝；`disconnectEdge` 删除指定连接；`setCardStatus` 只允许显式状态迁移（Proposed → Accepted/Rejected，Accepted/Rejected → Proposed）。`cardReadiness` 返回 `{ready,blockers}`：父卡片与所有入边的源卡片必须处于 Accepted/Verified/Frozen，否则给出可读阻塞原因。

## 需求到设计规格（M25-A）

`buildDesignSpec(contract)` 是纯函数、确定性编译器：把契约中的需求编译为设计规格，包括带选型类型的功能块、输入/稳压电源轨与负载、类型化接口、机械包络与材料、固件目标/语言、产物计划（`schematic` / `board` / `step` / `firmware` / `bom`，均为 `planned`）以及显式缺口。它不会选定具体元件、不会编造引脚映射，也不会声称产物已经存在。

`hermod_generate_design_spec` 模型工具与认证 `design.spec` RPC 只读暴露同一结果。传 `canvasId` 读取画布契约；传 `requirement` 编译独立需求；两者同时提供时需求字段覆盖契约。相机、电机、LoRa、蜂窝、以太网、工业总线、音频等不支持能力会成为 `required` 缺口，而不是被猜测；输入电压、MCU 家族等默认值写入 `assumptions`。编译器不写画布 revision、不发事件。

## 原理图物化（M25-B）

`hermod_generate_design` 与认证 `design.generate` RPC 先对当前契约运行 `buildDesignSpec`，在调用执行器前拒绝必填缺口，再用确定性输出路径（`$DSH_HOME/hermod-designs/<canvas>/schematic.kicad_sch`）调用 Thor 的 `generateSchematic`。Thor 写出 KiCad 文件并用真实 ERC 校验；只有通过的信封才会写入 `contract.schematicPath` 与 `contract.design{version,generatedAt,schematic{path,tool,library_version,componentCount,erc}}`，通过 CAS 回到 `Draft` 并发出既有 `revised` 事件。失败（`CANVAS_DESIGN_INCOMPLETE`、`CANVAS_DESIGN_UNAVAILABLE`、`CANVAS_DESIGN_GENERATION_FAILED`）不改变 revision 与 `schematicPath`。生成的电路是确定性脚手架，不是数据手册级设计；具体选型、引脚映射与 PCB/STEP/固件产物仍分开处理。安装态验证：真实 DSH profile 为环境监测需求生成 20,490 B 原理图（9 个功能块、0 缺口），revision 1→2 且保持 `Draft`，真实 ERC 为 0 error / 8 library warning；`canvas.schematic` 随后加载 7 元件 / 5 网络 / 23 条导线，DSH 重启后画布仍在。

## PCB 物化（M25-C）

`hermod_generate_board` 与带 `artifact: "board"` 的 `design.generate` RPC 复用同一份编译规格。Thor 在 `$DSH_HOME/hermod-designs/<canvas>/board.kicad_pcb` 写出脚手架布局与简化双层布线的板文件，再用真实 DRC 校验。只有通过的证据信封才写入 `contract.boardPath` 与 `contract.design.board{path,generatedAt,tool,library_version,componentCount,netCount,trackCount,viaCount,drc}`，经 CAS 打回 `Draft` 并发出 `revised`。error 级违规或未连接项以 `CANVAS_BOARD_GENERATION_FAILED` 失败；规格不完整与 Thor 缺失仍为 `CANVAS_DESIGN_INCOMPLETE` / `CANVAS_DESIGN_UNAVAILABLE`，均不改变 revision。原理图与 PCB 元数据在 `contract.design` 下并存，各带独立时间戳。workspace 依据 `design.board.drc.passed` 把 PCB 产物标为 `ready`，并移除重复的生成动作。安装态验证：同一画布生成 13,456 B 板文件，7 元件 / 5 网络 / 27 条走线 / 22 个过孔；真实 DRC 返回 0 error / 0 未连接 / 7 条封装库 warning，revision 推进到 3 `Draft`，workspace 中原理图与 PCB 均为 `ready`。

## STEP 物化（M25-D）

`hermod_generate_step` 与带 `artifact: "step"` 的 `design.generate` 复用 `contract.boardPath`：Thor 运行 `kicad-cli pcb export step`，只有通过的信封才写入 `contract.stepPath` 与 `contract.design.step{path,generatedAt,tool,library_version,bytes}`，经 CAS 打回 `Draft` 并发出 `revised`。Thor 现在返回绝对 `resolvedOutputPath` 与文件大小，路径不再依赖 DSH 工作目录。缺少板文件返回 `CANVAS_DESIGN_INCOMPLETE`，Thor 缺失返回 `CANVAS_DESIGN_UNAVAILABLE`，导出失败返回 `CANVAS_STEP_GENERATION_FAILED`，均不改变 revision。现有机械门禁通过 Magni `magni_geometry_check` 消费 `stepPath`，workspace 依据 `design.step` 把 STEP 产物标为 `ready`。安装态验证：42,634 B STEP 的 BRep 包围盒为 230.54 × 72.16 × 1.52 mm，在容纳它的测试外壳中通过 CadQuery 2.8.0 容纳检查；按需求 120 × 80 × 30 mm 包络检查时，脚手架板报告 `OUT_OF_ENCLOSURE`，这推动了 M25-E。

## 包络感知板卡物化（M25-E）

`generateBoard` 把编译后的 `mechanical.envelope` 传给 Thor；Thor 在存在包络时选择确定性网格，无包络时保持原单行布局。`contract.design.board` 在原有计数与 DRC 证据之外记录 `placement`、`columns`、`rows`、`fitsEnvelope` 与解析后的 `envelope`。无网格可容纳时，Heimdall 把执行器的 `BOARD_ENVELOPE_TOO_SMALL` 映射为 `CANVAS_BOARD_ENVELOPE_TOO_SMALL`，不改变 revision 与 `boardPath`。安装态验证：120 × 80 × 30 mm 需求生成 4 × 2 网格、板框 70.32 × 58.16 mm，DRC 0 error / 0 未连接，STEP 包围盒 70.32 × 58.16 × 1.52 mm；机械门禁按需求包络以 CadQuery 2.8.0 通过，画布推进到 `Proposed`。

`generateBoard` 还把 Thor 的 `routingMetrics{hpwlMm,riserLengthMm,busLengthMm,totalTrackLengthMm}` 与 `laneOrder` 存入 `contract.design.board`（缺失时为 `null`）。原理图与板生成包含去耦电容 `C1`（100 nF，逻辑轨）与 `C2`（1 uF，输入轨）；安装态验证生成 4 × 2 网格、8 元件 / 27 条走线 / 22 个过孔的板（67.84 × 58.16 mm，HPWL 220.16 mm，通道顺序 `+3V3 → GND → VIN → SCL → SDA`），DRC 0 error，STEP 42,367 B，60,755 B 外壳带 J1 前侧开孔，机械门禁通过（`Proposed`、revision 8）。

## 外壳物化（M25-F）

`hermod_generate_enclosure` 与 `design.generate` 的 `artifact: "enclosure"` 要求 `contract.stepPath` 与已编译的机械包络。Heimdall 将板生成写入的 `contract.design.board.connectors` 归一化后在调用 Magni `generateEnclosure` 时透传（连同真实板 STEP 与包络）；成功后写入 `contract.enclosure{path,interior,outer,envelope,wallThicknessMm,clearanceMm,floorThicknessMm,supportCount,supports,openingCount,openings,fitsEnvelope,bytes,generatedAt,tool,library_version}` 与 `contract.design.enclosure`，经 CAS 打回 `Draft` 并发出 `revised`。生成的 `interior` 写入 `contract.enclosure`，现有机械门禁的 `magni_geometry_check` 无需改动即可按生成的腔体做容纳检查。

错误码：`CANVAS_ENCLOSURE_GENERATION_FAILED`（执行器失败）、`CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL`（外壳放不进需求包络）、`CANVAS_DESIGN_INCOMPLETE`（缺少 `stepPath` 或包络）、`CANVAS_DESIGN_UNAVAILABLE`（Magni 缺失）。均不改变 revision、不写外壳路径。

workspace 新增固定产物 `enclosure`（源 `stepPath`，状态由 `design.enclosure` 派生）；存在 STEP 时提供 `generate-enclosure` 下一动作；`contract.enclosure` 字段提示现在归到该产物。画布 Inspector 的设计标签新增「生成外壳」（无 `stepPath` 时禁用），显示路径、壁厚、支撑数、包络适配、连接器开孔（「连接器开孔 J1 · front 12×4 mm」）与字节数。

安装态验证：120 × 80 × 30 mm 包络内、70.32 × 58.16 × 1.52 mm 板 STEP 生成 45,592 B 开放顶外壳（2 mm 壁、4 支撑、腔体 78.32 × 66.16 × 8.52 mm），CadQuery 2.8.0 容纳检查通过，revision 2 `Draft`；30 × 20 × 10 mm 包络返回 `CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL` 与所需 82.32 × 70.16 × 10.52 mm。

## 固件物化（M25-G）

`hermod_generate_firmware` 与 `design.generate` 的 `artifact: "firmware"` 编译需求、拒绝必填规格缺口，并以 `$DSH_HOME/hermod-designs/<canvas>/firmware` 调用 Brokkr `generateFirmware`。Brokkr 写入 PlatformIO 工程与清单；Heimdall 立即运行 `checkFirmwareProject`，清单声明 `pins[]` 时再叠加原理图引脚校验，只有通过的报告才写入：

设计规格现携带脚手架固件引脚契约：`firmware.mcuRef = "U2"`，`firmware.pins` 包含逻辑轨上的引脚 1（有稳压器为 `+3V3`，否则 `VIN`，`power.vdd`）、引脚 2 `GND`（`power.gnd`），以及存在 I2C 总线/传感器/显示时的引脚 3/4 `SDA`/`SCL`（`i2c.sda`/`i2c.scl`）；假设说明这些引脚跟随确定性原理图脚手架，绑定真实 MCU 前需替换。`generateFirmware` 仅在契约携带 `schematicPath` 时向 Brokkr 传递 `mcuRef` 与 `pins`：无原理图的画布仍生成未声明引脚的清单，有原理图时则声明引脚契约并由 `firmware.check` 对真实网表执行引脚匹配。Thor `thor_export_schematic` 会去掉 KiCad 根页网络名的 `/` 前缀，使 `+3V3`/`GND`/`SDA`/`SCL` 可直接比较。`contract.design.firmware` 额外记录 `mcuRef`、`template` 与 `header`。安装态验证：生成的 native 工程（5 个文件、2,086 B、`native-main`、`include/hermod_board.h`）与原理图 4/4 引脚匹配，`firmware.build` 在 497 ms 内产出 `program` 33,496 B，运行后打印目标、4 个引脚映射与 tick 0–2；画布设计标签显示「native · c · 4 引脚 · U2」「native-main · include/hermod_board.h」「U2: 4/4 匹配」，无控制台错误。

- `contract.firmwarePath`（工程目录）；
- `contract.firmwareCheck`（清单报告）；
- `contract.firmwareBuild{projectDir, environment}`，让现有 Brokkr 构建动作可直接使用；
- `contract.design.firmware{path,generatedAt,tool,library_version,target,language,entry,environment,files,bytes,pinCount,languageAdjusted}`；
- `firmwareBuildResult: null` 清除过期构建。

画布经 CAS 打回 `Draft` 并发出 `revised`。错误码：`CANVAS_FIRMWARE_UNAVAILABLE`（Brokkr 缺失）与 `CANVAS_FIRMWARE_GENERATION_FAILED`（目标/语言不支持、清单校验失败），均不改 revision。workspace 固件产物依据 `firmwareCheck` 变为 `ready`，下一动作进入现有构建/检查流程；设计物化后、生成固件前会出现 `generate-firmware` 动作。设计规格同时识别 `native` / `host build` / `simulator` 目标，用于离线 CI 构建。

安装态验证：native 需求生成 579 B 工程（4 个文件），清单检查通过，真实 `pio run` 474 ms 产出 `.pio/build/native/program` 33,432 B，workspace 固件产物 `ready`，revision 2 `Draft`。

## 跨域一致性检查（M19-A）

`src/cross-domain.ts` 是纯函数，输入 `DesignTree` 与契约，输出 `CrossDomainReport`：

```ts
interface CrossDomainReport {
  passed: boolean
  library_version: string
  errors: CrossDomainError[]
  evidence: { kind: string; detail: string }[]
  checks: CrossDomainCheck[]
}
```

检查规则：

1. **方向**：`provides` / `interface` 边的源端口不能是 `in`，目标端口不能是 `out`。
2. **类型**：两端端口 `kind` 必须一致（power / data / mechanical）。
3. **电压**：两端都是 power 且源选型有 `voltageOut`、目标有 `voltageMin`/`voltageMax` 时，源输出必须落在目标范围内（容差 0.05 V）。
4. **协议**：两端都是 data 时，特定端口（`i2c`/`uart`/`usb`/`spi`/`gpio` 等）与选型 `interfaces` 必须同时支持；契约 BOM 绑定的器件若不支持其端口也会失败。
5. **功率预算**：契约 `powerBudget`（数字或 `{peakCurrentA|peakCurrent}`）不得超过已绑定 `power.*` 选型中最大的 `currentMax`；这是容量检查，不累加负载。

错误码：`INTERFACE_DIRECTION_MISMATCH`、`INTERFACE_KIND_MISMATCH`、`INTERFACE_VOLTAGE_MISMATCH`、`INTERFACE_PROTOCOL_MISMATCH`、`POWER_BUDGET_EXCEEDED`；只读工具在画布不存在时返回 `CANVAS_NOT_FOUND`。

`cross_domain` 门禁把这些错误转换为 CCS 决策节点（字段 `interfaces.<edgeId>`，功率预算为 `interfaces.power_budget_exceeded`）与 `Critical` 热点，选项为 `adjust_upstream` / `adjust_downstream` / `add_adapter` / `defer_with_risk`（功率预算为 `increase_source` / `reduce_load` / `defer_with_risk`）。选项只记录决策，不会自动改写设计；工程师需修改选型或连接后重新运行门禁。

当前边界：检查只使用显式端口与选型快照，不推断自然语言；机械装配孔/连接器禁区尚未接入；每张卡只有一个主选型，因此不会推断同一电源卡不同输出端口的具体电压。

## 固件引脚一致性（M19-A2）

`hermod.firmware.json` 可选声明 MCU 与引脚契约：

```json
{
  "language": "c",
  "target": "esp32s3",
  "entry": "src/main.c",
  "sources": ["src/main.c"],
  "mcuRef": "U1",
  "pins": [
    { "pin": "4", "net": "I2C_SDA", "function": "i2c.sda" },
    { "pin": "5", "net": "I2C_SCL", "function": "i2c.scl" }
  ]
}
```

`firmware.check` 的行为：

1. 清单检查通过后，若 `pins[]` 非空，要求契约 `schematicPath`，否则返回 `FIRMWARE_SCHEMATIC_MISSING`。
2. 通过 `hermodElectrical.exportSchematic` 获取 Thor 解析的 `pins[{ref,pin,netName}]`；Thor 缺失或导出失败返回 `FIRMWARE_SCHEMATIC_UNAVAILABLE`。
3. 只比对 `mcuRef` 对应的元件；找不到该元件返回 `FIRMWARE_MCU_MISSING`。
4. `pin` 精确匹配（空格裁剪），`net` 必须与原理图 `netName` 完全一致；缺失返回 `FIRMWARE_PIN_MISSING`，不一致返回 `FIRMWARE_PIN_NET_MISMATCH`。
5. 未在 manifest 声明的原理图 MCU 引脚只计入 `pinCheck.unused`，不阻断；重复 `pin` 返回 `FIRMWARE_PIN_DUPLICATE`。
6. `pinCheck{mcuRef,declared,matched,mismatched,missing,unused}` 与错误/证据一起写入 `contract.firmwareCheck`，不执行构建命令。

比较的是原理图符号的引脚编号/名称，因此 manifest 的 `pin` 应与 `.kicad_sch` 中该元件引脚的编号（如 `4` 或 `GPIO4`）一致；网络名以 KiCad 生成的 `netName` 为准。

## 画布服务与 Web RPC

Heimdall 通过 `ctx.provide('hermodCanvas', ...)` 暴露 `HermodCanvasService`，并在 `webServer` 与 `connection` 都就绪时注册认证路由 `/hermod/*`：

- 鉴权复用 `ctx.connection.admit()`：浏览器必须持有登录 token 交换出的 Cookie，未认证请求在进入画布逻辑前返回 401/403。
- 协议是 DSH 的 JSON-RPC 信封：`{type:'client-request', rpcId, method, payload}` → `{type:'server-response', rpcId, result}`。
- 端点（客户端 Method 前缀 `canvas.`）：`list`、`get`、`diagnostics`、`knowledge.metrics`、`open`、`selection.alternate.promote`、`bom.export`、`tree.propose`、`tree.move`、`tree.connect`、`tree.disconnect`、`tree.card.status`、`tree.card.selection-type`、`selection.types`、`selection.candidates`、`selection.bind`、`selection.alternate`、`selection.alternate.remove`、`selection.lock`、`selection.constraints`、`bom.aggregate`、`bom.completeness`、`quotes.refresh`、`manufacturing.generate`、`manufacturing.check`、`manufacturing.handoff`、`debug.cases`、`debug.report`、`debug.confirm`、`debug.resolve`、`debug.upgrades`、`debug.apply-upgrades`、`revise`、`answer`、`assign`、`remove`、`hotspot`、`impact`、`gate`、`mesh`、`schematic`、`workspace`、`drawings.generate`、`drawings.preview`、`firmware.check`、`firmware.build`。
- `list` 每项附带确定性 `title`（契约 `requirement.name` → 设计树根卡标题 → 画布 ID），供画布切换器显示；`get` 返回持久化的 `history` 生命周期时间线。
- `tree.propose({canvasId,proposal?,expectedRevision?})` 生成或重建设计树并返回带 `tree` 的最新快照；结构性错误返回 `CANVAS_TREE_INVALID`。
- `tree.move({canvasId,cardId,parentId,index?})`、`tree.connect({canvasId,from,to,kind,fromPort?,toPort?,label?})`、`tree.disconnect({canvasId,edgeId})`、`tree.card.status({canvasId,cardId,status})`、`tree.card.selection-type(...)` 都支持 `expectedRevision`，写回后 `revision + 1` 并打回 `Draft`。
- `selection.candidates({canvasId,cardId?,selectionType?,text?,mpn?,limit?})` 从卡片 `selectionType` 取类型，合并契约 `bom`/`sourcingBom` 调用 Mimir；`selection.bind` 绑定主选型（重置替代料），`selection.alternate` 添加替代料（最多 8 个），类型不兼容返回 `CANVAS_SELECTION_INVALID`。Mimir 缺失返回 `CANVAS_SELECTION_UNAVAILABLE`。
- `debug.upgrades({canvasId,caseId})` 返回已通过调试会话的升级提案；`debug.apply-upgrades({canvasId,caseId,upgradeIds,expectedRevision?})` 生成升级决策节点并返回 `{snapshot,proposals,decisionNodes}`，未通过的会话或过期提案 ID 返回 `CANVAS_INVALID_INPUT`。
- 升级决策执行（M17-A）：`debug.apply-upgrades` 生成的 `upgrade.<cardId>` 节点携带结构化 `upgrade{proposalId,caseId,cardId,kind}`（kind ∈ `power-margin` / `sensing-precision` / `interface-protection` / `mechanical-clearance` / `self-test` / `acceptance`）。`answer` 选择 `apply` 时把提案确定性写入卡片契约的 `upgrades[]` 与 `acceptance[]`；选择 `defer` 时写入 `deferredUpgrades[]` 并在该卡上生成 Warning 热点（`contract-field: upgrade.<cardId>`）。重复解答同一选项不会重复写入；卡片缺失返回 `CANVAS_TREE_INVALID`；事件摘要区分 applied/deferred。
- 选型复核（M20-A）：`answer` 解答 `selection-review.<cardId>` 时，`keep` 保留主选型，`switch:<mpn>` 调用与 `selection.alternate.promote` 相同的候选重取与约束校验后晋升，`defer` 或自由方案记录到卡片契约 `selectionReviews[]` 并生成 Warning 热点。选型相关升级（`power-margin` / `sensing-precision` / `interface-protection` / `mechanical-clearance`）首次 apply 后，若卡片有主选型与替代料则生成复核节点；`self-test` / `acceptance` 不触发。无 Schema 迁移：复核使用普通决策节点与自由形态卡片契约。
- 复核批量、撤销与历史（M20-B）：`selection.reviews({canvasId})` 返回 `{cards:[{cardId,cardTitle,currentMpn,locked,reviews,pending,undoable}],pendingCount}`；`selection.review.batch({canvasId,action:'keep'|'defer',cardIds?,nodeIds?,expectedRevision?})` 顺序解答匹配的未决复核并返回 `{snapshot,resolved}`；`selection.review.undo({canvasId,cardId,decisionId?,expectedRevision?})` 返回 `{snapshot,cardId,decisionId,restoredMpn}`。撤销前校验当前主选型仍匹配被撤销的切换，锁定或已被后续换料改变时返回 `CANVAS_SELECTION_INVALID`。
- 批量撤销与跨画布对比（M20-C）：`selection.review.undo.batch({canvasId,cardIds?,expectedRevision?})` 返回 `{snapshot,undone,skipped}`；`selection.reviews.compare({canvasIds})` 返回 `{canvasIds,canvases,differences,summary}`，差异按卡片标题与选型类型对齐，值包含各画布 `mpn` 与 `latestChoice`。对比只读，不写 revision、不发事件。
- 跨画布回放（M20-D）：`selection.reviews.replay.plan({canvasId,sourceCanvasId,cardIds?})` 返回 `{sourceCanvasId,targetCanvasId,sourceRevision,targetRevision,actions,summary}`，每个动作含 `action:'copy'|'skip'`、`reason`、`previousMpn`、`sourceMpn`、`copySelection`、`copyAlternates` 与 `alternateCount`；只读，不写 revision。`selection.reviews.replay.apply({canvasId,sourceCanvasId,cardIds?,expectedRevision?})` 一次性写入全部可回放卡片并返回 `{snapshot,applied,skipped}`：主选型与替代料从源画布复制（保留源锁定状态），每张卡追加 `choice:'sync'` 留痕。源与目标相同返回 `CANVAS_INVALID_INPUT`；任一无设计树返回 `CANVAS_TREE_INVALID`；过期 revision 返回 `CANVAS_REVISION_CONFLICT`，均不写入。
- `debug.report({canvasId,symptom,cardIds?,expectedRevision?})` 本地定位症状并返回 `{snapshot,case}`；`debug.confirm({canvasId,caseId,suggestionId,evidence,passed})` 记录单条建议（通过必须带证据），`debug.resolve({canvasId,caseId,resolution,evidence})` 记录整体结论；`debug.cases` 只读列出会话。写操作都支持 `expectedRevision` 并打回 `Draft`。
- `bom.aggregate({canvasId})` 汇总主选型与契约 BOM（MPN+厂商去重、数量求和、报价合并、库存/MOQ/交期风险），每行附带 `alternates[]`；`bom.completeness({canvasId})` 对缺少主选型返回 `SELECTION_MISSING` error，对 procurement 风险返回 warning；`bom.export({canvasId})` 返回确定性 CSV（含替代料与约束原因），供采购下载。
- 选型硬约束与锁定（M17-B）：`selection.candidates` 在带 `cardId` 时按选择类型的 `requiredAttributes`/`ports` 与卡片 `contract.selectionConstraints` 计算 `eligibility{eligible,missingAttributes,missingPorts,unmetConstraints}`；约束支持 `min`/`max`/`equals`/`includes`。`selection.bind`/`selection.alternate` 拒绝不满足约束的候选（`contract-bom` 合并行豁免）；已锁定的主选型不能直接替换，先 `selection.lock({locked:false})`。绑定会把候选 `attributes`/`ports` 快照写入 `DesignSelection`；`bom.completeness` 对快照不满足当前约束的绑定返回 `BOM_CONSTRAINT_VIOLATION` warning。
- 固件产物（M17-C / M19-A2）：`firmware.check({canvasId})` 读取契约 `firmwarePath` 并执行确定性清单检查（不运行构建命令）：`hermod.firmware.json` 的 `language/target/entry/sources`、入口与源文件存在性、绝对路径/`..` 逃逸拒绝；结果写入 `contract.firmwareCheck`（`passed`/`errors`/`evidence`/`manifest`/`pinCheck`/`checkedAt`）。声明 `mcuRef`/`pins[]` 时，还会通过 Thor 原理图导出与 `pins[{ref,pin,netName}]` 比对：引脚不存在、网络不一致、MCU 缺失均失败；额外原理图引脚只计入 `pinCheck.unused`，不报错。工作区固定产物 `firmware` 的状态由检查记录派生；失败生成 `check-firmware` 下一动作。清单错误码含 `FIRMWARE_PATH_MISSING`/`FIRMWARE_MANIFEST_MISSING`/`FIRMWARE_MANIFEST_INVALID`/`FIRMWARE_ENTRY_MISSING`/`FIRMWARE_SOURCE_MISSING`/`FIRMWARE_UNSAFE_PATH`；引脚错误码见上。
- 采购导出（M18-A）：`bom.export({canvasId})` 返回确定性 CSV（`filename`/`rowCount`/`bytes`/`csv`），列为 MPN、厂商、数量、引用卡片、来源、报价、锁定、风险、约束问题与替代料；BOM 行新增 `alternates[]`，按主选型聚合每张卡注册的替代料。导出不写 revision、不访问网络。
- 替代料晋升（M18-A）：`selection.alternate.promote({canvasId,cardId,mpn})` 先通过 Mimir 重新取候选并校验当前卡片硬约束，再替换主选型；被替换的原主选型自动回到 `alternates[]`（`reason: 原主选型`）。主选型锁定时拒绝晋升，需先 `selection.lock({locked:false})`；候选详情缺失或约束不满足返回 `CANVAS_SELECTION_INVALID`，Mimir 缺失返回 `CANVAS_SELECTION_UNAVAILABLE`。新主选型按 `selectionFromCandidate` 写入属性/端口快照并锁定。
- 模拟报价刷新（M19-B1）：`quotes.refresh({canvasId,cardId?,scenario?,expectedRevision?})` 对待报价主选型逐项调用 `CanvasQuoteRunner`（由 `index.ts` 接到 Mimir `quoteComponent`），返回 `{snapshot,supplier,scenario,retrievedAt,quotes[{cardId,mpn,quantity,offers}]}` 并写入 `selection.offers`；一次调用可通过 `cardId` 限定单卡，省略时刷新全部已绑定选型。适配器缺失、返回非结构化载荷或调用抛错均返回 `CANVAS_QUOTES_UNAVAILABLE`，不更新树；空选型返回 `CANVAS_SELECTION_INVALID`。场景由适配器校验（模拟器：`normal`/`shortage`/`price-spike`/`long-lead`/`no-offer`），Heimdall 不解释报价语义。
- DFM 预检（M19-D）：契约可选 `manufacturingPanel{widthMm,heightMm,gapMm,edgeRailMm,minEdgeRailMm,minPanels}` 与 `manufacturingImpedance{stackup,rules}` 传给 Thor `checkDfm`；结果中的 `board{segments,closed,widthMm,heightMm}`、`panel{columns,rows,count,utilization}`、`impedance{rules[].computedOhm}` 与 checks/warnings 写入 `contract.manufacturing.dfm`。DFM 错误（`EDGE_CUTS_OPEN`、`PANEL_FIT_FAILED`、`IMPEDANCE_OUT_OF_TOLERANCE` 等）并入就绪检查 errors；Thor 未提供 `checkDfm` 时只加 `MANUFACTURING_DFM_UNAVAILABLE` warning。`manufacturing.handoff({canvasId,expectedRevision?})` 读取已就绪制造包，对板文件、全部 Gerber、钻孔与坐标文件计算 SHA-256，写入 `contract.manufacturingHandoff`（`transport:'local'`、数量取 `manufacturingOrder.quantity`，默认 5）；不访问网络，未就绪返回 `CANVAS_MANUFACTURING_NOT_READY`。
- 模拟板厂（M19-E）：`manufacturing.quote({canvasId,quantity?,scenario?,expectedRevision?})` 使用制造包 DFM 板框（缺板框返回 `CANVAS_MANUFACTURING_NOT_READY`）与契约 `manufacturingOrder{quantity,layers}` 的选项调用板厂适配器，返回 `{quote,snapshot}` 并把报价内容写入 `contract.manufacturingQuote`；`scenario` 支持 `normal|express|economy`，非法值返回 `CANVAS_INVALID_INPUT`。`manufacturing.order({canvasId,expectedRevision?})` 先核对 `manufacturing.check.passed`、`contract.manufacturingHandoff` 与 `contract.manufacturingQuote`，再以交付清单各文件 SHA-256 的组合散列作为包指纹调用 `placeOrder`，返回 `{order,snapshot}` 并写入 `contract.manufacturingOrderReceipt`。订单状态固定 `simulated`，不发网络请求；未就绪返回 `CANVAS_MANUFACTURING_NOT_READY`，适配器抛错返回 `CANVAS_BOARD_HOUSE_UNAVAILABLE`，均不改 revision。适配器可通过 `CanvasServiceOptions.boardHouse` 注入替换。
- 制造包（M19-C）：`manufacturing.generate({canvasId,expectedRevision?})` 要求契约 `boardPath`，调用 `CanvasManufacturingRunner`（由 `index.ts` 接到 Thor `exportManufacturing`），把 `{generatedAt,boardPath,tool,libraryVersion,files{gerber,drill,position},totalBytes}` 与 `check{passed,errors,warnings,totals}` 写入 `contract.manufacturing`，CAS 打回 `Draft` 并发出 `revised` 事件。`manufacturing.check` 读取已记录索引，用 `statSync` 核对每个文件、板源、Edge.Cuts、钻孔与坐标行数后重新写回检查结果。错误码 `CANVAS_MANUFACTURING_SOURCE_MISSING`/`CANVAS_MANUFACTURING_UNAVAILABLE`/`CANVAS_MANUFACTURING_FAILED`/`CANVAS_MANUFACTURING_MISSING`；BOM 完整性错误与最近 DRC 失败只生成 `MANUFACTURING_BOM_INCOMPLETE`/`MANUFACTURING_DRC_FAILED` warning。
- `gate({canvasId,stage,contract?})` 与 `hermod_advance_stage` 共用 `runStageGate`：执行契约门禁与 Thor/Magni 证据检查，把最新报告写入 `canvas.gateReports`（每阶段保留一条），并返回 `{result,canvas,report}`。
- `mesh({canvasId,stepPath?,parts?,tolerance?,maxTriangles?})` 从契约 `stepPath` 或 `parts` 读取 STEP，调用 Magni 的 `exportMesh` 细分真实 BRep 几何，返回扁平顶点/索引/包围盒与逐部件偏移；Magni 缺失或网格导出失败返回 `CANVAS_MESH_UNAVAILABLE`。
- `schematic({canvasId,schematicPath?})` 从契约 `schematicPath`（或显式参数）调用 Thor 的 `exportSchematic`，读取生成的 SVG 并返回 `{svg,svgPath,svgBytes,components,nets,componentCount,netCount,wireCount,wires,pins,truncated,geometryTruncated,libraryVersion}`；SVG 上限 2 MB，Thor 缺失、导出失败或文件不可读返回 `CANVAS_SCHEMATIC_UNAVAILABLE`。`wires` 是已分配网络的导线线段，`pins` 是符号引脚坐标、UUID 与该引脚所在网络；画布按网表 `nodes[].ref` 匹配 `<desc>` 参考位号，按 `wires` 坐标匹配 SVG 导线路径，并用 `pins[].uuid` / `ref+pin` 对齐 ERC/DRC item 做引脚级标记。ERC/DRC 证据的 `details.violations[].refs/nets/items` 让证据卡「定位原理图」直接高亮违规元件、网络与具体引脚。
- 机械门禁的 geometry 证据在契约提供 `parts` 时按装配体逐件检查（`parts` 可替代 `stepPath` 满足必填要求），Magni 的 `interferenceRegions` 随门禁报告持久化，画布用红色框标注。电气门禁的 DRC 报告保留违规 `items[].pos`，画布将其渲染为红点。
- `workspace({canvasId})` 返回只读工程图投影（四层节点/类型化边/下一动作），用于画布「工程图」视图；不调用 `open`/`gate`，读前后 revision 与 Kvasir 留痕不变。
- `diagnostics({canvasId})` 返回 `{filename,bundle}`：包含格式版本、生成时间、隐私提示、运行时（Node/平台/DSH_HOME/store path）、当前画布快照、工程图投影、画布列表，以及本地指标与 `$DSH_HOME/kvasir-traces.jsonl` 最近 200 条；不写 revision、不发事件、不访问网络。
- `drawings.generate({canvasId,artifact,expectedRevision?})` 生成 `schematic|pcb|bom|step|mechanical-drawing` 之一，成功返回 `{artifact,tool,libraryVersion,path,bytes?,format?,at,canvas}`；`drawings.preview({canvasId,artifact})` 只读返回 `{svg,path,bytes}`，仅 `schematic|pcb|mechanical-drawing` 有内联预览。
- `impact({kind})` 是只读预览：返回拖放该模块类型将触发的 Thor/Magni 检查（`known=false` 表示暂无静态规则）。
- 所有写端点都支持 `expectedRevision`；`open` 可为旧画布初始化 `graph`。
- 路由通过 `ctx.inject(['connection','webServer'], ...)` 惰性注册，无 Web 载体的 headless profile 不会挂载它。

## 下游影响预览

`ImpactRule` 把阶段字段映射到执行器校验项，例如：

- `sourcing.components` → `thor/thor_lint_bom` + `magni/magni_interference_check`
- `sourcing.powerBudget` → `thor/thor_check_environment`
- `electrical.netlist` → `thor/thor_export_step`
- `mechanical.enclosure` / `mounting` → `magni/magni_interference_check`

默认规则见 `src/impacts.ts`，可通过配置 `impactRules` 覆盖。模块拖放预览使用 `moduleImpactRules`（按 `kind` 映射到**门禁检查名**，如 `mcu → thor/erc + thor/drc + magni/geometry`），通过 `canvas.impact` 读取；画布用同一组检查名把证据卡与模块类型联动高亮。

## Mimir 推荐

Heimdall 在生成决策节点后，通过 `ctx.get('hermodKnowledge')` 调用 Mimir 服务：

- 请求只包含 `stage`、`field`、`evidence` 与候选选项；
- Mimir 只返回策展 S/A 与人工批准为 A 的晋升条目，B 级留痕与 P/Rejected 晋升不参与；
- 写回结构化 `recommendation`（`optionId` / `tier` / `confidence` / `basis` / `downstream`，下游检查取自被推荐选项的 `downstream`），并同步兼容字段与 `recommendation-applied` 历史；
- 服务缺失或调用失败时静默降级，门禁不受影响。

## 画布持久化

文件结构：

```json
{
  "version": "hermod-canvases@1",
  "canvases": [
    {
      "id": "cv_...",
      "stage": "sourcing",
      "state": "Proposed",
      "revision": 4,
      "contract": {},
      "decisionNodes": [],
      "riskHotspots": [],
      "history": []
    }
  ]
}
```

每次状态变更（创建、契约更新、决策解答、推荐附加、Proposed/Accepted/Rejected、重开）都会以 tmp + rename 原子写盘；写盘失败只告警，门禁继续工作。加载时逐条校验画布结构，避免脏数据进入状态机。

配置：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `canvasPath` | `$DSH_HOME/hermod-canvases.json`（无则 `.hermod/hermod-canvases.json`） | 画布持久化文件（`canvasBackend: file`） |
| `canvasBackend` | `file` | 存储后端：`file`（本地 JSON）或 `sqlite`（共享数据库） |
| `canvasDatabasePath` | `$DSH_HOME/hermod-canvases.sqlite` | SQLite 数据库路径（`canvasBackend: sqlite`） |
| `metricsPath` | `$DSH_HOME/hermod-metrics.jsonl` | 本地指标 JSONL；设为空字符串禁用 |

真实 DSH 两阶段验证：进程 A 创建画布、解答 `powerBudget`、推进到 `Proposed` 后退出；进程 B 仅凭 `canvasPath` 启动即读到同一画布（revision 4、契约与决策解答完整）。

## 配置补充

`recommendations: true` 控制是否调用 Mimir；默认开启。

## 执行器证据门禁

`stageEvidence` 把阶段推进与真实执行器结果绑定：

| 阶段 | 检查 | 路径字段 | 默认 |
|---|---|---|---|
| `electrical` | `thor.runErc` | `schematicPath` | required / Critical |
| `electrical` | `thor.runDrc` | `boardPath` | required / Critical |
| `mechanical` | `magni.geometryCheck` | `stepPath` | required / Critical |
| `cross_domain` | `magni.feaCheck` | `fea`（结构化入参） | optional / Warning |
| `cross_domain` | `magni.thermalCheck` | `thermal`（结构化入参） | optional / Warning |

流程：

1. 路径字段并入该阶段的必填契约；缺失时仍走 CCS 澄清，生成决策节点；
2. 字段齐备后通过 `ctx.get('hermodElectrical')` / `ctx.get('hermodMechanical')` 真实调用执行器（不支持由 LLM 传入“已完成”结论）；
3. 任一 required 检查失败 → `blocking.kind = 'executor_failed'`，画布保持 `Draft`，失败检查在对应路径字段上生成 `Critical` 热点（相同热点自动去重）；
4. 可选检查（`required: false`）只在对应字段存在时运行，失败只生成 `Warning` 热点，不阻断；`cross_domain` 的 `fea` / `thermal` 即走此路径；
5. 执行器服务未挂载 → `blocking.kind = 'evidence_unavailable'`，不会静默放行；
6. 全部通过后才 `Proposed`，`executorChecks` 随工具输出返回，包含 `library_version`、错误码与原始证据。

真实 DSH 验证：`electrical`（ERC+DRC）与 `mechanical`（STEP 几何）均真实通过；短路板使 `electrical` 返回 `executor_failed`、画布保持 `Draft`、`boardPath` 生成 `Critical` 热点；同一失败重试不会重复热点。

## 事件

```ts
interface HermodCanvasEvent {
  at: string
  action:
    | 'advance' | 'decision-resolved' | 'accepted' | 'rejected' | 'opened'
    | 'revised' | 'module-assigned' | 'module-removed' | 'hotspot-marked'
    | 'debug-reported' | 'debug-confirmed'
  summary: string
  canvas: CanvasSnapshot
}
```

通过 Cordis 事件总线发布为 `hermod/canvas-event`，Kvasir 监听并写入 B 级留痕。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `stageRequirements` | 见 `src/stages.ts` | 每个阶段要求的契约字段（支持 `a.b` 点路径） |
| `autoPropose` | `true` | 契约通过后自动把画布从 `Draft` 推进到 `Proposed` |
| `impactRules` | 见 `src/impacts.ts` | 决策选项的下游执行器预览规则 |
| `moduleImpactRules` | 见 `src/impacts.ts` | 拖放模块类型（`kind`）的下游执行器预览规则 |
| `stageEvidence` | `electrical`: ERC+DRC；`mechanical`: geometry；`cross_domain`: FEA+thermal（可选） | 阶段执行器证据规则（`executor` / `check` / `pathField` 或 `inputField` / `required` / `level`） |

## 开发

```sh
cd dsh-hermod-heimdall
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

测试覆盖：状态机、契约写回、决策解答、接受/拒绝、重复门禁去重、下游预览、Mimir 推荐写回、事件发布、真实 `defineTool` 执行链路，以及制造包归一化/就绪检查/文件丢失、DFM 归一化/失败阻断、交付清单校验和、模拟板厂报价确定性/场景/非法输入、模拟下单与回执持久化、未就绪与适配器失败分支、升级后选型复核的保留/切换/暂缓/约束失败与 workspace 归属、批量复核、批量撤销、撤销切换、历史解析、跨画布对比与回放计划/应用/跳过原因/无操作/CAS、设计规格编译、原理图/PCB/STEP 生成、外壳生成 + 连接器透传/开孔写回 + 过小映射 + workspace 产物、固件工程生成 + 清单/构建接线 + native 目标 + 失败映射、包络感知布局、过小包络映射、逐产物时间戳与 workspace 就绪度（243 个测试）。

## 本地挂载到 DSH

```yaml
- insert:
    - id: hermod-heimdall
      name: '/absolute/path/to/dsh-hermod-heimdall/lib/index.js'
      config:
        autoPropose: true
```

```sh
npx @deepseek-ai/dsh@0.2.2-rc.5 --patch /tmp/hermod.cordis.yml --profile web --no-open
```

## 目录

- `src/canvas.ts` — 画布类型、状态机、契约合并/点路径写入、热点排序
- `src/stages.ts` — 阶段词汇与默认契约要求
- `src/impacts.ts` — 下游影响预览规则
- `src/advance-stage.ts` — 门禁核心逻辑（契约校验 + 执行器证据，无传输依赖）
- `src/executors.ts` — 执行器服务 key、证据规则类型与证据信封校验
- `src/schemas.ts` — 共享输出 Schema
- `src/cross-domain.ts` — 跨域一致性纯函数、错误码与 CCS 选项
- `src/selection-review.ts` — 升级后选型复核的确定性字段、选项与证据
- `src/design-spec.ts` — 需求到设计规格编译器
- `src/tools.ts` — 12 个工具与模型可见渲染
- `src/events.ts` — `hermod/canvas-event` 契约
- `src/config.ts` — Schemastery 配置
- `tests/` — 状态机、门禁、CCS 集成、真实 `defineTool` 执行链路
