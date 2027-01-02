// The workbench uses /app/hosts; both URLs share the same device page and guard.
export function deviceRoute(pathname: string, signedOut: boolean) {
  if (pathname !== '/app/hosts' && pathname !== '/app/remote') return pathname
  return signedOut ? '/app/login' : '/app/remote'
}

// A guard must not leave a protected entry behind for Back to visit again.
export function replaceWithLogin(history: Pick<History, 'replaceState'>, setPath: (path: string) => void) {
  history.replaceState({}, '', '/app/login')
  setPath('/app/login')
}
