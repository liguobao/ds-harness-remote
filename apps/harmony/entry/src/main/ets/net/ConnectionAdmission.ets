import { url } from '@kit.ArkTS';
import { asRecord } from '../protocol/Types';
import { RemoteClientError } from './RemoteClientError';

export const ADMISSION_METHOD_DESCRIBE: string = 'connection.admission.describe';
export const ADMISSION_METHOD_PASSWORD: string = 'connection.admission.password';
export const ADMISSION_METHOD_TOKEN: string = 'connection.admission.token';
export const ADMISSION_METHOD_APPROVAL: string = 'connection.admission.approval';
export const MAX_ADMISSION_PASSWORD_BYTES: number = 1024;
export const MIN_ADMISSION_TOKEN_BYTES: number = 16;
export const MAX_ADMISSION_TOKEN_BYTES: number = 512;
export const MAX_ADMISSION_EPOCH_LENGTH: number = 128;
const ADMISSION_TOKEN_KEY_PREFIX: string = 'dsh-remote:connection-admission:v1:';

export const ADMISSION_PHASE_DESCRIBING: string = 'describing';
export const ADMISSION_PHASE_CHECKING_TOKEN: string = 'checking-token';
export const ADMISSION_PHASE_CHOOSING: string = 'choosing';
export const ADMISSION_PHASE_PASSWORD: string = 'password';
export const ADMISSION_PHASE_VERIFYING_PASSWORD: string = 'verifying-password';
export const ADMISSION_PHASE_APPROVAL_PENDING: string = 'approval-pending';

/** Canonical, non-secret coordinates used to isolate a remembered bearer token. */
export class AdmissionTokenScope {
  origin: string = '';
  hostDeviceId: string = '';
  hostIdentityKey: string = '';
  clientDeviceId: string = '';
  clientIdentityKey: string = '';
  passwordEpoch: string = '';
}

/** Minimal cancellation primitive shared by Core and the admission state machine. */
export interface AdmissionAbortSignal {
  readonly aborted: boolean;
  readonly reason: string;
  onAbort(listener: () => void): () => void;
}

export class AdmissionSignal implements AdmissionAbortSignal {
  aborted: boolean = false;
  reason: string = 'RPC_ABORTED';
  private listeners: (() => void)[] = [];

  onAbort(listener: () => void): () => void {
    if (this.aborted) {
      listener();
      return (): void => undefined;
    }
    this.listeners.push(listener);
    return (): void => {
      const index: number = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  abort(code: string): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = code;
    const pending: (() => void)[] = this.listeners.slice();
    this.listeners = [];
    for (const listener of pending) listener();
  }
}

export class AdmissionAbortController {
  readonly signal: AdmissionSignal = new AdmissionSignal();

  abort(code: string = 'RPC_ABORTED'): void {
    this.signal.abort(code);
  }
}

export interface AdmissionTokenStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, token: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class AdmissionChoiceContext {
  readonly password: boolean = true;
  readonly approval: boolean = true;
  readonly passwordEpoch: string = '';
  readonly tokenRejected: boolean = false;
  readonly signal: AdmissionAbortSignal;
  constructor(signal: AdmissionAbortSignal) { this.signal = signal; }
}

export class AdmissionPasswordContext {
  readonly passwordEpoch: string = '';
  readonly tokenRejected: boolean = false;
  readonly canRemember: boolean = false;
  readonly signal: AdmissionAbortSignal;
  constructor(signal: AdmissionAbortSignal) { this.signal = signal; }
}

export class AdmissionPasswordChoice {
  password: string = '';
  remember: boolean = false;
}

export type AdmissionChoose = (context: AdmissionChoiceContext) => Promise<string | undefined>;
export type AdmissionPasswordProvider = (context: AdmissionPasswordContext) => Promise<AdmissionPasswordChoice | undefined>;
export type AdmissionPhaseListener = (phase: string) => void;

export class RemoteAdmissionHandler {
  choose?: AdmissionChoose;
  password?: AdmissionPasswordProvider;
}

export class AdmissionTarget {
  origin: string = '';
  hostDeviceId: string = '';
  hostIdentityKey: string = '';
  clientDeviceId: string = '';
  clientIdentityKey: string = '';
}

export class RemoteClientAdmissionOptions {
  target: AdmissionTarget = new AdmissionTarget();
  handler?: RemoteAdmissionHandler;
  tokenStore?: AdmissionTokenStore;
  timeoutMs?: number;
  onPhase?: AdmissionPhaseListener;
}

export type AdmissionRpc = (method: string, params: Record<string, Object>, signal: AdmissionAbortSignal) => Promise<Object>;

export class AdmissionRunOptions {
  options: RemoteClientAdmissionOptions = new RemoteClientAdmissionOptions();
  rpc: AdmissionRpc = async (): Promise<Object> => new Object();
  signal: AdmissionAbortController = new AdmissionAbortController();
}

export class AdmissionPolicy {
  required: boolean = false;
  password: boolean = false;
  approval: boolean = false;
  passwordEpoch: string = '';
}

class AdmissionPasswordGrant {
  admitted: boolean = false;
  hasRememberToken: boolean = false;
  rememberToken: string = '';
}

function isVisibleAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code: number = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function validEpoch(value: Object | undefined): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_ADMISSION_EPOCH_LENGTH
    && isVisibleAscii(value);
}

