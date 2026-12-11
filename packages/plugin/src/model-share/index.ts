/**
 * Public surface of the cross-device model lending feature.
 *
 * Model sharing is wired into the plugin runtime and uses the shared protocol.
 */
export {
  MODEL_SHARE_ATTACH_MAX_BASE64,
  MODEL_SHARE_ATTACH_MAX_BYTES,
  MODEL_SHARE_ATTACH_MAX_TOTAL_BYTES,
  MODEL_SHARE_CAPABILITY,
  MODEL_SHARE_FAILURE_CODES,
  MODEL_SHARE_FAILURE_LIMITS,
  MODEL_SHARE_METHODS,
  modelShareChunkResponseSchema,
  modelShareCloseResponseSchema,
  modelShareFailureSchema,
  modelShareListResponseSchema,
  modelShareOpenResponseSchema,
  type ModelShareMethod,
  type SharedModel,
} from './protocol.js'

export {
  DEFAULT_STORE,
  ModelShareStoreFile,
  normalizeStore,
  type BorrowSource,
  type BorrowerPolicy,
  type HostLendingPolicy,
  type ModelShareStore,
} from './settings-store.js'

export {
  ModelShareHost,
  allowedRoutes,
  grantAllows,
  parseRouteKey,
  routeKey,
  type LlmLike,
  type LlmModelLike,
} from './host.js'

export {
  RemoteModelAdapter,
  type BorrowTransport,
} from './adapter.js'

export {
  BorrowerRuntime,
  MODEL_SHARE_SYNC_RETRY_MS,
  modelShareSyncDue,
  type BorrowerHostStatus,
  type LlmRegistryLike,
} from './borrower.js'

export { BorrowerCoordinator, type BorrowerCoordinatorOptions, type BorrowClient } from './borrower-coordinator.js'

export {
  describeStore,
  setBorrowSource,
  setHostSharedModels,
  setHostSharingEnabled,
} from './policy.js'
