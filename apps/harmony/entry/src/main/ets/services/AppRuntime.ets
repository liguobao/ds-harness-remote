import { ImageLoad } from '../util/ImageLoad';
import { DshWebLan } from '../net/DshWebLan';
import { DshWebGrant, parseDshWebGrant } from '../net/DshWebGrant';
import { PluginSettingOperation, PluginSettingsForm } from '../net/PluginSettings';
import { BotCatalog, BotCatalogRow, parseBotCatalog } from '../net/BotCatalog';
import { TerminalSession } from '../net/TerminalSession';
import { HostPluginBundle } from '../net/PluginInventory';
import { common, wantAgent } from '@kit.AbilityKit';
import { fileIo } from '@kit.CoreFileKit';
import { url, util } from '@kit.ArkTS';
import { notificationManager } from '@kit.NotificationKit';
import { SecureStore, StoredServerConfig } from './SecureStore';
import {
  ADMISSION_PHASE_APPROVAL_PENDING,
  ADMISSION_PHASE_CHECKING_TOKEN,
  ADMISSION_PHASE_CHOOSING,
  ADMISSION_PHASE_DESCRIBING,
  ADMISSION_PHASE_PASSWORD,
  ADMISSION_PHASE_VERIFYING_PASSWORD,
  AdmissionChoiceContext,
  AdmissionPasswordChoice,
  AdmissionPasswordContext,
  AdmissionTarget,
  AdmissionTokenStore,
  RemoteAdmissionHandler,
  RemoteClientAdmissionOptions,
  canonicalConnectionAdmissionOrigin,
} from '../net/ConnectionAdmission';
import { RemoteServerApi, RemoteApiError, normalizeServerUrl, isGatewayOrigin, websocketUrl, QrLoginSession, QrLoginPoll,
  AccountMembership, OAuthProvider, HostPresence, initClientVersion } from '../net/ServerApi';
import { CloseVerdict, RelayConnectionInfo, RelayTransport, RelayTransportOptions } from '../net/RelayTransport';
import { SecureTransport } from '../net/SecureTransport';
import { TransportUpgrader, TransportUpgraderOptions, TransportUpgradeTelemetry } from '../net/TransportUpgrader';
import { TRANSPORT_UPGRADE_CAPABILITY } from '../protocol/TransportUpgrade';
import { normalizeTransportPreference, TRANSPORT_AUTO, TRANSPORT_RELAY, TransportPlan, transportPlan } from '../net/TransportPreference';
import { RemoteClientCore } from '../net/RemoteClientCore';
import { RemoteClientError } from '../net/RemoteClientError';
import { RemoteGateway, RemoteGatewayError, RemoteHostFeatures, toGatewayError } from '../net/RemoteGateway';
import { HarnessAlphaClient, HarnessClientFrame, HarnessHistoryEntry, HarnessRemoteSession,
  DirectoryEntry, HarnessSchedule, HarnessScheduleDelivery, HarnessSessionEvent, HarnessWorkspace,
  HarnessWorkspaceSnapshot, HistoryPage, PromptImagePart, WorkspaceTextPage, WorkspaceGitStatus, WorkspaceGitDiff,
  HarnessSkill } from '../net/HarnessClient';
import { DeviceIdentity, TokenPair, RemoteHostDevice, AuthorizedPeerDevice, AccountLoginResult } from '../model/Types';
import { asArray, asBool, asNum, asRecord, asStr, jsonStr, jsonNum } from '../protocol/Types';
import { randomId } from '../crypto/Bytes';
import { logInfo, logWarn, logError } from '../util/Log';
import { isVisibleSession } from '../util/SessionVisibility';
import { keepModelSelection } from '../util/ModelSelection';
import { keepQueuedUnlessHostSaysIn } from '../util/QueuedPrompts';
import { ComposerTarget, SessionDraftStore, composePromptWithQuotes } from '../util/ComposerQuotes';
import { setEnglish, resolveEnglish, systemEnglish, english, t } from './I18n';
import { RtcBridge } from './RtcBridge';
import { ConnectAttemptGuard } from './ConnectAttemptGuard';
import { NetworkMonitor, networkTypeLabel } from './NetworkMonitor';
import { NetTrace, TraceSample } from '../util/NetTrace';
import { LinkLog } from './LinkLog';
import { KeepAlive } from './KeepAlive';

// 首屏拉多少条历史：条数越多，主机经中继回放越久（更早的仍可 session/page 翻页）
const INITIAL_HISTORY_COUNT: number = 30;
// 最近看过的会话历史在内存里留几份，切回去可以立刻显示
const HISTORY_CACHE_LIMIT: number = 8;

export const PHASE_BOOT: string = 'boot';
export const PHASE_SETUP: string = 'setup';
export const PHASE_DEVICES: string = 'devices';
export const PHASE_CONNECTING: string = 'connecting';
export const PHASE_CHAT: string = 'chat';

/** Official public Server, used to prefill the setup screen and as the QR-login fallback
 *  so a fresh install never dials a dead placeholder address. */
/** 默认服务器必须与 Android 客户端一致。自建 Server 仍可在登录页手动填写。 */
export const DEFAULT_SERVER_URL: string = 'https://dsh.r2049.cn';
export const DEFAULT_ACCOUNT: string = '';

const MAX_TOOL_DETAIL_CHARS: number = 8000;

/** One rendered question inside a `question` chat card. */
export class ChatQuestion {
  id: string = '';
  question: string = '';
  detail: string = '';
  header: string = '';
  options: string[] = [];
  multiSelect: boolean = false;
  selectedLabels: string[] = [];
}

/** One row in the chat transcript. */
export class ChatItem {
  id: string = '';
  kind: string = ''; // 'user' | 'assistant' | 'tool' | 'approval' | 'question'
  role: string = '';
  text: string = '';
  reasoning: string = '';
  streaming: boolean = false;
  requestRpcId: string = '';
  sessionId: string = '';
  timestamp: number = 0;
  totalTokens: number = -1;
  turnCompleted: boolean = false;
  toolName: string = '';
  toolState: string = ''; // '' | 'running' | 'finished' | 'failed'
  summary: string = '';
  approvalId: string = '';
  approvalOutcome: string = ''; // '' pending | 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
  frameRpcId: string = '';
  reason: string = '';
  questions: ChatQuestion[] = [];
  questionOutcome: string = ''; // '' pending | 'answered' | 'queued' | 'cancelled'
  /** 该消息对应的事件序号，用于「从这里分叉」。 */
  seq: number = 0;
  rev: number = 0;
  /** kind === 'notice' 时的提示级别：'' 普通 | 'warn' 需要用户处理 | 'error' 失败。 */
  noticeKind: string = '';
  /** notice 上的操作按钮要执行的斜杠命令（例如 '/compact'），空表示没有按钮。 */
  actionCommand: string = '';
  /**
   * 这条消息还在主机队列里排队（本轮结束后才发出去）。
   * 排队的消息不出现在会话流里，只列在输入框上方的队列条——否则和已发出的
   * 消息长得一模一样，用户分不清哪条真的送出去了。
   */
  queued: boolean = false;
  queueItemId: string = '';
  /** 用户消息里带的图片（标准 base64）；本地刚发的直接用，历史的按 attachmentId 拉。 */
  images: string[] = [];
  /** 历史图片的附件 id：拿到字节前先占位，下拉时逐张补。 */
  imageAttachmentIds: string[] = [];
  /**
   * 与 `imageAttachmentIds` 一一对应的完整 `ImageAttachmentRef`（JSON 字符串）。
   * 0.2.2+ 的主机 `session/attachment` 必须收到 mediaType/bytes/width/height 并逐项校验，
   * 只给 attachmentId 会被网关判参数不合法；历史记录里本来就存着完整引用，原样回传最稳。
   */
  imageRefs: string[] = [];
  /**
   * 用户消息里带的普通文件（主机只收 png/jpeg/webp/gif，HEIC 之类会落成 file part）。
   * 远端没有读文件字节的接口，所以这里只保留「名称 · 大小」用于展示，至少别把消息吞掉。
   */
  files: string[] = [];
}

/** Only the summary goes into ArkUI state. The original request stays in memory. */
export class FailedPromptRow {
  key: string = '';
  text: string = '';
  imageCount: number = 0;
  error: string = '';
}

interface PromptAttempt {
  harness: HarnessAlphaClient;
  scope: string;
  item: ChatItem;
  images: PromptImagePart[];
  mode: string;
  failure?: FailedPromptRow;
}

/**
 * Application state machine: login -> devices -> connect -> chat.
 * The UI subscribes via `onUiUpdate` and copies the public fields into @State.
 */
// 审批、提问使用互不重叠的正整数区间，避开固定的完成通知 ID。
const NOTICE_RANGE: number = 1000000000;
const APPROVAL_NOTICE_BASE: number = 102000;
const QUESTION_NOTICE_BASE: number = APPROVAL_NOTICE_BASE + NOTICE_RANGE;

function noticeIdFor(base: number, key: string): number {
  let hash: number = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 131 + key.charCodeAt(i)) % NOTICE_RANGE;
  }
  return base + hash;
}

/** commands/execute 的回执是 `{commandId, result:{kind,text}}`，文案在里层。 */
function commandReplyText(result: Record<string, Object> | undefined): string {
  if (result === undefined) {
    return '';
  }
  const inner: Record<string, Object> | undefined = asRecord(result['result']);
  if (inner !== undefined) {
    return jsonStr(inner, 'text', '');
  }
  return jsonStr(result, 'text', '');
}

export class AppRuntime {
  private store: SecureStore = new SecureStore();
  /** 应用沙箱目录（导出诊断文件用）。 */
  private filesDir: string = '';
  /** 通知点击回拉用的自身 ability 身份（从 UIAbilityContext 读取，别硬编码包名）。 */
  private noticeOperations: Map<number, Promise<void>> = new Map<number, Promise<void>>();
  private notifyBundleName: string = '';
  private notifyAbilityName: string = '';
  private config: StoredServerConfig | undefined = undefined;
  private identity: DeviceIdentity | undefined = undefined;
  private credentials: TokenPair | undefined = undefined;
  private core: RemoteClientCore | undefined = undefined;
  private lanWebLease?: DshWebLan;
  private webLeaseCore: RemoteClientCore | undefined = undefined;
  private webGrantOperation: Promise<void> = Promise.resolve();
  private harness: HarnessAlphaClient | undefined = undefined;
  private unsubscribeClose: (() => void) | undefined = undefined;
  /** 预热中的中继通道：还没交给 SecureTransport/Core 就失败时由 teardown 负责关掉，否则会漏一条 socket。 */
  private pendingRelay: RelayTransport | undefined = undefined;
  /** 已交给 Core 的那条中继通道：只为断线时读 closeVerdict（决定要不要继续自动重连）。 */
  private activeRelay: RelayTransport | undefined = undefined;
  /** 系统网络事件（断网/恢复/切网）。 */
  private netMonitor: NetworkMonitor | undefined = undefined;
  /** ArkWeb 里的 WebRTC 桥（LAN 直连用），由页面在 aboutToAppear 时挂进来。 */
  private rtcBridge: RtcBridge | undefined = undefined;
  /** relay-first 认证完成后的 in-band WebRTC 升级（remote.transport.upgrade.v1）。 */
  private upgrader: TransportUpgrader | undefined = undefined;
  /** 退回设备列表时保留连接的那台主机；空表示没有保活连接。 */
  keepAliveDeviceId: string = '';
  /** 这次连接最终用的数据面：'' | 'relay' | 'lan' | 'p2p' | 'turn'。 */
  transportLabel: string = '';
  /** 只缓存当前会话向主机读取的附件。空值代表读取中或已失败，避免重复请求。 */
  private attachmentScope: string = '';
  private attachmentCache: Map<string, string> = new Map<string, string>();
  /** 历史图片补水已排程（历史是异步帧回来的，不能在 openSession 里只跑一次）。 */
  private imageHydrateScheduled: boolean = false;
  /** 断线后的重连退避：逐次放大，最多 MAX_RECONNECT_ATTEMPTS 次后交回用户。 */
  private static readonly RECONNECT_DELAYS_MS: number[] = [1000, 2000, 4000, 8000, 15000, 30000];
  private static readonly MAX_RECONNECT_ATTEMPTS: number = 6;
  /** 在线状态探测预算（毫秒）：超时按「未知」处理，不挡连接。 */
  private static readonly PRESENCE_BUDGET_MS: number = 4000;
  /** session/list 的单次预算：中继下主机实测 9 秒上下，给足 20 秒再用重试兜底。 */
  private static readonly SESSION_LIST_BUDGET_MS: number = 20000;
  /**
   * 链路「算活着」的最大静默：服务端 25 秒一跳心跳，两个周期没消息就当作可疑。
   * 复用连接、回前台体检都用这个阈值——以前只有 90 秒看门狗，用户早就点不动了。
   */
  private static readonly LINK_STALE_MS: number = 45000;
  /** 一次连接（含握手、能力探测、订阅）的总预算：卡住就判超时，别让界面永远停在「正在连接」。 */
  private static readonly CONNECT_DEADLINE_MS: number = 30000;
  private refreshTimer: number = -1;
  private authWrite: Promise<void> = Promise.resolve();
  /** In-flight credential renewal. The Server rotates the refresh token on every call and
   *  invalidates every token of this device when a spent one is presented again, so two
   *  concurrent refreshes would log the user out for good. */
  private authPromise: Promise<RemoteServerApi> | undefined = undefined;
  private connectCancelled: boolean = false;
  /** 每次 connectDevice 的代际；旧异步尝试不得触碰新连接的共享状态。 */
  private readonly connectAttempts: ConnectAttemptGuard = new ConnectAttemptGuard();
  private activeConnectAttempt: number = 0;
  /** QR login state: the scanned URL plus the poll timer that watches it. */
  qrUrl: string = '';
  /** Login providers offered by the Server; empty until loaded. */
  providers: OAuthProvider[] = [];
  private providersRequest: number = 0;
  providerId: string = 'google';
  private loginAttempt: number = 0;
  private qrId: string = '';
  private qrBaseUrl: string = '';
  private qrDeadline: number = 0;
  private qrTimer: number = -1;
  /** 最近一次成功连接的主机，断线自动重连时复用。 */
  private lastDeviceId: string = '';
  /** 会话列表失败后是否已经排过一次自动重试（防抖，别循环）。 */
  private sessionListAutoRetried: boolean = false;
  private archivedSessionsLoaded: boolean = false;
  private archivedSessionsLoading: boolean = false;
  private archivedSessionsLoadedSignature: string = '';
  private sessionCatalogRevision: number = 0;
  private queueRevision: number = 0;
  private queueMutationPending: boolean = false;
  /** 上一次成功拉到的会话列表（按主机记）：抖动时侧栏不要一下清空。 */
  private sessionsSnapshot: HarnessRemoteSession[] = [];
  private sessionsSnapshotHost: string = '';
  /** 在会话页里重连时记下当前会话，连上后直接回到它，不从列表重新挑。 */
  private pendingResumeSessionId: string = '';
  private pendingResumeKey: string = '';
  private hostFeatures: RemoteHostFeatures | undefined = undefined;
  private reconnectAttempt: number = 0;
  private reconnectTimer: number = -1;
  /** 退避耗尽后仍允许「网络恢复/回前台」再试一轮，否则用户只能手点或杀进程。 */
  private reconnectExhausted: boolean = false;
  /** 「等主机重新上线」的起始时刻（0 = 不在等）；此状态下不消耗重连次数，最多等 90 秒。 */
  private offlineWaitSince: number = 0;
  /**
   * 这次的失败是「恢复尝试」触发的：即使 reconnectAttempt 被清零，
   * connectDevice 的 catch 也必须继续按退避排下一次，否则网络刚回来那一下没连上就彻底停了。
   */
  private autoRecovering: boolean = false;
  /** 当前这次连接的看门狗（CONNECT_DEADLINE_MS 到点判超时）。 */
  private connectDeadlineTimer: number = -1;
  /** 系统网络是否掉过（掉过之后要把链路当作可疑，别信「WebSocket 还开着」）。 */
  private awaitingNetwork: boolean = false;
  /** 用户主动断开/退出登录后，本次运行内别再自动连。 */
  autoConnectLastHost: boolean = true;
  private autoConnectSuppressed: boolean = false;
  /** 掉网 8 秒后主动判死的那次定时器。 */
  private netLossTimer: number = -1;
  /**
   * 空闲多久才值得探一次：服务端心跳 25 秒一跳，超过 35 秒没动静
   * 说明至少漏了一拍（正常情况永远探不到，不产生额外流量）。
   */
  private static readonly PROBE_IDLE_MS: number = 35000;
  /** 探测间隔：每 5 秒看一次要不要探，不空转。 */
  private static readonly PROBE_TICK_MS: number = 5000;
  /**
   * 后台的探测门槛。
   *
   * 必须**低于**中继看门狗：`RelayTransport.onLinkTick` 在静默
   * `max(3×心跳, 90s)` 时会自己判死，而它在后台从不暂停。阈值取 90s 的话
   * 探针与判死同时触发，"后台探到了就继续用" 永远没机会发生。
   * 取 50s：比看门狗早约 40 秒拿到证据，也不会比前台的 35s 更频繁。
   */
  private static readonly PROBE_IDLE_BACKGROUND_MS: number = 50000;
  /** 最近一次拉会话列表的失败原因（复用时判定「链路是不是真的死了」用）。 */
  private lastListError: Object | undefined = undefined;
  /** 应用层心跳探测：空闲一段时间就主动要一个回包，把「静默判死」从 45~90 秒压到 20 秒级。 */
  private probeTimer: number = -1;
  private probeInFlight: boolean = false;
  /** 最近一次「测延迟」结果（毫秒）；-1 表示没测过。 */
  latencyMs: number = -1;
  latencyAt: number = 0;
  /** 是否正在测延迟（按钮转圈用）。 */
  latencyTesting: boolean = false;
  /** 精简历史：主机把历史里的工具参数/输出转摘要，省流量、首屏更快。 */
  compactHistory: boolean = false;
  /** 已发送文本里的 Key/Token 默认打码（点气泡可看原文）。 */
  secretMask: boolean = true;
  /** 连接方式：0 自动 / 1 TURN 优先 / 2 仅服务器中继（设置页可切换）。 */
  transportPreference: number = TRANSPORT_AUTO;
  /** 本轮开始时刻/步数：用来看「这一轮跑了多久、走了几步」。 */
  private turnStartedAt: number = 0;
  private turnSteps: number = 0;
  /** 上一轮结束后展示的摘要（步数/耗时/用量），空串表示还没跑完一轮。 */
  lastTurnSummary: string = '';
  /** 稳定性统计（诊断面板 + 落盘日志用）。 */
  private connectCount: number = 0;
  private disconnectCount: number = 0;
  private connectedAt: number = 0;
  private lastDisconnectAt: number = 0;
  private lastRecoveryMs: number = -1;
  /** 错误条上「重试」按钮的文案与要重跑的动作：失败时登记，成功或手动关闭时清掉。 */
  private retryText: string = '';
  private retryAction: (() => void) | undefined = undefined;
  /** Keep prompt state per RPC until confirmed or explicitly discarded. Never persist or replay it. */
  private promptAttempts: Map<string, PromptAttempt> = new Map<string, PromptAttempt>();
  private failureSequence: number = 0;

  phase: string = PHASE_BOOT;
  busy: boolean = false;
  busyAction: string = '';
  errorMsg: string = '';
  /** true = 发送走 steer（插话打断当前轮），false = 排队到本轮之后。 */
  steerMode: boolean = false;
  /** 会话搜索结果；null 表示未在搜索。 */
  searchResults: HarnessRemoteSession[] | undefined = undefined;
  private searchGeneration: number = 0;
  private searchNavigationGeneration: number = 0;
  /** 当前会话的上下文占用百分比（0 表示未知）。 */
  contextPercent: number = 0;
  /** 当前会话的权限预设；空表示未从主机读到。 */
  permissionPreset: string = '';
  /** 主机上可切换的权限预设名（来自 /permission 回执，拿不到用内置三项）。 */
  permissionOptions: string[] = [];
  /** 文件浏览：当前目录路径与条目。 */
  browsePath: string = '';
  browseLoading: boolean = false;
  browseError: string = '';
  private browseRequest: number = 0;
  directoryEntries: DirectoryEntry[] = [];
  /** Host 上的工作区列表。 */
  workspaces: HarnessWorkspace[] = [];
  workspaceGitStatus: WorkspaceGitStatus = new WorkspaceGitStatus();
  workspaceGitScope: string = 'all';
  workspaceGitLoading: boolean = false;
  workspaceGitError: string = '';
  workspaceGitDiffPath: string = '';
  workspaceGitDiff: WorkspaceGitDiff = new WorkspaceGitDiff();
  workspaceGitDiffLoading: boolean = false;
  /** 新建会话时使用的工作区；空表示沿用当前会话的 cwd。 */
  selectedWorkspaceId: string = '';
  /** 可选模型列表（来自主机模型目录）。 */
  modelOptions: ModelOption[] = [];
  /** 当前模型展示名；空表示未知。 */
  currentModelLabel: string = '';
  /** 当前模型完整选择（面板显示与高亮用）。 */
  currentModelProvider: string = '';
  currentModelEffort: string = '';
  /** 上面三个字段是哪个会话选的；换会话后选择作废，避免把 A 的模型带到 B。 */
  currentModelSessionId: string = '';
  modelCatalogLoaded: boolean = false;
  /** 斜杠命令候选（主机清单 + 内置兜底）。 */
  slashCommands: SlashCommand[] = [];
  /** 上面这份候选是按哪个会话拉到的；技能目录随会话变，切会话要重拉。 */
  slashCatalogSessionId: string = '';
  /** 正在拉命令/技能清单：挡住输入框按键造成的并发重复请求。 */
  private slashLoading: boolean = false;
  /** 本次拉取没拿到技能（老插件没有 skills/list）：诊断面板据此解释候选里为什么没技能。 */
  skillsUnavailable: boolean = false;
  /** 模型目录的原始结构，交给 UI 按需解析。 */
  modelCatalogRaw: Record<string, Object> = {};
  /** 自动重连状态文案；空字符串表示没有正在进行的重连。 */
  reconnectStatus: string = '';
  /** true = 断线后正在会话页里等重连（短抖动不把用户踢回设备列表）。 */
  reconnecting: boolean = false;
  /** 最近的链路事件（环形，最多 20 条），诊断面板直接看，不用连电脑抓 hilog。 */
  linkEvents: string[] = [];
  /** 当前会话的定时任务列表（schedule/list）。 */
  schedules: HarnessSchedule[] = [];
  /** 定时任务投递历史（面板打开某条时才拉）。 */
  scheduleHistory: HarnessScheduleDelivery[] = [];
  scheduleHistoryId: string = '';
  schedulesLoading: boolean = false;
  /** 该主机是否导出 `schedule/*`：老插件会回「no active Remote method exports this endpoint」。 */
  schedulesSupported: boolean = true;
  serverUrl: string = '';
  email: string = '';
  devices: RemoteHostDevice[] = [];
  sessions: HarnessRemoteSession[] = [];
  /** True when the session list failed to load; the chat shows a retry entry point. */
  sessionsLoadFailed: boolean = false;
  messages: ChatItem[] = [];
  generating: boolean = false;
  currentSessionId: string = '';
  /** 当前会话是否还有更早的历史可翻（session/page 的 hasMore）。 */
  historyHasMore: boolean = false;
  /** 正在翻更早历史，防连点。 */
  loadingOlderHistory: boolean = false;
  /** 已加载历史里最早的 seq，session/page 的 beforeSeq 用它。 */
  private oldestHistorySeq: number = -1;
  /** 会话历史本地缓存（按最近使用淘汰），用于切换会话时立刻出内容 */
  private historyCache: Map<string, ChatItem[]> = new Map<string, ChatItem[]>();
  private historyOrder: string[] = [];
  /** 最近一次见到的真实工作区路径；新建会话时用它，避免传空 cwd */
  private lastSessionCwd: string = '';
  currentSessionTitle: string = '';
  connectedHostName: string = '';
  connectedDeviceId: string = '';
  /** User-defined display names for host devices, keyed by deviceId. */
  deviceAliases: Record<string, string> = {};
  /** Theme preference: 0 = follow system, 1 = light, 2 = dark. */
  themeMode: number = 0;
  /** 主题着色：0 默认 · 1 深海 · 2 森林 · 3 暖沙 · 4 玫紫 */
  themeTint: number = 0;
  /** 桌宠（鲸娘）开关。 */
  petEnabled: boolean = true;
  /** 桌宠「完成」动作只亮一会儿，记录时刻。 */
  petDoneAt: number = 0;
  /** 会话输入草稿（sessionId -> 文本 / 待发送引用）。 */
  drafts: Record<string, string> = {};
  draftQuotes: Record<string, string[]> = {};
  draftRevision: number = 0;
  private connectedHostIdentity: string = '';
  private composerTarget: ComposerTarget = new ComposerTarget();
  private botTargets: Map<string, BotCatalogRow> = new Map<string, BotCatalogRow>();
  private pendingBotSends: Set<ComposerTarget> = new Set<ComposerTarget>();
  private botCatalog: BotCatalog | undefined = undefined;
  private botCatalogRequest: number = 0;
  private draftStore: SessionDraftStore = new SessionDraftStore();
  /** 本地提示词库。 */
  prompts: string[] = [];
  /** 主机侧的归档 / 置顶集合（workspace/follow baseline 与归档、置顶回执同步）。 */
  archivedSessionIds: string[] = [];
  pinnedSessionIds: string[] = [];
  /** 分栏布局里会话栏的宽度（vp）；0 = 用默认比例。 */
  splitWidth: number = 0;
  /** 会话列表密度：0 自动 / 1 紧凑 / 2 超紧凑。 */
  layoutDensity: number = 0;
  /** 会话抽屉视图偏好，与 Android 端保持一致。 */
  sessionGroupBy: string = 'workspace';
  sessionOrderBy: string = 'updated';
  sessionFilterMode: string = 'hideArchived';
  /** 超宽窗口是否显示右侧「会话详情」栏。 */
  showInspector: boolean = true;
  /** 会话收藏与最近访问（sessionId 列表）。 */
  favoriteSessions: string[] = [];
  recentSessions: string[] = [];
  /** 完成通知开关（默认开），以及 App 是否在后台——只有后台才值得打扰。 */
  /** busy 的起始时间，用于泄漏自愈。 */
  private busySince: number = 0;
  notificationsEnabled: boolean = true;
  appBackground: boolean = false;
  /** 系统网络是否可用（断网时立刻把 UI 变灰，而不是等 socket 自己断）。 */
  networkOnline: boolean = true;
  /** 当前承载名：'Wi-Fi' | '移动数据' | '有线网络' | '无网络' | ''（未知）。 */
  networkType: string = '';
  /** 文件预览：主机上某个文本文件的内容。 */
  filePreviewPath: string = '';
  filePreviewPage: WorkspaceTextPage = new WorkspaceTextPage();
  private filePreviewRequest: number = 0;
  filePreviewError: string = '';
  filePreviewLoading: boolean = false;
  /** Language preference: 0 = follow system, 1 = Chinese, 2 = English. */
  languageMode: number = 0;
  /** 文字大小档位：0 小 / 1 标准 / 2 大 / 3 特大（对应 0.9 / 1.0 / 1.15 / 1.3 倍）。 */
  textScaleMode: number = 1;
  /** 设备身份读不出来（安全存储不可用）时置位，解锁回到前台后自动重试。 */
  identityBlocked: boolean = false;
  /** 服务端下发的 ICE 配置（空串表示没有），将来给 RtcBridge.startOffer 用。 */
  iceServersJson: string = '';
  /** 连接过程中的阶段文案（连接页显示，让等待有进度感）。 */
  connectStage: string = '';
  connectStageIndex: number = 0;
  /** Post-Noise admission UI state: checking / choose / password / verifying-password / approval-pending. */
  admissionMode: string = '';
  admissionCanRemember: boolean = false;
  admissionTokenRejected: boolean = false;
  private admissionAttempt: number = -1;
  private admissionEngaged: boolean = false;
  private admissionChoiceResolver: ((method: string) => void) | undefined = undefined;
  private admissionPasswordResolver: ((choice: AdmissionPasswordChoice | undefined) => void) | undefined = undefined;
  /** System dark-mode flag, kept fresh by EntryAbility configuration updates. */
  systemDark: boolean = false;
  /** System orientation flag, kept fresh by EntryAbility configuration updates. */
  systemLandscape: boolean = false;
  onUiUpdate: (() => void) | undefined = undefined;

  notify(): void {
    const callback: (() => void) | undefined = this.onUiUpdate;
    if (callback !== undefined) {
      callback();
    }
  }

  /** Whether the UI should render the dark palette. */
  isDark(): boolean {
    return this.themeMode === 2 || (this.themeMode === 0 && this.systemDark);
  }

  /** Persist and apply a new theme preference. */
  setPetEnabled(enabled: boolean): void {
    this.petEnabled = enabled;
    this.store.savePet(enabled);
    this.notify();
  }

  /** 桌宠状态：'working' 干活 · 'waiting' 等你确认 · 'done' 刚做完 · 'idle' 待命。 */
  petState(): string {
    if (this.generating) {
      return 'working';
    }
    for (const item of this.messages) {
      if (item.kind === 'approval' && item.approvalOutcome.length === 0) {
        return 'waiting';
      }
      if (item.kind === 'question' && item.questionOutcome.length === 0) {
        return 'waiting';
      }
    }
    if (this.petDoneAt > 0 && Date.now() - this.petDoneAt < 4000) {
      return 'done';
    }
    return 'idle';
  }

  setThemeTint(tint: number): void {
    this.themeTint = tint;
    this.store.saveThemeTint(tint);
    this.notify();
  }

  setAutoConnectLastHost(value: boolean): void {
    this.autoConnectLastHost = value;
    this.store.saveAutoConnectLastHost(value).catch(() => {
      logWarn('save autoConnectLastHost failed');
    });
    this.notify();
  }

  setThemeMode(mode: number): void {
    this.themeMode = mode;
    const saving: Promise<void> = this.store.saveThemeMode(mode);
    saving.catch((error: Error) => {
      logError('save themeMode failed');
    });
    this.notify();
  }

  /** Persist and apply a new language preference (the UI re-renders through notify). */
  setLanguageMode(mode: number): void {
    this.languageMode = mode;
    this.applyLanguage();
    const saving: Promise<void> = this.store.saveLanguageMode(mode);
    saving.catch((error: Error) => {
      logError('save languageMode failed');
    });
    this.notify();
  }

  /** 文字大小倍数。 */
  textScale(): number {
    if (this.textScaleMode === 0) {
      return 0.9;
    }
    if (this.textScaleMode === 2) {
      return 1.15;
    }
    if (this.textScaleMode === 3) {
      return 1.3;
    }
    return 1;
  }

  /** 持久化并应用新的文字大小档位。 */
  setTextScaleMode(mode: number): void {
    this.textScaleMode = mode;
    const saving: Promise<void> = this.store.saveTextScale(mode);
    saving.catch((error: Error) => {
      logError('save textScale failed');
    });
    this.notify();
  }

  /** Push the effective language into the module-level translator. */
  applyLanguage(): void {
    setEnglish(resolveEnglish(this.languageMode, systemEnglish()));
  }

  /** Called by EntryAbility when the system dark mode changes. */
  setSystemDark(dark: boolean): void {
    if (this.systemDark !== dark) {
      this.systemDark = dark;
      this.notify();
    }
  }

  /** Called by EntryAbility when the system orientation changes. */
  setSystemLandscape(landscape: boolean): void {
    if (this.systemLandscape !== landscape) {
      this.systemLandscape = landscape;
      this.notify();
    }
  }

  /** Persisted user-defined display name for a device, or its server name. */
  deviceDisplayName(device: RemoteHostDevice): string {
    const alias: string | undefined = this.deviceAliases[device.deviceId];
    if (alias !== undefined && alias.length > 0) {
      return alias;
    }
    return device.name;
  }

  /** Display name for the currently connected host; alias wins over server name. */
  connectedHostDisplayName(): string {
    const id: string = this.connectedDeviceId;
    if (id.length > 0) {
      const alias: string | undefined = this.deviceAliases[id];
      if (alias !== undefined && alias.length > 0) {
        return alias;
      }
    }
    return this.connectedHostName;
  }

  /** Set (or clear, when empty) the local alias of a device and persist it. */
  setDeviceAlias(deviceId: string, name: string): void {
    const trimmed: string = name.trim();
    const next: Record<string, string> = {};
    for (const key of Object.keys(this.deviceAliases)) {
      if (key !== deviceId) {
        next[key] = this.deviceAliases[key];
      }
    }
    if (trimmed.length > 0) {
      next[deviceId] = trimmed;
    }
    this.deviceAliases = next;
    const saving: Promise<void> = this.store.saveDeviceAliases(next);
    saving.catch((error: Error) => {
      logError('save aliases failed');
    });
    this.notify();
  }

  async bootstrap(context: common.Context): Promise<void> {
    if (this.phase !== PHASE_BOOT) {
      return;
    }
    try {
      this.filesDir = context.filesDir;
    } catch (error) {
      this.filesDir = '';
    }
    try {
      const abilityContext: common.UIAbilityContext = context as common.UIAbilityContext;
      this.notifyBundleName = abilityContext.abilityInfo.bundleName;
      this.notifyAbilityName = abilityContext.abilityInfo.name;
    } catch (error) {
      this.notifyBundleName = '';
      this.notifyAbilityName = '';
    }
    LinkLog.init(context);
    this.startNetworkMonitor();
    this.startLinkProbe();
    try {
      await initClientVersion();
      await this.store.init(context);
      this.config = await this.store.loadConfig();
      this.identity = await this.store.loadOrCreateIdentity();
      this.credentials = await this.store.loadCredentials(this.config);
      this.deviceAliases = this.store.loadDeviceAliases();
      this.themeMode = this.store.loadThemeMode();
      this.autoConnectLastHost = this.store.loadAutoConnectLastHost();
      this.themeTint = this.store.loadThemeTint();
      this.petEnabled = this.store.loadPet();
      this.languageMode = this.store.loadLanguageMode();
      this.textScaleMode = this.store.loadTextScale();
      this.splitWidth = this.store.loadSplitWidth();
      this.layoutDensity = this.store.loadLayoutDensity();
      const sessionView: Record<string, string> = this.store.loadSessionView();
      if (sessionView['groupBy'] === 'workspace' || sessionView['groupBy'] === 'workspace-tree'
        || sessionView['groupBy'] === 'list') {
        this.sessionGroupBy = sessionView['groupBy'];
      }
      if (sessionView['orderBy'] === 'manual' || sessionView['orderBy'] === 'updated') {
        this.sessionOrderBy = sessionView['orderBy'];
      }
      if (sessionView['filterMode'] === 'hideArchived' || sessionView['filterMode'] === 'all'
        || sessionView['filterMode'] === 'archivedOnly') {
        this.sessionFilterMode = sessionView['filterMode'];
      }
      this.showInspector = this.store.loadShowInspector();
      this.compactHistory = this.store.loadCompactHistory();
      this.secretMask = this.store.loadSecretMask();
      this.transportPreference = this.store.loadTransportPreference();
      this.drafts = this.store.loadDrafts();
      this.draftQuotes = this.store.loadDraftQuotes();
      this.draftStore.load(this.drafts, this.draftQuotes);
      this.drafts = this.draftStore.textSnapshot();
      this.draftQuotes = this.draftStore.quotesSnapshot();
      this.prompts = this.store.loadPrompts();
      const meta: Record<string, string[]> = this.store.loadSessionMeta();
      this.favoriteSessions = meta['favorites'] !== undefined ? meta['favorites'] : [];
      this.recentSessions = meta['recents'] !== undefined ? meta['recents'] : [];
      this.applyLanguage();
    } catch (error) {
      const text: string = errorMessage(error);
      this.errorMsg = text;
      this.identityBlocked = text.indexOf('设备身份读取失败') >= 0;
      this.phase = PHASE_SETUP;
      this.notify();
      return;
    }
    const config: StoredServerConfig | undefined = this.config;
    if (config !== undefined) {
      this.serverUrl = config.baseUrl;
      this.email = config.email;
    }
    if (this.config !== undefined && this.credentials !== undefined && this.identity !== undefined) {
      this.phase = PHASE_DEVICES;
      this.notify();
      const lastHost: string = this.store.loadLastHost();
      if (lastHost.length > 0 && this.autoConnectLastHost && !this.autoConnectSuppressed) {
        // 上次连着主机：启动后直接连它，不用每次手点「连接」。
        // 失败照常落到设备列表 + 重试按钮，不影响用户重新选主机。
        logInfo('auto-connect last host ' + lastHost);
        LinkLog.write('conn', '启动后自动连接上次的主机 ' + lastHost);
        setTimeout(() => {
          if (this.phase === PHASE_DEVICES && this.core === undefined && this.autoConnectLastHost && !this.autoConnectSuppressed) {
            this.connectDevice(lastHost).catch((error: Error) => {
              logWarn('auto connect failed');
            });
          }
        }, 400);
      }
      this.refreshDevices();
      return;
    }
    this.phase = PHASE_SETUP;
    this.notify();
  }