/** UTF-8 byte length with the same replacement semantics as TextEncoder for lone surrogates. */
export function admissionUtf8Length(value: string): number {
  let bytes: number = 0;
  for (let i = 0; i < value.length; i++) {
    const code: number = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const low: number = value.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function isValidAdmissionPassword(value: string): boolean {
  const bytes: number = admissionUtf8Length(value);
  return bytes >= 1 && bytes <= MAX_ADMISSION_PASSWORD_BYTES;
}

export function isValidAdmissionToken(value: Object | undefined): boolean {
  return typeof value === 'string' && value.length >= MIN_ADMISSION_TOKEN_BYTES
    && value.length <= MAX_ADMISSION_TOKEN_BYTES && isVisibleAscii(value);
}

/** Only HTTP(S) origins without credentials, path, query, fragment or port zero are accepted. */
export function canonicalConnectionAdmissionOrigin(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new TypeError('Admission origin must be a non-empty URL origin.');
  }
  if (value.includes('?') || value.includes('#')) {
    throw new TypeError('Admission origin must not contain a path, query or fragment.');
  }
  let parsed: url.URL;
  try {
    parsed = url.URL.parseURL(value);
  } catch (error) {
    throw new TypeError('Admission origin must be a valid URL origin.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError('Admission origin must use HTTP or HTTPS.');
  }
  if (parsed.port === '0') {
    throw new TypeError('Admission origin must not use port zero.');
  }
  // WHATWG href includes userinfo, path, query and fragment; canonical origins end in exactly one slash.
  if (parsed.origin === 'null' || parsed.origin.length === 0 || parsed.href !== parsed.origin + '/') {
    throw new TypeError('Admission origin must not contain credentials, a path, query or fragment.');
  }
  return parsed.origin;
}

/** The same canonical six-field storage key used by the shared client core. */
export function admissionTokenStorageKey(scope: AdmissionTokenScope): string {
  const origin: string = canonicalConnectionAdmissionOrigin(scope.origin);
  const values: string[] = [
    origin, scope.hostDeviceId, scope.clientDeviceId,
    scope.hostIdentityKey, scope.clientIdentityKey, scope.passwordEpoch
  ];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512
      || /[\x00-\x20\x7f]/u.test(value)) {
      throw new TypeError('Invalid admission token scope field.');
    }
  }
  return ADMISSION_TOKEN_KEY_PREFIX + JSON.stringify(values);
}

function reportPhase(options: RemoteClientAdmissionOptions, phase: string): void {
  const listener: AdmissionPhaseListener | undefined = options.onPhase;
  if (listener === undefined) return;
  try {
    listener(phase);
  } catch (error) {
    // UI progress callbacks cannot alter an admission decision.
  }
}

function terminalCode(code: string): boolean {
  return code === 'RPC_TIMEOUT' || code === 'RPC_ABORTED'
    || code === 'TRANSPORT_CLOSED' || code === 'CLIENT_CLOSED';
}

function admissionAborted(signal: AdmissionAbortSignal): RemoteClientError {
  return new RemoteClientError(signal.reason.length > 0 ? signal.reason : 'RPC_ABORTED',
    'Remote connection admission was aborted.');
}

function admissionRequired(): RemoteClientError {
  return new RemoteClientError('ADMISSION_REQUIRED',
    'The Remote Host requires connection admission, but this client cannot provide an enabled method.');
}

function admissionFailed(): RemoteClientError {
  return new RemoteClientError('ADMISSION_FAILED',
    'The Remote Host returned an invalid or unsupported connection admission response.');
}

