import { asArray, asRecord, jsonStr } from '../protocol/Types';

/**
 * 排队消息（Host `inbox` 投影）的纯解析。不依赖鸿蒙 Kit，可在 Node 里测。
 *
 * 只有 `next-turn` 里用户自己发起的行属于队列；`next-step` 是 agent 的内部
 * 续跑输入，bot 之间的转述也不该由用户在这里操作。
 */

/** 主机 `inbox` 投影里的一条排队消息（只认 next-turn，且只认用户自己发起的）。 */
export class QueuedPrompt {
  id: string = '';
  rpcId: string = '';
  preview: string = '';
}

/** 只有用户自己排进 next-turn 的消息才展示；`next-step` 是 agent 的内部续跑输入。 */
export const OWN_QUEUE_KINDS: string[] = ['user', 'schedule', 'user-question-reply'];

export function parseQueuedPrompts(values: Record<string, Object> | undefined): QueuedPrompt[] {
  const inbox = asRecord(values?.['inbox']);
  const rows = asArray(inbox?.['next-turn']);
  const out: QueuedPrompt[] = [];
  if (rows === undefined) {
    return out;
  }
  for (const row of rows) {
    const record = asRecord(row);
    if (record === undefined) {
      continue;
    }
    const source = asRecord(record['source']) ?? {};
    const kind = jsonStr(source, 'kind', '');
    if (kind.length > 0 && !OWN_QUEUE_KINDS.includes(kind)) {
      continue;
    }
    const item: QueuedPrompt = new QueuedPrompt();
    item.id = jsonStr(record, 'id', '');
    item.rpcId = jsonStr(source, 'rpcId', '');
    const content = asArray(record['content']);
    if (content !== undefined) {
      const texts: string[] = [];
      for (const block of content) {
        const body = asRecord(block) ?? {};
        if (jsonStr(body, 'type', '') === 'text') {
          const text = jsonStr(body, 'text', '');
          if (text.length > 0) {
            texts.push(text);
          }
        }
      }
      item.preview = texts.join(' ');
    }
    out.push(item);
  }
  return out;
}

/**
 * 本地乐观行该不该算「排队中」。
 *
 * 主机 `inbox` 投影是权威：它在队列里就必须显示在排队条上。但**不能**用一个
 * 缺席的投影把标记清掉——消息刚发出、主机还没写进 inbox 时，抢着清会让它
 * 先跳进内容区再被拉回队列栏。真正出队的时刻由 `user/message` 回投带来，
 * 那一路会把 queued 置 false。
 *
 * `queuedRpcIds === undefined` 表示没拿到投影，返回 `current` 原样不动。
 */
export function keepQueuedUnlessHostSaysIn(queuedRpcIds: Set<string> | undefined,
  requestRpcId: string, current: boolean): boolean {
  if (queuedRpcIds === undefined || requestRpcId.length === 0) {
    return current;
  }
  return queuedRpcIds.has(requestRpcId) ? true : current;
}
