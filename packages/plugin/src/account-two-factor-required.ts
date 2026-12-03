import { SafeCodedError } from './safe-error.js'

export class AccountTwoFactorRequired extends SafeCodedError<'TWO_FACTOR_REQUIRED'> {
  constructor(readonly challenge: string, readonly serverUrl: string) {
    super('TWO_FACTOR_REQUIRED', 'Two-factor verification is required.')
  }
}
