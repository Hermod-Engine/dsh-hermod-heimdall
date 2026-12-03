import type { ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  CANVAS_HISTORY_REASONS,
  CANVAS_STATES,
  EXECUTORS,
  IMPACT_LEVELS,
  RISK_LEVELS,
} from './canvas.js'
import { DESIGN_STAGES } from './stages.js'
import {
  DESIGN_CARD_KINDS,
  DESIGN_CARD_STATUSES,
  DESIGN_EDGE_KINDS,
  DESIGN_PORT_DIRECTIONS,
  DESIGN_PORT_KINDS,
} from './design-tree.js'
import { SELECTION_SOURCES } from './selection.js'
import {
  DEBUG_CASE_STATUSES,
  DEBUG_SUGGESTION_STATUSES,
} from './debug.js'

export const DECISION_NODE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    field: { type: 'string', required: true },
    title: { type: 'string', required: true },
    evidence: { type: 'string', required: true },
    allowFreeText: { type: 'boolean', required: true },
    recommendedOptionId: { type: 'string' },
    recommendationBasis: { type: 'array', items: { type: 'string' } },
    recommendationTier: { type: 'string', enum: ['S', 'A'] },
    recommendation: {
      type: 'object',
      additionalProperties: false,
      properties: {
        optionId: { type: 'string', required: true },
        tier: { type: 'string', required: true, enum: ['S', 'A'] },
        confidence: { type: 'string', required: true, enum: IMPACT_LEVELS },
        basis: { type: 'array', required: true, items: { type: 'string' } },
        downstream: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              executor: { type: 'string', required: true, enum: EXECUTORS },
              check: { type: 'string', required: true },
            },
          },
        },
      },
    },
    createdAt: { type: 'string', required: true },
    resolution: {
      type: 'object',
      additionalProperties: false,
      properties: {
        optionId: { type: 'string' },
        freeText: { type: 'string' },
        fieldValue: { type: 'json' },
        resolvedAt: { type: 'string', required: true },
      },
    },
    options: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          label: { type: 'string', required: true },
          description: { type: 'string', required: true },
          cost: { type: 'string', required: true, enum: IMPACT_LEVELS },
          risk: { type: 'string', required: true, enum: IMPACT_LEVELS },
          downstream: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                executor: { type: 'string', required: true, enum: EXECUTORS },
                check: { type: 'string', required: true },
              },
            },
          },
        },
      },
    },
  },
} as const satisfies ValueSchemaSpec

export const RISK_HOTSPOT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    level: { type: 'string', required: true, enum: RISK_LEVELS },
    reason: { type: 'string', required: true },
    createdAt: { type: 'string', required: true },
    target: {
      required: true,
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'decision-node' },
            nodeId: { type: 'string', required: true },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'contract-field' },
            path: { type: 'string', required: true },
          },
        },
      ],
    },
  },
} as const satisfies ValueSchemaSpec

export const CANVAS_GRAPH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    slots: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          label: { type: 'string', required: true },
          accepts: { type: 'string', required: true },
        },
      },
    },
    modules: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          slotId: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          label: { type: 'string', required: true },
          detail: { type: 'string' },
          addedAt: { type: 'string', required: true },
        },
      },
    },
  },
} as const satisfies ValueSchemaSpec

export const GATE_CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    executor: { type: 'string', required: true, enum: EXECUTORS },
    check: { type: 'string', required: true },
    tool: { type: 'string', required: true },
    passed: { type: 'boolean', required: true },
    library_version: { type: 'string', required: true },
    errors: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string', required: true },
          message: { type: 'string', required: true },
          refDes: { type: 'string' },
        },
      },
    },
    evidence: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true },
          detail: { type: 'string', required: true },
        },
      },
    },
    details: { type: 'object', required: true, additionalProperties: true },
  },
} as const satisfies ValueSchemaSpec

export const GATE_REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    stage: { type: 'string', required: true, enum: DESIGN_STAGES },
    at: { type: 'string', required: true },
    passed: { type: 'boolean', required: true },
    blockingKind: { type: 'string', required: true },
    blockingReason: { type: 'string' },
    checks: { type: 'array', required: true, items: GATE_CHECK_SCHEMA },
    evidence: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true },
          detail: { type: 'string', required: true },
        },
      },
    },
  },
} as const satisfies ValueSchemaSpec

const DESIGN_PORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    kind: { type: 'string', required: true, enum: DESIGN_PORT_KINDS },
    direction: { type: 'string', required: true, enum: DESIGN_PORT_DIRECTIONS },
    label: { type: 'string' },
  },
} as const

const SELECTION_OFFER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    supplier: { type: 'string', required: true },
    sku: { type: 'string' },
    stock: { type: 'number' },
    moq: { type: 'number' },
    leadTimeDays: { type: 'number' },
    unitPrice: { type: 'number' },
    currency: { type: 'string' },
    url: { type: 'string' },
    retrievedAt: { type: 'string' },
  },
} as const

const SELECTION_EVIDENCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: {
      type: 'string',
      required: true,
      enum: ['datasheet', 'distributor', 'forum', 'manual'],
    },
    url: { type: 'string' },
    retrievedAt: { type: 'string' },
    license: { type: 'string' },
    note: { type: 'string' },
  },
} as const

