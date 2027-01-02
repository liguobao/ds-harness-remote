import { ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  candidateBinaryPaths,
  candidateBinaryPathsAsync,
  defaultCheckExecutable,
  defaultCheckExecutableAsync,
  findExistingBinaryAsync,
  installOrConfigureBackend,
  lookupSystemPath,
  lookupSystemPathAsync,
  probeBackendVersion,
} from '../src/acp/backend-installer.js'
import { AntigravityAcpClient } from '../src/acp/adapters/antigravity-process.js'
import { ClaudeAcpClient } from '../src/acp/adapters/claude-process.js'
import { CursorAcpClient } from '../src/acp/adapters/cursor-process.js'
import { HermesAcpClient } from '../src/acp/adapters/hermes-process.js'
import { KimiAcpClient } from '../src/acp/adapters/kimi-process.js'
import { CopilotAcpClient } from '../src/acp/adapters/copilot-process.js'
import { opencodeHasNativeApi } from '../src/acp/adapters/opencode-native-api.js'
import { OpencodeAcpClient } from '../src/acp/adapters/opencode-process.js'
import { SafeLogger } from '../src/logging.js'
import {
  canSignalChild,
  escapeCmdBatchArgument,
  execFileCommand,
  isWindowsExecutablePath,
  lookupWindowsPathExecutableAsync,
  resolveNpmCmdShim,
  resolveNpmCmdShimAsync,
  resolveSpawnTarget,
  resolveSpawnTargetAsync,
  selectWindowsExecutable,
  selectWindowsExecutableAsync,
  spawnCommand,
  spawnCommandAsync,
} from '../src/acp/windows-spawn.js'

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-win-spawn-'))
  tempDirs.push(dir)
  return dir
}