function admissionRejected(): RemoteClientError {
  return new RemoteClientError('ADMISSION_REJECTED',
    'The Remote Host rejected this connection admission attempt.');
}

function failureFor(error: Object | undefined, signal: AdmissionAbortSignal,
  rejected: boolean): RemoteClientError {
  if (signal.aborted) return admissionAborted(signal);
  const code: string = errorCode(error);
  if (rejected && code === 'ADMISSION_REJECTED') return admissionRejected();
  if (error instanceof RemoteClientError && terminalCode(code)) {
    return new RemoteClientError(code, 'Remote connection admission did not complete.');
  }
  return admissionFailed();
}

function errorCode(error: Object | undefined): string {
  if (typeof error === 'object' && error !== null) {
    const record = asRecord(error);
    const code: Object | undefined = record !== undefined ? record['code'] : undefined;
    if (typeof code === 'string') return code;
  }
  return '';
}

export function parseAdmissionPolicy(value: Object | undefined): AdmissionPolicy | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const keys: string[] = Object.keys(record);
  const required: Object | undefined = record['required'];
  if (required === false) {
    if (keys.length !== 1) return undefined;
    return new AdmissionPolicy();
  }
  if (required !== true) return undefined;
  const password: boolean = record['password'] === true;
  const approval: boolean = record['approval'] === true;
  if (record['password'] !== password || record['approval'] !== approval) return undefined;
  if (!password && !approval) return undefined;
  if (password) {
    if (keys.length !== 4 || !keys.includes('passwordEpoch') || !validEpoch(record['passwordEpoch'])) {
      return undefined;
    }
  } else if (keys.length !== 3 || keys.includes('passwordEpoch')) {
    return undefined;
  }
  for (const key of keys) {
    if (key !== 'required' && key !== 'password' && key !== 'approval' && key !== 'passwordEpoch') {
      return undefined;
    }
  }
  const policy = new AdmissionPolicy();
  policy.required = true;
  policy.password = password;
  policy.approval = approval;
  policy.passwordEpoch = password ? record['passwordEpoch'] as string : '';
  return policy;
}

function parseGrant(value: Object | undefined): boolean {
  const record = asRecord(value);
  return record !== undefined && Object.keys(record).length === 1 && record['admitted'] === true;
}

function parsePasswordGrant(value: Object | undefined): AdmissionPasswordGrant | undefined {
  const record = asRecord(value);
  if (record === undefined || record['admitted'] !== true) return undefined;
  const keys: string[] = Object.keys(record);
  if (keys.length < 1 || keys.length > 2) return undefined;
  const grant = new AdmissionPasswordGrant();
  grant.admitted = true;
  for (const key of keys) {
    if (key === 'admitted') continue;
    if (key !== 'rememberToken') return undefined;
    const token: Object | undefined = record[key];
    if (!isValidAdmissionToken(token)) return undefined;
    grant.hasRememberToken = true;
    grant.rememberToken = token as string;
  }
  return grant;
}

function withSignal<T>(promise: Promise<T>, signal: AdmissionAbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(admissionAborted(signal));
  return new Promise<T>((resolve, reject) => {
    let settled: boolean = false;
    const finish = (value?: T, error?: RemoteClientError): void => {
      if (settled) return;
      settled = true;
      removeAbort();
      if (error !== undefined) reject(error);
      else resolve(value as T);
    };
    const removeAbort: () => void = signal.onAbort((): void => {
      finish(undefined, admissionAborted(signal));
    });
    promise.then((value: T): void => finish(value), (error: Object | undefined): void => {
      if (settled) return;
      settled = true;
      removeAbort();
      reject(error);
    });
  });
}

async function describePolicy(rpc: AdmissionRpc, signal: AdmissionAbortSignal): Promise<AdmissionPolicy> {
  let value: Object;
  try {
    value = await withSignal(rpc(ADMISSION_METHOD_DESCRIBE, {}, signal), signal);
  } catch (error) {
    if (signal.aborted) throw admissionAborted(signal);
    const code: string = errorCode(error as Object | undefined);
    if (code === 'METHOD_NOT_FOUND') return new AdmissionPolicy();
    if (error instanceof RemoteClientError && terminalCode(code)) {
      throw new RemoteClientError(code, 'Remote connection admission did not complete.');
    }
    throw admissionFailed();
  }
  const policy: AdmissionPolicy | undefined = parseAdmissionPolicy(value);
  if (policy === undefined) throw admissionFailed();
  return policy;
}

