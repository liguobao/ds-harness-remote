/**
 * Bot 头像的纯几何计算（不依赖 ArkUI，可在 Node 里用 esbuild 跑测试）。
 *
 * 角色数据是 100×100 视图坐标的 SVG 路径，而 ArkUI 的 Path 组件只吃绝对 vp 坐标、
 * 没有 viewBox，所以这里把路径换算到目标尺寸；眼睛则按 Android 的
 * [x, y, w, h, tilt] 元组算出带旋转的圆角矩形。
 */

/**
 * 一只眼睛：圆角矩形，取自 Android 的 eyes 元组 [x, y, w, h, tilt]。
 * tilt 是角度，需要绕眼睛中心旋转——Android 用 SVG 的 rotation 属性，
 * 这里直接把角点算好写进路径。
 */
export function eyePath(eye: number[]): string {
  if (eye.length < 4) {
    return '';
  }
  const cx: number = eye[0];
  const cy: number = eye[1];
  const halfW: number = eye[2] / 2;
  const halfH: number = eye[3] / 2;
  const tilt: number = eye.length >= 5 ? eye[4] : 0;
  const rad: number = tilt * Math.PI / 180;
  const cos: number = Math.cos(rad);
  const sin: number = Math.sin(rad);
  // 圆角半径按短边算，避免细长眼睛被画成胶囊。
  const r: number = Math.min(halfW, halfH) * 0.9;
  const point = (dx: number, dy: number): string => {
    const x: number = cx + dx * cos - dy * sin;
    const y: number = cy + dx * sin + dy * cos;
    return `${Math.round(x * 100) / 100} ${Math.round(y * 100) / 100}`;
  };
  const a: string = point(-halfW + r, -halfH);
  const b: string = point(halfW - r, -halfH);
  const c: string = point(halfW, -halfH + r);
  const d: string = point(halfW, halfH - r);
  const e: string = point(halfW - r, halfH);
  const f: string = point(-halfW + r, halfH);
  const g: string = point(-halfW, halfH - r);
  const h: string = point(-halfW, -halfH + r);
  return `M${a} L${b} Q${point(halfW, -halfH)} ${c} L${d} Q${point(halfW, halfH)} ${e} `
    + `L${f} Q${point(-halfW, halfH)} ${g} L${h} Q${point(-halfW, -halfH)} ${a} Z`;
}

/**
 * 把 100×100 视图坐标的路径整体缩放到 k 倍。
 * 角色只用到 M / l / z（含相对 l），逐个数字乘 k 即可，不需要完整 SVG 解析。
 */
export function scalePath(path: string, k: number): string {
  if (path.length === 0 || k === 1) {
    return path;
  }
  let out: string = '';
  let index: number = 0;
  while (index < path.length) {
    const ch: string = path.charAt(index);
    if (/[A-Za-z]/.test(ch)) {
      out += ch;
      index++;
      continue;
    }
    if (/[0-9.\-]/.test(ch)) {
      // 负号只在数字开头算符号：`l1.5-.4` 必须切成 1.5 和 -.4 两个数，
      // 把 `-` 当数字的一部分会吞掉相邻数值，路径直接画崩。
      let end: number = index;
      if (ch === '-') {
        end++;
      }
      while (end < path.length && /[0-9.]/.test(path.charAt(end))) {
        end++;
      }
      const value: number = parseFloat(path.substring(index, end));
      out += String(Math.round(value * k * 100) / 100);
      index = end;
      continue;
    }
    out += ch;
    index++;
  }
  return out;
}
