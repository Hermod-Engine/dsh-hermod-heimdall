import { describe, expect, it } from 'vitest'
import { CanvasStore } from '../src/canvas.js'
import { HermodCanvasService, dispatchCanvas } from '../src/canvas-service.js'
import { buildWorkspaceProjection } from '../src/workspace.js'

function makeStore(): CanvasStore {
  let counter = 0
  let tick = 0
  return new CanvasStore({
    now: () => `2026-12-03T00:00:${String(tick++).padStart(2, '0')}.000Z`,
    newId: () => `id${++counter}`,
  })
}

function proposalCanvas() {
  const store = makeStore()
  const service = new HermodCanvasService(store)
  const canvas = store.open({ stage: 'sourcing' })
  store.setContract(canvas.id, {
    requirement: { name: '便携式环境监测器', power: 'USB-C 供电' },
  })
  service.proposeTree(canvas.id)
  return { store, service, snapshot: store.get(canvas.id) }
}

describe('workspace projection', () => {
  it('projects four layers, typed edges and fixed artifacts', () => {
    const { snapshot } = proposalCanvas()
    const projection = buildWorkspaceProjection(snapshot)
    expect(projection.nodes.filter((node) => node.kind === 'product')).toHaveLength(1)
    expect(projection.nodes.filter((node) => node.kind === 'domain')).toHaveLength(5)
    expect(projection.nodes.filter((node) => node.kind === 'card')).toHaveLength(11)
    expect(projection.nodes.filter((node) => node.kind === 'artifact')).toHaveLength(8)
    expect(projection.summary).toMatchObject({ domains: 5, cards: 11, artifacts: 8 })

    const root = projection.nodes.find((node) => node.kind === 'product')
    expect(root?.layer).toBe(0)
    expect(root?.cardId).toBe(snapshot.tree?.rootId)
    for (const node of projection.nodes.filter((entry) => entry.kind === 'artifact')) {
      expect(node.layer).toBe(3)
      expect(node.parentId).toBeUndefined()
    }

    expect(projection.edges.some((edge) => edge.kind === 'hierarchy')).toBe(true)
    expect(projection.edges.some((edge) => edge.kind === 'provides')).toBe(true)
    expect(projection.edges.some((edge) => edge.kind === 'produces')).toBe(true)
    expect(projection.edges.every((edge) => edge.kind !== 'produces' || edge.to.startsWith('node:artifact:'))).toBe(true)
  })

  it('derives stages and missing-selection signals per card', () => {
    const { snapshot } = proposalCanvas()
    const projection = buildWorkspaceProjection(snapshot)
    const byTitle = (title: string) =>
      projection.nodes.find((node) => node.title === title)
    expect(byTitle('电源输入')?.stages).toEqual(['sourcing'])
    expect(byTitle('主控单元')?.stages).toEqual(['electrical'])
    expect(byTitle('外壳')?.stages).toEqual(['mechanical'])
    expect(byTitle('调试与测试')?.stages).toEqual(['debug'])
    expect(byTitle('电源输入')?.missingSelection).toBe(true)
    expect(byTitle('供电与能源')?.stages).toBeUndefined()
  })

  it('attaches cross-domain DC evidence to the power domain', () => {
    const { store, snapshot } = proposalCanvas()
    store.recordGateReport(snapshot.id, {
      stage: 'cross_domain',
      at: '2026-12-03T00:00:09.000Z',
      passed: false,
      blockingKind: 'executor_failed',
      blockingReason: 'dc failed',
      checks: [
        {
          executor: 'thor',
          check: 'dc',
          tool: 'thor_dc_analysis',
          passed: false,
          library_version: 'hermod-thor-dc@0.1.0',
          errors: [{ code: 'RAIL_OVERCURRENT', message: 'over budget' }],
          evidence: [],
          details: {},
        },
      ],
      evidence: [],
    })
    const projection = buildWorkspaceProjection(store.get(snapshot.id))
    const power = projection.nodes.find((node) => node.title === '供电与能源')
    expect(power?.refs.gateChecks).toContainEqual(
      expect.objectContaining({
        stage: 'cross_domain',
        check: 'dc',
        tool: 'thor_dc_analysis',
        passed: false,
      }),
    )
  })

  it('exposes drawing sources and generated records on artifacts', () => {
    const { store, snapshot } = proposalCanvas()
    store.setContract(snapshot.id, {
      schematicPath: '/boards/board.kicad_sch',
      boardPath: '/boards/board.kicad_pcb',
      drawings: {
        pcb: {
          path: '/out/board-pcb.svg',
          at: '2026-12-03T01:00:00.000Z',
          tool: 'thor_export_pcb',
          passed: true,
          bytes: 2048,
        },
      },
    })
    const projection = buildWorkspaceProjection(store.get(snapshot.id))
    const schematic = projection.nodes.find((node) => node.artifactKind === 'schematic')
    expect(schematic?.source).toEqual({
      field: 'schematicPath',
      path: '/boards/board.kicad_sch',
    })
    const pcb = projection.nodes.find((node) => node.artifactKind === 'pcb')
    expect(pcb?.source).toEqual({ field: 'boardPath', path: '/boards/board.kicad_pcb' })
    expect(pcb?.drawing).toMatchObject({
      path: '/out/board-pcb.svg',
      tool: 'thor_export_pcb',
      bytes: 2048,
    })
    expect(pcb?.status).toBe('ready')
    const mechanical = projection.nodes.find(
      (node) => node.artifactKind === 'mechanical-drawing',
    )
    expect(mechanical?.source).toBeUndefined()
    expect(mechanical?.drawing).toBeUndefined()
  })

  it('marks a design-generated schematic ready without a drawing record', () => {
    const { store, snapshot } = proposalCanvas()
    store.setContract(snapshot.id, {
      schematicPath: '/designs/schematic.kicad_sch',
      design: {
        version: 'hermod-design-spec@0.1.0',
        generatedAt: '2026-12-03T02:00:00.000Z',
        schematic: {
          path: '/designs/schematic.kicad_sch',
          tool: 'thor_generate_schematic',
          erc: { passed: true, errors: [], warnings: [] },
        },
      },
    })
    const projection = buildWorkspaceProjection(store.get(snapshot.id))
    const schematic = projection.nodes.find((node) => node.artifactKind === 'schematic')
    expect(schematic?.status).toBe('ready')
    expect(schematic?.generatedAt).toBe('2026-12-03T02:00:00.000Z')
    expect(
      projection.nextActions.find((action) => action.targetId === schematic?.id),
    ).toBeUndefined()
  })

  it('marks a design-generated PCB ready from its DRC evidence', () => {
    const { store, snapshot } = proposalCanvas()
    store.setContract(snapshot.id, {
      boardPath: '/designs/board.kicad_pcb',
      design: {
        version: 'hermod-design-spec@0.1.0',
        generatedAt: '2026-12-10T02:00:00.000Z',
        board: {
          path: '/designs/board.kicad_pcb',
          tool: 'thor_generate_board',
          drc: { passed: true, errors: [], warnings: [] },
        },
      },
    })
    const projection = buildWorkspaceProjection(store.get(snapshot.id))
    const pcb = projection.nodes.find((node) => node.artifactKind === 'pcb')
    expect(pcb?.status).toBe('ready')
    expect(pcb?.source).toEqual({
      field: 'boardPath',
      path: '/designs/board.kicad_pcb',
    })
    expect(pcb?.generatedAt).toBe('2026-12-10T02:00:00.000Z')
    expect(
      projection.nextActions.find((action) => action.targetId === pcb?.id),
    ).toBeUndefined()
  })

  it('marks a design-exported STEP ready from its design record', () => {
    const { store, snapshot } = proposalCanvas()
    store.setContract(snapshot.id, {
      boardPath: '/designs/board.kicad_pcb',
      stepPath: '/designs/board.step',
      design: {
        version: 'hermod-design-spec@0.1.0',
        generatedAt: '2026-12-10T03:00:00.000Z',
        step: {
          path: '/designs/board.step',
          generatedAt: '2026-12-10T03:00:00.000Z',
          tool: 'thor_export_step',
          bytes: 42672,
        },
      },
    })
    const projection = buildWorkspaceProjection(store.get(snapshot.id))
    const step = projection.nodes.find((node) => node.artifactKind === 'step')
    expect(step?.status).toBe('ready')
    expect(step?.source).toEqual({ field: 'boardPath', path: '/designs/board.kicad_pcb' })
    expect(step?.generatedAt).toBe('2026-12-10T03:00:00.000Z')
    expect(
      projection.nextActions.find((action) => action.targetId === step?.id),
    ).toBeUndefined()
  })

  it('projects the enclosure from its generation source and record', () => {
    const { store, snapshot: canvas } = proposalCanvas()
    store.setContract(canvas.id, {
      stepPath: '/designs/board.step',
      design: {
        version: 'hermod-design-spec@0.1.0',
        generatedAt: '2026-12-10T03:00:00.000Z',
        step: { path: '/designs/board.step', generatedAt: '2026-12-10T03:00:00.000Z' },
      },
    })
    const before = buildWorkspaceProjection(store.get(canvas.id))
    const planned = before.nodes.find((node) => node.artifactKind === 'enclosure')
    expect(planned?.status).toBe('planned')
    expect(planned?.source).toEqual({ field: 'stepPath', path: '/designs/board.step' })

    store.setContract(canvas.id, {
      enclosure: {
        path: '/designs/enclosure.step',
        interior: { min: [-39.16, -33.08, -3], max: [39.16, 33.08, 5.52] },
      },
      design: {
        version: 'hermod-design-spec@0.1.0',
        generatedAt: '2026-12-10T04:00:00.000Z',
        enclosure: {
          path: '/designs/enclosure.step',
          generatedAt: '2026-12-10T04:00:00.000Z',
          tool: 'magni_generate_enclosure',
          wallThicknessMm: 2,
          supportCount: 4,
        },
      },
    })
    const after = buildWorkspaceProjection(store.get(canvas.id))
    const enclosure = after.nodes.find((node) => node.artifactKind === 'enclosure')
    expect(enclosure?.status).toBe('ready')
    expect(enclosure?.source).toEqual({ field: 'stepPath', path: '/designs/board.step' })
    expect(enclosure?.generatedAt).toBe('2026-12-10T04:00:00.000Z')
  })

  it('projects the manufacturing package and its next action', () => {
    const { store, snapshot } = proposalCanvas()
    store.setContract(snapshot.id, { boardPath: '/boards/board.kicad_pcb' })
    let projection = buildWorkspaceProjection(store.get(snapshot.id))
    let node = projection.nodes.find((entry) => entry.artifactKind === 'manufacturing')
    expect(node?.source).toEqual({
      field: 'boardPath',
      path: '/boards/board.kicad_pcb',
    })
    expect(node?.status).toBe('planned')
    expect(node?.manufacturing).toBeUndefined()

    store.setContract(snapshot.id, {
      manufacturing: {
        generatedAt: '2026-12-08T00:00:00.000Z',
        boardPath: '/boards/board.kicad_pcb',
        tool: 'thor_export_manufacturing',
        libraryVersion: 'hermod-thor-export-manufacturing@0.1.0',
        totalBytes: 10,
        files: {
          gerber: {
            directory: '/out/gerber',
            files: [{ name: 'a.gtl', path: '/out/gerber/a.gtl', bytes: 5 }],
            fileCount: 1,
            bytes: 5,
            edgeCuts: true,
          },
          drill: {
            directory: '/out/drill',
            files: [],
            fileCount: 0,
            bytes: 0,
          },
          position: {
            path: '/out/position.csv',
            bytes: 5,
            rowCount: 1,
            sideCounts: { top: 1, bottom: 0 },
          },
        },
        check: {
          passed: true,
          checkedAt: '2026-12-08T00:01:00.000Z',
          libraryVersion: 'hermod-manufacturing@0.1.0',
          errors: [],
          warnings: [],
          totals: { gerber: 1, drill: 0, positionRows: 1, bytes: 10 },
        },
      },
    })
    projection = buildWorkspaceProjection(store.get(snapshot.id))
    node = projection.nodes.find((entry) => entry.artifactKind === 'manufacturing')
    expect(node?.status).toBe('ready')
    expect(node?.manufacturing?.check?.passed).toBe(true)
  })

  it('attaches decisions, hotspots and gate checks to nodes', () => {
    const { store, snapshot } = proposalCanvas()
    const withDecision = store.recordClarifications(snapshot.id, [
      {
        field: 'powerBudget',
        title: '补充供电预算',
        evidence: 'powerBudget 缺失',
        options: [
          {
            id: 'manual_supply',
            label: '手工补充',
            description: '填写预算',
            cost: 'low',
            risk: 'low',
            downstream: [],
          },
          {
            id: 'defer',
            label: '暂缓',
            description: '稍后填写',
            cost: 'low',
            risk: 'high',
            downstream: [],
          },
        ],
      },
    ])
    store.markHotspot(withDecision.snapshot.id, {
      level: 'Critical',
      reason: '供电预算缺失',
      target: { kind: 'decision-node', nodeId: withDecision.decisionNodes[0]!.id },
    })
    const withGate = store.recordGateReport(withDecision.snapshot.id, {
      stage: 'electrical',
      at: '2026-12-03T01:00:00.000Z',
      passed: false,
      blockingKind: 'executor_failed',
      blockingReason: 'ERC failed',
      checks: [
        {
          executor: 'thor',
          check: 'erc',
          tool: 'thor_run_erc',
          passed: false,
          library_version: 'test',
          errors: [{ code: 'ERC_ERROR', message: 'pin_not_connected' }],
          evidence: [],
          details: {},
        },
      ],
      evidence: [],
    })

    const projection = buildWorkspaceProjection(withGate)
    const powerDomain = projection.nodes.find((node) => node.title === '供电与能源')
    expect(powerDomain?.badges.decisions).toBe(1)
    expect(powerDomain?.badges.risks.critical).toBe(1)
    const schematic = projection.nodes.find((node) => node.artifactKind === 'schematic')
    expect(schematic?.status).toBe('failed')
    expect(schematic?.badges.evidence.failed).toBe(1)
    expect(projection.nextActions.some((entry) => entry.kind === 'decision')).toBe(true)
    expect(projection.nextActions.some((entry) => entry.kind === 'gate')).toBe(true)
  })

  it('attaches selection reviews to their card as decision actions', () => {
    const { store, snapshot } = proposalCanvas()
    const mcu = snapshot.tree!.cards.find((card) => card.title === '主控单元')!
    const recorded = store.recordClarifications(snapshot.id, [
      {
        field: `selection-review.${mcu.id}`,
        title: `选型复核：${mcu.title}`,
        evidence: '升级已纳入；可切换替代料 RP2040。',
        options: [
          {
            id: 'keep',
            label: '保留 ESP32-S3',
            description: '维持主选型。',
            cost: 'low',
            risk: 'low',
            downstream: [],
          },
          {
            id: 'defer',
            label: '暂缓选型复核',
            description: '记录 Warning 热点。',
            cost: 'low',
            risk: 'medium',
            downstream: [],
          },
        ],
      },
    ])
    const review = recorded.decisionNodes[0]!
    const projection = buildWorkspaceProjection(recorded.snapshot)
    const card = projection.nodes.find((node) => node.id === `node:card:${mcu.id}`)
    expect(card?.refs.decisionIds).toContain(review.id)
    expect(card?.badges.decisions).toBe(1)
    const action = projection.nextActions.find(
      (entry) => entry.id === `decision:${review.id}`,
    )
    expect(action).toMatchObject({
      kind: 'decision',
      targetId: card?.id,
      command: { type: 'answer-decision', nodeId: review.id },
    })
    expect(action?.title).toContain('选型复核')
  })

  it('is deterministic and never mutates the snapshot', () => {
    const { snapshot } = proposalCanvas()
    const before = JSON.stringify(snapshot)
    const first = buildWorkspaceProjection(snapshot)
    const second = buildWorkspaceProjection(snapshot)
    expect(second).toEqual(first)
    expect(JSON.stringify(snapshot)).toBe(before)
  })

  it('returns a product node and a proposal action without a tree', () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'proposal' })
    store.setContract(canvas.id, { requirement: { name: '空画布' } })
    const projection = buildWorkspaceProjection(store.get(canvas.id))
    expect(projection.nodes).toHaveLength(1)
    expect(projection.nodes[0]).toMatchObject({ kind: 'product', title: '空画布' })
    expect(projection.nextActions.some((entry) => entry.command.type === 'propose-tree')).toBe(true)
  })

  it('dispatches workspace without writing revision or history', async () => {
    const { store, service, snapshot } = proposalCanvas()
    const revision = snapshot.revision
    const history = snapshot.history.length
    const value = await dispatchCanvas(service, 'workspace', { canvasId: snapshot.id })
    expect(value.ok).toBe(true)
    if (!value.ok) return
    expect((value.value as { revision: number }).revision).toBe(revision)
    const after = store.get(snapshot.id)
    expect(after.revision).toBe(revision)
    expect(after.history).toHaveLength(history)
  })

  it('derives firmware artifact status from check and build results', () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = store.open({ stage: 'debug' })
    service.proposeTree(canvas.id)
    const checkedAt = '2026-12-03T00:00:00.000Z'
    store.setContract(canvas.id, {
      firmwarePath: '/tmp/firmware',
      firmwareBuild: { environment: 'native' },
      firmwareCheck: {
        passed: true,
        library_version: 'hermod-firmware-check@0.2.0',
        errors: [],
        evidence: [],
        checkedAt,
      },
      firmwareBuildResult: {
        passed: false,
        tool: 'brokkr_firmware_build',
        library_version: 'hermod-brokkr-platformio@0.1.0',
        errors: [{ code: 'FIRMWARE_BUILD_FAILED', message: 'error: board not found' }],
        evidence: [],
        details: { exitCode: 1 },
        completedAt: '2026-12-03T00:01:00.000Z',
      },
    })

    const projection = buildWorkspaceProjection(store.get(canvas.id))
    const firmware = projection.nodes.find((node) => node.artifactKind === 'firmware')!
    expect(firmware.status).toBe('failed')
    expect(firmware.firmwareCheck?.passed).toBe(true)
    expect(firmware.firmwareBuild).toMatchObject({ passed: false })
    const buildAction = projection.nextActions.find((entry) => entry.id === 'firmware:build')
    expect(buildAction).toMatchObject({
      title: '修复并重新构建固件',
      priority: 'critical',
      command: { type: 'build-firmware' },
    })

    store.setContract(canvas.id, {
      firmwareBuildResult: {
        passed: true,
        tool: 'brokkr_firmware_build',
        library_version: 'hermod-brokkr-platformio@0.1.0',
        errors: [],
        evidence: [],
        details: { exitCode: 0 },
        completedAt: '2026-12-03T00:02:00.000Z',
      },
    })
    const ready = buildWorkspaceProjection(store.get(canvas.id))
    const readyFirmware = ready.nodes.find((node) => node.artifactKind === 'firmware')!
    expect(readyFirmware.status).toBe('ready')
    expect(ready.nextActions.some((entry) => entry.id === 'firmware:build')).toBe(false)
  })
})
