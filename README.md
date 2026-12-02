# dsh-hermod-heimdall

Hermod 的编排与门禁插件：维护设计阶段状态机、校验阶段契约、生成 CCS 决策节点，并维护画布状态。它不包含任何电子或机械设计逻辑。

## 当前状态（Milestone 4）

- DSH/Cordis 插件骨架：`name = 'hermod-heimdall'`，`inject = ['tools']`
- 4 个工具：`hermod_advance_stage`、`hermod_get_canvas`、`hermod_resolve_decision`、`hermod_resolve_canvas`
- 画布持久化当前契约：决策解答可把 `fieldValue` 写回契约，后续门禁可省略 `contract` 直接校验画布
- CCS 下游影响预览：决策选项携带 `thor` / `magni` 将触发的校验项
- Mimir 推荐：决策节点自动带 `recommendedOptionId` / `recommendationBasis` / `recommendationTier`（策展 S/A + 人工批准的 A 级晋升；P/Rejected 不参与）
- 画布状态机：`Draft → Proposed → Accepted / Rejected`；在 `Accepted` / `Rejected` 下修改决策自动打回 `Draft`
- 风险热点：`Critical / Warning / Info`，按严重程度排序
- 发布 `hermod/canvas-event` 供 Kvasir 留痕；`DecisionResolution` 可供 Mimir 后续推荐
- `CanvasStore` 目前是进程内内存实现；跨会话持久化属于后续里程碑

## 与 DSH 平台的契约

DSH 插件是 Cordis 插件（`apply(ctx, config)`），模型可见工具用 `ctx.tools.register(defineTool(...))` 注册。

- 工具参数与输出 Schema 使用 DSH 原生 `ParameterSchemaSpec` / `ValueSchemaSpec`，**不是 Zod**。
- 插件配置使用 `@deepseek-ai/schemastery`。
- 注册即 effect：插件卸载时工具自动注销；`defineTool` 会在 `execute` 前校验模型参数。
- 版本锁定：`@deepseek-ai/dsh-tools@0.2.2-rc.5`（npm `latest` 指向旧版 `0.0.1-rc.1`）。

## 工具

| 工具 | 作用 |
|---|---|
| `hermod_advance_stage` | 校验阶段契约；缺失字段返回 `clarification_required` + 决策节点；通过后推进画布 |
| `hermod_get_canvas` | 读取画布：状态、契约、决策节点、解答、风险热点 |
| `hermod_resolve_decision` | 记录工程师选择：`optionId` / `freeText` / `fieldValue`，可写回契约 |
| `hermod_resolve_canvas` | 对 `Proposed` 画布执行 `accept` / `reject` |

## 画布模型

```ts
interface CanvasSnapshot {
  id: string
  stage: DesignStage
  state: 'Draft' | 'Proposed' | 'Accepted' | 'Rejected'
  revision: number
  contract: Record<string, JsonValue>
  decisionNodes: DecisionNode[]
  riskHotspots: RiskHotspot[]
  history: CanvasHistoryEntry[]
  createdAt: string
  updatedAt: string
}
```

- **决策节点**：证据摘要、2-4 个选项、每个选项的成本/风险/下游影响、强制自由文本逃生舱、可选 `recommendedOptionId` / `recommendationBasis` / `recommendationTier`（由 Mimir 填充）、可选 `resolution`。
- **状态机**：任何在 `Accepted` / `Rejected` 状态下的决策编辑都会自动打回 `Draft`，并在 `history` 中记录 `reopened`。
- **契约写回**：`hermod_resolve_decision` 提供 `fieldValue` 时，用点路径写回 `contract`；下一次 `hermod_advance_stage` 可省略 `contract`。
- **去重**：同一字段重复门禁不会重复生成未解决的决策节点。

## 下游影响预览

`ImpactRule` 把阶段字段映射到执行器校验项，例如：

- `sourcing.components` → `thor/thor_lint_bom` + `magni/magni_interference_check`
- `sourcing.powerBudget` → `thor/thor_check_environment`
- `electrical.netlist` → `thor/thor_export_step`
- `mechanical.enclosure` / `mounting` → `magni/magni_interference_check`

默认规则见 `src/impacts.ts`，可通过配置 `impactRules` 覆盖。

## Mimir 推荐

Heimdall 在生成决策节点后，通过 `ctx.get('hermodKnowledge')` 调用 Mimir 服务：

- 请求只包含 `stage`、`field`、`evidence` 与候选选项；
- Mimir 只返回策展 S/A 与人工批准为 A 的晋升条目，B 级留痕与 P/Rejected 晋升不参与；
- 写回 `recommendedOptionId`、`recommendationBasis`、`recommendationTier`，并记录 `recommendation-applied` 历史；
- 服务缺失或调用失败时静默降级，门禁不受影响。

## 配置补充

`recommendations: true` 控制是否调用 Mimir；默认开启。

## 事件

```ts
interface HermodCanvasEvent {
  at: string
  action: 'advance' | 'decision-resolved' | 'accepted' | 'rejected'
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

## 开发

```sh
cd dsh-hermod-heimdall
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

测试覆盖：状态机、契约写回、决策解答、接受/拒绝、重复门禁去重、下游预览、Mimir 推荐写回、事件发布、真实 `defineTool` 执行链路。

## 本地挂载到 DSH

```yaml
- insert:
    - id: hermod-heimdall
      name: '/absolute/path/to/dsh-hermod-heimdall/lib/index.js'
      config:
        autoPropose: true
```

```sh
npx @deepseek-ai/dsh@0.2.2-rc.5 --profile web --patch /tmp/hermod.cordis.yml --no-open
```

## 目录

- `src/canvas.ts` — 画布类型、状态机、契约合并/点路径写入、热点排序
- `src/stages.ts` — 阶段词汇与默认契约要求
- `src/impacts.ts` — 下游影响预览规则
- `src/advance-stage.ts` — 门禁核心逻辑（无传输依赖）
- `src/schemas.ts` — 共享输出 Schema
- `src/tools.ts` — 4 个工具与模型可见渲染
- `src/events.ts` — `hermod/canvas-event` 契约
- `src/config.ts` — Schemastery 配置
- `tests/` — 状态机、门禁、CCS 集成、真实 `defineTool` 执行链路
