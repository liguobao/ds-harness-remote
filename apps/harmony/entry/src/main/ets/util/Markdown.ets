import { parseLocalFileLink } from './LocalFileLink';

/**
 * 聊天消息的 Markdown 解析（纯函数，不依赖 ArkUI，可在 Node 里用 esbuild 跑测试）。
 *
 * 为什么要有它：原来的渲染是「按行 split，然后把 `**`/`__`/`` ` `` 直接删掉」，
 * 于是 `**粗体**` 变成没有样式的粗体字样、代码里的 `**` 被吃掉、列表没有层级、
 * 代码块没有语言也没有整块复制。Android 侧用 markdown-it 解析成 token 树再渲染，
 * 这里用一份自带的块级+行内解析器产生同构的中间结果，交给 MarkdownView 渲染。
 *
 * 有意不支持（见 docs 里的注释）：数学排版、Mermaid、语法高亮、引用文献角标。
 * 这些在 Android 上分别依赖 MathJax / mermaid / 词法着色器和一个独立的 badge 组件，
 * ArkTS 没有等价物，硬做只能塞 WebView。消息正文是远端不可信内容，
 * 限制解析量 + 不抓远端图片 + 链接白名单是三条信任边界，不能被"优化"掉。
 */

/** 行内片段。一段文字可以有任意组合的样式，或者是一个链接/图片。 */
export class MdSpan {
  text: string = '';
  bold: boolean = false;
  italic: boolean = false;
  strike: boolean = false;
  /** 行内代码：等宽 + 底色。 */
  code: boolean = false;
  /** `/命令` 或 `@名字` 的行内代码，用主色区分。 */
  mention: boolean = false;
  /** '' | 'external' | 'file' | 'session' | 'blocked' | 'anchor' | 'mailto' */
  linkKind: string = '';
  /** 已消毒的目标；linkKind 为空时也留空。 */
  linkHref: string = '';
  /** 非空表示这一段是图片，渲染成独立卡片。 */
  imageSrc: string = '';
  imageAlt: string = '';
}

export class MdCell {
  /** 0 左 | 1 居中 | 2 右。 */
  align: number = 0;
  spans: MdSpan[] = [];
}

export class MdRow {
  header: boolean = false;
  cells: MdCell[] = [];
}

export class MdItem {
  /** '•' 或 '1.' 这样的现成标记。 */
  marker: string = '';
  depth: number = 0;
  /** -1 非任务 | 0 未勾 | 1 已勾。 */
  task: number = -1;
  blocks: MdBlock[] = [];
}

export class MdBlock {
  /** paragraph | heading | code | quote | callout | list | table | rule */
  kind: string = '';
  level: number = 0;
  spans: MdSpan[] = [];
  codeText: string = '';
  lang: string = '';
  /** callout 的标题与种类。 */
  quoteTitle: string = '';
  quoteKind: string = '';
  children: MdBlock[] = [];
  items: MdItem[] = [];
  rows: MdRow[] = [];
  widths: number[] = [];
  /** 代码块最长一行的显示宽度（vp），给横向 Scroll 定宽用。 */
  codeVp: number = 0;
}

/** 解析量上限：消息正文来自远端，不能让一条恶意超长消息把解析拖死。 */
const MAX_SOURCE = 100000;
const MAX_BLOCKS = 500;
const MAX_SPANS = 512;
const MAX_BLOCK_DEPTH = 6;

// 整条消息共享同一份节点预算，列表、引用与表格都不能重置计数。
class BlockBudget {
  remaining: number = MAX_BLOCKS;
}
const MAX_EMPHASIS_DEPTH = 4;
/** 裸邮箱探测窗口：比任何真实邮箱都长，够了。 */
const MAX_EMAIL_LOOKAHEAD = 320;

const CALLOUT_TITLES: Map<string, string> = new Map<string, string>([
  ['NOTE', '说明'], ['TIP', '提示'], ['WARNING', '警告'],
  ['INFO', '信息'], ['IMPORTANT', '重要'], ['CAUTION', '注意']
]);

/** 允许点击打开的 scheme；其余一律 blocked（不渲染成可点）。 */
const BLOCKED_SCHEMES: string[] = ['javascript:', 'data:', 'vbscript:', 'blob:', 'intent:',
  'content:', 'about:', 'filesystem:', 'jar:', 'chrome:', 'chrome-extension:'];

export function parseMarkdown(source: string, streaming: boolean): MdBlock[] {
  const text: string = source.length > MAX_SOURCE ? source.substring(0, MAX_SOURCE) : source;
  const lines: string[] = text.replace(/\r\n?/g, '\n').split('\n');
  // 尾部换行会多出一个空元素，去掉免得收成一个空段落。
  while (lines.length > 0 && lines[lines.length - 1].length === 0) {
    lines.pop();
  }
  const blocks: MdBlock[] = parseBlocks(lines, 0, new BlockBudget());
  if (streaming) {
    appendCursor(blocks);
  }
  return blocks;
}

