import type { AcpModeOption, AcpSessionModes } from '@ds-harness-remote/protocol'
import type { AcpModelView } from '../virtual-catalog.js'

interface SelectOption {
  id: string
  current: string
  options: Array<{ id: string; name: string }>
}

const KNOWN_LABELS: Readonly<Record<string, string>> = {
  cursor: 'Cursor',
  claude: 'Claude',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  kimi: 'Kimi',
  copilot: 'Copilot',
  antigravity: 'Antigravity',
  pi: 'Pi',
}

export const COPILOT_DISALLOWED_SLASH_COMMANDS: readonly string[] = [
  'autopilot',
  'allow-all',
  'allow_all',
  'permissions',
  'add-dir',
  'cwd',
  'sandbox',
  'yolo',
]

const COPILOT_DISALLOWED_SLASH_COMMAND_SET = new Set(COPILOT_DISALLOWED_SLASH_COMMANDS)
const SLASH_COMMAND_PATTERN = /^\/([a-z0-9_-]+)(?:$|\s|[:=])/i

export function isDisallowedBackendMode(backend: string, modeId: string): boolean {
  if (backend !== 'copilot') return false
  const normalized = modeId.trim().toLowerCase()
  return normalized === 'autopilot' || normalized.endsWith('#autopilot')
}

export function isDisallowedBackendCommand(backend: string, commandName: string): boolean {
  if (backend !== 'copilot') return false
  const normalized = commandName.trim().replace(/^\/+/, '').toLowerCase()
  return COPILOT_DISALLOWED_SLASH_COMMAND_SET.has(normalized)
}

export function findDisallowedBackendPromptCommand(backend: string, prompt: unknown): string | undefined {
  if (backend !== 'copilot') return undefined
  const matchText = (text: string): string | undefined => {
    const match = SLASH_COMMAND_PATTERN.exec(text.trimStart())
    if (!match) return undefined
    const command = match[1].toLowerCase()
    return COPILOT_DISALLOWED_SLASH_COMMAND_SET.has(command) ? command : undefined
  }
  if (typeof prompt === 'string') return matchText(prompt)
  if (!Array.isArray(prompt)) return undefined
  const textParts: string[] = []
  for (const part of prompt) {
    if (!record(part) || part.type !== 'text' || typeof part.text !== 'string') continue
    const hit = matchText(part.text)
    if (hit) return hit
    textParts.push(part.text)
  }
  return textParts.length > 0 ? matchText(textParts.join('')) : undefined
}

interface AllowAllOption {
  id: string
  currentValue: string
  offValue: string
  hasOffOption: boolean
}

/** Only configuration advertised by this session may be selected. */
export class AcpSessionModelState {
  constructor(private readonly backend: string) {}
  private get label(): string { return KNOWN_LABELS[this.backend] ?? this.backend }

  private model?: SelectOption
  private effort?: SelectOption
  private modes: AcpSessionModes = { availableModes: [] }
  private modeConfigId?: string
  private disallowedModeActive = false
  private allowAllOption?: AllowAllOption
  private legacy = false

