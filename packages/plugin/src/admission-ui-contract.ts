/** Browser-safe view of one local desktop admission request. Never contains a password or bearer token. */
export type RemoteAdmissionStage = 'choose' | 'password' | 'waiting-approval' | 'submitting'

export interface RemoteAdmissionRequestView {
  requestId: string
  targetDeviceId: string
  hostName: string
  stage: RemoteAdmissionStage
  password: boolean
  approval: boolean
  tokenRejected: boolean
  canRemember: boolean
}
