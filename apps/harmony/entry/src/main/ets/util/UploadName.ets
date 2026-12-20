import { util } from '@kit.ArkTS';

export const MAX_UPLOAD_NAME_BYTES: number = 220;

/** 文档选择器给的是编码过的 URI，取末段并解码才能得到真正的文件名。 */
export function lastNameOfUri(uri: string): string {
  const cut: number = uri.lastIndexOf('/');
  const raw: string = cut >= 0 ? uri.substring(cut + 1) : uri;
  try {
    return decodeURIComponent(raw);
  } catch (error) {
    return raw;
  }
}

/**
 * 让文件名能过 Host 的 `workspace.upload.open` 校验（`workspace-upload.ts` 的
 * `validName`）：不带路径分隔符和控制字符，不以 `.`/空格结尾，不冒用
 * `.dsh-upload-` 前缀，不超过 220 个 UTF-8 字节。
 *
 * 名字不合规会让整次上传在 open 就被拒，所以这里改好名字而不是让它报错。
 */
export function sanitizeUploadName(raw: string): string {
  let name: string = raw.replace(/[\x00-\x1f\x7f]/gu, '').replace(/[<>:"|?*\\/]/gu, '_').trim();
  name = name.replace(/[. ]+$/u, '');
  if (name.toLowerCase() === '.git' || name.startsWith('.dsh-upload-')) {
    name = '_' + name.substring(1);
  }
  if (name.length === 0 || name === '.' || name === '..') {
    return 'file';
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)) {
    name = 'file_' + name;
  }
  const encoder: util.TextEncoder = new util.TextEncoder();
  if (encoder.encodeInto(name).byteLength <= MAX_UPLOAD_NAME_BYTES) {
    return name;
  }
  // 按字节收而不是按字符收：中文名一个字符就 3 字节，按字符截会超限。
  const dot: number = name.lastIndexOf('.');
  const ext: string = dot > 0 ? name.substring(dot) : '';
  const stem: string = dot > 0 ? name.substring(0, dot) : name;
  let remaining: number = MAX_UPLOAD_NAME_BYTES - encoder.encodeInto(ext).byteLength;
  let prefix: string = '';
  for (const char of stem) {
    remaining -= encoder.encodeInto(char).byteLength;
    if (remaining < 0) break;
    prefix += char;
  }
  const result: string = (prefix + ext).replace(/[. ]+$/u, '');
  return prefix.length > 0 && result.length > 0 && result.toLowerCase() !== '.git' ? result : 'file';
}