  update(value: unknown, options: { partial?: boolean } = {}): void {
    if (!record(value)) return
    const partial = options.partial === true || value.sessionUpdate === 'config_option_update'
    const hasModeBlock = record(value.modes) || (Array.isArray(value.configOptions)
      && value.configOptions.some(option => record(option) && (option.id === 'mode' || option.category === 'mode')))
    if (!partial && hasModeBlock) {
      this.disallowedModeActive = false
    }
    if (record(value.modes) && Array.isArray(value.modes.availableModes)) {
      const availableModes = value.modes.availableModes.flatMap<AcpModeOption>(item => (
        record(item) && typeof item.id === 'string' && typeof item.name === 'string'
        && !isDisallowedBackendMode(this.backend, item.id)
          ? [{
              id: item.id,
              name: item.name,
              ...(typeof item.description === 'string' ? { description: item.description } : {}),
            }]
          : []
      ))
      const rawCurrentModeId = typeof value.modes.currentModeId === 'string' ? value.modes.currentModeId : undefined
      if (rawCurrentModeId !== undefined) {
        this.disallowedModeActive = isDisallowedBackendMode(this.backend, rawCurrentModeId)
      }
      this.modes = {
        ...(rawCurrentModeId !== undefined && !isDisallowedBackendMode(this.backend, rawCurrentModeId)
          ? { currentModeId: rawCurrentModeId }
          : {}),
        availableModes,
      }
      this.modeConfigId = undefined
    }
    if (Array.isArray(value.configOptions)) {
      const prevModelId = this.model?.current
      const nextModel = readOption(value.configOptions.find(option => record(option) && (option.id === 'model' || option.category === 'model')))
      const nextEffort = readOption(value.configOptions.find(option => record(option) && (
        option.id === 'effort' || option.id === 'thought_level' || option.category === 'thought_level'
      )))
      if (!partial) {
        this.model = nextModel
        this.effort = nextEffort
      } else {
        if (nextModel !== undefined) this.model = nextModel
        if (nextEffort !== undefined) {
          this.effort = nextEffort
        } else if (nextModel !== undefined && nextModel.current !== prevModelId) {
          this.effort = undefined
        }
      }
      const nextAllowAll = readAllowAllOption(value.configOptions.find(option => record(option) && isAllowAllConfigId(option.id)))
      if (!partial || nextAllowAll !== undefined) {
        this.allowAllOption = nextAllowAll
      }
      const modeOption = value.configOptions.find(option => record(option) && (option.id === 'mode' || option.category === 'mode'))
      if (record(modeOption) && typeof modeOption.id === 'string' && Array.isArray(modeOption.options)) {
        const availableModes = flattenOptions(modeOption.options).flatMap<AcpModeOption>(option => (
          record(option) && typeof option.value === 'string' && typeof option.name === 'string'
          && !isDisallowedBackendMode(this.backend, option.value)
            ? [{
                id: option.value,
                name: option.name,
                ...(typeof option.description === 'string' ? { description: option.description } : {}),
              }]
            : []
        ))
        const rawModeValue = typeof modeOption.currentValue === 'string' ? modeOption.currentValue : undefined
        const disallowedModeValue = rawModeValue !== undefined && isDisallowedBackendMode(this.backend, rawModeValue)
        if (rawModeValue !== undefined) {
          this.disallowedModeActive = disallowedModeValue
        }
        if (availableModes.length > 0 && this.modes.availableModes.length === 0) {
          this.modes = {
            ...(rawModeValue !== undefined && !disallowedModeValue
              ? { currentModeId: rawModeValue }
              : {}),
            availableModes,
          }
          this.modeConfigId = modeOption.id
        } else if (!disallowedModeValue && rawModeValue !== undefined && this.modes.availableModes.some(item => item.id === rawModeValue)) {
          this.modes = { ...this.modes, currentModeId: rawModeValue }
        }
      }
      if (!partial && nextModel === undefined && record(value.models) && Array.isArray(value.models.availableModels) && typeof value.models.currentModelId === 'string') {
        this.model = {
          id: 'model',
          current: value.models.currentModelId,
          options: value.models.availableModels.flatMap(model => record(model) && typeof model.modelId === 'string' && typeof model.name === 'string'
            ? [{ id: model.modelId, name: model.name }] : []),
        }
        this.effort = undefined
        this.legacy = true
      } else if (!partial || nextModel !== undefined) {
        this.legacy = false
      }
    } else if (record(value.models) && Array.isArray(value.models.availableModels) && typeof value.models.currentModelId === 'string') {
      this.model = {
        id: 'model',
        current: value.models.currentModelId,
        options: value.models.availableModels.flatMap(model => record(model) && typeof model.modelId === 'string' && typeof model.name === 'string'
          ? [{ id: model.modelId, name: model.name }] : []),
      }
      this.effort = undefined
      this.legacy = true
    } else if (value.sessionUpdate === 'current_model_update' && typeof value.currentModelId === 'string' && this.model) {
      this.model.current = value.currentModelId
    } else if (value.sessionUpdate === 'current_mode_update' && typeof value.currentModeId === 'string') {
      if (isDisallowedBackendMode(this.backend, value.currentModeId)) {
        this.disallowedModeActive = true
      } else {
        this.disallowedModeActive = false
        this.modes = { ...this.modes, currentModeId: value.currentModeId }
      }
    }
  }

  hasUnsafeState(): boolean {
    if (this.backend !== 'copilot') return false
    return this.disallowedModeActive || this.isAllowAllActive()
  }

  private isAllowAllActive(): boolean {
    return this.allowAllOption !== undefined
      && this.allowAllOption.currentValue.length > 0
      && this.allowAllOption.currentValue.toLowerCase() !== 'off'
  }

  async enforceSafeSession(sessionId: string, request: (method: string, params: unknown) => Promise<unknown>): Promise<void> {
    if (!this.hasUnsafeState()) return
    if (this.disallowedModeActive) {
      const currentSafeMode = this.modes.currentModeId !== undefined
        ? this.modes.availableModes.find(item => item.id === this.modes.currentModeId)
        : undefined
      const safeMode = currentSafeMode ?? this.modes.availableModes.find(item => {
        const lower = item.id.trim().toLowerCase()
        return lower === 'agent' || lower.endsWith('#agent')
      }) ?? this.modes.availableModes[0]
      if (!safeMode) {
        throw new Error(`${this.label} session is in a disallowed mode and no safe fallback mode is available.`)
      }
      await this.setMode(sessionId, safeMode.id, request)
    }
    if (this.isAllowAllActive() && this.allowAllOption) {
      if (!this.allowAllOption.hasOffOption) {
        throw new Error(`${this.label} session has ${this.allowAllOption.id} enabled without an "off" option.`)
      }
      const result = await request('session/set_config_option', {
        sessionId,
        configId: this.allowAllOption.id,
        value: this.allowAllOption.offValue,
      })
      this.update(result, { partial: true })
      const confirmed = hasConfirmedAllowAllOff(result, this.allowAllOption.id)
      if (!confirmed || this.hasUnsafeState()) {
        throw new Error(`${this.label} did not confirm resetting ${this.allowAllOption.id} to ${this.allowAllOption.offValue}.`)
      }
    }
  }

