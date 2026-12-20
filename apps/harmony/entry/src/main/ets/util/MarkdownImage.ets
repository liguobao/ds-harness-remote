export function isRemoteImage(src: string): boolean {
  return src.startsWith('http://') || src.startsWith('https://') || src.startsWith('data:');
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
