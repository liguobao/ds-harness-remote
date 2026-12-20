import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { wantAgent, WantAgent, common } from '@kit.AbilityKit';
import { logInfo, logWarn } from '../util/Log';
import { LinkLog } from './LinkLog';

/**
 * 保活：连着主机时申请一个「长时任务（multiDeviceConnection）」。
 *
 * 为什么需要：手机熄屏 / App 退到后台之后，系统会把进程冻结，JS 定时器和网络都没法继续跑。
 * 服务端 25 秒一跳心跳，冻结状态下回不了 pong，服务端 75 秒判死直接断开 ——
 * 这就是「放下手机再拿起来，连接老是断」的主要来源。
 *
 * 为什么是 multiDeviceConnection 而不是 dataTransfer（以前用错了）：
 * SDK 对 DATA_TRANSFER 的硬约束是「必须持续更新传输进度，超过 10 分钟不更新就取消任务」，
 * 而且要配 live view 通知；我们保的是一条长连接，没有进度可报，业务与类别不符。
 * multiDeviceConnection 的语义是「分布式服务连接与投屏」，保长连接属于它的邻近用途，
 * 且没有进度更新要求。
 *
 * shortcut: multiDeviceConnection 仍可能因「服务未被使用」被判不符
 * （SDK 的 SYSTEM_CANCEL_NOT_USE_MULTI_DEVICE / SYSTEM_SUSPEND_MULTI_DEVICE_NOT_USED，
 * 均为 reason=10）而取消或挂起。真出现时只能靠诊断面板的挂起原因码看见，
 * 届时改做「接受后台断开 + 回前台快速重连」而不是继续换类别。
 *
 * 失败不影响主流程：没有权限 / 系统拒绝就退化成不保活，只记日志。
 */
export class KeepAlive {
  private static running: boolean = false;
  private static context: common.UIAbilityContext | undefined = undefined;
  private static pending: boolean = false;
  private static suspendWatched: boolean = false;
  /** 当前是否被系统挂起（与原因码分开，避免用 -1 当哨兵）。 */
  private static sawSuspend: boolean = false;
  /** 最近一次挂起原因码；只在 sawSuspend 为 true 时有意义，先给 0 占位。 */
  private static lastSuspendReason: number = 0;

  /** EntryAbility 启动时绑定一次 UIAbilityContext。 */
  static bind(context: common.UIAbilityContext): void {
    KeepAlive.context = context;
  }

  static isRunning(): boolean {
    return KeepAlive.running;
  }

  /** 诊断面板用：当前是否被挂起。 */
  static wasSuspended(): boolean {
    return KeepAlive.sawSuspend;
  }

  /** 诊断面板用：最近一次挂起的原因码（仅 wasSuspended() 为 true 时有意义）。 */
  static suspendReason(): number {
    return KeepAlive.lastSuspendReason;
  }

  /**
   * 订阅「长时任务被挂起/恢复」。
   * 不订阅的话，系统判定业务不符而挂起是**完全静默**的：本地 running 还是 true，
   * 诊断面板显示「已开启」，实际已经被冻结——这正是以前查不出问题的原因。
   * API 20 起才有这两个事件，老系统 `on` 会抛，忽略即可。
   */
  private static watchSuspend(): void {
    if (KeepAlive.suspendWatched) {
      return;
    }
    try {
      backgroundTaskManager.on('continuousTaskSuspend',
        (info: backgroundTaskManager.ContinuousTaskSuspendInfo) => {
          KeepAlive.sawSuspend = info.suspendState;
          KeepAlive.lastSuspendReason = info.suspendState ? info.suspendReason : 0;
          LinkLog.write('life', '长时任务被系统' + (info.suspendState ? '挂起' : '恢复')
            + '（reason=' + info.suspendReason + '）');
          logWarn('keepalive suspend state=' + info.suspendState + ' reason=' + info.suspendReason);
        });
      KeepAlive.suspendWatched = true;
    } catch (error) {
      logWarn('keepalive suspend watch unavailable');
    }
  }

  /** 开始保活（幂等）。 */
  static async start(): Promise<void> {
    if (KeepAlive.running || KeepAlive.pending) {
      return;
    }
    const context: common.UIAbilityContext | undefined = KeepAlive.context;
    if (context === undefined) {
      logWarn('keepalive: 还没有 UIAbilityContext，跳过');
      return;
    }
    KeepAlive.pending = true;
    try {
      const info: wantAgent.WantAgentInfo = {
        wants: [{
          bundleName: context.abilityInfo.bundleName,
          abilityName: context.abilityInfo.name
        }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 20261108,
        actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      const agent: WantAgent = await wantAgent.getWantAgent(info);
      await backgroundTaskManager.startBackgroundRunning(context,
        backgroundTaskManager.BackgroundMode.MULTI_DEVICE_CONNECTION, agent);
      KeepAlive.sawSuspend = false;
      KeepAlive.lastSuspendReason = 0;
      KeepAlive.running = true;
      KeepAlive.watchSuspend();
      logInfo('keepalive: 长时任务已启动（multiDeviceConnection）');
      LinkLog.write('life', '保活开始（长时任务 multiDeviceConnection）：熄屏/后台不再冻结');
    } catch (error) {
      logWarn('keepalive start failed');
      LinkLog.write('life', '保活申请失败（连接仍可用，但后台可能被冻结）');
    } finally {
      KeepAlive.pending = false;
    }
  }

  /** 结束保活（幂等）。 */
  static async stop(): Promise<void> {
    if (!KeepAlive.running) {
      return;
    }
    const context: common.UIAbilityContext | undefined = KeepAlive.context;
    KeepAlive.running = false;
    KeepAlive.sawSuspend = false;
    LinkLog.write('life', '保活结束');
    if (context === undefined) {
      return;
    }
    try {
      await backgroundTaskManager.stopBackgroundRunning(context);
      logInfo('keepalive: 长时任务已停止');
    } catch (error) {
      logWarn('keepalive stop failed');
    }
  }
}