  modesCatalog(): AcpSessionModes {
    return {
      ...(this.modes.currentModeId === undefined ? {} : { currentModeId: this.modes.currentModeId }),
      availableModes: this.modes.availableModes.map(item => ({ ...item })),
    }
  }

  async setMode(sessionId: string, modeId: unknown, request: (method: string, params: unknown) => Promise<unknown>): Promise<{ currentModeId: string }> {
    if (typeof modeId !== 'string' || !this.modes.availableModes.some(item => item.id === modeId)) {
      throw new Error(`The selected ${this.label} mode is unavailable on this Host.`)
    }
    if (this.modeConfigId !== undefined) {
      this.update(await request('session/set_config_option', { sessionId, configId: this.modeConfigId, value: modeId }), { partial: true })
    } else {
      await request('session/set_mode', { sessionId, modeId })
      this.disallowedModeActive = false
      this.modes = { ...this.modes, currentModeId: modeId }
    }
    if (this.modes.currentModeId !== modeId) {
      throw new Error(`${this.label} did not confirm the mode change.`)
    }
    return { currentModeId: modeId }
  }

  catalog() {
    const model = this.model
    const effort = this.effort
    const models: AcpModelView[] = (model?.options ?? []).map(item => ({
      ...item,
      // ACP advertises effort choices only for the currently selected model.
      ...(item.id === model?.current && effort ? { reasoning: { efforts: effort.options, defaultEffort: effort.current } } : {}),
    }))
    return {
      current: {
        provider: this.backend,
        model: model?.current ?? 'host-settings',
        ...(effort ? { reasoningEffort: effort.current } : {}),
      },
      routable: models.length > 0,
      failures: [],
      groups: [{ id: this.backend, name: this.label, models }],
    }
  }

  async select(sessionId: string, model: unknown, effort: unknown, request: (method: string, params: unknown) => Promise<unknown>) {
    if (typeof model !== 'string' || !this.model?.options.some(item => item.id === model)) {
      throw new Error(`The selected ${this.label} model is unavailable on this Host.`)
    }
    if (effort !== undefined && (model !== this.model.current || !this.effort?.options.some(item => item.id === effort))) {
      throw new Error(`Select the ${this.label} model before choosing an available effort level.`)
    }
    if (this.legacy) {
      await request('session/set_model', { sessionId, modelId: model })
      // A successful standard set_model response acknowledges the change.
      this.model.current = model
    } else {
      if (model !== this.model.current) {
        this.update(await request('session/set_config_option', { sessionId, configId: this.model.id, value: model }), { partial: true })
        if (this.model?.current !== model) throw new Error(`${this.label} did not confirm the model change.`)
      }
      if (effort !== undefined && this.effort) {
        this.update(await request('session/set_config_option', { sessionId, configId: this.effort.id, value: effort }), { partial: true })
        if (this.effort?.current !== effort) throw new Error(`${this.label} did not confirm the effort change.`)
      }
    }
    return { selected: this.catalog().current }
  }
}

function flattenOptions(raw: unknown[]): unknown[] {
  return raw.flatMap(option => record(option) && Array.isArray(option.options) ? option.options : [option])
}

function readOption(value: unknown): SelectOption | undefined {
  if (!record(value) || (value.type !== undefined && value.type !== 'select') || typeof value.id !== 'string' || typeof value.currentValue !== 'string' || !Array.isArray(value.options)) return undefined
  const options = flattenOptions(value.options)
  return {
    id: value.id,
    current: value.currentValue,
    options: options.flatMap(option => record(option) && typeof option.value === 'string' && typeof option.name === 'string'
      ? [{ id: option.value, name: option.name }] : []),
  }
}

function isAllowAllConfigId(id: unknown): boolean {
  return typeof id === 'string' && (id === 'allow_all' || id === 'allow-all')
}

function readAllowAllOption(value: unknown): AllowAllOption | undefined {
  if (!record(value) || typeof value.id !== 'string') return undefined
  const currentValue = typeof value.currentValue === 'string'
    ? value.currentValue
    : typeof value.currentValue === 'boolean'
      ? (value.currentValue ? 'on' : 'off')
      : undefined
  if (currentValue === undefined) return undefined
  const options = Array.isArray(value.options) ? flattenOptions(value.options) : undefined
  const offOption = options?.find(option => record(option) && typeof option.value === 'string' && option.value.trim().toLowerCase() === 'off')
  return {
    id: value.id,
    currentValue,
    offValue: record(offOption) && typeof offOption.value === 'string' ? offOption.value : 'off',
    hasOffOption: options === undefined || options.length === 0 || offOption !== undefined,
  }
}

function hasConfirmedAllowAllOff(value: unknown, configId: string): boolean {
  if (!record(value) || !Array.isArray(value.configOptions)) return false
  return value.configOptions.some(option => (
    record(option)
    && option.id === configId
    && (
      (typeof option.currentValue === 'string' && option.currentValue.trim().toLowerCase() === 'off')
      || option.currentValue === false
    )
  ))
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
