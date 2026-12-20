import { stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_REMOTE_SERVER_URL, normalizeServerUrl } from './config.js'
import {
  IdentityInvalidError,
  IdentityStore,
  prepareDefaultIdentityDirectory,
  resetDefaultIdentityRoles,
  resolveExistingDefaultIdentityDirectory,
  serverStorageDirectory,
  type HostIdentity,
  type IdentityStoreOptions,
  type RemoteDeviceRole,
} from './identity-store.js'
import {
  HostServerApi,
  ServerApiError,
  type ReauthorizationSnapshot,
  type DeviceAuthorization,
  type OAuthProvider,
  type OAuthProviderInfo,
  type OAuthQrPollResult,
  type OAuthQrSession,
} from './server-api.js'
import { AccountTwoFactorRequired } from './account-two-factor-required.js'
import {
  type AuthorizationReset,
  ServerCredentialStore,
  ServerCredentialsInvalidError,
  type ServerCredentials,
} from './server-credentials.js'
// Policy store and command helpers.
import {
  ModelShareStoreFile,
  describeStore,
  setBorrowSource,
  setHostSharedModels,
  setHostSharingEnabled,
} from './model-share/index.js'

const QR_POLL_INTERVAL_MS = 2_000
const TERMINAL_QR_MARGIN = 4

interface CliWriter {
  isTTY?: boolean
  write(value: string): unknown
}

interface CliHostApi {
  oauthProviders(): Promise<OAuthProviderInfo[]>
  startOAuthQrLogin(provider: OAuthProvider): Promise<OAuthQrSession>
  pollOAuthQrLogin(
    identity: HostIdentity,
    qrId: string,
    recoverIdentity?: (reset: AuthorizationReset) => Promise<HostIdentity>,
  ): Promise<OAuthQrPollResult>
  bindIdentity(identity: HostIdentity): void
  revokeCurrentDevice(): Promise<void>
  authorizeHostWithCode(identity: HostIdentity, code: string): Promise<DeviceAuthorization>
  reauthorizeWithAccount: HostServerApi['reauthorizeWithAccount']
  reauthorizeWithOAuthQr: HostServerApi['reauthorizeWithOAuthQr']
}

export interface RemoteCliDependencies {
  env?: NodeJS.ProcessEnv
  stdout?: CliWriter
  stderr?: CliWriter
  now?: () => number
  wait?: (milliseconds: number) => Promise<void>
  renderQr?: (url: string) => Promise<string>
  prompt?: (question: string, options?: { secret?: boolean }) => Promise<string>
  createIdentityStore?: (options: IdentityStoreOptions) => IdentityStore
  createHostApi?: (serverUrl: string, store: ServerCredentialStore) => CliHostApi
}

interface CliRuntime {
  env: NodeJS.ProcessEnv
  stdout: CliWriter
  stderr: CliWriter
  now: () => number
  wait: (milliseconds: number) => Promise<void>
  renderQr: (url: string) => Promise<string>
  prompt: (question: string, options?: { secret?: boolean }) => Promise<string>
  createIdentityStore: (options: IdentityStoreOptions) => IdentityStore
  createHostApi: (serverUrl: string, store: ServerCredentialStore) => CliHostApi
}

/** Headless account bootstrap. Configuration remains owned by the DSH profile. */
export async function runCli(
  args: readonly string[] = process.argv.slice(2),
  dependencies: RemoteCliDependencies = {},
): Promise<number> {
  const runtime = resolveDependencies(dependencies)
  const [command, ...rest] = args
  try {
    if (command === 'login') return await login(rest, runtime)
    if (command === 'register') return await register(rest, runtime)
    if (command === 'reauthorize') return await reauthorize(rest, runtime)
    if (command === 'status') return await status(rest, runtime)
    if (command === 'logout') return await logout(rest, runtime)
    if (command === 'reset-identity') return await resetIdentity(rest, runtime)
    // dispatch entry for the model-share command group.
    // Lending/borrowing policy surface.
    if (command === 'model-share') return await modelShareCommand(rest, runtime)
    if (command === 'help' || command === '--help' || command === '-h' || command === undefined) {
      write(runtime.stdout, helpText())
      return 0
    }
    throw new CliUsageError(`Unknown command: ${command}`)
  } catch (error) {
    write(runtime.stderr, `${cliErrorMessage(error)}\n`)
    if (error instanceof CliUsageError) write(runtime.stderr, `\n${helpText()}`)
    return error instanceof CliUsageError ? 2 : 1
  }
}

