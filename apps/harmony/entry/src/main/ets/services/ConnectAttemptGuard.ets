/**
 * 连接尝试的代际与取消状态。
 * 旧异步尝试只能观察到失效，不能清理或覆盖后来者。
 */
export class ConnectAttemptGuard {
  private sequence: number = 0;
  private active: number = 0;

  begin(): number {
    this.active = ++this.sequence;
    return this.active;
  }

  invalidate(): void {
    this.active = 0;
  }

  isCurrent(attempt: number): boolean {
    return attempt !== 0 && this.active === attempt;
  }
}
