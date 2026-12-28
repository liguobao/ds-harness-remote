const remoteEndpoints = new Map([
  ['session/events', 'session/page'],
  ['models/catalog', 'session/modelCatalog'],
  ['models/initializeDefaultModel', 'session/initializeDefaultModel'],
  ['desktopFiles/canOpen', 'session/canOpenWorkspacePath'],
  ['desktopFiles/applications', 'session/workspacePathApplications'],
])

/** Keep existing Remote peers and virtual targets on the same wire endpoint names. */
export function remoteUnaryEndpoint(endpoint: string): string {
  return remoteEndpoints.get(endpoint) ?? endpoint
}

export const MOVED_UNARY_ENDPOINTS: ReadonlySet<string> = new Set([...remoteEndpoints.keys(), ...remoteEndpoints.values()])