async function attemptToken(rpc: AdmissionRpc, token: string, signal: AdmissionAbortSignal): Promise<boolean> {
  let value: Object;
  try {
    value = await withSignal(rpc(ADMISSION_METHOD_TOKEN, { 'token': token }, signal), signal);
  } catch (error) {
    if (errorCode(error as Object | undefined) === 'ADMISSION_REJECTED' && !signal.aborted) return false;
    throw failureFor(error as Object | undefined, signal, true);
  }
  if (!parseGrant(value)) throw admissionFailed();
  return true;
}

async function passwordGrant(rpc: AdmissionRpc, params: Record<string, Object>,
  signal: AdmissionAbortSignal): Promise<AdmissionPasswordGrant> {
  let value: Object;
  try {
    value = await withSignal(rpc(ADMISSION_METHOD_PASSWORD, params, signal), signal);
  } catch (error) {
    throw failureFor(error as Object | undefined, signal, true);
  }
  const parsed: AdmissionPasswordGrant | undefined = parsePasswordGrant(value);
  if (parsed === undefined) throw admissionFailed();
  return parsed;
}

async function approvalGrant(rpc: AdmissionRpc, signal: AdmissionAbortSignal): Promise<void> {
  let value: Object;
  try {
    value = await withSignal(rpc(ADMISSION_METHOD_APPROVAL, {}, signal), signal);
  } catch (error) {
    throw failureFor(error as Object | undefined, signal, true);
  }
  if (!parseGrant(value)) throw admissionFailed();
}

async function readToken(store: AdmissionTokenStore, key: string,
  signal: AdmissionAbortSignal): Promise<string | undefined> {
  if (signal.aborted) throw admissionAborted(signal);
  try {
    const value: string | undefined = await withSignal(store.get(key), signal);
    return typeof value === 'string' ? value : undefined;
  } catch (error) {
    if (signal.aborted) throw admissionAborted(signal);
    return undefined;
  }
}

async function persistToken(store: AdmissionTokenStore, key: string, token: string): Promise<void> {
  try {
    await store.set(key, token);
  } catch (error) {
    // The Host already granted this connection; a secure-store failure never falls back to plaintext.
  }
}

async function discardToken(store: AdmissionTokenStore, key: string): Promise<void> {
  try {
    await store.delete(key);
  } catch (error) {
    // An explicitly rejected credential cannot be used by this connection; the next connect retries deletion.
  }
}

async function invokeChoose(handler: RemoteAdmissionHandler, context: AdmissionChoiceContext,
  signal: AdmissionAbortSignal): Promise<string | undefined> {
  const choose: AdmissionChoose | undefined = handler.choose;
  if (choose === undefined) throw admissionRequired();
  try {
    const selected: string | undefined = await withSignal(Promise.resolve().then(() => choose(context)), signal);
    if (signal.aborted) throw admissionAborted(signal);
    return selected;
  } catch (error) {
    if (error instanceof RemoteClientError) throw error;
    if (signal.aborted) throw admissionAborted(signal);
    throw admissionFailed();
  }
}

async function invokePassword(handler: RemoteAdmissionHandler, context: AdmissionPasswordContext,
  signal: AdmissionAbortSignal): Promise<AdmissionPasswordChoice | undefined> {
  const provider: AdmissionPasswordProvider | undefined = handler.password;
  if (provider === undefined) throw admissionRequired();
  try {
    const choice: AdmissionPasswordChoice | undefined =
      await withSignal(Promise.resolve().then(() => provider(context)), signal);
    if (signal.aborted) throw admissionAborted(signal);
    return choice;
  } catch (error) {
    if (error instanceof RemoteClientError) throw error;
    if (signal.aborted) throw admissionAborted(signal);
    throw admissionFailed();
  }
}

function parsePasswordChoice(value: AdmissionPasswordChoice | undefined): AdmissionPasswordChoice | undefined {
  const record = asRecord(value as Object | undefined);
  if (record === undefined) return undefined;
  const password: Object | undefined = record['password'];
  const remember: Object | undefined = record['remember'];
  if (typeof password !== 'string' || typeof remember !== 'boolean') return undefined;
  const choice = new AdmissionPasswordChoice();
  choice.password = password;
  choice.remember = remember;
  return choice;
}

/**
 * Execute one post-Noise admission decision. Only a validated grant resolves; every error is
 * terminal for this attempt and carries only a generic, secret-free description.
 */