/** 加个光标：贴在最后一块的行内内容后面；最后一块不是文字就单独起一行。 */
function appendCursor(blocks: MdBlock[]): void {
  if (blocks.length === 0) {
    const block: MdBlock = new MdBlock();
    block.kind = 'paragraph';
    pushSpan(block.spans, '▍', false, false);
    blocks.push(block);
    return;
  }
  const last: MdBlock = blocks[blocks.length - 1];
  if (last.kind === 'paragraph' || last.kind === 'heading') {
    pushSpan(last.spans, '▍', false, false);
    return;
  }
  if (last.kind === 'quote' || last.kind === 'callout') {
    appendCursor(last.children);
    return;
  }
  const block: MdBlock = new MdBlock();
  block.kind = 'paragraph';
  pushSpan(block.spans, '▍', false, false);
  blocks.push(block);
}

function parseBlocks(lines: string[], depth: number, budget: BlockBudget): MdBlock[] {
  const out: MdBlock[] = [];
  let index: number = 0;
  while (index < lines.length && budget.remaining > 0) {
    const line: string = lines[index];
    if (line.trim().length === 0) {
      index++;
      continue;
    }
    budget.remaining--;
    // 1. 围栏代码：允许流式时未闭合（剩余全部当代码）。
    const fence: RegExpMatchArray | null = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence !== null) {
      const body: string[] = [];
      const mark: string = fence[1];
      const fenceChar: string = mark.substring(0, 1);
      let scan: number = index + 1;
      while (scan < lines.length) {
        const probe: string = lines[scan].trim();
        if (probe.startsWith(fenceChar) && probe.length >= mark.length) {
          const stripped: string = probe.split(fenceChar).join('');
          if (stripped.length === 0) {
            scan++;
            break;
          }
        }
        body.push(lines[scan]);
        scan++;
      }
      const block: MdBlock = new MdBlock();
      block.kind = 'code';
      block.lang = firstWord(fence[2]).toLowerCase();
      block.codeText = trimBlankTail(body).join('\n');
      block.codeVp = codeWidthVp(block.codeText);
      out.push(block);
      index = scan;
      continue;
    }
    // 2. ATX 标题。
    const heading: RegExpMatchArray | null = line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading !== null) {
      const block: MdBlock = new MdBlock();
      block.kind = 'heading';
      block.level = heading[1].length;
      parseInline(trimBlankTail([heading[2]]).join('\n'), block.spans, 0);
      out.push(block);
      index++;
      continue;
    }
    // 3. 分隔线：必须排在列表前面，否则 `---` 会被当成项目符号。
    if (/^ {0,3}(?:-\s*){3,}$/.test(line) || /^ {0,3}(?:\*\s*){3,}$/.test(line)
      || /^ {0,3}(?:_\s*){3,}$/.test(line)) {
      const block: MdBlock = new MdBlock();
      block.kind = 'rule';
      out.push(block);
      index++;
      continue;
    }
    // 4. 引用 / callout。
    if (/^ {0,3}>/.test(line)) {
      const inner: string[] = [];
      while (index < lines.length) {
        const current: string = lines[index];
        if (/^ {0,3}>/.test(current)) {
          inner.push(current.replace(/^ {0,3}>\s?/, ''));
          index++;
          continue;
        }
        break;
      }
      const block: MdBlock = new MdBlock();
      block.kind = 'quote';
      // 在分词前只剥离声明行，保留正文的代码、强调、链接及列表节点。
      applyCallout(block, inner);
      block.children = nestedBlocks(inner, depth, budget);
      out.push(block);
      continue;
    }
    // 5. 表格：当前行有未转义竖线，且下一行是等列数的分隔行。
    const table: MdTableResult | null = tryTable(lines, index, budget);
    if (table !== null) {
      out.push(table.block);
      index = table.next;
      continue;
    }
    // 6. 列表。
    const listItem: RegExpMatchArray | null = line.match(/^(\s*)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/);
    if (listItem !== null) {
      const block: MdBlock = new MdBlock();
      block.kind = 'list';
      index = collectList(lines, index, block, listItem, depth, budget);
      out.push(block);
      continue;
    }
    // 7. 缩进代码块。
    if (/^ {4}\S/.test(line)) {
      const body: string[] = [];
      while (index < lines.length && (/^ {4}/.test(lines[index]) || lines[index].trim().length === 0)) {
        body.push(lines[index].length >= 4 ? lines[index].substring(4) : '');
        index++;
      }
      const block: MdBlock = new MdBlock();
      block.kind = 'code';
      block.codeText = trimBlankTail(body).join('\n');
      block.codeVp = codeWidthVp(block.codeText);
      out.push(block);
      continue;
    }
    // 8. 段落：一直吃到空行或下一个块起始。
    const body: string[] = [];
    while (index < lines.length && lines[index].trim().length > 0 && !startsBlock(lines[index], index === 0)) {
      body.push(lines[index]);
      index++;
    }
    if (body.length === 0) {
      // 兜底：这一行以上规则都不认，按普通段落吃掉一行，避免死循环。
      body.push(lines[index]);
      index++;
    }
    const block: MdBlock = new MdBlock();
    block.kind = 'paragraph';
    // breaks:true —— 段内单个换行就是可见换行，和 Android 的 markdown-it 配置一致。
    parseInline(body.join('\n'), block.spans, 0);
    out.push(block);
  }
  return out;
}

