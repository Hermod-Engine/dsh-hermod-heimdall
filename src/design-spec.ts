/**
 * Requirement-to-design compiler front-end.
 *
 * This module is deliberately pure and deterministic: it turns a structured
 * requirement into a design specification that downstream executors can
 * materialize. It never writes files and never claims that an artifact
 * exists; every artifact is `planned` until Thor/Magni/Brokkr produce it.
 *
 * The vocabulary is intentionally small for the external beta. Unsupported
 * features are surfaced as explicit gaps instead of being silently guessed.
 */

import type { JsonValue } from './canvas.js'
import type { DesignCardKind, DesignCardPort } from './design-tree.js'
import {
  selectionTypeSpec,
  type SelectionConstraint,
} from './selection.js'

export const DESIGN_SPEC_VERSION = 'hermod-design-spec@0.1.0' as const

export interface DesignRequirement {
  name: string
  title?: string
  useCase?: string
  form?: string
  power?: string
  interfaces?: string
  environment?: string
  cost?: string
  constraints: Record<string, JsonValue>
}

export interface DesignSpecBlock {
  id: string
  title: string
  kind: DesignCardKind
  selectionType: string
  required: boolean
  rationale: string
  ports: DesignCardPort[]
  quantity: number
  constraints: SelectionConstraint[]
}

export interface DesignSpecRail {
  id: string
  label: string
  voltageV: number
  source: string
  consumers: string[]
  currentBudgetA?: number
}

export type DesignInterfaceKind =
  | 'usb'
  | 'i2c'
  | 'uart'
  | 'spi'
  | 'display'
  | 'mechanical'
  | 'other'

export interface DesignSpecInterface {
  id: string
  kind: DesignInterfaceKind
  label: string
  direction: DesignCardPort['direction']
  blocks: string[]
}

export interface DesignSpecEnvelope {
  min: [number, number, number]
  max: [number, number, number]
}

export interface DesignSpecVentilation {
  edges: ('left' | 'right' | 'front' | 'back')[]
  perEdge: number
  slotWidthMm: number
  slotHeightMm: number
}

export interface DesignSpecLid {
  thicknessMm: number
  /** Cut top ventilation slots when the enclosure also needs airflow. */
  vented: boolean
}

export interface DesignSpecMechanical {
  envelope: DesignSpecEnvelope | null
  material?: string
  mountingHoles: number | null
  /** Side-wall ventilation slots required for environmental sensing; null otherwise. */
  ventilation: DesignSpecVentilation | null
  /** Flat lid requested by wording such as lid/cover/顶盖; null otherwise. */
  lid: DesignSpecLid | null
  assumptions: string[]
}

export type DesignSpecFirmwareLanguage = 'c' | 'cpp' | 'rust' | 'micropython'

export type DesignSpecUsbClass = 'cdc' | 'hid'

export interface DesignSpecUsb {
  class: DesignSpecUsbClass
  productName: string
}

export interface DesignSpecI2cDevice {
  /** Block id the device belongs to, e.g. sensor-temperature. */
  blockId: string
  kind: string
  /** 7-bit I2C address assumed for the scaffold. */
  address: number
}

export interface DesignSpecFirmware {
  language: DesignSpecFirmwareLanguage
  target: string
  entry: string
  mcuBlockId: string | null
  /** Scaffold MCU reference designator in the generated schematic (U2). */
  mcuRef: string | null
  pins: { pin: string; net: string; function?: string }[]
  /** USB device descriptor skeleton for USB data interfaces; null otherwise. */
  usb: DesignSpecUsb | null
  /** Deterministic I2C device table derived from sensing/display blocks. */
  i2cDevices: DesignSpecI2cDevice[]
  assumptions: string[]
}

export type DesignSpecArtifactKind =
  | 'schematic'
  | 'board'
  | 'step'
  | 'firmware'
  | 'bom'

export interface DesignSpecArtifactPlan {
  id: DesignSpecArtifactKind
  required: boolean
  producer: 'thor' | 'magni' | 'brokkr' | 'heimdall'
  status: 'planned'
  note: string
}