  // Serialize the disk commit with its in-memory owner change. Network requests stay outside the queue.
  private commitAuth(write: () => Promise<void>): Promise<void> {
    const next = this.authWrite.then(write);
    this.authWrite = next.catch(() => undefined);
    return next;
  }

  private async finishLogin(config: StoredServerConfig, identity: DeviceIdentity, tokens: TokenPair): Promise<void> {
    // A crash between writes can only leave a scoped record that the old config rejects.
    await this.store.saveCredentials(tokens, config);
    await this.store.saveConfig(config);
    this.config = config;
    this.identity = identity;
    this.credentials = tokens;
    this.authPromise = undefined;
    this.serverUrl = config.baseUrl;
    this.email = config.email;
    this.phase = PHASE_DEVICES;
  }

  async login(baseUrl: string, email: string, password: string, challenge: string = '', code: string = ''): Promise<string | undefined> {
    if (this.busy) {
      return;
    }
    this.setBusy(true);
    this.errorMsg = '';
    this.cancelQrLogin();
    const attempt = this.loginAttempt;
    try {
      const normalized: string = normalizeServerUrl(baseUrl);
      const api: RemoteServerApi = new RemoteServerApi(normalized);
      await api.health();
      const account: AccountLoginResult = challenge.length > 0
        ? await api.verifyAccountLogin(challenge, code)
        : await api.loginAccount(email, password);
      if (attempt !== this.loginAttempt) return;
      if (account.challenge.length > 0) {
        this.setBusy(false);
        this.notify();
        return account.challenge;
      }
      const identity: DeviceIdentity = await this.store.loadOrCreateIdentity();
      const tokens: TokenPair = await api.registerDevice(identity, account.token);
      const config: StoredServerConfig = new StoredServerConfig();
      config.baseUrl = normalized;
      config.email = email.trim();
      await this.commitAuth(async () => {
        if (attempt === this.loginAttempt) await this.finishLogin(config, identity, tokens);
      });
      if (attempt !== this.loginAttempt) return;
      this.setBusy(false);
      this.notify();
      await this.refreshDevices();
      return;
    } catch (error) {
      if (attempt !== this.loginAttempt) return;
      this.errorMsg = errorMessage(error);
      this.setBusy(false);
      this.notify();
      if (error instanceof RemoteApiError && error.code === 'TWO_FACTOR_EXPIRED') return '';
    }
    return undefined;
  }

  /** Android 同步的服务器切换语义：验证新地址后清理旧登录态与主机信任。 */
  async selectServer(input: string): Promise<string | undefined> {
    if (this.busy) return undefined;
    this.setBusy(true);
    this.errorMsg = '';
    this.cancelQrLogin();
    const attempt = this.loginAttempt;
    try {
      const normalized: string = normalizeServerUrl(input);
      await new RemoteServerApi(normalized).health();
      if (attempt !== this.loginAttempt) return undefined;
      if (normalized === this.serverUrl) {
        this.setBusy(false);
        this.notify();
        return normalized;
      }
      this.teardownConnection();
      this.clearReconnectTimer();
      await this.commitAuth(async () => {
        if (attempt !== this.loginAttempt) return;
        await this.store.clearCredentials();
        this.credentials = undefined;
        this.authPromise = undefined;
        await this.store.clearHostPins();
        this.store.saveLastHost('');
        this.store.clearHostInfo();
        const config: StoredServerConfig = new StoredServerConfig();
        config.baseUrl = normalized;
        await this.store.saveConfig(config);
        this.config = config;
        this.serverUrl = normalized;
      });
      if (attempt !== this.loginAttempt) return undefined;
      this.email = '';
      this.devices = [];
      this.providers = [];
      this.phase = PHASE_SETUP;
      this.setBusy(false);
      this.notify();
      this.loadProviders(normalized);
      return normalized;
    } catch (error) {
      if (attempt !== this.loginAttempt) return undefined;
      this.errorMsg = errorMessage(error);
      this.setBusy(false);
      this.notify();
      return undefined;
    }
  }

  async readAccountMembership(): Promise<AccountMembership> {
    const config: StoredServerConfig | undefined = this.config;
    const credentials: TokenPair | undefined = this.credentials;
    const api: RemoteServerApi = await this.ensureApi();
    if (config !== this.config) {
      throw new Error('Account changed');
    }
    try {
      return await api.deviceAccountMembership();
    } catch (error) {
      if (!(error instanceof RemoteApiError) || error.status !== 401 || config !== this.config) {
        throw asError(error);
      }
      if (credentials === this.credentials) {
        this.dropAccessToken();
      }
      const retried: RemoteServerApi = await this.ensureApi();
      if (config !== this.config) {
        throw new Error('Account changed');
      }
      return await retried.deviceAccountMembership();
    }
  }

  async refreshDevices(): Promise<void> {
    if (this.phase !== PHASE_DEVICES) {
      return;
    }
    this.setBusy(true);
    this.errorMsg = '';
    this.notify();
    try {
      const devices: RemoteHostDevice[] = await this.listDevicesWithRetry();
      await this.fillPresence(devices);
      devices.sort(compareDevices);
      this.devices = devices;
      this.clearRetry();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.setRetry('刷新主机', () => {
        this.refreshDevices();
      });
    }
    this.setBusy(false);
    this.notify();
  }

