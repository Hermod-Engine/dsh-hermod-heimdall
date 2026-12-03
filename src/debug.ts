/**
 * Physical-world debugging sessions attached to the design tree.
 *
 * A symptom is localized to a small set of candidate cards, each card emits
 * deterministic debug suggestions with an expected result, and only an
 * evidence-backed confirmation closes the case. Confirmation is the single
 * point that emits a `debug-confirmed` event for Kvasir's silent reflux.
 */

import { randomUUID } from 'node:crypto'
import type { DesignCard, DesignTree } from './design-tree.js'
import type { DownstreamImpactPreview } from './canvas.js'
import { upgradeKindForCard, type UpgradeKind } from './upgrades.js'

export const DEBUG_CASE_STATUSES = ['open', 'diagnosing', 'confirmed', 'closed'] as const
export type DebugCaseStatus = (typeof DEBUG_CASE_STATUSES)[number]

export const DEBUG_SUGGESTION_STATUSES = ['pending', 'passed', 'failed'] as const
export type DebugSuggestionStatus = (typeof DEBUG_SUGGESTION_STATUSES)[number]

export interface DebugSuggestion {
  id: string
  cardId: string
  title: string
  detail: string
  /** What the engineer should observe for a pass. */
  expected: string
  status: DebugSuggestionStatus
  evidence?: string
  confirmedAt?: string
}

export interface DebugCase {
  id: string
  symptom: string
  reportedAt: string
  status: DebugCaseStatus
  candidateCardIds: string[]
  suggestions: DebugSuggestion[]
  resolution?: 'passed' | 'failed'
  resolvedAt?: string
  /** Evidence collected across confirmed suggestions. */
  evidence: string[]
}

export interface DebugCaseOptions {
  newId?: () => string
  now?: () => string
  cardIds?: string[]
}

const POWER_WORDS = ['usb', '供电', '电源', '电池', '电压', '电流', '充电', '纹波', '功耗']
const MECHANICAL_WORDS = ['结构', '外壳', '装配', '干涉', '间隙', '螺丝', '固定', '尺寸']
const DISPLAY_WORDS = ['显示', '屏幕', 'oled', 'lcd', '亮度']
const CODE_WORDS = ['固件', '程序', '代码', '烧录', '日志', '通信', '驱动']
const SENSE_WORDS = ['传感', '温度', '湿度', '采集', '精度', '漂移']

function tokensOf(text: string): string[] {
  const lower = text.toLowerCase()
  const parts = lower.split(/[^a-z0-9一-鿿]+/).filter((part) => part.length >= 2)
  const tokens = new Set<string>([lower, ...parts])
  for (const part of parts) {
    if (!/[一-鿿]/.test(part)) continue
    for (let index = 0; index + 2 <= part.length; index += 1) {
      tokens.add(part.slice(index, index + 2))
    }
  }
  return [...tokens].filter((token) => token.length >= 2)
}

function cardText(card: DesignCard): string {
  return [
    card.title,
    card.summary ?? '',
    card.kind,
    card.selectionType ?? '',
    JSON.stringify(card.contract),
    card.selection?.mpn ?? '',
    card.selection?.manufacturer ?? '',
    card.ports.map((port) => port.label ?? port.id).join(' '),
  ]
    .join(' ')
    .toLowerCase()
}

function domainBoost(card: DesignCard, symptom: string): number {
  const lower = symptom.toLowerCase()
  const text = cardText(card)
  let boost = 0
  const matches = (words: string[]): boolean =>
    words.some((word) => lower.includes(word) || text.includes(word))
  if (matches(POWER_WORDS) && (card.selectionType?.startsWith('power.') || text.includes('电源'))) {
    boost += 6
  }
  if (matches(MECHANICAL_WORDS) && card.kind === 'mechanical') boost += 6
  if (matches(DISPLAY_WORDS) && card.selectionType === 'interface.display') boost += 6
  if (matches(CODE_WORDS) && (card.kind === 'code' || card.kind === 'test')) boost += 6
  if (matches(SENSE_WORDS) && card.selectionType?.startsWith('sense.')) boost += 6
  return boost
}