const DESIGN_SELECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    candidateId: { type: 'string', required: true },
    mpn: { type: 'string', required: true },
    manufacturer: { type: 'string', required: true },
    selectionType: { type: 'string', required: true },
    source: { type: 'string', required: true, enum: SELECTION_SOURCES },
    quantity: { type: 'number', required: true },
    locked: { type: 'boolean', required: true },
    rationale: { type: 'string' },
    offers: { type: 'array', required: true, items: SELECTION_OFFER_SCHEMA },
    evidence: { type: 'array', required: true, items: SELECTION_EVIDENCE_SCHEMA },
    boundAt: { type: 'string', required: true },
  },
} as const

const DESIGN_ALTERNATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    candidateId: { type: 'string', required: true },
    mpn: { type: 'string', required: true },
    manufacturer: { type: 'string', required: true },
    selectionType: { type: 'string', required: true },
    source: { type: 'string', required: true, enum: SELECTION_SOURCES },
    reason: { type: 'string' },
    addedAt: { type: 'string', required: true },
  },
} as const

const DESIGN_CARD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    parentId: { required: true, oneOf: [{ type: 'null' }, { type: 'string' }] },
    kind: { type: 'string', required: true, enum: DESIGN_CARD_KINDS },
    title: { type: 'string', required: true },
    summary: { type: 'string' },
    contract: { type: 'object', required: true, additionalProperties: true },
    ports: { type: 'array', required: true, items: DESIGN_PORT_SCHEMA },
    status: { type: 'string', required: true, enum: DESIGN_CARD_STATUSES },
    order: { type: 'number', required: true },
    selectionType: { type: 'string' },
    selection: DESIGN_SELECTION_SCHEMA,
    alternates: { type: 'array', items: DESIGN_ALTERNATE_SCHEMA },
  },
} as const

const DESIGN_EDGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    from: { type: 'string', required: true },
    to: { type: 'string', required: true },
    kind: { type: 'string', required: true, enum: DESIGN_EDGE_KINDS },
    fromPort: { type: 'string' },
    toPort: { type: 'string' },
    label: { type: 'string' },
  },
} as const

const DEBUG_SUGGESTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    cardId: { type: 'string', required: true },
    title: { type: 'string', required: true },
    detail: { type: 'string', required: true },
    expected: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: DEBUG_SUGGESTION_STATUSES },
    evidence: { type: 'string' },
    confirmedAt: { type: 'string' },
  },
} as const

const DEBUG_CASE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    symptom: { type: 'string', required: true },
    reportedAt: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: DEBUG_CASE_STATUSES },
    candidateCardIds: {
      type: 'array',
      required: true,
      items: { type: 'string' },
    },
    suggestions: {
      type: 'array',
      required: true,
      items: DEBUG_SUGGESTION_SCHEMA,
    },
    resolution: { type: 'string', enum: ['passed', 'failed'] },
    resolvedAt: { type: 'string' },
    evidence: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

export const DESIGN_TREE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    rootId: { type: 'string', required: true },
    cards: { type: 'array', required: true, items: DESIGN_CARD_SCHEMA },
    edges: { type: 'array', required: true, items: DESIGN_EDGE_SCHEMA },
    source: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string' },
        form: { type: 'string' },
        power: { type: 'string' },
        interfaces: { type: 'string' },
        environment: { type: 'string' },
        cost: { type: 'string' },
      },
    },
  },
} as const

export const CANVAS_SNAPSHOT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    stage: { type: 'string', required: true, enum: DESIGN_STAGES },
    state: { type: 'string', required: true, enum: CANVAS_STATES },
    revision: { type: 'number', required: true },
    contract: { type: 'object', required: true, additionalProperties: true },
    graph: { ...CANVAS_GRAPH_SCHEMA, required: true },
    createdAt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    decisionNodes: {
      type: 'array',
      required: true,
      items: DECISION_NODE_SCHEMA,
    },
    riskHotspots: {
      type: 'array',
      required: true,
      items: RISK_HOTSPOT_SCHEMA,
    },
    gateReports: {
      type: 'array',
      required: true,
      items: GATE_REPORT_SCHEMA,
    },
    tree: DESIGN_TREE_SCHEMA,
    debugCases: { type: 'array', items: DEBUG_CASE_SCHEMA },
    history: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          at: { type: 'string', required: true },
          reason: { type: 'string', required: true, enum: CANVAS_HISTORY_REASONS },
          from: {
            required: true,
            oneOf: [
              { type: 'null' },
              { type: 'string', enum: CANVAS_STATES },
            ],
          },
          to: { type: 'string', required: true, enum: CANVAS_STATES },
        },
      },
    },
  },
} as const satisfies ValueSchemaSpec

/** Shared output envelope for canvas inspection and mutation tools. */
export const CANVAS_MUTATION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    passed: { type: 'boolean', required: true },
    action: { type: 'string', required: true },
    reason: { type: 'string' },
    canvas: { ...CANVAS_SNAPSHOT_SCHEMA },
    decisionNodes: {
      type: 'array',
      items: DECISION_NODE_SCHEMA,
    },
    riskHotspots: {
      type: 'array',
      items: RISK_HOTSPOT_SCHEMA,
    },
  },
} as const satisfies ValueSchemaSpec