async function register(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length !== 1 || args[0] === undefined || args[0].trim() === '') {
    throw new CliUsageError('Usage: ds-harness-remote register <server-token>')
  }
  const context = await hostContext(runtime)
  await context.api.authorizeHostWithCode(context.identity, args[0])
  write(runtime.stdout, 'Remote Host registration complete. Restart the Harness instance to bring the Remote Host online.\n')
  return 0
}

const REAUTHORIZE_USAGE = 'Usage: ds-harness-remote reauthorize [--email <account> | --qr [provider]]'

async function reauthorize(args: readonly string[], runtime: CliRuntime): Promise<number> {
  const [flag, next] = args
  const qrMode = flag === '--qr' || flag?.startsWith('--qr=') === true
  let value: string | undefined
  if (flag !== undefined) {
    if (flag === '--email' || flag === '--qr') {
      if (args.length > 2 || (flag === '--email' && next === undefined)) throw new CliUsageError(REAUTHORIZE_USAGE)
      value = next?.trim()
    } else if (args.length === 1 && (flag.startsWith('--email=') || flag.startsWith('--qr='))) {
      value = flag.slice(flag.indexOf('=') + 1).trim()
    } else {
      throw new CliUsageError(REAUTHORIZE_USAGE)
    }
    if (value === '' || value?.startsWith('-')) throw new CliUsageError(REAUTHORIZE_USAGE)
  }
  const serverUrl = selectedServer(runtime.env)
  const root = await prepareDefaultIdentityDirectory({ env: runtime.env })
  const directory = serverStorageDirectory(root, serverUrl, 'host')
  const identities = runtime.createIdentityStore({ directory, env: runtime.env, role: 'host' })
  const identity = await identities.loadExisting()
  if (identity === undefined) {
    throw new Error('No existing Host identity was found for this Server. Reauthorize never creates a new identity; run "ds-harness-remote login" or "ds-harness-remote register" to enroll a new Host.')
  }
  const store = new ServerCredentialStore(directory)
  const api = runtime.createHostApi(serverUrl, store)
  api.bindIdentity(identity)
  // One attempt spans all prompts and polls, even if another process signs in meanwhile.
  const snapshot = { generation: await store.authorizationGeneration() }
  if (qrMode) return await reauthorizeWithQr(identity, value, runtime, api, snapshot)
  const email = (value ?? await runtime.prompt('Account email: ')).trim()
  if (email === '') throw new CliUsageError('An account email is required.')
  const password = await runtime.prompt('Account password: ', { secret: true })
  if (password === '') throw new CliUsageError('An account password is required.')
  let authorization: DeviceAuthorization
  try {
    try {
      authorization = await api.reauthorizeWithAccount(identity, email, password, undefined, snapshot)
    } catch (error) {
      if (!(error instanceof AccountTwoFactorRequired)) throw error
      const code = (await runtime.prompt('Two-factor code: ', { secret: true })).trim()
      if (code === '') throw new CliUsageError('A two-factor code is required.')
      authorization = await api.reauthorizeWithAccount(identity, '', '', {
        challenge: error.challenge,
        code,
        serverUrl: error.serverUrl,
      }, snapshot)
    }
  } catch (error) {
    if (error instanceof ServerApiError && error.code === 'REAUTHORIZE_UNSUPPORTED') {
      throw unsupportedReauthorizeError()
    }
    throw error
  }
  write(runtime.stdout, `${authorizedMessage(authorization)} The existing Host identity was kept. Hosts waiting for credentials with automatic reconnect enabled will resume. Otherwise restart Harness.\n`)
  return 0
}

function unsupportedReauthorizeError(): ServerApiError {
  return new ServerApiError(
    'REAUTHORIZE_UNSUPPORTED',
    'This Server does not support reauthorizing an existing Host without new enrollment. No device was enrolled and the local identity was not changed. Upgrade the Server, or use login/register to enroll a new Host.',
    false,
    404,
  )
}

