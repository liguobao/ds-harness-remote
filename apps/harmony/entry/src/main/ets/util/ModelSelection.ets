/**
 * 模型目录刷新时，要不要保留「当前选择」的判定（对齐 Desktop/Android 的会话级选择）。
 *
 * 目录是全局的，选择是每个会话自己的：所以只在「这份选择正是当前会话选的」时保留，
 * 否则回落到目录默认值。纯函数，方便 Node 侧测（同 SessionVisibility / QueuedPrompts）。
 */
export function keepModelSelection(selectionSessionId: string, currentSessionId: string,
  model: string): boolean {
  if (selectionSessionId.length === 0 || selectionSessionId !== currentSessionId) {
    return false;
  }
  return model.length > 0;
}
