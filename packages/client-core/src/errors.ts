export type RemoteClientErrorCode =
  | 'RPC_TIMEOUT'
  | 'RPC_ABORTED'
  | 'TRANSPORT_CLOSED'
  | 'CLIENT_CLOSED'
  | 'ADMISSION_PENDING'
  | 'ADMISSION_REQUIRED'
  | 'ADMISSION_FAILED'
  | 'ADMISSION_REJECTED'

export class RemoteClientError extends Error {
  constructor(
    readonly code: RemoteClientErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'RemoteClientError'
  }
}