function nestedBlocks(lines: string[], depth: number, budget: BlockBudget): MdBlock[] {
  if (budget.remaining <= 0) return [];
  if (depth < MAX_BLOCK_DEPTH) return parseBlocks(lines, depth + 1, budget);
  budget.remaining--;
  const block: MdBlock = new MdBlock();
  block.kind = 'paragraph';
  pushSpan(block.spans, lines.join('\n'), false, false);
  return [block];
}

/** 判断一行是不是某个块的开始（段落收集时用来收口）。 */
function startsBlock(line: string, atStart: boolean): boolean {
  if (/^ {0,3}(`{3,}|~{3,})/.test(line)) {
    return true;
  }
  if (/^ {0,3}#{1,6}\s+/.test(line)) {
    return true;
  }
  if (/^ {0,3}>/.test(line)) {
    return true;
  }
  if (/^(\s*)([-*+]|\d{1,9}[.)])([ \t]+|$)/.test(line)) {
    return true;
  }
  if (!atStart && /^ {4}\S/.test(line)) {
    return true;
  }
  return false;
}

function collectList(lines: string[], start: number, block: MdBlock,
  first: RegExpMatchArray, depth: number, budget: BlockBudget): number {
  const baseIndent: number = first[1].length;
  const ordered: boolean = /\d/.test(first[2]);
  const startNumber: number = ordered ? parseInt(first[2], 10) : 0;
  let index: number = start;
  let ordinal: number = 0;
  while (index < lines.length && budget.remaining > 0) {
    const match: RegExpMatchArray | null = lines[index].match(/^(\s*)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/);
    if (match === null || match[1].length !== baseIndent) {
      break;
    }
    const markerText: string = match[2];
    const contentColumn: number = match[1].length + markerText.length + 1;
    const body: string[] = [];
    const head: string = match[3] !== undefined ? match[3] : '';
    body.push(head);
    index++;
    // 续行：空行或缩进到内容列的后续行都属于这一项。
    while (index < lines.length) {
      const current: string = lines[index];
      if (current.trim().length === 0) {
        // 空行后面还缩进着才算续行，否则列表结束。
        if (index + 1 < lines.length && leadingSpaces(lines[index + 1]) >= contentColumn
          && lines[index + 1].trim().length > 0) {
          body.push('');
          index++;
          continue;
        }
        break;
      }
      if (leadingSpaces(current) >= contentColumn) {
        body.push(current.substring(contentColumn));
        index++;
        continue;
      }
      break;
    }
    const item: MdItem = new MdItem();
    item.depth = 0;
    item.marker = ordered ? (startNumber + ordinal) + '.' : '•';
    ordinal++;
    readTask(item, body);
    budget.remaining--;
    item.blocks = nestedBlocks(trimBlankTail(body), depth, budget);
    block.items.push(item);
  }
  return index;
}

/** GFM 任务项：[ ] / [x] 必须紧跟空白或行尾，且不能和后面的行内标记贴死。 */
function readTask(item: MdItem, body: string[]): void {
  if (body.length === 0) {
    return;
  }
  const match: RegExpMatchArray | null = body[0].match(/^\[([ xX])\](\s+|$)/);
  if (match === null) {
    return;
  }
  // `- [x]**粗**` 不是任务项：前缀后面没有空白又紧跟别的行内标记。
  if (match[2].length === 0 && body[0].length > match[0].length) {
    return;
  }
  item.task = match[1].toLowerCase() === 'x' ? 1 : 0;
  body[0] = body[0].substring(match[0].length);
}

/** 表格解析结果：块本身 + 吃掉之后的下一个行号。 */
class MdTableResult {
  block: MdBlock = new MdBlock();
  next: number = 0;
}

function tryTable(lines: string[], start: number, budget: BlockBudget): MdTableResult | null {
  if (start + 1 >= lines.length) {
    return null;
  }
  if (!/(?<!\\)\|/.test(lines[start])) {
    return null;
  }
  const header: string[] = splitTableRow(lines[start]);
  const divider: string[] = splitTableRow(lines[start + 1]);
  if (header.length !== divider.length || header.length === 0 || header.length + 1 > budget.remaining) {
    return null;
  }
  for (const cell of divider) {
    if (!/^:?-+:?$/.test(cell.trim())) {
      return null;
    }
  }
  const block: MdBlock = new MdBlock();
  block.kind = 'table';
  const aligns: number[] = [];
  for (const cell of divider) {
    const value: string = cell.trim();
    aligns.push(value.startsWith(':') && value.endsWith(':') ? 1
      : (value.endsWith(':') ? 2 : 0));
  }
  const headerRow: MdRow = new MdRow();
  headerRow.header = true;
  budget.remaining -= 1 + header.length;
  fillRow(headerRow, header, aligns);
  block.rows.push(headerRow);
  let index: number = start + 2;
  while (index < lines.length && /(?<!\\)\|/.test(lines[index])
    && lines[index].trim().length > 0 && !/^ {0,3}(`{3,}|~{3,})/.test(lines[index])) {
    if (budget.remaining < 1 + header.length) {
      budget.remaining = 0;
      break;
    }
    budget.remaining -= 1 + header.length;
    const row: MdRow = new MdRow();
    fillRow(row, splitTableRow(lines[index]), aligns);
    block.rows.push(row);
    index++;
  }
  block.widths = tableWidths(block.rows, header.length);
  const result: MdTableResult = new MdTableResult();
  result.block = block;
  result.next = index;
  return result;
}

