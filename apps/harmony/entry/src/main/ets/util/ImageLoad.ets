/** 每次 RPC 完成后重新计时，避免把分片传输的总耗时当作无响应。 */
export class ImageLoad {
  private timer: number = -1;
  private onTimeout: () => void;
  onCancel: (() => void) | undefined = undefined;
  settled: boolean = false;

  constructor(onTimeout: () => void) {
    this.onTimeout = onTimeout;
    this.progress();
  }

  progress(): void {
    if (this.settled) {
      throw new Error('LOOPBACK_CANCELLED');
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.cancel();
      this.onTimeout();
    }, 60000);
  }

  cancel(): void {
    if (!this.settled) {
      this.finish();
      if (this.onCancel !== undefined) {
        this.onCancel();
      }
    }
  }

  finish(): void {
    clearTimeout(this.timer);
    this.settled = true;
  }
}
