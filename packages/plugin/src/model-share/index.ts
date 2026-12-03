/**
 * [model-sharing] Public surface of the cross-device model lending feature.
 *
 * Everything in this directory is additive: the upstream plugin keeps working
 * untouched when the feature is disabled, and the only edits outside this
 * folder are the three marked seams listed in DESIGN.md.
 */
export {
  MODEL_SHARE_CAPABILITY,
  MODEL_SHARE_METHODS,
  chunkRequestSchema,
  closeRequestSchema,
  configRequestSchema,
  listRequestSchema,
  openRequestSchema,
  sharedModelSchema,
  type ChunkBatch,
  type ChunkRequest,
  type CloseRequest,
  type LendingPolicyView,
  type ModelShareMethod,
  type OpenRequest,
  type SharedModel,
} from './protocol.js'

export {
  DEFAULT_STORE,
  ModelShareStoreFile,
  normalizeStore,
  type BorrowSource,
  type BorrowerPolicy,
  type HostLendingPolicy,
  type LendingGrant,
  type ModelShareStore,
} from './settings-store.js'

export {
  ModelShareHost,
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
  providerIdForHost,
  type LlmRegistryLike,
} from './borrower.js'

export {
  describeStore,
  setBorrowModels,
  setBorrowSource,
  setHostAllowedDevices,
  setHostEnabled,
  setHostGrant,
  type PolicyCommandResult,
} from './policy.js'