function fillRow(row: MdRow, cells: string[], aligns: number[]): void {
  for (let i: number = 0; i < aligns.length; i++) {
    const cell: MdCell = new MdCell();
    cell.align = aligns[i];
    const source: string = i < cells.length ? cells[i] : '';
    // 表格单元格里的 `|` 是分隔符，转义的 `\|` 已经在 split 时还原成 `|`。
    parseInline(source.trim(), cell.spans, 0);
    row.cells.push(cell);
  }
}

function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let current: string = '';
  for (let i: number = 0; i < line.length; i++) {
    const ch: string = line.charAt(i);
    if (ch === '\\' && i + 1 < line.length && line.charAt(i + 1) === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current);
  // 行首/行尾的竖线会切出空壳，去掉。
  if (cells.length > 1 && cells[0].trim().length === 0) {
    cells.shift();
  }
  if (cells.length > 1 && cells[cells.length - 1].trim().length === 0) {
    cells.pop();
  }
  return cells;
}

/** 列宽：按显示宽度估算，夹在 80..260vp（与 Android 同一公式）。 */
function tableWidths(rows: MdRow[], columns: number): number[] {
  const widths: number[] = [];
  for (let column: number = 0; column < columns; column++) {
    let units: number = 0;
    for (const row of rows) {
      if (column >= row.cells.length) {
        continue;
      }
      units = Math.max(units, displayUnits(plainText(row.cells[column].spans)));
    }
    widths.push(Math.min(260, Math.max(80, Math.ceil(units * 13) + 20)));
  }
  return widths;
}

function plainText(spans: MdSpan[]): string {
  let out: string = '';
  for (const span of spans) {
    out += span.imageSrc.length > 0 ? span.imageAlt : span.text;
  }
  return out;
}

/** 全角算 1，其余算 0.55（与 Android isFullwidthCodeUnit 的口径一致）。 */
function displayUnits(text: string): number {
  let units: number = 0;
  for (const ch of text) {
    const code: number = ch.codePointAt(0) ?? 0;
    units += isFullwidth(code) ? 1 : 0.55;
  }
  return units;
}

function isFullwidth(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115F) || (code >= 0x2E80 && code <= 0xA4CF)
    || (code >= 0xAC00 && code <= 0xD7A3) || (code >= 0xF900 && code <= 0xFAFF)
    || (code >= 0xFE30 && code <= 0xFE6F) || (code >= 0xFF00 && code <= 0xFF60)
    || (code >= 0xFFE0 && code <= 0xFFE6);
}

/** 代码块横向宽度：行不会自动换行，得给它一个确定宽度。 */
function codeWidthVp(code: string): number {
  let widest: number = 0;
  for (const line of code.split('\n')) {
    let units: number = 0;
    for (const ch of line) {
      const code2: number = ch.codePointAt(0) ?? 0;
      // 等宽字体里全角字符占两格，ASCII 占一格。
      units += isFullwidth(code2) ? 2 : 1;
    }
    widest = Math.max(widest, units);
  }
  // 基准字号 12.5，等宽字符宽约 0.62em；多留一点给内边距和横向滚动条。
  return Math.ceil(widest * 12.5 * 0.62) + 32;
}

