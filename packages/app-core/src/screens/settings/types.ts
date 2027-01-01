import type { DeviceIdentity, LoginMethod } from '../../types'

export interface ServerAccountProfile {
  baseUrl: string
  hostLabel: string
  account?: string
  loginMethod?: LoginMethod
  identity?: DeviceIdentity
  isCurrent: boolean
}

export interface SettingsPickerOption<Value extends string> {
  value: Value
  name: string
  detail?: string
}