async function reauthorizeWithQr(
  identity: HostIdentity,
  requestedProvider: string | undefined,
  runtime: CliRuntime,
  api: CliHostApi,
  snapshot: ReauthorizationSnapshot,
): Promise<number> {
  const providers = (await api.oauthProviders()).filter(item => item.qrStartUrl != null)
  if (providers.length === 0) {
    throw new ServerApiError('OAUTH_PROVIDER_UNAVAILABLE',
      'This Server does not support QR reauthorization. Use reauthorize --email <account> instead.', false)
  }
  const selected = requestedProvider === undefined
    ? providers.find(item => item.id === 'zhihu') ?? providers[0]
    : providers.find(item => item.id === requestedProvider)
  if (selected === undefined) {
    throw new CliUsageError('OAuth provider unavailable. Run "ds-harness-remote login list" to see available providers.')
  }
  const session = await api.startOAuthQrLogin(selected.id)
  const qr = await runtime.renderQr(session.scanUrl)
  write(runtime.stdout, `Using ${selected.displayName} QR reauthorization. The existing Host identity will be kept.\n`)
  write(runtime.stdout, 'Scan this QR code to reauthorize this Host:\n\n')
  write(runtime.stdout, `${qr.trimEnd()}\n`)
  write(runtime.stdout, `Authorization URL: ${terminalLink(session.scanUrl, runtime.stdout)}\n\nWaiting for authorization...\n`)

  const deadline = runtime.now() + session.expiresIn * 1_000
  while (runtime.now() < deadline) {
    let result: OAuthQrPollResult
    try {
      // A completed poll also rotates credentials. A lost response must not replay that POST.
      result = await api.reauthorizeWithOAuthQr(identity, session.qrId, snapshot)
    } catch (error) {
      if (error instanceof ServerApiError && error.code === 'REAUTHORIZE_UNSUPPORTED') throw unsupportedReauthorizeError()
      throw error
    }
    if (result.status === 'complete') {
      write(runtime.stdout, `${authorizedMessage(result.authorization)} The existing Host identity was kept. Hosts waiting for credentials with automatic reconnect enabled will resume. Otherwise restart Harness.\n`)
      return 0
    }
    if (result.status === 'expired') break
    await runtime.wait(Math.min(QR_POLL_INTERVAL_MS, Math.max(1, deadline - runtime.now())))
  }
  write(runtime.stderr, 'The QR reauthorization expired. Run the reauthorize command again to generate a new code.\n')
  return 1
}

async function login(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length > 1) throw new CliUsageError('Usage: ds-harness-remote login [provider|list]')
  const context = await hostContext(runtime)
  const providers = (await context.api.oauthProviders()).filter(item => item.qrStartUrl != null)
  if (args[0] === 'list') {
    write(runtime.stdout, providers.length === 0 ? 'No QR sign-in providers are available.\n'
      : providers.map(item => `${item.displayName}: ds-harness-remote login ${item.id}\n`).join(''))
    return 0
  }
  const selected = args[0] === undefined
    ? providers.find(item => item.id === 'zhihu') ?? providers[0]
    : providers.find(item => item.id === args[0])
  if (selected === undefined) throw new CliUsageError('OAuth provider unavailable. Run "ds-harness-remote login list" to see available providers.')
  const provider = selected.id
  const session = await context.api.startOAuthQrLogin(provider)
  const qr = await runtime.renderQr(session.scanUrl)
  write(runtime.stdout, `Using ${selected.displayName} QR login. Run "ds-harness-remote login list" for available providers.\n`)
  write(runtime.stdout, 'Scan this QR code to authorize this Host:\n\n')
  write(runtime.stdout, `${qr.trimEnd()}\n`)
  write(runtime.stdout, `Authorization URL: ${terminalLink(session.scanUrl, runtime.stdout)}\n\nWaiting for authorization...\n`)

  const deadline = runtime.now() + session.expiresIn * 1_000
  let identity = context.identity
  while (runtime.now() < deadline) {
    let result: OAuthQrPollResult
    try {
      result = await context.api.pollOAuthQrLogin(identity, session.qrId, async authorizationReset => {
        identity = await context.identities.reset(context.deviceName, { authorizationReset })
        return identity
      })
    } catch (error) {
      if (!(error instanceof ServerApiError) || !error.retryable) throw error
      await runtime.wait(Math.min(QR_POLL_INTERVAL_MS, Math.max(1, deadline - runtime.now())))
      continue
    }
    if (result.status === 'complete') {
      write(runtime.stdout, `${authorizedMessage(result.authorization)} Restart the Harness instance to bring the Remote Host online.\n`)
      return 0
    }
    if (result.status === 'expired') break
    await runtime.wait(Math.min(QR_POLL_INTERVAL_MS, Math.max(1, deadline - runtime.now())))
  }
  write(runtime.stderr, 'The QR login expired. Run the login command again to generate a new code.\n')
  return 1
}