  /**
   * 等隐藏 WebRTC 桥就绪（最多 budgetMs，100ms 轮询）。
   * 桥没挂上（页面还没渲染到这里）就直接返回，让连接照常走中继。
   */
  private async waitForRtcBridge(budgetMs: number): Promise<void> {
    const bridge: RtcBridge | undefined = this.rtcBridge;
    if (bridge === undefined) {
      return;
    }
    const deadline: number = Date.now() + budgetMs;
    while (!bridge.isReady() && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          resolve();
        }, 100);
      });
    }
    if (!bridge.isReady()) {
      logInfo('webrtc: 桥在 ' + budgetMs + 'ms 内没就绪，本次连接走中继');
    }
  }

  /** 页面把 WebRTC 桥交给运行时；没挂上时连接一律走中继。 */
  attachRtcBridge(bridge: RtcBridge): void {
    this.rtcBridge = bridge;
  }

  /**
   * 当前数据面标签：in-band 升级腿优先（'lan' | 'p2p' | 'turn'），
   * 否则用中继自身的判定（含旧式 pre-auth 直连与 'relay'）。全部小写，与 UI 徽标一致。
   */
  private transportLabelFor(relay: RelayTransport): string {
    const upgrader: TransportUpgrader | undefined = this.upgrader;
    if (upgrader !== undefined) {
      const tier: string = upgrader.currentMode();
      if (tier !== 'Relay') {
        return tier.toLowerCase();
      }
    }
    return relay.transportKind();
  }

  async connectDevice(deviceId: string): Promise<void> {
    // 正常入口在设备页；断线重连时允许从会话页直接重来（reconnecting 标记着这件事）
    const fromChatReconnect: boolean = this.phase === PHASE_CHAT && this.reconnecting;
    if (this.phase !== PHASE_DEVICES && !fromChatReconnect) {
      return;
    }
    // 刚从这台主机的会话页退回来（连接还活着）：不重新认证，直接回聊天
    if (this.keepAliveDeviceId === deviceId && this.core !== undefined && this.harness !== undefined) {
      // 复用前必须体检：飞行模式/切网之后 WebSocket 常常不报 close，
      // 这时 core/harness 还在，直接「复用」就是回到一条死连接——
      // 用户看到「连上了但点不动」，只能杀进程重进（这就是线上的主症状）。
      const aliveRelay: RelayTransport | undefined = this.activeRelay;
      const healthy: boolean = aliveRelay !== undefined && this.networkOnline
        && aliveRelay.isHealthy(AppRuntime.LINK_STALE_MS);
      if (healthy) {
        logInfo('reuse live connection to ' + deviceId);
        LinkLog.write('conn', '复用现有连接 device=' + deviceId
          + ' transport=' + this.transportLabel);
        this.phase = PHASE_CHAT;
        this.errorMsg = '';
        this.notify();
        this.reuseThenVerify(deviceId);
        return;
      }
      LinkLog.write('conn', '放弃复用（链路不健康：socket=' + (aliveRelay !== undefined)
        + ' online=' + this.networkOnline + ' silence='
        + (aliveRelay !== undefined ? aliveRelay.linkSilenceMs() : -1) + 'ms）→ 重新连接');
      this.pushLinkEvent('旧链路已不可用，重新连接');
      this.teardownConnection();
      this.keepAliveDeviceId = '';
    }
    // 之前连着别的设备：先干净断开再连新的
    if (this.core !== undefined) {
      this.teardownConnection();
      this.keepAliveDeviceId = '';
    }
    const attempt: number = this.connectAttempts.begin();
    this.clearAdmissionState(true);
    this.activeConnectAttempt = attempt;
    this.admissionAttempt = attempt;
    this.admissionEngaged = false;
    this.connectCancelled = false;
    this.lastDeviceId = deviceId;
    this.phase = PHASE_CONNECTING;
    this.connectStageIndex = 0;
    this.connectStage = '';
    this.errorMsg = '';
    this.notify();
    this.armConnectDeadline(deviceId, attempt);
    let routeKey: string = '';
    let openingGateway: boolean = false;
    let routeRelay: RelayTransport | undefined = undefined;
    let attemptCore: RemoteClientCore | undefined = undefined;
    let attemptHarness: HarnessAlphaClient | undefined = undefined;
    let usedCachedGateway: boolean = false;
    const discardStaleAttempt = (): void => {
      if (attemptHarness !== undefined) {
        attemptHarness.close(false).catch(() => undefined);
      }
      if (attemptCore !== undefined) {
        attemptCore.close();
      }
      if (routeRelay !== undefined) {
        if (routeRelay === this.activeRelay) {
          this.activeRelay = undefined;
        }
        if (routeRelay === this.pendingRelay) {
          this.pendingRelay = undefined;
        }
        routeRelay.close();
      }
    };
    try {
      const config: StoredServerConfig | undefined = this.config;
      const identity: DeviceIdentity | undefined = this.identity;
      const credentials: TokenPair | undefined = this.credentials;
      if (config === undefined || identity === undefined || credentials === undefined) {
        throw new Error('尚未登录');
      }
      // 建连前先把 accessToken 弄新鲜：中继握手只用这个 token，
      // 过期了服务器会回 4002 invalid access token。
      // 恢复场景跳过了设备查询（省一次往返），也就顺带跳过了那次刷新，所以这里必须补上。
      if (!this.hasFreshAccessToken(credentials)) {
        try {
          await this.ensureApi();
          LinkLog.write('conn', 'accessToken 即将过期，已先刷新再建连');
        } catch (error) {
          logWarn('refresh before connect failed');
        }
      }
      // 先把中继/控制通道的建连预热起来，和下面的 REST 查询并行跑：
      // 二者互不依赖（RelayTransport 只需要 deviceId，身份公钥是给 Noise 用的）。
      routeKey = JSON.stringify([config.baseUrl, config.email, identity.deviceId, deviceId]);
      const stored = this.store.loadHostGateway(routeKey);
      usedCachedGateway = isGatewayOrigin(config.baseUrl, stored);
      const gatewayOrigin = usedCachedGateway
        ? stored : await (await this.ensureApi()).discoverHostGateway(deviceId);
      if (this.config !== config || !this.isCurrentConnectAttempt(attempt)) throw new Error('Connection cancelled');
      const relayOptions: RelayTransportOptions = new RelayTransportOptions();
      relayOptions.deviceId = identity.deviceId;
      relayOptions.accessToken = credentials.accessToken;
      relayOptions.targetDeviceId = deviceId;
      // 隐藏的 Web 桥要 onPageEnd 之后才算 ready；刚启动就点「连接」时它常常还没好，
      // 那样会直接判「桥未就绪」回落中继，用户看到的就是"明明同网段却显示中继"。
      // 「仅服务器中继」完全不碰 WebRTC，也就不必白等一个用不上的桥。
      const preference: number = normalizeTransportPreference(this.transportPreference);
      if (preference !== TRANSPORT_RELAY) {
        await this.waitForRtcBridge(2500);
      }
      if (!this.isCurrentConnectAttempt(attempt)) throw new Error('Connection cancelled');
      const bridgeReady: boolean = this.rtcBridge !== undefined && this.rtcBridge.isReady();
      const plan: TransportPlan = transportPlan(preference, bridgeReady);
      relayOptions.rtc = plan.useRtc ? this.rtcBridge : undefined;
      relayOptions.preferredTransports = plan.preferredTransports;
      relayOptions.iceTransportPolicy = plan.iceTransportPolicy;
      // 自动模式先在中继上认证、再带内升级；TURN 模式认证前就谈 RTC；中继模式只走中继。
      relayOptions.relayFirst = plan.relayFirst;
      // WebRTC 要 TURN/STUN 配置时现取：接口要求 active connection，正好在 connect.accepted 之后
      relayOptions.fetchIceServers = (connectionId: string): Promise<string> => {
        return this.ensureApi().then((api: RemoteServerApi) => api.iceServersJson(connectionId, gatewayOrigin));
      };
      let relay: RelayTransport = new RelayTransport(websocketUrl(gatewayOrigin), relayOptions);
      routeRelay = relay;
      if (!this.isCurrentConnectAttempt(attempt)) {
        relay.close();
        throw new Error('Connection cancelled');
      }
      this.pendingRelay = relay;
      const tokenFresh: boolean = credentials.accessTokenExpiresAt - Date.now() > 120000;
      this.setConnectStage(0, '读取主机信息…');
      const relayWarm: Promise<boolean> = tokenFresh
        ? relay.connect().then(() => true).catch(() => false)
        : Promise.resolve(false);
      const t0: number = Date.now();
      const recovering: boolean = this.autoRecovering || this.reconnectAttempt > 0;
      // 恢复场景优先用上次连上时缓存的主机信息（deviceId + 身份公钥 + 版本）：
      // 刚断线重连时这些一定没变，省掉一次服务器往返；公钥仍要用本地 pin 校验（见 enforceHostPin），
      // 主机真被重置过 → pin 不匹配 → 直接报错，不会拿错公钥硬连。
      const cachedHost: AuthorizedPeerDevice | undefined = recovering
        ? await this.cachedHostFor(deviceId) : undefined;
      const host: AuthorizedPeerDevice = cachedHost !== undefined
        ? cachedHost : await this.deviceForWithRetry(deviceId);
      const tDevice: number = Date.now();
      if (cachedHost !== undefined) {
        LinkLog.write('conn', '恢复场景：用缓存的主机信息建连（省掉一次设备查询）');
      }
      // 恢复场景（刚断线重连/网络刚恢复）不再单独探一次在线状态：
      // 我们几十秒前还连着这台主机，而 Wi-Fi 刚关联上时每个额外 HTTP 往返都要几秒。
      if (!host.presenceKnown && !recovering) {
        this.setConnectStage(0, '检查主机在线状态…');
        const presence: HostPresence = await this.presenceWithRetry(host.deviceId);
        host.online = presence.online;
        host.presenceKnown = true;
      }
      if (!host.online && !recovering) {
        throw new Error('设备不在线');
      }
      if (recovering) {
        LinkLog.write('conn', '恢复场景：跳过在线探测，直接用列表里的状态连接（online=true 视为可试）');
      }
      const pinnedHostKey: string = await this.enforceHostPin(host);
      // ensureApi() may have renewed the credentials above: the relay handshake must use
      // the current access token, not the one captured before the renewal.
      const warmed: boolean = await relayWarm;
      if (config !== this.config || this.credentials === undefined) throw new Error('Account changed');
      const current: TokenPair = this.credentials;
      const rotated: boolean = current.accessToken !== credentials.accessToken;
      if (relay.closeVerdict?.rediscoverGateway || relay.closeVerdict?.stopAutoReconnect) throw new Error(relay.closeVerdict.message);
      if (!warmed || rotated) {
        // 预热失败，或凭证在 REST 期间轮换过（旧 token 的 socket 不能拿去握手）就重建一条
        if (warmed) {
          relay.close();
        }
        relayOptions.accessToken = current.accessToken;
        relay = new RelayTransport(websocketUrl(gatewayOrigin), relayOptions);
        routeRelay = relay;
        if (!this.isCurrentConnectAttempt(attempt)) {
          relay.close();
          throw new Error('Connection cancelled');
        }
        this.pendingRelay = relay;
      }
      const secure: SecureTransport = new SecureTransport(relay, identity, host, pinnedHostKey);
      // 通道所有权交给 SecureTransport → Core，之后由 teardownConnection 关
      if (!this.isCurrentConnectAttempt(attempt)) {
        relay.close();
        throw new Error('Connection cancelled');
      }
      if (this.pendingRelay === relay) {
        this.pendingRelay = undefined;
      }
      // 留着引用只为断线时读关闭判词（RelayTransport.closeVerdict）：
      // 4003/授权失败要靠它决定「停止自动重连」。
      this.activeRelay = relay;
      const admissionOptions: RemoteClientAdmissionOptions = this.admissionOptionsFor(config, identity, host, attempt);
      let admissionStoreAvailable: boolean = false;
      try {
        admissionStoreAvailable = await this.store.isAdmissionStorageAvailable();
      } catch (error) {
        // Missing or failed secure-vault probes disable remembering; admission still works without a token store.
        admissionStoreAvailable = false;
      }
      if (admissionStoreAvailable) {
        const tokenStore: AdmissionTokenStore = this.store.admissionTokenStore();
        admissionOptions.tokenStore = tokenStore;
      }
      if (!this.isCurrentConnectAttempt(attempt)) {
        relay.close();
        throw new Error('Connection cancelled');
      }
      const core: RemoteClientCore = new RemoteClientCore(secure, 45000, admissionOptions);
      attemptCore = core;
      if (!this.isCurrentConnectAttempt(attempt)) {
        core.close();
        throw new Error('Connection cancelled');
      }
      this.core = core;
      this.unsubscribeClose = core.onClose((error: Error | undefined) => {
        if (this.core !== core || this.activeConnectAttempt !== attempt) return;
        if (relay.closeVerdict?.rediscoverGateway) this.store.saveHostGateway(routeKey, '').catch(() => undefined);
        this.handleDisconnect();
      });
      this.setConnectStage(1, '建立加密通道（Noise IK 握手）…');
      const tRelay: number = Date.now();
      openingGateway = true;
      await core.connect();
      openingGateway = false;
      this.clearAdmissionState(false);
      if (relay.closeVerdict?.rediscoverGateway) throw new Error(relay.closeVerdict.message);
      if (stored !== gatewayOrigin) await this.store.saveHostGateway(routeKey, gatewayOrigin).catch(() => undefined);
      const tSecure: number = Date.now();
      if (!this.isCurrentConnectAttempt(attempt)) {
        discardStaleAttempt();
        return;
      }
      // ICE 体检只用于诊断，绝不能挡在连接主链路上（慢链路下单次 HTTP 可能几十秒）
      this.probeIceConfig(relay, gatewayOrigin, attempt).catch(() => undefined);
      this.setConnectStage(2, '读取主机能力…');
      const gateway: RemoteGateway = new RemoteGateway(core);
      const features: RemoteHostFeatures = await gateway.probeHostFeatures();
      if (!this.isCurrentConnectAttempt(attempt) || this.core !== core) return;
      this.hostFeatures = features;
      logInfo('host features: sessionFormat=' + features.sessionFormat + ' apiProxy=' + features.apiProxy
        + ' remoteGateway=' + features.remoteGateway + ' caps=' + features.capabilities.join(','));
      // In-band 传输升级（remote.transport.upgrade.v1）：relay-first 认证完成后，
      // 与主机并行协商 WebRTC 直连；切腿不重建 Noise、不重置订阅，失败就留在中继。
      const upgradeBridge: RtcBridge | undefined = this.rtcBridge;
      const upgradeCapable: boolean = features.capabilities.indexOf(TRANSPORT_UPGRADE_CAPABILITY) >= 0;
      if (plan.liveUpgrade && relay.transportKind() === 'relay'
        && upgradeCapable && upgradeBridge !== undefined) {
        const bearer: string = this.netMonitor !== undefined ? this.netMonitor.type : 'unknown';
        // Wi-Fi/有线/未知链路先按 LAN 思路只吃本地候选；蜂窝网络才去取 TURN 配置。
        const preferLan: boolean = bearer !== 'cellular';
        const waitMs: number = preferLan ? 450 : 250;
        const upgraderOptions: TransportUpgraderOptions =
          new TransportUpgraderOptions(core, secure, upgradeBridge);
        // 回调里用它校验「升级结果是否还属于当前连接」：断线重连后旧 upgrader 的
        // 迟到回调不能把新连接的传输标签改掉。
        let createdUpgrader: TransportUpgrader | undefined = undefined;
        upgraderOptions.connectionId = relay.connectionInfo().connectionId;
        upgraderOptions.fetchIceServers = (connectionId: string): Promise<string> => {
          return this.ensureApi().then((api: RemoteServerApi) => api.iceServersJson(connectionId, gatewayOrigin));
        };
        upgraderOptions.onUpgraded = (mode: string): void => {
          if (createdUpgrader === undefined || this.upgrader !== createdUpgrader
            || !this.isCurrentConnectAttempt(attempt) || this.core !== core || this.activeRelay !== relay) {
            return;
          }
          this.transportLabel = mode;
          LinkLog.write('conn', '传输已升级 · ' + mode);
          logInfo('transport upgraded transport=' + mode);
          this.pushLinkEvent('传输已升级 · ' + mode);
          this.notify();
        };
        upgraderOptions.onTelemetry = (telemetry: TransportUpgradeTelemetry): void => {
          // 只记阶段/时长/字节数，不记 SDP、候选地址或密文。
          logInfo('transport upgrade outcome=' + telemetry.outcome
            + ' from=' + telemetry.from
            + ' to=' + (telemetry.to.length > 0 ? telemetry.to : '—')
            + ' duration=' + telemetry.durationMs + 'ms'
            + ' relaySent=' + telemetry.relaySentBytes
            + ' relayReceived=' + telemetry.relayReceivedBytes
            + (telemetry.reason.length > 0 ? ' error=' + telemetry.reason : ''));
        };
        const upgrader: TransportUpgrader = new TransportUpgrader(upgraderOptions);
        createdUpgrader = upgrader;
        this.upgrader = upgrader;
        // 后台协商，绝不挡连接主链路；失败就当没升级，继续用中继。
        upgrader.promote(preferLan).then((upgraded: boolean) => {
          if (!upgraded) {
            logInfo('transport upgrade skipped; staying on relay');
          }
        }).catch(() => {
          logWarn('transport upgrade failed');
        });
        // 给快的直连路径一个有界窗口：LAN/P2P 能在历史/目录大请求之前切过去，
        // 高延迟蜂窝网络最多等 250ms 就回落到中继，不乱拖连接速度。
        this.setConnectStage(2, '尝试直连数据面…');
        await upgrader.waitForInitialWindow(waitMs);
        if (!this.isCurrentConnectAttempt(attempt)) {
          discardStaleAttempt();
          return;
        }
      } else if (plan.liveUpgrade && !upgradeCapable) {
        // 老 Host 不认升级：relay-first 下没有 pre-auth 直连可回落，保持中继数据面。
        logInfo('host does not advertise ' + TRANSPORT_UPGRADE_CAPABILITY + '; staying on relay');
      } else if (!plan.liveUpgrade) {
        // 用户选了 TURN 优先或仅服务器中继：不做带内升级，别偷偷换掉用户指定的路径。
        logInfo('transport preference disables in-band upgrade (mode='
          + (preference === TRANSPORT_RELAY ? 'relay' : 'turn') + ')');
      }
      const harness: HarnessAlphaClient =
        new HarnessAlphaClient(core, features.sessionFormat, (frame: HarnessClientFrame) => {
          this.handleFrame(frame);
        }, features.capabilities);
      attemptHarness = harness;
      if (!this.isCurrentConnectAttempt(attempt) || this.core !== core) {
        harness.close(false).catch(() => undefined);
        throw new Error('Connection cancelled');
      }
      this.harness = harness;
      this.setConnectStage(3, '订阅会话事件…');
      await harness.start();
      const tHarness: number = Date.now();
      NetTrace.record('connect 分段', tHarness - t0,
        '设备信息 ' + (tDevice - t0) + 'ms · 中继+握手 ' + (tSecure - tRelay) + 'ms'
        + ' · 订阅 ' + (tHarness - tSecure) + 'ms', true);
      if (!this.isCurrentConnectAttempt(attempt)) {
        discardStaleAttempt();
        return;
      }
      // Enter the chat as soon as the secure harness channel is live: the session
      // list is loaded afterwards so a slow host never keeps the user locked out.
      this.connectedHostName = host.name.length > 0 ? host.name : '远程主机';
      this.connectedDeviceId = host.deviceId;
      this.connectedHostIdentity = host.identityKey;
      this.transportLabel = this.transportLabelFor(relay);
      LinkLog.write('conn', '已连接 · ' + this.transportLabel);
      logInfo('connected to host ' + host.deviceId + ' transport=' + this.transportLabel);
      const lanSkip: string = relay.lanSkipReason();
      this.pushLinkEvent('已连接 · ' + this.transportLabel
        + (lanSkip.length > 0 && this.transportLabel !== 'lan' ? '（' + lanSkip + '）' : ''));
      // 记住这台主机：下次启动自动连它
      this.store.saveLastHost(host.deviceId);
      this.store.saveHostInfo(JSON.stringify({
        'deviceId': host.deviceId,
        'name': host.name,
        'platform': host.platform,
        'identityKey': host.identityKey,
        'clientVersion': host.clientVersion,
        'harnessVersion': host.harnessVersion
      }));
      this.autoConnectSuppressed = false;
      // 连着主机时申请长时任务：熄屏/后台不再被系统冻结，心跳与直连都活着
      KeepAlive.start().catch(() => undefined);
      // 精简历史：支持的主机过滤成功的普通工具调用（remote.history.configure）
      this.applyCompactHistory().catch(() => undefined);
      this.connectCount += 1;
      this.connectedAt = Date.now();
      if (this.lastDisconnectAt > 0) {
        this.lastRecoveryMs = this.connectedAt - this.lastDisconnectAt;
      }
      LinkLog.write('stat', '连接 #' + this.connectCount
        + ' · transport=' + this.transportLabel
        + (this.lastRecoveryMs > 0 ? ' · 恢复耗时 ' + (Math.round(this.lastRecoveryMs / 100) / 10) + 's' : '')
        + ' · 本次运行断线 ' + this.disconnectCount + ' 次'
        + (lanSkip.length > 0 && this.transportLabel !== 'lan' ? ' · 没直连：' + lanSkip : ''));
      this.reconnectAttempt = 0;
      this.reconnectExhausted = false;
      this.autoRecovering = false;
      this.offlineWaitSince = 0;
      this.reconnectStatus = '';
      this.clearReconnectTimer();
      this.connectStage = '';
      this.clearRetry();
      this.reconnecting = false;
      this.phase = PHASE_CHAT;
      this.notify();
      // 工作区快照一到，侧栏才能把会话分对组；别再多等 4 秒才发起请求。
      // 与会话列表并行拉，结果晚到期间的分组差异由侧栏 ForEach 的渲染键重建。
      this.loadWorkspaces().catch(() => undefined);
      await this.loadSessionsAfterConnect();
      if (!this.isCurrentConnectAttempt(attempt) || this.harness !== harness) {
        return;
      }
      if (!this.modelCatalogLoaded) {
        this.refreshModelCatalog();
      }
      return;
    } catch (error) {
      if (this.activeConnectAttempt !== attempt) {
        discardStaleAttempt();
        return;
      }
      const verdict: CloseVerdict | undefined = routeRelay?.closeVerdict;
      if (verdict?.stopAutoReconnect) {
        this.stopAfterControlClose(verdict);
        return;
      }
      const rediscover: boolean = verdict?.rediscoverGateway === true;
      const admissionFailure: boolean = this.admissionEngaged;
      logError('connect failed');
      LinkLog.write('conn', '连接失败 device');
      // 「主机不在线」= 服务器已经回来了、只是主机插件还没重新注册：这不是连接失败，
      // 属于「等主机回来」的状态，不该消耗重连次数（否则 6 次很快烧完就彻底停了）。
      const failureText: string = errorMessage(error);
      const hostOffline: boolean = failureText.toLowerCase().indexOf('host is offline') >= 0
        || failureText.indexOf('设备不在线') >= 0;
      const staleRoute: boolean = rediscover || (usedCachedGateway && hostOffline);
      if ((openingGateway && !admissionFailure) || staleRoute) {
        await this.store.saveHostGateway(routeKey, '').catch(() => undefined);
        if (!this.isCurrentConnectAttempt(attempt)) {
          discardStaleAttempt();
          return;
        }
      }
      if (hostOffline && !this.connectCancelled) {
        if (this.offlineWaitSince === 0) {
          this.offlineWaitSince = Date.now();
        }
        // 等主机回来的窗口最多 90 秒；超时后按普通失败处理（正常烧完退避并交回用户）
        if (Date.now() - this.offlineWaitSince < 90000) {
          this.reconnectAttempt = Math.min(this.reconnectAttempt, 1);
        } else {
          this.offlineWaitSince = 0;
        }
      }
      const autoRetry: boolean = this.isCurrentConnectAttempt(attempt) && deviceId === this.lastDeviceId
        && !admissionFailure
        && (staleRoute || this.reconnectAttempt > 0 || this.autoRecovering)
        && this.reconnectAttempt < AppRuntime.MAX_RECONNECT_ATTEMPTS;
      if (this.isCurrentConnectAttempt(attempt) && !autoRetry) {
        this.errorMsg = errorMessage(error);
        this.setRetry('重新连接', () => {
          this.connectDevice(deviceId);
        });
      }
      if (!this.isCurrentConnectAttempt(attempt)) {
        discardStaleAttempt();
        return;
      }
      this.teardownConnection(false, attempt);
      if (this.phase !== PHASE_DEVICES) {
        this.phase = PHASE_DEVICES;
      }
      if (autoRetry) {
        // 自动重连期间的单次失败不打断退避序列，继续按下一档重试。
        // 例外：失败原因是「主机不在线」——说明服务器已经回来了，只是主机插件还没重新注册，
        // 这种通常几秒内就好，按 30 秒退避去等纯属浪费（实测恢复被拖到 34.8 秒）。
        const index: number = Math.min(this.reconnectAttempt, AppRuntime.RECONNECT_DELAYS_MS.length - 1);
        const delay: number = hostOffline
          ? Math.min(2000, AppRuntime.RECONNECT_DELAYS_MS[index])
          : AppRuntime.RECONNECT_DELAYS_MS[index];
        this.reconnectAttempt += 1;
        if (hostOffline) {
          // 主机侧还没回来时，说明「服务器通了、主机还没上线」，别用「重连失败」吓人
          const waited: number = this.offlineWaitSince > 0
            ? Math.round((Date.now() - this.offlineWaitSince) / 1000) : 0;
          this.reconnectStatus = '主机还没重新上线，' + Math.round(delay / 1000)
            + ' 秒后再试（已等 ' + waited + ' 秒）';
        } else {
          this.reconnectStatus = '重连失败，' + Math.round(delay / 1000) + ' 秒后重试（第 '
            + this.reconnectAttempt + ' / ' + AppRuntime.MAX_RECONNECT_ATTEMPTS + ' 次）';
        }
        LinkLog.write('conn', '自动重连失败，' + Math.round(delay / 1000) + 's 后第 '
          + this.reconnectAttempt + ' 次');
        this.scheduleReconnect(deviceId, delay);
      }
    } finally {
      this.clearConnectDeadline(attempt);
    }
    this.notify();
  }

  private isCurrentConnectAttempt(attempt: number): boolean {
    return this.activeConnectAttempt === attempt && this.connectAttempts.isCurrent(attempt);
  }

  /** 起连接看门狗：不这么做的话，某条路径卡住会让界面永远停在「正在连接」。 */
  private armConnectDeadline(deviceId: string, attempt: number): void {
    this.clearConnectDeadline();
    this.connectDeadlineTimer = setTimeout(() => {
      if (!this.isCurrentConnectAttempt(attempt) || this.phase !== PHASE_CONNECTING) {
        return;
      }
      this.connectDeadlineTimer = -1;
      const seconds: number = Math.round(AppRuntime.CONNECT_DEADLINE_MS / 1000);
      logWarn('connect deadline hit after ' + seconds + 's');
      LinkLog.write('conn', '连接超过 ' + seconds + ' 秒没完成，判超时并放弃（stage='
        + (this.connectStage.length > 0 ? this.connectStage : '—') + '）');
      this.connectCancelled = true;
      this.teardownConnection();
      this.connectStage = '';
      this.phase = PHASE_DEVICES;
      this.errorMsg = '连接超时（' + seconds + ' 秒没走完握手）：已主动断开。请检查网络后点「连接」重试。';
      this.setRetry('重新连接', () => {
        this.connectDevice(deviceId);
      });
      this.notify();
    }, AppRuntime.CONNECT_DEADLINE_MS);
  }

  private clearConnectDeadline(attempt?: number): void {
    if (attempt !== undefined && attempt !== this.activeConnectAttempt) {
      return;
    }
    if (this.connectDeadlineTimer !== -1) {
      clearTimeout(this.connectDeadlineTimer);
      this.connectDeadlineTimer = -1;
    }
  }

  /**
   * 复用连接后做一次真实体检：拉会话列表。
   * 拉不到（传输类失败）说明这条链路其实是死的——干净重连一次，
   * 而不是把「会话列表加载失败」甩给用户让他自己杀进程。
   */
  private reuseThenVerify(deviceId: string): void {
    this.loadSessionsAfterConnect().then(() => {
      if (!this.sessionsLoadFailed) {
        return;
      }
      const cause: Object | undefined = this.lastListError;
      if (cause !== undefined && !isTransportFailure(cause)) {
        // 主机拒绝（业务类）不是链路问题：重连也白搭，交给用户看红条
        LinkLog.write('conn', '复用后列表被主机拒绝（业务类），不重连');
        return;
      }
      LinkLog.write('conn', '复用后列表拉不到，判定链路已死 → 干净重连');
      this.pushLinkEvent('复用连接不可用，已自动重连');
      this.teardownConnection();
      this.keepAliveDeviceId = '';
      this.connectDevice(deviceId).catch((error: Error) => {
        logWarn('auto reconnect after failed reuse');
      });
    }).catch((error: Error) => {
      logWarn('reuse verify failed');
    });
  }

  private admissionOptionsFor(config: StoredServerConfig, identity: DeviceIdentity,
    host: AuthorizedPeerDevice, attempt: number): RemoteClientAdmissionOptions {
    const target = new AdmissionTarget();
    try {
      target.origin = canonicalConnectionAdmissionOrigin(url.URL.parseURL(config.baseUrl).origin);
    } catch (error) {
      throw new Error('服务器地址无法用于连接验证，请检查服务器地址。');
    }
    target.hostDeviceId = host.deviceId;
    target.hostIdentityKey = host.identityKey;
    target.clientDeviceId = identity.deviceId;
    target.clientIdentityKey = identity.publicKey;
    const options = new RemoteClientAdmissionOptions();
    options.target = target;
    // Per-attempt encrypted RPC budget. Waiting for the user or the Host's local approval is not counted here.
    options.timeoutMs = 45000;
    const handler = new RemoteAdmissionHandler();
    handler.choose = (context: AdmissionChoiceContext): Promise<string | undefined> =>
      this.requestAdmissionChoice(attempt, context);
    handler.password = (context: AdmissionPasswordContext): Promise<AdmissionPasswordChoice | undefined> =>
      this.requestAdmissionPassword(attempt, context);
    options.handler = handler;
    options.onPhase = (phase: string): void => {
      this.handleAdmissionPhase(attempt, phase);
    };
    return options;
  }

  private handleAdmissionPhase(attempt: number, phase: string): void {
    if (!this.isCurrentConnectAttempt(attempt) || this.admissionAttempt !== attempt) {
      return;
    }
    this.admissionEngaged = true;
    if (phase === ADMISSION_PHASE_DESCRIBING) {
      this.admissionMode = 'checking';
      this.admissionCanRemember = false;
      this.admissionTokenRejected = false;
      this.connectStage = '检查主机连接要求…';
    } else if (phase === ADMISSION_PHASE_CHECKING_TOKEN) {
      this.admissionMode = 'checking';
      this.connectStage = '检查已记住的连接凭据…';
    } else if (phase === ADMISSION_PHASE_CHOOSING) {
      this.admissionMode = 'checking';
      this.connectStage = '等待选择连接验证方式…';
    } else if (phase === ADMISSION_PHASE_PASSWORD) {
      this.admissionMode = 'checking';
      this.connectStage = '等待输入主机访问密码…';
    } else if (phase === ADMISSION_PHASE_VERIFYING_PASSWORD) {
      this.admissionMode = 'verifying-password';
      this.connectStage = '正在验证主机访问密码…';
    } else if (phase === ADMISSION_PHASE_APPROVAL_PENDING) {
      this.admissionMode = 'approval-pending';
      this.connectStage = '等待主机本地批准本次连接…';
    }
    this.notify();
  }

  private requestAdmissionChoice(attempt: number, context: AdmissionChoiceContext): Promise<string | undefined> {
    if (!this.isCurrentConnectAttempt(attempt) || this.admissionAttempt !== attempt || context.signal.aborted) {
      return Promise.resolve(undefined);
    }
    // A human decision or a Host-side approval may take arbitrarily long; RPC attempts keep their own timeout.
    this.clearConnectDeadline(attempt);
    this.admissionEngaged = true;
    return new Promise<string | undefined>((resolve) => {
      this.admissionChoiceResolver = resolve;
      this.admissionMode = 'choose';
      this.admissionCanRemember = false;
      this.admissionTokenRejected = context.tokenRejected;
      this.connectStage = '等待选择连接验证方式…';
      this.notify();
    });
  }

  private requestAdmissionPassword(attempt: number, context: AdmissionPasswordContext): Promise<AdmissionPasswordChoice | undefined> {
    if (!this.isCurrentConnectAttempt(attempt) || this.admissionAttempt !== attempt || context.signal.aborted) {
      return Promise.resolve(undefined);
    }
    this.clearConnectDeadline(attempt);
    this.admissionEngaged = true;
    return new Promise<AdmissionPasswordChoice | undefined>((resolve) => {
      this.admissionPasswordResolver = resolve;
      this.admissionMode = 'password';
      this.admissionCanRemember = context.canRemember;
      this.admissionTokenRejected = context.tokenRejected;
      this.connectStage = '等待输入主机访问密码…';
      this.notify();
    });
  }

  /** UI adapter for a password+approval policy. Unknown or late selections are ignored. */
  chooseAdmissionMethod(method: string): void {
    const resolve: ((method: string) => void) | undefined = this.admissionChoiceResolver;
    if (resolve === undefined || (method !== 'password' && method !== 'approval')) {
      return;
    }
    this.admissionChoiceResolver = undefined;
    this.admissionMode = 'checking';
    this.connectStage = method === 'password' ? '等待输入主机访问密码…' : '准备请求主机批准本次连接…';
    this.notify();
    resolve(method);
  }

  /** UI adapter for password input. The plaintext only lives in the pending admission callback. */
  submitAdmissionPassword(password: string, remember: boolean): void {
    const resolve: ((choice: AdmissionPasswordChoice | undefined) => void) | undefined = this.admissionPasswordResolver;
    if (resolve === undefined) {
      return;
    }
    this.admissionPasswordResolver = undefined;
    this.admissionMode = 'verifying-password';
    this.connectStage = '正在验证主机访问密码…';
    this.notify();
    const choice = new AdmissionPasswordChoice();
    choice.password = password;
    choice.remember = remember && this.admissionCanRemember;
    resolve(choice);
  }

  /** Clear transient prompt state and release any pending user prompt without retaining its secret. */
  private clearAdmissionState(resolvePending: boolean): void {
    const choose = this.admissionChoiceResolver;
    const password = this.admissionPasswordResolver;
    this.admissionChoiceResolver = undefined;
    this.admissionPasswordResolver = undefined;
    this.admissionMode = '';
    this.admissionCanRemember = false;
    this.admissionTokenRejected = false;
    this.admissionEngaged = false;
    if (resolvePending) {
      if (choose !== undefined) choose('');
      if (password !== undefined) password(undefined);
    }
  }

  cancelConnect(): void {
    if (this.phase !== PHASE_CONNECTING) {
      return;
    }
    this.connectCancelled = true;
    this.connectStage = '';
    this.teardownConnection();
    this.phase = PHASE_DEVICES;
    this.notify();
  }

  /**
   * 返回设备列表但**保持连接**：同一台主机再进去不重新认证、不重新握手。
   * 真正的断开走 disconnectAndClose()。
   */
  keepAliveToDevices(): void {
    if (this.phase !== PHASE_CHAT) {
      return;
    }
    this.phase = PHASE_DEVICES;
    this.keepAliveDeviceId = this.connectedDeviceId;
    this.errorMsg = '';
    this.notify();
  }

  /** 设备列表里「断开连接」用：真的拆掉会话。 */
  disconnectAndClose(): void {
    if (this.phase !== PHASE_CHAT && this.phase !== PHASE_DEVICES) {
      return;
    }
    LinkLog.write('conn', '用户主动断开连接');
    this.autoConnectSuppressed = true;
    this.store.saveLastHost('');
    this.teardownConnection();
    this.keepAliveDeviceId = '';
    this.clearReconnectTimer();
    this.clearNetLossCheck();
    this.clearConnectDeadline();
    this.reconnectExhausted = false;
    this.reconnectAttempt = 0;
    this.reconnectStatus = '';
    this.phase = PHASE_DEVICES;
    this.notify();
  }

  disconnectToDevices(): void {
    if (this.phase !== PHASE_CHAT) {
      return;
    }
    this.teardownConnection();
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.reconnectStatus = '';
    this.phase = PHASE_DEVICES;
    this.errorMsg = '';
    this.notify();
    this.refreshDevices();
  }

  /** 私钥已丢失时重置身份：清本地身份/凭据，重新生成，然后回到登录页。 */
  async resetIdentityAndRestart(context: common.Context): Promise<void> {
    this.cancelQrLogin();
    try {
      await this.commitAuth(async () => {
        await this.store.resetIdentity();
        this.identity = undefined;
        this.credentials = undefined;
        this.authPromise = undefined;
        this.config = await this.store.loadConfig();
      });
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
      return;
    }
    this.identityBlocked = false;
    this.errorMsg = '';
    this.phase = PHASE_BOOT;
    this.notify();
    await this.bootstrap(context);
  }

  /** 解锁 / 回到前台后重试读取设备身份。 */
  retryBootstrap(context: common.Context): void {
    if (!this.identityBlocked) {
      return;
    }
    this.identityBlocked = false;
    this.errorMsg = '';
    this.phase = PHASE_BOOT;
    this.notify();
    this.bootstrap(context);
  }

  async logout(): Promise<void> {
    this.cancelQrLogin();
    try {
      await this.commitAuth(async () => {
        await this.store.clearCredentials();
        this.credentials = undefined;
        this.authPromise = undefined;
      });
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
      return;
    }
    this.teardownConnection();
    this.autoConnectSuppressed = true;
    this.store.saveLastHost('');
    // 换账号/换服务器就把打点与抖动计数清零，别把上一台的数字带到下一台上看
    NetTrace.reset();
    this.sessionsSnapshot = [];
    this.sessionsSnapshotHost = '';
    this.phase = PHASE_SETUP;
    this.setBusy(false);
    this.errorMsg = '';
    this.devices = [];
    this.notify();
  }

  private fileAccessHint(error: Object): Error {
    const text: string = errorMessage(error).toLowerCase();
    const denied: boolean = text.indexOf('outside') >= 0 || text.indexOf('escape') >= 0
      || text.indexOf('forbidden') >= 0 || text.indexOf('permission') >= 0
      || text.indexOf('denied') >= 0 || text.indexOf('not within') >= 0;
    if (!denied) {
      return asError(error);
    }
    return new Error(t('主机拒绝读取此路径。'));
  }

  /** 取主机上一张图片的 base64（消息里的本地图片路径）。 */
  async readImageBase64(path: string): Promise<string> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      throw new Error('尚未连接主机');
    }
    const sessionId: string = this.currentSessionId;
    try {
      return await harness.readFileBase64(sessionId, path);
    } catch (error) {
      throw this.fileAccessHint(asError(error));
    }
  }

  /** 经 Host loopback 白名单端口拉一张图片（base64），用于 rinko 等 Host 本地图片服务。 */
  async readHostImage(port: number, path: string, task: ImageLoad): Promise<string> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      throw new Error('尚未连接主机');
    }
    try {
      return await harness.loopbackHttpGet(port, path, task);
    } catch (error) {
      if (error instanceof RemoteGatewayError && error.code === 'RPC_TIMEOUT') {
        throw new Error(t('加载超时（Host 无响应）'));
      }
      throw toGatewayError(error);
    }
  }

  /** 申请通知权限（用户第一次开启开关时调）。 */
  async requestNotificationPermission(context: common.UIAbilityContext): Promise<boolean> {
    try {
      const granted: boolean = await notificationManager.isNotificationEnabled();
      if (granted) {
        return true;
      }
      await notificationManager.requestEnableNotification(context);
      return await notificationManager.isNotificationEnabled();
    } catch (error) {
      logWarn('notification permission failed');
      return false;
    }
  }

  /** 发一条系统通知；App 在前台或开关关闭时什么也不做。 */
  private publishNotice(title: string, text: string, id: number): void {
    if (!this.notificationsEnabled) {
      LinkLog.write('notice', '跳过 #' + id + '：开关关闭');
      return;
    }
    if (!this.appBackground) {
      LinkLog.write('notice', '跳过 #' + id + '：App 在前台');
      return;
    }
    this.queueNotice(id, () => this.sendNotice(title, text, id));
  }

  // 同一通知的撤销须等在途 WantAgent 和 publish 完成，避免已处理的提醒重新出现。
  private queueNotice(id: number, operation: () => Promise<void>): void {
    const previous: Promise<void> = this.noticeOperations.get(id) ?? Promise.resolve();
    const pending: Promise<void> = previous.then(operation).catch(() => {
      logWarn('notification operation failed');
    });
    this.noticeOperations.set(id, pending);
    pending.then(() => {
      if (this.noticeOperations.get(id) === pending) {
        this.noticeOperations.delete(id);
      }
    });
  }

  private async sendNotice(title: string, text: string, id: number): Promise<void> {
    // 默认渠道是「静默」级别：只进通知栏、不响不震。审批/提问要人立刻处理，
    // 注册成社交通信渠道（对应 LEVEL_HIGH，状态栏图标 + 横幅 + 声音）。
    notificationManager.addSlot(notificationManager.SlotType.SOCIAL_COMMUNICATION).catch(() => undefined);
    const request: notificationManager.NotificationRequest = {
      id: id,
      notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
      content: {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: {
          title: title,
          text: text
        }
      }
    };
    const bundleName: string = this.notifyBundleName;
    const abilityName: string = this.notifyAbilityName;
    if (bundleName.length > 0 && abilityName.length > 0) {
      const info: wantAgent.WantAgentInfo = {
        wants: [{ bundleName: bundleName, abilityName: abilityName }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: id,
        actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      request.wantAgent = await wantAgent.getWantAgent(info);
    }
    if (this.notificationsEnabled && this.appBackground) {
      await notificationManager.publish(request);
      LinkLog.write('notice', '已发通知 #' + id);
    }
  }

  /** 撤销一条通知（同一条审批/提问在别的端处理完后，别在通知栏留过期提醒）。 */
  private cancelNotice(id: number): void {
    this.queueNotice(id, () => notificationManager.cancel(id));
  }

  /** 读主机上的文件字节（不转文本），给 PDF 这类需要二进制的内容用。 */
  async readFileBuffer(path: string): Promise<ArrayBuffer> {
    const base64: string = await this.readImageBase64(path);
    const helper: util.Base64Helper = new util.Base64Helper();
    const bytes: Uint8Array = helper.decodeSync(base64);
    return bytes.buffer as ArrayBuffer;
  }

  /** Render an Office document on the Host and return the generated PDF bytes. */
  async readOfficePdfBuffer(path: string): Promise<ArrayBuffer> {
    const harness = this.harness;
    const sessionId = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      throw new Error(t('未连接'));
    }
    const generation = await harness.officeGeneration();
    if (generation.length === 0) {
      throw new Error('Office preview unavailable');
    }
    const base64 = await harness.renderOfficePdf(sessionId, path);
    if (base64.length === 0) {
      throw new Error('Office preview returned no PDF');
    }
    const helper: util.Base64Helper = new util.Base64Helper();
    return helper.decodeSync(base64).buffer as ArrayBuffer;
  }

  async loadWorkspaceGitStatus(scope: string = this.workspaceGitScope): Promise<void> {
    const harness = this.harness;
    const sessionId = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) return;
    this.workspaceGitLoading = true;
    this.workspaceGitScope = scope;
    this.workspaceGitError = '';
    this.notify();
    try {
      this.workspaceGitStatus = await harness.workspaceGitStatus(sessionId, scope);
    } catch (error) {
      this.workspaceGitError = errorMessage(error);
    } finally {
      this.workspaceGitLoading = false;
      this.notify();
    }
  }

  async loadWorkspaceGitDiff(path: string): Promise<void> {
    const harness = this.harness;
    const sessionId = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0 || path.length === 0) return;
    this.workspaceGitDiffPath = path;
    this.workspaceGitDiff = new WorkspaceGitDiff();
    this.workspaceGitDiffLoading = true;
    this.notify();
    try {
      this.workspaceGitDiff = await harness.workspaceGitDiff(sessionId, path, this.workspaceGitScope);
    } catch (error) {
      this.workspaceGitDiff = new WorkspaceGitDiff();
      this.workspaceGitDiff.diff = errorMessage(error);
    } finally {
      this.workspaceGitDiffLoading = false;
      this.notify();
    }
  }

  async previewFile(path: string, requestPath: string, offset: number): Promise<void> {
    const harness = this.harness;
    const sessionId = this.currentSessionId;
    const request = ++this.filePreviewRequest;
    this.filePreviewPath = path;
    this.filePreviewError = '';
    this.filePreviewLoading = true;
    this.notify();
    try {
      if (harness === undefined || sessionId.length === 0) {
        throw new Error(t('未连接'));
      }
      const page = await harness.readWorkspaceText(sessionId, requestPath, offset);
      if (request === this.filePreviewRequest && harness === this.harness && sessionId === this.currentSessionId) {
        this.filePreviewPage = page;
      }
    } catch (error) {
      if (request === this.filePreviewRequest && harness === this.harness && sessionId === this.currentSessionId) {
        this.filePreviewError = errorMessage(this.fileAccessHint(asError(error)));
      }
    } finally {
      if (request === this.filePreviewRequest) {
        this.filePreviewLoading = false;
        this.notify();
      }
    }
  }

  cancelTextPreview(): void {
    this.filePreviewRequest += 1;
    this.filePreviewLoading = false;
    this.filePreviewPage = new WorkspaceTextPage();
  }

  /** 把一段录音（WAV base64）交给主机转写，返回文本；未连接或失败时抛错。 */
  async transcribeVoice(audioBase64: string): Promise<string> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      throw new Error('尚未连接主机');
    }
    if (audioBase64.length === 0) {
      return '';
    }
    return harness.speechTranscribe(audioBase64, '');
  }

  /** busy 的写入统一走这里：同时记时间戳，泄漏时能自动解锁，不至于界面永远卡在「忙」。 */
  private setBusy(value: boolean): void {
    this.busy = value;
    if (!value) {
      this.busySince = 0;
      return;
    }
    this.busySince = Date.now();
    setTimeout(() => {
      if (this.busy && this.busySince > 0 && Date.now() - this.busySince >= 19000) {
        logWarn('busy flag leaked, auto-reset after 20s');
        this.setBusy(false);
        this.busySince = 0;
        this.notify();
      }
    }, 20000);
  }

  /** 清空本地偏好（草稿、提示词、收藏、最近访问），不动登录态与凭据。 */
  clearLocalPreferences(): void {
    this.promptAttempts.clear();
    this.draftStore.clear();
    this.drafts = {};
    this.draftQuotes = {};
    this.draftRevision += 1;
    this.composerTarget = new ComposerTarget();
    this.store.clearLegacyDrafts();
    this.prompts = [];
    this.favoriteSessions = [];
    this.recentSessions = [];
    this.store.saveDrafts({});
    this.store.saveDraftQuotes({});
    this.store.savePrompts([]);
    this.store.saveSessionMeta([], []);
    this.notify();
  }

  /** 用户手动关掉错误提示。 */
  clearError(): void {
    if (this.errorMsg.length === 0) {
      return;
    }
    this.errorMsg = '';
    this.clearRetry();
    this.notify();
  }

  /** 登记一个「重试」动作；错误条据此显示按钮。 */
  private setRetry(text: string, action: () => void): void {
    this.retryText = text;
    this.retryAction = action;
  }

  private clearRetry(): void {
    this.retryText = '';
    this.retryAction = undefined;
  }

  /** 错误条上要不要显示「重试」（有错误、且有可重跑的动作）。 */
  canRetry(): boolean {
    return this.errorMsg.length > 0 ? this.retryAction !== undefined : this.failedPrompts().length > 0;
  }

  /** 重试按钮文案；没有可重试动作时返回空串。 */
  retryLabel(): string {
    if (this.errorMsg.length === 0) return this.failedPrompts().length > 0 ? t('重试') : '';
    return this.retryAction === undefined ? '' : this.retryText;
  }

  /** 跑一次上次失败的动作；先清掉错误条，别让旧错误压着新结果。 */
  retryLastError(): void {
    if (this.errorMsg.length === 0) {
      const rows = this.failedPrompts();
      if (rows.length > 0) this.retryFailedPrompt(rows[rows.length - 1].key);
      return;
    }
    const action: (() => void) | undefined = this.retryAction;
    if (action === undefined) {
      return;
    }
    this.clearRetry();
    this.errorMsg = '';
    this.notify();
    action();
  }

  /** 收藏/取消收藏一个会话。 */
  toggleFavoriteSession(sessionId: string): void {
    if (sessionId.length === 0) {
      return;
    }
    if (this.favoriteSessions.includes(sessionId)) {
      this.favoriteSessions = this.favoriteSessions.filter(id => id !== sessionId);
    } else {
      this.favoriteSessions = this.favoriteSessions.concat([sessionId]);
    }
    this.store.saveSessionMeta(this.favoriteSessions, this.recentSessions);
    this.notify();
  }

  isFavoriteSession(sessionId: string): boolean {
    return this.favoriteSessions.includes(sessionId);
  }

  /** 打开会话时把它推到最近访问最前面（最多留 8 条）。 */
  private rememberRecentSession(sessionId: string): void {
    if (sessionId.length === 0) {
      return;
    }
    const next: string[] = [sessionId];
    for (const id of this.recentSessions) {
      if (id !== sessionId && next.length < 8) {
        next.push(id);
      }
    }
    this.recentSessions = next;
    this.store.saveSessionMeta(this.favoriteSessions, this.recentSessions);
  }

  private sessionKey(sessionId: string): string {
    const config = this.config;
    if (!config || !config.baseUrl || !config.email || !this.connectedDeviceId
      || !this.connectedHostIdentity || !sessionId) return '';
    return JSON.stringify([config.baseUrl, config.email, this.connectedDeviceId,
      this.connectedHostIdentity, sessionId]);
  }

  private draftKey(sessionId: string): string {
    const key = this.sessionKey(sessionId);
    const bot = this.botTargets.get(key);
    return bot === undefined ? key : JSON.stringify([key, bot.room ? 'room' : 'bot', bot.id]);
  }

  currentComposer(): ComposerTarget {
    const key = this.draftKey(this.currentSessionId);
    if (key !== this.composerTarget.key) this.composerTarget = new ComposerTarget(key);
    return this.composerTarget;
  }

  isCurrentComposer(target: ComposerTarget): boolean {
    return this.phase === PHASE_CHAT && !this.reconnecting && target.key.length > 0
      && target === this.currentComposer();
  }

  draftOf(sessionId: string): string {
    return this.draftStore.textOf(this.draftKey(sessionId));
  }

  draftQuotesOf(sessionId: string): string[] {
    return this.draftStore.quotesOf(this.draftKey(sessionId));
  }

  hasDraft(sessionId: string): boolean {
    return this.draftStore.hasDraft(this.draftKey(sessionId));
  }

  saveDraft(sessionId: string, text: string, quotes?: string[]): void {
    this.saveComposerDraft(new ComposerTarget(this.draftKey(sessionId)), text, quotes);
  }

  // On navigation the runtime may already own another connection. Flush the
  // previous screen's draft using only the key it captured when it was opened.
  saveComposerDraft(target: ComposerTarget, text: string, quotes?: string[]): void {
    if (target.key.length === 0) return;
    this.drafts = this.draftStore.saveText(target.key, text);
    this.store.saveDrafts(this.drafts);
    if (quotes !== undefined) {
      this.draftQuotes = this.draftStore.saveQuotes(target.key, quotes);
      this.store.saveDraftQuotes(this.draftQuotes);
    }
  }

  /** 提示词库增删（纯本地）。 */
  addPrompt(text: string): void {
    const trimmed: string = text.trim();
    if (trimmed.length === 0 || this.prompts.includes(trimmed)) {
      return;
    }
    this.prompts = this.prompts.concat([trimmed]);
    this.store.savePrompts(this.prompts);
    this.notify();
  }

  removePrompt(text: string): void {
    this.prompts = this.prompts.filter(item => item !== text);
    this.store.savePrompts(this.prompts);
    this.notify();
  }

  async createNewSession(): Promise<void> {
    if (this.phase !== PHASE_CHAT) {
      return;
    }
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      return;
    }
    // 当前会话还空着就顺手归档：否则连点几次「新建」会在列表里堆一串「新会话」。
    this.archiveBlankCurrentSession();
    this.setBusy(true);
    this.errorMsg = '';
    this.notify();
    try {
      // 空 cwd 会让主机把会话建到用户主目录（不是工程工作区），agent 起不来，
      // 表现就是「消息发出去了但永远没回复，切回来还消失」。
      const cwd: string = this.resolveNewSessionCwd();
      const workspaceId: string = this.selectedWorkspaceId;
      logInfo('session/create workspace=' + (workspaceId.length > 0 ? workspaceId : '(cwd)')
        + ' cwd=' + (cwd.length > 0 ? cwd : '(empty)'));
      const sessionId: string = await harness.sessionCreate(cwd, workspaceId);
      logInfo('session/create -> ' + sessionId);
      // 用完即清：这个选择只服务于「在某个工作区新建」这一次动作，
      // 留着会让之后每次新建（包括右上角那个）都继续落在这个工作区。
      this.selectedWorkspaceId = '';
      this.currentSessionId = sessionId;
      this.currentSessionTitle = '新会话';
      this.messages = [];
      this.historyHasMore = false;
      this.oldestHistorySeq = -1;
      this.generating = false;
      this.notify();
      const page: HistoryPage = await harness.sessionHistory(sessionId, -1, INITIAL_HISTORY_COUNT);
      if (this.currentSessionId === sessionId) {
        this.messages = foldHistory(page.entries);
        this.rememberHistory(sessionId, this.messages);
        this.notify();
      }
      this.refreshSessionsSoon();
      this.clearRetry();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.setRetry('新建会话', () => {
        this.createNewSession();
      });
    }
    this.setBusy(false);
    this.notify();
  }

  async openSession(sessionId: string): Promise<void> {
    this.searchNavigationGeneration++;
    if (this.phase !== PHASE_CHAT || sessionId === this.currentSessionId) {
      return;
    }
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      return;
    }
    this.setBusy(true);
    this.errorMsg = '';
    this.notify();
    try {
      let title: string = '';
      for (const session of this.sessions) {
        if (session.sessionId === sessionId) {
          title = sessionTitle(session);
          break;
        }
      }
      await this.openSessionInternal(harness, sessionId, title);
      this.rememberRecentSession(sessionId);
      this.hydrateHistoryImages().catch(() => undefined);
      this.clearRetry();
    } catch (error) {
      this.errorMsg = this.sessionStreamHint(error);
      this.setRetry(isTransportFailure(error) ? '重连并重新打开' : '重新打开会话', () => {
        if (isTransportFailure(error)) {
          this.reconnectAndReopen(sessionId);
        } else {
          this.reopenCurrentSession(sessionId);
        }
      });
    }
    this.setBusy(false);
    this.notify();
  }

  /**
   * 「重新打开会话」：重开当前会话的 follow 流（不动连接）。
   * 注意不能用 openSession —— 它看到 sessionId === currentSessionId 会直接 return，
   * 这正是以前点「重新打开」毫无反应、只能重启 App 的原因。
   */
  async reopenCurrentSession(target?: string): Promise<void> {
    NetTrace.streamReopen();
    this.pushLinkEvent('重新打开会话流（累计 ' + NetTrace.stats().streamReopens + ' 次）');
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      return;
    }
    const sessionId: string = target !== undefined && target.length > 0 ? target : this.currentSessionId;
    if (sessionId.length === 0) {
      // 连会话都没选中：重新拉一次列表并挑一个
      await this.loadSessionsAfterConnect();
      return;
    }
    if (this.busy) {
      return;
    }
    this.setBusy(true);
    this.errorMsg = '';
    this.clearRetry();
    this.notify();
    try {
      let title: string = this.currentSessionTitle;
      for (const session of this.sessions) {
        if (session.sessionId === sessionId) {
          title = sessionTitle(session);
          break;
        }
      }
      await this.openSessionInternal(harness, sessionId, title);
      this.rememberRecentSession(sessionId);
      this.hydrateHistoryImages().catch(() => undefined);
      logInfo('session reopened -> ' + sessionId);
    } catch (error) {
      const text: string = errorMessage(error);
      logWarn('reopen session failed: ' + text);
      this.nudgeLink();
      this.errorMsg = this.sessionStreamHint(error);
      this.setRetry(isTransportFailure(error) ? '重连并重新打开' : '重新打开会话', () => {
        if (isTransportFailure(error)) {
          this.reconnectAndReopen(sessionId);
        } else {
          this.reopenCurrentSession(sessionId);
        }
      });
    }
    this.setBusy(false);
    this.notify();
  }

  /**
   * 传输层已经不健康（TURN 半开、中继换节点、数据面 stall）时：
   * 直接换一条新连接，再用 pendingResumeSessionId 回到同一个会话。
   * 光重开流只会一遍遍失败，用户看到的就是「点了没用」。
   */
  async reconnectAndReopen(sessionId: string): Promise<void> {
    if (this.lastDeviceId.length === 0) {
      return;
    }
    this.pendingResumeSessionId = sessionId.length > 0 ? sessionId : this.currentSessionId;
    this.pendingResumeKey = this.sessionKey(this.pendingResumeSessionId);
    NetTrace.streamReopen();
    this.reconnecting = true;
    this.errorMsg = '';
    this.clearRetry();
    this.pushLinkEvent('会话流失败 → 重连并重新打开');
    this.teardownConnection();
    this.notify();
    await this.connectDevice(this.lastDeviceId);
  }

  /** 主动体检一次链路：会话流/RPC 失败时先用它把半开连接判死，别干等看门狗。 */
  private nudgeLink(): void {
    const relay: RelayTransport | undefined = this.activeRelay;
    if (relay === undefined) {
      return;
    }
    try {
      relay.recheckLink();
    } catch (error) {
      logWarn('recheck link failed');
    }
  }

  /** 会话流失败时给用户看的文案：区分「传输断了」和「主机拒绝」。 */
  private sessionStreamHint(error: Object): string {
    const text: string = errorMessage(error);
    if (isTransportFailure(error)) {
      return '会话流断了（传输层已不可用）：点「重连并重新打开」换一条链路再进来，'
        + '不用退出 App。原始错误：' + text;
    }
    return '打开会话失败：' + text;
  }

  /** 命令可能已执行，即使回执丢失也不能再按普通 Prompt 发送。 */
  private async executeSlashCommand(harness: HarnessAlphaClient, sessionId: string,
    line: string): Promise<void> {
    this.clearRetry();
    this.errorMsg = '';
    try {
      const result: Record<string, Object> | undefined = await harness.commandsExecute(sessionId, line);
      if (this.harness !== harness || this.currentSessionId !== sessionId) return;
      const reply: Record<string, Object> | undefined = result === undefined
        ? undefined : asRecord(result['result']) ?? result;
      const kind: string = reply === undefined ? '' : jsonStr(reply, 'kind', '');
      const text: string = commandReplyText(result);
      if (kind !== 'success') {
        this.errorMsg = kind === 'error' && text.length > 0 ? text : t('未能确认命令结果，请先检查会话状态。');
      } else {
        const item: ChatItem = new ChatItem();
        item.id = `cmd:${randomId()}`;
        item.kind = 'assistant';
        item.role = 'assistant';
        item.text = text.length > 0 ? text : '已执行 ' + line.split(' ')[0];
        item.sessionId = sessionId;
        item.timestamp = Date.now();
        this.messages = this.messages.concat([item]);
      }
    } catch (error) {
      if (this.harness !== harness || this.currentSessionId !== sessionId) return;
      this.errorMsg = error instanceof Error ? errorMessage(error) : t('未能确认命令结果，请先检查会话状态。');
    }
    this.notify();
  }

  /** 载入 Host 工作区列表。 */
  async loadWorkspaces(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      return;
    }
    const host: string = this.lastDeviceId;
    try {
      const snapshot: HarnessWorkspaceSnapshot = await harness.workspaceList();
      // 晚到的响应可能来自已经切走/重连前的主机：既不覆盖当前列表，也不写进新主机的快照。
      if (this.harness !== harness || this.lastDeviceId !== host) {
        return;
      }
      this.workspaces = snapshot.items;
      this.persistWorkspaceSnapshot(host, snapshot.items);
      this.archivedSessionIds = snapshot.archivedSessionIds;
      this.pinnedSessionIds = snapshot.pinnedSessionIds;
      this.notify();
      this.ensureArchivedSessionsLoaded().catch(() => undefined);
    } catch (error) {
      logWarn('workspace/list unavailable');
    }
  }

  /**
   * `plugin.route.call` 的一条 Bot 路由。主机对 endpoint 有编译期白名单，
   * 未知名字会在路由层就报 INVALID_MESSAGE，所以这里先自己挡一道。
   */
  private async botRoute(endpoint: string, payload: Record<string, Object | null> | null): Promise<Object> {
    const core = this.core;
    if (core === undefined || this.phase !== PHASE_CHAT || this.reconnecting) {
      throw new Error('BOT_DISCONNECTED');
    }
    if (this.hostFeatures?.capabilities.includes('plugin.route.v1') !== true) {
      throw new Error('BOT_UNSUPPORTED');
    }
    const body: Record<string, Object | null> = { 'endpoint': endpoint, 'payload': payload };
    const request: Record<string, Object> = { 'route': 'api/bot', 'body': body };
    const value = await core.rpc('plugin.route.call', request);
    if (core !== this.core || this.reconnecting || this.phase !== PHASE_CHAT) {
      throw new Error('BOT_DISCONNECTED');
    }
    return value;
  }

  async loadBotCatalog(): Promise<BotCatalog> {
    const request = ++this.botCatalogRequest;
    this.botCatalog = undefined;
    const catalog = parseBotCatalog(await this.botRoute('state', null));
    if (request !== this.botCatalogRequest) throw new Error('BOT_DISCONNECTED');
    this.botCatalog = catalog;
    return catalog;
  }

  // A drawer is navigation only. Remember which route owns a selected Bot
  // session, even when the drawer closes or the same Host reconnects.
  openBotSession(row: BotCatalogRow): void {
    const key = this.sessionKey(row.sessionId);
    const match = this.botCatalog?.rows.find(candidate => candidate.id === row.id
      && candidate.sessionId === row.sessionId && candidate.room === row.room);
    if (!key || this.reconnecting || this.phase !== PHASE_CHAT || match === undefined) return;
    const target = new BotCatalogRow();
    target.id = match.id;
    target.name = match.name;
    target.room = match.room;
    target.sessionId = match.sessionId;
    this.botTargets.set(key, target);
    if (row.sessionId === this.currentSessionId) this.notify();
    else this.openSession(row.sessionId);
  }

  currentBot(): BotCatalogRow | undefined {
    return this.botTargets.get(this.sessionKey(this.currentSessionId));
  }

  botIsReadOnly(): boolean {
    return this.botCatalog !== undefined && this.botCatalog.readOnly.length > 0;
  }

  botSending(): boolean {
    return this.pendingBotSends.has(this.currentComposer());
  }

  canSendBotMessage(row: BotCatalogRow): boolean {
    const catalog = this.botCatalog;
    return !this.reconnecting && this.phase === PHASE_CHAT && this.currentBot() === row
      && catalog !== undefined && catalog.readOnly.length === 0
      && catalog.rows.some(candidate => candidate.id === row.id && candidate.room === row.room
        && candidate.sessionId === row.sessionId);
  }

  /**
   * 给 Bot 发一条文字。报文里的 sessionId 是 **bot/room 名册 id**，不是 Harness 会话 id
   * （见 app-core `botMessageRequest`）；回执只表示主机收下了，回复走会话流。
   * Bot send 不带 requestId，只有会话流能确定用户消息，避免重复插入气泡。
   * 返回 true 仅表示可以清空提交时的草稿，不能据此自动重发。
   */
  async sendBotMessage(row: BotCatalogRow, text: string, quotes: string[] = []): Promise<boolean> {
    const trimmed = composePromptWithQuotes(quotes, text).trim();
    if (!this.canSendBotMessage(row) || row.id.length === 0 || trimmed.length === 0) {
      return false;
    }
    const harness = this.harness;
    if (harness === undefined || row.sessionId.length === 0 || row.sessionId !== this.currentSessionId) {
      return false;
    }
    const target = this.currentComposer();
    if (this.pendingBotSends.has(target)) return false;
    this.pendingBotSends.add(target);
    try {
      // 先落盘尚未防抖保存的末尾输入。只有主机确认接收且草稿未被替换，才清空输入框。
      this.saveComposerDraft(target, text, quotes);
      this.errorMsg = '';
      this.notify();
      const payload: Record<string, Object | null> = { 'sessionId': row.id, 'text': trimmed };
      const value = await this.botRoute('send', payload);
      const envelope = asRecord(asRecord(value)?.['json']);
      if (asRecord(value)?.['status'] !== 200 || envelope === undefined || envelope['ok'] !== true) {
        const error = asRecord(envelope?.['error']) ?? {};
        throw new Error(jsonStr(error, 'code', '') === 'bot/stale' ? 'BOT_STALE' : 'BOT_UNAVAILABLE');
      }
      if (this.harness !== harness || !this.isCurrentComposer(target)
        || this.draftStore.textOf(target.key) !== (text.trim() ? text : '')
        || JSON.stringify(this.draftStore.quotesOf(target.key)) !== JSON.stringify(quotes)) return false;
      this.saveComposerDraft(target, '', []);
      return true;
    } catch (error) {
      if (this.harness !== harness || !this.isCurrentComposer(target)) return false;
      this.errorMsg = error instanceof Error && error.message === 'BOT_STALE'
        ? t('Bot 名册已变化，请重新打开')
        : error instanceof Error && error.message === 'BOT_UNAVAILABLE'
          ? t('Bot 发送失败') : t('未能确认 Bot 是否收到消息，请先检查会话。');
      return false;
    } finally {
      this.pendingBotSends.delete(target);
      if (this.harness === harness && this.isCurrentComposer(target)) this.notify();
    }
  }

  /**
   * 当前会话的排队消息。主机的 `inbox` 投影是权威来源；本地刚排进去、主机还没
   * 采纳的那几条按 rpcId 补上，否则点完发送要等一次投影刷新才看得到。
   */
  queuedPrompts(): ChatItem[] {
    const out: ChatItem[] = [];
    const seen: Set<string> = new Set<string>();
    const settled: Set<string> = new Set<string>();
    for (const row of this.messages) {
      if (row.kind === 'user' && !row.id.startsWith('local:') && row.requestRpcId.length > 0) {
        settled.add(row.requestRpcId);
      }
    }
    let session: HarnessRemoteSession | undefined = undefined;
    for (const candidate of this.sessions) {
      if (candidate.sessionId === this.currentSessionId) {
        session = candidate;
        break;
      }
    }
    if (session !== undefined) {
      for (const prompt of session.queued) {
        if (settled.has(prompt.rpcId)) {
          continue;
        }
        if (prompt.rpcId.length > 0) {
          seen.add(prompt.rpcId);
        }
        const item: ChatItem = new ChatItem();
        item.queueItemId = prompt.id;
        item.id = prompt.id.length > 0 ? prompt.id : 'queued:' + prompt.rpcId;
        item.kind = 'user';
        item.role = 'user';
        item.text = prompt.preview;
        item.requestRpcId = prompt.rpcId;
        item.sessionId = this.currentSessionId;
        item.queued = true;
        out.push(item);
      }
    }
    for (const item of this.messages) {
      if (item.queued && (item.requestRpcId.length === 0 || !seen.has(item.requestRpcId))) {
        out.push(item);
      }
    }
    return out;
  }

  /** 把一条排队消息插队、立刻发出去。 */
  async steerQueued(item: ChatItem): Promise<void> {
    await this.updateQueued(item, 'steer');
  }

  /** 把一条排队消息从队列里撤掉。 */
  async removeQueued(item: ChatItem): Promise<void> {
    await this.updateQueued(item, 'remove');
  }

  private async updateQueued(item: ChatItem, kind: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    const itemId: string = item.queueItemId;
    if (harness === undefined || sessionId.length === 0 || sessionId !== item.sessionId
      || itemId.length === 0 || this.reconnecting || this.queueMutationPending) {
      return;
    }
    const session = this.sessions.find((entry: HarnessRemoteSession) => entry.sessionId === sessionId);
    if (session === undefined || !session.queued.some(prompt => prompt.id === itemId)) {
      return;
    }
    this.queueMutationPending = true;
    try {
      await harness.updateQueue(sessionId, itemId, kind);
    } catch (error) {
      if (this.harness === harness && this.currentSessionId === sessionId) {
        this.errorMsg = kind === 'steer' ? t('插队失败') : t('移出队列失败');
        this.refreshSessionsSoon();
        this.notify();
      }
      return;
    } finally {
      this.queueMutationPending = false;
    }
    if (this.harness !== harness) {
      return;
    }
    this.queueRevision++;
    for (const current of this.sessions) {
      if (current.sessionId === sessionId) {
        current.queued = current.queued.filter(prompt => prompt.id !== itemId);
      }
    }
    this.refreshSessionsSoon();
    if (this.currentSessionId !== sessionId) {
      return;
    }
    const next: ChatItem[] = [];
    for (const current of this.messages) {
      const sameRow: boolean = current.queued && current.id.startsWith('local:')
        && item.requestRpcId.length > 0 && current.requestRpcId === item.requestRpcId;
      if (!sameRow) {
        next.push(current);
        continue;
      }
      // 插队后这条会作为正常消息发出去，撤掉排队标记；移出则整条丢弃。
      if (kind === 'steer') {
        const updated = cloneItem(current);
        updated.queued = false;
        updated.queueItemId = '';
        updated.rev++;
        next.push(updated);
      }
    }
    this.messages = next;
    this.notify();
  }

  openTerminalSession(sessionId: string): TerminalSession | undefined {
    if (this.core === undefined || this.reconnecting || this.phase !== PHASE_CHAT
      || sessionId.length === 0 || sessionId !== this.currentSessionId) {
      return undefined;
    }
    const transferFrames = this.hostFeatures?.capabilities.includes('harness.remote.stream.transfer.v1') === true;
    return new TerminalSession(new RemoteGateway(this.core, transferFrames), sessionId);
  }

  supportsWorkspaceGit(): boolean {
    return this.harness?.supportsWorkspaceGit === true && !this.reconnecting;
  }

  supportsWorkspaceUpload(): boolean {
    return this.harness?.supportsWorkspaceUpload === true && !this.reconnecting;
  }

  /** 上传到当前会话工作区，返回主机提交后的相对路径。 */
  uploadWorkspaceFile(sessionId: string, name: string,
    read: (offset: number, length: number) => Uint8Array, totalBytes: number,
    onProgress?: (sent: number, total: number) => void): Promise<string> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || this.reconnecting || this.phase !== PHASE_CHAT) {
      return Promise.reject(new Error(t('未连接')));
    }
    return harness.uploadWorkspaceFile(sessionId, name, read, totalBytes, onProgress);
  }

  supportsDshWeb(): boolean {
    return (this.phase === PHASE_CHAT || this.phase === PHASE_DEVICES) && this.harness !== undefined
      && this.connectedDeviceId.length > 0 && !this.reconnecting
      && (this.hostFeatures?.capabilities.includes('dsh.web.v1') === true || this.canOpenLanWeb());
  }

  private canOpenLanWeb(): boolean {
    return this.activeRelay !== undefined && this.transportLabelFor(this.activeRelay) === 'lan'
      && this.hostFeatures?.capabilities.includes('dsh.web.lan.direct.v1') === true;
  }

  async openDshWeb(deviceId: string): Promise<DshWebGrant> {
    const core = this.core;
    const pending = this.webGrantOperation.then(async (): Promise<DshWebGrant> => {
      await this.releaseDshWebLease();
      if (core === undefined || core !== this.core || deviceId !== this.connectedDeviceId || !this.supportsDshWeb()) {
        throw new Error(t('未连接'));
      }
      if (this.canOpenLanWeb()) {
        const lease = new DshWebLan(core, () => core === this.core && this.canOpenLanWeb());
        this.lanWebLease = lease;
        try {
          return await lease.open();
        } catch (error) {
          await this.releaseDshWebLease();
          if (!(error instanceof RemoteClientError) || error.code !== 'FEATURE_NOT_SUPPORTED') {
            throw new Error('DSH_WEB_UNAVAILABLE');
          }
        }
      }
      if (core !== this.core || deviceId !== this.connectedDeviceId || this.reconnecting
        || this.hostFeatures?.capabilities.includes('dsh.web.v1') !== true) {
        throw new Error('DSH_WEB_UNAVAILABLE');
      }
      this.webLeaseCore = core;
      try {
        const result = await core.rpc('dsh.web.open', {});
        if (core !== this.core || deviceId !== this.connectedDeviceId || !this.supportsDshWeb()) {
          throw new Error('DSH_WEB_CONNECTION_CHANGED');
        }
        return parseDshWebGrant(result, Date.now());
      } catch (error) {
        if (error instanceof RemoteClientError && error.code !== 'RPC_TIMEOUT' && error.code !== 'CONNECTION_FAILED') {
          this.webLeaseCore = undefined;
        } else {
          await this.releaseDshWebLease();
        }
        throw new Error('DSH_WEB_UNAVAILABLE');
      }
    });
    this.webGrantOperation = pending.then(() => undefined, () => undefined);
    return pending;
  }

  closeDshWeb(): Promise<void> {
    const pending = this.webGrantOperation.then(() => this.releaseDshWebLease());
    this.webGrantOperation = pending;
    return pending;
  }

  private async releaseDshWebLease(): Promise<void> {
    const lan = this.lanWebLease;
    this.lanWebLease = undefined;
    await lan?.close();
    const core = this.webLeaseCore;
    this.webLeaseCore = undefined;
    if (core !== undefined) {
      await core.rpc('dsh.web.close', {}, 4000).catch(() => undefined);
    }
  }

  async hostPluginInventory(): Promise<HostPluginBundle[]> {
    const harness = this.harness;
    if (harness === undefined) {
      throw new Error(t('未连接'));
    }
    const inventory = await harness.pluginInventory();
    if (harness !== this.harness) {
      throw new Error(t('未连接'));
    }
    return inventory;
  }

  async saveHostPluginSettings(deviceId: string, form: PluginSettingsForm,
    operations: PluginSettingOperation[]): Promise<void> {
    const harness = this.harness;
    if (harness === undefined || this.connectedDeviceId !== deviceId || this.reconnecting || !form.writable) {
      throw new Error(t('未连接'));
    }
    await harness.saveHostPluginSettings(form.namespace, form.revision, operations);
  }

  async setHostPluginEnabled(deviceId: string, target: string, enabled: boolean, bundle: boolean): Promise<string> {
    const harness = this.harness;
    if (harness === undefined || this.connectedDeviceId !== deviceId || this.reconnecting) {
      throw new Error(t('未连接'));
    }
    return harness.setHostPluginEnabled(target, enabled, bundle);
  }

  async browseDirectory(path: string, sessionId: string = '', relativePath: string = ''): Promise<void> {
    const harness = this.harness;
    if (harness === undefined || path.length === 0 || (sessionId.length > 0 && sessionId !== this.currentSessionId)) {
      return;
    }
    const request = ++this.browseRequest;
    this.browsePath = path;
    this.directoryEntries = [];
    this.browseLoading = true;
    this.browseError = '';
    this.notify();
    try {
      const entries = sessionId.length > 0
        ? await harness.listSessionFiles(sessionId, relativePath)
        : await harness.listDirectory(path);
      if (request === this.browseRequest && harness === this.harness) {
        this.directoryEntries = entries;
      }
    } catch (error) {
      if (request === this.browseRequest && harness === this.harness) {
        this.browseError = errorMessage(error);
      }
    } finally {
      if (request === this.browseRequest) {
        this.browseLoading = false;
        this.notify();
      }
    }
  }

  /** 新建工作区并刷新列表。 */
  async createWorkspace(path: string, title: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || path.trim().length === 0) {
      return;
    }
    try {
      await harness.workspaceCreate(path.trim(), title.trim());
      await this.loadWorkspaces();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  /** 工作区重命名。 */
  async renameWorkspace(workspaceId: string, title: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || title.trim().length === 0) {
      return;
    }
    try {
      await harness.workspaceRename(workspaceId, title.trim());
      await this.loadWorkspaces();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  /** 删除工作区。 */
  async deleteWorkspace(workspaceId: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || workspaceId.length === 0) {
      return;
    }
    try {
      await harness.workspaceDelete(workspaceId);
      if (this.selectedWorkspaceId === workspaceId) {
        this.selectedWorkspaceId = '';
      }
      await this.loadWorkspaces();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  /** 选择新建会话使用的工作区；空字符串表示跟随当前会话。 */
  setSelectedWorkspace(workspaceId: string): void {
    this.selectedWorkspaceId = workspaceId;
    this.notify();
  }

  /**
   * 载入斜杠命令候选：主机命令清单 + 本会话技能目录，主机给不出命令则用内置兜底。
   *
   * 技能与命令同列，因为对用户它们都是 `/<名字>`；Android 侧也是把
   * `skills/list` 的结果直接并进 `/` 菜单。空 sessionId 时（还没开会话）
   * 拿不到技能，只出命令。
   */
  async loadSlashCommands(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    const collected: SlashCommand[] = [];
    let skillsFailed: boolean = false;
    if (harness !== undefined) {
      try {
        const items: Record<string, Object>[] = await harness.commandsList(sessionId);
        for (const item of items) {
          const name: string = jsonStr(item, 'name', '');
          const command: string = name.length > 0 ? name : jsonStr(item, 'command', '');
          if (command.length === 0) {
            continue;
          }
          const entry: SlashCommand = new SlashCommand();
          entry.name = command.startsWith('/') ? command : '/' + command;
          entry.description = jsonStr(item, 'description', jsonStr(item, 'title', ''));
          collected.push(entry);
        }
      } catch (error) {
        logWarn('commands/list unavailable');
      }
      if (sessionId.length > 0) {
        try {
          const skills: HarnessSkill[] = await harness.skillsList(sessionId);
          for (const skill of skills) {
            const entry: SlashCommand = new SlashCommand();
            entry.name = '/' + skill.name;
            // 非模型可调用的技能只能手打，加个前缀让用户分得出（对齐 Android skillUserOnly）。
            const suffix: string = skill.modelInvocable ? '' : t('仅手打') + ' · ';
            entry.description = suffix + skill.description;
            collected.push(entry);
          }
        } catch (error) {
          // 老插件没有 skills/list：没有技能列表也要能照常打命令。
          skillsFailed = true;
          logWarn('skills/list unavailable');
        }
      }
    }
    if (collected.length === 0) {
      collected.push(...builtinSlashCommands());
    }
    // 会话在拉取期间被切走：这份结果属于旧会话，丢掉，否则会用错目录覆盖新会话。
    if (this.currentSessionId !== sessionId) {
      return;
    }
    this.slashCommands = collected;
    this.slashCatalogSessionId = sessionId;
    this.skillsUnavailable = skillsFailed;
    this.notify();
  }

  /**
   * 打开 `/` 前调用：当前会话的候选还没拉过就拉一次。
   * 必须挡住并发——输入框每次按键都会调到这里，没有闸门就会连发好几对请求，
   * 先发的慢响应还可能晚到并覆盖掉新会话的结果。
   */
  async ensureSlashCommands(): Promise<void> {
    if (this.slashLoading) {
      return;
    }
    if (this.slashCommands.length > 0 && this.slashCatalogSessionId === this.currentSessionId) {
      return;
    }
    this.slashLoading = true;
    try {
      await this.loadSlashCommands();
    } finally {
      this.slashLoading = false;
    }
  }

  /** 切换「排队 / 插话」发送模式。 */
  setSteerMode(enabled: boolean): void {
    this.steerMode = enabled;
    this.notify();
  }

  /** 中断当前轮。 */
  async stopGeneration(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    try {
      await harness.sessionCancel(sessionId);
      this.generating = false;
      this.notify();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  /** 重命名当前会话。 */
  async renameCurrentSession(title: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    const trimmed: string = title.trim();
    if (harness === undefined || sessionId.length === 0 || trimmed.length === 0) {
      return;
    }
    try {
      await harness.sessionRename(sessionId, trimmed);
      if (this.harness !== harness) return;
      this.sessionCatalogRevision++;
      this.currentSessionTitle = trimmed;
      const next: HarnessRemoteSession[] = this.sessions.slice();
      for (const session of next) {
        if (session.sessionId === sessionId) {
          session.title = trimmed;
        }
      }
      this.sessions = next;
      this.notify();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  /**
   * 新建会话前收尾：当前会话一条消息都没有、也没在跑，就先归档，
   * 免得「新建」点几次就堆出一串空会话（主机列表会越来越难找）。
   */
  private archiveBlankCurrentSession(): void {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    if (this.messages.length > 0 || this.generating) {
      return;
    }
    let blank: boolean = false;
    let running: boolean = false;
    for (const session of this.sessions) {
      if (session.sessionId === sessionId) {
        blank = session.blank;
        running = session.running;
        break;
      }
    }
    if (!blank || running) {
      return;
    }
    logInfo('archive blank session before create: ' + sessionId);
    harness.sessionArchive(sessionId).then((ids: string[]) => {
      this.archivedSessionIds = ids;
      this.pinnedSessionIds = this.pinnedSessionIds.filter((id: string) => id !== sessionId);
      this.notify();
    }).catch((error: Error) => {
      logWarn('archive blank session failed');
    });
  }

  /**
   * 往更早翻一页历史（首屏只拉最近 30 条）。
   * 主机按 beforeSeq 返回，返回的条目拼到最前面；同一 seq 的重复条目会被丢掉。
   */
  async loadOlderHistory(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    if (!this.historyHasMore || this.loadingOlderHistory) {
      return;
    }
    let before: number = this.oldestHistorySeq;
    if (before < 0) {
      // 首屏没给出可用 seq（空会话、主机未回游标）：没有翻页锚点，收手
      this.historyHasMore = false;
      return;
    }
    this.loadingOlderHistory = true;
    this.notify();
    try {
      for (let index: number = 0; index < 3; index++) {
        const page: HistoryPage = await harness.sessionPage(sessionId, before, INITIAL_HISTORY_COUNT);
        if (this.currentSessionId !== sessionId || this.harness !== harness || this.oldestHistorySeq !== before) {
          break;
        }
        const older: ChatItem[] = foldHistory(page.entries);
        if (older.length > 0) {
          // 已经有的 seq 不再插一遍（翻页边界偶尔会重叠一两条）
          const seen: number[] = [];
          for (const item of this.messages) {
            if (item.seq > 0) {
              seen.push(item.seq);
            }
          }
          const kept: ChatItem[] = [];
          for (const item of older) {
            if (item.seq > 0 && seen.includes(item.seq)) {
              continue;
            }
            kept.push(item);
          }
          const merged: ChatItem[] = kept.concat(this.messages);
          this.messages = merged;
          this.rememberHistory(sessionId, merged);
          this.scheduleImageHydration();
        }
        const cut: number = page.compactOldestSeq ?? oldestSeqOf(page.entries);
        this.historyHasMore = page.hasMore && cut >= 0 && cut < before;
        if (cut >= 0 && cut < before) this.oldestHistorySeq = cut;
        this.clearRetry();
        logInfo('session/page before=' + before + ' -> ' + older.length + ' item(s), hasMore=' + page.hasMore);
        if (!this.historyHasMore || page.compactOldestSeq === undefined ||
          older.some((item: ChatItem) => item.kind === 'user' || item.kind === 'assistant')) break;
        before = cut;
      }
    } catch (error) {
      const text: string = errorMessage(error);
      logWarn('session/page failed: ' + text);
      if (text.indexOf('cursor') >= 0) {
        // 游标已经对不上（换会话 / 主机重放）：这次不翻，也不再拿错误条打扰用户
        this.historyHasMore = false;
      } else {
        this.errorMsg = text;
        this.setRetry('重新加载更早', () => {
          this.loadOlderHistory();
        });
      }
    }
    this.loadingOlderHistory = false;
    this.notify();
  }

  /**
   * 把当前会话拼成 Markdown（复制到剪贴板用）。
   * 只取已加载的部分：首屏 30 条 + 手动翻的更早历史；工具调用压成一行，不铺长参数。
   */
  sessionMarkdown(): string {
    const lines: string[] = [];
    const title: string = this.currentSessionTitle.length > 0 ? this.currentSessionTitle : '会话';
    lines.push('# ' + title);
    const meta: string[] = [];
    if (this.connectedHostName.length > 0) {
      meta.push('主机：' + this.connectedHostDisplayName());
    }
    if (this.currentSessionId.length > 0) {
      meta.push('会话：' + this.currentSessionId);
    }
    meta.push('导出：' + formatStamp(Date.now()));
    lines.push('');
    lines.push('> ' + meta.join(' · '));
    lines.push('');
    const out: string[] = [];
    for (const item of this.messages) {
      if (item.kind === 'user') {
        if (item.text.length === 0) {
          continue;
        }
        out.push('## 我 · ' + formatStamp(item.timestamp));
        out.push('');
        out.push(item.text);
        out.push('');
      } else if (item.kind === 'assistant') {
        if (item.text.length === 0) {
          continue;
        }
        out.push('## 助手 · ' + formatStamp(item.timestamp));
        out.push('');
        out.push(item.text);
        out.push('');
      } else if (item.kind === 'tool' || item.kind === 'toolrun') {
        const name: string = item.toolName.length > 0 ? item.toolName : 'tool';
        const state: string = item.toolState.length > 0 ? item.toolState : '';
        out.push('- `' + name + '`' + (state.length > 0 ? '（' + state + '）' : '')
          + (item.summary.length > 0 ? '：' + firstLineOf(item.summary) : ''));
      } else if (item.kind === 'notice') {
        if (item.text.length > 0) {
          out.push('> ⚠ ' + firstLineOf(item.text));
        }
      }
    }
    const body: string = out.join('\n').trim();
    lines.push(body.length > 0 ? body : '_（这段历史里没有可导出的正文）_');
    lines.push('');
    const markdown: string = lines.join('\n');
    logInfo('session markdown -> ' + markdown.length + ' chars');
    return markdown;
  }

  /**
   * 指定会话的 Markdown（会话行菜单用）。
   * 不是当前会话就先切过去——导出要靠已加载的历史，换会话再拼最稳。
   */
  async sessionMarkdownFor(sessionId: string): Promise<string> {
    if (sessionId.length === 0) {
      return '';
    }
    if (sessionId !== this.currentSessionId) {
      await this.openSession(sessionId);
    }
    return this.sessionMarkdown();
  }

  /** 会话列表密度。 */
  setLayoutDensity(value: number): void {
    this.layoutDensity = value;
    this.store.saveLayoutDensity(value).catch((error: Error) => {
      logWarn('save layout density failed');
    });
    this.notify();
  }

  /**
   * 切换连接方式（0 自动 / 1 TURN 优先 / 2 仅服务器中继）。
   * 已连接时立刻按新模式重连，与 Android 端「更改后重连生效」保持一致；
   * 只改未连接状态时仅落盘，下次连接生效。
   */
  async setTransportPreference(value: number): Promise<void> {
    const next: number = normalizeTransportPreference(value);
    const changed: boolean = next !== this.transportPreference;
    this.transportPreference = next;
    this.store.saveTransportPreference(next);
    this.notify();
    if (!changed) {
      return;
    }
    if (this.phase === PHASE_CONNECTING) {
      // 半路改了模式：先收掉这趟没完成的连接，再用新模式重来。
      this.cancelConnect();
    } else if (this.phase === PHASE_CHAT || this.reconnecting) {
      this.pushLinkEvent('连接方式已切换，正在重连');
      await this.reconnectAndReopen('');
      return;
    } else if (this.core !== undefined) {
      // 设备页但连接还活着（keep-alive）：拆掉旧连接，按新模式重建。
      this.teardownConnection();
      this.keepAliveDeviceId = '';
    } else {
      return;
    }
    if (this.lastDeviceId.length > 0) {
      this.pushLinkEvent('连接方式已切换，重新连接');
      await this.connectDevice(this.lastDeviceId);
    }
  }

  setSessionView(groupBy: string, orderBy: string, filterMode: string): void {
    if (groupBy !== 'workspace' && groupBy !== 'workspace-tree' && groupBy !== 'list') {
      return;
    }
    if (orderBy !== 'manual' && orderBy !== 'updated') {
      return;
    }
    if (filterMode !== 'hideArchived' && filterMode !== 'all' && filterMode !== 'archivedOnly') {
      return;
    }
    this.sessionGroupBy = groupBy;
    this.sessionOrderBy = orderBy;
    this.sessionFilterMode = filterMode;
    this.store.saveSessionView(groupBy, orderBy, filterMode);
    this.notify();
    if (filterMode === 'all' || filterMode === 'archivedOnly') {
      this.ensureArchivedSessionsLoaded().catch(() => undefined);
    }
  }

  /** 右侧详情栏开关。 */
  setShowInspector(value: boolean): void {
    this.showInspector = value;
    this.store.saveShowInspector(value).catch((error: Error) => {
      logWarn('save inspector pref failed');
    });
    this.notify();
  }

  /** 记住分栏宽度（拖完分隔条调用）；0 表示恢复默认宽度。 */
  setSplitWidth(width: number): void {
    const rounded: number = Math.round(width);
    // 0 是「恢复默认」的哨兵值：loadSplitWidth 也把 0 当默认，别在这里夹成 240。
    const clamped: number = rounded <= 0 ? 0 : Math.max(240, Math.min(460, rounded));
    this.splitWidth = clamped;
    this.store.saveSplitWidth(clamped).catch((error: Error) => {
      logWarn('save split width failed');
    });
    this.notify();
  }

  /** 归档指定会话（会话列表长按触发）。归档集合以主机回执为准。 */
  async archiveSession(sessionId: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    try {
      const archivedIds: string[] = await harness.sessionArchive(sessionId);
      if (this.harness !== harness) return;
      this.sessionCatalogRevision++;
      this.archivedSessionIds = archivedIds;
      // 归档同时会取消置顶，别让旧置顶留在本地
      this.pinnedSessionIds = this.pinnedSessionIds.filter((id: string) => id !== sessionId);
      if (this.currentSessionId === sessionId) {
        this.currentSessionId = '';
        this.currentSessionTitle = '';
        this.messages = [];
      }
      this.clearRetry();
      this.notify();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.setRetry('重新归档', () => {
        this.archiveSession(sessionId);
      });
      this.notify();
    }
  }

  /** 取消归档：把会话从归档集合里放回列表。 */
  async unarchiveSession(sessionId: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    try {
      const archivedIds: string[] = await harness.sessionUnarchive(sessionId);
      if (this.harness !== harness) return;
      this.sessionCatalogRevision++;
      this.archivedSessionIds = archivedIds;
      this.clearRetry();
      this.notify();
      if (!this.sessions.some((item: HarnessRemoteSession) => item.sessionId === sessionId)) {
        await this.refreshSessions();
      }
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.setRetry('重新取消归档', () => {
        this.unarchiveSession(sessionId);
      });
      this.notify();
    }
  }

  /** 置顶 / 取消置顶会话。 */
  async togglePinSession(sessionId: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    const pinned: boolean = this.isPinnedSession(sessionId);
    try {
      this.pinnedSessionIds = pinned
        ? await harness.sessionUnpin(sessionId)
        : await harness.sessionPin(sessionId);
      this.clearRetry();
      this.notify();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.setRetry(pinned ? '重新取消置顶' : '重新置顶', () => {
        this.togglePinSession(sessionId);
      });
      this.notify();
    }
  }

  isArchivedSession(sessionId: string): boolean {
    return this.archivedSessionIds.includes(sessionId);
  }

  isPinnedSession(sessionId: string): boolean {
    return this.pinnedSessionIds.includes(sessionId);
  }

  /** 归档当前会话并回到会话列表。 */
  async archiveCurrentSession(): Promise<void> {
    const sessionId: string = this.currentSessionId;
    if (sessionId.length === 0) {
      return;
    }
    await this.archiveSession(sessionId);
  }

  /** 全文搜索会话；空字符串表示退出搜索。 */
  async searchSessions(query: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const generation: number = ++this.searchGeneration;
    const trimmed: string = query.replace(/\0/g, '').trim();
    if (trimmed.length === 0) {
      this.searchResults = undefined;
      this.notify();
      return;
    }
    if (harness === undefined) {
      return;
    }
    try {
      const found: HarnessRemoteSession[] = await harness.sessionSearch(trimmed);
      if (generation !== this.searchGeneration || harness !== this.harness) return;
      const visible: HarnessRemoteSession[] = [];
      for (const session of found) {
        // 空白占位与 subagent 会话不参与搜索（对齐 Desktop/Android）。
        const catalog: HarnessRemoteSession | undefined = this.sessions.find(item => item.sessionId === session.sessionId);
        if (catalog !== undefined) {
          session.title = catalog.title;
          session.cwd = catalog.cwd;
          session.updatedAt = catalog.updatedAt;
          session.blank = catalog.blank;
          session.origin = catalog.origin;
          session.running = catalog.running;
        }
        if (isVisibleSession(session.sessionId, session.blank, session.origin, this.currentSessionId, trimmed)) {
          visible.push(session);
        }
      }
      this.searchResults = visible;
    } catch (error) {
      if (generation !== this.searchGeneration || harness !== this.harness) return;
      this.searchResults = [];
      this.errorMsg = errorMessage(error);
    }
    this.notify();
  }

  async openSearchResult(sessionId: string, query: string, snippet: string): Promise<string> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const pending: Promise<void> = this.openSession(sessionId);
    const generation: number = this.searchNavigationGeneration;
    await pending;
    const needle: string = query.replace(/\0/g, '').trim().toLowerCase();
    const context: string = snippet.replace(/^[…\s]+|[…\s]+$/g, '').toLowerCase();
    let fallback: string = '';
    while (harness === this.harness && generation === this.searchNavigationGeneration
      && sessionId === this.currentSessionId && needle.length > 0) {
      for (let index: number = this.messages.length - 1; index >= 0; index--) {
        const item: ChatItem = this.messages[index];
        if (item.kind !== 'user' && item.kind !== 'assistant') continue;
        const text: string = item.text.toLowerCase();
        if (!text.includes(needle)) continue;
        if (context.length === 0 || text.includes(context)) return item.id;
        if (fallback.length === 0) fallback = item.id;
      }
      if (!this.historyHasMore) return fallback;
      const before: number = this.oldestHistorySeq;
      await this.loadOlderHistory();
      if (before === this.oldestHistorySeq) return fallback;
    }
    return '';
  }

  /** 读取当前会话的上下文占用与用量。 */
  async refreshProjections(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    try {
      // 主机返回 { asOfSeq, values }；上下文占用在 values 里，键名随版本可能不同，
      // 因此这里按「任何带 percent 的对象」扫描，取第一个有效值。
      const raw: Record<string, Object> = await harness.sessionProjections(sessionId);
      const values: Record<string, Object> | undefined = asRecord(raw['values']);
      const percent: number = values !== undefined ? findPercent(values) : findPercent(raw);
      this.contextPercent = percent > 0 ? percent : 0;
      this.notify();
    } catch (error) {
      // 投影是锦上添花，失败不打扰用户。
      logWarn('projections unavailable');
    }
  }

  /** 拉取模型目录并解析成可选列表。 */
  async refreshModelCatalog(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      return;
    }
    try {
      const raw: Record<string, Object> = await harness.modelCatalog();
      if (this.harness !== harness) {
        return;
      }
      this.modelCatalogRaw = raw;
      const options: ModelOption[] = [];
      const groups: Object[] | undefined = asArray(raw['groups']);
      if (groups !== undefined) {
        for (const groupValue of groups) {
          const group: Record<string, Object> | undefined = asRecord(groupValue);
          if (group === undefined) {
            continue;
          }
          const providerId: string = jsonStr(group, 'id', '');
          const models: Object[] | undefined = asArray(group['models']);
          if (models === undefined) {
            continue;
          }
          for (const modelValue of models) {
            const model: Record<string, Object> | undefined = asRecord(modelValue);
            if (model === undefined) {
              continue;
            }
            const option: ModelOption = new ModelOption();
            option.provider = providerId;
            option.model = jsonStr(model, 'id', '');
            option.name = jsonStr(model, 'name', option.model);
            option.description = jsonStr(model, 'description', '');
            const reasoning: Record<string, Object> | undefined = asRecord(model['reasoning']);
            if (reasoning !== undefined) {
              const efforts: Object[] | undefined = asArray(reasoning['efforts']);
              if (efforts !== undefined) {
                for (const effortValue of efforts) {
                  const effort: Record<string, Object> | undefined = asRecord(effortValue);
                  if (effort !== undefined) {
                    const id: string = jsonStr(effort, 'id', '');
                    if (id.length > 0) {
                      option.efforts.push(id);
                    }
                  }
                }
              }
            }
            if (option.model.length > 0) {
              options.push(option);
            }
          }
        }
      }
      this.modelOptions = options;
      // 目录刷新不能覆盖已选模型：选择框每次打开都会刷目录，无条件套默认值会把用户
      // 选的模型打回默认（接着选推理等级就变成「默认模型 @ 新等级」）。
      const known: boolean = keepModelSelection(this.currentModelSessionId,
        this.currentSessionId, this.currentModelLabel);
      const fallback: Record<string, Object> | undefined = asRecord(raw['default']);
      if (!known && fallback !== undefined) {
        const defaultModel: string = jsonStr(fallback, 'model', '');
        if (defaultModel.length > 0) {
          this.currentModelLabel = defaultModel;
          this.currentModelProvider = jsonStr(fallback, 'provider', '');
          this.currentModelEffort = jsonStr(fallback, 'reasoningEffort', '');
          this.currentModelSessionId = this.currentSessionId;
        }
      }
      const failures: Object[] | undefined = asArray(raw['failures']);
      if (failures !== undefined) {
        for (const failureValue of failures) {
          const failure: Record<string, Object> | undefined = asRecord(failureValue);
          if (failure !== undefined) {
            logWarn('model catalog provider failed');
          }
        }
      }
      logInfo('model catalog: options=' + options.length
        + ' current=' + this.currentModelProvider + '/' + this.currentModelLabel
        + (this.currentModelEffort.length > 0 ? ' @' + this.currentModelEffort : ''));
      this.modelCatalogLoaded = options.length > 0;
      this.notify();
    } catch (error) {
      logWarn('model catalog unavailable');
    }
  }

  /** 切换当前会话的权限预设。 */
  async selectPermission(preset: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    try {
      // DSH 的 session API 没有 selectPermission（只在 create 时能指定），运行期切换走内置命令
      const result: Record<string, Object> | undefined =
        await harness.commandsExecute(sessionId, '/permission ' + preset);
      const text: string = commandReplyText(result);
      logInfo('permission switch completed');
      if (text.indexOf('unknown preset') >= 0) {
        this.errorMsg = text;
        this.parsePermissionOptions(text);
        this.notify();
        return;
      }
      this.permissionPreset = preset;
      this.errorMsg = '';
      this.notify();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  private sessionAttachments(): Map<string, string> {
    const key = this.sessionKey(this.currentSessionId);
    if (this.attachmentScope !== key) {
      this.attachmentScope = key;
      this.attachmentCache = new Map<string, string>();
    }
    return this.attachmentCache;
  }

  imageFor(attachmentId: string): string {
    return this.sessionAttachments().get(attachmentId) ?? '';
  }

  /** 读一次 `/permission`（不带参数）：回执带当前值与可选项，用来把面板铺对。 */
  async refreshPermissionState(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    try {
      const result: Record<string, Object> | undefined =
        await harness.commandsExecute(sessionId, '/permission');
      const text: string = commandReplyText(result);
      logInfo('permission state received');
      const at: number = text.indexOf('current preset ');
      if (at >= 0) {
        const tail: string = text.substring(at + 'current preset '.length);
        const space: number = tail.indexOf(' ');
        const current: string = space >= 0 ? tail.substring(0, space) : tail;
        if (current.length > 0) {
          this.permissionPreset = current;
        }
      }
      this.parsePermissionOptions(text);
      this.notify();
    } catch (error) {
      logWarn('permission state unavailable');
    }
  }

    /** 从 `(available: a, b, c)` 里取可选项。 */
  private parsePermissionOptions(text: string): void {
    const at: number = text.indexOf('(available: ');
    if (at < 0) {
      return;
    }
    const tail: string = text.substring(at + '(available: '.length);
    const close: number = tail.indexOf(')');
    const body: string = close >= 0 ? tail.substring(0, close) : tail;
    const names: string[] = [];
    for (const piece of body.split(',')) {
      const name: string = piece.trim();
      if (name.length > 0 && !names.includes(name)) {
        names.push(name);
      }
    }
    if (names.length > 0) {
      this.permissionOptions = names;
    }
  }

  /** 切换当前会话的模型。 */
  async selectModel(provider: string, model: string, reasoningEffort: string): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    try {
      await harness.selectModel(sessionId, provider, model, reasoningEffort);
      this.currentModelLabel = model;
      this.currentModelProvider = provider;
      this.currentModelEffort = reasoningEffort;
      this.currentModelSessionId = sessionId;
      logInfo('model selected: ' + provider + '/' + model
        + (reasoningEffort.length > 0 ? ' @' + reasoningEffort : ''));
      this.notify();
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  /** 从当前会话的某条消息处分叉出新会话并切过去。 */
  async forkCurrentSession(atSeq: number): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    try {
      const forkedId: string = await harness.sessionFork(sessionId, atSeq);
      await this.refreshSessionsSoon();
      await this.openSession(forkedId);
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  async sendPrompt(text: string, images: PromptImagePart[] = []): Promise<void> {
    const trimmed: string = text.trim();
    if (this.currentBot() !== undefined || (trimmed.length === 0 && images.length === 0)) {
      return;
    }
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (this.phase !== PHASE_CHAT || this.reconnecting || harness === undefined || sessionId.length === 0) {
      return;
    }
    const requestId: string = randomId();
    const item: ChatItem = new ChatItem();
    item.id = `local:${requestId}`;
    item.kind = 'user';
    item.role = 'user';
    item.text = trimmed;
    item.requestRpcId = requestId;
    item.sessionId = sessionId;
    item.timestamp = Date.now();
    if (images.length > 0) {
      const previews: string[] = [];
      for (const image of images) {
        previews.push(image.base64);
      }
      item.images = previews;
    }
    // 以 / 开头且未生成中的单行输入，先按斜杠命令交给主机执行。
    if (images.length === 0 && trimmed.startsWith('/') && !trimmed.includes('\n') && !this.generating) {
      this.messages = this.messages.concat([item]);
      await this.executeSlashCommand(harness, sessionId, trimmed);
      return;
    }
    // 本轮还在跑、又是排队模式：这条只是排进主机队列，尚未送出去。
    // 判据不能只看本地的 generating：上一轮刚结束时它可能已经回落，而主机那边
    // 还在收尾。会话自己的 running 才是权威。
    let sessionRunning: boolean = this.generating;
    for (const candidate of this.sessions) {
      if (candidate.sessionId === sessionId && candidate.running) {
        sessionRunning = true;
        break;
      }
    }
    item.queued = !this.steerMode && sessionRunning;
    await this.submitPrompt(harness, item, images, this.steerMode ? 'steer' : 'queue');
  }

  private confirmPrompt(sessionId: string, rpcId: string): void {
    const attempt = this.promptAttempts.get(rpcId);
    if (attempt && attempt.item.sessionId === sessionId && attempt.harness === this.harness
      && attempt.scope === this.sessionKey(sessionId)) this.promptAttempts.delete(rpcId);
  }

  private promptConfirmed(item: ChatItem): boolean {
    // Both a user/message and an authoritative queue entry acknowledge ownership.
    return (this.currentSessionId === item.sessionId && this.messages.some((row: ChatItem) =>
      row.kind === 'user' && row.requestRpcId === item.requestRpcId && row.id !== item.id))
      || this.sessions.some(session => session.sessionId === item.sessionId
        && session.queued.some(prompt => prompt.rpcId === item.requestRpcId));
  }

  private visibleFailures(): PromptAttempt[] {
    const attempts: PromptAttempt[] = [];
    if (this.promptAttempts.size === 0 || this.phase !== PHASE_CHAT || this.reconnecting
      || this.currentBot() !== undefined) return attempts;
    const scope = this.sessionKey(this.currentSessionId);
    this.promptAttempts.forEach((attempt: PromptAttempt) => {
      if (attempt.failure && attempt.harness === this.harness && attempt.scope === scope
        && attempt.item.sessionId === this.currentSessionId) attempts.push(attempt);
    });
    return attempts;
  }

  failedPrompts(): FailedPromptRow[] {
    return this.visibleFailures().map(attempt => attempt.failure!);
  }

  discardFailedPrompt(key: string): void {
    if (this.takePromptFailure(key)) this.notify();
  }

  retryFailedPrompt(key: string): void {
    const attempt = this.takePromptFailure(key);
    if (attempt) this.submitPrompt(attempt.harness, attempt.item, attempt.images, attempt.mode);
  }

  private takePromptFailure(key: string): PromptAttempt | undefined {
    const attempt = this.visibleFailures().find(a => a.failure?.key === key);
    // Consume before sending. A stale tap cannot resubmit a newer failure of the same RPC.
    if (attempt) this.promptAttempts.delete(attempt.item.requestRpcId);
    return attempt;
  }

  private async submitPrompt(harness: HarnessAlphaClient, item: ChatItem, images: PromptImagePart[],
    mode: string): Promise<void> {
    const scope = this.sessionKey(item.sessionId);
    const owner = (): boolean => this.harness === harness && this.sessionKey(item.sessionId) === scope;
    const current = (): boolean => owner() && this.currentSessionId === item.sessionId && this.currentBot() === undefined;
    if (!current() || this.phase !== PHASE_CHAT || this.reconnecting || this.promptConfirmed(item)) return;
    const attempt: PromptAttempt = { harness, scope, item, images, mode };
    this.promptAttempts.set(item.requestRpcId, attempt);
    this.messages = this.messages.concat([item]);
    this.generating = true;
    this.notify();
    try {
      await harness.sessionPrompt(item.sessionId, item.text, item.requestRpcId, mode, images);
      if (this.promptAttempts.get(item.requestRpcId) === attempt) this.promptAttempts.delete(item.requestRpcId);
      if (current()) this.refreshSessionsSoon();
    } catch (error) {
      // A queue snapshot or user/message may have already confirmed this exact RPC.
      if (this.promptAttempts.get(item.requestRpcId) !== attempt) return;
      this.promptAttempts.delete(item.requestRpcId);
      if (!owner() || this.promptConfirmed(item)) return;
      const row = new FailedPromptRow();
      row.key = item.requestRpcId + ':' + (++this.failureSequence);
      row.text = item.text;
      row.imageCount = images.length;
      row.error = error instanceof Error ? errorMessage(error) : t('发送失败');
      attempt.failure = row;
      this.promptAttempts.set(item.requestRpcId, attempt);
      if (!current()) return;
      this.generating = false;
      this.messages = this.messages.filter((saved: ChatItem) => saved.id !== item.id);
      this.notify();
    }
  }

  /** 下一个 tick 再补水，避免每个事件都触发一轮 RPC。 */
  private scheduleImageHydration(): void {
    if (this.imageHydrateScheduled) {
      return;
    }
    const cache = this.sessionAttachments();
    let needed: boolean = false;
    for (const item of this.messages) {
      if (item.kind !== 'user') {
        continue;
      }
      for (const id of item.imageAttachmentIds) {
        if (!cache.has(id)) {
          needed = true;
          break;
        }
      }
      if (needed) {
        break;
      }
    }
    if (!needed) {
      return;
    }
    this.imageHydrateScheduled = true;
    setTimeout(() => {
      this.imageHydrateScheduled = false;
      this.hydrateHistoryImages().catch(() => undefined);
    }, 60);
  }

  /**
   * 历史图片按需补字节：`user/message` 只带 attachmentId，
   * 逐张调 `session/attachment` 拉回 base64 填进对应气泡（失败就标记，别反复问主机）。
   */
  private async hydrateHistoryImages(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0) {
      return;
    }
    const cache = this.sessionAttachments();
    if (!this.attachmentScope) return;
    const current = (): boolean => this.harness === harness && cache === this.sessionAttachments();
    for (let guard = 0; guard < 24 && current(); guard += 1) {
      let attachmentId: string = '';
      let attachmentRef: Record<string, Object> | undefined = undefined;
      for (const item of this.messages) {
        if (item.kind !== 'user' || item.imageAttachmentIds.length === 0) {
          continue;
        }
        for (let i = 0; i < item.imageAttachmentIds.length; i += 1) {
          const id: string = item.imageAttachmentIds[i];
          if (cache.has(id)) {
            continue;
          }
          attachmentId = id;
          attachmentRef = parseAttachmentRef(i < item.imageRefs.length ? item.imageRefs[i] : '');
          break;
        }
        if (attachmentId.length > 0) {
          break;
        }
      }
      if (attachmentId.length === 0) {
        return;
      }
      cache.set(attachmentId, '');
      try {
        const body = await harness.sessionAttachment(sessionId, attachmentId, attachmentRef);
        if (!current()) return;
        cache.set(attachmentId, body);
      } catch (error) {
        if (!current()) return;
        logWarn('history image fetch failed');
        if (errorMessage(error).toLowerCase().indexOf('attachment') >= 0) {
          this.pushLinkEvent('图片附件读取失败（可能是 Host 版本要求完整引用）');
        }
        continue;
      }
      // 本地预览仅属于原消息，不能按位置猜测附件 ID，也不能与主机重编码的字节拼接。
      const next: ChatItem[] = this.messages.slice();
      let changed: boolean = false;
      for (let i = 0; i < next.length; i += 1) {
        const item: ChatItem = next[i];
        if (!item.imageAttachmentIds.includes(attachmentId)) {
          continue;
        }
        const updated: ChatItem = cloneItem(item);
        updated.rev += 1;
        next[i] = updated;
        changed = true;
      }
      if (changed) {
        this.messages = next;
        this.notify();
      }
    }
  }

  async cancel(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined || sessionId.length === 0 || !this.generating) {
      return;
    }
    try {
      await harness.sessionCancel(sessionId);
    } catch (error) {
      this.errorMsg = errorMessage(error);
      this.notify();
    }
  }

  async respondApproval(item: ChatItem, allowed: boolean): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || item.kind !== 'approval' || item.approvalOutcome.length > 0) {
      return;
    }
    const outcome: string = allowed ? 'allowed-once' : 'rejected';
    this.busyAction = `approval:${item.id}`;
    this.errorMsg = '';
    this.notify();
    try {
      await harness.respondApproval(item.frameRpcId, item.sessionId, item.approvalId, outcome);
    } catch (error) {
      this.errorMsg = errorMessage(error);
    }
    this.busyAction = '';
    this.notify();
  }

  toggleQuestionOption(item: ChatItem, question: ChatQuestion, label: string): void {
    if (item.kind !== 'question' || item.questionOutcome.length > 0) {
      return;
    }
    const next: ChatItem[] = this.messages.slice();
    const index: number = next.indexOf(item);
    if (index < 0) {
      return;
    }
    const updated: ChatItem = cloneItem(item);
    const clonedQuestions: ChatQuestion[] = [];
    for (const source of updated.questions) {
      const copy: ChatQuestion = new ChatQuestion();
      copy.id = source.id;
      copy.question = source.question;
      copy.detail = source.detail;
      copy.header = source.header;
      copy.options = source.options.slice();
      copy.multiSelect = source.multiSelect;
      copy.selectedLabels = source.selectedLabels.slice();
      clonedQuestions.push(copy);
    }
    for (const copy of clonedQuestions) {
      if (copy.id !== question.id) {
        continue;
      }
      const position: number = copy.selectedLabels.indexOf(label);
      if (copy.multiSelect) {
        if (position >= 0) {
          copy.selectedLabels.splice(position, 1);
        } else {
          copy.selectedLabels.push(label);
        }
      } else {
        if (position >= 0) {
          copy.selectedLabels = [];
        } else {
          copy.selectedLabels = [label];
        }
      }
      break;
    }
    updated.questions = clonedQuestions;
    updated.rev += 1;
    next[index] = updated;
    this.messages = next;
    this.notify();
  }

  async submitQuestion(item: ChatItem): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || item.kind !== 'question' || item.questionOutcome.length > 0) {
      return;
    }
    const answers: Object[] = [];
    for (const question of item.questions) {
      const selected: Object[] = [];
      for (const label of question.selectedLabels) {
        selected.push(label);
      }
      const answer: Record<string, Object> = {
        'id': question.id,
        'selected': selected
      };
      answers.push(answer);
    }
    const value: Record<string, Object> = { 'answers': answers };
    this.busyAction = `question:${item.id}`;
    this.errorMsg = '';
    this.notify();
    try {
      await harness.respondQuestion(item.frameRpcId, item.sessionId, value);
    } catch (error) {
      this.errorMsg = errorMessage(error);
    }
    this.busyAction = '';
    this.notify();
  }

  refreshSessionsSoon(): void {
    if (this.refreshTimer >= 0) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = -1;
      this.refreshSessions();
    }, 300);
  }

  /**
   * 用主机的队列投影纠正本地乐观行。
   *
   * `item.queued` 原来是发出去那一刻按「本轮在不在跑」算的，这个判断在别人的
   * 轮次上并不可靠：桌面上先开跑的任务，手机这边的 `running` 可能还没收到，
   * 于是这条消息被当成普通消息直接进了内容区，排队条里也看不到、没法插队。
   * 主机 `inbox.next-turn` 才是「是否还在队列里」的权威，每次拿到会话列表就按
   * rpcId 对一次账。
   */
  private reconcileQueuedWithInbox(): void {
    if (this.promptAttempts.size > 0) {
      for (const session of this.sessions) {
        for (const prompt of session.queued) this.confirmPrompt(session.sessionId, prompt.rpcId);
      }
    }
    if (this.messages.length === 0) {
      return;
    }
    const occurrences: Map<string, string> = new Map<string, string>();
    let queuedIds: Set<string> | undefined = undefined;
    for (const session of this.sessions) {
      if (session.sessionId !== this.currentSessionId) {
        continue;
      }
      if (!session.hasQueueSnapshot) return;
      queuedIds = new Set<string>();
      for (const prompt of session.queued) {
        if (prompt.rpcId.length > 0) {
          queuedIds.add(prompt.rpcId);
          occurrences.set(prompt.rpcId, prompt.id);
        }
      }
      break;
    }
    // 拿不到这台会话的投影就不动：没有依据的「清标记」会让消息在排队条和
    // 内容区之间来回跳。
    if (queuedIds === undefined) {
      return;
    }
    let changed: boolean = false;
    const next: ChatItem[] = [];
    for (const item of this.messages) {
      if (item.kind !== 'user' || !item.id.startsWith('local:') || item.requestRpcId.length === 0) {
        next.push(item);
        continue;
      }
      // 已经采纳过的队列项消失即丢弃乐观行。若主机已执行，user/message 会补回正式消息。
      const occurrence: string = occurrences.get(item.requestRpcId) ?? '';
      if (item.queueItemId.length > 0 && !queuedIds.has(item.requestRpcId)) {
        changed = true;
        continue;
      }
      const target: boolean = keepQueuedUnlessHostSaysIn(queuedIds, item.requestRpcId, item.queued);
      if (target === item.queued && item.queueItemId === occurrence) {
        next.push(item);
        continue;
      }
      const updated: ChatItem = cloneItem(item);
      updated.queued = target;
      updated.queueItemId = occurrence;
      updated.rev += 1;
      next.push(updated);
      changed = true;
    }
    if (changed) {
      this.messages = next;
    }
  }

  /**
   * Trust-on-first-use pin of the Host identity key (protocol §2 / §12.1): the Client must
   * keep a local Pinned Key record per Host, and a changed key for the same Host deviceId
   * aborts the connection to block man-in-the-middle attacks. The Noise IK handshake then
   * proves the pinned Host actually holds the matching private key. Returns the effective
   * pinned key so the secure handshake can enforce it as well.
   */
  private async enforceHostPin(host: AuthorizedPeerDevice): Promise<string> {
    const pins: Record<string, string> = this.store.loadHostPins();
    const pinned: string | undefined = pins[host.deviceId];
    if (pinned !== undefined) {
      if (pinned !== host.identityKey) {
        logError(`host identity key mismatch for ${host.deviceId}; aborting to prevent MITM`);
        throw new Error('主机身份公钥与本地固定记录不一致，为防中间人攻击已中断连接。若主机确已重置，请先清除本机固定记录后重试');
      }
      return pinned;
    }
    pins[host.deviceId] = host.identityKey;
    await this.store.saveHostPins(pins);
    logInfo(`pinned host identity key for ${host.deviceId}`);
    return host.identityKey;
  }

  /**
   * 记住上一次成功拉到的会话列表，并绑定当时的主机。
   * 用途：抖动导致列表拉不到时，侧栏还能显示上次的结果，
   * 而不是「会话列表加载失败 + 空白侧栏」让人以为会话没了。
   */
  private rememberSessions(sessions: HarnessRemoteSession[]): void {
    this.sessionsSnapshot = sessions;
    this.sessionsSnapshotHost = this.lastDeviceId;
  }

  /**
   * 把会话列表存成本地快照（只存侧栏要用的字段）。
   * 目的：启动或重连时列表能先画出来，不用干等主机那 3~9 秒的 session/list。
   */
  private persistSessionSnapshot(sessions: HarnessRemoteSession[]): void {
    const host: string = this.lastDeviceId;
    if (host.length === 0) {
      return;
    }
    const rows: Record<string, Object>[] = [];
    for (const item of sessions) {
      rows.push({
        'sessionId': item.sessionId,
        'title': item.title,
        'updatedAt': item.updatedAt,
        'running': item.running,
        'blank': item.blank,
        'cwd': item.cwd,
        'turns': item.turns,
        'contextPercent': item.contextPercent
      });
    }
    try {
      this.store.saveSessionSnapshot(JSON.stringify({ 'host': host, 'at': Date.now(), 'items': rows }));
    } catch (error) {
      logWarn('snapshot save failed');
    }
  }

  /** 读本地会话列表快照（启动预热用）；主机不一致或解析失败返回空数组。 */
  private loadSessionSnapshot(host: string): HarnessRemoteSession[] {
    const raw: string = this.store.loadSessionSnapshot(host);
    if (raw.length === 0) {
      return [];
    }
    const out: HarnessRemoteSession[] = [];
    try {
      const parsed: Record<string, Object> = JSON.parse(raw) as Record<string, Object>;
      const items: Object | undefined = parsed['items'];
      if (items === undefined || !Array.isArray(items)) {
        return [];
      }
      for (const entry of items as Object[]) {
        const row: Record<string, Object> = entry as Record<string, Object>;
        const session: HarnessRemoteSession = new HarnessRemoteSession();
        const id: Object | undefined = row['sessionId'];
        if (typeof id !== 'string' || id.length === 0) {
          continue;
        }
        session.sessionId = id;
        const title: Object | undefined = row['title'];
        session.title = typeof title === 'string' ? title : '';
        const updatedAt: Object | undefined = row['updatedAt'];
        session.updatedAt = typeof updatedAt === 'number' ? updatedAt : 0;
        session.running = row['running'] === true;
        session.blank = row['blank'] === true;
        const cwd: Object | undefined = row['cwd'];
        session.cwd = typeof cwd === 'string' ? cwd : '';
        const turns: Object | undefined = row['turns'];
        session.turns = typeof turns === 'number' ? turns : 0;
        const percent: Object | undefined = row['contextPercent'];
        session.contextPercent = typeof percent === 'number' ? percent : 0;
        out.push(session);
      }
    } catch (error) {
      return [];
    }
    return out;
  }

  /** 把工作区列表存成本地快照（只存侧栏分组要用的字段），首屏先画对分组。 */
  private persistWorkspaceSnapshot(host: string, workspaces: HarnessWorkspace[]): void {
    if (host.length === 0) {
      return;
    }
    const rows: Record<string, Object>[] = [];
    for (const item of workspaces) {
      rows.push({
        'workspaceId': item.workspaceId,
        'path': item.path,
        'title': item.title,
        'sessionIds': item.sessionIds.slice(),
        'updatedAt': item.updatedAt
      });
    }
    try {
      this.store.saveWorkspaceSnapshot(JSON.stringify({ 'host': host, 'at': Date.now(), 'items': rows }));
    } catch (error) {
      logWarn('workspace snapshot save failed');
    }
  }

  /** 读本地工作区快照（启动预热用）；没有快照、主机不一致或解析失败返回 undefined。 */
  private loadWorkspaceSnapshot(host: string): HarnessWorkspace[] | undefined {
    const raw: string = this.store.loadWorkspaceSnapshot(host);
    if (raw.length === 0) {
      return undefined;
    }
    try {
      const parsed: Record<string, Object> = JSON.parse(raw) as Record<string, Object>;
      const items: Object | undefined = parsed['items'];
      if (items === undefined || !Array.isArray(items)) {
        return undefined;
      }
      const out: HarnessWorkspace[] = [];
      for (const entry of items as Object[]) {
        const row: Record<string, Object> = entry as Record<string, Object>;
        const id: Object | undefined = row['workspaceId'];
        if (typeof id !== 'string' || id.length === 0) {
          continue;
        }
        const workspace: HarnessWorkspace = new HarnessWorkspace();
        workspace.workspaceId = id;
        const title: Object | undefined = row['title'];
        workspace.title = typeof title === 'string' ? title : '';
        const path: Object | undefined = row['path'];
        workspace.path = typeof path === 'string' ? path : '';
        const sessionIds: Object | undefined = row['sessionIds'];
        if (Array.isArray(sessionIds)) {
          for (const sessionId of sessionIds as Object[]) {
            if (typeof sessionId === 'string' && sessionId.length > 0) {
              workspace.sessionIds.push(sessionId);
            }
          }
        }
        const updatedAt: Object | undefined = row['updatedAt'];
        workspace.updatedAt = typeof updatedAt === 'number' ? updatedAt : 0;
        out.push(workspace);
      }
      return out;
    } catch (error) {
      return undefined;
    }
  }

  private async refreshSessions(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || this.phase !== PHASE_CHAT) {
      return;
    }
    try {
      const revision: number = ++this.queueRevision;
      const sessions: HarnessRemoteSession[] = await harness.sessionList(12000);
      if (this.harness === harness && this.phase === PHASE_CHAT && revision === this.queueRevision) {
        this.sessions = sortSessions(mergeHarnessActiveSessions(this.sessions, sessions, this.archivedSessionIds));
        this.rememberSessions(this.sessions);
        // 每次拿到会话列表就顺手对一次排队账：主机的 inbox 才是权威。
        this.reconcileQueuedWithInbox();
        this.notify();
        if (this.sessionFilterMode === 'all' || this.sessionFilterMode === 'archivedOnly') {
          this.ensureArchivedSessionsLoaded(true).catch(() => undefined);
        }
      }
    } catch (error) {
      return;
    }
  }

  private async ensureArchivedSessionsLoaded(force: boolean = false): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || this.phase !== PHASE_CHAT || !harness.supportsSessionListArchiveFilter) {
      return;
    }
    if (this.sessionFilterMode !== 'all' && this.sessionFilterMode !== 'archivedOnly') {
      return;
    }
    if (this.archivedSessionIds.length === 0 || this.archivedSessionsLoading) {
      return;
    }
    const signature: string = this.archivedSessionIds.slice().sort().join('\u0000');
    const revision: number = this.sessionCatalogRevision;
    if (!force && this.archivedSessionsLoaded && this.archivedSessionsLoadedSignature === signature) {
      return;
    }
    this.archivedSessionsLoading = true;
    try {
      const archivedRows: HarnessRemoteSession[] = await harness.sessionList(AppRuntime.SESSION_LIST_BUDGET_MS, 'archived');
      if (this.harness !== harness || this.phase !== PHASE_CHAT) {
        return;
      }
      if (revision !== this.sessionCatalogRevision || signature !== this.archivedSessionIds.slice().sort().join('\u0000')) {
        return;
      }
      this.archivedSessionsLoaded = true;
      this.archivedSessionsLoadedSignature = signature;
      this.sessions = sortSessions(mergeHarnessArchivedSessions(this.sessions, archivedRows, this.archivedSessionIds));
      this.rememberSessions(this.sessions);
      this.persistSessionSnapshot(this.sessions);
      this.notify();
    } catch (error) {
      logWarn('archived session/list unavailable');
    } finally {
      if (this.harness === harness) {
        this.archivedSessionsLoading = false;
        // A mutation may have changed the archive set while this read was pending.
        // Refresh only the read; never replay the archive/unarchive operation.
        if (revision !== this.sessionCatalogRevision || signature !== this.archivedSessionIds.slice().sort().join('\u0000')) {
          await this.ensureArchivedSessionsLoaded(true);
        }
      }
    }
  }

  /** The device list does not always carry presence, so ask per host before showing offline. */
  private async fillPresence(devices: RemoteHostDevice[]): Promise<void> {
    for (const device of devices) {
      if (device.presenceKnown) {
        continue;
      }
      try {
        const presence: HostPresence = await this.presenceWithRetry(device.deviceId);
        device.online = presence.online;
        device.presenceKnown = true;
        if (presence.lastSeenAt > 0) {
          device.lastSeenAt = presence.lastSeenAt;
        }
      } catch (error) {
        // keep the value from the list response
      }
    }
  }

  /**
   * 在线状态判断：给 4 秒预算（一次请求 + 一次仅针对鉴权失败的重试）。
   * 这只是决定「能不能连」，超时就当未知，交给后续握手去暴露真实原因，
   * 而不是在这里把连接失败拖到 30 秒（上游 #326 的 HOST_DESCRIBE_TIMEOUT_MS 同一思路）。
   */
  private async presenceWithRetry(deviceId: string): Promise<HostPresence> {
    const api: RemoteServerApi = await this.ensureApi();
    const probe: Promise<HostPresence> = (async (): Promise<HostPresence> => {
      try {
        return await api.presenceFor(deviceId);
      } catch (error) {
        if (!isAuthError(error)) {
          throw asError(error);
        }
        this.dropAccessToken();
        const retried: RemoteServerApi = await this.ensureApi();
        return await retried.presenceFor(deviceId);
      }
    })();
    // 4 秒预算：在线状态只是「要不要连」的前置判断，超时就当未知（不拦连接），
    // 让 Noise 握手去暴露真实原因，而不是把失败拖到 30 秒。
    const timeout: Promise<HostPresence> = new Promise<HostPresence>((resolve) => {
      setTimeout(() => {
        const unknown: HostPresence = new HostPresence();
        unknown.online = true;
        unknown.lastSeenAt = 0;
        resolve(unknown);
      }, AppRuntime.PRESENCE_BUDGET_MS);
    });
    return Promise.race([probe, timeout]);
  }

  /** Load providers for the selected login server. */
  async loadProviders(baseUrl: string): Promise<void> {
    const request: number = ++this.providersRequest;
    try {
      const raw: string = baseUrl.trim().length > 0 ? baseUrl.trim() : DEFAULT_SERVER_URL;
      const api: RemoteServerApi = new RemoteServerApi(normalizeServerUrl(raw));
      const items: OAuthProvider[] = await api.oauthProviders();
      if (request !== this.providersRequest) {
        return;
      }
      if (items.length > 0) {
        this.providers = items;
        let stillValid: boolean = false;
        for (const item of items) {
          if (item.id === this.providerId) {
            stillValid = true;
          }
        }
        if (!stillValid) {
          this.providerId = items[0].id;
        }
        this.notify();
        return;
      }
    } catch (error) {
      // 自建 server 不一定实现 /auth/oauth/providers；这只是「能不能扫码登录」的探测，
      // 失败不该在登录页糊一条红字（METHOD_NOT_FOUND 之类），记日志就够。
      logWarn('oauth providers unavailable');
    }
    if (request === this.providersRequest) {
      this.providers = [];
      this.notify();
    }
  }

  selectProvider(id: string): void {
    this.providerId = id;
    this.notify();
  }

  async startQrLogin(baseUrl: string): Promise<void> {
    if (this.busy) return;
    this.errorMsg = '';
    this.cancelQrLogin();
    const request = this.loginAttempt;
    try {
      const raw: string = baseUrl.trim().length > 0 ? baseUrl.trim() : DEFAULT_SERVER_URL;
      const normalized: string = normalizeServerUrl(raw);
      const api: RemoteServerApi = new RemoteServerApi(normalized);
      const session: QrLoginSession = await api.startQrLogin(this.providerId);
      if (request !== this.loginAttempt) return;
      this.qrBaseUrl = normalized;
      this.qrId = session.qrId;
      this.qrUrl = session.scanUrl;
      this.qrDeadline = Date.now() + session.expiresIn * 1000;
      this.notify();
      this.scheduleQrPoll();
      return;
    } catch (error) {
      if (request !== this.loginAttempt) return;
      this.errorMsg = errorMessage(error);
    }
    this.qrUrl = '';
    this.qrId = '';
    this.notify();
  }

  cancelQrLogin(): void {
    this.loginAttempt++;
    this.stopQrPolling();
    this.qrId = '';
    this.qrUrl = '';
    this.notify();
  }

  private stopQrPolling(): void {
    if (this.qrTimer >= 0) {
      clearTimeout(this.qrTimer);
      this.qrTimer = -1;
    }
  }

  private scheduleQrPoll(): void {
    this.stopQrPolling();
    this.qrTimer = setTimeout(() => {
      this.qrTimer = -1;
      this.pollQrLogin();
    }, 2000);
  }

  private async pollQrLogin(): Promise<void> {
    const qrId: string = this.qrId;
    if (qrId.length === 0) {
      return;
    }
    if (Date.now() > this.qrDeadline) {
      this.qrId = '';
      this.qrUrl = '';
      this.errorMsg = '二维码已过期，请重新获取';
      this.notify();
      return;
    }
    try {
      const baseUrl: string = this.qrBaseUrl;
      const api: RemoteServerApi = new RemoteServerApi(baseUrl);
      const poll: QrLoginPoll = await api.pollQrLogin(qrId);
      if (qrId !== this.qrId) return;
      if (poll.status === 'expired') {
        this.qrId = '';
        this.qrUrl = '';
        this.errorMsg = '二维码已过期，请重新获取';
        this.notify();
        return;
      }
      if (poll.status !== 'complete') {
        this.scheduleQrPoll();
        return;
      }
      const account: string = await api.accountProfile(poll.token);
      const identity: DeviceIdentity = await this.store.loadOrCreateIdentity();
      const tokens: TokenPair = await api.registerDevice(identity, poll.token);
      const config: StoredServerConfig = new StoredServerConfig();
      config.baseUrl = baseUrl;
      config.email = account;
      await this.commitAuth(async () => {
        if (qrId === this.qrId) await this.finishLogin(config, identity, tokens);
      });
      if (qrId !== this.qrId) return;
      this.qrId = '';
      this.qrUrl = '';
      this.notify();
      await this.refreshDevices();
      return;
    } catch (error) {
      if (qrId !== this.qrId) return;
      this.errorMsg = errorMessage(error);
    }
    this.qrId = '';
    this.qrUrl = '';
    this.notify();
  }

  /** 更新连接阶段文案并推给界面。 */
  connectionTargetId(): string {
    return this.lastDeviceId;
  }

  private setConnectStage(index: number, text: string): void {
    this.connectStageIndex = index;
    this.connectStage = text;
    logInfo('connect stage: ' + text);
    this.notify();
  }

  /** 探测服务端是否给本连接下发 TURN/STUN 配置，供后续 WebRTC 直连使用。 */
  private async probeIceConfig(relay: RelayTransport, gatewayOrigin: string, attempt: number): Promise<void> {
    try {
      const info: RelayConnectionInfo = relay.connectionInfo();
      const api: RemoteServerApi = await this.ensureApi();
      const ice: string = await api.iceServersJson(info.connectionId, gatewayOrigin);
      if (!this.isCurrentConnectAttempt(attempt) || this.activeRelay !== relay) {
        return;
      }
      if (ice.length === 0) {
        logInfo('turn/credentials -> empty（服务端未配置 TURN/STUN，直连不可用）');
        return;
      }
      logInfo('turn/credentials received');
      this.iceServersJson = ice;
    } catch (error) {
      logWarn('turn/credentials failed');
    }
  }

  private async ensureApi(): Promise<RemoteServerApi> {
    const config: StoredServerConfig | undefined = this.config;
    const credentials: TokenPair | undefined = this.credentials;
    const identity: DeviceIdentity | undefined = this.identity;
    if (config === undefined || credentials === undefined || identity === undefined) {
      throw new Error('尚未登录');
    }
    if (this.hasFreshAccessToken(credentials)) {
      return new RemoteServerApi(config.baseUrl, credentials.accessToken);
    }
    const inflight: Promise<RemoteServerApi> | undefined = this.authPromise;
    if (inflight !== undefined) {
      return inflight;
    }
    const task: Promise<RemoteServerApi> = this.renewApi(config, credentials, identity);
    this.authPromise = task;
    try {
      return await task;
    } finally {
      if (this.authPromise === task) this.authPromise = undefined;
    }
  }

  private hasFreshAccessToken(credentials: TokenPair): boolean {
    return credentials.accessTokenExpiresAt > Date.now() + 60000;
  }

  /**
   * Renew credentials exactly once at a time.
   * Order of recovery: refresh -> reuse whatever another caller already stored ->
   * re-register this device (the Server binds it by identity key, so an already
   * owned device gets fresh tokens without asking the user to log in again).
   */
  private async renewApi(config: StoredServerConfig, stale: TokenPair, identity: DeviceIdentity): Promise<RemoteServerApi> {
    const baseUrl = config.baseUrl;
    const refreshSpent: boolean = stale.refreshTokenExpiresAt > 0
      && stale.refreshTokenExpiresAt <= Date.now() + 600000;
    if (!refreshSpent) {
      try {
        const tokens: TokenPair = await new RemoteServerApi(baseUrl).refreshToken(identity.deviceId, stale.refreshToken);
        await this.adoptCredentials(config, stale, tokens);
        return new RemoteServerApi(baseUrl, tokens.accessToken);
      } catch (error) {
        if (!isAuthError(error)) {
          throw asError(error);
        }
        // fall through: another caller may already have rotated the token
      }
    }
    const saved: TokenPair | undefined = await this.readStoredCredentials(config);
    if (saved !== undefined && saved.accessToken !== stale.accessToken && this.hasFreshAccessToken(saved)) {
      await this.adoptCredentials(config, stale, saved);
      return new RemoteServerApi(baseUrl, saved.accessToken);
    }
    if (this.config !== config || this.credentials !== stale) throw new Error('Account changed');
    const recovered: TokenPair = await this.recoverDevice(baseUrl, identity);
    await this.adoptCredentials(config, stale, recovered);
    return new RemoteServerApi(baseUrl, recovered.accessToken);
  }

  private async recoverDevice(baseUrl: string, identity: DeviceIdentity): Promise<TokenPair> {
    try {
      return await new RemoteServerApi(baseUrl).recoverDevice(identity);
    } catch (error) {
      if (isAuthError(error)) {
        throw new RemoteApiError('AUTH_REQUIRED', 'This device must sign in again.', 401);
      }
      throw asError(error);
    }
  }

  private async adoptCredentials(config: StoredServerConfig, stale: TokenPair, tokens: TokenPair): Promise<void> {
    await this.commitAuth(async () => {
      if (this.config !== config || this.credentials !== stale) throw new Error('Account changed');
      this.credentials = tokens;
      try {
        await this.store.saveCredentials(tokens, config);
      } catch (error) {
        // The Server may already have rotated the token. Keep it in memory for this login.
        logWarn('credentials not persisted');
        this.errorMsg = errorMessage(error);
        this.notify();
      }
    });
  }

  private async readStoredCredentials(config: StoredServerConfig): Promise<TokenPair | undefined> {
    try {
      return await this.store.loadCredentials(config);
    } catch (error) {
      return undefined;
    }
  }

  /** Force the next ensureApi() to renew, after the Server rejected our access token. */
  private dropAccessToken(): void {
    const credentials: TokenPair | undefined = this.credentials;
    if (credentials !== undefined) {
      credentials.accessTokenExpiresAt = 0;
    }
  }

  private async listDevicesWithRetry(): Promise<RemoteHostDevice[]> {
    const api: RemoteServerApi = await this.ensureApi();
    try {
      return await api.listDevices();
    } catch (error) {
      if (!isAuthError(error)) {
        throw asError(error);
      }
      this.dropAccessToken();
      const retried: RemoteServerApi = await this.ensureApi();
      return await retried.listDevices();
    }
  }

  /**
   * 读缓存的主机信息（恢复场景用）。只有本地 pin 与缓存公钥一致才返回，
   * 否则视为缓存失效（主机可能重置过），回退到正常查询路径。
   */
  private async cachedHostFor(deviceId: string): Promise<AuthorizedPeerDevice | undefined> {
    const raw: string = this.store.loadHostInfo(deviceId);
    if (raw.length === 0) {
      return undefined;
    }
    let record: Record<string, Object>;
    try {
      record = JSON.parse(raw) as Record<string, Object>;
    } catch (error) {
      return undefined;
    }
    const key: Object | undefined = record['identityKey'];
    const identityKey: string = typeof key === 'string' ? key : '';
    if (identityKey.length === 0) {
      return undefined;
    }
    const pins: Record<string, string> = this.store.loadHostPins();
    const pinned: string | undefined = pins[deviceId];
    if (pinned !== undefined && pinned !== identityKey) {
      LinkLog.write('conn', '缓存的主机公钥与本地固定记录不一致，改走正常查询');
      return undefined;
    }
    const host: AuthorizedPeerDevice = new AuthorizedPeerDevice();
    host.deviceId = deviceId;
    host.identityKey = identityKey;
    const name: Object | undefined = record['name'];
    host.name = typeof name === 'string' ? name : '';
    const platform: Object | undefined = record['platform'];
    host.platform = typeof platform === 'string' ? platform : '';
    const clientVersion: Object | undefined = record['clientVersion'];
    host.clientVersion = typeof clientVersion === 'string' ? clientVersion : '';
    const harnessVersion: Object | undefined = record['harnessVersion'];
    host.harnessVersion = typeof harnessVersion === 'string' ? harnessVersion : '';
    host.online = true;
    host.presenceKnown = true;
    return host;
  }

  private async deviceForWithRetry(deviceId: string): Promise<AuthorizedPeerDevice> {
    const api: RemoteServerApi = await this.ensureApi();
    try {
      return await api.deviceFor(deviceId);
    } catch (error) {
      if (!isAuthError(error)) {
        throw asError(error);
      }
      this.dropAccessToken();
      const retried: RemoteServerApi = await this.ensureApi();
      return await retried.deviceFor(deviceId);
    }
  }

  private takePendingResume(): string {
    const sessionId = this.pendingResumeSessionId;
    const key = this.pendingResumeKey;
    this.pendingResumeSessionId = '';
    this.pendingResumeKey = '';
    return key.length > 0 && key === this.sessionKey(sessionId) ? sessionId : '';
  }

  private async pickInitialSession(): Promise<void> {
    // 断线重连回来的：直接回原来那个会话，别按更新时间另挑一个
    const resume = this.takePendingResume();
    if (resume.length > 0) {
      for (const session of this.sessions) {
        if (session.sessionId === resume) {
          await this.openSessionInternal(this.requireHarness(), resume, sessionTitle(session));
          return;
        }
      }
    }
    let best: HarnessRemoteSession | undefined = undefined;
    for (const session of this.sessions) {
      if (session.blank) {
        continue;
      }
      if (best === undefined || session.updatedAt > best.updatedAt) {
        best = session;
      }
    }
    if (best === undefined) {
      await this.createNewSession();
      return;
    }
    try {
      await this.openSessionInternal(this.requireHarness(), best.sessionId, sessionTitle(best));
    } catch (error) {
      logError('open initial session failed');
      this.currentSessionId = '';
      this.currentSessionTitle = '请选择会话';
      this.messages = [];
      this.generating = false;
      this.errorMsg = '打开会话失败：' + errorMessage(error);
      this.notify();
    }
  }

  /**
   * 重连后立刻回到原会话，不等会话列表。
   * 失败时按「传输类 / 业务类」决定按钮文案，跟 openSession 一致，不再静默。
   */
  private async resumeSessionEarly(harness: HarnessAlphaClient, sessionId: string,
    title: string): Promise<void> {
    try {
      await this.openSessionInternal(harness, sessionId, title);
      this.rememberRecentSession(sessionId);
      this.hydrateHistoryImages().catch(() => undefined);
      logInfo('resumed early -> ' + sessionId);
    } catch (error) {
      logWarn('early resume failed');
      this.errorMsg = this.sessionStreamHint(error);
      this.setRetry(isTransportFailure(error) ? '重连并重新打开' : '重新打开会话', () => {
        if (isTransportFailure(error)) {
          this.reconnectAndReopen(sessionId);
        } else {
          this.reopenCurrentSession(sessionId);
        }
      });
      this.notify();
    }
  }

  /**
   * Load the session list right after entering the chat phase. A slow or stuck
   * Host must not fail the whole connection: on failure the chat stays usable
   * and the user can retry from the empty-state entry point.
   */
  private async loadSessionsAfterConnect(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || this.phase !== PHASE_CHAT) {
      return;
    }
    // 先把上次的列表画出来：主机的 session/list 实测 3~9 秒，
    // 让用户立刻看到侧栏有东西，比空着等强得多（拉到新列表会覆盖它）。
    if (this.sessions.length === 0) {
      const snapshot: HarnessRemoteSession[] = this.loadSessionSnapshot(this.lastDeviceId);
      if (snapshot.length > 0) {
        this.sessions = sortSessions(snapshot);
        LinkLog.write('conn', '先用本地快照铺开 ' + snapshot.length + ' 个会话（随后静默刷新）');
      }
    }
    // 工作区也先用上次成功的快照（按主机校验）铺开，避免首屏只有「默认」分组；
    // 随后的 workspaceList 会用最新结果覆盖它。
    if (this.workspaces.length === 0) {
      const cachedWorkspaces: HarnessWorkspace[] | undefined = this.loadWorkspaceSnapshot(this.lastDeviceId);
      if (cachedWorkspaces !== undefined) {
        this.workspaces = cachedWorkspaces;
      }
    }
    this.setBusy(true);
    this.sessionsLoadFailed = false;
    this.notify();
    // 重连回来的场景已经知道要回哪个会话：不要先干等会话列表
    // （中继下实测 session/list 要 9 秒，而 session/follow 打开只要 0.3 秒）。
    // 两件事并行跑：内容先出来，侧栏列表随后补上。
    const resume = this.takePendingResume();
    let earlyResume: Promise<void> | undefined = undefined;
    if (resume.length > 0) {
      const resumeTitle: string = this.currentSessionTitle.length > 0
        ? this.currentSessionTitle : '正在恢复会话';
      earlyResume = this.resumeSessionEarly(harness, resume, resumeTitle);
    }
    try {
      const sessions: HarnessRemoteSession[] = await this.sessionListWithRetry(harness);
      if (this.harness !== harness || this.phase !== PHASE_CHAT) {
        return;
      }
      this.sessions = sortSessions(mergeHarnessActiveSessions(this.sessions, sessions, this.archivedSessionIds));
      this.rememberSessions(this.sessions);
      this.persistSessionSnapshot(this.sessions);
      this.lastListError = undefined;
      this.setBusy(false);
      this.sessionsLoadFailed = false;
      this.notify();
      this.ensureArchivedSessionsLoaded().catch(() => undefined);
      if (earlyResume !== undefined) {
        // 已经在原会话里了，不再按更新时间另挑一个（那会把用户切到别的会话）
        await earlyResume;
        return;
      }
      await this.pickInitialSession();
    } catch (error) {
      this.lastListError = error;
      logError('session list failed after connect');
      if (this.harness !== harness || this.phase !== PHASE_CHAT) {
        return;
      }
      // 同一台主机的上一次结果还留着：显示它并标成「待刷新」，
      // 别把侧栏清空——抖动几秒就恢复的情况下，清空比不动更吓人。
      const memorySnapshot: boolean = this.sessionsSnapshot.length > 0
        && this.sessionsSnapshotHost === this.lastDeviceId;
      const diskSnapshot: HarnessRemoteSession[] = memorySnapshot ? []
        : this.loadSessionSnapshot(this.lastDeviceId);
      const keepSnapshot: boolean = memorySnapshot || diskSnapshot.length > 0;
      this.sessions = memorySnapshot ? this.sessionsSnapshot : diskSnapshot;
      this.sessionsLoadFailed = true;
      this.currentSessionId = '';
      this.currentSessionTitle = keepSnapshot ? '会话列表待刷新' : '会话列表加载失败';
      this.messages = [];
      this.generating = false;
      this.setBusy(false);
      if (isTransportFailure(error)) {
        // 加密通道还没就绪/已经断了：先体检链路，3 秒后自动重拉一次（用户不用手点）
        this.nudgeLink();
        NetTrace.listAutoRetry();
        this.errorMsg = '会话列表没拉到：与主机的加密通道还没就绪或已断开，正在自动重试…'
          + '（本机累计自动重拉 ' + NetTrace.stats().listAutoRetries + ' 次）';
        this.setRetry('重连并重试', () => {
          this.reconnectAndReopen('');
        });
        this.pushLinkEvent('会话列表没拉到 · 3 秒后自动重拉（第 '
          + NetTrace.stats().listAutoRetries + ' 次）');
        if (!this.sessionListAutoRetried) {
          this.sessionListAutoRetried = true;
          setTimeout(() => {
            this.sessionListAutoRetried = false;
            const harnessNow: HarnessAlphaClient | undefined = this.harness;
            if (harnessNow !== undefined && this.phase === PHASE_CHAT) {
              this.retrySessionLoad(true).catch(() => undefined);
            }
          }, 3000);
        }
      } else {
        this.errorMsg = '会话列表加载失败：' + errorMessage(error);
      }
      this.notify();
    }
  }

  /**
   * Retry a failed session-list load; keeps the live connection.
   * `auto` = 由「3 秒后自动重拉」发起，成功时要记一条「已自动恢复」事件。
   */
  async retrySessionLoad(auto: boolean = false): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || this.phase !== PHASE_CHAT || this.busy) {
      return;
    }
    this.setBusy(true);
    this.sessionsLoadFailed = false;
    this.errorMsg = '';
    this.notify();
    try {
      const sessions: HarnessRemoteSession[] = await this.sessionListWithRetry(harness);
      if (this.harness !== harness || this.phase !== PHASE_CHAT) {
        return;
      }
      this.sessions = sortSessions(mergeHarnessActiveSessions(this.sessions, sessions, this.archivedSessionIds));
      this.rememberSessions(this.sessions);
      this.persistSessionSnapshot(this.sessions);
      this.setBusy(false);
      if (auto) {
        // 抖一下自己好了：明确告诉用户「抖过、已恢复」，方便判断链路质量
        NetTrace.listAutoRecovered();
        this.pushLinkEvent('会话列表已自动恢复（累计 ' + NetTrace.stats().listAutoRecovered + ' 次）');
      }
      this.notify();
      this.ensureArchivedSessionsLoaded().catch(() => undefined);
      await this.pickInitialSession();
    } catch (error) {
      if (this.harness !== harness || this.phase !== PHASE_CHAT) {
        return;
      }
      this.sessionsLoadFailed = true;
      this.setBusy(false);
      this.errorMsg = '会话列表加载失败：' + errorMessage(error);
      this.notify();
    }
  }

  private async sessionListWithRetry(harness: HarnessAlphaClient): Promise<HarnessRemoteSession[]> {
    // 预算 20 秒：TURN/中继下实测主机回 session/list 要 9 秒上下（打点见诊断面板），
    // 12 秒太紧——稍慢一点就白超时一次、再花 12 秒重试，用户看到的就是「列表一直转」。
    try {
      return await harness.sessionList(AppRuntime.SESSION_LIST_BUDGET_MS);
    } catch (error) {
      const wrapped: Error = asError(error);
      if (!(wrapped instanceof RemoteGatewayError) || wrapped.code !== 'RPC_TIMEOUT') {
        throw wrapped;
      }
      logWarn('session/list timed out, retrying once');
      await delay(1500);
      return await harness.sessionList(AppRuntime.SESSION_LIST_BUDGET_MS);
    }
  }

  private requireHarness(): HarnessAlphaClient {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined) {
      throw new Error('尚未连接主机');
    }
    return harness;
  }

  /** 新建会话必须带一个真实工作区：当前会话 → 最近会话 → 上次记住的。 */
  private resolveNewSessionCwd(): string {
    // 明确选了工作区就以它为准：否则会继续沿用当前会话的 cwd，
    // 于是「在新工作区建会话」实际建回了旧工作区。
    if (this.selectedWorkspaceId.length > 0) {
      for (const workspace of this.workspaces) {
        if (workspace.workspaceId === this.selectedWorkspaceId && workspace.path.length > 0) {
          this.lastSessionCwd = workspace.path;
          return workspace.path;
        }
      }
    }
    const current: string = this.currentSessionId;
    if (current.length > 0) {
      for (const session of this.sessions) {
        if (session.sessionId === current && session.cwd.length > 0) {
          this.lastSessionCwd = session.cwd;
          return session.cwd;
        }
      }
    }
    for (const session of this.sessions) {
      if (session.cwd.length > 0) {
        this.lastSessionCwd = session.cwd;
        return session.cwd;
      }
    }
    return this.lastSessionCwd;
  }

  /** 记住一个会话的最新历史，按最近使用淘汰最旧的几份。 */
  private rememberHistory(sessionId: string, items: ChatItem[]): void {
    if (sessionId.length === 0) {
      return;
    }
    if (this.promptAttempts.size > 0) {
      for (const item of items) {
        if (item.kind === 'user' && !item.id.startsWith('local:')) this.confirmPrompt(sessionId, item.requestRpcId);
      }
    }
    this.historyCache.set(sessionId, items.slice());
    const at: number = this.historyOrder.indexOf(sessionId);
    if (at >= 0) {
      this.historyOrder.splice(at, 1);
    }
    this.historyOrder.push(sessionId);
    while (this.historyOrder.length > HISTORY_CACHE_LIMIT) {
      const evicted: string | undefined = this.historyOrder.shift();
      if (evicted !== undefined) {
        this.historyCache.delete(evicted);
      }
    }
  }

  private async openSessionInternal(harness: HarnessAlphaClient, sessionId: string,
    title: string): Promise<void> {
    this.currentSessionId = sessionId;
    this.sessionAttachments();
    this.currentSessionTitle = title;
    // 换会话先清翻页游标：列表刚重建时可能触发 onReachStart，拿着上一个会话的 seq 去翻页
    // 会被主机拒（session/page ... is past cursor）——那是最典型的串会话。
    this.historyHasMore = false;
    this.oldestHistorySeq = -1;
    // 记住这个会话的工作区，下一次新建会话直接复用
    for (const session of this.sessions) {
      if (session.sessionId === sessionId && session.cwd.length > 0) {
        this.lastSessionCwd = session.cwd;
        break;
      }
    }
    // 切回看过的会话先用缓存立刻出内容，再向主机同步（原来每次先清空再等中继回放）
    const cached: ChatItem[] | undefined = this.historyCache.get(sessionId);
    this.generating = false;
    this.messages = cached !== undefined ? cached.slice() : [];
    this.notify();
    const page: HistoryPage = await harness.sessionHistory(sessionId, -1, INITIAL_HISTORY_COUNT);
    if (this.harness !== harness || this.currentSessionId !== sessionId) {
      return;
    }
    this.messages = foldHistory(page.entries);
    this.historyHasMore = page.hasMore;
    this.oldestHistorySeq = page.compactOldestSeq ?? oldestSeqOf(page.entries);
    this.rememberHistory(sessionId, this.messages);
    // 历史里的图片只有 attachmentId，这里排程补水（自动打开的会话也走这条）
    this.scheduleImageHydration();
    let turnOpen: boolean = false;
    for (const entry of page.entries) {
      if (entry.event.type === 'turn/start') {
        turnOpen = true;
      } else if (entry.event.type === 'turn/end') {
        turnOpen = false;
      }
    }
    let running: boolean = turnOpen;
    if (!running) {
      for (const session of this.sessions) {
        if (session.sessionId === sessionId && session.running) {
          running = true;
          break;
        }
      }
    }
    this.generating = running;
    if (page.compactOldestSeq !== undefined && page.hasMore &&
      !this.messages.some((item: ChatItem) => item.kind === 'user' || item.kind === 'assistant')) {
      this.loadOlderHistory().catch(() => undefined);
    }
    this.notify();
    this.refreshProjections().catch(() => undefined);
  }

  private teardownConnection(cancelAttempt: boolean = true, ownerAttempt?: number): void {
    if (ownerAttempt !== undefined && !this.isCurrentConnectAttempt(ownerAttempt)) {
      return;
    }
    this.clearAdmissionState(true);
    // 先清当前代的看门狗，再使旧异步尝试失效；其 finally 不能清理后来者的 deadline。
    this.clearConnectDeadline();
    if (cancelAttempt) {
      this.connectCancelled = true;
      this.connectAttempts.invalidate();
      this.activeConnectAttempt = 0;
    }
    // 连接没了就别再占着长时任务（通知栏那条也会跟着消失）
    KeepAlive.stop().catch(() => undefined);
    const unsubscribe: (() => void) | undefined = this.unsubscribeClose;
    this.unsubscribeClose = undefined;
    if (unsubscribe !== undefined) {
      unsubscribe();
    }
    const core: RemoteClientCore | undefined = this.core;
    this.core = undefined;
    const pending: RelayTransport | undefined = this.pendingRelay;
    this.pendingRelay = undefined;
    this.activeRelay = undefined;
    if (pending !== undefined) {
      pending.close();
    }
    // 升级腿/升级协商先收掉：关掉隐藏 Web 里的 peer，别把一次连接的 DataChannel 留到下一次。
    const upgrader: TransportUpgrader | undefined = this.upgrader;
    this.upgrader = undefined;
    if (upgrader !== undefined) {
      upgrader.close().catch(() => {
        return;
      });
    }
    const harness: HarnessAlphaClient | undefined = this.harness;
    this.harness = undefined;
    this.promptAttempts.clear();
    this.hostFeatures = undefined;
    this.modelCatalogLoaded = false;
    this.modelOptions = [];
    this.modelCatalogRaw = {};
    this.currentModelProvider = '';
    this.currentModelLabel = '';
    this.currentModelEffort = '';
    this.currentModelSessionId = '';
    this.connectedHostName = '';
    this.connectedDeviceId = '';
    this.connectedHostIdentity = '';
    this.composerTarget = new ComposerTarget();
    this.botCatalog = undefined;
    this.botCatalogRequest++;
    this.attachmentScope = '';
    this.attachmentCache = new Map<string, string>();
    this.historyCache.clear();
    this.historyOrder = [];
    this.keepAliveDeviceId = '';
    this.transportLabel = '';
    this.currentSessionId = '';
    this.currentSessionTitle = '';
    this.sessions = [];
    // 工作区分组属于当前这台主机；断线/切主机后必须一起清掉，否则新主机会沿用旧列表，
    // 并且跳过下面的本地工作区快照预热。
    this.workspaces = [];
    this.archivedSessionsLoaded = false;
    this.archivedSessionsLoading = false;
    this.archivedSessionsLoadedSignature = '';
    this.messages = [];
    this.generating = false;
    if (harness !== undefined) {
      const closing: Promise<void> = harness.close(false);
      closing.catch((error: Error) => {
        return;
      });
    }
    if (core !== undefined) {
      core.close();
    }
  }

  private stopAfterControlClose(verdict: CloseVerdict): void {
    this.teardownConnection();
    this.autoConnectSuppressed = true;
    this.offlineWaitSince = 0;
    this.phase = PHASE_DEVICES;
    this.clearRetry();
    this.errorMsg = verdict.message;
    this.pushLinkEvent('断线（不重连）：' + verdict.message);
    this.cancelReconnect();
  }

  private handleDisconnect(): void {
    // 预热、握手和已连接阶段都必须服从替换与撤销，不能退回另一条线路继续抢占。
    const verdict: CloseVerdict | undefined = this.activeRelay?.closeVerdict;
    if (verdict?.stopAutoReconnect) {
      this.stopAfterControlClose(verdict);
      return;
    }
    if (this.phase !== PHASE_CHAT) {
      LinkLog.write('disc', '链路断开但当前不在会话页（phase=' + this.phase + '），不回连');
      return;
    }
    this.disconnectCount += 1;
    this.lastDisconnectAt = Date.now();
    const uptimeMs: number = this.connectedAt > 0 ? this.lastDisconnectAt - this.connectedAt : -1;
    const relayNow: RelayTransport | undefined = this.activeRelay;
    const silenceNow: number = relayNow !== undefined ? relayNow.linkSilenceMs() : -1;
    LinkLog.write('disc', '链路断开 #' + this.disconnectCount
      + ' code=' + (verdict !== undefined ? verdict.code : -1)
      + (uptimeMs >= 0 ? ' · 本次在线 ' + (Math.round(uptimeMs / 100) / 10) + 's' : '')
      + (silenceNow >= 0 ? ' · 断开前静默 ' + silenceNow + 'ms' : '')
      + ' transport=' + (this.transportLabel.length > 0 ? this.transportLabel : '—')
      + ' attempt=' + this.reconnectAttempt);
    const resume = this.currentSessionId;
    const resumeKey = this.sessionKey(resume);
    this.teardownConnection();
    const target: string = this.lastDeviceId;
    if (verdict !== undefined && verdict.reason === 'link-silent') {
      NetTrace.linkDeath();
    }
    if (target.length > 0 && this.reconnectAttempt < AppRuntime.MAX_RECONNECT_ATTEMPTS) {
      const index: number = Math.min(this.reconnectAttempt, AppRuntime.RECONNECT_DELAYS_MS.length - 1);
      const delay: number = AppRuntime.RECONNECT_DELAYS_MS[index];
      this.reconnectAttempt += 1;
      this.errorMsg = '';
      // 短抖动不把用户踢回设备列表：留在会话页，消息和滚动位置都还在，
      // 连上后直接回到这个会话（pendingResumeSessionId）。
      this.reconnecting = true;
      if (resume.length > 0) {
        this.pendingResumeSessionId = resume;
        this.pendingResumeKey = resumeKey;
      }
      const cause: string = verdict !== undefined && verdict.message.length > 0
        ? verdict.message : '与主机的连接已断开';
      this.reconnectStatus = cause + '，' + Math.round(delay / 1000)
        + ' 秒后自动重连（第 ' + this.reconnectAttempt + ' / ' + AppRuntime.MAX_RECONNECT_ATTEMPTS + ' 次）';
      NetTrace.autoReconnect();
      this.pushLinkEvent('断线：' + cause + ' → ' + Math.round(delay / 1000) + 's 后第 '
        + this.reconnectAttempt + ' 次重连（累计 ' + NetTrace.stats().autoReconnects + ' 次）');
      this.notify();
      this.scheduleReconnect(target, delay);
      return;
    }
    // 退避耗尽：这时确实要交回用户，文案带上原因和下一步动作
    // （reconnectExhausted=true 让「网络恢复/回前台」还能再自动试一轮，不必手点或杀进程）
    this.reconnecting = false;
    this.reconnectExhausted = this.reconnectAttempt > 0;
    this.pendingResumeSessionId = '';
    this.phase = PHASE_DEVICES;
    this.reconnectStatus = '';
    if (this.reconnectAttempt > 0) {
      const why: string = verdict !== undefined && verdict.message.length > 0
        ? verdict.message : '主机一直连不上';
      this.errorMsg = '连续 ' + this.reconnectAttempt + ' 次重连都没成功（' + why + '）。'
        + '已回到主机列表：检查网络或主机是否在线后点「连接」，网络恢复时也会自动再试一次。';
    } else {
      this.errorMsg = '与主机的连接已断开，点「连接」可以重试。';
    }
    this.reconnectAttempt = 0;
    this.pushLinkEvent('重连次数用尽，已回到主机列表');
    this.notify();
  }

  private scheduleReconnect(deviceId: string, delay: number): void {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = -1;
      const allowed: boolean = this.phase === PHASE_DEVICES
        || (this.phase === PHASE_CHAT && this.reconnecting);
      if (!allowed || this.connectCancelled) {
        return;
      }
      this.connectDevice(deviceId).catch((error: Error) => {
        logWarn('reconnect attempt failed');
      });
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== -1) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = -1;
    }
  }

  /**
   * 系统网络事件：这里只反映状态 + 该立刻重试时立刻重试，
   * 什么时候判死仍归 RelayTransport 的静默看门狗（两个地方别都下结论）。
   */
  private startNetworkMonitor(): void {
    if (this.netMonitor !== undefined) {
      return;
    }
    const monitor: NetworkMonitor = new NetworkMonitor();
    monitor.onLost = () => {
      this.networkOnline = false;
      this.awaitingNetwork = true;
      NetTrace.netFlap();
      this.pushLinkEvent('网络断开');
      this.networkType = '无网络';
      logWarn('runtime: 网络已断开');
      LinkLog.write('net', '网络断开（phase=' + this.phase + ' transport='
        + (this.transportLabel.length > 0 ? this.transportLabel : '—') + '）');
      if (this.phase === PHASE_CHAT && this.reconnectStatus.length === 0) {
        // 先给提示，不立刻拆连接（用户切一下 Wi-Fi 就回来的情况别吓人）；
        // 但 WebSocket 在半开状态下往往不报 close，所以 8 秒还没回来就主动判死。
        this.reconnectStatus = '网络已断开，恢复后自动重连';
      }
      this.scheduleNetLossCheck();
      this.notify();
    };
    monitor.onAvailable = () => {
      const wasOffline: boolean = !this.networkOnline;
      this.networkOnline = true;
      this.awaitingNetwork = false;
      this.clearNetLossCheck();
      // 网络条件变了：退避从头算，否则「6 次用尽」之后永远轮不到自动重连
      this.reconnectAttempt = 0;
      this.reconnectExhausted = false;
      this.pushLinkEvent('网络已恢复');
      this.networkType = networkTypeLabel(monitor.type);
      logInfo('runtime: 网络已恢复 type=' + this.networkType);
      const typeText: string = networkTypeLabel(monitor.type);
      LinkLog.write('net', '网络恢复 type=' + (typeText.length > 0 ? typeText
        : (monitor.type.length > 0 ? monitor.type : '未知'))
        + ' phase=' + this.phase + ' reconnecting=' + this.reconnecting
        + ' wasOffline=' + wasOffline);
      if (this.reconnectStatus.indexOf('网络已断开') >= 0) {
        this.reconnectStatus = '';
      }
      this.notify();
      this.recoverAfterNetwork();
    };
    monitor.onTypeChange = (type: string) => {
      const previous: string = this.networkType;
      const nextLabel: string = networkTypeLabel(type);
      this.networkOnline = type !== 'none';
      this.networkType = nextLabel;
      logInfo('runtime: 网络类型 ' + (this.networkType.length > 0 ? this.networkType : type));
      LinkLog.write('net', '承载变化 ' + (previous.length > 0 ? previous : '—') + ' → '
        + (nextLabel.length > 0 ? nextLabel : type));
      // Wi-Fi ↔ 移动数据这类**真实承载**切换：旧 socket 的源地址已经不存在，连接基本必死，
      // 直接判死比等看门狗快得多（看门狗要 90 秒才认定）。
      // 注意别把「无网络 → Wi-Fi」这种「重新出现」当成切换：那不是换承载，是刚恢复。
      if (isRealBearer(previous) && isRealBearer(nextLabel) && previous !== nextLabel
        && this.phase === PHASE_CHAT) {
        this.markLinkSuspect('网络从 ' + previous + ' 切到 ' + nextLabel);
      }
      // 还没连上时换到了一条真实承载（典型：Wi-Fi 刚关联上、移动数据让位）：
      // NetworkMonitor 已经「online」，不会再发 onAvailable，这里必须自己补一次重试，
      // 否则刚才那次在旧承载上的失败之后没人再试。
      if (isRealBearer(nextLabel) && this.phase !== PHASE_CHAT
        && (this.reconnecting || this.reconnectExhausted || this.autoRecovering
          || this.reconnectTimer !== -1)) {
        this.retryNow('bearer-switch:' + nextLabel);
      }
      this.notify();
    };
    this.netMonitor = monitor;
    monitor.start();
  }

  /**
   * 应用层心跳探测（稳定性核心）：空闲 20 秒就主动要一个回包。
   *
   * 为什么必须有：服务端心跳 25 秒一跳，但链路半开时**收不到就是收不到**，
   * 我们只能靠"多久没消息"来推断。不做探测的话只能等看门狗（45/90 秒），
   * 用户早就以为卡死了。探测有回应 = 链路活着；探测超时 = 立刻判死走已验证的重连。
   * 代价是每 20 秒一个极小的 RPC，换来的是「断了 20 秒内必被发现」。
   */
  private startLinkProbe(): void {
    if (this.probeTimer !== -1) {
      return;
    }
    this.probeTimer = setInterval(() => {
      this.onProbeTick();
    }, AppRuntime.PROBE_TICK_MS);
  }

  private stopLinkProbe(): void {
    if (this.probeTimer !== -1) {
      clearInterval(this.probeTimer);
      this.probeTimer = -1;
    }
  }

  private onProbeTick(): void {
    if (this.phase !== PHASE_CHAT) {
      return;
    }
    const relay: RelayTransport | undefined = this.activeRelay;
    if (relay === undefined) {
      return;
    }
    const silence: number = relay.linkSilenceMs();
    // 后台放宽门槛：保活生效时进程还活着，探一探能证明链路没死；
    // 但后台判死没有意义——回前台本来就要实探一次，在后台白拆掉一条活连接
    // 只会让用户切回来时多等一整套重连。
    const idle: number = this.appBackground
      ? AppRuntime.PROBE_IDLE_BACKGROUND_MS : AppRuntime.PROBE_IDLE_MS;
    if (silence >= 0 && silence < idle) {
      return;
    }
    this.probeLink('probe', silence, !this.appBackground);
  }

  /**
   * 发一个只读、便宜的传输层 RPC 当探针；老主机不认识也没关系——
   * 「主机回了错误」同样证明链路活着。
   *
   * `killOnFail` 决定探不通时是否判死：前台为 true，后台只留证据
   * （回前台由 onAppForeground 实探后统一决定），避免白拆活连接。
   */
  private probeLink(label: string, silence: number, killOnFail: boolean): void {
    const core: RemoteClientCore | undefined = this.core;
    if (core === undefined || this.probeInFlight) {
      return;
    }
    this.probeInFlight = true;
    const startedAt: number = Date.now();
    core.rpc('harness.transport.describe', {}, 6000, label).then(() => {
      this.probeInFlight = false;
      LinkLog.write(label, '静默 ' + Math.round(silence / 1000) + ' 秒，探测成功（'
        + (Date.now() - startedAt) + 'ms）');
    }).catch((error: Object) => {
      this.probeInFlight = false;
      // 主机不认识这个 RPC，但「有回包」就说明链路是通的
      if (hostRepliedSoLinkAlive(errorMessage(error))) {
        LinkLog.write(label, '探测得到主机回包，链路正常');
        return;
      }
      if (!killOnFail) {
        LinkLog.write(label, '探测无回包（静默 ' + Math.round(silence / 1000) + ' 秒），不在此判死');
        return;
      }
      LinkLog.write(label, '探测失败，判死链路');
      NetTrace.linkDeath();
      this.markLinkSuspect('链路探测无响应（静默 ' + Math.round(silence / 1000) + ' 秒）');
    });
  }

  /**
   * 掉网 8 秒还没回来：不再指望 WebSocket 自己报 close（半开时它不会报），
   * 主动把链路判死，让状态机进入「重连中」。这样网络一回来就能立刻连上。
   */
  private scheduleNetLossCheck(): void {
    this.clearNetLossCheck();
    this.netLossTimer = setTimeout(() => {
      this.netLossTimer = -1;
      if (this.networkOnline) {
        return;
      }
      LinkLog.write('net', '掉网 8 秒仍未恢复，主动判死链路（不等 WebSocket close）');
      this.markLinkSuspect('网络已断开 8 秒');
    }, 8000);
  }

  private clearNetLossCheck(): void {
    if (this.netLossTimer !== -1) {
      clearTimeout(this.netLossTimer);
      this.netLossTimer = -1;
    }
  }

  /**
   * 链路可疑（切网、长时间静默、复用时体检不过）：能判死就判死，
   * 走统一的断线 + 自动重连；没连接就只把状态提示出来。
   */
  private markLinkSuspect(reason: string): void {
    const relay: RelayTransport | undefined = this.activeRelay;
    if (relay === undefined || this.phase !== PHASE_CHAT) {
      return;
    }
    if (this.reconnecting) {
      return;
    }
    LinkLog.write('link', '判死链路：' + reason);
    this.pushLinkEvent('链路判定不可用：' + reason);
    relay.failStale(reason);
  }

  /** 网络恢复之后：能立刻连就连，会话页则先确认旧链路真死了再换。 */
  private recoverAfterNetwork(): void {
    if (this.phase === PHASE_CHAT && !this.reconnecting) {
      const relay: RelayTransport | undefined = this.activeRelay;
      const silence: number = relay !== undefined ? relay.linkSilenceMs() : -1;
      LinkLog.write('net', '网络恢复，链路静默 ' + silence + 'ms（阈值 '
        + AppRuntime.LINK_STALE_MS + 'ms）');
      if (relay !== undefined && silence < AppRuntime.LINK_STALE_MS) {
        // 看起来很新鲜：先体检，不折腾用户
        relay.recheckLink();
        return;
      }
      if (relay !== undefined) {
        this.markLinkSuspect('网络恢复但链路已静默 ' + Math.round(silence / 1000) + ' 秒');
        return;
      }
    }
    this.retryNow('net-available');
  }

  /** 回前台：补一次网络状态查询，并对已有连接做一次链路体检。 */
  onAppForeground(): void {
    const wasBackground: boolean = this.appBackground;
    this.appBackground = false;
    if (!wasBackground) {
      return;
    }
    LinkLog.write('life', '回前台（phase=' + this.phase + ' reconnecting=' + this.reconnecting
      + ' transport=' + (this.transportLabel.length > 0 ? this.transportLabel : '—') + '）');
    const monitor: NetworkMonitor | undefined = this.netMonitor;
    if (monitor !== undefined) {
      monitor.refreshDefaultNet();
    }
    const relay: RelayTransport | undefined = this.activeRelay;
    if (relay !== undefined && this.phase === PHASE_CHAT) {
      const silence: number = relay.linkSilenceMs();
      logInfo('runtime: 回前台，链路静默 ' + silence + 'ms，触发体检');
      if (silence < 0) {
        relay.recheckLink();
        return;
      }
      // 以前是「静默超 45 秒直接判死」。但保活生效时后台照样收心跳、连接其实还活着，
      // 只是 App 自己没在记录 —— 一刀切等于把一条好连接拆了重建，用户就要多等一整套重连。
      // 现在改成先实探一次：探到了就直接用，探不到才判死。
      this.probeAfterForeground(silence);
      return;
    }
    this.retryNow('foreground');
  }

  /** 回前台时对静默过久的链路做一次实探，失败才判死。 */
  private probeAfterForeground(silence: number): void {
    const relay: RelayTransport | undefined = this.activeRelay;
    if (relay === undefined) {
      return;
    }
    if (silence < AppRuntime.PROBE_IDLE_MS) {
      // 静默还在正常范围内，按原来的轻量体检走。
      relay.recheckLink();
      return;
    }
    // 已经有一次探活在飞（可能正是后台那一次），它的结果会自己落定。
    this.probeLink('foreground', silence, true);
  }

  /**
   * 不等退避档位，立刻按原目标重试一次。
   * 网络刚恢复、刚回前台这类「外部条件已经变好」的时机用它，用户不用干等 30 秒。
   *
   * 这里放宽了三处以前把恢复卡死的限制（飞行模式恢复不了的主因）：
   * - 以前只认 PHASE_DEVICES：会话页里「重连中」的那次永远等不到立刻重连；
   * - 以前要求 reconnectTimer !== -1：退避耗尽（timer 已清）之后就再也不会自动试；
   * - 以前不重置退避计数：6 次用尽后即使网络恢复也没有下一轮。
   */
  private retryNow(reason: string): void {
    if (this.connectCancelled || !this.networkOnline) {
      return;
    }
    const target: string = this.lastDeviceId;
    if (target.length === 0) {
      return;
    }
    // 会话页「重连中」，或者会话页但已经没有传输对象（链路已判死）——两种都必须重连。
    // 后者是 0.17.65 的新坑：判死链路后如果 onClose 没到上层，reconnecting 还是 false，
    // 恢复事件来了却什么都不做，用户就卡在「看着连着、其实没有连接」。
    const inChatRetrying: boolean = this.phase === PHASE_CHAT
      && (this.reconnecting || this.activeRelay === undefined);
    const onDeviceList: boolean = this.phase === PHASE_DEVICES;
    if (this.phase === PHASE_CONNECTING) {
      // 已经在连了，别重入
      return;
    }
    if (!inChatRetrying && !onDeviceList) {
      return;
    }
    if (onDeviceList && !this.reconnecting && !this.reconnectExhausted && this.reconnectTimer === -1) {
      // 用户自己停在主机列表、也没在重连：不要擅自替他连
      return;
    }
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.reconnectExhausted = false;
    // 网络条件刚变好时的这一次叫「恢复尝试」：失败也要继续退避，不能一发定生死
    this.autoRecovering = true;
    LinkLog.write('retry', '立即重连（' + reason + '）phase=' + this.phase + ' target=' + target);
    logInfo('runtime: 立即重连（' + reason + '）target=' + target);
    this.connectDevice(target).catch((error: Error) => {
      logWarn('retryNow failed');
      LinkLog.write('retry', '立即重连失败');
    });
  }

  /** 用户主动取消自动重连（例如要切换到另一台主机）。 */
  /** 记一条链路事件（界面上 20 条 + 落盘的链路日志）。 */
  private pushLinkEvent(text: string): void {
    const clock: Date = new Date();
    const pad = (value: number): string => (value < 10 ? '0' + value : '' + value);
    const stamp: string = pad(clock.getHours()) + ':' + pad(clock.getMinutes()) + ':' + pad(clock.getSeconds());
    const next: string[] = this.linkEvents.slice();
    next.push(stamp + '  ' + text);
    while (next.length > 20) {
      next.shift();
    }
    this.linkEvents = next;
    // 同一句也进落盘日志：重启 App 之后还能看到这次断线发生过什么
    LinkLog.write('event', '链路事件已更新');
  }

  /** 把「精简历史」设置同步给主机；失败不打扰用户，只记日志。 */
  async applyCompactHistory(): Promise<void> {
    const core: RemoteClientCore | undefined = this.core;
    if (core === undefined || !this.hostFeatures?.capabilities.includes('remote.history.compact.v1')) {
      return;
    }
    try {
      const params: Record<string, Object> = { 'compact': this.compactHistory };
      if (this.compactHistory && this.hostFeatures?.capabilities.includes('remote.history.filter-tools.v1')) {
        params['filterTools'] = true;
      }
      await core.rpc('remote.history.configure', params, 6000,
        'remote.history.configure');
      LinkLog.write('conn', '精简历史=' + (this.compactHistory ? '开' : '关') + ' 已同步给主机');
    } catch (error) {
      LinkLog.write('conn', '精简历史设置失败');
    }
  }

  /** 「第 i / n 轮」文本；没有用户消息时返回空串。 */
  turnPositionText(): string {
    const turns: number[] = this.userTurnIndexes();
    if (turns.length === 0) {
      return '';
    }
    return '1/' + turns.length;
  }

  /** 所有用户消息在 messages 里的下标（轮次导航用）。 */
  userTurnIndexes(): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.messages.length; i++) {
      const item: ChatItem = this.messages[i];
      if (item.kind === 'user') {
        out.push(i);
      }
    }
    return out;
  }

  /** 当前看到的轮次位置（从 1 开始）；找不到就返回 0。 */
  currentTurnPosition(scrollTopIndex: number): number {
    const turns: number[] = this.userTurnIndexes();
    let position: number = 0;
    for (let i = 0; i < turns.length; i++) {
      if (turns[i] <= scrollTopIndex) {
        position = i + 1;
      }
    }
    return position;
  }

  static durationText(ms: number): string {
    const seconds: number = Math.round(ms / 1000);
    if (seconds < 60) {
      return seconds + 's';
    }
    const minutes: number = Math.floor(seconds / 60);
    const rest: number = seconds % 60;
    return minutes + 'm' + (rest > 0 ? rest + 's' : '');
  }

  /** 从 turn/end 的 data 里尽力取用量（不同主机版本字段名不一样，取不到就返回空串）。 */
  private turnUsageText(data: Object | undefined): string {
    const record: Record<string, Object> | undefined = asRecord(data);
    if (record === undefined) {
      return '';
    }
    const usage: Record<string, Object> | undefined = asRecord(record['usage']);
    const source: Record<string, Object> = usage !== undefined ? usage : record;
    const candidates: string[] = ['totalTokens', 'tokens', 'outputTokens', 'completionTokens'];
    for (const key of candidates) {
      const value: Object | undefined = source[key];
      if (typeof value === 'number' && value > 0) {
        return AppRuntime.tokensText(value);
      }
    }
    return '';
  }

  static tokensText(count: number): string {
    if (count < 1000) {
      return count + ' tok';
    }
    return (Math.round(count / 100) / 10) + 'k tok';
  }

  /**
   * 把一条消息做成可分享的卡片文本（对齐 dsh-Go 的分享卡；这里先出文本版，
   * 走系统分享面板，不依赖任何服务端）。
   */
  shareCardText(item: ChatItem): string {
    const title: string = this.currentSessionTitle.length > 0 ? this.currentSessionTitle : '会话';
    const clock: Date = new Date(item.timestamp > 0 ? item.timestamp : Date.now());
    const pad = (value: number): string => (value < 10 ? '0' + value : '' + value);
    const stamp: string = pad(clock.getMonth() + 1) + '-' + pad(clock.getDate())
      + ' ' + pad(clock.getHours()) + ':' + pad(clock.getMinutes());
    const body: string = this.secretMask ? maskSecrets(item.text) : item.text;
    const trimmed: string = body.length > 1200 ? body.slice(0, 1200) + '\n…（已截断）' : body;
    const host: string = this.connectedHostDisplayName().length > 0 ? this.connectedHostDisplayName() : '远程主机';
    const lines: string[] = [];
    lines.push('《' + title + '》· ' + stamp);
    lines.push('────────────');
    lines.push(trimmed);
    lines.push('────────────');
    lines.push('来自 DSH 远程 · ' + host + (this.transportLabel.length > 0 ? ' · ' + this.transportLabel : ''));
    return lines.join('\n');
  }

  /** 开关「敏感内容打码」。 */
  setSecretMask(enabled: boolean): void {
    this.secretMask = enabled;
    this.store.saveSecretMask(enabled);
    this.notify();
  }

  /** 切换精简历史（下次打开会话生效，和主机约定一致）。 */
  async setCompactHistory(enabled: boolean): Promise<void> {
    this.compactHistory = enabled;
    this.store.saveCompactHistory(enabled);
    this.notify();
    await this.applyCompactHistory();
  }

  /**
   * 测延迟：连发 3 个便宜 RPC，取最小/平均往返。
   * 只用于「这条链路现在到底多快」，失败就当链路有问题直接报出来。
   */
  async measureLatency(): Promise<void> {
    const core: RemoteClientCore | undefined = this.core;
    if (core === undefined || this.latencyTesting) {
      return;
    }
    this.latencyTesting = true;
    this.notify();
    const samples: number[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        const started: number = Date.now();
        await core.rpc('harness.transport.describe', {}, 6000, 'latency');
        samples.push(Date.now() - started);
      }
      let total: number = 0;
      for (const value of samples) {
        total += value;
      }
      this.latencyMs = Math.round(total / samples.length);
      this.latencyAt = Date.now();
      LinkLog.write('probe', '测延迟：' + samples.join('/') + 'ms → 平均 ' + this.latencyMs + 'ms'
        + ' transport=' + (this.transportLabel.length > 0 ? this.transportLabel : '—'));
    } catch (error) {
      this.latencyMs = -1;
      this.latencyAt = Date.now();
      LinkLog.write('probe', '测延迟失败');
      this.errorMsg = '测延迟失败：' + errorMessage(error);
      this.nudgeLink();
    }
    this.latencyTesting = false;
    this.notify();
  }

  relayDetailLines(): string[] {
    const relay: RelayTransport | undefined = this.activeRelay;
    const rows: string[] = [];
    if (relay === undefined || this.transportLabel !== 'relay') {
      return rows;
    }
    const separator: string = english() ? ': ' : '：';
    if (relay.hasActiveRelayNode()) {
      rows.push(t('中继路径') + separator + t('已连接独立中继'));
      const nodeHost: string = relay.relayNodeHost();
      const nodeId: string = relay.relayNodeId();
      if (nodeHost.length > 0) {
        rows.push(t('节点地址') + separator + nodeHost);
      }
      if (nodeId.length > 0) {
        rows.push(t('节点 ID') + separator + nodeId);
      }
    } else if (relay.usesControlRelay()) {
      rows.push(t('中继路径') + separator + t('控制通道转发'));
    }
    return rows;
  }

  /** 「连接详情」的行内容：传输、路径、耗时、延迟、回落原因。 */
  connectionDetailLines(): string[] {
    const relay: RelayTransport | undefined = this.activeRelay;
    const rows: string[] = [];
    rows.push('传输：' + (this.transportLabel.length > 0 ? this.transportLabel : '—'));
    rows.push(...this.relayDetailLines());
    if (relay !== undefined) {
      const path: string = relay.rtcPathText();
      if (path.length > 0) {
        rows.push('路径：' + path);
      } else if (this.transportLabel !== 'relay') {
        // 页面没上报选中候选对时也别空着：至少说明直连已经用上了
        rows.push('路径：直连（' + this.transportLabel + '），浏览器未给出选中候选对');
      }
      const skip: string = relay.lanSkipReason();
      if (skip.length > 0 && this.transportLabel !== 'lan') {
        rows.push('没直连：' + skip);
      }
    }
    const staged: TraceSample | undefined = NetTrace.latest('connect 分段');
    if (staged !== undefined) {
      rows.push('握手：' + NetTrace.msText(staged.totalMs) + '（' + staged.detail + '）');
    }
    if (this.latencyMs >= 0) {
      rows.push('延迟：' + this.latencyMs + 'ms（测于 ' + this.clockText(this.latencyAt) + '）');
    } else {
      rows.push('延迟：未测');
    }
    const silence: number = relay !== undefined ? relay.silenceMs() : -1;
    rows.push('链路：' + (silence < 0 ? '未知'
      : (Math.round(silence / 100) / 10) + ' 秒前收到过数据'));
    rows.push('精简历史：' + (this.compactHistory ? '开（精简工具记录）' : '关'));
    return rows;
  }

  private clockText(at: number): string {
    const d: Date = new Date(at);
    const pad = (value: number): string => (value < 10 ? '0' + value : '' + value);
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  /** 诊断面板展示的链路日志尾行（落盘日志的内存镜像）。 */
  linkLogTail(): string[] {
    return LinkLog.tail(12);
  }

  /** 链路日志文件路径（面板「复制」里带上，方便一条命令拉走）。 */
  linkLogPath(): string {
    return LinkLog.pathText();
  }

  /** 诊断面板的行内容（也用于「复制全部」）。 */
  diagnosticsLines(): string[] {
    const relay: RelayTransport | undefined = this.activeRelay;
    const silence: string = relay !== undefined
      ? ((): string => {
        const ms: number = relay.silenceMs();
        return ms < 0 ? '未知' : (Math.round(ms / 100) / 10) + ' 秒前收到过数据';
      })()
      : '未连接';
    const rows: string[] = [];
    rows.push('主机：' + (this.connectedHostDisplayName().length > 0 ? this.connectedHostDisplayName() : '—'));
    rows.push('传输：' + (this.transportLabel.length > 0 ? this.transportLabel : '—'));
    if (relay !== undefined) {
      const skip: string = relay.lanSkipReason();
      rows.push('直连：' + (this.transportLabel === 'lan' || this.transportLabel === 'p2p'
        ? '已直连' : (skip.length > 0 ? skip : '未尝试')));
    }
    rows.push('链路：' + silence);
    const heartbeat: string = relay !== undefined && relay.heartbeatIntervalMs() > 0
      ? Math.round(relay.heartbeatIntervalMs() / 1000) + ' 秒（服务端心跳）'
      : '未读到';
    rows.push('心跳：' + heartbeat);
    rows.push('网络：' + (this.networkOnline
      ? (this.networkType.length > 0 ? this.networkType : '在线')
      : '已断开' + (this.awaitingNetwork ? '（等待恢复，恢复后自动重连）' : '')));
    rows.push('重连：' + (this.reconnecting
      ? (this.reconnectStatus.length > 0 ? this.reconnectStatus : '进行中')
      : '无'));
    // 打点：把「慢在哪一段」量化，用户复现时直接读这两行回报，
    // 不用再让他去电脑上抓 hilog（TURN 下 session/list 与 session/follow 的耗时最可疑）。
    const trace: string = NetTrace.summaryLine();
    if (trace.length > 0) {
      rows.push(trace);
    }
    const slowest: string = NetTrace.slowestLine();
    if (slowest.length > 0) {
      rows.push(slowest);
    }
    rows.push(NetTrace.jitterLine());
    const uptime: string = this.connectedAt > 0
      ? (Math.round((Date.now() - this.connectedAt) / 1000) + ' 秒')
      : '—';
    // 只说「已开启」会骗人：系统判定业务不符时会静默挂起，本地标志还是 true。
    // 挂起原因码是唯一能区分「真在保活」和「申请了但被挂起」的证据。
    rows.push('保活：' + (KeepAlive.isRunning()
      ? (KeepAlive.wasSuspended()
        ? '已被系统挂起（reason=' + KeepAlive.suspendReason() + '），后台会断'
        : '已开启（长时任务，熄屏不冻结）')
      : '未开启（后台可能被冻结）'));
    if (this.skillsUnavailable) {
      rows.push('技能：主机未提供 skills/list（候选里只有命令）');
    }
    rows.push('稳定：连接 ' + this.connectCount + ' 次 · 断线 ' + this.disconnectCount
      + ' 次 · 本次已在线 ' + uptime
      + (this.lastRecoveryMs > 0 ? ' · 上次恢复 ' + (Math.round(this.lastRecoveryMs / 100) / 10) + 's' : ''));
    rows.push('日志：' + (LinkLog.pathText().length > 0 ? 'link.log（已落盘，重启也保留）' : '未启用'));
    rows.push('会话：' + (this.currentSessionId.length > 0 ? this.currentSessionId : '—'));
    return rows;
  }

  /**
   * 把诊断信息与链路日志写成文件，返回路径（现场排障时可以直接 hdc file recv 拉走，
   * 不用手抄屏幕，也不依赖 App 里复制粘贴）。
   */
  exportDiagnosticsToFile(): string {
    if (this.filesDir.length === 0) {
      return '';
    }
    const stamp: Date = new Date();
    const pad = (value: number): string => (value < 10 ? '0' + value : '' + value);
    const name: string = 'diagnostics-' + stamp.getFullYear() + pad(stamp.getMonth() + 1) + pad(stamp.getDate())
      + '-' + pad(stamp.getHours()) + pad(stamp.getMinutes()) + pad(stamp.getSeconds()) + '.txt';
    const path: string = this.filesDir + '/' + name;
    const lines: string[] = [];
    lines.push('# DSH 远程 诊断导出（' + stamp.toLocaleString() + '）');
    lines.push('');
    for (const row of this.diagnosticsLines()) {
      lines.push(row);
    }
    lines.push('');
    lines.push('## 最近事件');
    for (const row of this.linkEvents) {
      lines.push(row);
    }
    lines.push('');
    lines.push('## link.log（最近 200 行）');
    for (const row of LinkLog.tail(200)) {
      lines.push(row);
    }
    try {
      const file = fileIo.openSync(path,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(file.fd, lines.join('\n'));
      } finally {
        fileIo.closeSync(file);
      }
      LinkLog.write('life', '诊断已导出');
      return path;
    } catch (error) {
      logWarn('export diagnostics failed');
      return '';
    }
  }

  /** 拉当前会话的定时任务列表。 */
  async loadSchedules(): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    const sessionId: string = this.currentSessionId;
    if (harness === undefined) {
      return;
    }
    this.schedulesLoading = true;
    this.notify();
    try {
      this.schedules = await harness.scheduleList(sessionId);
      this.clearRetry();
    } catch (error) {
      const text: string = errorMessage(error);
      logWarn('schedule/list failed');
      const lower: string = text.toLowerCase();
      const unsupported: boolean = lower.indexOf('unknown') >= 0
        || lower.indexOf('no active remote method') >= 0
        || lower.indexOf('exports this endpoint') >= 0
        || text.indexOf('不支持') >= 0;
      if (unsupported) {
        // 老插件不放行 schedule/* 时不弹红条（它只是在右栏出现时顺手拉的），
        // 记成「不支持」，右栏与面板据此显示说明，不再每次重试。
        this.schedulesSupported = false;
        this.schedules = [];
        this.errorMsg = '';
      } else {
        this.errorMsg = text;
      }
    }
    this.schedulesLoading = false;
    this.notify();
  }

  /** 删除一条定时任务，成功后从列表移除。 */
  async deleteSchedule(schedule: HarnessSchedule): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || schedule.id.length === 0) {
      return;
    }
    const sessionId: string = schedule.sessionId.length > 0 ? schedule.sessionId
      : this.currentSessionId;
    try {
      await harness.scheduleDelete(sessionId, schedule.id);
      this.schedules = this.schedules.filter((item: HarnessSchedule) => item.id !== schedule.id);
      if (this.scheduleHistoryId === schedule.id) {
        this.scheduleHistory = [];
        this.scheduleHistoryId = '';
      }
      this.errorMsg = '';
      this.notify();
    } catch (error) {
      const text: string = errorMessage(error);
      this.errorMsg = '删除定时任务失败：' + text;
      this.setRetry('重新删除', () => {
        this.deleteSchedule(schedule);
      });
      this.notify();
    }
  }

  /** 拉某条任务的投递历史。 */
  async loadScheduleHistory(schedule: HarnessSchedule): Promise<void> {
    const harness: HarnessAlphaClient | undefined = this.harness;
    if (harness === undefined || schedule.id.length === 0) {
      return;
    }
    const sessionId: string = schedule.sessionId.length > 0 ? schedule.sessionId
      : this.currentSessionId;
    try {
      this.scheduleHistory = await harness.scheduleHistory(sessionId, schedule.id, 20);
      this.scheduleHistoryId = schedule.id;
      this.notify();
    } catch (error) {
      this.errorMsg = '读取投递历史失败：' + errorMessage(error);
      this.notify();
    }
  }

  /** 会话页横幅上的「立即重试」：不等退避，马上重连一次。 */
  retryReconnectNow(): void {
    if (!this.reconnecting || this.lastDeviceId.length === 0) {
      return;
    }
    this.clearReconnectTimer();
    this.pushLinkEvent('用户点了「立即重试」');
    this.connectDevice(this.lastDeviceId).catch((error: Error) => {
      logWarn('manual reconnect failed');
    });
  }

  cancelReconnect(): void {
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.reconnectStatus = '';
    this.reconnecting = false;
    this.reconnectExhausted = false;
    this.autoRecovering = false;
    this.pendingResumeSessionId = '';
    if (this.phase === PHASE_CHAT) {
      // 从会话页点「停止重连」等于放弃这次会话，回设备列表让用户重新选
      this.phase = PHASE_DEVICES;
      this.teardownConnection();
    }
    this.notify();
  }

  /** 清除某台主机的公钥固定记录，下次连接重新走 TOFU。 */
  async forgetHostPin(hostDeviceId: string): Promise<void> {
    await this.store.forgetHostPin(hostDeviceId);
    this.errorMsg = '';
    this.reconnectStatus = '';
    this.notify();
  }

  /** 该主机是否已有本地固定公钥（用于 UI 决定是否显示「忘记」入口）。 */
  hasHostPin(hostDeviceId: string): boolean {
    const pins: Record<string, string> = this.store.loadHostPins();
    return pins[hostDeviceId] !== undefined;
  }

  private handleFrame(frame: HarnessClientFrame): void {
    const payload: Record<string, Object> = frame.payload;
    const type: string = jsonStr(payload, 'type', '');
    if (type === 'session/event') {
      this.applyEventPayload(payload);
      return;
    }
    if (type === 'approval/requested') {
      const sessionId: string = jsonStr(payload, 'sessionId', '');
      const approvalId: string = jsonStr(payload, 'approvalId', '');
      if (sessionId.length === 0 || sessionId === this.currentSessionId) {
        this.messages = addApproval(this.messages, payload, frame.rpcId);
        this.notify();
      }
      this.publishNotice(t('需要审批'), t('打开 App 处理'),
        noticeIdFor(APPROVAL_NOTICE_BASE, approvalId.length > 0 ? approvalId : frame.rpcId));
      return;
    }
    if (type === 'approval/resolved') {
      this.messages = resolveApproval(this.messages, payload);
      this.cancelNotice(noticeIdFor(APPROVAL_NOTICE_BASE, jsonStr(payload, 'approvalId', '')));
      this.notify();
      return;
    }
    if (type === 'question/requested') {
      const sessionId: string = jsonStr(payload, 'sessionId', '');
      if (sessionId.length === 0 || sessionId === this.currentSessionId) {
        this.messages = addQuestion(this.messages, payload, frame.rpcId);
        this.notify();
      }
      this.publishNotice(t('需要回答'), t('主机有新的提问，打开 App 处理'), noticeIdFor(QUESTION_NOTICE_BASE, frame.rpcId));
      return;
    }
    if (type === 'question/resolved') {
      this.messages = resolveQuestion(this.messages, payload);
      this.cancelNotice(noticeIdFor(QUESTION_NOTICE_BASE, jsonStr(payload, 'questionRpcId', '')));
      this.notify();
      return;
    }
    if (type === 'session/add' || type === 'session/remove') {
      this.applySessionUpsert(type, payload);
      return;
    }
    if (type === 'session/status' || type === 'session/activity' || type === 'session/error') {
      this.applySessionPulse(type, payload);
      return;
    }
    if (type === 'stream/closed') {
      const reason: string = jsonStr(payload, 'reason', '');
      const failure: Record<string, Object> | undefined = asRecord(payload['error']);
      const code: string = failure !== undefined ? jsonStr(failure, 'code', '') : '';
      const message: string = failure !== undefined ? jsonStr(failure, 'message', '') : '';
      // 传输层自己断的（TRANSPORT_CLOSED/CLIENT_CLOSED）交给重连提示，别在聊天里再糊一条；
      // 业务失败（上下文超窗、提示被主机拒绝等）以前是彻底静默的，这里必须说出来。
      const transportLevel: boolean = code === 'TRANSPORT_CLOSED' || code === 'CLIENT_CLOSED'
        || code === 'CONNECTION_FAILED';
      if (reason === 'failed' && !transportLevel && message.length > 0) {
        if (looksLikeContextOverflow(code, message)) {
          this.messages = appendNotice(this.messages, 'stream:context',
            '上下文已超出模型窗口，这一轮没有执行',
            'error', '先压缩上下文（/compact）再重新发送，或新开一个会话', '/compact', Date.now());
        } else {
          this.messages = appendNotice(this.messages, 'stream:error:' + code, '本轮失败',
            'error', code.length > 0 ? code + ' · ' + message : message, '', Date.now());
        }
      }
      this.handleDisconnect();
    }
  }

  /**
   * 增删一条会话：桌面新建/改名的会话要立刻出现在手机的工作区里。
   *
   * 以前这类帧整类丢弃，手机上只能等下次手动刷新，期间新会话既没有名字
   * 也不在工作区里。增量对象只带部分字段，所以按 id 合并而不是整行覆盖。
   */
  private applySessionUpsert(type: string, payload: Record<string, Object>): void {
    if (type === 'session/remove') {
      const removeId: string = jsonStr(payload, 'sessionId', '');
      if (removeId.length === 0) {
        return;
      }
      const kept: HarnessRemoteSession[] = [];
      for (const session of this.sessions) {
        if (session.sessionId !== removeId) {
          kept.push(session);
        }
      }
      this.sessions = kept;
      this.notify();
      return;
    }
    const incoming = payload['session'];
    if (!(incoming instanceof HarnessRemoteSession)) {
      return;
    }
    const next: HarnessRemoteSession[] = [];
    let merged: boolean = false;
    for (const session of this.sessions) {
      if (session.sessionId !== incoming.sessionId) {
        next.push(session);
        continue;
      }
      merged = true;
      const updated: HarnessRemoteSession = new HarnessRemoteSession();
      updated.sessionId = session.sessionId;
      // 增量帧缺的字段沿用已知值，别把已有标题/目录冲掉。
      updated.updatedAt = incoming.updatedAt > 0 ? incoming.updatedAt : session.updatedAt;
      updated.running = incoming.running || session.running;
      updated.queued = session.queued;
      updated.hasQueueSnapshot = session.hasQueueSnapshot;
      updated.blank = incoming.blank && session.blank;
      updated.origin = incoming.origin.length > 0 ? incoming.origin : session.origin;
      updated.title = incoming.title.length > 0 ? incoming.title : session.title;
      updated.cwd = incoming.cwd.length > 0 ? incoming.cwd : session.cwd;
      updated.turns = incoming.turns > 0 ? incoming.turns : session.turns;
      updated.contextPercent = incoming.contextPercent > 0 ? incoming.contextPercent : session.contextPercent;
      next.push(updated);
    }
    if (!merged) {
      next.push(incoming);
    }
    this.sessions = sortSessions(next);
    this.notify();
  }

  /**
   * 会话生命周期脉冲：把转发来的运行状态并回列表。
   *
   * 桌面上开跑/跑完的会话以前在手机上完全没反应，用户看到的就是「卡在原处」。
   * 只改列表行，不动当前会话的消息流（消息归 `session/follow` 管）。
   */
  private applySessionPulse(type: string, payload: Record<string, Object>): void {
    const sessionId: string = jsonStr(payload, 'sessionId', '');
    if (sessionId.length === 0) {
      return;
    }
    let touched: boolean = false;
    const next: HarnessRemoteSession[] = [];
    for (const session of this.sessions) {
      if (session.sessionId !== sessionId) {
        next.push(session);
        continue;
      }
      touched = true;
      // 换一个新对象再替换：就地改字段 ArkUI 的 @State 比不出差异，列表不刷新。
      const updated: HarnessRemoteSession = new HarnessRemoteSession();
      updated.sessionId = session.sessionId;
      updated.updatedAt = session.updatedAt;
      updated.running = session.running;
      updated.queued = session.queued;
      updated.hasQueueSnapshot = session.hasQueueSnapshot;
      updated.blank = session.blank;
      updated.origin = session.origin;
      updated.title = session.title;
      updated.cwd = session.cwd;
      updated.turns = session.turns;
      updated.contextPercent = session.contextPercent;
      if (type === 'session/status') {
        updated.running = payload['running'] === true;
      } else if (type === 'session/activity') {
        const at: Object | undefined = payload['updatedAt'];
        if (typeof at === 'number' && at > 0) {
          updated.updatedAt = at >= 1e12 ? at : at * 1000;
        }
      }
      next.push(updated);
    }
    if (!touched) {
      // 列表里还没有这个会话（桌面上新建的）：补拉一次，别让手机永远缺这一行。
      this.refreshSessionsSoon();
      return;
    }
    this.sessions = type === 'session/activity' ? sortSessions(next) : next;
    this.notify();
  }

  private applyEventPayload(payload: Record<string, Object>): void {
    const raw: Object | undefined = payload['event'];
    if (raw instanceof HarnessSessionEvent) {
      this.applySessionEventDirect(raw);
      return;
    }
    const record: Record<string, Object> | undefined = asRecord(raw);
    if (record !== undefined) {
      this.applySessionEventDirect(eventFromRecord(record));
    }
  }

  private applySessionEventDirect(event: HarnessSessionEvent): void {
    if (event.type.length === 0) {
      return;
    }
    // 步数：每次工具调用算一步，用于「本轮 12 步 · 1m20s」这样的摘要
    if (event.type.indexOf('tool/') === 0) {
      this.turnSteps += 1;
    }
    this.messages = applySessionEvent(this.messages, event);
    if (event.type === 'user/message') {
      const rpcId = messageRequestRpcId(event.data);
      if (rpcId.length > 0) {
        this.confirmPrompt(this.currentSessionId, rpcId);
        for (const session of this.sessions) {
          if (session.sessionId === this.currentSessionId) {
            session.queued = session.queued.filter(prompt => prompt.rpcId !== rpcId);
          }
        }
      }
    }
    if (event.type === 'user/message' || event.type === 'turn/end') {
      this.refreshSessionsSoon();
      this.scheduleImageHydration();
    }
    if (event.type === 'permission/preset') {
      // 主机确认后的权威值：/permission 命令也会推这个事件
      const preset: string = jsonStr(event.data, 'preset', '');
      if (preset.length > 0) {
        this.permissionPreset = preset;
      }
    }
    if (event.type === 'turn/start') {
      this.generating = true;
      this.turnStartedAt = Date.now();
      this.turnSteps = 0;
      this.lastTurnSummary = '';
    } else if (event.type === 'turn/end') {
      this.generating = false;
      const elapsed: number = this.turnStartedAt > 0 ? Date.now() - this.turnStartedAt : 0;
      const usage: string = this.turnUsageText(event.data);
      this.lastTurnSummary = (this.turnSteps > 0 ? this.turnSteps + ' 步 · ' : '')
        + (elapsed > 0 ? AppRuntime.durationText(elapsed) : '')
        + (usage.length > 0 ? ' · ' + usage : '');
      this.turnStartedAt = 0;
      this.petDoneAt = Date.now();
      // 一轮结束后刷新上下文占用（不阻塞 UI）。
      this.refreshProjections().catch(() => undefined);
      // 后台时给一条完成提醒；前台不打扰
      this.publishNotice(t('本轮已完成'), t('打开 App 查看回复'), 101);
    }
    this.notify();
  }
}

