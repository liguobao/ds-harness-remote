import { ImageLoad } from '../util/ImageLoad';
import { parsePluginSettings, PluginSettingOperation } from './PluginSettings';
import { HostPluginBundle, readPluginInventory } from './PluginInventory';
import { RemoteClientCore } from './RemoteClientCore';
import { logInfo, logWarn, logError } from '../util/Log';
import { RemoteGateway, RemoteGatewayError, RemoteGatewayStream, StreamHandler, toGatewayError } from './RemoteGateway';
import { jsonStr, jsonNum, asRecord, asArray, asBool } from '../protocol/Types';
import { parseQueuedPrompts, QueuedPrompt } from '../util/QueuedPrompts';
import { NetTrace } from '../util/NetTrace';
import { randomId } from '../crypto/Bytes';
import { util } from '@kit.ArkTS';

/** 目录项（`host/listDirectory`）。 */
export class DirectoryEntry {
  name: string = '';
  path: string = '';
  isDirectory: boolean = false;
  size: number = 0;
}

/** 本会话可见的一个技能（`skills/list`）：`/名字` 即可调用。 */
export class HarnessSkill {
  name: string = '';
  description: string = '';
  /** 是否同时提供给模型自动调用；否则只能由用户手打 `/名字`。 */
  modelInvocable: boolean = false;
}

export const WORKSPACE_TEXT_PAGE_LINES: number = 200;

export class WorkspaceTextPage {
  text: string = '';
  offset: number = 1;
  lines: number = 0;
  eof: boolean = true;
}

export class WorkspaceGitFile {
  path: string = '';
  oldPath: string = '';
  status: string = '';
  staged: boolean = false;
  unstaged: boolean = false;
  additions: number = -1;
  deletions: number = -1;
  isBinary: boolean = false;
}

export class WorkspaceGitStatus {
  isGitRepo: boolean = false;
  branch: string = '';
  headShortSha: string = '';
  hasHead: boolean = false;
  scope: string = 'all';
  files: WorkspaceGitFile[] = [];
  totalFiles: number = 0;
  totalAdditions: number = 0;
  totalDeletions: number = 0;
  truncated: boolean = false;
}

export class WorkspaceGitDiff {
  diff: string = '';
  isBinary: boolean = false;
  additions: number = 0;
  deletions: number = 0;
  truncated: boolean = false;
}

/** 一个 Host 工作区（`workspace/list` item）。 */
export class HarnessWorkspace {
  workspaceId: string = '';
  path: string = '';
  title: string = '';
  sessionIds: string[] = [];
  updatedAt: number = 0;
}

/** 一条自动化定时任务（`schedule/list` 的行，字段按 Host 版本宽容解析）。 */
export class HarnessSchedule {
  id: string = '';
  title: string = '';
  prompt: string = '';
  /** after | at | every | daily | weekly | cron（Host 给什么就是什么）。 */
  kind: string = '';
  /** 下次/预定触发时间（毫秒；0 表示未知）。 */
  scheduledAt: number = 0;
  /** 上次投递时间（毫秒；0 表示没有）。 */
  lastDeliveredAt: number = 0;
  timeZone: string = '';
  expression: string = '';
  /** true = 已结束/停用；Host 用不同字段表达，这里归一。 */
  inactive: boolean = false;
  /** 该任务绑定的会话。 */
  sessionId: string = '';
  /** 原始行，排障时打日志用。 */
  rawKeys: string = '';
}

/** 一条投递记录（`schedule/history`）。 */
export class HarnessScheduleDelivery {
  id: string = '';
  deliveredAt: number = 0;
  status: string = '';
  detail: string = '';
}

/** `workspace/follow` baseline 里的工作区列表 + 归档/置顶会话集合。 */
export class HarnessWorkspaceSnapshot {
  items: HarnessWorkspace[] = [];
  archivedSessionIds: string[] = [];
  pinnedSessionIds: string[] = [];
}

/** One remote Harness session row (`session/list` item). */
export class HarnessRemoteSession {
  sessionId: string = '';
  updatedAt: number = 0;
  running: boolean = false;
  /** 正在排队、等本轮结束后才发出去的消息。 */
  queued: QueuedPrompt[] = [];
  hasQueueSnapshot: boolean = false;
  blank: boolean = false;
  /** `'subagent'` 表示子代理会话；列表默认不展示（对齐 Desktop/Android）。 */
  origin: string = '';
  title: string = '';
  cwd: string = '';
  turns: number = 0;
  searchSnippet: string = '';
  /** Projected context pressure in percent of the context window; 0 when unknown. */
  contextPercent: number = 0;
}

/** One aggregated frame delivered to the UI reducer. */
export class HarnessClientFrame {
  rpcId: string = '';
  payload: Record<string, Object> = {};
}

/** One native Harness session event. */
/** prompt 里的一段图片：data 是标准 base64 的原始字节。 */
export class PromptImagePart {
  mediaType: string = 'image/jpeg';
  base64: string = '';
  name: string = '';
}

export class HarnessSessionEvent {
  type: string = '';
  seq: number = 0;
  time: number = 0;
  data: Record<string, Object> = {};
}

export class HarnessHistoryEntry {
  event: HarnessSessionEvent = new HarnessSessionEvent();
}

export class HistoryPage {
  compactOldestSeq?: number;
  entries: HarnessHistoryEntry[] = [];
  hasMore: boolean = false;
  throughSeq: number = -1;
}

class PendingRemoteEvent {
  event: string = '';
  eventId: string = '';
  sessionId: string = '';
}

class AssistantStreamState {
  attemptId: string = '';
  startedAfterSeq: number = 0;
  turn: number = 0;
  step: number = 0;
  nextIndex: number = 0;
}

/**
 * Remote Harness business client (subset of HarnessAlphaClient): session list,
 * create, prompt, cancel, history paging and the live `session/follow` stream.
 * Aggregated frames flow to `onFrame` for UI reduction.
 */
export class HarnessAlphaClient {
  private core: RemoteClientCore;
  private gateway: RemoteGateway;
  private onFrame: (frame: HarnessClientFrame) => void;
  private hostSessionFormat: number;
  readonly supportsWorkspaceGit: boolean;
  readonly supportsWorkspaceUpload: boolean;
  readonly supportsSessionListArchiveFilter: boolean;
  private sessionsCache: Map<string, HarnessRemoteSession> = new Map();
  private followCursors: Map<string, number> = new Map();
  private pendingEvents: Map<string, PendingRemoteEvent> = new Map();
  private eventsStream: RemoteGatewayStream | undefined = undefined;
  private followStream: RemoteGatewayStream | undefined = undefined;
  private assistantState: AssistantStreamState | undefined = undefined;
  private followGeneration: number = 0;
  private eventClientId: string = '';
  /** `$events` 重开闸门，防止 onClosed 与重开失败互相递归。 */
  private eventsReopening: boolean = false;
  /** 连接已关：重开逻辑据此停手。 */
  private closed: boolean = false;

  constructor(core: RemoteClientCore, hostSessionFormat: number,
    onFrame: (frame: HarnessClientFrame) => void, capabilities: string[]) {
    this.core = core;
    this.gateway = new RemoteGateway(core, capabilities.includes('harness.remote.stream.transfer.v1'));
    this.supportsWorkspaceGit = capabilities.includes('workspace.git.read.v1');
    this.supportsWorkspaceUpload = capabilities.includes('workspace.upload.v1');
    this.supportsSessionListArchiveFilter = capabilities.includes('remote.session.list.archive-filter.v1');
    this.onFrame = onFrame;
    this.hostSessionFormat = hostSessionFormat;
  }

  /** Open the `$events` stream (approval/question waterfalls). */
  async start(): Promise<void> {
    if (this.eventsStream !== undefined || this.closed) {
      return;
    }
    const handler: StreamHandler = new StreamHandler();
    handler.onFrame = (value: Object) => {
      this.routeEventFrame(value);
    };
    handler.onClosed = (error: RemoteGatewayError | undefined) => {
      this.eventsStream = undefined;
      // 这条流只承载审批/问答这类交互。它单独断掉时整条连接还是好的，所以
      // 连接层不会重连——以前就永远收不到下一次审批，手机上「界面卡住没反应」。
      // 这里自己重开一次；重开失败就退回让连接层处理。
      if (error !== undefined) {
        this.emitStreamFailure(error);
      }
      this.reopenEvents();
    };
    const args: Record<string, Object> = {};
    const payload: Record<string, Object> = { 'args': args };
    this.eventsStream = await this.gateway.open('$events', payload, handler);
  }

  /** Reopen a dropped `$events` stream once; a failure goes to the connection layer. */
  private reopenEvents(): void {
    if (this.closed || this.eventsReopening) {
      return;
    }
    this.eventsReopening = true;
    setTimeout(() => {
      this.eventsReopening = false;
      if (this.closed || this.eventsStream !== undefined) {
        return;
      }
      this.start().catch((error: Object) => {
        this.emitStreamFailure(error instanceof Error
          ? new RemoteGatewayError('EVENTS_UNAVAILABLE', error.message)
          : new RemoteGatewayError('EVENTS_UNAVAILABLE', 'The Host event stream could not reopen.'));
      });
    }, 1_000);
  }

  async close(notifyRemote: boolean): Promise<void> {
    this.followGeneration += 1;
    const follow: RemoteGatewayStream | undefined = this.followStream;
    this.followStream = undefined;
    this.assistantState = undefined;
    const events: RemoteGatewayStream | undefined = this.eventsStream;
    this.eventsStream = undefined;
    if (follow !== undefined) {
      follow.close(notifyRemote);
    }
    if (events !== undefined) {
      events.close(notifyRemote);
    }
    this.pendingEvents.clear();
    this.eventClientId = '';
    // 主动关闭连接：重开闸门必须同时关上，否则 onClosed 的定时器会在
    // 断线后仍去开流（新的连接会新建 client，旧 client 的重开纯属浪费）。
    this.closed = true;
  }

  async sessionList(timeoutMs?: number, archivedFilter?: string): Promise<HarnessRemoteSession[]> {
    const request: Record<string, Object> = {};
    const args: Record<string, Object> = { '_request': request };
    const effectiveFilter: string | undefined = this.supportsSessionListArchiveFilter
      ? (archivedFilter !== undefined && archivedFilter.length > 0 ? archivedFilter : 'active')
      : undefined;
    const value: Object = await this.readCatalogue('session/list', args, timeoutMs, effectiveFilter);
    const root: Record<string, Object> | undefined = asRecord(value);
    const items: Object[] | undefined = root !== undefined ? asArray(root['items']) : undefined;
    const sessions: HarnessRemoteSession[] = [];
    if (items !== undefined) {
      for (const item of items) {
        const session: HarnessRemoteSession | undefined = normalizeSession(item);
        if (session !== undefined) {
          sessions.push(session);
          this.sessionsCache.set(session.sessionId, session);
        }
      }
    }
    logInfo('session/list -> ' + sessions.length + ' item(s)');
    // 安全：会话标题通常来自用户第一句 prompt，按 protocol §25 不变量 12 不得进日志
    for (const s0 of sessions) { logInfo('  session ' + s0.sessionId + ' blank=' + s0.blank); }
    return sessions;
  }