function applyCallout(block: MdBlock, lines: string[]): void {
  if (lines.length === 0) return;
  const match = lines[0].match(/^\[!(NOTE|TIP|WARNING|INFO|IMPORTANT|CAUTION)\][ \t]*(.*)$/i);
  if (match === null) return;
  block.kind = 'callout';
  block.quoteKind = match[1].toUpperCase();
  const title = match[2].trim();
  block.quoteTitle = title.length > 0 ? title : (CALLOUT_TITLES.get(block.quoteKind) ?? block.quoteKind);
  lines.shift();
}

// ---------------------------------------------------------------- 行内解析

function pushSpan(out: MdSpan[], text: string, bold: boolean, italic: boolean,
  strike: boolean = false, code: boolean = false, mention: boolean = false): void {
  if (text.length === 0) {
    return;
  }
  // 和上一段样式完全一致就合并，少生成节点（长消息在 ArkUI 里是实打实的开销）。
  if (out.length > 0) {
    const last: MdSpan = out[out.length - 1];
    if (last.linkKind.length === 0 && last.imageSrc.length === 0 && last.bold === bold
      && last.italic === italic && last.strike === strike && last.code === code && last.mention === mention) {
      last.text += text;
      return;
    }
  }
  if (out.length >= MAX_SPANS) {
    return;
  }
  const span: MdSpan = new MdSpan();
  span.text = text;
  span.bold = bold;
  span.italic = italic;
  span.strike = strike;
  span.code = code;
  span.mention = mention;
  out.push(span);
}

export function parseInline(source: string, out: MdSpan[], emphasisDepth: number): void {
  let plain: string = '';
  let i: number = 0;
  const flush = (): void => {
    if (plain.length > 0) {
      pushSpan(out, plain, false, false);
      plain = '';
    }
  };
  while (i < source.length && out.length < MAX_SPANS) {
    const ch: string = source.charAt(i);

    // 转义：`\*` 之类按字面量处理。
    if (ch === '\\' && i + 1 < source.length && isAsciiPunctuation(source.charAt(i + 1))) {
      plain += source.charAt(i + 1);
      i += 2;
      continue;
    }

    // 行内代码必须先认：这样代码里的 ** ` # | 都不会被再解析一遍。
    if (ch === '`') {
      const run: number = countRun(source, i, '`');
      const close: number = findClosingRun(source, i + run, '`', run);
      if (close >= 0) {
        const raw: string = source.substring(i + run, close);
        flush();
        let content: string = raw;
        if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ')) {
          content = content.substring(1, content.length - 1);
        }
        const mention: boolean = content.startsWith('/') || content.startsWith('@');
        pushSpan(out, content, false, false, false, true, mention);
        i = close + run;
        continue;
      }
      // 没有收尾就直接当普通字符，流式输出时不会把后面整段吞掉。
      plain += source.substring(i, i + run);
      i += run;
      continue;
    }

    // 只在正文中探测裸路径，已解析的 URL、行内代码与 Markdown 链接不再扫描。
    if (ch === '<' || ch === '(' || ch === '（' || source.charAt(i + 1) === ':') {
      const end = tryBarePath(source, i, out, flush);
      if (end > i) {
        i = end;
        continue;
      }
    }

    // 图片 ![alt](src)
    if (ch === '!' && i + 1 < source.length && source.charAt(i + 1) === '[') {
      const consumed: number = tryImage(source, i, out, flush);
      if (consumed > 0) {
        i = consumed;
        continue;
      }
    }

    // 链接 [text](href) 或 [text][ref] / [text]
    if (ch === '[') {
      const consumed: number = tryLink(source, i, out, flush, emphasisDepth);
      if (consumed > 0) {
        i = consumed;
        continue;
      }
    }

    // 自动链接 <https://…>
    if (ch === '<') {
      const close: number = source.indexOf('>', i + 1);
      if (close > i) {
        const inner: string = source.substring(i + 1, close);
        const kind: string = classifyLink(inner);
        if (kind === 'external' || kind === 'mailto') {
          flush();
          pushLink(out, inner, sanitizeHref(inner), kind, false, false);
          i = close + 1;
          continue;
        }
      }
    }

    // 强调：*** / ** / * / ___ / __ / _ / ~~
    if (ch === '*' || ch === '_' || ch === '~') {
      const run = countRun(source, i, ch);
      if (run > 3) {
        plain += source.substring(i, i + run);
        i += run;
        continue;
      }
      if (emphasisDepth < MAX_EMPHASIS_DEPTH) {
        const consumed: number = tryEmphasis(source, i, out, flush, emphasisDepth);
        if (consumed > 0) {
          i = consumed;
          continue;
        }
      }
    }

    // 裸链接与邮箱。
    if (ch === 'h' || ch === 'w' || isEmailStart(ch)) {
      const auto: number = tryAutolink(source, i, out, flush);
      if (auto > 0) {
        i = auto;
        continue;
      }
    }

    plain += ch;
    i++;
  }
  flush();
}