let runtimeInstance: AppRuntime | undefined = undefined;

export function getAppRuntime(): AppRuntime {
  if (runtimeInstance === undefined) {
    runtimeInstance = new AppRuntime();
  }
  return runtimeInstance;
}

/** 在投影值里找上下文占用百分比；找不到返回 0。 */
function findPercent(source: Record<string, Object>): number {
  for (const key of Object.keys(source)) {
    const value: Object | undefined = source[key];
    const record: Record<string, Object> | undefined = asRecord(value);
    if (record === undefined) {
      continue;
    }
    const percent: number = jsonNum(record, 'percent', 0);
    if (percent > 0) {
      return percent;
    }
    const used: number = jsonNum(record, 'usedTokens', 0);
    const limit: number = jsonNum(record, 'contextWindow', 0);
    if (used > 0 && limit > 0) {
      return Math.round((used / limit) * 100);
    }
  }
  return 0;
}

/** 一个可选的模型（provider + model）。 */
export class ModelOption {
  provider: string = '';
  model: string = '';
  name: string = '';
  description: string = '';
  /** 该模型支持的推理等级 id；空表示不支持。 */
  efforts: string[] = [];
}

/** 一条斜杠命令候选。 */
export class SlashCommand {
  name: string = '';
  description: string = '';
}