describe('Windows ACP executable filtering and .cmd/.bat spawn safety', () => {
  it('launches the Windows npm Codex binary hidden without a second spawn', async () => {
    const prefix = 'C:\\Program Files\\npm'
    const scope = win32.join(prefix, 'node_modules', '@openai')
    const root = win32.join(scope, 'codex')
    const nested = win32.join(root, 'node_modules', '@openai', 'codex-win32-x64')
    const hoisted = win32.join(scope, 'codex-win32-arm64')
    const args = ['app-server', '-c', 'thread_unload_delay_secs=0']
    await runScenarios([
      { name: 'nested x64', arch: 'x64', dir: nested },
      { name: 'hoisted arm64', arch: 'arm64', dir: hoisted },
      { name: 'bundled vendor', arch: 'x64', dir: root },
      { name: 'missing native binary', arch: 'x64', dir: undefined },
      { name: 'unrelated wrapper', arch: 'x64', dir: nested, other: true },
    ].map(row => ({
      name: row.name,
      run: async () => {
        const relative = `node_modules\\${row.other ? '@other' : '@openai'}\\codex\\bin\\codex.js`
        const script = win32.join(prefix, relative)
        const shim = `"%_prog%" "%dp0%\\${relative}" %*`
        const triple = row.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
        const exe = row.dir && win32.join(row.dir, 'vendor', triple, 'bin', 'codex.exe')
        const hooks = {
          platform: 'win32' as const,
          arch: row.arch as NodeJS.Architecture,
          lookupPath: () => win32.join(prefix, 'codex.cmd'),
          isFile: (file: string) => file === script || file === exe,
          nodeExecPath: 'electron.exe',
          isElectron: true,
        }
        const options = { env: { PATH: prefix } }
        const sync = resolveSpawnTarget('codex', args, options, { ...hooks, readFileSync: () => shim })
        const asyncTarget = await resolveSpawnTargetAsync('codex', args, options, { ...hooks, readFile: async () => shim })
        expect(asyncTarget).toEqual(sync)
        const native = !row.other && exe
        expect(sync).toEqual({
          file: native || 'electron.exe',
          args: native ? args : [script, ...args],
          options: {
            windowsHide: true,
            env: native
              ? { PATH: prefix, CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: root }
              : { PATH: prefix, ELECTRON_RUN_AS_NODE: '1' },
          },
        })
      },
    })))
  })

  it('filters extensionless POSIX shims on win32 and prioritizes .exe over .cmd/.bat/.com', async () => {
    const dir = await makeTempDir()
    const posixShim = join(dir, 'claude-agent-acp')
    const cmdShim = join(dir, 'claude-agent-acp.cmd')
    const batShim = join(dir, 'claude-agent-acp.bat')
    const exeBin = join(dir, 'claude-agent-acp.exe')
    await Promise.all([
      writeFile(posixShim, '#!/bin/sh\n'),
      writeFile(cmdShim, '@echo off\n'),
      writeFile(batShim, '@echo off\n'),
      writeFile(exeBin, 'MZ'),
    ])

    expect(isWindowsExecutablePath(posixShim)).toBe(false)
    expect(isWindowsExecutablePath(join(dir, 'script.ps1'))).toBe(false)
    expect(isWindowsExecutablePath(cmdShim)).toBe(true)
    expect(isWindowsExecutablePath(batShim)).toBe(true)
    expect(isWindowsExecutablePath(exeBin)).toBe(true)
    expect(isWindowsExecutablePath('C:\\Tools\\CLI.COM')).toBe(true)

    expect(defaultCheckExecutable(posixShim, 'win32')).toBe(false)
    expect(defaultCheckExecutable(cmdShim, 'win32')).toBe(true)

    // `where` returns the extensionless POSIX shim before `.cmd`; it must be skipped.
    const check = (candidate: string) => [posixShim, cmdShim, batShim, exeBin].some(
      existing => win32.resolve(existing).toLowerCase() === win32.resolve(candidate).toLowerCase(),
    )
    expect(selectWindowsExecutable([posixShim, cmdShim], check)).toBe(win32.resolve(cmdShim))
    expect(selectWindowsExecutable([posixShim, batShim, cmdShim], check)).toBe(win32.resolve(cmdShim))
    expect(selectWindowsExecutable([posixShim, cmdShim, exeBin], check)).toBe(win32.resolve(exeBin))
    expect(selectWindowsExecutable([posixShim], check)).toBeUndefined()

    const npmCandidates = candidateBinaryPaths('claude', { platform: 'win32', npmPrefix: 'D:\\npm-global' })
    expect(npmCandidates.indexOf('D:\\npm-global\\claude-agent-acp.exe')).toBeLessThan(
      npmCandidates.indexOf('D:\\npm-global\\claude-agent-acp.cmd'),
    )
  })

  it('resolves standard npm/pnpm .cmd shims directly to process.execPath without a shell', async () => {
    const dir = await makeTempDir()
    const entryDir = join(dir, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist')
    await mkdir(entryDir, { recursive: true })
    const entryJs = join(entryDir, 'index.js')
    await writeFile(entryJs, 'console.log("ok")\n')

    const cmdShimV3 = [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js" %*',
    ].join('\r\n')

    const cmdShimV2 = [
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js" %*',
      ') ELSE (',
      '  @SETLOCAL',
      '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      '  node  "%~dp0\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js" %*',
      ')',
    ].join('\r\n')

    await runScenarios([
      {
        name: 'npm cmd-shim v3 resolves directly to node without Electron GUI mode',
        run: () => {
          const cmdPath = win32.join(dir, 'claude-agent-acp.cmd')
          const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows' }
          const resolved = resolveSpawnTarget(cmdPath, ['--help'], { env }, {
            platform: 'win32',
            readFileSync: () => cmdShimV3,
            isFile: candidate => win32.resolve(candidate) === win32.resolve(entryJs),
            nodeExecPath: 'C:\\Program Files\\DeepSeek\\DeepSeek.exe',
            isElectron: true,
          })
          expect(resolved.file).toBe('C:\\Program Files\\DeepSeek\\DeepSeek.exe')
          expect(resolved.args).toEqual([win32.resolve(entryJs), '--help'])
          expect(resolved.options.windowsHide).toBe(true)
          expect(resolved.options.windowsVerbatimArguments).toBeUndefined()
          expect(resolved.options.env?.ELECTRON_RUN_AS_NODE).toBe('1')
        },
      },
      {
        name: 'npm cmd-shim v2 resolves directly to process.execPath',
        run: () => {
          const cmdPath = win32.join(dir, 'claude-agent-acp.cmd')
          const resolved = resolveNpmCmdShim(cmdPath, {
            readFileSync: () => cmdShimV2,
            isFile: candidate => win32.resolve(candidate) === win32.resolve(entryJs),
            nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
            isElectron: false,
          })
          expect(resolved).toEqual({
            file: 'C:\\Program Files\\nodejs\\node.exe',
            argsPrefix: [win32.resolve(entryJs)],
          })
        },
      },
      {
        name: 'custom batch scripts with extra SET variables fall back to cmd.exe',
        run: () => {
          const customCmd = `@echo off\r\nSET MY_TOKEN=secret\r\n"%~dp0\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js" %*\r\n`
          expect(resolveNpmCmdShim(win32.join(dir, 'custom.cmd'), {
            readFileSync: () => customCmd,
            isFile: () => true,
          })).toBeUndefined()
        },
      },
    ])
  })

  it.skipIf(process.platform !== 'win32')('probes --version through a real .cmd shim without EINVAL', async () => {
    const dir = await makeTempDir()
    const shim = join(dir, 'opencode.cmd')
    await writeFile(shim, '@echo off\r\necho opencode v2.7.0\r\n')
    expect(await probeBackendVersion(shim)).toBe('2.7.0')
  })

  it('falls back to cmd.exe /d /s /c with safe escaping and windowsHide: true, and rejects CR/LF/NUL', () => {
    const resolved = resolveSpawnTarget(
      'C:\\Program Files (x86)\\Cursor\\agent.cmd',
      ['acp', '--flag', 'hello & calc | dir > out %TEMP%'],
      {},
      {
        platform: 'win32',
        readFileSync: () => '@echo off\r\n"C:\\Cursor\\agent.exe" %*\r\n',
        isFile: () => false,
        comspec: 'C:\\Windows\\System32\\cmd.exe',
      },
    )

    expect(resolved.file).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(resolved.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(resolved.options.windowsHide).toBe(true)
    expect(resolved.options.windowsVerbatimArguments).toBe(true)
    expect(resolved.args[3]).toContain('"C:\\Program Files (x86)\\Cursor\\agent.cmd"')
    expect(resolved.args[3]).toContain('^^&')
    expect(resolved.args[3]).toContain('^^|')
    expect(resolved.args[3]).toContain('^^>')
    expect(resolved.args[3]).toContain('^^%')

    for (const bad of ['arg\nwhoami', 'arg\rwhoami', 'arg\0whoami']) {
      expect(() => escapeCmdBatchArgument(bad)).toThrow(/CR, LF, or NUL/)
      expect(() => resolveSpawnTarget('C:\\Tools\\agent.cmd', [bad], {}, { platform: 'win32' })).toThrow(/CR, LF, or NUL/)
      expect(() => resolveSpawnTarget(bad, ['acp'], {}, { platform: 'win32' })).toThrow(/CR, LF, or NUL/)
    }
  })

  it('catches synchronous spawn exceptions across ACP process clients without crashing the caller', async () => {
    const syncEinval = Object.assign(new Error('spawn C:\\Users\\secret-user\\bin\\agent.cmd EINVAL'), { code: 'EINVAL' })
    const throwSpawn = () => {
      throw syncEinval
    }
    const warn = vi.fn()
    const logger = new SafeLogger({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }, 'debug')

    const clients = [
      { name: 'cursor', client: new CursorAcpClient('agent.cmd', logger, throwSpawn), code: 'CURSOR_BINARY_UNAVAILABLE' },
      { name: 'claude', client: new ClaudeAcpClient('claude-agent-acp.cmd', logger, throwSpawn), code: 'CLAUDE_BINARY_UNAVAILABLE' },
      { name: 'hermes', client: new HermesAcpClient('hermes.cmd', logger, throwSpawn), code: 'HERMES_BINARY_UNAVAILABLE' },
      { name: 'kimi', client: new KimiAcpClient('kimi.cmd', logger, throwSpawn), code: 'KIMI_BINARY_UNAVAILABLE' },
      { name: 'copilot', client: new CopilotAcpClient('copilot.cmd', logger, throwSpawn), code: 'COPILOT_BINARY_UNAVAILABLE' },
      { name: 'opencode', client: new OpencodeAcpClient('opencode.cmd', logger, throwSpawn), code: 'OPENCODE_BINARY_UNAVAILABLE' },
      { name: 'antigravity', client: new AntigravityAcpClient('agy.cmd', logger, throwSpawn, { sessionWorker: true }), code: 'ANTIGRAVITY_BINARY_UNAVAILABLE' },
    ] as const

    await runScenarios(clients.map(entry => ({
      name: entry.name,
      run: async () => {
        const unavailable = vi.fn()
        entry.client.onUnavailable(unavailable)
        try {
          await expect(entry.client.start()).rejects.toMatchObject({ code: entry.code })
          await expect(entry.client.start()).rejects.toMatchObject({ code: entry.code })
          expect(entry.client.isReady()).toBe(false)
          expect(unavailable).toHaveBeenCalledTimes(2)
          expect(unavailable).toHaveBeenNthCalledWith(1, entry.code)
          expect(unavailable).toHaveBeenNthCalledWith(2, entry.code)
          for (const [message] of warn.mock.calls) {
            expect(String(message)).not.toContain('secret-user')
          }
        } finally {
          await entry.client.close()
        }
      },
    })))
  })

  it('always passes windowsHide: true in installOrConfigureBackend and rejects unsafe args in opencodeHasNativeApi', async () => {
    let installed = false
    const mockExec = vi.fn(async () => {
      installed = true
      return { stdout: 'added 1 package', stderr: '' }
    })
    await installOrConfigureBackend('claude', {
      platform: 'win32',
      npmPrefix: 'D:\\npm-global',
      npmCliPath: 'C:\\node\\npm-cli.js',
      execFileImpl: mockExec,
      checkExecutable: path => installed && path.endsWith('claude-agent-acp.cmd'),
    })
    expect(mockExec).toHaveBeenCalledWith(
      process.execPath,
      ['C:\\node\\npm-cli.js', 'install', '-g', '@agentclientprotocol/claude-agent-acp', '--no-fund', '--no-audit'],
      expect.objectContaining({ windowsHide: true }),
    )

    await expect(
      opencodeHasNativeApi('opencode.cmd', ['acp', 'bad\narg'], undefined, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'OPENCODE_CLI_PROBE_FAILED' })
  })

  it('resolves Windows executables, .cmd shims, spawn targets, and installer scans asynchronously', async () => {
    const dir = await makeTempDir()
    const entryDir = join(dir, 'node_modules', 'async-acp', 'dist')
    await mkdir(entryDir, { recursive: true })
    const entryJs = join(entryDir, 'index.js')
    await writeFile(entryJs, 'console.log(JSON.stringify(process.argv.slice(2)))')

    const posixShim = join(dir, 'agent')
    const cmdShim = join(dir, 'agent.cmd')
    const batShim = join(dir, 'agent.bat')
    const exeBin = join(dir, 'agent.exe')
    await Promise.all([
      writeFile(posixShim, '#!/bin/sh\n'),
      writeFile(cmdShim, '@echo off\n'),
      writeFile(batShim, '@echo off\n'),
      writeFile(exeBin, 'MZ'),
    ])

    const cmdShimV3 = [
      '@ECHO off',
      'SET dp0=%~dp0',
      'SET "_prog=node"',
      'endLocal & "%_prog%" "%dp0%\\node_modules\\async-acp\\dist\\index.js" %*',
    ].join('\r\n')

    await runScenarios([
      {
        name: 'selectWindowsExecutableAsync prioritizes .exe over .cmd and .bat and skips POSIX shims',
        run: async () => {
          const checkAsync = async (candidate: string) => [posixShim, cmdShim, batShim, exeBin].some(
            existing => win32.resolve(existing).toLowerCase() === win32.resolve(candidate).toLowerCase(),
          )
          await expect(selectWindowsExecutableAsync([posixShim, batShim, cmdShim], checkAsync))
            .resolves.toBe(win32.resolve(cmdShim))
          await expect(selectWindowsExecutableAsync([posixShim, cmdShim, exeBin], checkAsync))
            .resolves.toBe(win32.resolve(exeBin))
          await expect(selectWindowsExecutableAsync([posixShim], checkAsync))
            .resolves.toBeUndefined()
        },
      },
      {
        name: 'resolveNpmCmdShimAsync handles v3 shims with Electron env patch and rejects custom SET vars',
        run: async () => {
          const cmdPath = win32.join(dir, 'async-acp.cmd')
          await expect(resolveNpmCmdShimAsync(cmdPath, {
            readFile: async () => cmdShimV3,
            isFile: async candidate => win32.resolve(candidate) === win32.resolve(entryJs),
            nodeExecPath: 'C:\\Program Files\\DeepSeek\\DeepSeek.exe',
            isElectron: true,
          })).resolves.toEqual({
            file: 'C:\\Program Files\\DeepSeek\\DeepSeek.exe',
            argsPrefix: [win32.resolve(entryJs)],
            envPatch: { ELECTRON_RUN_AS_NODE: '1' },
          })

          await expect(resolveNpmCmdShimAsync(cmdPath, {
            readFile: async () => '@echo off\r\nSET CUSTOM_VAR=1\r\n"%~dp0\\node_modules\\async-acp\\dist\\index.js" %*\r\n',
            isFile: async () => true,
          })).resolves.toBeUndefined()
        },
      },
      {
        name: 'resolveSpawnTargetAsync resolves win32 shims, cmd.exe fallbacks, POSIX passthrough, and rejects CR/LF/NUL',
        run: async () => {
          const cmdPath = win32.join(dir, 'async-acp.cmd')
          const resolvedShim = await resolveSpawnTargetAsync('async-acp', ['--flag'], { env: { PATH: 'C:\\bin' } }, {
            platform: 'win32',
            lookupPath: async () => cmdPath,
            readFile: async () => cmdShimV3,
            isFile: async candidate => win32.resolve(candidate) === win32.resolve(entryJs),
            nodeExecPath: 'C:\\node\\node.exe',
            isElectron: false,
          })
          expect(resolvedShim.file).toBe('C:\\node\\node.exe')
          expect(resolvedShim.args).toEqual([win32.resolve(entryJs), '--flag'])

          const fallback = await resolveSpawnTargetAsync('C:\\Tools\\custom.cmd', ['a & b'], {}, {
            platform: 'win32',
            readFile: async () => '@echo off\r\n"C:\\Tools\\real.exe" %*\r\n',
            isFile: async () => false,
            comspec: 'C:\\Windows\\System32\\cmd.exe',
          })
          expect(fallback.file).toBe('C:\\Windows\\System32\\cmd.exe')
          expect(fallback.options.windowsVerbatimArguments).toBe(true)

          const posixTarget = await resolveSpawnTargetAsync('agent', ['acp'], {}, { platform: 'linux' })
          expect(posixTarget.file).toBe('agent')
          expect(posixTarget.args).toEqual(['acp'])
          expect(posixTarget.options.windowsHide).toBe(true)

          await expect(resolveSpawnTargetAsync('bad\ncmd', [], {}, { platform: 'win32' })).rejects.toThrow(/CR, LF, or NUL/)
          await expect(resolveSpawnTargetAsync('agent', ['bad\rcmd'], {}, { platform: 'win32' })).rejects.toThrow(/CR, LF, or NUL/)
        },
      },
      {
        name: 'spawnCommandAsync and execFileCommand support async spawn and AbortSignal cancellation',
        run: async () => {
          const child = await spawnCommandAsync(process.execPath, [entryJs, 'hello-async'])
          const stdout = await new Promise<string>((resolve, reject) => {
            let data = ''
            child.stdout.on('data', chunk => { data += String(chunk) })
            child.on('error', reject)
            child.on('close', code => code === 0 ? resolve(data) : reject(new Error(`exit ${code}`)))
          })
          expect(JSON.parse(stdout.trim())).toEqual(['hello-async'])

          const controller = new AbortController()
          controller.abort(new DOMException('Aborted', 'AbortError'))
          await expect(execFileCommand(process.execPath, [entryJs], { signal: controller.signal })).rejects.toMatchObject({
            name: 'AbortError',
          })
        },
      },
      {
        name: 'defaultCheckExecutableAsync, candidateBinaryPathsAsync, lookupSystemPathAsync, and findExistingBinaryAsync work asynchronously',
        run: async () => {
          await expect(defaultCheckExecutableAsync(posixShim, 'win32')).resolves.toBe(false)
          await expect(defaultCheckExecutableAsync(cmdShim, 'win32')).resolves.toBe(true)
          await expect(defaultCheckExecutableAsync(dir, 'win32')).resolves.toBe(false)

          const candidates = await candidateBinaryPathsAsync('claude', {
            platform: 'win32',
            npmPrefix: 'D:\\npm-global',
          })
          expect(candidates).toContain('D:\\npm-global\\claude-agent-acp.exe')
          expect(candidates).toContain('D:\\npm-global\\claude-agent-acp.cmd')

          const foundFromCandidate = await findExistingBinaryAsync('claude', {
            platform: 'win32',
            npmPrefix: dir,
            checkExecutable: async path => win32.resolve(path).toLowerCase() === win32.resolve(join(dir, 'claude-agent-acp.cmd')).toLowerCase(),
          })
          expect(foundFromCandidate).toBe(win32.resolve(join(dir, 'claude-agent-acp.cmd')))

          const pathResult = await lookupSystemPathAsync('nonexistent-binary-dsh-test-818', process.platform)
          expect(pathResult).toBeUndefined()
        },
      },
      {
        name: 'lookupWindowsPathExecutableAsync, resolveSpawnTargetAsync, and spawnCommandAsync propagate AbortSignal cancellation without falling back to spawn',
        run: async () => {
          const preAborted = new AbortController()
          preAborted.abort(new DOMException('Cancelled', 'AbortError'))
          await expect(lookupWindowsPathExecutableAsync('agent', () => true, preAborted.signal)).rejects.toMatchObject({
            name: 'AbortError',
          })

          const inFlightAbort = new AbortController()
          const lookupPromise = resolveSpawnTargetAsync('agent', ['acp'], {}, {
            platform: 'win32',
            signal: inFlightAbort.signal,
            lookupPath: async () => {
              inFlightAbort.abort(new DOMException('Cancelled during lookup', 'AbortError'))
              return undefined
            },
          })
          await expect(lookupPromise).rejects.toMatchObject({ name: 'AbortError' })

          const nonAbortedFallback = await resolveSpawnTargetAsync('agent', ['acp'], {}, {
            platform: 'win32',
            signal: new AbortController().signal,
            lookupPath: async () => undefined,
          })
          expect(nonAbortedFallback.file).toBe('agent')

          const spawnAbort = new AbortController()
          const spawnPromise = spawnCommandAsync('agent', ['acp'], {}, {
            platform: 'win32',
            signal: spawnAbort.signal,
            lookupPath: async () => {
              spawnAbort.abort(new DOMException('Cancelled before spawn', 'AbortError'))
              return undefined
            },
          })
          await expect(spawnPromise).rejects.toMatchObject({ name: 'AbortError' })
        },
      },
      {
        name: 'ACP process clients abort startup signal and await late-spawned child cleanup on close()',
        run: async () => {
          const makeFakeChild = () => {
            const child = Object.assign(new EventEmitter(), {
              pid: 888888,
              stdin: new PassThrough(),
              stdout: new PassThrough(),
              stderr: new PassThrough(),
              exitCode: null as number | null,
              signalCode: null as NodeJS.Signals | null,
              kill: vi.fn(() => {
                child.exitCode = 0
                child.emit('exit', 0, 'SIGTERM')
                return true
              }),
            })
            return child
          }

          const cases = [
            {
              name: 'cursor',
              closedCode: 'CURSOR_CLOSED',
              create: (spawn: (signal?: AbortSignal) => Promise<never>) =>
                new CursorAcpClient('agent', undefined, (_bin, signal) => spawn(signal)),
            },
            {
              name: 'antigravity',
              closedCode: 'ANTIGRAVITY_CLOSED',
              create: (spawn: (signal?: AbortSignal) => Promise<never>) =>
                new AntigravityAcpClient('agy', undefined, (_bin, _args, _cwd, signal) => spawn(signal), { sessionWorker: true }),
            },
            {
              name: 'opencode',
              closedCode: 'OPENCODE_CLOSED',
              create: (spawn: (signal?: AbortSignal) => Promise<never>) =>
                new OpencodeAcpClient('opencode', undefined, (_bin, signal) => spawn(signal), { nativeApiSupported: false }),
            },
          ] as const

          for (const entry of cases) {
            let observedSignal: AbortSignal | undefined
            let releaseSpawn!: (child: never) => void
            const spawnPromise = new Promise<never>(resolve => { releaseSpawn = resolve })
            const client = entry.create(signal => {
              observedSignal = signal
              return spawnPromise
            })

            const startPromise = client.start()
            await vi.waitFor(() => expect(observedSignal).toBeDefined())
            expect(observedSignal?.aborted).toBe(false)

            let closeSettled = false
            const closePromise = client.close().then(() => { closeSettled = true })
            expect(observedSignal?.aborted).toBe(true)
            await Promise.resolve()
            expect(closeSettled).toBe(false)

            const fakeChild = makeFakeChild()
            releaseSpawn(fakeChild as never)
            await closePromise
            expect(closeSettled).toBe(true)
            await expect(startPromise).rejects.toMatchObject({ code: entry.closedCode })
            expect(fakeChild.kill).toHaveBeenCalledWith('SIGTERM')
          }
        },
      },
    ])
  })

  if (process.platform === 'win32') {
    it('executes real Windows npm .cmd shims and custom .cmd fallback safely end-to-end', async () => {
      const dir = await makeTempDir()
      const pkgDir = join(dir, 'node_modules', 'fake-acp')
      await mkdir(pkgDir, { recursive: true })
      const entryJs = join(pkgDir, 'echo.js')
      await writeFile(entryJs, 'console.log(JSON.stringify(process.argv.slice(2)))')

      const npmShim = join(dir, 'fake-npm.cmd')
      await writeFile(npmShim, [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        'SET "_prog=node"',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-acp\\echo.js" %*',
      ].join('\r\n'))

      const npmRes = await execFileCommand(npmShim, ['--mode', 'a & b', '%TEMP%'], { encoding: 'utf8' })
      expect(JSON.parse(npmRes.stdout.trim())).toEqual(['--mode', 'a & b', '%TEMP%'])

      const fallbackCmd = join(dir, 'fallback.cmd')
      await writeFile(fallbackCmd, `@echo off\r\n"${process.execPath}" "${entryJs}" %*\r\n`)
      const trickyArgs = ['hello world', 'a & echo PWNED', 'c | d', '%TEMP%', 'e"f', 'C:\\dir\\', '^caret', '(paren)', '!PATH!', 'a>b', 'a<b']
      const fallbackRes = await execFileCommand(fallbackCmd, trickyArgs, { encoding: 'utf8' })
      expect(JSON.parse(fallbackRes.stdout.trim())).toEqual(trickyArgs)

      const child = spawnCommand(fallbackCmd, ['stream-ok'])
      const stdout = await new Promise<string>((resolve, reject) => {
        let data = ''
        child.stdout.on('data', chunk => { data += String(chunk) })
        child.on('error', reject)
        child.on('close', code => code === 0 ? resolve(data) : reject(new Error(`exit ${code}`)))
      })
      expect(JSON.parse(stdout.trim())).toEqual(['stream-ok'])

      const whereDir = await makeTempDir()
      const posixBin = join(whereDir, 'dsh-test-shim')
      const cmdBin = join(whereDir, 'dsh-test-shim.cmd')
      const exeBin = join(whereDir, 'dsh-test-shim.exe')
      await Promise.all([
        writeFile(posixBin, '#!/bin/sh\n'),
        writeFile(cmdBin, '@echo off\n'),
      ])
      const prevPath = process.env.PATH
      process.env.PATH = `${whereDir};${prevPath ?? ''}`
      try {
        expect(lookupSystemPath('dsh-test-shim', 'win32')).toBe(win32.resolve(cmdBin))
        await writeFile(exeBin, 'MZ')
        expect(lookupSystemPath('dsh-test-shim', 'win32')).toBe(win32.resolve(exeBin))
      } finally {
        process.env.PATH = prevPath
      }
    })
  }
})

describe('canSignalChild and SIGKILL escalation', () => {
  const makeChildProcessInstance = (overrides: {
    pid?: number
    exitCode?: number | null
    signalCode?: NodeJS.Signals | null
    killed?: boolean
  } = {}): ChildProcessWithoutNullStreams => {
    const child = new ChildProcess()
    Object.defineProperties(child, {
      pid: { value: overrides.pid, writable: true, configurable: true },
      exitCode: { value: overrides.exitCode ?? null, writable: true, configurable: true },
      signalCode: { value: overrides.signalCode ?? null, writable: true, configurable: true },
      killed: { value: overrides.killed ?? false, writable: true, configurable: true },
    })
    return child as unknown as ChildProcessWithoutNullStreams
  }

  it('evaluates undefined, invalid pid, live signaled, and exited child processes', async () => {
    await runScenarios([
      {
        name: 'returns false for undefined',
        run: () => {
          expect(canSignalChild(undefined)).toBe(false)
        },
      },
      {
        name: 'returns false for ChildProcess with missing or non-positive pid',
        run: () => {
          expect(canSignalChild(makeChildProcessInstance({ pid: undefined }))).toBe(false)
          expect(canSignalChild(makeChildProcessInstance({ pid: 0 }))).toBe(false)
          expect(canSignalChild(makeChildProcessInstance({ pid: -42 }))).toBe(false)
        },
      },
      {
        name: 'returns true for live ChildProcess before and after SIGTERM sets killed: true',
        run: () => {
          const child = makeChildProcessInstance({ pid: 12345, killed: false })
          expect(canSignalChild(child)).toBe(true)

          Object.defineProperty(child, 'killed', { value: true, writable: true, configurable: true })
          expect(canSignalChild(child)).toBe(true)
        },
      },
      {
        name: 'returns false for exited ChildProcess with non-null exitCode or signalCode',
        run: () => {
          expect(canSignalChild(makeChildProcessInstance({ pid: 12345, exitCode: 0 }))).toBe(false)
          expect(canSignalChild(makeChildProcessInstance({ pid: 12345, exitCode: 1, killed: true }))).toBe(false)
          expect(canSignalChild(makeChildProcessInstance({ pid: 12345, signalCode: 'SIGTERM', killed: true }))).toBe(false)
          expect(canSignalChild(makeChildProcessInstance({ pid: 12345, signalCode: 'SIGKILL', killed: true }))).toBe(false)
        },
      },
    ])
  })

  it('escalates to SIGKILL when a child traps SIGTERM and stays alive, and skips SIGKILL on clean exit', async () => {
    const makeTrappingChild = (trapSigterm: boolean) => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let buffer = ''
      stdin.on('data', chunk => {
        buffer += String(chunk)
        for (let idx = buffer.indexOf('\n'); idx !== -1; idx = buffer.indexOf('\n')) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (!line) continue
          const message = JSON.parse(line) as { id?: number | string; method?: string }
          if (message.method === 'initialize' && message.id !== undefined) {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })}\n`)
          }
        }
      })

      const child = Object.assign(new EventEmitter(), {
        pid: 424242,
        stdin,
        stdout,
        stderr,
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn((signal?: NodeJS.Signals | number) => {
          // Mirror Node.js ChildProcess.prototype.kill: killed flips true synchronously
          // even when the child traps SIGTERM and stays alive.
          child.killed = true
          if (signal === 'SIGKILL') {
            child.signalCode = 'SIGKILL'
            child.emit('exit', null, 'SIGKILL')
          } else if (!trapSigterm) {
            child.exitCode = 0
            child.emit('exit', 0, null)
          }
          return true
        }),
      })
      return child
    }

    vi.useFakeTimers()
    try {
      await runScenarios([
        {
          name: 'escalates from SIGTERM to SIGKILL after grace timer when child ignores SIGTERM',
          run: async () => {
            const fakeChild = makeTrappingChild(true)
            const client = new CursorAcpClient(
              'agent',
              undefined,
              () => fakeChild as unknown as ChildProcessWithoutNullStreams,
              { authenticationMethod: null },
            )

            await client.start()
            expect(client.isReady()).toBe(true)

            const closePromise = client.close()

            expect(fakeChild.kill).toHaveBeenCalledTimes(1)
            expect(fakeChild.kill).toHaveBeenNthCalledWith(1, 'SIGTERM')
            expect(fakeChild.killed).toBe(true)
            expect(canSignalChild(fakeChild as unknown as ChildProcessWithoutNullStreams)).toBe(true)

            await vi.advanceTimersByTimeAsync(2_000)
            await closePromise

            expect(fakeChild.kill).toHaveBeenCalledTimes(2)
            expect(fakeChild.kill).toHaveBeenNthCalledWith(2, 'SIGKILL')
            expect(canSignalChild(fakeChild as unknown as ChildProcessWithoutNullStreams)).toBe(false)
          },
        },
        {
          name: 'does not send SIGKILL when child exits cleanly on SIGTERM before grace timer expires',
          run: async () => {
            const fakeChild = makeTrappingChild(false)
            const client = new CursorAcpClient(
              'agent',
              undefined,
              () => fakeChild as unknown as ChildProcessWithoutNullStreams,
              { authenticationMethod: null },
            )

            await client.start()
            expect(client.isReady()).toBe(true)

            await client.close()
            await vi.advanceTimersByTimeAsync(2_000)

            expect(fakeChild.kill).toHaveBeenCalledTimes(1)
            expect(fakeChild.kill).toHaveBeenNthCalledWith(1, 'SIGTERM')
            expect(canSignalChild(fakeChild as unknown as ChildProcessWithoutNullStreams)).toBe(false)
          },
        },
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})