async function status(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length !== 0) throw new CliUsageError('Usage: ds-harness-remote status')
  const serverUrl = selectedServer(runtime.env)
  const root = await resolveExistingDefaultIdentityDirectory({ env: runtime.env })
  const directory = serverStorageDirectory(root, serverUrl, 'host')
  const lines = [
    'Remote Host status',
    `Server: ${serverUrl}`,
    'Host control: not exposed by this CLI (configured in the Harness plugin settings)',
  ]

  // Status is a diagnostic command: read the existing identity without creating,
  // repairing or renaming device.json when the current hostname or
  // DSH_REMOTE_DEVICE_NAME differs from the stored device name.
  const identities = runtime.createIdentityStore({ directory, env: runtime.env, role: 'host' })
  const identity = await identities.loadExisting()
  if (identity === undefined) {
    lines.push('Device: not initialized', 'Authorization: logged out', 'Credential: unavailable')
    write(runtime.stdout, `${lines.join('\n')}\n\nRun "ds-harness-remote login" to authorize this Host.\n`)
    return 0
  }

  const store = new ServerCredentialStore(directory)
  const stored = await store.load(serverUrl, identity.deviceId)
  lines.push(`Device: ${identity.name} (${identity.deviceId})`)
  if (stored === undefined) {
    lines.push('Authorization: logged out', 'Credential: unavailable')
    write(runtime.stdout, `${lines.join('\n')}\n\nRun "ds-harness-remote login" to authorize this Host.\n`)
    return 0
  }

  lines.push(`Authorization: logged in (${authorizationLabel(stored.authorizationMethod)})`)
  if (stored.account !== undefined) lines.push(`Account: ${stored.account}`)
  // Report the locally stored credential only. Refreshing here would rotate
  // the refresh token and rewrite server-credentials.json while a running Host
  // owns that refresh-lock lifecycle; only authenticate() may refresh.
  const now = runtime.now()
  if (stored.refreshTokenExpiresAt <= now) {
    lines.push(`Credential: unavailable (refresh token expired at ${formatInstant(stored.refreshTokenExpiresAt)})`)
    write(runtime.stdout, `${lines.join('\n')}\n`)
    return 1
  }
  if (stored.accessTokenExpiresAt <= now) {
    lines.push(`Credential: refresh due (access token expired at ${formatInstant(stored.accessTokenExpiresAt)}; refresh token valid until ${formatInstant(stored.refreshTokenExpiresAt)})`)
  } else {
    lines.push(`Credential: ready (access token valid until ${formatInstant(stored.accessTokenExpiresAt)})`)
  }
  lines.push('Presence: published while the Harness process is running')
  write(runtime.stdout, `${lines.join('\n')}\n`)
  return 0
}

