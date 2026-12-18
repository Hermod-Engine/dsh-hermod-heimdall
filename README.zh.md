<p align="center"><img src="https://raw.githubusercontent.com/Hermod-Engine/.github/main/docs/portal/assets/hermod.jpeg" alt="Hermod logo" width="96" height="96"></p>

# dsh-hermod-heimdall —— Hermod 编排与检查点

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [文档门户](https://hermod-engine.github.io/.github/)

> 预发布：`dsh-hermod@0.1.0` 已作为 Hermod Bundle 的一部分发布到 npm。

Heimdall 是 Hermod 的指挥中枢，负责画布背后的设计流程：把需求编译为设计规格，通过执行器生成真实产物，运行六个检查点，把缺失信息变成决策卡，把设计树投影为工程图工作区，并安全持久化每一次修改。

## 它能为你做什么

- **把需求变成设计规格。** `buildDesignSpec` 推导功能块（含温度、湿度、气压与 IMU 感知，以及带 CDC/HID 描述符骨架与 I²C 设备表的 USB 数据接口）、电源轨、接口、外壳包络、环境感知侧壁通风槽、由 lid/cover 措辞派生的可选顶盖（需要气流时带顶部通风槽）、固件目标与产物计划，并把不支持的需求列为明确的必填缺口，而不是猜测。
- **通过执行器生成真实产物。** 在产品 Inspector 中可以生成原理图、PCB、STEP、外壳与固件。每次生成都会运行对应真实检查（ERC、DRC、清单/引脚检查），只有成功才写入契约路径，成功后画布打回 `Draft`，失败绝不推进 revision。
- **运行六个确定性检查点。** 提案 → 选型 → 电子 → 机械 → 跨域 → 调试。每个门禁调用真实执行器服务，把报告存入 `gateReports`，证据缺失或失败时以结构化错误阻断。
- **信息缺失时主动询问，而不是硬报错。** 缺失的契约字段或跨域冲突会变成带选项、知识推荐与自由输入的决策卡；解答写回契约，暂缓或自定义方案会生成风险热点。
- **保持设计一致。** 带硬约束与锁定的选型、BOM 汇总/导出、替代料晋升、升级后选型复核（批量/撤销/跨画布对比回放）、调试会话、升级建议，以及制造/DFM/交付清单/模拟板厂流程，都经同一个 revision 安全服务完成。
- **驱动工作区与实时协作。** 只读投影生成「产品 → 域 → 功能卡 → 交付物」节点、类型化边与按优先级排序的下一步动作。SQLite 持久化支持多进程按行 CAS；SSE 把变更推送到打开的画布。
- **留下本地审计轨迹。** 画布事件与执行器结果写入 Kvasir 留痕与本地诊断包，不上传任何数据。

## 架构一览

[![Heimdall 门禁流程](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.zh.svg)](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.zh.svg)

*需求编译、产物生成、阶段检查点、证据收集与 Kvasir 留痕回流。*

## 通过画布使用

你通常通过 Hermod 画布与 Heimdall 交互：

1. 在需求表单描述产品并生成建议设计树。
2. 读取设计规格，在产品 Inspector 中生成原理图、PCB、STEP、外壳与固件。
3. 运行检查点并查看证据卡；按需解答决策卡或补充契约字段。
4. 绑定选型、查看 BOM 风险、导出制造文件、记录调试会话并应用升级建议。

## 工具与端点

模型可见工具包括：

| 工具 | 用途 |
| --- | --- |
| `hermod_generate_design_spec` | 把需求编译为带缺口与假设的设计规格 |
| `hermod_generate_design` | 按规格生成原理图、PCB、STEP、外壳或固件 |
| `hermod_generate_board`、`hermod_generate_step`、`hermod_generate_enclosure`、`hermod_generate_firmware` | 单个产物生成快捷工具 |
| `hermod_advance_stage` | 对契约运行阶段检查点 |
| `hermod_check_cross_domain` | 只读的接口与供电预算一致性检查 |
| `hermod_resolve_decision`、`hermod_revise_proposal` | 解答决策卡或修订提案 |
| `hermod_get_canvas`、`hermod_resolve_canvas` | 读取或定位画布 |

认证 `/hermod/*` 桥以 JSON-RPC 向 Web 界面暴露相同能力，另有 `GET /hermod/events` 提供 SSE 更新。主要端点组：`canvas.*`（list/get/open/revise/answer/gate/workspace/schematic/mesh/tree.*）、`design.spec` / `design.generate`、`drawings.*`、`selection.*`、`bom.*`、`quotes.refresh`、`manufacturing.*`、`debug.*`、`firmware.*`、`knowledge.metrics`、`canvas.diagnostics`。

## 配置

| 字段 | 默认值 | 作用 |
| --- | --- | --- |
| `stageRequirements` | 见 `src/stages.ts` | 每个阶段必填的契约字段（支持点路径） |
| `autoPropose` | `true` | 契约通过后自动从 `Draft` 推进到 `Proposed` |
| `impactRules` | 见 `src/impacts.ts` | 决策选项的下游检查预览 |
| `moduleImpactRules` | 见 `src/impacts.ts` | 拖动模块类型的下游检查预览 |
| `stageEvidence` | 电子：ERC+DRC；机械：geometry；跨域：FEA+热阻（可选） | 每个阶段的执行器证据规则 |
| `canvasBackend` | `file` | `file`（带 `.bak` 的 JSON）或 `sqlite`（多进程按行 CAS） |
| `canvasDatabasePath` | `$DSH_HOME/hermod-canvases.sqlite` | SQLite 画布数据库路径 |
| `watchIntervalMs` | `1000` | 订阅检测外部 revision 的轮询间隔 |

## 数据与隐私

画布、契约、历史、门禁报告、留痕、指标与生成的设计保存在本机 `$DSH_HOME`（默认 `~/.dsh`）。诊断包在本地生成，不会上传；其中包含未决决策、失败门禁检查、失败产物、调试会话与环境变量标记的确定性摘要。可使用随包发布的 `scripts/migrate-store.mjs` 与 `scripts/backup-store.mjs` 把 JSON 画布迁移到 SQLite 或创建经过校验的备份。

## 边界

- 跨域检查依赖结构化契约数据与选型快照，不解析自然语言描述。
- 在 DSH 支持多 principal 之前，共享使用单一认证身份。
- JSON 存储为单进程；多进程或团队使用请选择 SQLite 后端。
- 可选 FEA/热阻检查为软约束并带置信度，不单独充当硬门禁。

## 开发

```sh
cd dsh-hermod-heimdall
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

另见[状态与边界](https://github.com/Hermod-Engine/.github/blob/main/docs/status.zh.md)与[文档门户](https://hermod-engine.github.io/.github/)。