export interface DesignSpecGap {
  field: string
  question: string
  reason: string
  required: boolean
}

export interface DesignSpec {
  version: typeof DESIGN_SPEC_VERSION
  requirement: DesignRequirement
  summary: {
    blocks: number
    interfaces: number
    rails: number
    gaps: number
    complete: boolean
  }
  blocks: DesignSpecBlock[]
  power: {
    inputVoltageV: number
    source: 'usb' | 'battery' | 'dc'
    rails: DesignSpecRail[]
  }
  interfaces: DesignSpecInterface[]
  mechanical: DesignSpecMechanical
  firmware: DesignSpecFirmware
  artifacts: DesignSpecArtifactPlan[]
  assumptions: string[]
  gaps: DesignSpecGap[]
  complete: boolean
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function requirementSource(contract: Record<string, JsonValue>): Record<string, unknown> {
  return isObject(contract.requirement) ? contract.requirement : contract
}

/** Normalize the requirement fields the design compiler understands. */
export function readDesignRequirement(
  contract: Record<string, JsonValue>,
): DesignRequirement {
  const source = requirementSource(contract)
  const constraintsValue = isObject(source.constraints)
    ? source.constraints
    : isObject(contract.constraints)
      ? contract.constraints
      : {}
  const constraints: Record<string, JsonValue> = {}
  for (const [key, value] of Object.entries(constraintsValue)) {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      Array.isArray(value) ||
      isObject(value)
    ) {
      constraints[key] = value as JsonValue
    }
  }

  const name =
    textField(source.name) ??
    textField(source.title) ??
    textField(contract.title) ??
    'Untitled design'
  return {
    name,
    ...(textField(source.title) === undefined
      ? {}
      : { title: textField(source.title) }),
    ...(textField(source.useCase) === undefined
      ? {}
      : { useCase: textField(source.useCase) }),
    ...(textField(source.form) === undefined
      ? {}
      : { form: textField(source.form) }),
    ...(textField(source.power) === undefined
      ? {}
      : { power: textField(source.power) }),
    ...(textField(source.interfaces) === undefined
      ? {}
      : { interfaces: textField(source.interfaces) }),
    ...(textField(source.environment) === undefined
      ? {}
      : { environment: textField(source.environment) }),
    ...(textField(source.cost) === undefined
      ? {}
      : { cost: textField(source.cost) }),
    constraints,
  }
}

function requirementText(requirement: DesignRequirement): string {
  const parts = [
    requirement.name,
    requirement.title,
    requirement.useCase,
    requirement.form,
    requirement.power,
    requirement.interfaces,
    requirement.environment,
    requirement.cost,
    JSON.stringify(requirement.constraints),
  ]
  return parts
    .filter((value): value is string => typeof value === 'string')
    .join(' \n ')
    .toLowerCase()
}

function hasAny(text: string, keywords: readonly string[]): boolean {
  return keywords.some((keyword) => text.includes(keyword))
}