/** 主机没有给清单时的内置候选（按 DSH 官方命令集）。 */
function builtinSlashCommands(): SlashCommand[] {
  const names: string[] = ['compact', 'permission', 'model', 'plan', 'goal', 'feedback', 'export'];
  const labels: string[] = ['压缩上下文', '切换权限预设', '选择模型', '计划模式', '长期目标', '反馈', '导出会话日志'];
  const out: SlashCommand[] = [];
  for (let i = 0; i < names.length; i++) {
    const entry: SlashCommand = new SlashCommand();
    entry.name = '/' + names[i];
    entry.description = labels[i];
    out.push(entry);
  }
  return out;
}

export /** 真实承载（用于区分「换网」和「网络刚恢复」）。 */
/** 形如 sk-xxx / ghp_xxx / Bearer xxx / 长 hex 的片段，展示时打码。 */
const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{12,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /(Bearer\s+)[A-Za-z0-9._-]{16,}/g,
  /\b[A-Fa-f0-9]{32,}\b/g
];

/** 把文本里像密钥的片段打码，返回新文本（原文不动，供「看原文」用）。 */
export function maskSecrets(text: string): string {
  if (text.length === 0) {
    return text;
  }
  let out: string = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match: string, prefix: string | undefined): string => {
      const head: string = typeof prefix === 'string' && prefix.length > 0 ? prefix : '';
      const body: string = match.slice(head.length);
      const tail: string = body.length > 4 ? body.slice(body.length - 4) : '';
      return head + '•••• ' + tail;
    });
  }
  return out;
}

