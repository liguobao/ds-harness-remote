export function validateRootPackage(manifest: unknown, exists?: (path: string) => boolean): string[]
export function validatePackageBoundaries(pluginPkg?: unknown, tuiPkg?: unknown, serverPkg?: unknown): string[]
export const ALLOWED_PLUGIN_FS_WRITE_FILES: ReadonlyMap<string, string>
export const ALLOWED_PLUGIN_LISTEN_FILES: ReadonlyMap<string, string>
export const ALLOWED_PLUGIN_CHILD_PROCESS_FILES: ReadonlyMap<string, string>
