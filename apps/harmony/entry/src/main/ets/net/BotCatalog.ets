import { asArray, asRecord, jsonStr } from '../protocol/Types';

export class BotCatalogRow {
  id: string = '';
  name: string = '';
  role: string = '';
  model: string = '';
  memberIds: string[] = [];
  room: boolean = false;
  pinned: boolean = false;
  /** 会话句柄：点进 Bot 就是 openSession(sessionId)，房间回落到 id。 */
  sessionId: string = '';
  preview: string = '';
  /** 详情页字段。 */
  instructions: string = '';
  workDir: string = '';
  permission: string = '';
  engine: string = '';
  effort: string = '';
  notice: string = '';
  admin: string = '';
  capabilities: string = '';
  privateBot: boolean = false;
  paused: boolean = false;
  waiting: boolean = false;
  /** 头像外观：与 Android 一样由 bot 自带配置优先，空则按 id 哈希。 */
  avatarShape: string = '';
  color: string = '';
}

/** `state` 的整份结果：行之外还有决定能否写入的 readOnly。 */
export class BotCatalog {
  rows: BotCatalogRow[] = [];
  /** 非空表示主机只读，发送必须禁用（Android 同样拦截）。 */
  readOnly: string = '';
}

export function parseBotCatalog(response: Object): BotCatalog {
  const raw = asRecord(response);
  if (raw?.['status'] === 404) {
    throw new Error('BOT_NOT_INSTALLED');
  }
  if (raw?.['status'] === 503) {
    throw new Error('BOT_UNSUPPORTED');
  }
  const envelope = asRecord(raw?.['json']);
  const state = asRecord(envelope?.['value']);
  if (raw?.['status'] !== 200 || envelope?.['ok'] !== true || state === undefined) {
    throw new Error('BOT_UNAVAILABLE');
  }
  const bots = asArray(state['bots']);
  const rooms = asArray(state['rooms']);
  if (bots === undefined || rooms === undefined) {
    throw new Error('BOT_UNAVAILABLE');
  }
  const catalog = new BotCatalog();
  catalog.readOnly = jsonStr(state, 'readOnly', '');
  catalog.rows = readRows(bots, false).concat(readRows(rooms, true));
  return catalog;
}

function readRows(items: Object[], room: boolean): BotCatalogRow[] {
  const rows: BotCatalogRow[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined || record['hidden'] === true || record['private'] === true) {
      continue;
    }
    const id = jsonStr(record, 'id', '');
    if (id.length === 0) {
      continue;
    }
    const row = new BotCatalogRow();
    row.id = id;
    row.name = jsonStr(record, 'name', '') || id;
    row.role = jsonStr(record, 'role', '');
    row.model = jsonStr(record, 'appliedModel', '') || jsonStr(record, 'model', '');
    row.room = room;
    row.pinned = record['pinned'] === true;
    // Bot 会话是 bot.sessionId；房间没有 sessionId 时用房间 id 自己当会话键。
    row.sessionId = jsonStr(record, 'sessionId', '') || (room ? id : '');
    row.preview = jsonStr(record, 'preview', '');
    row.instructions = jsonStr(record, 'instructions', '');
    row.workDir = jsonStr(record, 'workDir', '');
    row.permission = jsonStr(record, 'permission', '');
    row.engine = jsonStr(record, 'engine', '');
    row.effort = jsonStr(record, 'effort', '');
    row.notice = jsonStr(record, 'notice', '');
    row.admin = jsonStr(record, 'admin', '');
    row.color = jsonStr(record, 'color', '');
    const avatar = asRecord(record['avatar']);
    if (avatar !== undefined) {
      row.avatarShape = jsonStr(avatar, 'shape', '');
    }
    row.privateBot = record['private'] === true;
    row.paused = record['paused'] === true;
    row.waiting = record['waiting'] === true;
    const capabilities = asArray(record['capabilities']);
    if (capabilities !== undefined) {
      const names: string[] = [];
      for (const capability of capabilities) {
        if (typeof capability === 'string') {
          names.push(capability);
        }
      }
      row.capabilities = names.join(' · ');
    }
    if (room) {
      for (const member of asArray(record['members']) ?? []) {
        if (typeof member === 'string') {
          row.memberIds.push(member);
        }
      }
    }
    rows.push(row);
  }
  return rows.sort((a: BotCatalogRow, b: BotCatalogRow) => Number(b.pinned) - Number(a.pinned)
    || a.name.localeCompare(b.name));
}