function isRealBearer(label: string): boolean {
  return label === 'Wi-Fi' || label === '移动数据' || label === '有线网络';
}

export function errorMessage(error: Object): string {
  if (error instanceof RemoteGatewayError) {
    return friendlyCode(error.code, error.message);
  }
  if (error instanceof RemoteClientError) {
    return friendlyCode(error.code, error.message);
  }
  if (error instanceof RemoteApiError) {
    const remote: string = error.serverMessage;
    if (remote.length > 0) {
      return remote;
    }
    return friendlyCode(error.code, error.message);
  }
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : '操作失败';
  }
  return '操作失败';
}

/**
 * 探测失败但错误文本形如「主机不认识这个方法」时，说明**有回包**——
 * 这条链路本身是通的，不该判死。只认这几个特征串，别把真的超时也放过。
 */
function hostRepliedSoLinkAlive(text: string): boolean {
  const lower: string = text.toLowerCase();
  return lower.indexOf('method') >= 0 || text.indexOf('不支持') >= 0 || lower.indexOf('unknown') >= 0;
}

/** Re-throw helper: catch-clause values have no type, wrap them in a real Error first. */
function asError(error: Object): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

/**
 * 是否是「传输层坏了」这一类失败（可以靠换链路恢复），而不是主机业务拒绝。
 * 覆盖：RPC 超时 / 发送失败、通道已关闭、连接失败、链路静默判死。
 */
