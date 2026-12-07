/**
 * Deterministic cross-domain consistency checks over the design tree.
 *
 * Heimdall owns this check because it only compares explicit graph data:
 * typed ports, edge endpoints, and the attribute snapshots captured when a
 * component was bound. It never parses prose and never guesses when a card
 * has no bound selection. A mismatch becomes a CCS decision node instead of
 * a silent pass, so the engineer must change the design or accept a hotspot.
 */

import type {
  DecisionOption,
  DownstreamImpactPreview,
  JsonValue,
} from './canvas.js'
import type {
  DesignCard,
  DesignCardPort,
  DesignTree,
  DesignTreeEdge,
} from './design-tree.js'

export const CROSS_DOMAIN_LIBRARY_VERSION = 'hermod-cross-domain@0.1.0'

export const CROSS_DOMAIN_CODES = [
  'CANVAS_NOT_FOUND',
  'INTERFACE_DIRECTION_MISMATCH',
  'INTERFACE_KIND_MISMATCH',
  'INTERFACE_VOLTAGE_MISMATCH',
  'INTERFACE_PROTOCOL_MISMATCH',
  'POWER_BUDGET_EXCEEDED',
] as const
export type CrossDomainCode = (typeof CROSS_DOMAIN_CODES)[number]

export interface CrossDomainError {
  code: CrossDomainCode
  message: string
  edgeId?: string
  fromCardId?: string
  toCardId?: string
}

export const CROSS_DOMAIN_CHECK_KINDS = [
  'direction',
  'kind',
  'voltage',
  'protocol',
  'power-budget',
] as const
export type CrossDomainCheckKind = (typeof CROSS_DOMAIN_CHECK_KINDS)[number]

export interface CrossDomainCheck {
  kind: CrossDomainCheckKind
  passed: boolean
  detail: string
  edgeId?: string
}

export interface CrossDomainReport {
  passed: boolean
  library_version: string
  errors: CrossDomainError[]
  evidence: { kind: string; detail: string }[]
  checks: CrossDomainCheck[]
}

const CONNECTING_EDGE_KINDS = new Set<DesignTreeEdge['kind']>([
  'provides',
  'interface',
  'depends',
])

/** Allow small regulator tolerance without accepting a wrong rail. */
const VOLTAGE_TOLERANCE = 0.05

const KNOWN_PROTOCOLS = new Set([
  'I2C',
  'UART',
  'USB',
  'SPI',
  'GPIO',
  'CAN',
  'ETHERNET',
  'SWD',
  'JTAG',
  'PWM',
  'ADC',
])

