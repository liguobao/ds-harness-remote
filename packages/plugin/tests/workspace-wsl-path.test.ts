import { describe, expect, it } from 'vitest'
import { wslWorkspacePathAlias } from '../src/workspace-file-policy.js'

const root = '\\\\wsl.localhost\\Ubuntu\\home\\me\\project'

describe('wslWorkspacePathAlias', () => {
  it('maps an in-workspace distro path to the same file on its Windows UNC share', () => {
    expect(wslWorkspacePathAlias('/home/me/project/docs/样张.png', root))
      .toBe('\\\\wsl.localhost\\Ubuntu\\home\\me\\project\\docs\\样张.png')
    expect(wslWorkspacePathAlias('/home/me/project/./docs/样张.png', root))
      .toBe('\\\\wsl.localhost\\Ubuntu\\home\\me\\project\\docs\\样张.png')
    expect(wslWorkspacePathAlias('/home/me/project', root))
      .toBe('\\\\wsl.localhost\\Ubuntu\\home\\me\\project')
  })

  it('supports the legacy wsl$ share and a root with a trailing separator', () => {
    expect(wslWorkspacePathAlias('/home/me/project/docs/样张.png', '\\\\wsl$\\Ubuntu\\home\\me\\project\\'))
      .toBe('\\\\wsl$\\Ubuntu\\home\\me\\project\\docs\\样张.png')
    expect(wslWorkspacePathAlias('/home/me/project/docs/样张.png', '\\\\?\\unc\\wsl.localhost\\Ubuntu\\home\\me\\project'))
      .toBe('\\\\wsl.localhost\\Ubuntu\\home\\me\\project\\docs\\样张.png')
    expect(wslWorkspacePathAlias('/home/me/project/docs/样张.png', '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\project'))
      .toBe('\\\\wsl.localhost\\Ubuntu\\home\\me\\project\\docs\\样张.png')
  })

  it('rejects siblings, parents and paths that only share a prefix', () => {
    expect(wslWorkspacePathAlias('/home/me/project-other/a.png', root)).toBeUndefined()
    expect(wslWorkspacePathAlias('/home/me/project/../outside/a.png', root)).toBeUndefined()
    expect(wslWorkspacePathAlias('/home/me/a.png', root)).toBeUndefined()
    expect(wslWorkspacePathAlias('/home/me/project/..\\outside.png', root)).toBeUndefined()
    expect(wslWorkspacePathAlias('/home/me/project/docs\\a.png', root)).toBeUndefined()
    expect(wslWorkspacePathAlias('/etc/passwd', root)).toBeUndefined()
    expect(wslWorkspacePathAlias('/home/me/project/a\nb.png', root)).toBeUndefined()
  })

  it('does not reinterpret paths for a non-WSL root', () => {
    expect(wslWorkspacePathAlias('/home/me/project/a.png', 'C:\\work\\project')).toBeUndefined()
    expect(wslWorkspacePathAlias('/home/me/project/a.png', '\\\\server\\share\\project')).toBeUndefined()
    expect(wslWorkspacePathAlias('/home/me/project/a.png', '/home/me/project')).toBeUndefined()
  })

  it('leaves relative and already-Windows paths to the existing checks', () => {
    expect(wslWorkspacePathAlias('docs/a.png', root)).toBeUndefined()
    expect(wslWorkspacePathAlias('\\\\wsl.localhost\\Ubuntu\\home\\me\\project\\docs\\a.png', root)).toBeUndefined()
    expect(wslWorkspacePathAlias('//wsl.localhost/Ubuntu/home/me/project/a.png', root)).toBeUndefined()
  })
})