function isTransportFailure(error: Object): boolean {
  if (error instanceof RemoteGatewayError || error instanceof RemoteClientError) {
    const code: string = error.code;
    if (code === 'TRANSPORT_CLOSED' || code === 'CONNECTION_FAILED' || code === 'TIMEOUT'
      || code === 'transport_closed' || code === 'timeout' || code === 'closed') {
      return true;
    }
  }
  const text: string = errorMessage(error).toLowerCase();
  return text.indexOf('timed out') >= 0 || text.indexOf('send failed') >= 0
    || text.indexOf('not been authorized') >= 0 || text.indexOf('relay connection') >= 0
    || text.indexOf('连接已断开') >= 0 || text.indexOf('链路静默') >= 0
    || text.indexOf('transport') >= 0 || text.indexOf('closed') >= 0;
}

/** True when the Server rejected our credentials (as opposed to a network/transport fault). */
function isAuthError(error: Object): boolean {
  if (error instanceof RemoteApiError) {
    return error.code === 'AUTH_INVALID' || error.code === 'AUTH_REQUIRED'
      || error.code === 'TOKEN_EXPIRED' || error.status === 401;
  }
  if (error instanceof RemoteGatewayError) {
    return error.code === 'AUTH_INVALID' || error.code === 'AUTH_REQUIRED';
  }
  return false;
}

function friendlyCode(code: string, fallback: string): string {
  if (code === 'CONNECTION_FAILED') {
    return fallback.length > 0 ? fallback : '无法连接服务器';
  }
  if (code === 'TOKEN_EXPIRED') {
    return '登录状态已过期，正在重新连接…';
  }
  if (code === 'DEVICE_REVOKED') {
    return '此设备已被服务器移除，请重新登录';
  }
  if (code === 'AUTH_REQUIRED' || code === 'AUTH_INVALID') {
    return '登录已过期，请重新登录';
  }
  if (code === 'RPC_TIMEOUT' || code === 'STREAM_TIMEOUT') {
    return '请求超时，请重试';
  }
  if (code === 'TRANSPORT_CLOSED') {
    return '连接已关闭';
  }
  if (code === 'RATE_LIMITED') {
    return '请求过于频繁，请稍后再试';
  }
  if (code === 'ADMISSION_REJECTED') {
    return '主机拒绝了本次连接验证，请重试。';
  }
  if (code === 'ADMISSION_REQUIRED') {
    return '此主机要求连接验证，当前客户端无法提供所需的验证方式。';
  }
  if (code === 'ADMISSION_FAILED') {
    return '连接验证失败：主机返回了无效或无法识别的响应，请重试。';
  }
  if (code === 'ADMISSION_PENDING') {
    return '连接尚未通过主机验证。';
  }
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'CONTEXT_LENGTH_EXCEEDED'
    || code === 'CONTEXT_OVERFLOW') {
    return '上下文已超出模型窗口，请先压缩上下文（/compact）再试';
  }
  if (code === 'DEVICE_NOT_FOUND') {
    return '设备不存在';
  }
  if (code === 'FEATURE_NOT_SUPPORTED') {
    return '主机不支持远程访问';
  }
  if (code === 'METHOD_NOT_FOUND') {
    return '主机不支持该功能';
  }
  return fallback;
}