export async function runConnectionAdmission(run: AdmissionRunOptions): Promise<void> {
  const options: RemoteClientAdmissionOptions = run.options;
  const rpc: AdmissionRpc = run.rpc;
  const controller: AdmissionAbortController = run.signal;
  if (controller.signal.aborted) throw admissionAborted(controller.signal);
  reportPhase(options, ADMISSION_PHASE_DESCRIBING);
  const policy: AdmissionPolicy = await describePolicy(rpc, controller.signal);
  if (!policy.required) return;

  let tokenRejected: boolean = false;
  let tokenKey: string | undefined = undefined;
  if (policy.password) {
    const store: AdmissionTokenStore | undefined = options.tokenStore;
    if (store !== undefined) {
      try {
        const scope = new AdmissionTokenScope();
        scope.origin = options.target.origin;
        scope.hostDeviceId = options.target.hostDeviceId;
        scope.hostIdentityKey = options.target.hostIdentityKey;
        scope.clientDeviceId = options.target.clientDeviceId;
        scope.clientIdentityKey = options.target.clientIdentityKey;
        scope.passwordEpoch = policy.passwordEpoch;
        tokenKey = admissionTokenStorageKey(scope);
      } catch (error) {
        throw admissionFailed();
      }
      reportPhase(options, ADMISSION_PHASE_CHECKING_TOKEN);
      const stored: string | undefined = await readToken(store, tokenKey, controller.signal);
      const usable: boolean = isValidAdmissionToken(stored);
      if (stored !== undefined && !usable) {
        await discardToken(store, tokenKey);
        if (controller.signal.aborted) throw admissionAborted(controller.signal);
      }
      if (usable && stored !== undefined) {
        reportPhase(options, ADMISSION_PHASE_CHECKING_TOKEN);
        const admitted: boolean = await attemptToken(rpc, stored, controller.signal);
        if (admitted) return;
        await discardToken(store, tokenKey);
        if (controller.signal.aborted) throw admissionAborted(controller.signal);
        tokenRejected = true;
      }
    }
  }

  const handler: RemoteAdmissionHandler | undefined = options.handler;
  if (handler === undefined) throw admissionRequired();
  let method: string = '';
  if (policy.password && !policy.approval) {
    method = 'password';
  } else if (!policy.password && policy.approval) {
    method = 'approval';
  } else {
    if (handler.choose === undefined) throw admissionRequired();
    reportPhase(options, ADMISSION_PHASE_CHOOSING);
    const context = new AdmissionChoiceContext(controller.signal);
    context.passwordEpoch = policy.passwordEpoch;
    context.tokenRejected = tokenRejected;
    const selected: string | undefined = await invokeChoose(handler, context, controller.signal);
    if (selected !== 'password' && selected !== 'approval') throw admissionFailed();
    if (selected === 'password' && handler.password === undefined) throw admissionRequired();
    method = selected;
  }

  if (method === 'password') {
    const canRemember: boolean = policy.password && tokenKey !== undefined && options.tokenStore !== undefined;
    if (handler.password === undefined) throw admissionRequired();
    reportPhase(options, ADMISSION_PHASE_PASSWORD);
    const context = new AdmissionPasswordContext(controller.signal);
    context.passwordEpoch = policy.password ? policy.passwordEpoch : '';
    context.tokenRejected = tokenRejected;
    context.canRemember = canRemember;
    const selected: AdmissionPasswordChoice | undefined =
      await invokePassword(handler, context, controller.signal);
    const choice: AdmissionPasswordChoice | undefined = parsePasswordChoice(selected);
    if (choice === undefined || !isValidAdmissionPassword(choice.password)) throw admissionFailed();
    const remember: boolean = canRemember && choice.remember;
    const params: Record<string, Object> = { 'password': choice.password, 'remember': remember };
    reportPhase(options, ADMISSION_PHASE_VERIFYING_PASSWORD);
    const granted: AdmissionPasswordGrant = await passwordGrant(rpc, params, controller.signal);
    if (remember) {
      if (!granted.hasRememberToken || options.tokenStore === undefined || tokenKey === undefined) {
        throw admissionFailed();
      }
      await persistToken(options.tokenStore, tokenKey, granted.rememberToken);
    } else if (granted.hasRememberToken) {
      throw admissionFailed();
    }
    return;
  }

  reportPhase(options, ADMISSION_PHASE_APPROVAL_PENDING);
  await approvalGrant(rpc, controller.signal);
}