async function logout(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length !== 0) throw new CliUsageError('Usage: ds-harness-remote logout')
  const serverUrl = selectedServer(runtime.env)
  const deviceName = runtime.env.DSH_REMOTE_DEVICE_NAME ?? hostname()
  let root: string
  try {
    root = await prepareDefaultIdentityDirectory({ env: runtime.env })
  } catch (error) {
    if (error instanceof IdentityInvalidError && error.code === 'IDENTITY_INVALID') {
      await resetDefaultIdentityRoles(['host'], serverUrl, deviceName, {
        env: runtime.env,
        createIdentityStore: runtime.createIdentityStore,
      })
      write(runtime.stdout, 'Remote Host logged out and its local device identity was rotated. Restart the Harness instance.\n')
      return 0
    }
    throw error
  }
  const directory = serverStorageDirectory(root, serverUrl, 'host')
  const [hasDevice, hasKey, hasCredentials] = await Promise.all([
    exists(join(directory, 'device.json')),
    exists(join(directory, 'device.key')),
    exists(join(directory, 'server-credentials.json')),
  ])
  if (!hasDevice && !hasKey && !hasCredentials) {
    const store = new ServerCredentialStore(directory)
    await store.clear()
    await store.clearPairingArtifacts()
    write(runtime.stdout, 'This Host is already logged out.\n')
    return 0
  }

  const identities = runtime.createIdentityStore({ directory, env: runtime.env, role: 'host' })
  let revokeFailure: unknown
  try {
    const identity = await identities.loadOrCreate(deviceName)
    const api = runtime.createHostApi(serverUrl, new ServerCredentialStore(directory))
    api.bindIdentity(identity)
    await api.revokeCurrentDevice()
  } catch (error) {
    revokeFailure = error
  }
  await identities.reset(deviceName, { clearPairingPolicy: true })
  await new ServerCredentialStore(directory).clear()
  if (revokeFailure !== undefined
    && !(revokeFailure instanceof IdentityInvalidError)
    && !(revokeFailure instanceof ServerCredentialsInvalidError)) {
    throw new Error(`Local Host credentials were cleared, but Server revocation failed: ${cliErrorMessage(revokeFailure)}`)
  }
  write(runtime.stdout, 'Remote Host logged out and its local device identity was rotated. Restart the Harness instance.\n')
  return 0
}

async function resetIdentity(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length > 1) {
    throw new CliUsageError('Usage: ds-harness-remote reset-identity [host|client|all]')
  }
  const roleArg = args[0]
  if (roleArg !== undefined && roleArg !== 'host' && roleArg !== 'client' && roleArg !== 'all') {
    throw new CliUsageError('Usage: ds-harness-remote reset-identity [host|client|all]')
  }
  const serverUrl = selectedServer(runtime.env)
  const deviceName = runtime.env.DSH_REMOTE_DEVICE_NAME ?? hostname()
  const roles: RemoteDeviceRole[] = roleArg === 'client' ? ['client'] : roleArg === 'host' ? ['host'] : ['host', 'client']
  await resetDefaultIdentityRoles(roles, serverUrl, deviceName, {
    env: runtime.env,
    createIdentityStore: runtime.createIdentityStore,
  })
  for (const role of roles) {
    write(runtime.stdout, `Remote ${role} identity was reset and a new key pair was created.\n`)
  }
  write(runtime.stdout, 'Restart the Harness instance to use the fresh identity.\n')
  return 0
}

// `model-share` command group implementation.
/** `model-share` command group. */
async function modelShareCommand(args: readonly string[], runtime: CliRuntime): Promise<number> {
  const [action, ...rest] = args
  const root = await prepareDefaultIdentityDirectory({ env: runtime.env })
  const store = new ModelShareStoreFile(root)

  const help = (): number => {
    write(runtime.stdout, [
      'Usage: ds-harness-remote model-share <command>',
      '',
      '  show                              Print the current sharing and borrowing settings.',
      '  share [modelKey...]               Set the shared model list (empty shares none).',
      '  enable <true|false>               Enable or pause sharing the configured models.',
      '  borrow <hostId> [true|false]      Turn borrowing from one Host on or off.',
      '',
      'Who may borrow is not configured here: it follows the host-control switch',
      '(whether this machine may be controlled remotely).',
      '',
    ].join('\n'))
    return 0
  }

  const report = (result: { ok: boolean; message: string }): number => {
    write(result.ok ? runtime.stdout : runtime.stderr, `${result.message}\n`)
    return result.ok ? 0 : 1
  }

  if (action === undefined || action === 'show' || action === 'help') {
    if (action === 'show') {
      write(runtime.stdout, `${describeStore(await store.read())}\n`)
      return 0
    }
    return help()
  }

  if (action === 'share') {
    return report(await setHostSharedModels(store, rest))
  }
  if (action === 'enable') {
    const [enabled] = rest
    if (rest.length !== 1 || (enabled !== 'true' && enabled !== 'false')) {
      throw new CliUsageError('Usage: ds-harness-remote model-share enable <true|false>')
    }
    return report(await setHostSharingEnabled(store, enabled === 'true'))
  }
  if (action === 'borrow') {
    const [hostId, enabledArg, hostName] = rest
    if (hostId === undefined || hostId.trim() === ''
      || (enabledArg !== undefined && enabledArg !== 'true' && enabledArg !== 'false')) {
      throw new CliUsageError('Usage: ds-harness-remote model-share borrow <hostId> [true|false] [hostName]')
    }
    return report(await setBorrowSource(store, hostId, enabledArg !== 'false', hostName))
  }

  throw new CliUsageError(`Unknown model-share command: ${action}`)
}

