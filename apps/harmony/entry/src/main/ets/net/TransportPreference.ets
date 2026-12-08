/**
 * 「连接方式」偏好（设置页可切换）。
 *
 * 与 Android 客户端的三档保持一致：
 *   0 自动   —— LAN / P2P 优先，逐级回退到中继（认证后还可带内升级换腿）
 *   1 TURN   —— 跳过 P2P 直连意图，TURN 优先，中继兜底
 *   2 服务器 —— 只用服务器中继，完全不碰 WebRTC
 *
 * 纯函数：只把「偏好 + RTC 桥是否就绪」换算成一次连接要用的传输参数，
 * 好让 Node 侧测试直接覆盖这三档，而不用把整个 AppRuntime 拖进测试。
 */

export const TRANSPORT_AUTO: number = 0;
export const TRANSPORT_TURN: number = 1;
export const TRANSPORT_RELAY: number = 2;

/** 自动模式声明的完整能力：声明得全，中继满了还有别的路。 */
const AUTO_TRANSPORTS: string[] = ['lan', 'p2p', 'turn', 'relay'];
/** TURN 模式：不声明 LAN/P2P 意图，只走 TURN，再退中继。 */
const TURN_TRANSPORTS: string[] = ['turn', 'relay'];
/** 服务器转发模式：只声明中继。 */
const RELAY_TRANSPORTS: string[] = ['relay'];

/** 一次连接使用的传输参数。 */
export class TransportPlan {
  /** `connect.request.preferredTransports` 的内容，顺序即优先级。 */
  preferredTransports: string[];
  /**
   * true = 先在中继数据面上完成 Noise 握手，再由带内升级换腿。
   * false = 在认证前就尝试 RTC 直连（失败回落中继）。
   */
  relayFirst: boolean;
  /** 认证后是否允许带内传输升级；只有自动模式开启。 */
  liveUpgrade: boolean;
  /** 是否把 ArkWeb 的 RTC 桥交给连接；服务器转发模式完全不碰 WebRTC。 */
  useRtc: boolean;
  /** ArkWeb ICE 策略；TURN 档必须禁止 host/srflx 候选。 */
  iceTransportPolicy: string;

  constructor(preferredTransports: string[], relayFirst: boolean, liveUpgrade: boolean,
    useRtc: boolean, iceTransportPolicy: string) {
    this.preferredTransports = preferredTransports;
    this.relayFirst = relayFirst;
    this.liveUpgrade = liveUpgrade;
    this.useRtc = useRtc;
    this.iceTransportPolicy = iceTransportPolicy;
  }
}

/** 越界或旧数据一律按「自动」处理，别让一个坏值把用户困在中继上。 */
export function normalizeTransportPreference(value: number): number {
  if (value === TRANSPORT_TURN || value === TRANSPORT_RELAY) {
    return value;
  }
  return TRANSPORT_AUTO;
}

export function transportPlan(preference: number, bridgeReady: boolean): TransportPlan {
  const mode: number = normalizeTransportPreference(preference);
  if (mode === TRANSPORT_RELAY) {
    return new TransportPlan(RELAY_TRANSPORTS.slice(), true, false, false, 'all');
  }
  if (mode === TRANSPORT_TURN) {
    // 认证前先谈 RTC（ICE 配置里带 TURN），谈不成再回落中继；
    // 这一档不做带内升级，避免认证后又偷偷换回 LAN/P2P 腿。
    return new TransportPlan(TURN_TRANSPORTS.slice(), false, false, true, 'relay');
  }
  return new TransportPlan(AUTO_TRANSPORTS.slice(), bridgeReady, bridgeReady, true, 'all');
}