function parseVoltage(text: string): number | undefined {
  const match = /(\d+(?:\.\d+)?)\s*v(?:olt)?\b/i.exec(text)
  if (match?.[1] === undefined) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function parseCurrent(text: string): number | undefined {
  const match = /(\d+(?:\.\d+)?)\s*a(?:mp)?\b/i.exec(text)
  if (match?.[1] === undefined) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function constraintNumber(
  constraints: Record<string, JsonValue>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = constraints[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return undefined
}

function parseEnvelope(text: string): DesignSpecEnvelope | null {
  const match =
    /(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)(?:\s*[x×*]\s*(\d+(?:\.\d+)?))?\s*(?:mm)?/i.exec(
      text,
    )
  if (match?.[1] === undefined || match[2] === undefined) return null
  const width = Number(match[1])
  const depth = Number(match[2])
  const height = match[3] === undefined ? 30 : Number(match[3])
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(depth) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    depth <= 0 ||
    height <= 0
  ) {
    return null
  }
  return {
    min: [-width / 2, -depth / 2, -height / 2],
    max: [width / 2, depth / 2, height / 2],
  }
}

function detectMaterial(text: string): string | undefined {
  if (hasAny(text, ['abs', '丙烯腈'])) return 'ABS'
  if (hasAny(text, ['polycarbonate', 'pc 外壳', 'pc外壳'])) return 'PC'
  if (hasAny(text, ['aluminum', 'aluminium', '铝'])) return 'Aluminum'
  if (hasAny(text, ['stainless', '不锈钢'])) return 'Stainless steel'
  if (hasAny(text, ['pla'])) return 'PLA'
  if (hasAny(text, ['petg'])) return 'PETG'
  return undefined
}

function detectTarget(text: string): string {
  if (hasAny(text, ['native', 'host build', 'host-build', 'simulator'])) return 'native'
  if (hasAny(text, ['esp32-s3', 'esp32s3'])) return 'esp32s3'
  if (hasAny(text, ['esp32'])) return 'esp32'
  if (hasAny(text, ['stm32'])) return 'stm32'
  if (hasAny(text, ['rp2040', 'pico'])) return 'rp2040'
  if (hasAny(text, ['nrf52'])) return 'nrf52'
  if (hasAny(text, ['atmega', 'avr'])) return 'atmega'
  return 'esp32s3'
}

function detectLanguage(text: string): DesignSpecFirmwareLanguage {
  if (hasAny(text, ['micropython', 'python'])) return 'micropython'
  if (hasAny(text, ['rust'])) return 'rust'
  if (hasAny(text, ['c++', 'cpp'])) return 'cpp'
  return 'c'
}

function firmwareEntry(language: DesignSpecFirmwareLanguage): string {
  switch (language) {
    case 'micropython':
      return 'src/main.py'
    case 'rust':
      return 'src/main.rs'
    case 'cpp':
      return 'src/main.cpp'
    default:
      return 'src/main.c'
  }
}

function block(
  id: string,
  title: string,
  kind: DesignCardKind,
  selectionType: string,
  rationale: string,
  constraints: SelectionConstraint[] = [],
): DesignSpecBlock {
  const type = selectionTypeSpec(selectionType)
  return {
    id,
    title,
    kind,
    selectionType,
    required: true,
    rationale,
    ports: type?.ports ?? [],
    quantity: 1,
    constraints,
  }
}

function connectorConstraint(interfaceName: string): SelectionConstraint {
  return { attribute: 'interfaces', includes: interfaceName }
}

/**
 * Compile a requirement into a design specification.
 *
 * The compiler is intentionally conservative: it infers a small, explainable
 * set of blocks from explicit keywords and records every default as an
 * assumption. It does not invent a component selection or a pin map.
 */
export function buildDesignSpec(
  contract: Record<string, JsonValue>,
): DesignSpec {
  const requirement = readDesignRequirement(contract)
  const text = requirementText(requirement)
  const assumptions: string[] = []
  const gaps: DesignSpecGap[] = []

  if (requirement.name === 'Untitled design') {
    gaps.push({
      field: 'requirement.name',
      question: 'What is the product called?',
      reason: 'The requirement has no name, so the generated project cannot be titled deterministically.',
      required: true,
    })
  }

  const nonPowerText = [
    requirement.name,
    requirement.title,
    requirement.useCase,
    requirement.form,
    requirement.interfaces,
    requirement.environment,
    requirement.cost,
    JSON.stringify(requirement.constraints),
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' \n ')
    .toLowerCase()
  const battery = hasAny(text, ['battery', '电池', '锂电', 'li-ion', '18650'])
  const usbDataText = nonPowerText
    .replace(/usb(?:[\s-]*type[\s-]?c)?[\s-]*(?:5|3\.3)\s*v/g, ' ')
    .replace(/(?:usb|type[\s-]?c)[\s-]*(?:供电|充电|powered|power supply|power)/g, ' ')
  const usbData = /usb|type-c|typec/.test(usbDataText)
  const usb = usbData || hasAny(text, ['usb', 'type-c', 'typec', 'usb-c', '充电', '供电'])
  const powerText = `${requirement.power ?? ''} ${requirement.constraints['inputVoltage'] ?? ''}`
  const inputVoltageV =
    parseVoltage(powerText) ??
    constraintNumber(requirement.constraints, ['inputVoltage', 'voltage', 'vin']) ??
    parseVoltage(text) ??
    (battery ? 3.7 : 5)
  const currentBudgetA =
    parseCurrent(text) ??
    constraintNumber(requirement.constraints, ['peakCurrentA', 'currentA', 'currentBudgetA']) ??
    0.5
  const source = battery ? 'battery' : usb ? 'usb' : 'dc'
  if (parseVoltage(text) === undefined) {
    assumptions.push(
      `Input voltage defaulted to ${inputVoltageV} V because the requirement did not state one.`,
    )
  }

  const temperature = hasAny(text, ['temperature', 'temp', '温度', '温湿度', 'environment', '环境'])
  const humidity = hasAny(text, ['humidity', '湿度', '温湿度', 'environment', '环境'])
  const pressure = hasAny(text, ['pressure', 'barometric', '气压', '大气压'])
  const imu = hasAny(text, ['imu', 'accelerometer', 'gyroscope', 'vibration', '姿态', '加速度', '陀螺', '振动'])
  const display = hasAny(text, ['display', 'oled', 'lcd', 'screen', '显示', '屏幕', 'hmi'])
  const needsI2c = temperature || humidity || pressure || imu || display
  const wantsUart = hasAny(text, ['uart', 'serial', '串口'])
  const wantsSpi = hasAny(text, ['spi'])
  const targetMentioned = hasAny(text, [
    'esp32',
    'stm32',
    'rp2040',
    'nrf52',
    'atmega',
    'mcu',
    '主控',
    '微控制',
  ])
  const target = detectTarget(text)
  if (!targetMentioned) {
    assumptions.push(
      `No MCU family was found; ${target} is assumed until a concrete selection is bound.`,
    )
  }
  const language = detectLanguage(text)
  const envelope = parseEnvelope(
    `${requirement.form ?? ''} ${requirement.environment ?? ''} ${text}`,
  )
  if (envelope === null) {
    assumptions.push('No enclosure dimensions were found; mechanical envelope is left open.')
  }
  const material = detectMaterial(text)
  if (material === undefined) {
    assumptions.push('No enclosure material was found; material is left to the mechanical engineer.')
  }

  const blocks: DesignSpecBlock[] = [
    block(
      'power-input',
      'Power input',
      'interface',
      'power.input',
      battery
        ? 'The requirement mentions a battery or battery-powered operation.'
        : 'Every product needs a defined input power source.',
      [
        { attribute: 'voltageMax', min: inputVoltageV },
        { attribute: 'currentMax', min: currentBudgetA },
      ],
    ),
  ]
  if (battery) {
    blocks.push(
      block(
        'power-protection',
        'Battery protection',
        'electrical',
        'power.protection',
        'The requirement mentions a battery, so protection is part of the power tree.',
      ),
    )
  }
  const needsRegulation =
    inputVoltageV > 3.6 ||
    (inputVoltageV < 3.0 &&
      (target === 'esp32s3' || target === 'esp32' || target === 'rp2040'))
  if (needsRegulation) {
    blocks.push(
      block(
        'power-regulation',
        '3.3 V regulation',
        'electrical',
        'power.regulation',
        'The selected MCU family needs a regulated 3.3 V rail.',
        [{ attribute: 'voltageOut', min: 3.3, max: 3.6 }],
      ),
    )
  }

  const mcuConstraints: SelectionConstraint[] = []
  if (needsI2c) mcuConstraints.push(connectorConstraint('i2c'))
  blocks.push(
    block(
      'mcu',
      'Main controller',
      'function',
      'compute.mcu',
      `The requirement targets ${target}; a main controller is always required.`,
      mcuConstraints,
    ),
  )

  const sensorBlocks: DesignSpecBlock[] = []
  if (temperature) {
    sensorBlocks.push(
      block(
        'sensor-temperature',
        'Temperature sensing',
        'function',
        'sense.temperature.i2c',
        'The requirement mentions temperature or environmental sensing.',
        [connectorConstraint('i2c')],
      ),
    )
  }
  if (humidity) {
    sensorBlocks.push(
      block(
        'sensor-humidity',
        'Humidity sensing',
        'function',
        'sense.humidity',
        'The requirement mentions humidity or environmental sensing.',
        [connectorConstraint('i2c')],
      ),
    )
  }
  if (pressure) {
    sensorBlocks.push(
      block(
        'sensor-pressure',
        'Pressure and environment sensing',
        'function',
        'sense.environment',
        'The requirement mentions pressure or barometric sensing.',
        [connectorConstraint('i2c')],
      ),
    )
  }
  if (imu) {
    sensorBlocks.push(
      block(
        'sensor-imu',
        'Motion and orientation sensing',
        'function',
        'sense.imu',
        'The requirement mentions motion, IMU or vibration sensing.',
        [connectorConstraint('i2c')],
      ),
    )
  }
  blocks.push(...sensorBlocks)

  if (usbData) {
    blocks.push(
      block(
        'usb',
        'USB interface',
        'interface',
        'interface.usb',
        'The requirement mentions USB or USB-powered operation.',
      ),
    )
  }
  if (display) {
    blocks.push(
      block(
        'display',
        'Display and input',
        'function',
        'interface.display',
        'The requirement mentions a display, screen or HMI.',
        [connectorConstraint('i2c')],
      ),
    )
  }
  blocks.push(
    block(
      'enclosure',
      'Enclosure',
      'mechanical',
      'mechanical.enclosure',
      'Every product needs an enclosure or open-frame mechanical boundary.',
    ),
    block(
      'mounting',
      'Mounting and fastening',
      'mechanical',
      'mechanical.mount',
      'The enclosure needs a deterministic mounting strategy.',
    ),
    block(
      'firmware',
      'Application firmware',
      'code',
      'firmware.application',
      `The ${target} target needs an application firmware project.`,
    ),
  )

  const rails: DesignSpecRail[] = [
    {
      id: source === 'battery' ? 'vbat' : 'vin',
      label: `${inputVoltageV} V ${source === 'battery' ? 'battery' : source === 'usb' ? 'USB' : 'DC'} input`,
      voltageV: inputVoltageV,
      source: source === 'battery' ? 'Battery' : source === 'usb' ? 'USB' : 'DC input',
      consumers: needsRegulation
        ? ['power-input', 'power-regulation']
        : [
            'power-input',
            'mcu',
            ...sensorBlocks.map((entry) => entry.id),
            ...(display ? ['display'] : []),
          ],
      currentBudgetA,
    },
  ]
  if (needsRegulation) {
    rails.push({
      id: 'v3v3',
      label: '3.3 V regulated rail',
      voltageV: 3.3,
      source: 'power-regulation',
      consumers: [
        'mcu',
        ...sensorBlocks.map((entry) => entry.id),
        ...(display ? ['display'] : []),
      ],
      currentBudgetA,
    })
  }

  const interfaces: DesignSpecInterface[] = []
  if (usbData) {
    interfaces.push({
      id: 'usb',
      kind: 'usb',
      label: 'USB',
      direction: 'bidir',
      blocks: ['usb', 'power-input', 'mcu'],
    })
  }
  if (needsI2c) {
    interfaces.push({
      id: 'i2c',
      kind: 'i2c',
      label: 'I2C sensor bus',
      direction: 'bidir',
      blocks: ['mcu', ...sensorBlocks.map((entry) => entry.id)],
    })
  }
  if (display) {
    interfaces.push({
      id: 'display',
      kind: 'display',
      label: 'Display bus',
      direction: 'bidir',
      blocks: ['mcu', 'display'],
    })
  }
  if (wantsUart) {
    interfaces.push({
      id: 'uart',
      kind: 'uart',
      label: 'UART',
      direction: 'bidir',
      blocks: ['mcu'],
    })
  }
  if (wantsSpi) {
    interfaces.push({
      id: 'spi',
      kind: 'spi',
      label: 'SPI',
      direction: 'bidir',
      blocks: ['mcu'],
    })
  }
  interfaces.push({
    id: 'mechanical',
    kind: 'mechanical',
    label: 'Enclosure and mounting',
    direction: 'bidir',
    blocks: ['enclosure', 'mounting'],
  })

  const mounting = isObject(contract.mounting) ? contract.mounting : undefined
  const holes = mounting !== undefined && Array.isArray(mounting.holes) ? mounting.holes.length : null
  if (holes === null) {
    assumptions.push('Mounting-hole count is not specified; the mechanical step must confirm it.')
  }

  const airflow = temperature || humidity || pressure
  const ventilation: DesignSpecVentilation | null = airflow
    ? { edges: ['left', 'right', 'back'], perEdge: 5, slotWidthMm: 2, slotHeightMm: 8 }
    : null
  if (ventilation !== null) {
    assumptions.push(
      'Environmental sensing needs airflow: side-wall ventilation slots are added on left, right and back (5 slots per wall, 2 x 8 mm).',
    )
  }
  const wantsLid = /\blid\b|\bcover\b|顶盖|上盖|盖板|盖子/i.test(text)
  const lid: DesignSpecLid | null = wantsLid
    ? { thicknessMm: 2, vented: ventilation !== null }
    : null
  if (lid !== null) {
    assumptions.push(
      'Enclosure lid requested: a 2 mm flat cover plate is added on top of the shell and counts toward the envelope height.'
        + (lid.vented
          ? ' Top lid ventilation slots are cut to match the enclosure airflow requirement.'
          : ''),
    )
  }

  const logicNet = needsRegulation ? '+3V3' : 'VIN'
  const firmwarePins: { pin: string; net: string; function?: string }[] = [
    { pin: '1', net: logicNet, function: 'power.vdd' },
    { pin: '2', net: 'GND', function: 'power.gnd' },
  ]
  let nextPin = 3
  if (needsI2c) {
    firmwarePins.push(
      { pin: String(nextPin), net: 'SDA', function: 'i2c.sda' },
      { pin: String(nextPin + 1), net: 'SCL', function: 'i2c.scl' },
    )
    nextPin += 2
  }
  if (usbData) {
    firmwarePins.push(
      { pin: String(nextPin), net: 'USB_DM', function: 'usb.dm' },
      { pin: String(nextPin + 1), net: 'USB_DP', function: 'usb.dp' },
    )
    nextPin += 2
  }
  const usbHid = hasAny(text, ['hid', 'human interface', 'keyboard', 'mouse', '键盘', '鼠标'])
  const usbConfig: DesignSpecUsb | null = usbData
    ? {
        class: usbHid ? 'hid' : 'cdc',
        productName: requirement.name === 'Untitled design' ? 'Hermod USB Sensor' : requirement.name,
      }
    : null
  if (usbConfig !== null) {
    assumptions.push(
      usbConfig.class === 'hid'
        ? `USB device class HID selected from the requirement wording for ${usbConfig.productName}.`
        : `USB device class CDC (virtual COM sensor data) assumed for ${usbConfig.productName}.`,
    )
  }
  const i2cDevices: DesignSpecI2cDevice[] = []
  if (temperature) i2cDevices.push({ blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 })
  if (humidity) i2cDevices.push({ blockId: 'sensor-humidity', kind: 'humidity', address: 0x40 })
  if (pressure) i2cDevices.push({ blockId: 'sensor-pressure', kind: 'pressure', address: 0x76 })
  if (imu) i2cDevices.push({ blockId: 'sensor-imu', kind: 'imu', address: 0x68 })
  if (display) i2cDevices.push({ blockId: 'display', kind: 'display', address: 0x3c })
  if (i2cDevices.length > 0) {
    assumptions.push(
      `I2C addresses are deterministic scaffold defaults (${i2cDevices
        .map((device) => `${device.kind}=0x${device.address.toString(16).padStart(2, '0')}`)
        .join(', ')}); confirm against the selected parts.`,
    )
  }
  const firmware: DesignSpecFirmware = {
    language,
    target,
    entry: firmwareEntry(language),
    mcuBlockId: 'mcu',
    mcuRef: 'U2',
    pins: firmwarePins,
    usb: usbConfig,
    i2cDevices,
    assumptions: [
      'Pin assignments follow the deterministic schematic scaffold MCU U2; bind a concrete MCU selection before production.',
    ],
  }

  const artifacts: DesignSpecArtifactPlan[] = [
    {
      id: 'schematic',
      required: true,
      producer: 'thor',
      status: 'planned',
      note: 'Generated KiCad schematic with ERC evidence.',
    },
    {
      id: 'board',
      required: true,
      producer: 'thor',
      status: 'planned',
      note: 'Generated KiCad PCB with DRC evidence.',
    },
    {
      id: 'step',
      required: true,
      producer: 'magni',
      status: 'planned',
      note: 'Mechanical STEP assembly checked by Magni.',
    },
    {
      id: 'firmware',
      required: true,
      producer: 'brokkr',
      status: 'planned',
      note: 'PlatformIO project built by Brokkr.',
    },
    {
      id: 'bom',
      required: true,
      producer: 'heimdall',
      status: 'planned',
      note: 'BOM aggregated from bound selections and validated by Thor.',
    },
  ]

  const unsupported: { keywords: readonly string[]; field: string; question: string }[] = [
    {
      keywords: ['camera', '摄像头', '摄像'],
      field: 'interfaces.camera',
      question: 'Which camera interface and resolution are required?',
    },
    {
      keywords: ['motor', '电机', '舵机', 'servo'],
      field: 'actuation.motor',
      question: 'Which actuator type, driver and feedback are required?',
    },
    {
      keywords: ['lora', 'lorawan'],
      field: 'interfaces.lora',
      question: 'Which LoRa band, module and antenna are required?',
    },
    {
      keywords: ['cellular', '4g', '5g', 'nb-iot', 'cat1'],
      field: 'interfaces.cellular',
      question: 'Which cellular module, band and SIM strategy are required?',
    },
    {
      keywords: ['ethernet', 'poe', 'rj45'],
      field: 'interfaces.ethernet',
      question: 'Which Ethernet speed, magnetics and PoE class are required?',
    },
    {
      keywords: ['can', 'rs485', 'modbus'],
      field: 'interfaces.industrial',
      question: 'Which industrial bus, transceiver and isolation rating are required?',
    },
    {
      keywords: ['audio', 'speaker', '麦克风', '扬声器'],
      field: 'interfaces.audio',
      question: 'Which audio codec, channel count and acoustic target are required?',
    },
  ]
  for (const entry of unsupported) {
    if (hasAny(text, entry.keywords)) {
      gaps.push({
        field: entry.field,
        question: entry.question,
        reason: `The requirement mentions ${entry.keywords[0]}, which is outside the beta design library.`,
        required: true,
      })
    }
  }

  if (!temperature && !humidity && !pressure && !imu && !display && !usbData && !wantsUart && !wantsSpi) {
    gaps.push({
      field: 'interfaces',
      question: 'Which external interfaces should the product expose?',
      reason: 'No interface keyword was found; only the power input and mechanical boundary are inferred.',
      required: false,
    })
  }
  if (!battery && !usb) {
    gaps.push({
      field: 'power',
      question: 'What is the input power source and voltage?',
      reason: 'No USB, battery or DC voltage was found; 5 V DC is assumed.',
      required: false,
    })
  }

  const complete = gaps.every((gap) => !gap.required)
  return {
    version: DESIGN_SPEC_VERSION,
    requirement,
    summary: {
      blocks: blocks.length,
      interfaces: interfaces.length,
      rails: rails.length,
      gaps: gaps.length,
      complete,
    },
    blocks,
    power: {
      inputVoltageV,
      source,
      rails,
    },
    interfaces,
    mechanical: {
      envelope,
      ...(material === undefined ? {} : { material }),
      mountingHoles: holes,
      ventilation,
      lid,
      assumptions,
    },
    firmware,
    artifacts,
    assumptions,
    gaps,
    complete,
  }
}
