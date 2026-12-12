/** 聊天里的本地文件链接（盘符路径 / / 开头绝对路径 / file://），交给 App 内置预览而不是系统 openLink。 */
function isLocalPathLink(url: string): boolean {
  if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:')) {
    return false;
  }
  if (url.startsWith('file://')) {
    return true;
  }
  if (/^[A-Za-z]:[\\/]/.test(url)) {
    return true;
  }
  return url.startsWith('/');
}

/** 解析后的本地文件目标：路径 + 可选行号（Agent 常给 `path:line` / `path#Lline`）。 */
export class LocalFileLink {
  path: string = '';
  line: number = 0;
}

/** 把链接还原成可读路径：处理 file:// 前缀、URL 编码与 `:line[:col]` / `#Lline` 行号后缀。 */
export function parseLocalFileLink(url: string): LocalFileLink | undefined {
  if (!isLocalPathLink(url)) {
    return undefined;
  }
  let raw: string = url;
  if (raw.startsWith('file://')) {
    raw = raw.substring('file://'.length);
    if (/^\/[A-Za-z]:[\\/]/.test(raw)) {
      raw = raw.substring(1);
    }
  }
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
    // 非法百分号编码就按原样用
  }
  const out: LocalFileLink = new LocalFileLink();
  out.path = raw;
  out.line = line;
  return out;
}
