/** Path syntax of an execution-host root; the Remote Host may run a different platform. */
export type HostPathSyntax = 'posix' | 'win32'

export function hostPathSyntax(root: string): HostPathSyntax {
  return root.startsWith('/') ? 'posix' : 'win32'
}

/** Absolute in either POSIX or Windows syntax, independent of the Host platform. */
export function isAbsoluteHostPath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[/\\]/u.test(path)
}
