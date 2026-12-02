# dsh-hermod-heimdall

Hermod 的编排与门禁插件：维护设计阶段状态机、校验阶段契约、生成 CCS 决策节点，并维护画布状态。它不包含任何电子或机械设计逻辑。

## 当前状态（Milestone 1）

- DSH/Cordis 插件骨架：`name = 'hermod-heimdall'`，`inject = ['tools']`
- 工具 `hermod_advance_stage`：确定性门禁，返回结构化 JSON 证据
- 契约字段缺失时返回 `clarification_required` 信号 + CCS 决策节点（含自由文本逃生舱）
- 画布状态机：`Draft → Proposed → Accepted / Rejected`；在 `Accepted` / `Rejected` 状态下修改决策节点会自动打回 `Draft`
- 风险热点：`Critical / Warning / Info`，按严重程度排序
- `CanvasStore` 目前是进程内内存实现；持久化与 Kvasir 留痕属于后续里程碑

## 与 DSH 平台的契约

DSH 插件是 Cordis 插件（`apply(ctx, config)`），模型可见工具用 `ctx.tools.register(defineTool(...))` 注册。

- 工具参数与输出 Schema 使用 DSH 原生 `ParameterSchemaSpec` / `ValueSchemaSpec`，**不是 Zod**。
- 插件配置使用 `@deepseek-ai/schemastery`。
- 注册即 effect：插件卸载时工具自动注销；`defineTool` 会在 `execute` 前校验模型参数。

版本锁定：`@deepseek-ai/dsh-tools@0.2.2-rc.5`（注意 npm `latest` 指向旧版 `0.0.1-rc.1`）。

## 开发

```sh
cd dsh-hermod-heimdall
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## 本地挂载到 DSH Web

构建后创建 overlay（路径必须是绝对路径）：

```yaml
# /tmp/hermod.cordis.yml
- insert:
    - id: hermod-heimdall
      name: '/absolute/path/to/dsh-hermod-heimdall/lib/index.js'
      config:
        autoPropose: true
```

启动：

```sh
npx @deepseek-ai/dsh@0.2.2-rc.5 --profile web --patch /tmp/hermod.cordis.yml --no-open
```

启动日志会出现 `registered hermod_advance_stage`。随后可在 Web UI 中让模型调用该工具。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `stageRequirements` | 见 `src/stages.ts` | 每个阶段要求的契约字段（支持 `a.b` 点路径） |
| `autoPropose` | `true` | 契约通过后自动把画布从 `Draft` 推进到 `Proposed` |

## 工具返回

`hermod_advance_stage({ stage, contract, canvasId? })` 返回：

```json
{
  "passed": false,
  "stage": "sourcing",
  "clarificationRequired": true,
  "canvas": { "id": "cv_...", "state": "Draft", "revision": 1 },
  "blocking": {
    "kind": "clarification_required",
    "reason": "Missing required contract field(s) for sourcing: components, powerBudget.",
    "missingFields": ["components", "powerBudget"]
  },
  "decisionNodes": [
    {
      "id": "dn_...",
      "field": "components",
      "title": "补充选型阶段字段：components",
      "evidence": "字段 components 缺失或为空，无法通过 Hermod sourcing 门禁。",
      "allowFreeText": true,
      "options": [
        { "id": "manual_supply", "label": "手工补充", "cost": "low", "risk": "low", "downstream": [] },
        { "id": "defer_with_risk", "label": "标记风险后延期", "cost": "low", "risk": "high", "downstream": [] }
      ]
    }
  ],
  "evidence": [
    { "kind": "clarification", "detail": "Generated 2 decision node(s) and 2 risk hotspot(s)." },
    { "kind": "canvas_state", "detail": "Canvas cv_... remains Draft (rev 1)." }
  ]
}
```

## 目录

- `src/canvas.ts` — 画布类型、状态机、风险热点排序
- `src/stages.ts` — 阶段词汇与默认契约要求
- `src/advance-stage.ts` — 门禁核心逻辑（无传输依赖，可单测）
- `src/tools.ts` — `defineTool` 包装与模型可见渲染
- `src/config.ts` — Schemastery 配置
- `src/index.ts` — Cordis 插件入口
- `tests/` — 状态机、门禁、真实 `defineTool` 执行链路