/** Rank tree cards against a free-text symptom; returns at most 5 ids. */
export function localizeSymptom(tree: DesignTree, symptom: string): string[] {
  const tokens = tokensOf(symptom)
  const scored = tree.cards
    .map((card) => {
      const title = card.title.toLowerCase()
      const summary = (card.summary ?? '').toLowerCase()
      const selectionType = (card.selectionType ?? '').toLowerCase()
      const contract = JSON.stringify(card.contract).toLowerCase()
      const selection = `${card.selection?.mpn ?? ''} ${card.selection?.manufacturer ?? ''}`.toLowerCase()
      let score = domainBoost(card, symptom)
      for (const token of tokens) {
        if (title.includes(token)) score += 30
        if (summary.includes(token)) score += 12
        if (selectionType.includes(token)) score += 8
        if (selection.includes(token)) score += 18
        if (contract.includes(token)) score += 4
      }
      return { card, score }
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.card.order - right.card.order)
    .slice(0, 5)
  if (scored.length > 0) return scored.map((entry) => entry.card.id)
  return tree.cards.filter((card) => card.id === tree.rootId).map((card) => card.id)
}

function suggestion(
  id: string,
  card: DesignCard,
  title: string,
  detail: string,
  expected: string,
): DebugSuggestion {
  return { id, cardId: card.id, title, detail, expected, status: 'pending' }
}

/** Deterministic debug checklist for one card. */
export function suggestionsForCard(
  card: DesignCard,
  newId: () => string = () => `dsg_${randomUUID()}`,
): DebugSuggestion[] {
  const suggestions: DebugSuggestion[] = [
    suggestion(
      newId(),
      card,
      `核对「${card.title}」契约与证据`,
      '对照提案契约、当前卡片状态与最近一次门禁证据，确认字段没有被手工改坏。',
      '契约字段完整，卡片状态与证据一致。',
    ),
  ]
  const type = card.selectionType ?? ''
  if (card.selection !== undefined) {
    suggestions.push(
      suggestion(
        newId(),
        card,
        `核对主选型 ${card.selection.mpn} 的余量`,
        '检查电压/电流/接口/温度余量，以及库存与替代料是否仍可采购。',
        '主选型满足硬约束，替代料可用。',
      ),
    )
  }
  if (type.startsWith('power.') || card.ports.some((port) => port.kind === 'power')) {
    suggestions.push(
      suggestion(
        newId(),
        card,
        '量测供电电压、纹波与地回路',
        '在负载变化下测量输入电压、纹波和回流路径，确认没有跌落或噪声耦合。',
        '电压与纹波在器件规格范围内，地回路连续。',
      ),
    )
  }
  if (type.startsWith('sense.')) {
    suggestions.push(
      suggestion(
        newId(),
        card,
        '比对传感器读数与参考值',
        '用已知环境或参考仪表比对读数，检查 I2C 地址、上拉和采样周期。',
        '读数在传感器精度范围内，通信无丢包。',
      ),
    )
  }
  if (type === 'interface.display' || type.startsWith('interface.')) {
    suggestions.push(
      suggestion(
        newId(),
        card,
        '检查接口枚举与信号完整性',
        '确认接口枚举、电平、上拉与线序，必要时用示波器检查关键时序。',
        '接口稳定枚举，关键信号无过冲/丢帧。',
      ),
    )
  }
  if (card.kind === 'mechanical') {
    suggestions.push(
      suggestion(
        newId(),
        card,
        '复核装配间隙与紧固',
        '检查真实装配后的干涉、间隙、螺钉长度与安装面平面度。',
        '无干涉，间隙不小于设计值，紧固可靠。',
      ),
    )
  }
  if (card.kind === 'code' || card.kind === 'test') {
    suggestions.push(
      suggestion(
        newId(),
        card,
        '构建、烧录并复现',
        '从干净构建开始烧录固件，保留串口/日志与复现步骤。',
        '构建通过，日志无异常，问题可稳定复现或已消失。',
      ),
    )
  }
  return suggestions.slice(0, 4)
}

/** Create an open debug case with localized candidates and checklists. */
export function createDebugCase(
  tree: DesignTree,
  symptom: string,
  options: DebugCaseOptions = {},
): DebugCase {
  const newId = options.newId ?? (() => `dbg_${randomUUID()}`)
  const now = options.now ?? (() => new Date().toISOString())
  const text = symptom.trim()
  if (text === '') throw new Error('symptom must not be empty')
  const byId = new Map(tree.cards.map((card) => [card.id, card]))
  const requested = (options.cardIds ?? []).filter((id) => byId.has(id))
  const candidateCardIds =
    requested.length > 0 ? requested : localizeSymptom(tree, text)
  const suggestions = candidateCardIds.flatMap((cardId) =>
    suggestionsForCard(byId.get(cardId)!, newId),
  )
  return {
    id: newId(),
    symptom: text,
    reportedAt: now(),
    status: 'open',
    candidateCardIds,
    suggestions,
    evidence: [],
  }
}

function cloneCase(value: DebugCase): DebugCase {
  return structuredClone(value)
}

function hasEvidence(evidence: string): boolean {
  return evidence.trim().length > 0
}

/**
 * Record one suggestion outcome. A pass requires evidence; the case is
 * confirmed only when every suggestion has passed.
 */
export function confirmSuggestion(
  value: DebugCase,
  suggestionId: string,
  evidence: string,
  passed: boolean,
  now: () => string = () => new Date().toISOString(),
): DebugCase {
  const next = cloneCase(value)
  const target = next.suggestions.find((entry) => entry.id === suggestionId)
  if (target === undefined) throw new Error(`unknown suggestion ${suggestionId}`)
  if (passed && !hasEvidence(evidence)) {
    throw new Error('evidence is required when a suggestion passes')
  }
  const at = now()
  target.status = passed ? 'passed' : 'failed'
  target.evidence = evidence.trim()
  target.confirmedAt = at
  if (passed) next.evidence.push(evidence.trim())
  if (next.suggestions.every((entry) => entry.status === 'passed')) {
    next.status = 'confirmed'
    next.resolution = 'passed'
    next.resolvedAt = at
  } else {
    next.status = 'diagnosing'
    if (!passed) {
      next.resolution = 'failed'
      next.resolvedAt = undefined
    }
  }
  return next
}

/** Explicit engineer confirmation without walking every suggestion. */
export function resolveCase(
  value: DebugCase,
  resolution: 'passed' | 'failed',
  evidence: string,
  now: () => string = () => new Date().toISOString(),
): DebugCase {
  if (resolution === 'passed' && !hasEvidence(evidence)) {
    throw new Error('evidence is required when a debug case passes')
  }
  const next = cloneCase(value)
  const at = now()
  next.status = resolution === 'passed' ? 'confirmed' : 'open'
  next.resolution = resolution
  next.resolvedAt = resolution === 'passed' ? at : undefined
  if (hasEvidence(evidence)) next.evidence.push(evidence.trim())
  return next
}

/** A deterministic follow-up proposal generated after a debug case passes. */
export interface UpgradeProposal {
  id: string
  cardId: string
  cardTitle: string
  /** Deterministic upgrade category; drives the contract writeback on apply. */
  kind: UpgradeKind
  title: string
  /** Why this upgrade is proposed, tied to the debug evidence. */
  rationale: string
  /** Concrete change to fold into the next proposal revision. */
  action: string
  priority: 'recommended' | 'optional'
  downstream: DownstreamImpactPreview[]
}

interface UpgradeTemplate {
  title: (card: DesignCard) => string
  action: string
  priority: 'recommended' | 'optional'
  downstream: DownstreamImpactPreview[]
}

function upgradeTemplate(card: DesignCard): UpgradeTemplate {
  switch (upgradeKindForCard(card)) {
    case 'power-margin':
      return {
        title: (entry) => `提升「${entry.title}」供电余量`,
        action: '按实测压降/纹波提高选型余量，补充输入保护、测试点与热校验。',
        priority: 'recommended',
        downstream: [
          { executor: 'thor', check: 'drc' },
          { executor: 'magni', check: 'thermal' },
        ],
      }
    case 'sensing-precision':
      return {
        title: (entry) => `提高「${entry.title}」采样精度与冗余`,
        action: '增加参考基准/滤波与自校准，并把精度验收项写入卡片契约。',
        priority: 'optional',
        downstream: [{ executor: 'thor', check: 'erc' }],
      }
    case 'interface-protection':
      return {
        title: (entry) => `为「${entry.title}」增加接口保护`,
        action: '补充 ESD/限流与枚举失败的自恢复策略，保留关键信号测试点。',
        priority: 'optional',
        downstream: [{ executor: 'thor', check: 'erc' }],
      }
    case 'mechanical-clearance':
      return {
        title: (entry) => `优化「${entry.title}」装配间隙`,
        action: '按实测装配结果调整间隙/紧固与公差，并重新运行几何干涉检查。',
        priority: 'recommended',
        downstream: [{ executor: 'magni', check: 'geometry' }],
      }
    case 'self-test':
      return {
        title: (entry) => `为「${entry.title}」加入自检与日志`,
        action: '把本次复现步骤固化为启动自检与结构化日志，补充回归测试。',
        priority: 'optional',
        downstream: [],
      }
    case 'acceptance':
      return {
        title: (entry) => `为「${entry.title}」补充验收项`,
        action: '将本次实测证据转化为卡片契约中的验收项与回归检查。',
        priority: 'optional',
        downstream: [],
      }
  }
}

/**
 * Repeated proposal window after a debug case passes: one deterministic
 * upgrade per candidate card. IDs derive from case + card so the UI can fetch
 * proposals, then apply the exact ids it displayed.
 */
export function createUpgradeProposals(
  tree: DesignTree,
  debugCase: DebugCase,
): UpgradeProposal[] {
  if (debugCase.status !== 'confirmed' || debugCase.resolution !== 'passed') return []
  const byId = new Map(tree.cards.map((card) => [card.id, card]))
  const rationaleBase =
    debugCase.evidence.at(-1) ?? debugCase.suggestions.find((entry) => entry.evidence)?.evidence ?? '调试会话已通过'
  const proposals: UpgradeProposal[] = []
  for (const cardId of debugCase.candidateCardIds) {
    const card = byId.get(cardId)
    if (card === undefined) continue
    const template = upgradeTemplate(card)
    proposals.push({
      id: `up_${debugCase.id}_${card.id}`,
      cardId: card.id,
      cardTitle: card.title,
      kind: upgradeKindForCard(card),
      title: template.title(card),
      rationale: `症状「${debugCase.symptom}」在实测中已排除，证据：${rationaleBase}`,
      action: template.action,
      priority: template.priority,
      downstream: template.downstream,
    })
  }
  return proposals
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isDebugSuggestion(value: unknown): value is DebugSuggestion {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    typeof value.cardId === 'string' &&
    typeof value.title === 'string' &&
    typeof value.detail === 'string' &&
    typeof value.expected === 'string' &&
    (DEBUG_SUGGESTION_STATUSES as readonly string[]).includes(String(value.status)) &&
    (value.evidence === undefined || typeof value.evidence === 'string') &&
    (value.confirmedAt === undefined || typeof value.confirmedAt === 'string')
  )
}

export function isDebugCase(value: unknown): value is DebugCase {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    typeof value.symptom === 'string' &&
    typeof value.reportedAt === 'string' &&
    (DEBUG_CASE_STATUSES as readonly string[]).includes(String(value.status)) &&
    Array.isArray(value.candidateCardIds) &&
    value.candidateCardIds.every((id) => typeof id === 'string') &&
    Array.isArray(value.suggestions) &&
    value.suggestions.every(isDebugSuggestion) &&
    (value.resolution === undefined ||
      value.resolution === 'passed' ||
      value.resolution === 'failed') &&
    (value.resolvedAt === undefined || typeof value.resolvedAt === 'string') &&
    Array.isArray(value.evidence) &&
    value.evidence.every((entry) => typeof entry === 'string')
  )
}
