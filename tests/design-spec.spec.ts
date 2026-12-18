import { describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { CanvasStore, JsonValue } from '../src/canvas.js'
import { CanvasError } from '../src/canvas.js'
import {
  DESIGN_SPEC_VERSION,
  buildDesignSpec,
  readDesignRequirement,
} from '../src/design-spec.js'
import {
  createGenerateBoardTool,
  createGenerateDesignSpecTool,
  createGenerateDesignTool,
  createGenerateEnclosureTool,
  createGenerateFirmwareTool,
  createGenerateStepTool,
} from '../src/tools.js'
import type { HeimdallToolDeps } from '../src/tools.js'
import type {
  CanvasBoardOutcome,
  CanvasDesignOutcome,
  CanvasEnclosureOutcome,
  CanvasFirmwareGenerateOutcome,
  CanvasStepOutcome,
} from '../src/canvas-service.js'
import type { Config } from '../src/config.js'

const ENVIRONMENT_NODE: Record<string, JsonValue> = {
  requirement: {
    name: 'Environment Node',
    useCase: 'Indoor temperature and humidity monitoring over USB 5 V.',
    form: '120x80x30 mm ABS enclosure',
    power: 'USB 5 V, 0.5 A',
    interfaces: 'I2C sensor and USB service port.',
    constraints: { firmware: 'ESP-IDF 5.x' },
  },
}

function exec(): ToolRunContext {
  return { signal: new AbortController().signal } as unknown as ToolRunContext
}

function toolDeps(contract?: Record<string, JsonValue>): HeimdallToolDeps {
  return {
    store: {
      get(canvasId: string) {
        return { id: canvasId, contract: contract ?? {} }
      },
    } as unknown as CanvasStore,
    config: {} as Config,
  }
}

describe('requirement-to-design spec', () => {
  it('compiles an environmental node into blocks, rails, interfaces and plans', () => {
    const spec = buildDesignSpec(ENVIRONMENT_NODE)
    expect(spec.version).toBe(DESIGN_SPEC_VERSION)
    expect(spec.complete).toBe(true)
    expect(spec.requirement.name).toBe('Environment Node')

    const ids = spec.blocks.map((block) => block.id)
    expect(ids).toEqual([
      'power-input',
      'power-regulation',
      'mcu',
      'sensor-temperature',
      'sensor-humidity',
      'usb',
      'enclosure',
      'mounting',
      'firmware',
    ])
    expect(spec.blocks.find((block) => block.id === 'mcu')?.selectionType).toBe('compute.mcu')
    expect(
      spec.blocks.find((block) => block.id === 'sensor-temperature')?.selectionType,
    ).toBe('sense.temperature.i2c')

    expect(spec.power).toMatchObject({
      inputVoltageV: 5,
      source: 'usb',
    })
    expect(spec.power.rails.map((rail) => rail.id)).toEqual(['vin', 'v3v3'])
    expect(spec.interfaces.map((entry) => entry.id)).toEqual([
      'usb',
      'i2c',
      'mechanical',
    ])

    expect(spec.mechanical.envelope).toEqual({
      min: [-60, -40, -15],
      max: [60, 40, 15],
    })
    expect(spec.mechanical.material).toBe('ABS')
    expect(spec.mechanical.ventilation).toEqual({
      edges: ['left', 'right', 'back'],
      perEdge: 5,
      slotWidthMm: 2,
      slotHeightMm: 8,
    })
    expect(spec.mechanical.lid).toBeNull()
    expect(spec.firmware).toMatchObject({
      target: 'esp32s3',
      language: 'c',
      entry: 'src/main.c',
      mcuBlockId: 'mcu',
      mcuRef: 'U2',
      pins: [
        { pin: '1', net: '+3V3', function: 'power.vdd' },
        { pin: '2', net: 'GND', function: 'power.gnd' },
        { pin: '3', net: 'SDA', function: 'i2c.sda' },
        { pin: '4', net: 'SCL', function: 'i2c.scl' },
        { pin: '5', net: 'USB_DM', function: 'usb.dm' },
        { pin: '6', net: 'USB_DP', function: 'usb.dp' },
      ],
      usb: { class: 'cdc', productName: 'Environment Node' },
      i2cDevices: [
        { blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 },
        { blockId: 'sensor-humidity', kind: 'humidity', address: 0x40 },
      ],
    })
    expect(spec.artifacts.map((artifact) => artifact.id)).toEqual([
      'schematic',
      'board',
      'step',
      'firmware',
      'bom',
    ])
    expect(spec.artifacts.every((artifact) => artifact.status === 'planned')).toBe(true)
  })

  it('compiles a USB sensor device with USB data pins and a sensor bus', () => {
    const spec = buildDesignSpec({
      requirement: {
        name: 'USB Temperature Sensor',
        useCase: 'USB sensor dongle reporting temperature to a host.',
        form: '60x30x20 mm ABS enclosure',
        power: 'USB Type-C 5 V',
        interfaces: 'USB Type-C data port and I2C temperature sensor.',
      },
    })
    expect(spec.complete).toBe(true)
    const ids = spec.blocks.map((block) => block.id)
    expect(ids).toEqual([
      'power-input',
      'power-regulation',
      'mcu',
      'sensor-temperature',
      'usb',
      'enclosure',
      'mounting',
      'firmware',
    ])
    expect(spec.power.source).toBe('usb')
    expect(spec.interfaces.find((entry) => entry.id === 'usb')?.blocks).toEqual([
      'usb',
      'power-input',
      'mcu',
    ])
    expect(spec.firmware.pins).toEqual([
      { pin: '1', net: '+3V3', function: 'power.vdd' },
      { pin: '2', net: 'GND', function: 'power.gnd' },
      { pin: '3', net: 'SDA', function: 'i2c.sda' },
      { pin: '4', net: 'SCL', function: 'i2c.scl' },
      { pin: '5', net: 'USB_DM', function: 'usb.dm' },
      { pin: '6', net: 'USB_DP', function: 'usb.dp' },
    ])
    expect(spec.firmware.usb).toEqual({ class: 'cdc', productName: 'USB Temperature Sensor' })
    expect(spec.firmware.i2cDevices).toEqual([
      { blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 },
    ])
  })

  it('selects HID when the requirement asks for a HID device', () => {
    const spec = buildDesignSpec({
      requirement: {
        name: 'USB HID Sensor',
        useCase: 'USB HID sensor interface for a host application.',
        form: '80x60x25 mm enclosure',
        power: 'USB Type-C 5 V',
        interfaces: 'USB HID interface and I2C temperature sensor.',
      },
    })
    expect(spec.firmware.usb).toEqual({ class: 'hid', productName: 'USB HID Sensor' })
    expect(spec.firmware.pins.map((pin) => pin.net)).toContain('USB_DM')
  })

  it('does not add USB data pins when USB is only the power source', () => {
    const spec = buildDesignSpec({
      requirement: {
        name: 'Mains Sensor Node',
        useCase: 'Temperature logger powered from a 5 V wall adapter.',
        form: '80x60x25 mm enclosure',
        power: 'USB 5 V, 0.5 A',
        interfaces: 'I2C temperature sensor.',
      },
    })
    expect(spec.power.source).toBe('usb')
    expect(spec.blocks.map((block) => block.id)).not.toContain('usb')
    expect(spec.interfaces.map((entry) => entry.id)).not.toContain('usb')
    expect(spec.firmware.pins).toEqual([
      { pin: '1', net: '+3V3', function: 'power.vdd' },
      { pin: '2', net: 'GND', function: 'power.gnd' },
      { pin: '3', net: 'SDA', function: 'i2c.sda' },
      { pin: '4', net: 'SCL', function: 'i2c.scl' },
    ])
    expect(spec.firmware.usb).toBeNull()
    expect(spec.firmware.i2cDevices).toEqual([
      { blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 },
    ])
  })

  it('adds pressure and IMU sensing blocks to environmental nodes', () => {
    const spec = buildDesignSpec({
      requirement: {
        name: 'Weather and Motion Node',
        useCase: 'Weather station with barometric pressure and vibration monitoring.',
        form: '100x70x30 mm enclosure',
        power: '5 V DC',
        interfaces: 'I2C bus',
      },
    })
    expect(spec.blocks.map((block) => block.id)).toEqual([
      'power-input',
      'power-regulation',
      'mcu',
      'sensor-pressure',
      'sensor-imu',
      'enclosure',
      'mounting',
      'firmware',
    ])
    expect(
      spec.blocks.find((block) => block.id === 'sensor-pressure')?.selectionType,
    ).toBe('sense.environment')
    expect(spec.blocks.find((block) => block.id === 'sensor-imu')?.selectionType).toBe('sense.imu')
    expect(spec.interfaces.find((entry) => entry.id === 'i2c')?.blocks).toContain('sensor-imu')
    // 5 V DC without USB wording has no USB data interface.
    expect(spec.firmware.pins.map((pin) => pin.net)).toEqual(['+3V3', 'GND', 'SDA', 'SCL'])
    expect(spec.firmware.usb).toBeNull()
    expect(spec.firmware.i2cDevices).toEqual([
      { blockId: 'sensor-pressure', kind: 'pressure', address: 0x76 },
      { blockId: 'sensor-imu', kind: 'imu', address: 0x68 },
    ])
  })

  it('only adds ventilation slots when environmental sensing needs airflow', () => {
    const spec = buildDesignSpec({
      requirement: {
        name: 'Host Firmware',
        useCase: 'Native firmware build on the host for CI verification.',
        form: '120x80x30 mm enclosure',
        power: 'USB 5 V',
        interfaces: 'I2C',
      },
    })
    expect(spec.mechanical.ventilation).toBeNull()
  })

  it('derives an enclosure lid from lid/cover wording', () => {
    for (const form of ['100x70x30 mm enclosure with lid', '100x70x30 mm enclosure with cover']) {
      const spec = buildDesignSpec({
        requirement: {
          name: 'Lidded Sensor Node',
          useCase: 'Temperature monitoring in an enclosed box.',
          form,
          power: '5 V DC',
          interfaces: 'I2C temperature sensor.',
        },
      })
      expect(spec.mechanical.lid).toEqual({ thicknessMm: 2, vented: true })
      expect(spec.mechanical.assumptions.join(' ')).toContain('Enclosure lid requested')
      expect(spec.mechanical.assumptions.join(' ')).toContain('Top lid ventilation slots')
    }
    const noAirflow = buildDesignSpec({
      requirement: {
        name: 'Driver Node',
        useCase: 'Motor driver controller in a closed enclosure.',
        form: '100x70x30 mm enclosure with lid',
        power: '5 V DC',
        interfaces: 'I2C',
      },
    })
    expect(noAirflow.mechanical.lid).toEqual({ thicknessMm: 2, vented: false })
    const uncovered = buildDesignSpec({
      requirement: {
        name: 'Open Sensor Node',
        useCase: 'Temperature monitoring with full coverage of the board.',
        form: '100x70x30 mm enclosure',
        power: '5 V DC',
        interfaces: 'I2C temperature sensor.',
      },
    })
    expect(uncovered.mechanical.lid).toBeNull()
  })

  it('detects native firmware targets for host builds', () => {
    const spec = buildDesignSpec({
      requirement: {
        name: 'Host Firmware',
        useCase: 'Native firmware build on the host for CI verification.',
        form: '120x80x30 mm enclosure',
        power: 'USB 5 V',
        interfaces: 'I2C',
      },
    })
    expect(spec.firmware).toMatchObject({
      target: 'native',
      language: 'c',
      entry: 'src/main.c',
      mcuRef: 'U2',
      pins: [
        { pin: '1', net: '+3V3', function: 'power.vdd' },
        { pin: '2', net: 'GND', function: 'power.gnd' },
      ],
    })
  })

  it('declares only power pins when no regulator or I2C bus is required', () => {
    const spec = buildDesignSpec({
      requirement: {
        name: 'Bare Controller',
        useCase: 'LED status controller.',
        form: '60x40x20 mm enclosure',
        power: '3.3 V battery',
        interfaces: 'GPIO header',
      },
    })
    expect(spec.firmware).toMatchObject({
      mcuRef: 'U2',
      pins: [
        { pin: '1', net: 'VIN', function: 'power.vdd' },
        { pin: '2', net: 'GND', function: 'power.gnd' },
      ],
    })
    expect(spec.firmware.assumptions).toEqual([
      expect.stringContaining('schematic scaffold MCU U2'),
    ])
  })

  it('is deterministic for the same requirement', () => {
    expect(buildDesignSpec(ENVIRONMENT_NODE)).toEqual(buildDesignSpec(ENVIRONMENT_NODE))
  })

  it('surfaces battery, display and unsupported camera as explicit gaps', () => {
    const spec = buildDesignSpec({
      requirement: {
        name: 'Camera Node',
        useCase: 'Battery-powered camera with an OLED display.',
        power: '3.7 V battery',
        interfaces: 'Display and camera.',
      },
    })
    const ids = spec.blocks.map((block) => block.id)
    expect(ids).toContain('power-protection')
    expect(ids).toContain('display')
    expect(spec.power.source).toBe('battery')
    expect(spec.power.inputVoltageV).toBe(3.7)
    expect(spec.gaps).toContainEqual(
      expect.objectContaining({ field: 'interfaces.camera', required: true }),
    )
    expect(spec.complete).toBe(false)
  })

  it('reports a missing name and falls back to the contract root', () => {
    const requirement = readDesignRequirement({
      title: 'Root-level title',
      power: '12 V DC',
    })
    expect(requirement.name).toBe('Root-level title')
    expect(requirement.power).toBe('12 V DC')

    const spec = buildDesignSpec({ requirement: { power: '5 V USB' } })
    expect(spec.requirement.name).toBe('Untitled design')
    expect(spec.gaps).toContainEqual(
      expect.objectContaining({ field: 'requirement.name', required: true }),
    )
    expect(spec.complete).toBe(false)
  })

  it('executes through the model tool with a standalone requirement', async () => {
    const tool = createGenerateDesignSpecTool(toolDeps())
    const result = (await tool.execute(
      {
        requirement: {
          name: 'Tool Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
      },
      exec(),
    )) as {
      passed: boolean
      complete: boolean
      version: string
      spec: { blocks: { id: string }[] }
      gaps: unknown[]
    }

    expect(result.passed).toBe(true)
    expect(result.complete).toBe(true)
    expect(result.version).toBe(DESIGN_SPEC_VERSION)
    expect(result.spec.blocks.map((block) => block.id)).toContain('sensor-temperature')
    expect(result.gaps).toEqual([])
  })

  it('uses a canvas contract when canvasId is supplied', async () => {
    const tool = createGenerateDesignSpecTool(toolDeps(ENVIRONMENT_NODE))
    const result = (await tool.execute({ canvasId: 'canvas-1' }, exec())) as {
      passed: boolean
      spec: { requirement: { name: string } }
    }
    expect(result.passed).toBe(true)
    expect(result.spec.requirement.name).toBe('Environment Node')
  })

  it('rejects a call with neither canvasId nor requirement', async () => {
    const tool = createGenerateDesignSpecTool(toolDeps())
    await expect(tool.execute({}, exec())).rejects.toBeInstanceOf(CanvasError)
  })

  it('executes design generation through the model tool', async () => {
    const spec = buildDesignSpec(ENVIRONMENT_NODE)
    const seen: { canvasId: string; outputPath?: string }[] = []
    const deps: HeimdallToolDeps = {
      ...toolDeps(ENVIRONMENT_NODE),
      generateDesign: async (canvasId, input) => {
        seen.push({ canvasId, ...(input.outputPath === undefined ? {} : { outputPath: input.outputPath }) })
        return {
          snapshot: { id: canvasId, revision: 7, state: 'Draft' },
          spec,
          generation: {
            executor: 'thor',
            check: 'erc',
            tool: 'thor_generate_schematic',
            passed: true,
            library_version: 'hermod-thor-generate-schematic@0.1.0',
            errors: [],
            evidence: [{ kind: 'erc', detail: '0 error(s)' }],
            details: { schematicPath: '/tmp/schematic.kicad_sch', componentCount: 7 },
          },
          schematicPath: '/tmp/schematic.kicad_sch',
        } as unknown as CanvasDesignOutcome
      },
    }
    const tool = createGenerateDesignTool(deps)
    const result = (await tool.execute(
      { canvasId: 'canvas-1', outputPath: '/tmp/requested.kicad_sch' },
      exec(),
    )) as {
      passed: boolean
      canvasId: string
      revision: number
      schematicPath: string
      specVersion: string
      generation: { passed: boolean }
    }

    expect(seen).toEqual([
      { canvasId: 'canvas-1', outputPath: '/tmp/requested.kicad_sch' },
    ])
    expect(result).toMatchObject({
      passed: true,
      canvasId: 'canvas-1',
      revision: 7,
      schematicPath: '/tmp/schematic.kicad_sch',
      specVersion: DESIGN_SPEC_VERSION,
      generation: { passed: true },
    })
  })

  it('reports design generation as unavailable without a canvas service', async () => {
    const tool = createGenerateDesignTool(toolDeps(ENVIRONMENT_NODE))
    await expect(
      tool.execute({ canvasId: 'canvas-1' }, exec()),
    ).rejects.toMatchObject({ code: 'CANVAS_DESIGN_UNAVAILABLE' })
  })
  it('executes board generation through the model tool', async () => {
    const spec = buildDesignSpec(ENVIRONMENT_NODE)
    const seen: { canvasId: string; outputPath?: string }[] = []
    const deps: HeimdallToolDeps = {
      ...toolDeps(ENVIRONMENT_NODE),
      generateBoard: async (canvasId, input) => {
        seen.push({
          canvasId,
          ...(input.outputPath === undefined ? {} : { outputPath: input.outputPath }),
        })
        return {
          snapshot: { id: canvasId, revision: 9, state: 'Draft' },
          spec,
          generation: {
            executor: 'thor',
            check: 'drc',
            tool: 'thor_generate_board',
            passed: true,
            library_version: 'hermod-thor-generate-board@0.1.0',
            errors: [],
            evidence: [{ kind: 'drc', detail: '0 error(s), 0 unconnected' }],
            details: { boardPath: '/tmp/board.kicad_pcb', componentCount: 7 },
          },
          boardPath: '/tmp/board.kicad_pcb',
        } as unknown as CanvasBoardOutcome
      },
    }
    const tool = createGenerateBoardTool(deps)
    const result = (await tool.execute(
      { canvasId: 'canvas-1', outputPath: '/tmp/requested.kicad_pcb' },
      exec(),
    )) as {
      passed: boolean
      canvasId: string
      revision: number
      boardPath: string
      specVersion: string
      generation: { passed: boolean }
    }

    expect(seen).toEqual([
      { canvasId: 'canvas-1', outputPath: '/tmp/requested.kicad_pcb' },
    ])
    expect(result).toMatchObject({
      passed: true,
      canvasId: 'canvas-1',
      revision: 9,
      boardPath: '/tmp/board.kicad_pcb',
      specVersion: DESIGN_SPEC_VERSION,
      generation: { passed: true },
    })
  })

  it('executes STEP generation through the model tool', async () => {
    const spec = buildDesignSpec(ENVIRONMENT_NODE)
    const seen: { canvasId: string; outputPath?: string }[] = []
    const deps: HeimdallToolDeps = {
      ...toolDeps(ENVIRONMENT_NODE),
      generateStep: async (canvasId, input) => {
        seen.push({
          canvasId,
          ...(input.outputPath === undefined ? {} : { outputPath: input.outputPath }),
        })
        return {
          snapshot: { id: canvasId, revision: 11, state: 'Draft' },
          spec,
          generation: {
            executor: 'thor',
            check: 'geometry',
            tool: 'thor_export_step',
            passed: true,
            library_version: 'hermod-thor-export-step@0.1.0',
            errors: [],
            evidence: [{ kind: 'step', detail: '42672 bytes' }],
            details: { resolvedOutputPath: '/tmp/board.step', bytes: 42672 },
          },
          stepPath: '/tmp/board.step',
        } as unknown as CanvasStepOutcome
      },
    }
    const tool = createGenerateStepTool(deps)
    const result = (await tool.execute(
      { canvasId: 'canvas-1', outputPath: '/tmp/requested.step' },
      exec(),
    )) as {
      passed: boolean
      canvasId: string
      revision: number
      stepPath: string
      specVersion: string
      generation: { passed: boolean }
    }

    expect(seen).toEqual([
      { canvasId: 'canvas-1', outputPath: '/tmp/requested.step' },
    ])
    expect(result).toMatchObject({
      passed: true,
      canvasId: 'canvas-1',
      revision: 11,
      stepPath: '/tmp/board.step',
      specVersion: DESIGN_SPEC_VERSION,
      generation: { passed: true },
    })
  })

  it('executes enclosure generation through the model tool', async () => {
    const spec = buildDesignSpec(ENVIRONMENT_NODE)
    const seen: { canvasId: string; outputPath?: string }[] = []
    const deps: HeimdallToolDeps = {
      ...toolDeps(ENVIRONMENT_NODE),
      generateEnclosure: async (canvasId, input) => {
        seen.push({
          canvasId,
          ...(input.outputPath === undefined ? {} : { outputPath: input.outputPath }),
        })
        return {
          snapshot: { id: canvasId, revision: 13, state: 'Draft' },
          spec,
          generation: {
            executor: 'magni',
            check: 'geometry',
            tool: 'magni_generate_enclosure',
            passed: true,
            library_version: 'hermod-magni-generate-enclosure@0.1.0',
            errors: [],
            evidence: [{ kind: 'enclosure', detail: 'open-top shell' }],
            details: { enclosurePath: '/tmp/enclosure.step', bytes: 45592 },
          },
          enclosurePath: '/tmp/enclosure.step',
          interior: { min: [-39.16, -33.08, -3], max: [39.16, 33.08, 5.52] },
        } as unknown as CanvasEnclosureOutcome
      },
    }
    const tool = createGenerateEnclosureTool(deps)
    const result = (await tool.execute(
      { canvasId: 'canvas-1', outputPath: '/tmp/requested-enclosure.step' },
      exec(),
    )) as {
      passed: boolean
      canvasId: string
      revision: number
      enclosurePath: string
      interior: Record<string, unknown>
      specVersion: string
      generation: { passed: boolean }
    }

    expect(seen).toEqual([
      { canvasId: 'canvas-1', outputPath: '/tmp/requested-enclosure.step' },
    ])
    expect(result).toMatchObject({
      passed: true,
      canvasId: 'canvas-1',
      revision: 13,
      enclosurePath: '/tmp/enclosure.step',
      interior: { min: [-39.16, -33.08, -3], max: [39.16, 33.08, 5.52] },
      specVersion: DESIGN_SPEC_VERSION,
      generation: { passed: true },
    })
  })

  it('executes firmware generation through the model tool', async () => {
    const spec = buildDesignSpec(ENVIRONMENT_NODE)
    const seen: { canvasId: string; outputPath?: string }[] = []
    const deps: HeimdallToolDeps = {
      ...toolDeps(ENVIRONMENT_NODE),
      generateFirmware: async (canvasId, input) => {
        seen.push({
          canvasId,
          ...(input.outputPath === undefined ? {} : { outputPath: input.outputPath }),
        })
        return {
          snapshot: { id: canvasId, revision: 15, state: 'Draft' },
          spec,
          generation: {
            executor: 'brokkr',
            check: 'firmware',
            tool: 'brokkr_generate_firmware',
            passed: true,
            library_version: 'hermod-brokkr-generate-firmware@0.1.0',
            errors: [],
            evidence: [{ kind: 'files', detail: '4 files' }],
            details: {
              outputDir: '/tmp/firmware',
              environment: 'esp32s3',
              target: 'esp32s3',
              entry: 'src/main.c',
            },
          },
          report: {
            passed: true,
            library_version: 'hermod-firmware-check@0.2.0',
            errors: [],
            evidence: [],
            manifest: {
              language: 'c',
              target: 'esp32s3',
              entry: 'src/main.c',
              sources: ['src/main.c'],
            },
            checkedAt: '2026-12-10T05:00:00.000Z',
          },
          firmwarePath: '/tmp/firmware',
        } as unknown as CanvasFirmwareGenerateOutcome
      },
    }
    const tool = createGenerateFirmwareTool(deps)
    const result = (await tool.execute(
      { canvasId: 'canvas-1', outputPath: '/tmp/requested-firmware' },
      exec(),
    )) as {
      passed: boolean
      canvasId: string
      revision: number
      firmwarePath: string
      target: string
      entry: string
      specVersion: string
      generation: { passed: boolean }
    }

    expect(seen).toEqual([
      { canvasId: 'canvas-1', outputPath: '/tmp/requested-firmware' },
    ])
    expect(result).toMatchObject({
      passed: true,
      canvasId: 'canvas-1',
      revision: 15,
      firmwarePath: '/tmp/firmware',
      target: 'esp32s3',
      entry: 'src/main.c',
      specVersion: DESIGN_SPEC_VERSION,
      generation: { passed: true },
    })
  })

  it('reports firmware generation as unavailable without a canvas service', async () => {
    const tool = createGenerateFirmwareTool(toolDeps(ENVIRONMENT_NODE))
    await expect(
      tool.execute({ canvasId: 'canvas-1' }, exec()),
    ).rejects.toMatchObject({ code: 'CANVAS_FIRMWARE_UNAVAILABLE' })
  })

  it('reports enclosure generation as unavailable without a canvas service', async () => {
    const tool = createGenerateEnclosureTool(toolDeps(ENVIRONMENT_NODE))
    await expect(
      tool.execute({ canvasId: 'canvas-1' }, exec()),
    ).rejects.toMatchObject({ code: 'CANVAS_DESIGN_UNAVAILABLE' })
  })

  it('reports STEP generation as unavailable without a canvas service', async () => {
    const tool = createGenerateStepTool(toolDeps(ENVIRONMENT_NODE))
    await expect(
      tool.execute({ canvasId: 'canvas-1' }, exec()),
    ).rejects.toMatchObject({ code: 'CANVAS_DESIGN_UNAVAILABLE' })
  })

  it('reports board generation as unavailable without a canvas service', async () => {
    const tool = createGenerateBoardTool(toolDeps(ENVIRONMENT_NODE))
    await expect(
      tool.execute({ canvasId: 'canvas-1' }, exec()),
    ).rejects.toMatchObject({ code: 'CANVAS_DESIGN_UNAVAILABLE' })
  })
})
