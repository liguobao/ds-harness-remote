/**
 * Public surface of the cross-device model lending feature.
 *
 * Model sharing is wired into the plugin runtime and uses the shared protocol.
 */
export {
  MODEL_SHARE_CAPABILITY,
  MODEL_SHARE_METHODS,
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
  type ModelShareAttachmentStore,
} from './host.js'

export {
  RemoteModelAdapter,
  type BorrowTransport,
} from './adapter.js'

export {
  BorrowerRuntime,
  MODEL_SHARE_SYNC_RETRY_MS,
  modelShareSyncDue,
  providerIdForHost,
  type BorrowerHostStatus,
  type LlmRegistryLike,
} from './borrower.js'

export { BorrowerCoordinator, type BorrowerCoordinatorOptions, type BorrowClient } from './borrower-coordinator.js'

export {
  describeStore,
  setBorrowModels,
  setBorrowSource,
  setHostEnabled,
  setHostGrant,
  setHostSharedModels,
} from './policy.js'