function compareDevices(a: RemoteHostDevice, b: RemoteHostDevice): number {
  if (a.online !== b.online) {
    return a.online ? -1 : 1;
  }
  return b.lastSeenAt - a.lastSeenAt;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

function sortSessions(sessions: HarnessRemoteSession[]): HarnessRemoteSession[] {
  const sorted: HarnessRemoteSession[] = sessions.slice();
  sorted.sort((a: HarnessRemoteSession, b: HarnessRemoteSession): number => {
    return b.updatedAt - a.updatedAt;
  });
  return sorted;
}

function sessionTitle(session: HarnessRemoteSession): string {
  const title: string = session.title.trim();
  if (title.length > 0) {
    return title;
  }
  if (session.blank) {
    return '新会话';
  }
  return `会话 ${session.sessionId.substring(0, 8)}`;
}

function cloneItem(item: ChatItem): ChatItem {
  const copy: ChatItem = new ChatItem();
  copy.id = item.id;
  copy.kind = item.kind;
  copy.role = item.role;
  copy.text = item.text;
  copy.reasoning = item.reasoning;
  copy.streaming = item.streaming;
  copy.requestRpcId = item.requestRpcId;
  copy.queued = item.queued;
  copy.queueItemId = item.queueItemId;
  copy.sessionId = item.sessionId;
  copy.timestamp = item.timestamp;
  copy.totalTokens = item.totalTokens;
  copy.turnCompleted = item.turnCompleted;
  copy.toolName = item.toolName;
  copy.toolState = item.toolState;
  copy.summary = item.summary;
  copy.approvalId = item.approvalId;
  copy.approvalOutcome = item.approvalOutcome;
  copy.frameRpcId = item.frameRpcId;
  copy.reason = item.reason;
  copy.questions = item.questions.slice();
  copy.questionOutcome = item.questionOutcome;
  copy.rev = item.rev;
  copy.noticeKind = item.noticeKind;
  copy.actionCommand = item.actionCommand;
  copy.images = item.images.slice();
  copy.imageAttachmentIds = item.imageAttachmentIds.slice();
  copy.imageRefs = item.imageRefs.slice();
  copy.files = item.files.slice();
  return copy;
}

/** Fold a native history window into ordered chat items. */
/** 导出用：MM-DD HH:MM（时间为 0 时给空串）。 */
function formatStamp(timestamp: number): string {
  if (timestamp <= 0) {
    return '—';
  }
  const date: Date = new Date(timestamp);
  const pad = (value: number): string => (value < 10 ? '0' + value : '' + value);
  return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' '
    + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

/** 多行文本压成一行，导出工具摘要用。 */
function firstLineOf(text: string): string {
  const cut: number = text.indexOf('\n');
  const line: string = cut >= 0 ? text.substring(0, cut) : text;
  return line.length > 120 ? line.substring(0, 120) + '…' : line;
}

/** 一页历史里最早的事件 seq（没有有效 seq 时返回 -1）。 */
function oldestSeqOf(entries: HarnessHistoryEntry[]): number {
  let oldest: number = -1;
  for (const entry of entries) {
    if (entry.event.seq > 0 && (oldest < 0 || entry.event.seq < oldest)) {
      oldest = entry.event.seq;
    }
  }
  return oldest;
}

function foldHistory(entries: HarnessHistoryEntry[]): ChatItem[] {
  let items: ChatItem[] = [];
  for (const entry of entries) {
    items = applySessionEvent(items, entry.event);
  }
  return items;
}

/** Apply one native Harness session event to the transcript, stamping its sequence. */
function applySessionEvent(items: ChatItem[], event: HarnessSessionEvent): ChatItem[] {
  const next: ChatItem[] = applySessionEventInner(items, event);
  if (next.length === 0 || event.seq <= 0) {
    return next;
  }
  const last: ChatItem = next[next.length - 1];
  if (last.seq === event.seq) {
    return next;
  }
  const stamped: ChatItem = cloneItem(last);
  stamped.seq = event.seq;
  const out: ChatItem[] = next.slice();
  out[out.length - 1] = stamped;
  return out;
}

function applySessionEventInner(items: ChatItem[], event: HarnessSessionEvent): ChatItem[] {
  const data: Record<string, Object> = event.data;
  if (event.type === 'turn/start') {
    return settleTurn(items);
  }
  if (event.type === 'turn/end') {
    // 失败的一轮必须让用户看见：turn/end 的 reason.kind === 'error' 带着结构化失败
    // （上下文超窗就是 code=CONTEXT_WINDOW_EXCEEDED），以前这里只 settleTurn，手机上什么都没有。
    return appendTurnFailure(markCompletedResponse(settleTurn(items), data), data, event.time);
  }
  if (event.type === 'user/message') {
    return addUserMessage(items, data, event.time);
  }
  if (event.type === 'assistant/message') {
    return addAssistantMessage(items, data, event.time);
  }
  if (event.type === 'assistant/chunk') {
    return applyAssistantChunk(items, data, event.time);
  }
  if (event.type === 'tool/call') {
    return applyToolEvent(items, data, event.time, 'running');
  }
  if (event.type === 'tool/result') {
    return applyToolEvent(items, data, event.time, 'finished');
  }
  return items;
}

function markCompletedResponse(items: ChatItem[], data: Record<string, Object>): ChatItem[] {
  const reason: Record<string, Object> | undefined = asRecord(data['reason']);
  if ((reason === undefined ? data['reason'] : jsonStr(reason, 'kind', '')) !== 'completed') {
    return items;
  }
  for (let i: number = items.length - 1; i >= 0 && items[i].kind !== 'user'; i--) {
    if (items[i].kind === 'assistant' && items[i].text.length > 0) {
      const next: ChatItem[] = items.slice();
      const response: ChatItem = cloneItem(items[i]);
      response.turnCompleted = true;
      response.rev += 1;
      next[i] = response;
      return next;
    }
  }
  return items;
}

/** A closed turn must not leave stale streams, running tools or pending cards. */
function settleTurn(items: ChatItem[]): ChatItem[] {
  if (items.length === 0) {
    return items;
  }
  const next: ChatItem[] = [];
  let changed: boolean = false;
  for (const item of items) {
    if (item.kind === 'assistant' && item.streaming) {
      const settled: ChatItem = cloneItem(item);
      settled.streaming = false;
      settled.rev += 1;
      next.push(settled);
      changed = true;
    } else if (item.kind === 'tool' && item.toolState === 'running') {
      const settled: ChatItem = cloneItem(item);
      settled.toolState = 'failed';
      settled.rev += 1;
      next.push(settled);
      changed = true;
    } else if (item.kind === 'approval' && item.approvalOutcome.length === 0) {
      const settled: ChatItem = cloneItem(item);
      settled.approvalOutcome = 'unavailable';
      settled.rev += 1;
      next.push(settled);
      changed = true;
    } else if (item.kind === 'question' && item.questionOutcome.length === 0) {
      const settled: ChatItem = cloneItem(item);
      settled.questionOutcome = 'cancelled';
      settled.rev += 1;
      next.push(settled);
      changed = true;
    } else {
      next.push(item);
    }
  }
  return changed ? next : items;
}

/**
 * 把 turn/end 的结束原因摊成一条可见提示。
 *
 * DSH 的失败轮是 `turn/end{reason:{kind:'error',error:{message,code}}}`；上下文超窗的
 * code 是 `CONTEXT_WINDOW_EXCEEDED`（见 @deepseek-ai/dsh-llm）。以前客户端只做 settleTurn，
 * 于是「上下文超限」在手机上完全静默——这条提示补的就是那个洞。
 */
function appendTurnFailure(items: ChatItem[], data: Record<string, Object>, time: number): ChatItem[] {
  // reason 有几种历史形态：{kind:'error', error:{code,message}}（DSH 原生）、
  // {kind:'error', failure:{...}}（pi 后端）、以及裸字符串 'error' / 'failed'。
  const raw: Object | undefined = data['reason'];
  let kind: string = '';
  let failure: Record<string, Object> | undefined = undefined;
  const reason: Record<string, Object> | undefined = asRecord(raw);
  if (reason !== undefined) {
    kind = jsonStr(reason, 'kind', '');
    failure = asRecord(reason['error']);
    if (failure === undefined) {
      failure = asRecord(reason['failure']);
    }
  } else if (typeof raw === 'string') {
    kind = raw;
  }
  if (kind === 'max-tokens') {
    return appendNotice(items, 'turn-end:max-tokens', '本轮输出达到模型上限，内容被截断',
      'warn', '输出达到上限，可以让我继续或拆小一点', '', time);
  }
  if (kind !== 'error' && kind !== 'failed') {
    return items;
  }
  const code: string = failure !== undefined ? jsonStr(failure, 'code', '') : '';
  const message: string = failure !== undefined ? jsonStr(failure, 'message', '') : '';
  if (code.length === 0 && message.length === 0) {
    // 只有裸字符串 reason：至少让用户知道这一轮挂了，别静默
    return appendNotice(items, 'turn-end:bare', '本轮失败', 'error', '主机没有给出失败原因',
      '', time);
  }
  if (looksLikeContextOverflow(code, message)) {
    return appendNotice(items, 'turn-end:context', '上下文已超出模型窗口，这一轮没有执行',
      'error', '先压缩上下文（/compact）再重新发送，或新开一个会话', '/compact', time);
  }
  const detail: string = message.length > 0 ? message : (code.length > 0 ? code : '未知原因');
  const hint: string = code.length > 0 ? code + ' · ' + detail : detail;
  return appendNotice(items, 'turn-end:error:' + code, '本轮失败', 'error', hint, '', time);
}

/** 上下文超窗的判据：结构化 code 与会话里常见的英文原文，两头都认。 */
function looksLikeContextOverflow(code: string, message: string): boolean {
  const upper: string = code.toUpperCase();
  if (upper === 'CONTEXT_WINDOW_EXCEEDED' || upper === 'CONTEXT_LENGTH_EXCEEDED'
    || upper === 'CONTEXT_OVERFLOW') {
    return true;
  }
  const text: string = message.toLowerCase();
  return text.indexOf('context_length') >= 0 || text.indexOf('context length') >= 0
    || text.indexOf('context window') >= 0 || text.indexOf('maximum context') >= 0
    || text.indexOf('too long for this model') >= 0 || message.indexOf('上下文超') >= 0;
}

/** 追加一条 notice；同一 id 连续出现时只保留一条，避免重连/重放把聊天刷满。 */
function appendNotice(items: ChatItem[], dedupeKey: string, text: string, noticeKind: string,
  hint: string, actionCommand: string, time: number): ChatItem[] {
  for (let i = items.length - 1; i >= 0 && i >= items.length - 3; i--) {
    const item: ChatItem = items[i];
    if (item.kind === 'notice' && item.id === dedupeKey) {
      return items;
    }
  }
  const created: ChatItem = new ChatItem();
  created.id = dedupeKey;
  created.kind = 'notice';
  created.text = text;
  created.reason = hint;
  created.noticeKind = noticeKind;
  created.actionCommand = actionCommand;
  created.timestamp = time > 0 ? time : Date.now();
  const next: ChatItem[] = items.slice();
  next.push(created);
  return next;
}

function addUserMessage(items: ChatItem[], data: Record<string, Object>, time: number): ChatItem[] {
  if (!isHumanUserMessage(data)) {
    return items;
  }
  const id: string = messageIdOf(data);
  const text: string = messageTextOf(data);
  const attachmentIds: string[] = [];
  const attachmentRefs: string[] = [];
  imageAttachmentsOf(data, attachmentIds, attachmentRefs);
  const files: string[] = fileLabelsOf(data);
  if (!hasVisibleText(text) && attachmentIds.length === 0 && files.length === 0) {
    return items;
  }
  const rpcId: string = messageRequestRpcId(data);
  const next: ChatItem[] = items.slice();
  if (rpcId.length > 0) {
    for (let i = 0; i < next.length; i++) {
      const item: ChatItem = next[i];
      if (item.kind === 'user' && item.requestRpcId === rpcId) {
        const settled: ChatItem = cloneItem(item);
        settled.id = id;
        settled.text = text;
        settled.requestRpcId = rpcId;
        // 主机把它记成正式的用户消息，说明已经从队列里拿出来执行了。
        settled.queued = false;
        settled.queueItemId = '';
        if (attachmentIds.length > 0) {
          settled.imageAttachmentIds = attachmentIds;
          settled.imageRefs = attachmentRefs;
        }
        if (files.length > 0) {
          settled.files = files;
        }
        if (time > 0) {
          settled.timestamp = time;
        }
        settled.rev += 1;
        next[i] = settled;
        return next;
      }
    }
  }
  for (const item of next) {
    if (item.id === id) {
      return items;
    }
  }
  const message: ChatItem = new ChatItem();
  message.id = id;
  message.kind = 'user';
  message.role = 'user';
  message.text = text;
  message.requestRpcId = rpcId;
  message.imageAttachmentIds = attachmentIds;
  message.imageRefs = attachmentRefs;
  message.files = files;
  message.timestamp = time > 0 ? time : Date.now();
  next.push(message);
  return next;
}

function nativeMessageTotalTokens(data: Record<string, Object>): number {
  let usage: Record<string, Object> | undefined = asRecord(data['usage']) ?? asRecord(messageRecord(data)['usage']);
  if (usage === undefined) {
    const stream: Object[] | undefined = asArray(data['stream']);
    for (let i: number = (stream?.length ?? 0) - 1; stream !== undefined && i >= 0; i--) {
      const row: Record<string, Object> | undefined = asRecord(stream[i]);
      if (row !== undefined && jsonStr(row, 'type', '') === 'chunk') {
        const chunk: Record<string, Object> | undefined = asRecord(row['chunk']);
        if (chunk !== undefined && jsonStr(chunk, 'type', '') === 'usage') {
          usage = asRecord(chunk['usage']);
          break;
        }
      }
    }
  }
  if (usage === undefined) {
    return -1;
  }
  const input: Object | undefined = usage['inputTokens'];
  const output: Object | undefined = usage['outputTokens'];
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0 ||
      typeof output !== 'number' || !Number.isSafeInteger(output) || output < 0) {
    return -1;
  }
  let knownTotal: number = input + output;
  const fields: string[] = ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
  for (const key of fields) {
    const count: Object | undefined = usage[key];
    if (count === undefined) {
      continue;
    }
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 ||
        (key === 'reasoningTokens' && count > output)) {
      return -1;
    }
    if (key !== 'reasoningTokens') {
      knownTotal += count;
    }
  }
  if (!Number.isSafeInteger(knownTotal)) {
    return -1;
  }
  const complete: boolean = usage['cacheReadTokens'] !== undefined && usage['cacheWriteTokens'] !== undefined;
  const total: Object | undefined = usage['totalTokens'];
  if (total === undefined) {
    return complete ? knownTotal : -1;
  }
  return typeof total === 'number' && Number.isSafeInteger(total) &&
    (complete ? total === knownTotal : total >= knownTotal) ? total : -1;
}

function addAssistantMessage(items: ChatItem[], data: Record<string, Object>, time: number): ChatItem[] {
  const id: string = messageIdOf(data);
  const totalTokens: number = nativeMessageTotalTokens(data);
  const text: string = messageTextOf(data);
  const reasoning: string = messageReasoningOf(data);
  const streamId: string = `stream:${stepKeyOf(data)}`;
  const next: ChatItem[] = items.slice();
  let streamIndex: number = -1;
  for (let i = 0; i < next.length; i++) {
    const item: ChatItem = next[i];
    if (item.kind === 'assistant' && item.streaming && item.id === streamId) {
      streamIndex = i;
      break;
    }
  }
  const streamed: ChatItem | undefined = streamIndex >= 0 ? next[streamIndex] : undefined;
  const finalText: string = hasVisibleText(text) ? text
    : streamed !== undefined ? streamed.text : '';
  const finalReasoning: string = hasVisibleText(reasoning) ? reasoning
    : streamed !== undefined ? streamed.reasoning : '';
  if (!hasVisibleText(finalText) && !hasVisibleText(finalReasoning)) {
    if (streamIndex < 0) {
      return items;
    }
    next.splice(streamIndex, 1);
    return next;
  }
  if (streamIndex >= 0) {
    const settled: ChatItem = cloneItem(next[streamIndex]);
    settled.id = id;
    settled.text = finalText;
    settled.reasoning = finalReasoning;
    settled.streaming = false;
    if (totalTokens >= 0) {
      settled.totalTokens = totalTokens;
    }
    if (time > 0) {
      settled.timestamp = time;
    }
    settled.rev += 1;
    next[streamIndex] = settled;
    return next;
  }
  for (const item of next) {
    if (item.id === id) {
      return items;
    }
  }
  const message: ChatItem = new ChatItem();
  message.id = id;
  message.kind = 'assistant';
  message.role = 'assistant';
  message.text = finalText;
  message.reasoning = finalReasoning;
  message.totalTokens = totalTokens;
  message.timestamp = time > 0 ? time : Date.now();
  next.push(message);
  return next;
}

function applyAssistantChunk(items: ChatItem[], data: Record<string, Object>, time: number): ChatItem[] {
  const chunk: Record<string, Object> | undefined = asRecord(data['chunk']);
  if (chunk === undefined) {
    return items;
  }
  const type: string = jsonStr(chunk, 'type', '');
  if (type === 'usage') {
    const total: number = nativeMessageTotalTokens(chunk);
    const streamId: string = `stream:${stepKeyOf(data)}`;
    const index: number = items.findIndex((item: ChatItem) => item.kind === 'assistant' && item.id === streamId);
    if (total < 0 || index < 0) {
      return items;
    }
    const next: ChatItem[] = items.slice();
    const updated: ChatItem = cloneItem(items[index]);
    updated.totalTokens = total;
    updated.rev += 1;
    next[index] = updated;
    return next;
  }
  if (type !== 'text-delta' && type !== 'reasoning-delta') {
    return items;
  }
  const delta: string = jsonStr(chunk, 'text', '');
  if (delta.length === 0) {
    return items;
  }
  const streamId: string = `stream:${stepKeyOf(data)}`;
  const next: ChatItem[] = items.slice();
  let index: number = -1;
  for (let i = 0; i < next.length; i++) {
    const item: ChatItem = next[i];
    if (item.kind === 'assistant' && item.id === streamId) {
      index = i;
      break;
    }
  }
  if (index < 0) {
    if (!hasVisibleText(delta)) {
      return items;
    }
    const created: ChatItem = new ChatItem();
    created.id = streamId;
    created.kind = 'assistant';
    created.role = 'assistant';
    created.text = type === 'text-delta' ? delta : '';
    created.reasoning = type === 'reasoning-delta' ? delta : '';
    created.streaming = true;
    created.timestamp = time > 0 ? time : Date.now();
    next.push(created);
    return next;
  }
  const updated: ChatItem = cloneItem(next[index]);
  if (type === 'reasoning-delta') {
    updated.reasoning = `${updated.reasoning}${delta}`;
  } else {
    updated.text = `${updated.text}${delta}`;
  }
  updated.streaming = true;
  updated.rev += 1;
  next[index] = updated;
  return next;
}

function applyToolEvent(items: ChatItem[], data: Record<string, Object>, time: number,
  state: string): ChatItem[] {
  const message: Record<string, Object> = messageRecord(data);
  const source: Record<string, Object> | undefined = asRecord(message['source']);
  let id: string = source !== undefined ? jsonStr(source, 'callId', '') : '';
  if (id.length === 0) {
    id = jsonStr(data, 'callId', '');
  }
  if (id.length === 0) {
    id = jsonStr(data, 'id', '');
  }
  if (id.length === 0) {
    id = `tool:${randomId()}`;
  }
  const name: string = jsonStr(data, 'name', jsonStr(data, 'toolName', 'Tool'));
  const summary: string = jsonStr(data, 'summary', '');
  const failed: boolean = state === 'finished' && toolResultFailed(data);
  const next: ChatItem[] = items.slice();
  let index: number = -1;
  for (let i = 0; i < next.length; i++) {
    const item: ChatItem = next[i];
    if (item.kind === 'tool' && item.id === id) {
      index = i;
      break;
    }
  }
  if (index < 0) {
    const created: ChatItem = new ChatItem();
    created.id = id;
    created.kind = 'tool';
    created.toolName = name;
    created.toolState = failed ? 'failed' : state;
    created.summary = summary;
    created.text = state === 'running' ? toolCallDetailOf(data) : toolResultDetailOf(data);
    created.timestamp = time > 0 ? time : Date.now();
    next.push(created);
    return next;
  }
  const updated: ChatItem = cloneItem(next[index]);
  if (name !== 'Tool') {
    updated.toolName = name;
  }
  if (summary.length > 0) {
    updated.summary = summary;
  }
  updated.toolState = failed ? 'failed' : state;
  if (state === 'finished') {
    updated.text = toolResultDetailOf(data);
  }
  updated.rev += 1;
  next[index] = updated;
  return next;
}

function addApproval(items: ChatItem[], payload: Record<string, Object>, frameRpcId: string): ChatItem[] {
  const approvalId: string = jsonStr(payload, 'approvalId', '');
  if (approvalId.length === 0) {
    return items;
  }
  const id: string = `approval:${approvalId}`;
  for (const item of items) {
    if (item.id === id) {
      return items;
    }
  }
  const created: ChatItem = new ChatItem();
  created.id = id;
  created.kind = 'approval';
  created.approvalId = approvalId;
  created.sessionId = jsonStr(payload, 'sessionId', '');
  created.toolName = jsonStr(payload, 'toolName', 'Harness');
  created.reason = jsonStr(payload, 'reason', '');
  created.frameRpcId = frameRpcId;
  created.timestamp = Date.now();
  const next: ChatItem[] = items.slice();
  next.push(created);
  return next;
}

function resolveApproval(items: ChatItem[], payload: Record<string, Object>): ChatItem[] {
  const approvalId: string = jsonStr(payload, 'approvalId', '');
  const outcome: string = jsonStr(payload, 'outcome', '');
  if (approvalId.length === 0 || outcome.length === 0) {
    return items;
  }
  const next: ChatItem[] = items.slice();
  let changed: boolean = false;
  for (let i = 0; i < next.length; i++) {
    const item: ChatItem = next[i];
    if (item.kind === 'approval' && item.approvalId === approvalId) {
      const updated: ChatItem = cloneItem(item);
      updated.approvalOutcome = outcome;
      updated.rev += 1;
      next[i] = updated;
      changed = true;
    }
  }
  return changed ? next : items;
}

function addQuestion(items: ChatItem[], payload: Record<string, Object>, frameRpcId: string): ChatItem[] {
  const sessionId: string = jsonStr(payload, 'sessionId', '');
  const rawQuestions: Object[] | undefined = asArray(payload['questions']);
  if (sessionId.length === 0 || rawQuestions === undefined || rawQuestions.length === 0) {
    return items;
  }
  const id: string = `question:${frameRpcId.length > 0 ? frameRpcId : randomId()}`;
  const questions: ChatQuestion[] = [];
  for (const raw of rawQuestions) {
    const record: Record<string, Object> | undefined = asRecord(raw);
    if (record === undefined) {
      continue;
    }
    const question: ChatQuestion = new ChatQuestion();
    question.id = jsonStr(record, 'id', '');
    question.question = jsonStr(record, 'question', '');
    question.detail = jsonStr(record, 'detail', '');
    question.header = jsonStr(record, 'header', '');
    question.multiSelect = asBool(record['multiSelect']) === true;
    const rawOptions: Object[] | undefined = asArray(record['options']);
    if (rawOptions !== undefined) {
      for (const rawOption of rawOptions) {
        const optionRecord: Record<string, Object> | undefined = asRecord(rawOption);
        if (optionRecord !== undefined) {
          const label: string = jsonStr(optionRecord, 'label', '');
          if (label.length > 0) {
            question.options.push(label);
          }
        }
      }
    }
    if (question.id.length === 0) {
      continue;
    }
    questions.push(question);
  }
  if (questions.length === 0) {
    return items;
  }
  const next: ChatItem[] = items.slice();
  for (let i = 0; i < next.length; i++) {
    if (next[i].id === id) {
      const updated: ChatItem = cloneItem(next[i]);
      updated.questions = questions;
      updated.rev += 1;
      next[i] = updated;
      return next;
    }
  }
  const created: ChatItem = new ChatItem();
  created.id = id;
  created.kind = 'question';
  created.sessionId = sessionId;
  created.frameRpcId = frameRpcId;
  created.questions = questions;
  created.timestamp = Date.now();
  next.push(created);
  return next;
}

function resolveQuestion(items: ChatItem[], payload: Record<string, Object>): ChatItem[] {
  const questionRpcId: string = jsonStr(payload, 'questionRpcId', '');
  const outcome: string = jsonStr(payload, 'outcome', '');
  if (questionRpcId.length === 0 || outcome.length === 0) {
    return items;
  }
  const targetId: string = `question:${questionRpcId}`;
  const next: ChatItem[] = items.slice();
  let changed: boolean = false;
  for (let i = 0; i < next.length; i++) {
    const item: ChatItem = next[i];
    if (item.kind === 'question' && (item.id === targetId || item.frameRpcId === questionRpcId)) {
      const updated: ChatItem = cloneItem(item);
      updated.questionOutcome = outcome;
      updated.rev += 1;
      next[i] = updated;
      changed = true;
    }
  }
  return changed ? next : items;
}

function eventFromRecord(record: Record<string, Object>): HarnessSessionEvent {
  const event: HarnessSessionEvent = new HarnessSessionEvent();
  event.type = jsonStr(record, 'type', '');
  event.time = jsonNum(record, 'time', 0);
  const seq: number | undefined = asNum(record['seq']);
  if (seq !== undefined) {
    event.seq = seq;
  }
  const data: Record<string, Object> | undefined = asRecord(record['data']);
  if (data !== undefined) {
    event.data = data;
  }
  return event;
}

function messageRecord(data: Record<string, Object>): Record<string, Object> {
  const inner: Record<string, Object> | undefined = asRecord(data['message']);
  return inner !== undefined ? inner : data;
}

function messageTextOf(data: Record<string, Object>): string {
  const message: Record<string, Object> = messageRecord(data);
  const parts: string[] = [];
  collectTextBlocks(message['content'], 'text', parts);
  return parts.join('\n');
}

function messageReasoningOf(data: Record<string, Object>): string {
  const message: Record<string, Object> = messageRecord(data);
  const parts: string[] = [];
  collectTextBlocks(message['content'], 'reasoning', parts);
  return parts.join('\n');
}

function collectTextBlocks(value: Object | undefined, blockType: string, parts: string[]): void {
  const blocks: Object[] | undefined = asArray(value);
  if (blocks === undefined) {
    return;
  }
  for (const block of blocks) {
    const record: Record<string, Object> | undefined = asRecord(block);
    if (record === undefined || jsonStr(record, 'type', '') !== blockType) {
      continue;
    }
    const text: string | undefined = asStr(record['text']);
    if (text !== undefined) {
      parts.push(text);
    }
  }
}

/** 1234567 → 1.2 MB；给文件卡片用。 */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }
  if (bytes >= 1024) {
    return Math.round(bytes / 1024) + ' KB';
  }
  return String(Math.max(0, Math.round(bytes))) + ' B';
}

/**
 * 从 user/message 里挑出 `file` 附件，返回「名称 · 大小」标签。
 * 主机只把 png/jpeg/webp/gif 当图片，HEIC 等格式会以 file part 存下来，
 * 而远端没有读文件字节的接口，所以客户端只能展示，不能预览。
 */
function fileLabelsOf(data: Record<string, Object>): string[] {
  const message: Record<string, Object> = messageRecord(data);
  const blocks: Object[] | undefined = asArray(message['content']);
  const out: string[] = [];
  if (blocks === undefined) {
    return out;
  }
  for (const block of blocks) {
    const record: Record<string, Object> | undefined = asRecord(block);
    if (record === undefined || jsonStr(record, 'type', '') !== 'file') {
      continue;
    }
    const attachment: Record<string, Object> | undefined = asRecord(record['attachment']);
    if (attachment === undefined) {
      continue;
    }
    const name: string = jsonStr(attachment, 'name', '');
    const bytes: number = jsonNum(attachment, 'bytes', 0);
    out.push((name.length > 0 ? name : '附件') + ' · ' + formatBytes(bytes));
  }
  return out;
}

/**
 * 把 `imageRefs` 里存的引用 JSON 还原成主机要的对象。
 * 解析不出来（老记录、字段异常）就返回 undefined，退回只发 attachmentId 的老行为。
 */
function parseAttachmentRef(json: string): Record<string, Object> | undefined {
  if (json.length === 0) {
    return undefined;
  }
  try {
    return asRecord(JSON.parse(json) as Object);
  } catch (error) {
    return undefined;
  }
}

/**
 * 从 user/message 的 content 里挑出图片附件（历史回显用；本地刚发的没有 id）。
 * `idsOut` 与 `refsOut` 下标一一对应：refs 是完整 `ImageAttachmentRef` 的 JSON 字符串，
 * 因为 0.2.2+ 的 `session/attachment` 必须收到 mediaType/bytes/width/height 才能校验通过。
 */
function imageAttachmentsOf(data: Record<string, Object>, idsOut: string[], refsOut: string[]): void {
  const message: Record<string, Object> = messageRecord(data);
  const blocks: Object[] | undefined = asArray(message['content']);
  if (blocks === undefined) {
    return;
  }
  for (const block of blocks) {
    const record: Record<string, Object> | undefined = asRecord(block);
    if (record === undefined || jsonStr(record, 'type', '') !== 'image') {
      continue;
    }
    const attachment: Record<string, Object> | undefined = asRecord(record['attachment']);
    if (attachment === undefined) {
      continue;
    }
    const attachmentId: string = jsonStr(attachment, 'attachmentId', '');
    if (attachmentId.length > 0) {
      idsOut.push(attachmentId);
      refsOut.push(JSON.stringify(attachment));
    }
  }
}

function isHumanUserMessage(data: Record<string, Object>): boolean {
  const message: Record<string, Object> = messageRecord(data);
  const source: Record<string, Object> | undefined = asRecord(message['source']);
  return source !== undefined && jsonStr(source, 'kind', '') === 'user';
}

function messageRequestRpcId(data: Record<string, Object>): string {
  const message: Record<string, Object> = messageRecord(data);
  const source: Record<string, Object> | undefined = asRecord(message['source']);
  if (source === undefined || jsonStr(source, 'kind', '') !== 'user') {
    return '';
  }
  return jsonStr(source, 'rpcId', '');
}

function messageIdOf(data: Record<string, Object>): string {
  const message: Record<string, Object> = messageRecord(data);
  const id: string = jsonStr(message, 'id', '');
  return id.length > 0 ? id : `message:${randomId()}`;
}

function replyGroupOf(data: Record<string, Object>): string {
  const turn: Object | undefined = data['turn'];
  const asString: string | undefined = asStr(turn);
  if (asString !== undefined) {
    return asString;
  }
  const asNumber: number | undefined = asNum(turn);
  if (asNumber !== undefined) {
    return `${asNumber}`;
  }
  return '';
}

function stepKeyOf(data: Record<string, Object>): string {
  const turn: string = replyGroupOf(data);
  const step: Object | undefined = data['step'];
  const stepString: string | undefined = asStr(step);
  const stepNumber: number | undefined = asNum(step);
  const stepPart: string = stepString !== undefined ? stepString
    : stepNumber !== undefined ? `${stepNumber}` : '?';
  return `${turn.length > 0 ? turn : '?'}:${stepPart}`;
}

function hasVisibleText(text: string): boolean {
  return text.replace(/[\s\u00AD\u200B-\u200F\uFEFF]/g, '').length > 0;
}

function toolResultFailed(data: Record<string, Object>): boolean {
  if (asRecord(data['error']) !== undefined) {
    return true;
  }
  if (asBool(data['isError']) === true) {
    return true;
  }
  const message: Record<string, Object> = messageRecord(data);
  if (asBool(message['isError']) === true) {
    return true;
  }
  const content: Object[] | undefined = asArray(message['content']);
  if (content !== undefined) {
    for (const block of content) {
      const record: Record<string, Object> | undefined = asRecord(block);
      if (record !== undefined && jsonStr(record, 'type', '') === 'tool-result'
        && asBool(record['isError']) === true) {
        return true;
      }
    }
  }
  return false;
}

function toolCallDetailOf(data: Record<string, Object>): string {
  const args: string = jsonStr(data, 'arguments', jsonStr(data, 'argumentsDelta', ''));
  if (args.trim().length === 0) {
    return '';
  }
  try {
    const parsed: Object = JSON.parse(args);
    return boundedText(JSON.stringify(parsed, null, 2));
  } catch (e) {
    return boundedText(args);
  }
}

function toolResultDetailOf(data: Record<string, Object>): string {
  const message: Record<string, Object> = messageRecord(data);
  return boundedText(contentBlocksTextOf(message['content']));
}

function contentBlocksTextOf(value: Object | undefined): string {
  const blocks: Object[] | undefined = asArray(value);
  if (blocks === undefined) {
    return '';
  }
  const parts: string[] = [];
  for (const block of blocks) {
    const record: Record<string, Object> | undefined = asRecord(block);
    if (record === undefined) {
      continue;
    }
    const type: string = jsonStr(record, 'type', '');
    if (type === 'text' || type === 'reasoning') {
      const text: string = jsonStr(record, 'text', '');
      if (text.trim().length > 0) {
        parts.push(text);
      }
    } else if (type === 'image') {
      parts.push('[图片]');
    } else if (type === 'tool-result') {
      const nested: string = contentBlocksTextOf(record['content']);
      if (nested.trim().length > 0) {
        parts.push(nested);
      }
    }
  }
  return parts.join('\n\n');
}

function boundedText(text: string): string {
  if (text.length <= MAX_TOOL_DETAIL_CHARS) {
    return text;
  }
  return text.substring(0, MAX_TOOL_DETAIL_CHARS);
}

function mergeHarnessActiveSessions(
  existingSessions: HarnessRemoteSession[],
  activeHarnessSessions: HarnessRemoteSession[],
  archivedSessionIds: string[],
): HarnessRemoteSession[] {
  const archivedSet: Set<string> = new Set<string>(archivedSessionIds);
  const activeIds: Set<string> = new Set<string>();
  for (const item of activeHarnessSessions) {
    activeIds.add(item.sessionId);
  }
  const merged: HarnessRemoteSession[] = activeHarnessSessions.slice();
  for (const existing of existingSessions) {
    if (archivedSet.has(existing.sessionId) && !activeIds.has(existing.sessionId)) {
      merged.push(existing);
    }
  }
  return merged;
}

function mergeHarnessArchivedSessions(
  existingSessions: HarnessRemoteSession[],
  archivedHarnessSessions: HarnessRemoteSession[],
  archivedSessionIds: string[],
): HarnessRemoteSession[] {
  const archivedSet: Set<string> = new Set<string>(archivedSessionIds);
  const incomingIds: Set<string> = new Set<string>();
  for (const item of archivedHarnessSessions) {
    incomingIds.add(item.sessionId);
  }
  const merged: HarnessRemoteSession[] = [];
  for (const existing of existingSessions) {
    if (!archivedSet.has(existing.sessionId) && !incomingIds.has(existing.sessionId)) {
      merged.push(existing);
    }
  }
  for (const item of archivedHarnessSessions) {
    merged.push(item);
  }
  return merged;
}