const PROTOCOL_ALIASES: Record<string, string> = {
  IIC: 'I2C',
  I2C: 'I2C',
  UART: 'UART',
  SERIAL: 'UART',
  RS232: 'UART',
  RS422: 'UART',
  RS485: 'UART',
  USB: 'USB',
  SPI: 'SPI',
  GPIO: 'GPIO',
  CAN: 'CAN',
  ETHERNET: 'ETHERNET',
  SWD: 'SWD',
  JTAG: 'JTAG',
  PWM: 'PWM',
  ADC: 'ADC',
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeProtocolToken(token: string): string | undefined {
  const compact = token.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (compact === '') return undefined
  if (compact.startsWith('USB')) return 'USB'
  return PROTOCOL_ALIASES[compact] ?? compact
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function protocolsFromValue(value: JsonValue | undefined): string[] {
  const raw =
    typeof value === 'string'
      ? value.split(/[,;/|、，\s]+/)
      : Array.isArray(value)
        ? value.flatMap((item) =>
            typeof item === 'string' ? item.split(/[,;/|、，\s]+/) : [],
          )
        : []
  return unique(
    raw
      .map((token) => normalizeProtocolToken(token))
      .filter((token): token is string => token !== undefined && KNOWN_PROTOCOLS.has(token)),
  )
}

function portProtocols(port: DesignCardPort): string[] {
  if (port.kind !== 'data') return []
  return unique(
    [port.id, port.label ?? '']
      .map((token) => normalizeProtocolToken(token))
      .filter((token): token is string => token !== undefined && KNOWN_PROTOCOLS.has(token)),
  )
}

function attributeProtocols(card: DesignCard): string[] {
  return protocolsFromValue(card.selection?.attributes?.interfaces)
}

function attributeNumber(card: DesignCard, key: string): number | undefined {
  const value = card.selection?.attributes?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value === undefined ? fallback : value
}

function formatVoltage(value: number): string {
  return Number.isFinite(value) ? `${value} V` : '不限'
}

function directionCheck(fromPort: DesignCardPort, toPort: DesignCardPort): CrossDomainCheck {
  const passed = fromPort.direction !== 'in' && toPort.direction !== 'out'
  return {
    kind: 'direction',
    passed,
    detail: `${fromPort.id}(${fromPort.direction}) -> ${toPort.id}(${toPort.direction})`,
  }
}

function kindCheck(fromPort: DesignCardPort, toPort: DesignCardPort): CrossDomainCheck {
  const passed = fromPort.kind === toPort.kind
  return {
    kind: 'kind',
    passed,
    detail: `${fromPort.id}(${fromPort.kind}) -> ${toPort.id}(${toPort.kind})`,
  }
}

function voltageCheck(fromCard: DesignCard, toCard: DesignCard): CrossDomainCheck | undefined {
  const source = attributeNumber(fromCard, 'voltageOut')
  const min = attributeNumber(toCard, 'voltageMin')
  const max = attributeNumber(toCard, 'voltageMax')
  if (source === undefined || (min === undefined && max === undefined)) return undefined
  const low = finiteOr(min, Number.NEGATIVE_INFINITY)
  const high = finiteOr(max, Number.POSITIVE_INFINITY)
  const passed =
    source >= low - VOLTAGE_TOLERANCE && source <= high + VOLTAGE_TOLERANCE
  return {
    kind: 'voltage',
    passed,
    detail: `source voltageOut=${source} V; target range=${formatVoltage(low)}–${formatVoltage(high)}`,
  }
}

/**
 * A specific port declares the protocol it carries. When the bound part also
 * declares interfaces, the part must support that port; otherwise a
 * contract-BOM bypass could hide an unsupported binding.
 */
function effectiveProtocols(
  card: DesignCard,
  port: DesignCardPort,
): { protocols: string[]; unsupported: boolean } {
  const portTokens = portProtocols(port)
  const attributes = attributeProtocols(card)
  if (portTokens.length === 0) return { protocols: attributes, unsupported: false }
  if (attributes.length === 0) return { protocols: portTokens, unsupported: false }
  const supported = portTokens.filter((protocol) => attributes.includes(protocol))
  return supported.length === 0
    ? { protocols: portTokens, unsupported: true }
    : { protocols: supported, unsupported: false }
}

function protocolCheck(
  fromCard: DesignCard,
  toCard: DesignCard,
  fromPort: DesignCardPort,
  toPort: DesignCardPort,
): CrossDomainCheck | undefined {
  const source = effectiveProtocols(fromCard, fromPort)
  const target = effectiveProtocols(toCard, toPort)
  if (source.unsupported) {
    return {
      kind: 'protocol',
      passed: false,
      detail: `source port ${fromPort.id} is not supported by the bound part interfaces [${attributeProtocols(
        fromCard,
      ).join(', ')}]`,
    }
  }
  if (target.unsupported) {
    return {
      kind: 'protocol',
      passed: false,
      detail: `target port ${toPort.id} is not supported by the bound part interfaces [${attributeProtocols(
        toCard,
      ).join(', ')}]`,
    }
  }
  if (source.protocols.length === 0 || target.protocols.length === 0) return undefined
  const shared = source.protocols.filter((protocol) =>
    target.protocols.includes(protocol),
  )
  return {
    kind: 'protocol',
    passed: shared.length > 0,
    detail: `source protocols [${source.protocols.join(', ')}]; target requires [${target.protocols.join(', ')}]`,
  }
}

function checkEdge(
  edge: DesignTreeEdge,
  from: DesignCard,
  to: DesignCard,
  fromPort: DesignCardPort,
  toPort: DesignCardPort,
): { checks: CrossDomainCheck[]; errors: CrossDomainError[] } {
  const checks: CrossDomainCheck[] = []
  const errors: CrossDomainError[] = []
  const where = `${from.title}(${fromPort.id}) -> ${to.title}(${toPort.id})`

  const direction = directionCheck(fromPort, toPort)
  checks.push(direction)
  if (!direction.passed) {
    errors.push({
      code: 'INTERFACE_DIRECTION_MISMATCH',
      message: `${where}: ${direction.detail}`,
      edgeId: edge.id,
      fromCardId: from.id,
      toCardId: to.id,
    })
  }

  const kind = kindCheck(fromPort, toPort)
  checks.push(kind)
  if (!kind.passed) {
    errors.push({
      code: 'INTERFACE_KIND_MISMATCH',
      message: `${where}: ${kind.detail}`,
      edgeId: edge.id,
      fromCardId: from.id,
      toCardId: to.id,
    })
    return { checks, errors }
  }

  if (fromPort.kind === 'power') {
    const voltage = voltageCheck(from, to)
    if (voltage !== undefined) {
      checks.push(voltage)
      if (!voltage.passed) {
        errors.push({
          code: 'INTERFACE_VOLTAGE_MISMATCH',
          message: `${where}: ${voltage.detail}`,
          edgeId: edge.id,
          fromCardId: from.id,
          toCardId: to.id,
        })
      }
    }
  }

  if (fromPort.kind === 'data') {
    const protocol = protocolCheck(from, to, fromPort, toPort)
    if (protocol !== undefined) {
      checks.push(protocol)
      if (!protocol.passed) {
        errors.push({
          code: 'INTERFACE_PROTOCOL_MISMATCH',
          message: `${where}: ${protocol.detail}`,
          edgeId: edge.id,
          fromCardId: from.id,
          toCardId: to.id,
        })
      }
    }
  }

  return { checks, errors }
}

function peakCurrent(contract: Record<string, JsonValue>): number | undefined {
  const budget = contract.powerBudget
  if (typeof budget === 'number' && Number.isFinite(budget)) return budget
  if (!isRecord(budget)) return undefined
  for (const key of ['peakCurrentA', 'peakCurrent']) {
    const value = budget[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

function checkPowerBudget(
  contract: Record<string, JsonValue>,
  cards: readonly DesignCard[],
): { check: CrossDomainCheck; error?: CrossDomainError } | undefined {
  const peak = peakCurrent(contract)
  if (peak === undefined) return undefined
  const sources = cards.flatMap((card) => {
    if (card.selection === undefined) return []
    if (!(card.selection.selectionType.startsWith('power.'))) return []
    const currentMax = attributeNumber(card, 'currentMax')
    return currentMax === undefined
      ? []
      : [{ title: card.title, mpn: card.selection.mpn, currentMax }]
  })
  if (sources.length === 0) return undefined
  const capacity = Math.max(...sources.map((source) => source.currentMax))
  const passed = peak <= capacity + 1e-9
  const detail = `peakCurrent=${peak} A; largest bound power source capacity=${capacity} A (${sources
    .map((source) => `${source.title}/${source.mpn}=${source.currentMax} A`)
    .join(', ')}; capacity check, loads are not summed)`
  return {
    check: { kind: 'power-budget', passed, detail },
    ...(passed
      ? {}
      : {
          error: {
            code: 'POWER_BUDGET_EXCEEDED' as const,
            message: detail,
          },
        }),
  }
}

/**
 * Compare every explicit `provides` / `interface` / `depends` connection.
 * Edges without both ports, or cards without the relevant attribute snapshots,
 * are reported as unchecked rather than failed.
 */
export function checkCrossDomain(
  tree: DesignTree | undefined,
  contract: Record<string, JsonValue>,
): CrossDomainReport {
  const evidence: CrossDomainReport['evidence'] = []
  if (tree === undefined) {
    return {
      passed: true,
      library_version: CROSS_DOMAIN_LIBRARY_VERSION,
      errors: [],
      evidence: [
        {
          kind: 'cross_domain',
          detail: 'No design tree is attached; cross-domain consistency checks were skipped.',
        },
      ],
      checks: [],
    }
  }

  const byId = new Map(tree.cards.map((card) => [card.id, card]))
  const edges = [...tree.edges].sort((left, right) => left.id.localeCompare(right.id))
  const checks: CrossDomainCheck[] = []
  const errors: CrossDomainError[] = []
  let checkedEdges = 0

  for (const edge of edges) {
    if (!CONNECTING_EDGE_KINDS.has(edge.kind)) continue
    const from = byId.get(edge.from)
    const to = byId.get(edge.to)
    if (from === undefined || to === undefined) continue
    const fromPort =
      edge.fromPort === undefined
        ? undefined
        : from.ports.find((port) => port.id === edge.fromPort)
    const toPort =
      edge.toPort === undefined
        ? undefined
        : to.ports.find((port) => port.id === edge.toPort)
    if (fromPort === undefined || toPort === undefined) continue

    checkedEdges += 1
    const result = checkEdge(edge, from, to, fromPort, toPort)
    checks.push(...result.checks)
    errors.push(...result.errors)
    evidence.push({
      kind: 'cross_domain:edge',
      detail: `${edge.kind} ${from.title}(${fromPort.id}) -> ${to.title}(${toPort.id}): ${
        result.checks.map((check) => `${check.kind}=${check.passed ? 'pass' : 'fail'}`).join(', ') ||
        'no explicit checks'
      }`,
    })
  }

  const power = checkPowerBudget(contract, tree.cards)
  if (power !== undefined) {
    checks.push(power.check)
    if (power.error !== undefined) errors.push(power.error)
    evidence.push({ kind: 'cross_domain:power', detail: power.check.detail })
  }

  evidence.push({
    kind: 'cross_domain:summary',
    detail: `Checked ${checkedEdges} explicit connection(s); ${
      checks.filter((check) => check.passed).length
    }/${checks.length} check(s) passed; ${errors.length} error(s).`,
  })

  return {
    passed: errors.length === 0,
    library_version: CROSS_DOMAIN_LIBRARY_VERSION,
    errors,
    evidence,
    checks,
  }
}

/** CCS choices for one cross-domain conflict. */
export function crossDomainClarificationOptions(
  error: CrossDomainError,
): DecisionOption[] {
  const recheck =
    '本选项只记录决策，不会自动改写设计；选择后请修改对应卡片选型或连接并重新运行门禁。'
  const electrical: DownstreamImpactPreview[] = [
    { executor: 'thor', check: 'erc' },
    { executor: 'thor', check: 'drc' },
  ]
  if (error.code === 'POWER_BUDGET_EXCEEDED') {
    return [
      {
        id: 'increase_source',
        label: '提升电源容量',
        description:
          `更换电源器件或增加供电路径，使峰值电流不超过已选电源能力。成本中，风险低，将触发 Thor ERC/DRC 复审。${recheck}`,
        cost: 'medium',
        risk: 'low',
        downstream: electrical,
      },
      {
        id: 'reduce_load',
        label: '降低负载',
        description:
          `降低峰值负载、限制充电电流或调整工作模式。成本低，风险中，将触发 Thor ERC/DRC 复审。${recheck}`,
        cost: 'low',
        risk: 'medium',
        downstream: electrical,
      },
      {
        id: 'defer_with_risk',
        label: '记录风险并延后',
        description: `保留当前设计并标记 Critical 热点，待电源方案确定后再推进。成本低，风险高。${recheck}`,
        cost: 'low',
        risk: 'high',
        downstream: [],
      },
    ]
  }
  return [
    {
      id: 'adjust_upstream',
      label: '调整上游选型/输出',
      description:
        `更换上游器件或调整输出，使其满足下游输入要求。成本中，风险低，将触发 Thor ERC/DRC 复审。${recheck}`,
      cost: 'medium',
      risk: 'low',
      downstream: electrical,
    },
    {
      id: 'adjust_downstream',
      label: '调整下游选型/输入',
      description:
        `更换下游器件或调整输入范围，使其匹配上游输出。成本中，风险低，将触发 Thor ERC/DRC 复审。${recheck}`,
      cost: 'medium',
      risk: 'low',
      downstream: electrical,
    },
    {
      id: 'add_adapter',
      label: '增加电平转换/协议桥接',
      description:
        `在两端之间增加电平转换、隔离或协议桥接器件。成本中，风险中，将触发电子与机械复审。${recheck}`,
      cost: 'medium',
      risk: 'medium',
      downstream: [...electrical, { executor: 'magni', check: 'geometry' }],
    },
    {
      id: 'defer_with_risk',
      label: '记录风险并延后',
      description: `保留当前设计并标记 Critical 热点，待接口方案确定后再推进。成本低，风险高。${recheck}`,
      cost: 'low',
      risk: 'high',
      downstream: [],
    },
  ]
}
