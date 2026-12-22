/** 解析后的本地文件目标：路径 + 可选行号（Agent 常给 `path:line` / `path#Lline`）。 */
export class LocalFileLink {
  path: string = '';
  line: number = 0;
}

/** 把链接还原成可读路径：处理 file:// 前缀、URL 编码与 `:line[:col]` / `#Lline` 行号后缀。 */
export function parseLocalFileLink(url: string): LocalFileLink | undefined {
  const workspace = url.startsWith('workspace:');
  const file = url.startsWith('file://');
  let raw: string = workspace ? url.substring(10) : (file ? url.substring(7) : url);
  if (file && !raw.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(raw)) return undefined;
  if (file && /^\/[A-Za-z]:[\\/]/.test(raw)) raw = raw.substring(1);
  let line: number = 0;
  const hashIndex: number = raw.lastIndexOf('#L');
  if (hashIndex > 0 && /^#L\d+$/.test(raw.substring(hashIndex))) {
    line = Number(raw.substring(hashIndex + 2));
    raw = raw.substring(0, hashIndex);
  } else {
    const match = raw.match(/:(\d+)(?::\d+)?$/);
    if (match !== null) {
      const prefix: string = raw.substring(0, raw.length - match[0].length);
      // 排除把盘符（C:）误当行号后缀的情况。
      if (prefix.length > 0 && !/^[A-Za-z]?$/.test(prefix)) {
        line = Number(match[1]);
        raw = prefix;
      }
    }
  }
  try {
    raw = decodeURIComponent(raw);
  } catch (error) {
    return undefined;
  }
  if (!Number.isSafeInteger(line) || raw.length === 0 || /[\x00-\x1f\x7f?]/.test(raw)
    || /(^|[\\/])\.\.([\\/]|$)/.test(raw) || /^[/\\]{2}/.test(raw)) return undefined;
  const absolute = /^(?:\/|[A-Za-z]:[\\/])/.test(raw);
  if (workspace && (absolute || raw.startsWith('\\'))) return undefined;
  if (!absolute && (raw.includes(':') || raw.startsWith('\\') ||
    (!workspace && !/\.[a-zA-Z0-9]{1,10}$/.test(raw)))) return undefined;
  if (absolute && !file && !/^(?:\/|[A-Za-z]:[\\/])/.test(url)) return undefined;
  const out: LocalFileLink = new LocalFileLink();
  out.path = raw;
  out.line = line;
  return out;
}
