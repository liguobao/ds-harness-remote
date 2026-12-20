/**
 * 直连（WebRTC）回退预算：服务端在 `hello.ack` / `connect.accepted` 里下发的
 * `webrtcFallbackTimeoutMs`。
 *
 * 这个数是服务端自己对这条连接的直连等待预算：配了 TURN 是 12s，只有 LAN/P2P
 * （无 TURN）是 3s。客户端照同一个数等，才会和主机同时放弃、一起回落中继；
 * 各端各写一个常数的话，短的那端先放弃、长的那端白等——鸿蒙此前固定等 12s，
 * 在无 TURN 的自建服务器上比安卓慢一倍才切到中继。
 *
 * 取值规则与共享客户端 `packages/webrtc/src/adaptive-transport.ts` 的
 * `negotiateTimeout()` 保持一致：字段缺失或非法就用手上的默认值；合法值夹在
 * 2s..12s，服务器下发的提示再大也不该让客户端等得比自己默认更久。
 */

/** 服务端没下发预算时，等 DataChannel 打通的本地默认值（毫秒）。 */
export const DEFAULT_DATA_CHANNEL_WAIT_MS: number = 12000;

/** 等 `signal.answer` 相对主机预算留的余量：一帧信号要绕一圈 Control WS。 */
export const SIGNAL_WAIT_SLACK_MS: number = 4000;

export const MIN_SERVER_FALLBACK_BUDGET_MS: number = 2000;
export const MAX_SERVER_FALLBACK_BUDGET_MS: number = 12000;

/** 协议允许的最大超时（`webrtcFallbackTimeoutMs` 上限 2,147,483,647 ms）。 */
const MAX_PROTOCOL_TIMEOUT_MS: number = 2147483647;

/**
 * 把服务端下发的原始值读成毫秒预算；不是正整数（或超过协议上限）一律返回 0，
 * 表示「服务端没给可用的预算」，调用方沿用本地默认值。
 */
export function parseServerFallbackBudgetMs(raw: Object | undefined): number {
  if (raw === undefined || raw === null) {
    return 0;
  }
  if (typeof raw !== 'number') {
    return 0;
  }
  const value: number = raw;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_PROTOCOL_TIMEOUT_MS) {
    return 0;
  }
  return value;
}

/**
 * 收到 `signal.answer` 之后等 DataChannel 打通的预算。
 *
 * 无 TURN 的自建服务器会下发 3s：照它等，直连不通就 3s 切中继，
 * 而不是像以前那样固定等满 12s。
 */
export function resolveDataChannelWaitMs(localDefaultMs: number, serverBudgetMs: number): number {
  if (serverBudgetMs <= 0) {
    return localDefaultMs > 0 ? localDefaultMs : DEFAULT_DATA_CHANNEL_WAIT_MS;
  }
  return Math.min(MAX_SERVER_FALLBACK_BUDGET_MS, Math.max(MIN_SERVER_FALLBACK_BUDGET_MS, serverBudgetMs));
}

/**
 * 等 `signal.answer` 的预算。
 *
 * 主机自己就会在它的预算（12s）之后放弃协商，所以客户端一律在预算上加一段余量，
 * 别出现「我们刚放弃、主机 answer 后脚就到」的竞态；没有下发预算时用本地默认值。
 *
 * 预算与 DataChannel 等待同样夹在 2s..12s：控制通道自己的 `handshakeTimeoutMs`
 * 只有 60s，照抄服务器下发的超大值（例如 60s）会让 answer 等待变成 64s，先被握手
 * 定时器判死走 `fail()`，回退中继这条路径反而被预算本身堵掉。
 */
export function resolveSignalWaitMs(localDefaultMs: number, serverBudgetMs: number): number {
  if (serverBudgetMs <= 0) {
    return localDefaultMs;
  }
  const budget: number = Math.min(MAX_SERVER_FALLBACK_BUDGET_MS,
    Math.max(MIN_SERVER_FALLBACK_BUDGET_MS, serverBudgetMs));
  return budget + SIGNAL_WAIT_SLACK_MS;
}