async function hostContext(runtime: CliRuntime): Promise<{
  api: CliHostApi
  identities: IdentityStore
  identity: HostIdentity
  deviceName: string
}> {
  const serverUrl = selectedServer(runtime.env)
  const root = await prepareDefaultIdentityDirectory({ env: runtime.env })
  const directory = serverStorageDirectory(root, serverUrl, 'host')
  const deviceName = runtime.env.DSH_REMOTE_DEVICE_NAME ?? hostname()
  const identities = runtime.createIdentityStore({ directory, env: runtime.env, role: 'host' })
  const identity = await identities.loadOrCreate(deviceName)
  const api = runtime.createHostApi(serverUrl, new ServerCredentialStore(directory))
  return { api, identities, identity, deviceName }
}

function selectedServer(env: NodeJS.ProcessEnv): string {
  return normalizeServerUrl(env.DSH_REMOTE_SERVER ?? DEFAULT_REMOTE_SERVER_URL)
}

function resolveDependencies(input: RemoteCliDependencies): CliRuntime {
  return {
    env: input.env ?? process.env,
    stdout: input.stdout ?? process.stdout,
    stderr: input.stderr ?? process.stderr,
    now: input.now ?? Date.now,
    wait: input.wait ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))),
    renderQr: input.renderQr ?? renderTerminalQr,
    prompt: input.prompt ?? defaultPrompt,
    createIdentityStore: input.createIdentityStore ?? (options => new IdentityStore(options)),
    createHostApi: input.createHostApi ?? ((serverUrl, store) => new HostServerApi(serverUrl, store)),
  }
}

export async function defaultPrompt(
  question: string,
  options?: { secret?: boolean },
  streams?: { input?: NodeJS.ReadStream; output?: NodeJS.WriteStream },
): Promise<string> {
  const input = streams?.input ?? process.stdin
  const output = streams?.output ?? process.stdout
  if (options?.secret === true && input.isTTY === true) {
    return await readSecretFromTty(question, input, output)
  }
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input, output, terminal: input.isTTY === true && output.isTTY === true })
  try {
    const answer = await rl.question(question)
    if (!input.isTTY || !output.isTTY) output.write('\n')
    return answer
  } finally {
    rl.close()
  }
}

async function readSecretFromTty(question: string, input: NodeJS.ReadStream, output: NodeJS.WriteStream): Promise<string> {
  if (typeof input.setRawMode !== 'function') {
    throw new Error('Hidden input is unavailable because the terminal cannot disable echo.')
  }
  const previousRaw = input.isRaw === true
  output.write(question)
  try {
    input.setRawMode(true)
  } catch {
    throw new Error('Hidden input is unavailable because the terminal cannot disable echo.')
  }
  try {
    input.resume()
    input.setEncoding('utf8')
  } catch (error) {
    try {
      input.setRawMode(previousRaw)
    } catch {}
    throw error
  }
  return await new Promise<string>((resolve, reject) => {
    const characters: string[] = []
    let escape: 'start' | 'sequence' | undefined
    let settled = false
    const restore = (): void => {
      try {
        input.setRawMode(previousRaw)
      } catch {}
      try {
        input.pause()
      } catch {}
    }
    const onProcessExit = (): void => {
      restore()
    }
    const cleanup = (): void => {
      input.off('data', onData)
      input.off('error', onError)
      input.off('end', onEnd)
      input.off('close', onClose)
      process.off('exit', onProcessExit)
    }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      restore()
      output.write('\n')
      if (error === undefined) resolve(characters.join(''))
      else reject(error)
    }
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === '\u0003') {
          finish(new Error('Aborted.'))
          return
        }
        if (char === '\r' || char === '\n') {
          finish()
          return
        }
        // Ignore CSI and SS3 navigation keys, including sequences split over data events.
        if (char === '\u001b') {
          escape = 'start'
          continue
        }
        if (escape === 'start') {
          escape = char === '[' || char === 'O' ? 'sequence' : undefined
          continue
        }
        if (escape === 'sequence') {
          if (char >= '@' && char <= '~') escape = undefined
          continue
        }
        if (char === '\u007f' || char === '\b') {
          if (characters.pop() !== undefined) {
            output.write('\b \b')
          }
          continue
        }
        if (char < ' ') continue
        characters.push(char)
        output.write('*')
      }
    }
    const onError = (error: Error): void => {
      finish(error)
    }
    const onEnd = (): void => {
      finish(new Error('Input ended before the secret was provided.'))
    }
    const onClose = (): void => {
      finish(new Error('Input closed before the secret was provided.'))
    }
    input.on('data', onData)
    input.on('error', onError)
    input.on('end', onEnd)
    input.on('close', onClose)
    process.once('exit', onProcessExit)
  })
}

