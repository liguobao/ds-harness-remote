/**
 * `/` 候选的即时检索（对齐 Android `packages/app-core/src/ui/mention-helpers.ts`
 * 的 detectMention / matchScore / filterByQuery）。
 *
 * 纯函数、不依赖鸿蒙 Kit。参数用名字/描述数组而不是 SlashCommand 对象，
 * 避免 util → services 的反向依赖；返回的是原数组下标，调用方据此取回自己的类型。
 */

/**
 * 输入框里正在检索的命令词（`/` 之后、光标之前）。
 *
 * 与 Android `detectMention` 同构：从光标往前找到空白边界，若该处是 `/` 且
 * 它前面是开头或空白，才算检索中。因此 `/compact `（光标已过空格）自然返回
 * undefined，菜单收起；而 `fix this\n/co` 这种前面有正文的斜杠 token 同样能
 * 命中——之前只认「整段以 / 开头」，那种写法会把后一种情况漏掉。
 */
export function slashQuery(text: string, cursor?: number): string | undefined {
  const end: number = cursor === undefined || cursor > text.length ? text.length : Math.max(0, cursor);
  let start: number = end;
  while (start > 0 && !/\s/.test(text.charAt(start - 1))) {
    start -= 1;
  }
  if (start >= end) {
    return undefined;
  }
  if (text.charAt(start) !== '/') {
    return undefined;
  }
  if (start > 0 && !/\s/.test(text.charAt(start - 1))) {
    return undefined;
  }
  return text.substring(start + 1, end);
}

/** 连续命中 > 前缀命中加权 > 跳字命中；没命中返回 -1。 */
function matchScore(haystack: string, needle: string): number {
  const at: number = haystack.indexOf(needle);
  if (at >= 0) {
    return 1000 - at + (at === 0 ? 200 : 0);
  }
  let index: number = 0;
  for (const ch of haystack) {
    if (ch === needle.charAt(index)) {
      index += 1;
    }
    if (index === needle.length) {
      return 100;
    }
  }
  return -1;
}

/**
 * 按命令词过滤候选，返回原数组下标：命中分高的在前，同分保持原有顺序。
 *
 * 名字与描述取**最高分**而不是「名字没中才看描述」——否则描述里一次强命中
 * 会被名字里一次零散跳字命中压掉。名字命中本身带前缀加权，多数时候仍然赢。
 */
export function rankSlashCandidates(names: string[], descriptions: string[], query: string): number[] {
  const needle: string = query.trim().toLowerCase();
  const order: number[] = [];
  if (needle.length === 0) {
    for (let i = 0; i < names.length; i++) {
      order.push(i);
    }
    return order;
  }
  const scores: number[] = [];
  for (let i = 0; i < names.length; i++) {
    const raw: string = names[i];
    const name: string = raw.startsWith('/') ? raw.substring(1) : raw;
    let best: number = matchScore(name.toLowerCase(), needle);
    if (i < descriptions.length) {
      const fromDescription: number = matchScore(descriptions[i].toLowerCase(), needle);
      if (fromDescription > best) {
        best = fromDescription;
      }
    }
    if (best >= 0) {
      scores.push(best);
      order.push(i);
    } else {
      scores.push(-1);
    }
  }
  // 只有命中的下标进了 order，按分数稳定降序排一次即可。
  order.sort((a: number, b: number): number => scores[b] - scores[a] !== 0 ? scores[b] - scores[a] : a - b);
  return order;
}