/** 强调/加粗/删除线。返回新的下标；0 表示这里不是强调，按普通字符处理。 */
function tryEmphasis(source: string, start: number, out: MdSpan[], flush: () => void,
  emphasisDepth: number): number {
  const ch: string = source.charAt(start);
  const run: number = countRun(source, start, ch);
  if (ch === '~' && run < 2) {
    return 0;
  }
  // 能开：后面得是非空白。
  const after: string = start + run < source.length ? source.charAt(start + run) : '';
  if (after.length === 0 || after.trim().length === 0) {
    return 0;
  }
  // 下划线不参与词内强调，避免 snake_case 被吃掉。
  if (ch === '_' && start > 0 && isWordChar(source.charAt(start - 1))) {
    return 0;
  }
  let bold: boolean = false;
  let italic: boolean = false;
  let strike: boolean = false;
  let use: number = run;
  if (ch === '~') {
    use = 2;
    strike = true;
  } else if (run >= 3) {
    use = 3;
    bold = true;
    italic = true;
  } else if (run === 2) {
    bold = true;
  } else {
    italic = true;
  }
  const bodyStart: number = start + use;
  const close: number = findClosingEmphasis(source, bodyStart, ch, use);
  if (close < 0) {
    return 0;
  }
  const inner: string = source.substring(bodyStart, close);
  if (inner.length === 0) {
    return 0;
  }
  flush();
  const nested: MdSpan[] = [];
  parseInline(inner, nested, emphasisDepth + 1);
  for (const span of nested) {
    if (out.length >= MAX_SPANS) break;
    span.bold = span.bold || bold;
    span.italic = span.italic || italic;
    span.strike = span.strike || strike;
    out.push(span);
  }
  return close + use;
}

function findClosingEmphasis(source: string, from: number, ch: string, size: number): number {
  let i: number = from;
  while (i < source.length) {
    if (source.charAt(i) === '\\') {
      i += 2;
      continue;
    }
    if (source.charAt(i) === '\x60') {
      const ticks = countRun(source, i, '\x60');
      const close = findClosingRun(source, i + ticks, '\x60', ticks);
      i = close < 0 ? i + ticks : close + ticks;
      continue;
    }
    if (source.charAt(i) !== ch) {
      i++;
      continue;
    }
    const run: number = countRun(source, i, ch);
    if (run === size && i > 0 && source.charAt(i - 1).trim().length > 0) {
      return i;
    }
    i += run;
  }
  return -1;
}