export async function renderTerminalQr(url: string): Promise<string> {
  // Keep the terminal-only renderer off the Host plugin startup path. Render
  // square modules with an explicit standard four-module quiet zone so phone
  // cameras recognize the code in narrow terminal profiles.
  const { default: QRCode } = await import('qrcode')
  const modules = QRCode.create(url, { errorCorrectionLevel: 'M' }).modules
  const width = modules.size + TERMINAL_QR_MARGIN * 2
  const quietLine = `\u001B[47m${' '.repeat(width * 2)}\u001B[0m`
  const lines = Array.from({ length: TERMINAL_QR_MARGIN }, () => quietLine)

  for (let row = 0; row < modules.size; row += 1) {
    let line = `\u001B[47m${' '.repeat(TERMINAL_QR_MARGIN * 2)}`
    for (let column = 0; column < modules.size; column += 1) {
      line += modules.get(row, column) === 1 ? '\u001B[40m  ' : '\u001B[47m  '
    }
    line += `\u001B[47m${' '.repeat(TERMINAL_QR_MARGIN * 2)}\u001B[0m`
    lines.push(line)
  }
  lines.push(...Array.from({ length: TERMINAL_QR_MARGIN }, () => quietLine))
  return lines.join('\n')
}

function authorizedMessage(authorization: DeviceAuthorization): string {
  return authorization.account === undefined
    ? 'Remote Host login complete.'
    : `Remote Host login complete for ${authorization.account}.`
}

function authorizationLabel(method: ServerCredentials['authorizationMethod']): string {
  if (method === 'host_registration_code') return 'Host registration code'
  if (method === 'owned_device') return 'owned device'
  return 'account'
}

function formatInstant(value: number): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? `invalid timestamp (${value})` : date.toISOString()
}

function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'The Remote command failed.'
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
  return code === undefined ? message : `${message} (${code})`
}

function helpText(): string {
  return [
    'Usage:',
    '  ds-harness-remote login [provider|list]',
    '  ds-harness-remote register <server-token>',
    '  ds-harness-remote reauthorize [--email <account>]',
    '  ds-harness-remote reauthorize --qr [provider]',
    '  ds-harness-remote status',
    '  ds-harness-remote logout',
    '  ds-harness-remote reset-identity [host|client|all]',
    '',
    'login uses an available QR provider (preferring Zhihu). Use login list to see available providers.',
    'reauthorize renews credentials for the existing Host identity only; --email uses password sign-in, --qr uses an OAuth QR provider.',
    `Set DSH_REMOTE_SERVER to select the Server (default ${DEFAULT_REMOTE_SERVER_URL}).`,
    'Host configuration is not exposed by this CLI yet. Restart the Harness instance after login or logout.',
    '',
  ].join('\n')
}

function write(target: CliWriter, value: string): void {
  target.write(value)
}

function terminalLink(url: string, target: CliWriter): string {
  if (target.isTTY !== true) return url
  return `\u001B]8;;${url}\u0007${url}\u001B]8;;\u0007`
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

class CliUsageError extends Error {}