  /**
   * 新建会话。workspaceId 与 cwd 互斥（Host 侧会拒绝同时传）；
   * 指定 workspaceId 时由 Host 决定路径。
   */
  async sessionCreate(cwd: string, workspaceId: string = ''): Promise<string> {
    const trimmedWorkspaceId: string = workspaceId.trim();
    const trimmedCwd: string = cwd.trim();
    if (trimmedWorkspaceId.length === 0 && trimmedCwd.length === 0) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'A workspaceId or explicit workspace cwd is required to create a session.');
    }
    const request: Record<string, Object> = {};
    if (trimmedWorkspaceId.length > 0) {
      request['workspaceId'] = trimmedWorkspaceId;
    } else {
      request['cwd'] = cwd;
    }
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('session/create', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const sessionId: string = root !== undefined ? jsonStr(root, 'sessionId', '') : '';
    logInfo('session/create -> ' + sessionId);
    if (sessionId.length === 0) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid session creation result.');
    }
    return sessionId;
  }

  /**
   * Send one prompt.
   * mode='queue' 排在本轮之后，mode='steer' 立刻插话打断当前轮的下一步行动。
   */
  async sessionPrompt(sessionId: string, text: string, requestId: string,
    mode: string = 'queue', images: PromptImagePart[] = []): Promise<void> {
    // 顺序照 DSH：图片在前、文字在后；空文字时只发图片（协议要求 content 至少一项）
    const content: Object[] = [];
    for (const image of images) {
      const part: Record<string, Object> = {
        'type': 'image',
        'mediaType': image.mediaType,
        'data': image.base64
      };
      if (image.name.length > 0) {
        part['name'] = image.name;
      }
      content.push(part);
    }
    if (text.length > 0) {
      const block: Record<string, Object> = { 'type': 'text', 'text': text };
      content.push(block);
    }
    const request: Record<string, Object> = {
      'requestId': requestId,
      'sessionId': sessionId,
      'mode': mode,
      'content': content
    };
    const args: Record<string, Object> = { 'request': request };
    logInfo('session/prompt -> ' + sessionId + ' len=' + text.length + ' images=' + images.length
      + ' mode=' + mode + ' req=' + requestId);
    try {
      await this.callValue('session/prompt', args);
      logInfo('session/prompt ok -> ' + sessionId);
    } catch (error) {
      // ArkTS 不允许 throw 任意类型（arkts-limited-throw），统一归一成 RemoteGatewayError
      if (error instanceof RemoteGatewayError) {
        logError('session/prompt failed');
        throw error;
      }
      const detail: string = error instanceof Error ? error.message : String(error);
      logError('session/prompt failed');
      throw new RemoteGatewayError('PROMPT_FAILED', detail);
    }
  }

  /**
   * 读历史图片字节：`session/attachment` 只允许读该会话日志引用过的附件，
   * 返回标准 base64（主机会校验归属，不是通用文件读取）。
   */
  async sessionAttachment(sessionId: string, attachmentId: string,
    reference?: Record<string, Object>): Promise<string> {
    const request: Record<string, Object> = {
      'sessionId': sessionId,
      'attachmentId': attachmentId
    };
    // 0.2.2+ 的 Host 认完整 `ImageAttachmentRef`（少了 mediaType 等字段会回填失败），
    // 老 Host 只认 `attachmentId`：两个都带上，两边都能过；回执不完整时也不当失败。
    if (reference !== undefined) {
      request['attachment'] = reference;
    }
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('session/attachment', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    if (root === undefined) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid attachment result.');
    }
    const data: string = jsonStr(root, 'data', '');
    if (data.length === 0) {
      throw new RemoteGatewayError('INVALID_MESSAGE',
        'The Host returned an empty attachment.');
    }
    return data;
  }

  async sessionCancel(sessionId: string): Promise<void> {
    const request: Record<string, Object> = { 'sessionId': sessionId };
    const args: Record<string, Object> = { 'request': request };
    await this.callValue('session/cancel', args);
  }

  /** 列目录；兼容 entries/items 与 isDirectory/type 两种字段形状。 */
  async listDirectory(path: string): Promise<DirectoryEntry[]> {
    // 主机侧对应的是 directoryPicker/list，参数是裸 path（不是 {request:{path}}）
    const args: Record<string, Object> = { 'path': path };
    const value: Object = await this.callValue('directoryPicker/list', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    let items: Object[] | undefined = root !== undefined ? asArray(root['entries']) : undefined;
    if (items === undefined && root !== undefined) {
      items = asArray(root['items']);
    }
    const out: DirectoryEntry[] = [];
    if (items !== undefined) {
      for (const item of items) {
        const record: Record<string, Object> | undefined = asRecord(item);
        if (record === undefined) {
          continue;
        }
        const entry: DirectoryEntry = new DirectoryEntry();
        entry.name = jsonStr(record, 'name', '');
        entry.path = jsonStr(record, 'path', '');
        const isDir: Object | undefined = record['isDirectory'];
        if (typeof isDir === 'boolean') {
          entry.isDirectory = isDir as boolean;
        } else {
          entry.isDirectory = jsonStr(record, 'type', '') === 'directory';
        }
        const size: Object | undefined = record['size'];
        entry.size = typeof size === 'number' ? size as number : 0;
        if (entry.name.length > 0) {
          out.push(entry);
        }
      }
    }
    logInfo('listDirectory -> ' + out.length + ' item(s)');
    return out;
  }

  async listSessionFiles(sessionId: string, path: string): Promise<DirectoryEntry[]> {
    const args: Record<string, Object> = { 'workspaceFileScopeId': sessionId, 'path': path || '.' };
    const value = asRecord(await this.callValue('workspaceFiles/list', args));
    const entries = value === undefined ? undefined : asArray(value['entries']);
    if (entries === undefined) {
      throw new Error('INVALID_MESSAGE');
    }
    const result: DirectoryEntry[] = [];
    for (const item of entries) {
      const record = asRecord(item);
      if (record === undefined) {
        continue;
      }
      const name = jsonStr(record, 'name', '');
      const type = jsonStr(record, 'type', '');
      if (name.length === 0 || name === '.' || name === '..' || name.includes('/') || name.includes('\\')
        || (type !== 'directory' && type !== 'file')) {
        continue;
      }
      const entry = new DirectoryEntry();
      entry.name = name;
      entry.isDirectory = type === 'directory';
      result.push(entry);
    }
    return result;
  }

  /** 新建工作区（Host 侧创建目录并登记）。 */
  async workspaceCreate(path: string, title: string): Promise<string> {
    const request: Record<string, Object> = { 'path': path };
    if (title.length > 0) {
      request['title'] = title;
    }
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('workspace/create', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    return root !== undefined ? jsonStr(root, 'workspaceId', '') : '';
  }

  /** 工作区重命名。 */
  async workspaceRename(workspaceId: string, title: string): Promise<void> {
    const request: Record<string, Object> = { 'workspaceId': workspaceId, 'title': title };
    const args: Record<string, Object> = { 'request': request };
    await this.callValue('workspace/rename', args);
    logInfo('workspace/rename ok');
  }

  /** 删除工作区（不删除磁盘目录，Host 侧只摘除登记）。 */
  async workspaceDelete(workspaceId: string): Promise<void> {
    const request: Record<string, Object> = { 'workspaceId': workspaceId };
    const args: Record<string, Object> = { 'request': request };
    await this.callValue('workspace/delete', args);
    logInfo('workspace/delete ok');
  }

  /**
   * 列出 Host 上的工作区。
   *
   * 主机没有 `workspace/list`（不在 Remote allowlist 里），目录来自
   * `workspace/follow` 的第一帧 baseline（`{type:'baseline', value:{items:[…]}}`），
   * 取到就立刻关掉这条流。
   */
  async workspaceList(): Promise<HarnessWorkspaceSnapshot> {
    let items: Object[] | undefined = undefined;
    let archivedIds: string[] = [];
    let pinnedIds: string[] = [];
    let firstFrame: ((value: Object) => void) | undefined = undefined;
    const first: Promise<Object> = new Promise<Object>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new RemoteGatewayError('STREAM_TIMEOUT', 'The workspace baseline did not arrive in time.'));
      }, 15000);
      firstFrame = (value: Object): void => {
        clearTimeout(timer);
        resolve(value);
      };
    });
    const onFrame: (value: Object) => void = (value: Object) => {
      const cb = firstFrame;
      if (cb !== undefined) {
        firstFrame = undefined;
        cb(value);
      }
    };
    const handler: StreamHandler = new StreamHandler();
    handler.onFrame = onFrame;
    handler.onClosed = () => {
      return;
    };
    // 流的 payload 走 Typert 信封 {args:{…}}（和 session/follow 一致）；workspace/follow 无参数
    const emptyArgs: Record<string, Object> = {};
    const payload: Record<string, Object> = { 'args': emptyArgs };
    const stream: RemoteGatewayStream = await this.gateway.open('workspace/follow', payload, handler);
    try {
      const frame: Record<string, Object> | undefined = asRecord(await first);
      const baseline: Record<string, Object> | undefined =
        frame !== undefined ? asRecord(frame['value']) : undefined;
      items = baseline !== undefined ? asArray(baseline['items']) : undefined;
      archivedIds = baseline !== undefined ? stringListOf(baseline['archivedSessionIds']) : [];
      pinnedIds = baseline !== undefined ? stringListOf(baseline['pinnedSessionIds']) : [];
      logInfo('workspace/follow baseline -> ' + (items !== undefined ? items.length : 0) + ' item(s), archived='
        + archivedIds.length + ' pinned=' + pinnedIds.length);
    } finally {
      stream.close(false);
    }
    const out: HarnessWorkspace[] = [];
    if (items !== undefined) {
      for (const item of items) {
        const record: Record<string, Object> | undefined = asRecord(item);
        if (record === undefined) {
          continue;
        }
        const workspace: HarnessWorkspace = new HarnessWorkspace();
        workspace.workspaceId = jsonStr(record, 'workspaceId', '');
        workspace.path = jsonStr(record, 'path', '');
        workspace.title = jsonStr(record, 'title', '');
        workspace.sessionIds = stringListOf(record['sessionIds']);
        const updated: Object | undefined = record['updatedAt'];
        workspace.updatedAt = typeof updated === 'number' ? updated : 0;
        if (workspace.workspaceId.length > 0) {
          out.push(workspace);
        }
      }
    }
    logInfo('workspace/list -> ' + out.length + ' item(s)');
    const snapshot: HarnessWorkspaceSnapshot = new HarnessWorkspaceSnapshot();
    snapshot.items = out;
    snapshot.archivedSessionIds = archivedIds;
    snapshot.pinnedSessionIds = pinnedIds;
    return snapshot;
  }

  /**
   * 把本地文件上传到会话工作区，返回提交后的相对路径（`./名字`）。
   *
   * 主机不给通用写文件能力，唯一入口是 `workspace.upload.*` 这一组受限 RPC。
   * `read` 由调用方给，这样同一套上传逻辑既能喂内存字节也能喂文件句柄。
   */
  async uploadWorkspaceFile(sessionId: string, name: string,
    read: (offset: number, length: number) => Uint8Array, totalBytes: number,
    onProgress?: (sent: number, total: number) => void): Promise<string> {
    if (!this.supportsWorkspaceUpload) {
      throw new RemoteGatewayError('FEATURE_NOT_SUPPORTED', 'The Host does not support workspace upload.');
    }
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
      throw new RemoteGatewayError('UPLOAD_INVALID', 'Invalid upload size.');
    }
    const uploadId: string = randomId();
    const scope: Record<string, Object> = { 'sessionId': sessionId, 'uploadId': uploadId };
    let opened: boolean = false;
    try {
      const openParams: Record<string, Object> = { 'sessionId': sessionId, 'uploadId': uploadId };
      openParams['name'] = name;
      openParams['totalBytes'] = totalBytes;
      const open = asRecord(await this.core.rpc('workspace.upload.open', openParams));
      opened = true;
      const chunkBytes: number = open === undefined ? 0 : jsonNum(open, 'chunkBytes', 0);
      if (chunkBytes <= 0 || chunkBytes > 256 * 1024) {
        throw new RemoteGatewayError('UPLOAD_INVALID', 'The Host returned an invalid chunk size.');
      }
      const helper: util.Base64Helper = new util.Base64Helper();
      let offset: number = 0;
      while (offset < totalBytes) {
        const length: number = Math.min(chunkBytes, totalBytes - offset);
        const chunk: Uint8Array = read(offset, length);
        if (chunk.byteLength !== length) {
          throw new RemoteGatewayError('UPLOAD_INVALID', 'The file changed while it was being read.');
        }
        const chunkParams: Record<string, Object> = { 'sessionId': sessionId, 'uploadId': uploadId };
        chunkParams['offset'] = offset;
        chunkParams['data'] = helper.encodeToStringSync(chunk);
        const ack = asRecord(await this.core.rpc('workspace.upload.chunk', chunkParams));
        offset += length;
        if (ack === undefined || jsonNum(ack, 'receivedBytes', -1) !== offset) {
          throw new RemoteGatewayError('UPLOAD_INVALID', 'The Host did not acknowledge the chunk.');
        }
        if (onProgress !== undefined) {
          onProgress(offset, totalBytes);
        }
      }
      const result = asRecord(await this.core.rpc('workspace.upload.commit', scope));
      const path: string = result === undefined ? '' : jsonStr(result, 'path', '');
      if (path.length === 0) {
        throw new RemoteGatewayError('UPLOAD_INVALID', 'The Host returned no committed path.');
      }
      return path;
    } catch (error) {
      // 打开过就必须收尾，否则这次上传会一直占着主机的两个名额之一直到超时。
      if (opened) {
        this.core.rpc('workspace.upload.abort', scope, 5000).catch(() => undefined);
      }
      // ArkTS 不允许 throw 任意类型（arkts-limited-throw）。
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  private async workspaceGitCall(method: string, args: Record<string, Object>): Promise<Record<string, Object>> {
    if (!this.supportsWorkspaceGit) {
      throw new RemoteGatewayError('FEATURE_NOT_SUPPORTED', 'The Host does not support workspace Git review.');
    }
    const result = asRecord(await this.core.rpc(method, args));
    if (result === undefined) throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid workspace Git response.');
    return result;
  }

  async workspaceGitStatus(sessionId: string, scope: string = 'all'): Promise<WorkspaceGitStatus> {
    const args: Record<string, Object> = { 'sessionId': sessionId, 'scope': scope };
    const root = await this.workspaceGitCall('workspace.git.status', args);
    const result = new WorkspaceGitStatus();
    result.isGitRepo = root['isGitRepo'] === true;
    result.branch = jsonStr(root, 'branch', '');
    result.headShortSha = jsonStr(root, 'headShortSha', '');
    result.hasHead = root['hasHead'] === true;
    result.scope = jsonStr(root, 'scope', scope);
    result.totalFiles = numberValue(root['totalFiles']);
    result.totalAdditions = numberValue(root['totalAdditions']);
    result.totalDeletions = numberValue(root['totalDeletions']);
    result.truncated = root['truncated'] === true;
    const items = asArray(root['files']);
    if (items !== undefined) {
      for (const item of items) {
        const row = asRecord(item);
        if (row === undefined) continue;
        const file = new WorkspaceGitFile();
        file.path = jsonStr(row, 'path', '');
        file.oldPath = jsonStr(row, 'oldPath', '');
        if (file.path.length === 0) continue;
        file.status = jsonStr(row, 'status', 'modified');
        file.staged = row['staged'] === true;
        file.unstaged = row['unstaged'] === true;
        file.additions = nullableNumberValue(row['additions']);
        file.deletions = nullableNumberValue(row['deletions']);
        file.isBinary = row['isBinary'] === true;
        result.files.push(file);
      }
    }
    return result;
  }

  async workspaceGitDiff(sessionId: string, path: string, scope: string = 'all'): Promise<WorkspaceGitDiff> {
    const args: Record<string, Object> = { 'sessionId': sessionId, 'path': path, 'scope': scope, 'contextLines': 3 };
    const root = await this.workspaceGitCall('workspace.git.diff', args);
    const result = new WorkspaceGitDiff();
    result.diff = jsonStr(root, 'diff', '');
    result.isBinary = root['isBinary'] === true;
    result.additions = numberValue(root['additions']);
    result.deletions = numberValue(root['deletions']);
    result.truncated = root['truncated'] === true;
    return result;
  }

  /** 列出可用斜杠命令；主机返回空时由调用方回退到内置清单。 */
  async commandsList(sessionId: string): Promise<Record<string, Object>[]> {
    // commands/list 同样按 agentId 传参，且返回的是数组本身（不是 {items}）
    const args: Record<string, Object> = { 'agentId': sessionId };
    const value: Object = await this.callValue('commands/list', args);
    const direct: Object[] | undefined = asArray(value);
    const root: Record<string, Object> | undefined = asRecord(value);
    const items: Object[] | undefined = direct !== undefined ? direct
      : (root !== undefined ? asArray(root['items']) : undefined);
    const out: Record<string, Object>[] = [];
    if (items !== undefined) {
      for (const item of items) {
        const record: Record<string, Object> | undefined = asRecord(item);
        if (record !== undefined) {
          out.push(record);
        }
      }
    }
    return out;
  }

  /**
   * 本会话可见的技能目录（`skills/list`）。
   * 形状按 Host descriptor：`{ args: { request: { sessionId } } }` → `{ skills: [...] }`。
   * `path` 是可选的 SKILL.md 绝对路径，客户端用不到，只要名字/描述。
   */
  async skillsList(sessionId: string): Promise<HarnessSkill[]> {
    const request: Record<string, Object> = { 'sessionId': sessionId };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('skills/list', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const rows: Object[] | undefined = root !== undefined ? asArray(root['skills']) : undefined;
    const out: HarnessSkill[] = [];
    if (rows !== undefined) {
      for (const row of rows) {
        const record: Record<string, Object> | undefined = asRecord(row);
        if (record === undefined) {
          continue;
        }
        const name: string = jsonStr(record, 'name', '');
        if (name.length === 0) {
          continue;
        }
        const skill: HarnessSkill = new HarnessSkill();
        skill.name = name;
        skill.description = jsonStr(record, 'description', '');
        skill.modelInvocable = asBool(record['modelInvocable']) === true;
        out.push(skill);
      }
    }
    return out;
  }

  /**
   * 执行一条斜杠命令。
   *
   * 参数形状按 DSH 的 commands/execute descriptor：`agentId`（= SessionId，lookup 传参）、
   * `line`、以及必填的 `submittedAttachments`（空数组）。以前包成 {request:{sessionId,line}}
   * 会被判 "RPC parameters are invalid"，于是 /compact、/permission 全都静默回退成普通消息。
   */
  async commandsExecute(sessionId: string, line: string): Promise<Record<string, Object> | undefined> {
    const attachments: Object[] = [];
    const args: Record<string, Object> = {
      'agentId': sessionId,
      'line': line,
      'submittedAttachments': attachments
    };
    const value: Object = await this.callValue('commands/execute', args);
    logInfo('commands/execute ok');
    return asRecord(value);
  }

  async readWorkspaceText(sessionId: string, path: string, offset: number): Promise<WorkspaceTextPage> {
    const range: Record<string, Object> = { 'offset': offset, 'limit': WORKSPACE_TEXT_PAGE_LINES };
    const args: Record<string, Object> = { 'workspaceFileScopeId': sessionId, 'path': path, 'range': range };
    const value = asRecord(await this.callValue('workspaceFiles/read', args));
    if (value === undefined || typeof value['text'] !== 'string' || typeof value['offset'] !== 'number'
      || typeof value['lines'] !== 'number' || typeof value['eof'] !== 'boolean') {
      throw new Error('INVALID_MESSAGE');
    }
    const page = new WorkspaceTextPage();
    page.text = value['text'] as string;
    page.offset = value['offset'] as number;
    page.lines = value['lines'] as number;
    page.eof = value['eof'] as boolean;
    return page;
  }

  /**
   * 读主机上的图片字节（base64）。路径可以是绝对路径，也可以是相对工作区根目录的路径；
   * 主机侧 workspaceFiles/readBytes 允许读工作区外的文件，所以 /tmp 这类也能取。
   */
  async readFileBase64(sessionId: string, path: string): Promise<string> {
    const options: Record<string, Object> = {};
    const args: Record<string, Object> = {
      'workspaceFileScopeId': sessionId,
      'path': path,
      'options': options
    };
    const value: Object = await this.callValue('workspaceFiles/readBytes', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const data: string = root !== undefined ? jsonStr(root, 'data', '') : '';
    logInfo('workspaceFiles/readBytes ok bytes(base64)=' + data.length);
    return data;
  }

  /**
   * 经 Host 的 loopback 白名单端口拉取一张图片（返回标准 base64）。
   * 用于 rinko 这类把图片发布在 Host `127.0.0.1:<port>` 上的插件；端口须在
   * Host Remote 设置里加入 loopback.ports 白名单。协议单响应上限 1MB
   * （LOOPBACK_MAX_BODY_BYTES），更大的图片会被 Host 拒绝。
   */
  async loopbackHttpGet(port: number, path: string, task: ImageLoad): Promise<string> {
    const id: string = randomId();
    const openArgs: Record<string, Object> = {
      'op': 'http.open',
      'id': id,
      'port': port,
      'path': path,
      'method': 'GET',
      'headers': []
    };
    const helper: util.Base64Helper = new util.Base64Helper();
    const parts: Uint8Array[] = [];
    let done: boolean = false;
    let rounds: number = 0;
    task.progress();
    // open 尚未返回时 Host 可能还没登记句柄，等其结束再清理。
    let closing: boolean = false;
    try {
      const opened: Record<string, Object> | undefined = asRecord(await this.loopbackCall(openArgs));
      task.progress();
      task.onCancel = () => {
        closing = true;
        this.closeLoopback(id);
      };
      const status: Object | undefined = opened === undefined ? undefined : opened['status'];
      if (typeof status !== 'number' || status < 200 || status >= 300) {
        throw new RemoteGatewayError('LOOPBACK_HTTP', '图片服务返回 ' + String(status));
      }
      // 每段 base64 独立补齐，逐段解码后整体重编码。
      while (!done) {
        rounds = rounds + 1;
        if (rounds > 40) {
          throw new RemoteGatewayError('LOOPBACK_LOOP', '图片读取超过上限');
        }
        const readArgs: Record<string, Object> = { 'op': 'http.read', 'id': id };
        const read: Record<string, Object> | undefined =
          asRecord(await this.loopbackCall(readArgs));
        task.progress();
        if (read === undefined) {
          throw new RemoteGatewayError('LOOPBACK_READ', '读取图片失败');
        }
        const segment: string = jsonStr(read, 'data', '');
        if (segment.length > 0) {
          parts.push(helper.decodeSync(segment));
        }
        done = read['done'] === true;
        logInfo('loopback read round=' + rounds + ' seg=' + segment.length + ' done=' + String(done));
      }
    } finally {
      task.onCancel = undefined;
      if (!closing) {
        this.closeLoopback(id);
      }
    }
    let total: number = 0;
    for (const part of parts) {
      total += part.length;
    }
    if (total === 0) {
      throw new RemoteGatewayError('LOOPBACK_EMPTY', '图片为空');
    }
    const all: Uint8Array = new Uint8Array(total);
    let offset: number = 0;
    for (const part of parts) {
      all.set(part, offset);
      offset += part.length;
    }
    logInfo('loopback image bytes=' + total);
    return helper.encodeToStringSync(all);
  }

  /**
   * 调 Host 的顶层 RPC `loopback.call`：该方法直接吃 LoopbackRequest，
   * 不像 harness.remote.call 的 endpoint 那样由 callValue 包一层 `{ args }`。
   */
  private async loopbackCall(request: Record<string, Object>): Promise<Object> {
    let response: Object;
    try {
      response = await this.core.rpc('loopback.call', request, 20000);
    } catch (error) {
      throw toGatewayError(error);
    }
    const root: Record<string, Object> | undefined = asRecord(response);
    if (root !== undefined) {
      const okValue: Object | undefined = root['ok'];
      if (okValue === true) {
        const value: Object | undefined = root['value'];
        return value !== undefined ? value : new Object();
      }
      if (okValue === false) {
        const error: Record<string, Object> | undefined = asRecord(root['error']);
        if (error !== undefined) {
          throw new RemoteGatewayError(jsonStr(error, 'code', 'internal'),
            jsonStr(error, 'message', 'The Host rejected the loopback request.'));
        }
      }
    }
    return response;
  }

  private async closeLoopback(id: string): Promise<void> {
    try {
      const closeArgs: Record<string, Object> = { 'op': 'close', 'id': id };
      await this.loopbackCall(closeArgs);
    } catch (error) {
      // 关闭失败不影响结果，忽略。
    }
  }

  /** OfficeKit / legacy officeToPdf conversion used by the native file viewer. */
  async officeGeneration(): Promise<string> {
    const timeoutMs = 120000;
    try {
      return officeGenerationValue(await this.callValue('officeKit/generation', {}, timeoutMs));
    } catch (error) {
      if (!officeFallbackAllowed(error)) throw new Error(String(error));
      return officeGenerationValue(await this.callValue('officeToPdf/generation', {}, timeoutMs));
    }
  }

  async renderOfficePdf(sessionId: string, path: string): Promise<string> {
    const args: Record<string, Object> = {
      'workspaceFileScopeId': sessionId,
      'path': path,
      'priority': 'foreground'
    };
    let value: Record<string, Object> | undefined;
    try {
      value = asRecord(await this.callValue('officeKit/render', args, 120000));
    } catch (error) {
      if (!officeFallbackAllowed(error)) throw new Error(String(error));
      value = asRecord(await this.callValue('officeToPdf/render', args, 120000));
    }
    return value === undefined ? '' : jsonStr(value, 'data', '');
  }

  /** 语音转文字：把手里的 WAV（base64）交给主机上的语音提供商。 */
  async speechTranscribe(audioBase64: string, language: string): Promise<string> {
    const request: Record<string, Object> = { 'audioBase64': audioBase64 };
    if (language.length > 0) {
      request['language'] = language;
    }
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('speech/transcribe', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const text: string = root !== undefined ? jsonStr(root, 'text', '') : '';
    logInfo('speech/transcribe ok -> ' + text.length + ' chars');
    return text;
  }

  /** 重命名会话。 */
  async sessionRename(sessionId: string, title: string): Promise<void> {
    const request: Record<string, Object> = { 'sessionId': sessionId, 'title': title };
    const args: Record<string, Object> = { 'request': request };
    await this.callValue('session/rename', args);
    logInfo('session/rename ok -> ' + sessionId);
  }

  /**
   * 定时任务列表。协议不放行 `schedule/create`（创建走会话里的官方 `schedule_create` 工具），
   * 客户端只做列表 / 投递历史 / 修改 / 删除。
   */
  async scheduleList(sessionId: string): Promise<HarnessSchedule[]> {
    const request: Record<string, Object> = {};
    if (sessionId.length > 0) {
      request['sessionId'] = sessionId;
    }
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('schedule/list', args);
    const direct: Object[] | undefined = asArray(value);
    const root: Record<string, Object> | undefined = asRecord(value);
    const items: Object[] | undefined = direct !== undefined ? direct
      : (root !== undefined ? asArray(root['items']) : undefined);
    const out: HarnessSchedule[] = [];
    if (items !== undefined) {
      for (const item of items) {
        const parsed: HarnessSchedule | undefined = normalizeSchedule(item, sessionId);
        if (parsed !== undefined) {
          out.push(parsed);
        }
      }
    }
    logInfo('schedule/list -> ' + out.length + ' item(s)');
    return out;
  }

  /** 删除一条定时任务；返回 Host 的业务结果文本（失败时抛出）。 */
  async scheduleDelete(sessionId: string, id: string): Promise<void> {
    const request: Record<string, Object> = { 'sessionId': sessionId, 'id': id };
    const args: Record<string, Object> = { 'request': request };
    await this.callValue('schedule/delete', args);
    logInfo('schedule/delete ok -> ' + id);
  }

  /** 投递历史（最近的在前）。 */
  async scheduleHistory(sessionId: string, id: string, limit: number): Promise<HarnessScheduleDelivery[]> {
    const request: Record<string, Object> = {
      'sessionId': sessionId,
      'id': id,
      'limit': limit
    };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('schedule/history', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const records: Object[] | undefined = root !== undefined ? asArray(root['records']) : undefined;
    const out: HarnessScheduleDelivery[] = [];
    if (records !== undefined) {
      for (const item of records) {
        const record: Record<string, Object> | undefined = asRecord(item);
        if (record === undefined) {
          continue;
        }
        const delivery: HarnessScheduleDelivery = new HarnessScheduleDelivery();
        delivery.id = jsonStr(record, 'id', '');
        delivery.deliveredAt = toMs(record['deliveredAt']);
        delivery.status = jsonStr(record, 'status', '');
        delivery.detail = jsonStr(record, 'detail', jsonStr(record, 'message', ''));
        out.push(delivery);
      }
    }
    logInfo('schedule/history -> ' + out.length + ' record(s)');
    return out;
  }

  /** 归档会话；返回主机确认后的完整归档集合。 */
  async sessionArchive(sessionId: string): Promise<string[]> {
    const request: Record<string, Object> = { 'sessionId': sessionId, 'stopActivity': true };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('workspace/archiveSession', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const ids: string[] = root !== undefined ? stringListOf(root['archivedSessionIds']) : [];
    logInfo('session/archive ok -> ' + sessionId + ' archived=' + ids.length);
    return ids;
  }

  /** 取消归档；返回主机确认后的完整归档集合。 */
  async sessionUnarchive(sessionId: string): Promise<string[]> {
    const request: Record<string, Object> = { 'sessionId': sessionId };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('workspace/unarchiveSession', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const ids: string[] = root !== undefined ? stringListOf(root['archivedSessionIds']) : [];
    logInfo('session/unarchive ok -> ' + sessionId + ' archived=' + ids.length);
    return ids;
  }

  /** 把会话置顶；返回主机确认后的完整置顶集合。 */
  async sessionPin(sessionId: string): Promise<string[]> {
    const request: Record<string, Object> = { 'sessionId': sessionId };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('workspace/pinSession', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const ids: string[] = root !== undefined ? stringListOf(root['pinnedSessionIds']) : [];
    logInfo('session/pin ok -> ' + sessionId + ' pinned=' + ids.length);
    return ids;
  }

  /** 取消置顶；返回主机确认后的完整置顶集合。 */
  async sessionUnpin(sessionId: string): Promise<string[]> {
    const request: Record<string, Object> = { 'sessionId': sessionId };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('workspace/unpinSession', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const ids: string[] = root !== undefined ? stringListOf(root['pinnedSessionIds']) : [];
    logInfo('session/unpin ok -> ' + sessionId + ' pinned=' + ids.length);
    return ids;
  }

  /**
   * 改排队消息的去向：`steer` 插队立刻发，`remove` 从队列里撤掉。
   * HOST 端方法名见 harness-remote-bridge 的放行清单 `session/updateQueue`。
   */
  async updateQueue(sessionId: string, itemId: string, kind: string): Promise<void> {
    const action: Record<string, Object> = { 'kind': kind };
    const request: Record<string, Object> = { 'sessionId': sessionId, 'itemId': itemId, 'action': action };
    const args: Record<string, Object> = { 'request': request };
    const result = asRecord(await this.callValue('session/updateQueue', args));
    if (result?.['accepted'] !== true) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host did not accept the queue update.');
    }
  }
  /** 检索当前主机上的会话正文。 */
  async sessionSearch(query: string): Promise<HarnessRemoteSession[]> {
    const request: Record<string, Object> = { 'query': query };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('session/search', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const items: Object[] | undefined = root !== undefined ? asArray(root['items']) : undefined;
    const sessions: HarnessRemoteSession[] = [];
    let skipped: number = 0;
    if (items !== undefined) {
      for (const item of items) {
        const normalized: HarnessRemoteSession | undefined = normalizeSearchItem(item);
        if (normalized !== undefined) {
          const row: Record<string, Object> | undefined = asRecord(item);
          normalized.searchSnippet = row === undefined ? '' : jsonStr(row, 'snippet', '');
          sessions.push(normalized);
        } else {
          skipped++;
        }
      }
    }
    // 搜索结果的字段形状随主机版本变化，记录跳过数量便于排查「搜不到」。
    logInfo('session/search -> ' + sessions.length + ' item(s), skipped=' + skipped);
    return sessions;
  }

  /** 会话的用量与上下文占用等投影值（主机侧观察，不会激活 Agent）。 */
  async sessionProjections(sessionId: string): Promise<Record<string, Object>> {
    const request: Record<string, Object> = { 'sessionId': sessionId };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('session/projections', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    return root !== undefined ? root : {};
  }

  /** 可用模型目录（含每个模型的推理等级选项）。 */
  async modelCatalog(): Promise<Record<string, Object>> {
    // session/modelCatalog 在主机侧没有参数（descriptor parameters: []），
    // 包一层 {request:{}} 会被 typert gateway 判成 unexpected "request"。
    const args: Record<string, Object> = {};
    const value: Object = await this.callValue('session/modelCatalog', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    return root !== undefined ? root : {};
  }

  /** 为当前会话切换模型。 */
  async selectModel(sessionId: string, provider: string, model: string,
    reasoningEffort: string): Promise<void> {
    const request: Record<string, Object> = {
      'sessionId': sessionId,
      'provider': provider,
      'model': model
    };
    if (reasoningEffort.length > 0) {
      request['reasoningEffort'] = reasoningEffort;
    }
    const args: Record<string, Object> = { 'request': request };
    await this.callValue('session/selectModel', args);
    logInfo('session/selectModel ok -> ' + provider + '/' + model);
  }

  /** 切换当前会话的权限预设（read-only / workspace-write / danger-full-access）。 */
  async selectPermission(sessionId: string, preset: string): Promise<void> {
    const request: Record<string, Object> = { 'sessionId': sessionId, 'preset': preset };
    const args: Record<string, Object> = { 'request': request };
    await this.callValue('session/selectPermission', args);
    logInfo('session/selectPermission ok -> ' + preset);
  }

  /** 从某个消息序号分叉出一个新会话。 */
  async sessionFork(sessionId: string, atSeq: number): Promise<string> {
    const request: Record<string, Object> = { 'sessionId': sessionId };
    if (atSeq >= 0) {
      request['atSeq'] = atSeq;
    }
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('session/fork', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const forkedId: string = root !== undefined ? jsonStr(root, 'sessionId', '') : '';
    if (forkedId.length === 0) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid fork result.');
    }
    return forkedId;
  }

  /** Page older history through `session/page` (needs a live follow cursor). */
  async sessionPage(sessionId: string, beforeSeq: number, maxMessages: number): Promise<HistoryPage> {
    const cursor: number | undefined = this.followCursors.get(sessionId);
    const throughSeq: number = cursor !== undefined ? cursor : beforeSeq;
    const address: Record<string, Object> = { 'kind': 'session', 'sessionId': sessionId };
    const request: Record<string, Object> = {
      'address': address,
      'throughSeq': throughSeq,
      'beforeSeq': beforeSeq,
      'maxMessages': maxMessages
    };
    const args: Record<string, Object> = { 'request': request };
    const value: Object = await this.callValue('session/page', args);
    const root: Record<string, Object> | undefined = asRecord(value);
    const records: Object[] | undefined = root !== undefined ? asArray(root['records']) : undefined;
    const page: HistoryPage = new HistoryPage();
    page.entries = records !== undefined ? entriesFromRecords(records) : [];
    const boundary: Object | undefined = root?.['compactOldestSeq'];
    if (typeof boundary === 'number' && Number.isSafeInteger(boundary) && boundary >= 0 && boundary < beforeSeq) {
      page.compactOldestSeq = boundary;
    }
    page.hasMore = root !== undefined ? asBool(root['hasMore']) === true : false;
    page.throughSeq = throughSeq;
    return page;
  }

  /**
   * Load one session: without `beforeSeq` opens a fresh `session/follow`
   * stream (snapshot + live events); with `beforeSeq` pages older history.
   */
  async sessionHistory(sessionId: string, beforeSeq: number, maxMessages: number): Promise<HistoryPage> {
    if (beforeSeq >= 0) {
      return this.sessionPage(sessionId, beforeSeq, maxMessages);
    }
    const generation: number = ++this.followGeneration;
    await this.closeFollowStream();
    if (generation !== this.followGeneration) {
      throw new RemoteGatewayError('CANCELLED', 'The session follow was superseded.');
    }
    let page: HistoryPage;
    try {
      page = await this.openFollow(sessionId, maxMessages, generation);
    } catch (error) {
      // 偶发的一次「首帧没回来」（切直连的瞬间、主机刚好在回放大快照）不该直接糊用户一脸红条：
      // 关掉这条流，等 600ms 自动重开一次。只有第二次也失败才往上抛。
      if (error instanceof RemoteGatewayError && error.code === 'CANCELLED') {
        throw error;
      }
      const detail: string = error instanceof Error ? error.message : String(error);
      logWarn('openFollow failed once (');
      NetTrace.record('session/follow 自动重开', 0, '首次打开失败', true);
      await this.closeFollowStream();
      await delay(600);
      if (generation !== this.followGeneration) {
        throw new RemoteGatewayError('CANCELLED', 'The session follow was superseded.');
      }
      page = await this.openFollow(sessionId, maxMessages, generation);
    }
    if (generation !== this.followGeneration) {
      throw new RemoteGatewayError('CANCELLED', 'The session follow was superseded.');
    }
    return page;
  }

  private async openFollow(sessionId: string, maxMessages: number, generation: number): Promise<HistoryPage> {
    logInfo('openFollow sessionId=' + sessionId + ' maxMessages=' + maxMessages);
    let firstFrameResolve: ((value: Object) => void) | undefined = undefined;
    let firstFrameReject: ((error: RemoteGatewayError) => void) | undefined = undefined;
    const firstFrame: Promise<Object> = new Promise<Object>((resolve, reject) => {
      firstFrameResolve = resolve;
      firstFrameReject = reject;
    });
    const handler: StreamHandler = new StreamHandler();
    handler.onFrame = (value: Object) => {
      const resolveFirst: ((value: Object) => void) | undefined = firstFrameResolve;
      if (resolveFirst !== undefined) {
        firstFrameResolve = undefined;
        firstFrameReject = undefined;
        resolveFirst(value);
        return;
      }
      if (this.followGeneration !== generation) {
        return;
      }
      for (const entry of this.entriesFromFollowFrame(value)) {
        const payload: Record<string, Object> = {
          'type': 'session/event',
          'sessionId': sessionId,
          'event': entry.event
        };
        this.emitFrame('', payload);
      }
    };
    handler.onClosed = (error: RemoteGatewayError | undefined) => {
      if (this.followStream !== undefined && this.followStream.isClosed()) {
        this.followStream = undefined;
      }
      const rejectFirst: ((error: RemoteGatewayError) => void) | undefined = firstFrameReject;
      if (rejectFirst !== undefined) {
        firstFrameResolve = undefined;
        firstFrameReject = undefined;
        rejectFirst(error !== undefined ? error
          : new RemoteGatewayError('CANCELLED', 'The session follow closed.'));
        return;
      }
      if (error !== undefined) {
        this.emitStreamFailure(error);
      }
    };
    const address: Record<string, Object> = { 'kind': 'session', 'sessionId': sessionId };
    const request: Record<string, Object> = {
      'address': address,
      'maxMessages': maxMessages
    };
    // The Host gateway requires the Typert argument envelope { args: { request } };
    // `assistantStream` is a response-side snapshot field, never a request flag.
    const inner: Record<string, Object> = { 'request': request };
    const payload: Record<string, Object> = { 'args': inner };
    // 流打开给 12 秒、首帧 20 秒：TURN 半开时干等会让用户以为卡死，
    // 快速失败才能尽快走「重连并重新打开」。实测（中继下）打开 0.85s、首帧 0.77s，
    // 留 14 倍以上余量，正常慢也不会误判。
    // 打点分两段：打开 RPC（谁在拖：链路还是主机）与首帧快照（主机回放历史要多久）。
    // 打开 RPC 本身的耗时由 RemoteClientCore 以 endpoint 为标签记，这里只补首帧这一段。
    const openStartedAt: number = Date.now();
    const stream: RemoteGatewayStream = await this.gateway.open('session/follow', payload, handler, 12000);
    const openMs: number = Date.now() - openStartedAt;
    if (generation !== this.followGeneration) {
      stream.close(false);
      throw new RemoteGatewayError('CANCELLED', 'The session follow was superseded.');
    }
    this.followStream = stream;
    const firstFrameAt: number = Date.now();
    let first: Object;
    try {
      first = await withTimeout(firstFrame, 20000);
    } catch (error) {
      // ArkTS 不允许 throw 任意类型（arkts-limited-throw），统一归一成 RemoteGatewayError
      const detail: string = error instanceof Error ? error.message : String(error);
      NetTrace.record('session/follow 首帧 ✗', Date.now() - firstFrameAt,
        '打开 ' + openMs + 'ms · 首帧失败', true);
      if (error instanceof RemoteGatewayError) {
        throw error;
      }
      throw new RemoteGatewayError('FOLLOW_TIMEOUT', 'session/follow 首帧没回来：' + detail);
    }
    NetTrace.record('session/follow 首帧', Date.now() - firstFrameAt, '打开 ' + openMs + 'ms', true);
    if (generation !== this.followGeneration) {
      throw new RemoteGatewayError('CANCELLED', 'The session follow was superseded.');
    }
    const snapshot: Record<string, Object> | undefined = asRecord(first);
    if (snapshot === undefined || jsonStr(snapshot, 'type', '') !== 'snapshot') {
      await this.closeFollowStream();
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid session follow snapshot.');
    }
    const cursorRaw: Object | undefined = snapshot['cursor'];
    if (typeof cursorRaw === 'number') {
      this.followCursors.set(sessionId, cursorRaw);
    }
    if (this.hostSessionFormat === 3) {
      this.assistantState = assistantStreamBaseline(snapshot['assistantStream']);
    }
    const records: Object[] | undefined = asArray(snapshot['records']);
    const page: HistoryPage = new HistoryPage();
    page.entries = records !== undefined ? entriesFromRecords(records) : [];
    const boundary: Object | undefined = snapshot['compactOldestSeq'];
    if (typeof boundary === 'number' && Number.isSafeInteger(boundary) && boundary >= 0) {
      page.compactOldestSeq = boundary;
    }
    page.hasMore = asBool(snapshot['hasMore']) === true;
    if (typeof cursorRaw === 'number') {
      page.throughSeq = cursorRaw;
    }
    return page;
  }

  /** Answer an `approval/requested` frame ('allowed-once' | 'rejected'). */
  async respondApproval(frameRpcId: string, sessionId: string, approvalId: string, outcome: string): Promise<void> {
    const eventId: string = this.pendingEvents.has(frameRpcId) ? frameRpcId : approvalId;
    await this.respondEvent(eventId, outcome);
    this.pendingEvents.delete(eventId);
    const payload: Record<string, Object> = {
      'type': 'approval/resolved',
      'sessionId': sessionId,
      'approvalId': approvalId,
      'outcome': outcome
    };
    this.emitFrame('', payload);
  }

  /** Answer a `question/requested` frame with `{answers:[{id,selected,custom?}]}`. */
  async respondQuestion(frameRpcId: string, sessionId: string, answer: Record<string, Object>): Promise<void> {
    await this.respondEvent(frameRpcId, answer);
    this.pendingEvents.delete(frameRpcId);
    const payload: Record<string, Object> = {
      'type': 'question/resolved',
      'sessionId': sessionId,
      'questionRpcId': frameRpcId,
      'outcome': 'answered'
    };
    this.emitFrame('', payload);
  }

  private async respondEvent(eventId: string, value: Object): Promise<void> {
    if (this.eventClientId.length === 0) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host event stream is not ready.');
    }
    const outcome: Record<string, Object> = {
      'kind': 'result',
      'value': value
    };
    const args: Record<string, Object> = {
      'clientId': this.eventClientId,
      'eventId': eventId,
      'outcome': outcome
    };
    const payload: Record<string, Object> = { 'args': args };
    await this.gateway.call('$events/result', payload);
  }

  async pluginInventory(): Promise<HostPluginBundle[]> {
    const bundles = await this.readCatalogue('pluginManager/listBundles', {});
    const plugins = await this.readCatalogue('pluginManager/listPlugins', {});
    const settings = await this.callValue('settings/describe', {}).catch((): Object => new Object());
    return readPluginInventory(bundles, plugins, parsePluginSettings(settings));
  }

  async saveHostPluginSettings(namespace: string, revision: number, operations: PluginSettingOperation[]): Promise<void> {
    const args: Record<string, Object> = { 'ns': namespace, 'expectedRevision': revision, 'ops': operations };
    await this.callValue('settings/mutate', args);
  }

  async setHostPluginEnabled(target: string, enabled: boolean, bundle: boolean): Promise<string> {
    const args: Record<string, Object> = bundle ? { 'name': target, 'enabled': enabled }
      : { 'id': target, 'enabled': enabled };
    const value = asRecord(await this.callValue(bundle
      ? 'pluginManager/setBundleEnabled' : 'pluginManager/setPluginEnabled', args));
    if (value === undefined || typeof value['application'] !== 'string') {
      throw new Error('INVALID_MESSAGE');
    }
    return value['application'] as string;
  }

  private async readCatalogue(endpoint: string, args: Record<string, Object>, timeoutMs?: number,
    archivedFilter?: string): Promise<Object> {
    try {
      return await this.callValue(endpoint, args, timeoutMs, archivedFilter);
    } catch (error) {
      const failure: RemoteGatewayError = toGatewayError(error);
      if (failure.code !== 'RATE_LIMITED') throw failure;
      await delay(1500);
      if (this.closed) throw failure;
      return await this.callValue(endpoint, args, timeoutMs, archivedFilter);
    }
  }

  private async callValue(endpoint: string, args: Record<string, Object>, timeoutMs?: number,
    archivedFilter?: string): Promise<Object> {
    const payload: Record<string, Object> = { 'args': args };
    const value: Object = await this.gateway.call(endpoint, payload, timeoutMs, archivedFilter);
    const root: Record<string, Object> | undefined = asRecord(value);
    if (root !== undefined) {
      const okValue: Object | undefined = root['ok'];
      if (okValue === true) {
        const inner: Object | undefined = root['value'];
        return inner !== undefined ? inner : new Object();
      }
      if (okValue === false) {
        const error: Record<string, Object> | undefined = asRecord(root['error']);
        if (error !== undefined) {
          throw new RemoteGatewayError(
            jsonStr(error, 'code', 'internal'),
            jsonStr(error, 'message', 'The Host rejected the Remote request.'));
        }
      }
    }
    return value;
  }

  private routeEventFrame(value: Object): void {
    const root: Record<string, Object> | undefined = asRecord(value);
    if (root === undefined) {
      return;
    }
    const type: string = jsonStr(root, 'type', '');
    if (type === 'ready') {
      this.eventClientId = jsonStr(root, 'clientId', '');
      return;
    }
    if (type === 'emit') {
      const event: string = jsonStr(root, 'event', '');
      const args: Object[] | undefined = asArray(root['args']);
      if (event.length > 0 && args !== undefined) {
        this.routeForwardedEvent(event, args);
      }
      return;
    }
    if (type === 'waterfall') {
      const eventId: string = jsonStr(root, 'eventId', '');
      const agentId: string = jsonStr(root, 'agentId', '');
      const event: string = jsonStr(root, 'event', '');
      const request: Record<string, Object> | undefined = asRecord(root['request']);
      if (eventId.length > 0 && agentId.length > 0 && request !== undefined) {
        this.routeWaterfall(event, eventId, agentId, request);
      }
      return;
    }
    if (type === 'cancel') {
      const eventId: string = jsonStr(root, 'eventId', '');
      if (eventId.length > 0) {
        this.cancelRemoteEvent(eventId);
      }
    }
  }

  /**
   * Forwarded session lifecycle (`{type:'emit', event, args}`)。
   *
   * 这些帧以前被整类丢掉，后果是：桌面上新建/改名的会话在手机上永远不出现，
   * 开跑的会话也一直显示原样，用户以为界面卡死。只取能驱动会话列表的几类，
   * 其余（policy/analytics 等）与聊天无关，不转发。
   */
  private routeForwardedEvent(event: string, args: Object[]): void {
    if (event === 'api-session/added' || event === 'api-session/updated') {
      // 这两类的 args[0] 是对象（带 sessionId/title/projections），不是裸 id。
      const raw: Record<string, Object> | undefined = args.length > 0 ? asRecord(args[0]) : undefined;
      if (raw === undefined) {
        return;
      }
      const added: HarnessRemoteSession | undefined = sessionFromForwarded(raw);
      if (added === undefined) {
        return;
      }
      const payload: Record<string, Object> = { 'type': 'session/add', 'session': added };
      if (event === 'api-session/added') {
        payload['known'] = this.sessionsCache.has(added.sessionId);
      }
      this.sessionsCache.set(added.sessionId, added);
      this.emitFrame('', payload);
      return;
    }
    if (event === 'api-session/removed') {
      const removed: string = args.length > 0 && typeof args[0] === 'string' ? args[0] as string : '';
      if (removed.length === 0) {
        return;
      }
      this.emitFrame('', { 'type': 'session/remove', 'sessionId': removed });
      return;
    }
    const sessionId: string = args.length > 0 && typeof args[0] === 'string' ? args[0] as string : '';
    if (sessionId.length === 0) {
      return;
    }
    if (event === 'api-session/status') {
      const running: boolean = args.length > 1 && args[1] === true;
      this.emitFrame('', { 'type': 'session/status', 'sessionId': sessionId, 'running': running });
      return;
    }
    if (event === 'api-session/activity') {
      const updatedAt: Object | undefined = args.length > 1 ? args[1] : undefined;
      if (typeof updatedAt !== 'number') {
        return;
      }
      this.emitFrame('', { 'type': 'session/activity', 'sessionId': sessionId, 'updatedAt': updatedAt });
      return;
    }
    if (event === 'api-session/error') {
      const message: string = args.length > 1 && typeof args[1] === 'string' ? args[1] as string : '';
      const payload: Record<string, Object> = { 'type': 'session/error', 'sessionId': sessionId };
      if (message.length > 0) {
        payload['message'] = message;
      }
      this.emitFrame('', payload);
    }
  }

  private routeWaterfall(event: string, eventId: string, sessionId: string,
    request: Record<string, Object>): void {
    if (event === 'approval/request') {
      const pending: PendingRemoteEvent = new PendingRemoteEvent();
      pending.event = event;
      pending.eventId = eventId;
      pending.sessionId = sessionId;
      this.pendingEvents.set(eventId, pending);
      const payload: Record<string, Object> = {
        'type': 'approval/requested',
        'sessionId': sessionId,
        'approvalId': eventId,
        'toolName': jsonStr(request, 'toolName', 'Harness tool')
      };
      const callId: string = jsonStr(request, 'callId', '');
      if (callId.length > 0) {
        payload['callId'] = callId;
      }
      const reason: string = jsonStr(request, 'reason', '');
      if (reason.length > 0) {
        payload['reason'] = reason;
      }
      this.emitFrame(eventId, payload);
      return;
    }
    if (event === 'user-questions/request') {
      const pending: PendingRemoteEvent = new PendingRemoteEvent();
      pending.event = event;
      pending.eventId = eventId;
      pending.sessionId = sessionId;
      this.pendingEvents.set(eventId, pending);
      const questions: Object | undefined = request['questions'];
      const payload: Record<string, Object> = {
        'type': 'question/requested',
        'sessionId': sessionId,
        'questions': questions !== undefined ? questions : []
      };
      this.emitFrame(eventId, payload);
    }
  }

  private cancelRemoteEvent(eventId: string): void {
    const pending: PendingRemoteEvent | undefined = this.pendingEvents.get(eventId);
    if (pending === undefined) {
      return;
    }
    this.pendingEvents.delete(eventId);
    if (pending.event === 'approval/request') {
      const payload: Record<string, Object> = {
        'type': 'approval/resolved',
        'sessionId': pending.sessionId,
        'approvalId': eventId,
        'outcome': 'cancelled'
      };
      this.emitFrame('', payload);
      return;
    }
    const payload: Record<string, Object> = {
      'type': 'question/resolved',
      'sessionId': pending.sessionId,
      'questionRpcId': eventId,
      'outcome': 'cancelled'
    };
    this.emitFrame('', payload);
  }

  /** Follow frames: `event`/`chunks` records or v3 `assistant-stream` frames. */
  private entriesFromFollowFrame(value: Object): HarnessHistoryEntry[] {
    const root: Record<string, Object> | undefined = asRecord(value);
    if (root === undefined) {
      return [];
    }
    const type: string = jsonStr(root, 'type', '');
    if (this.hostSessionFormat === 3 && type === 'assistant-stream') {
      return this.entriesFromAssistantStream(root);
    }
    if (type === 'event') {
      const event: Record<string, Object> | undefined = asRecord(root['event']);
      return event !== undefined ? historyEntryFromEvent(event) : [];
    }
    if (type === 'chunks') {
      const event: Record<string, Object> | undefined = asRecord(root['event']);
      return event !== undefined ? entriesFromChunkRun(event) : [];
    }
    return [];
  }

  private entriesFromAssistantStream(frame: Record<string, Object>): HarnessHistoryEntry[] {
    const inner: Record<string, Object> | undefined = asRecord(frame['frame']);
    if (inner === undefined) {
      return [];
    }
    const type: string = jsonStr(inner, 'type', '');
    if (type === 'start') {
      const attempt: AssistantStreamState | undefined = assistantStreamAttempt(inner, 0);
      if (attempt !== undefined) {
        this.assistantState = attempt;
      }
      return [];
    }
    const attempt: AssistantStreamState | undefined = this.assistantState;
    if (type === 'end') {
      if (attempt !== undefined && jsonStr(inner, 'attemptId', '') === attempt.attemptId) {
        this.assistantState = undefined;
      }
      return [];
    }
    if (type !== 'chunk' || attempt === undefined
      || jsonStr(inner, 'attemptId', '') !== attempt.attemptId) {
      return [];
    }
    const indexRaw: Object | undefined = inner['index'];
    const timeRaw: Object | undefined = inner['time'];
    const chunk: Record<string, Object> | undefined = asRecord(inner['chunk']);
    if (typeof indexRaw !== 'number' || indexRaw !== attempt.nextIndex
      || typeof timeRaw !== 'number' || chunk === undefined) {
      return [];
    }
    attempt.nextIndex += 1;
    const data: Record<string, Object> = {
      'turn': attempt.turn,
      'step': attempt.step,
      'chunk': chunk
    };
    const event: HarnessSessionEvent = new HarnessSessionEvent();
    event.type = 'assistant/chunk';
    event.seq = attempt.startedAfterSeq + 1 - 1 / (attempt.nextIndex + 1);
    event.time = timeRaw;
    event.data = data;
    const entry: HarnessHistoryEntry = new HarnessHistoryEntry();
    entry.event = event;
    return [entry];
  }

  private emitStreamFailure(error: RemoteGatewayError): void {
    const errorObj: Record<string, Object> = {
      'code': error.code,
      'message': error.message
    };
    const payload: Record<string, Object> = {
      'type': 'stream/closed',
      'reason': 'failed',
      'error': errorObj
    };
    this.emitFrame('', payload);
  }

  private emitFrame(rpcId: string, payload: Record<string, Object>): void {
    const frame: HarnessClientFrame = new HarnessClientFrame();
    frame.rpcId = rpcId;
    frame.payload = payload;
    this.onFrame(frame);
  }

  private async closeFollowStream(): Promise<void> {
    const follow: RemoteGatewayStream | undefined = this.followStream;
    this.followStream = undefined;
    this.assistantState = undefined;
    if (follow !== undefined) {
      follow.close(true);
    }
  }
}

/** 主机把会话 id 集合放在数组里；只认字符串，别把 undefined 传下去。 */
function stringListOf(value: Object | undefined): string[] {
  const out: string[] = [];
  const raw: Object[] | undefined = asArray(value);
  if (raw !== undefined) {
    for (const item of raw) {
      if (typeof item === 'string') {
        out.push(item);
      }
    }
  }
  return out;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

function withTimeout(work: Promise<Object>, budgetMs: number): Promise<Object> {
  return new Promise<Object>((resolve, reject) => {
    const timer: number = setTimeout(() => {
      reject(new RemoteGatewayError('STREAM_TIMEOUT', 'The session follow did not open in time.'));
    }, budgetMs);
    work.then((value: Object) => {
      clearTimeout(timer);
      resolve(value);
    }, (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * 搜索结果可能有两种形状：
 *   { sessionId, updatedAt, running, blank, ... }  或  { session: {...}, snippet }
 * 这里都接受，避免主版本差异导致「搜索永远为空」。
 */
function normalizeSearchItem(value: Object): HarnessRemoteSession | undefined {
  const root: Record<string, Object> | undefined = asRecord(value);
  if (root === undefined) {
    return undefined;
  }
  const direct: HarnessRemoteSession | undefined = normalizeSession(root);
  if (direct !== undefined) {
    return direct;
  }
  const nested: Record<string, Object> | undefined = asRecord(root['session']);
  if (nested !== undefined) {
    const inner: HarnessRemoteSession | undefined = normalizeSession(nested);
    if (inner !== undefined) {
      return inner;
    }
  }
  // 最后兜底：只要有 id 就当成一条可打开的会话，缺省字段按「未知」处理。
  const id: string = jsonStr(root, 'sessionId', jsonStr(root, 'id',
    nested !== undefined ? jsonStr(nested, 'sessionId', jsonStr(nested, 'id', '')) : ''));
  if (id.length === 0) {
    return undefined;
  }
  const session: HarnessRemoteSession = new HarnessRemoteSession();
  session.sessionId = id;
  session.title = jsonStr(root, 'title', nested !== undefined ? jsonStr(nested, 'title', '') : '');
  session.cwd = jsonStr(root, 'cwd', nested !== undefined ? jsonStr(nested, 'cwd', '') : '');
  const updated: Object | undefined = root['updatedAt'];
  session.updatedAt = typeof updated === 'number' ? (updated >= 1e12 ? updated : updated * 1000) : 0;
  return session;
}

/** 时间字段既可能是毫秒也可能是秒；统一成毫秒。 */
function toMs(value: Object | undefined): number {
  if (typeof value !== 'number' || value <= 0) {
    return 0;
  }
  return value >= 1e12 ? value : value * 1000;
}

/** `schedule/list` 的行：字段名随 Host 版本变，这里按候选名逐个试。 */
function normalizeSchedule(value: Object, fallbackSessionId: string): HarnessSchedule | undefined {
  const row: Record<string, Object> | undefined = asRecord(value);
  if (row === undefined) {
    return undefined;
  }
  const schedule: HarnessSchedule = new HarnessSchedule();
  schedule.id = jsonStr(row, 'id', '');
  if (schedule.id.length === 0) {
    return undefined;
  }
  schedule.title = jsonStr(row, 'title', '');
  schedule.prompt = jsonStr(row, 'prompt', jsonStr(row, 'instructions', ''));
  schedule.kind = jsonStr(row, 'kind', '');
  schedule.sessionId = jsonStr(row, 'sessionId', fallbackSessionId);
  schedule.timeZone = jsonStr(row, 'timeZone', '');
  schedule.expression = jsonStr(row, 'expression', '');
  schedule.scheduledAt = toMs(row['scheduledAt']);
  schedule.lastDeliveredAt = toMs(row['lastDeliveredAt']);
  const inactive: Object | undefined = row['inactive'];
  const active: Object | undefined = row['active'];
  const enabled: Object | undefined = row['enabled'];
  if (typeof inactive === 'boolean') {
    schedule.inactive = inactive;
  } else if (typeof active === 'boolean') {
    schedule.inactive = !active;
  } else if (typeof enabled === 'boolean') {
    schedule.inactive = !enabled;
  }
  const keys: string[] = [];
  for (const key of Object.keys(row)) {
    keys.push(key);
  }
  schedule.rawKeys = keys.join(',');
  logInfo('schedule row id=' + schedule.id + ' kind=' + schedule.kind + ' keys=' + schedule.rawKeys);
  return schedule;
}

function normalizeSession(value: Object): HarnessRemoteSession | undefined {
  const root: Record<string, Object> | undefined = asRecord(value);
  if (root === undefined) {
    return undefined;
  }
  const session: HarnessRemoteSession = new HarnessRemoteSession();
  session.sessionId = jsonStr(root, 'sessionId', '');
  const updatedAt: Object | undefined = root['updatedAt'];
  const running: Object | undefined = root['running'];
  const blank: Object | undefined = root['blank'];
  if (session.sessionId.length === 0 || typeof updatedAt !== 'number'
    || typeof running !== 'boolean' || typeof blank !== 'boolean') {
    return undefined;
  }
  session.updatedAt = updatedAt >= 1e12 ? updatedAt : updatedAt * 1000;
  session.running = running;
  session.blank = blank;
  session.title = jsonStr(root, 'title', '');
  session.cwd = jsonStr(root, 'cwd', '');
  session.origin = jsonStr(root, 'origin', '');
  const projections: Record<string, Object> | undefined = asRecord(root['projections']);
  const values: Record<string, Object> | undefined = projections !== undefined
    ? asRecord(projections['values']) : undefined;
  if (session.title.length === 0 && values !== undefined) {
    // Hosts surface the display title through the whitelisted projection values
    // (`title`, `sessionTitle`, `conversationTitle`) rather than the row top level.
    const candidates: string[] = ['title', 'sessionTitle', 'conversationTitle'];
    for (const key of candidates) {
      const projected: string = jsonStr(values, key, '');
      if (projected.length > 0) {
        session.title = projected;
        break;
      }
    }
  }
  session.queued = parseQueuedPrompts(values);
  session.hasQueueSnapshot = asArray(asRecord(values?.['inbox'])?.['next-turn']) !== undefined;
  if (values !== undefined) {
    const stats: Record<string, Object> | undefined = asRecord(values['sessionStats']);
    const turnsRaw: Object | undefined = stats !== undefined ? stats['turns'] : undefined;
    if (typeof turnsRaw === 'number' && turnsRaw > 0) {
      session.turns = Math.floor(turnsRaw);
    }
    const pressure: Record<string, Object> | undefined = asRecord(values['contextPressure']);
    const projectedTokens: Object | undefined = pressure !== undefined ? pressure['projectedTokens'] : undefined;
    const contextWindow: Object | undefined = pressure !== undefined ? pressure['contextWindow'] : undefined;
    if (typeof projectedTokens === 'number' && typeof contextWindow === 'number' && contextWindow > 0) {
      const pct: number = Math.round(projectedTokens * 100 / contextWindow);
      session.contextPercent = Math.min(100, Math.max(1, pct));
    }
  }
  return session;
}

/**
 * 增量会话帧（`api-session/added|updated`）的宽松解析。
 *
 * 不能复用 `normalizeSession`：它要求 `updatedAt`/`running`/`blank` 都在，
 * 而这些增量帧往往只带 `sessionId` + `title`。以前正是因为这一层被拒，
 * 桌面新建的会话在手机列表里永远不出现、也没有名字。
 * 这里只要有 id 就收下，缺的字段由列表侧按现状补齐。
 */
function sessionFromForwarded(raw: Record<string, Object>): HarnessRemoteSession | undefined {
  const sessionId: string = jsonStr(raw, 'sessionId', jsonStr(raw, 'id', ''));
  if (sessionId.length === 0) {
    return undefined;
  }
  const session: HarnessRemoteSession = new HarnessRemoteSession();
  session.sessionId = sessionId;
  session.updatedAt = toMs(raw['updatedAt']);
  session.running = raw['running'] === true;
  // 增量帧通常不带 blank。缺字段时按「还没有内容」处理：没标题的会话本来就
  // 是刚建的，显示「新会话」比显示一串 sessionId 更贴近事实。
  session.blank = raw['blank'] !== false;
  session.origin = jsonStr(raw, 'origin', '');
  session.cwd = jsonStr(raw, 'cwd', '');
  session.title = jsonStr(raw, 'title', jsonStr(raw, 'name', ''));
  const projections: Record<string, Object> | undefined = asRecord(raw['projections']);
  const values: Record<string, Object> | undefined = projections !== undefined
    ? asRecord(projections['values']) : undefined;
  if (session.title.length === 0 && values !== undefined) {
    // 标题通常只在 projections.values 里，桌面也是从这里取。
    const candidates: string[] = ['title', 'sessionTitle', 'conversationTitle'];
    for (const key of candidates) {
      const projected: string = jsonStr(values, key, '');
      if (projected.length > 0) {
        session.title = projected;
        break;
      }
    }
  }
  return session;
}

function entriesFromRecords(records: Object[]): HarnessHistoryEntry[] {
  const entries: HarnessHistoryEntry[] = [];
  for (const record of records) {
    const root: Record<string, Object> | undefined = asRecord(record);
    if (root === undefined) {
      continue;
    }
    const type: string = jsonStr(root, 'type', '');
    const event: Record<string, Object> | undefined = asRecord(root['event']);
    if (event === undefined) {
      continue;
    }
    if (type === 'event') {
      const list: HarnessHistoryEntry[] = historyEntryFromEvent(event);
      for (const entry of list) {
        entries.push(entry);
      }
    } else if (type === 'chunks') {
      const list: HarnessHistoryEntry[] = entriesFromChunkRun(event);
      for (const entry of list) {
        entries.push(entry);
      }
    }
  }
  return entries;
}

function historyEntryFromEvent(event: Record<string, Object>): HarnessHistoryEntry[] {
  const type: string = jsonStr(event, 'type', '');
  const seqRaw: Object | undefined = event['seq'];
  const timeRaw: Object | undefined = event['time'];
  if (type.length === 0 || typeof seqRaw !== 'number' || typeof timeRaw !== 'number') {
    return [];
  }
  const sessionEvent: HarnessSessionEvent = new HarnessSessionEvent();
  sessionEvent.type = type;
  sessionEvent.seq = seqRaw;
  sessionEvent.time = timeRaw;
  const data: Record<string, Object> | undefined = asRecord(event['data']);
  sessionEvent.data = data !== undefined ? data : {};
  const entry: HarnessHistoryEntry = new HarnessHistoryEntry();
  entry.event = sessionEvent;
  return [entry];
}

/** Expand one compact `chunkrow/*` history record into `assistant/chunk` events. */
function entriesFromChunkRun(event: Record<string, Object>): HarnessHistoryEntry[] {
  const type: string = jsonStr(event, 'type', '');
  const seqRaw: Object | undefined = event['seq'];
  const timeRaw: Object | undefined = event['time'];
  const data: Record<string, Object> | undefined = asRecord(event['data']);
  if (type.length === 0 || typeof seqRaw !== 'number' || typeof timeRaw !== 'number'
    || data === undefined) {
    return [];
  }
  const seq: number = seqRaw;
  const time: number = timeRaw;
  const turnRaw: Object | undefined = data['turn'];
  const stepRaw: Object | undefined = data['step'];
  const indexRaw: Object | undefined = data['index'];
  const dt: number[] = [];
  const dtRaw: Object[] | undefined = asArray(data['dt']);
  if (dtRaw !== undefined) {
    for (const item of dtRaw) {
      if (typeof item === 'number') {
        dt.push(item);
      }
    }
  }
  const entries: HarnessHistoryEntry[] = [];
  if (type === 'chunkrow/text-chunks' || type === 'chunkrow/reasoning-chunks') {
    const texts: string[] = [];
    const textsRaw: Object[] | undefined = asArray(data['texts']);
    if (textsRaw !== undefined) {
      for (const item of textsRaw) {
        if (typeof item === 'string') {
          texts.push(item);
        }
      }
    }
    let currentTime: number = time;
    for (let offset = 0; offset < texts.length; offset++) {
      if (offset > 0 && offset - 1 < dt.length) {
        currentTime += dt[offset - 1];
      }
      const chunk: Record<string, Object> = {
        'type': type === 'chunkrow/text-chunks' ? 'text-delta' : 'reasoning-delta',
        'text': texts[offset]
      };
      if (typeof indexRaw === 'number') {
        chunk['index'] = indexRaw;
      }
      entries.push(chunkEntry(chunk, seq + offset, currentTime, turnRaw, stepRaw));
    }
    return entries;
  }
  if (type !== 'chunkrow/tool-call-chunks') {
    return entries;
  }
  const args: string[] = [];
  const argsRaw: Object[] | undefined = asArray(data['args']);
  if (argsRaw !== undefined) {
    for (const item of argsRaw) {
      if (typeof item === 'string') {
        args.push(item);
      }
    }
  }
  let currentTime: number = time;
  for (let offset = 0; offset < args.length; offset++) {
    if (offset > 0 && offset - 1 < dt.length) {
      currentTime += dt[offset - 1];
    }
    const chunk: Record<string, Object> = {
      'type': 'tool-call-delta',
      'argumentsDelta': args[offset]
    };
    if (typeof indexRaw === 'number') {
      chunk['index'] = indexRaw;
    }
    const id: string = jsonStr(data, 'id', '');
    if (id.length > 0) {
      chunk['id'] = id;
    }
    const name: string = jsonStr(data, 'name', '');
    if (name.length > 0) {
      chunk['name'] = name;
    }
    entries.push(chunkEntry(chunk, seq + offset, currentTime, turnRaw, stepRaw));
  }
  return entries;
}

function chunkEntry(chunk: Record<string, Object>, seq: number, time: number,
  turnRaw: Object | undefined, stepRaw: Object | undefined): HarnessHistoryEntry {
  const data: Record<string, Object> = { 'chunk': chunk };
  if (typeof turnRaw === 'number') {
    data['turn'] = turnRaw;
  }
  if (typeof stepRaw === 'number') {
    data['step'] = stepRaw;
  }
  const event: HarnessSessionEvent = new HarnessSessionEvent();
  event.type = 'assistant/chunk';
  event.seq = seq;
  event.time = time;
  event.data = data;
  const entry: HarnessHistoryEntry = new HarnessHistoryEntry();
  entry.event = event;
  return entry;
}

function assistantStreamBaseline(value: Object | undefined): AssistantStreamState | undefined {
  const root: Record<string, Object> | undefined = asRecord(value);
  if (root === undefined) {
    return undefined;
  }
  const attempt: Record<string, Object> | undefined = asRecord(root['activeAttempt']);
  return attempt !== undefined ? assistantStreamAttempt(attempt, 0) : undefined;
}

function assistantStreamAttempt(value: Record<string, Object>, defaultNextIndex: number):
  AssistantStreamState | undefined {
  const nextIndexRaw: Object | undefined = value['nextIndex'];
  const nextIndex: number = typeof nextIndexRaw === 'number' ? nextIndexRaw : defaultNextIndex;
  const startedAfterSeq: Object | undefined = value['startedAfterSeq'];
  const turnRaw: Object | undefined = value['turn'];
  const stepRaw: Object | undefined = value['step'];
  if (typeof startedAfterSeq !== 'number' || typeof turnRaw !== 'number'
    || typeof stepRaw !== 'number') {
    return undefined;
  }
  const state: AssistantStreamState = new AssistantStreamState();
  state.attemptId = jsonStr(value, 'attemptId', '');
  state.startedAfterSeq = startedAfterSeq;
  state.turn = turnRaw;
  state.step = stepRaw;
  state.nextIndex = nextIndex;
  if (state.attemptId.length === 0) {
    return undefined;
  }
  return state;
}

function numberValue(value: Object | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value as number) : 0;
}

function nullableNumberValue(value: Object | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value as number) : -1;
}

function officeGenerationValue(value: Object): string {
  if (typeof value === 'string') return value;
  const root = asRecord(value);
  return root === undefined ? '' : jsonStr(root, 'generation', '');
}

function officeFallbackAllowed(error: Object): boolean {
  if (!(error instanceof RemoteGatewayError)) return false;
  return ['METHOD_NOT_ALLOWED', 'METHOD_NOT_FOUND', 'unknown-endpoint',
    'gateway/invocation-unavailable', 'gateway/method-unavailable',
    'gateway/definition-unavailable'].indexOf(error.code) >= 0;
}
