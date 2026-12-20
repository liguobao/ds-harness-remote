import { ImageLoad } from './ImageLoad';

export function isRemoteImage(src: string): boolean {
  return /^(?:https?:\/\/|\/\/|data:)/i.test(src);
}

/** Host 本机图片地址（如 rinko 的 http://127.0.0.1:<port>/...），须经 loopback 通道拉取。 */
export class HostImageTarget {
  port: number = 0;
  path: string = '';
}

export function parseHostImage(src: string): HostImageTarget | undefined {
  const prefix: string = 'http://';
  if (!src.startsWith(prefix)) {
    return undefined;
  }
  const rest: string = src.substring(prefix.length);
  const slash: number = rest.indexOf('/');
  if (slash < 0) {
    return undefined;
  }
  const hostPort: string = rest.substring(0, slash);
  const colon: number = hostPort.lastIndexOf(':');
  if (colon < 0) {
    return undefined;
  }
  const host: string = hostPort.substring(0, colon);
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return undefined;
  }
  const portText: string = hostPort.substring(colon + 1);
  if (!/^\d+$/.test(portText)) {
    return undefined;
  }
  const port: number = Number(portText);
  if (port < 1024 || port > 65535) {
    return undefined;
  }
  const target: HostImageTarget = new HostImageTarget();
  target.port = port;
  target.path = '/' + rest.substring(slash + 1);
  return target;
}

/** 消息图片的小缓存：按 src 存解码好的 PixelMap，失败也记下来避免反复请求。 */
export class MarkdownImageCache {
  private pixels: Map<string, PixelMap> = new Map<string, PixelMap>();
  private failures: Map<string, string> = new Map<string, string>();
  private pending: Map<string, ImageLoad> = new Map<string, ImageLoad>();

  has(key: string): boolean {
    return this.pixels.has(key);
  }

  /** 调用方先用 has() 判过；这里取不到就是逻辑错误，直接抛出去暴露。 */
  pixel(key: string): PixelMap {
    const hit: PixelMap | undefined = this.pixels.get(key);
    if (hit === undefined) {
      throw new Error('Image not cached.');
    }
    return hit;
  }

  errorOf(key: string): string {
    const hit: string | undefined = this.failures.get(key);
    return hit === undefined ? '' : hit;
  }

  isPending(key: string): boolean {
    return this.pending.has(key);
  }

  markPending(key: string, task: ImageLoad): void {
    this.failures.delete(key);
    this.pending.set(key, task);
  }

  cancelPending(): void {
    this.pending.forEach((task: ImageLoad) => task.cancel());
    this.pending.clear();
  }

  // 达到上限后只响应点击加载，避免重绘把刚淘汰的图片重新加载、再次触发淘汰。
  defer(key: string): boolean {
    return !this.has(key) && !this.isPending(key)
      && (this.failures.has(key) || this.pixels.size + this.pending.size >= 20);
  }

  clear(): void {
    this.cancelPending();
    this.pixels.clear();
    this.failures.clear();
  }

  put(key: string, pixel: PixelMap): void {
    this.pending.delete(key);
    this.failures.delete(key);
    this.pixels.set(key, pixel);
    // LRU：一张手机截图解码后约 8~10MB，长会话里不设上限会吃满内存
    while (this.pixels.size > 20) {
      const oldest: string | undefined = this.pixels.keys().next().value;
      if (oldest === undefined || oldest === key) {
        break;
      }
      this.pixels.delete(oldest);
    }
  }

  fail(key: string, reason: string): void {
    this.pending.delete(key);
    this.failures.set(key, reason);
  }
}