const BARE_PATH: RegExp = /<((?:[A-Za-z]:[\\/]|\/)[^<>\n]+)>|([A-Za-z]:[\\/][^\s，。；、（）()<>"'“”‘’]+)/y;
function tryBarePath(source: string, start: number, out: MdSpan[], flush: () => void): number {
  const ch = source.charAt(start);
  const closing = ch === '(' ? ')' : (ch === '（' ? '）' : '');
  const offset = start + (closing.length > 0 ? 1 : 0);
  if (offset > 0 && /[a-zA-Z0-9]/.test(source.charAt(offset - 1)) && source.charAt(offset) !== '<') return 0;
  BARE_PATH.lastIndex = offset;
  const match = BARE_PATH.exec(source);
  if (match === null) return 0;
  const href = match[1] ?? match[2];
  const end = offset + match[0].length;
  if (closing.length > 0 && source.charAt(end) !== closing) return 0;
  const target = parseLocalFileLink(href);
  if (target === undefined || !/\.[A-Za-z0-9]{1,10}$/.test(target.path) || classifyLink(href) !== 'file') return 0;
  const slash = Math.max(target.path.lastIndexOf('/'), target.path.lastIndexOf('\\'));
  flush();
  pushLink(out, target.path.substring(slash + 1), href, 'file', false, false);
  return end + closing.length;
}

function tryImage(source: string, start: number, out: MdSpan[], flush: () => void): number {
  const parsed: MdLinkParts | null = readLinkParts(source, start + 1);
  if (parsed === null) {
    return 0;
  }
  flush();
  const span: MdSpan = new MdSpan();
  span.imageSrc = sanitizeHref(parsed.target);
  span.imageAlt = parsed.label;
  if (out.length < MAX_SPANS) out.push(span);
  return parsed.end;
}

function tryLink(source: string, start: number, out: MdSpan[], flush: () => void,
  emphasisDepth: number): number {
  const parsed: MdLinkParts | null = readLinkParts(source, start);
  if (parsed === null) {
    return 0;
  }
  const kind: string = classifyLink(parsed.target);
  const href: string = kind.length > 0 ? sanitizeHref(parsed.target) : '';
  if (kind.length === 0 || href.length === 0) {
    // 认不出目标就当普通文字，别把方括号吞了。
    flush();
    pushSpan(out, '[' + parsed.label + ']', false, false);
    return parsed.end;
  }
  flush();
  const children: MdSpan[] = [];
  if (emphasisDepth < MAX_EMPHASIS_DEPTH) {
    parseInline(parsed.label, children, emphasisDepth + 1);
  } else {
    pushSpan(children, parsed.label, false, false);
  }
  for (const child of children) {
    if (out.length >= MAX_SPANS) break;
    child.linkKind = kind;
    child.linkHref = kind === 'external' ? normalizeExternal(href) : href;
    out.push(child);
  }
  return parsed.end;
}

class MdLinkParts {
  label: string = '';
  target: string = '';
  end: number = 0;
}

/** 从 `[` 开始读 `[label](target)`；失败返回 null。 */
function readLinkParts(source: string, openBracket: number): MdLinkParts | null {
  if (source.charAt(openBracket) !== '[') {
    return null;
  }
  let depth: number = 0;
  let close: number = -1;
  for (let i: number = openBracket; i < source.length; i++) {
    const ch: string = source.charAt(i);
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      if (depth >= 12) return null;
      depth++;
      continue;
    }
    if (ch === ']') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0 || close + 1 >= source.length || source.charAt(close + 1) !== '(') {
    return null;
  }
  let parenDepth: number = 0;
  let end: number = -1;
  for (let i: number = close + 1; i < source.length; i++) {
    const ch: string = source.charAt(i);
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) {
    return null;
  }
  const rawTarget: string = source.substring(close + 2, end).trim();
  // CommonMark 允许用尖括号包住含空格的地址。
  if (rawTarget.startsWith('<') && rawTarget.endsWith('>')) {
    const parts: MdLinkParts = new MdLinkParts();
    parts.label = source.substring(openBracket + 1, close);
    parts.target = rawTarget.substring(1, rawTarget.length - 1).trim();
    parts.end = end + 1;
    return parts;
  }
  // 去掉可选的 "title"。
  let target: string = rawTarget;
  const space: number = target.search(/\s/);
  if (space > 0) {
    target = target.substring(0, space);
  }
  const parts: MdLinkParts = new MdLinkParts();
  parts.label = source.substring(openBracket + 1, close);
  parts.target = target;
  parts.end = end + 1;
  return parts;
}

/** 粘性正则：从当前下标就地匹配，不切子串（切子串会让长消息退化成平方复杂度）。 */
const URL_STICKY: RegExp = /(?:https?:\/\/|www\.)[^\s<>()]+/y;
const MAIL_STICKY: RegExp = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/y;

function tryAutolink(source: string, start: number, out: MdSpan[], flush: () => void): number {
  URL_STICKY.lastIndex = start;
  const url: RegExpExecArray | null = URL_STICKY.exec(source);
  if (url !== null) {
    let href: string = url[0];
    while (href.length > 0 && '.,;:!?)]}'.includes(href.charAt(href.length - 1))) {
      href = href.substring(0, href.length - 1);
    }
    if (href.length > 0) {
      flush();
      const target: string = href.startsWith('www.') ? 'https://' + href : href;
      pushLink(out, formatDisplayUrl(target), target, 'external', false, false);
      return start + href.length;
    }
  }
  MAIL_STICKY.lastIndex = start;
  // 裸邮箱必须带 @；先在一个小窗口里确认有 @ 再跑正则，否则每个字母都要向前
  // 扫到文末找 @，长消息会退化成平方复杂度。
  if (source.substring(start, start + MAX_EMAIL_LOOKAHEAD).indexOf('@') < 0) {
    return 0;
  }
  const mail: RegExpExecArray | null = MAIL_STICKY.exec(source);
  if (mail !== null) {
    flush();
    pushLink(out, mail[0], 'mailto:' + mail[0], 'mailto', false, false);
    return start + mail[0].length;
  }
  return 0;
}

function pushLink(out: MdSpan[], text: string, href: string, kind: string,
  bold: boolean, italic: boolean): void {
  const span: MdSpan = new MdSpan();
  span.text = text;
  span.linkKind = kind;
  span.linkHref = kind === 'external' ? normalizeExternal(href) : href;
  span.bold = bold;
  span.italic = italic;
  if (out.length < MAX_SPANS) out.push(span);
}

/** 裸链接显示用的短形式：去 scheme、去 www、超长取头尾。 */
export function formatDisplayUrl(href: string, limit: number = 42): string {
  let text: string = href;
  if (text.startsWith('https://')) {
    text = text.substring(8);
  } else if (text.startsWith('http://')) {
    text = text.substring(7);
  }
  if (text.startsWith('www.')) {
    text = text.substring(4);
  }
  if (text.endsWith('/')) {
    text = text.substring(0, text.length - 1);
  }
  if (text.length <= limit) {
    return text;
  }
  const tail: number = 14;
  return text.substring(0, limit - tail - 1) + '…' + text.substring(text.length - tail);
}

/**
 * 链接分类。这条是信任边界：认不出来的 scheme 一律 blocked，渲染成不可点。
 * 与 Android `classifyMarkdownLink` 的判定保持一致。
 */
export function classifyLink(raw: string): string {
  const href: string = raw.trim();
  if (href.length === 0) return '';
  if (href !== sanitizeHref(href)) return 'blocked';
  const lower: string = href.toLowerCase();
  for (const scheme of BLOCKED_SCHEMES) {
    if (lower.startsWith(scheme)) {
      return 'blocked';
    }
  }
  if (lower.startsWith('mailto:')) {
    return 'mailto';
  }
  if (lower.startsWith('dsh-session:')) {
    return 'session';
  }
  if (href.startsWith('#')) return 'anchor';
  const normalized = normalizeExternal(href);
  if (/^https?:\/\//i.test(normalized)) {
    return validHttpUrl(normalized) ? 'external' : 'blocked';
  }
  const target = parseLocalFileLink(href);
  if (target === undefined) return 'blocked';
  // 绝对路径仅允许显式指向文件的 Host 预览链接，不打开设备本地文件。
  if (/^(?:\/|[a-z]:[\\/])/i.test(target.path) && !/\.[a-z0-9]{1,10}$/i.test(target.path)) {
    return 'blocked';
  }
  return 'file';
}

function normalizeExternal(href: string): string {
  if (href.startsWith('//')) return 'https:' + href;
  if (/^www\./i.test(href)) return 'https://' + href;
  return href;
}

function validHttpUrl(href: string): boolean {
  const match: RegExpMatchArray | null = href.match(/^https?:\/\/([^/?#]+)/i);
  if (match === null) {
    return false;
  }
  const host: string = match[1];
  if (host.length === 0 || host === '/' || host === '\\') {
    return false;
  }
  // 主机名得有点（或就是 localhost / IP），否则是被拼坏的字符串。
  return host.includes('.') || host.toLowerCase() === 'localhost' || /^\[?[0-9a-fA-F:]+\]?$/.test(host);
}

function sanitizeHref(raw: string): string {
  let href: string = raw.trim();
  if (href.startsWith('<') && href.endsWith('>')) {
    href = href.substring(1, href.length - 1);
  }
  let out: string = '';
  for (const ch of href) {
    const code: number = ch.codePointAt(0) ?? 0;
    if ((code <= 0x1F) || (code >= 0x7F && code <= 0x9F)
      || (code >= 0x200B && code <= 0x200D) || code === 0xFEFF) {
      continue;
    }
    out += ch;
  }
  return out.trim();
}

function countRun(source: string, start: number, ch: string): number {
  let count: number = 0;
  while (start + count < source.length && source.charAt(start + count) === ch) {
    count++;
  }
  return count;
}

function findClosingRun(source: string, from: number, ch: string, size: number): number {
  let i: number = from;
  while (i < source.length) {
    if (source.charAt(i) !== ch) {
      i++;
      continue;
    }
    const run: number = countRun(source, i, ch);
    if (run === size) {
      return i;
    }
    i += run;
  }
  return -1;
}

function isAsciiPunctuation(ch: string): boolean {
  return '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'.includes(ch);
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

function isEmailStart(ch: string): boolean {
  return /[A-Za-z0-9._%+-]/.test(ch);
}

function firstWord(text: string): string {
  const trimmed: string = text.trim();
  const space: number = trimmed.search(/\s/);
  return space > 0 ? trimmed.substring(0, space) : trimmed;
}

function leadingSpaces(line: string): number {
  let count: number = 0;
  while (count < line.length && line.charAt(count) === ' ') {
    count++;
  }
  return count;
}

function trimBlankTail(lines: string[]): string[] {
  let end: number = lines.length;
  while (end > 0 && lines[end - 1].trim().length === 0) {
    end--;
  }
  return lines.slice(0, end);
}

/** 解析缓存：流式输出时每帧都会重建，同一份文本不重复解析。 */
const CACHE_LIMIT: number = 32;
const CACHE_MAX_SOURCE: number = 32768;
const cache: Map<string, MdBlock[]> = new Map<string, MdBlock[]>();

export function parseMarkdownCached(source: string, streaming: boolean): MdBlock[] {
  if (source.length > CACHE_MAX_SOURCE) {
    return parseMarkdown(source, streaming);
  }
  const key: string = (streaming ? '1' : '0') + source;
  const hit: MdBlock[] | undefined = cache.get(key);
  if (hit !== undefined) {
    return hit;
  }
  const blocks: MdBlock[] = parseMarkdown(source, streaming);
  if (cache.size >= CACHE_LIMIT) {
    // 简单 FIFO 就够：流式场景里旧文本不会再回来。
    const oldest: string | undefined = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  cache.set(key, blocks);
  return blocks;
}
