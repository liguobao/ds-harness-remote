import { isRemoteImage, parseHostImage } from '../util/MarkdownImage';
import { pasteboard } from '@kit.BasicServicesKit';
import { promptAction } from '@kit.ArkUI';
import { image } from '@kit.ImageKit';
import { t } from '../services/I18n';
import { lightPalette, Palette } from '../services/Theme';
import { LocalFileLink, parseLocalFileLink } from '../util/LocalFileLink';
import { MdBlock, MdCell, MdItem, MdRow, MdSpan, parseMarkdownCached } from '../util/Markdown';

/**
 * 聊天消息的 Markdown 渲染。
 *
 * 结构和 Android 的 NativeMarkdown 对齐：块级解析结果交给 MarkdownView 渲染成一棵
 * Text(+Span) 树，行内样式用 Span 承载。解析在 util/Markdown.ets，纯函数、有测试。
 *
 * ArkUI 的限制（都已在这里妥协，改之前先看）：
 * - Text 里只能放 Span/ImageSpan/SymbolSpan/ContainerSpan，且不能同时写字符和子组件；
 * - Span 只有 onClick/onHover 事件，没有 padding，指向内代码的底色会比 Android 紧一点；
 * - 没有 white-space: nowrap，横向滚动的代码块得自己算一个确定宽度。
 */
@Component
export struct MarkdownView {
  @Prop palette: Palette = lightPalette();
  @Prop text: string = '';
  @Prop streaming: boolean = false;
  @Prop fontScale: number = 1;
  /** 图片解码完成后由宿主递增，用来触发重绘。 */
  @Prop imageVersion: number = 0;
  imageOf: (src: string) => image.PixelMap | undefined = () => undefined;
  imageDeferred: (src: string) => boolean = () => false;
  onLoadImage: (src: string) => void = () => {};
  onOpenImage: (src: string) => void = () => {};
  onOpenLink: (span: MdSpan) => void = () => {};
  menuOptions: (text: string, stripCursor?: boolean) => EditMenuOptions = (text: string) => ({
    onCreateMenu: (menuItems: Array<TextMenuItem>): Array<TextMenuItem> => menuItems,
    onMenuItemClick: (menuItem: TextMenuItem, textRange: TextRange): boolean => false
  });
  onSelectionChange: (start: number, end: number) => void = () => {};

  private fs(base: number): number {
    return Math.round(base * this.fontScale * 10) / 10;
  }

  build() {
    // imageVersion 只是为了让这张图在解码完成后重建一次；真正取图还是走 imageOf。
    Column({ space: 6 }) {
      ForEach(parseMarkdownCached(this.text, this.streaming), (block: MdBlock, index: number) => {
        this.Block(block, index.toString() + ':' + this.imageVersion)
      }, (block: MdBlock, index: number) => index.toString() + ':' + this.imageVersion + ':' + blockSig(block))
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  Block(block: MdBlock, path: string) {
    if (block.kind === 'heading') {
      Text() {
        this.InlineSpans(block.spans, path)
      }
      .width('100%')
      .fontSize(this.headingSize(block.level))
      .fontWeight(FontWeight.Bold)
      .fontColor(this.palette.text)
      .lineHeight(this.headingSize(block.level) * 1.4)
      .textAlign(TextAlign.Start)
      .copyOption(CopyOptions.LocalDevice)
      .editMenuOptions(this.menuOptions(this.textOfBlock(block)))
      .onTextSelectionChange((start: number, end: number) => { this.onSelectionChange(start, end); })
      .margin({ top: block.level <= 2 ? 10 : 6, bottom: 2 })
    } else if (block.kind === 'code') {
      this.CodeBlock(block)
    } else if (block.kind === 'rule') {
      Column()
        .width('100%')
        .height(1)
        .backgroundColor(this.palette.border)
        .margin({ top: 8, bottom: 8 })
    } else if (block.kind === 'callout') {
      this.Callout(block, path)
    } else if (block.kind === 'quote') {
      Column() {
        ForEach(block.children, (child: MdBlock, index: number) => {
          this.Block(child, path + '.' + index)
        }, (child: MdBlock, index: number) => path + '.' + index + ':' + blockSig(child))
      }
      .width('100%')
      .padding({ left: 12, right: 10, top: 8, bottom: 8 })
      .backgroundColor(this.palette.card)
      .border({ width: { left: 3 }, color: this.palette.primary })
      .borderRadius(6)
      .alignItems(HorizontalAlign.Start)
    } else if (block.kind === 'list') {
      this.ListBlock(block, path)
    } else if (block.kind === 'table') {
      this.Table(block, path)
    } else {
      this.Paragraph(block, path)
    }
  }

  /** 段落：中间夹着图片时，把图片抽出来单独成行，文字部分仍按段落渲染。 */
  @Builder
  Paragraph(block: MdBlock, path: string) {
    Column({ space: 4 }) {
      if (block.spans.length === 1 && block.spans[0].linkKind === 'file') {
        this.FileCard(block.spans[0])
      } else if (hasImage(block.spans)) {
        Text() {
          this.InlineSpans(textOnly(block.spans), path)
        }
        .width('100%')
        .fontSize(this.fs(15))
        .fontColor(this.palette.text)
        .lineHeight(this.fs(22))
        .textAlign(TextAlign.Start)
        .copyOption(CopyOptions.LocalDevice)
        .editMenuOptions(this.menuOptions(textOfSpans(textOnly(block.spans))))
        .onTextSelectionChange((start: number, end: number) => { this.onSelectionChange(start, end); })
        ForEach(imageSpans(block.spans), (span: MdSpan, index: number) => {
          this.ImageCard(span, path + ':' + index)
        }, (span: MdSpan, index: number) => path + ':' + index + ':' + span.imageSrc)
      } else {
        Text() {
          this.InlineSpans(block.spans, path)
        }
        .width('100%')
        .fontSize(this.fs(15))
        .fontColor(this.palette.text)
        .lineHeight(this.fs(22))
        .textAlign(TextAlign.Start)
        .copyOption(CopyOptions.LocalDevice)
        .editMenuOptions(this.menuOptions(textOfSpans(textOnly(block.spans))))
        .onTextSelectionChange((start: number, end: number) => { this.onSelectionChange(start, end); })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  Callout(block: MdBlock, path: string) {
    Column({ space: 6 }) {
      Row({ space: 6 }) {
        Text(block.quoteKind === 'WARNING' || block.quoteKind === 'CAUTION' ? '!' : 'i')
          .fontSize(this.fs(11))
          .fontWeight(FontWeight.Bold)
          .fontColor('#FFFFFF')
          .width(18)
          .height(18)
          .textAlign(TextAlign.Center)
          .backgroundColor(this.calloutAccent(block.quoteKind))
          .borderRadius(9)
        Text(block.quoteTitle)
          .fontSize(this.fs(13))
          .fontWeight(FontWeight.Medium)
          .fontColor(this.palette.text)
          .layoutWeight(1)
      }
      .width('100%')
      ForEach(block.children, (child: MdBlock, index: number) => {
        this.Block(child, path + '.' + index)
      }, (child: MdBlock, index: number) => path + '.' + index + ':' + blockSig(child))
    }
    .width('100%')
    .padding(10)
    .backgroundColor(this.palette.card)
    .borderRadius(10)
    .border({ width: 1, color: this.calloutAccent(block.quoteKind) })
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  ListBlock(block: MdBlock, path: string) {
    Column({ space: 4 }) {
      ForEach(block.items, (item: MdItem, index: number) => {
        Row({ space: 6 }) {
          if (item.task === 1) {
            Text('✓')
              .fontSize(this.fs(11))
              .fontColor('#FFFFFF')
              .width(16)
              .height(16)
              .textAlign(TextAlign.Center)
              .backgroundColor(this.palette.primary)
              .borderRadius(4)
              .margin({ top: 3 })
          } else if (item.task === 0) {
            Column()
              .width(16)
              .height(16)
              .borderRadius(4)
              .border({ width: 1.5, color: this.palette.text3 })
              .margin({ top: 3 })
          } else {
            Text(item.marker)
              .fontSize(this.fs(15))
              .fontColor(this.palette.text3)
              .width(22)
              .textAlign(TextAlign.End)
          }
          Column({ space: 4 }) {
            ForEach(item.blocks, (child: MdBlock, childIndex: number) => {
              this.Block(child, path + '.' + index + '.' + childIndex)
            }, (child: MdBlock, childIndex: number) => path + '.' + index + '.' + childIndex + ':' + blockSig(child))
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)
        }
        .width('100%')
        .padding({ left: item.depth * 14 })
        .alignItems(VerticalAlign.Top)
      }, (item: MdItem, index: number) => path + '.' + index + ':' + item.marker + ':' + item.task)
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  CodeBlock(block: MdBlock) {
    Column() {
      Row({ space: 8 }) {
        Text(block.lang.length > 0 ? block.lang.toUpperCase() : 'CODE')
          .fontSize(this.fs(11))
          .fontColor(this.palette.text3)
          .layoutWeight(1)
        Text(t('复制代码块'))
          .fontSize(this.fs(11))
          .fontColor(this.palette.primary)
          .onClick(() => {
            this.copy(block.codeText);
          })
      }
      .width('100%')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .border({ width: { bottom: 1 }, color: this.palette.border })
      Scroll() {
        Column() {
          Text(block.codeText)
            .fontSize(this.fs(12.5))
            .fontFamily('monospace')
            .fontColor(this.palette.text)
            .textAlign(TextAlign.Start)
            .wordBreak(WordBreak.BREAK_ALL)
            .copyOption(CopyOptions.LocalDevice)
            .editMenuOptions(this.menuOptions(block.codeText, false))
            .onTextSelectionChange((start: number, end: number) => { this.onSelectionChange(start, end); })
        }
        // 没有 nowrap，横向滚动的文本必须给一个确定宽度，否则会按视口宽度折行。
        // codeVp 是按基准字号算的，实际渲染字号随 fontScale 放大，宽度也得跟着放大，
        // 不然字一大就按窄框折行，一个字符一行。
        .width(block.codeVp * this.fontScale)
        .alignItems(HorizontalAlign.Start)
        .padding({ left: 10, right: 10, top: 8, bottom: 8 })
      }
      .width('100%')
      .align(Alignment.TopStart)
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Auto)
    }
    .width('100%')
    .backgroundColor(this.palette.inputBg)
    .borderRadius(10)
    .border({ width: 1, color: this.palette.border })
    .clip(true)
  }

  @Builder
  Table(block: MdBlock, path: string) {
    Scroll() {
      Column() {
        ForEach(block.rows, (row: MdRow, rowIndex: number) => {
          Row() {
            ForEach(row.cells, (cell: MdCell, columnIndex: number) => {
              Text() {
                this.InlineSpans(cell.spans, path + '.' + rowIndex + '.' + columnIndex)
              }
              .fontSize(this.fs(13))
              .fontColor(this.palette.text)
              .fontWeight(row.header ? FontWeight.Medium : FontWeight.Normal)
              .width(block.widths[columnIndex])
              .textAlign(cellAlign(cell.align))
              .padding(8)
              .copyOption(CopyOptions.LocalDevice)
              .editMenuOptions(this.menuOptions(textOfSpans(cell.spans)))
              .onTextSelectionChange((start: number, end: number) => { this.onSelectionChange(start, end); })
            }, (cell: MdCell, columnIndex: number) => rowIndex.toString() + '.' + columnIndex)
          }
          .alignItems(VerticalAlign.Top)
          .backgroundColor(row.header ? this.palette.chip : Color.Transparent)
          .border({ width: { bottom: 1 }, color: this.palette.border })
        }, (row: MdRow, rowIndex: number) => rowIndex.toString() + ':' + rowSig(row))
      }
      .alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .align(Alignment.TopStart)
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Auto)
  }

  /** 行内片段 → Span 序列。链接可点，被拦下的 scheme 渲染成不可点的删除线。 */
  @Builder
  InlineSpans(spans: MdSpan[], path: string) {
    ForEach(spans, (span: MdSpan, index: number) => {
      if (span.linkKind === 'external' || span.linkKind === 'file' || span.linkKind === 'session'
        || span.linkKind === 'mailto') {
        Span(span.text)
          .fontColor(this.palette.primary)
          .decoration({ type: TextDecorationType.Underline, color: this.palette.primary })
          .fontWeight(span.bold ? FontWeight.Bold : FontWeight.Normal)
          .fontStyle(span.italic ? FontStyle.Italic : FontStyle.Normal)
          .onClick(() => {
            this.onOpenLink(span);
          })
      } else if (span.linkKind === 'blocked') {
        Span(span.text)
          .fontColor(this.palette.text3)
          .decoration({ type: TextDecorationType.LineThrough, color: this.palette.text3 })
      } else if (span.code) {
        Span(span.text)
          .fontFamily('monospace')
          .fontSize(this.fs(13))
          .fontColor(span.mention ? this.palette.primary : this.palette.text)
          .textBackgroundStyle({ color: this.palette.chip, radius: 4 })
      } else {
        Span(span.text)
          .fontWeight(span.bold ? FontWeight.Bold : FontWeight.Normal)
          .fontStyle(span.italic ? FontStyle.Italic : FontStyle.Normal)
          .decoration(span.strike
            ? { type: TextDecorationType.LineThrough, color: this.palette.text }
            : { type: TextDecorationType.None })
      }
    }, (span: MdSpan, index: number) => path + '.' + index + ':' + spanKind(span) + ':' + span.text.length)
  }

  @Builder
  ImageCard(span: MdSpan, path: string) {
    Column({ space: 4 }) {
      if (isRemoteImage(span.imageSrc) && parseHostImage(span.imageSrc) === undefined) {
        // 远端链接不直接抓：消息正文不可信，抓图会暴露设备 IP。
        Text('[' + (span.imageAlt.length > 0 ? span.imageAlt : t('图片')) + ']')
          .fontSize(this.fs(13))
          .fontStyle(FontStyle.Italic)
          .fontColor(this.palette.text3)
      } else if (this.imageOf(span.imageSrc) !== undefined) {
        Image(this.imageOf(span.imageSrc))
          .width('100%')
          .constraintSize({ maxHeight: 420 })
          .objectFit(ImageFit.Contain)
          .borderRadius(10)
          .border({ width: 1, color: this.palette.border })
          .onClick(() => {
            this.onOpenImage(span.imageSrc);
          })
      } else if (this.imageDeferred(span.imageSrc)) {
        Text('[' + (span.imageAlt.length > 0 ? span.imageAlt : t('图片')) + ']')
          .fontSize(this.fs(13))
          .fontStyle(FontStyle.Italic)
          .fontColor(this.palette.primary)
          .onClick(() => { this.onOpenImage(span.imageSrc); })
      } else {
        Row({ space: 8 }) {
          LoadingProgress()
            .width(16)
            .height(16)
            .color(this.palette.primary)
          Text(t('图片加载中…'))
            .fontSize(this.fs(12))
            .fontColor(this.palette.text3)
        }
        .padding({ top: 6, bottom: 6 })
        .onAppear(() => {
          this.onLoadImage(span.imageSrc);
        })
      }
      if (span.imageAlt.length > 0 && this.imageOf(span.imageSrc) !== undefined) {
        Text(span.imageAlt)
          .fontSize(this.fs(11))
          .fontColor(this.palette.text3)
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  private headingSize(level: number): number {
    return level === 1 ? this.fs(21) : (level === 2 ? this.fs(18) : (level === 3 ? this.fs(16) : this.fs(15)));
  }

  private calloutAccent(kind: string): string {
    if (kind === 'WARNING' || kind === 'CAUTION') {
      return this.palette.danger;
    }
    return this.palette.primary;
  }

  private textOfBlock(block: MdBlock): string {
    return textOfSpans(block.spans);
  }

  private fileCardKind(span: MdSpan): string {
    const target: LocalFileLink | undefined = parseLocalFileLink(span.linkHref);
    return fileKindLabel(target !== undefined ? target.path : span.text);
  }

  @Builder
  FileCard(span: MdSpan) {
    Row({ space: 10 }) {
      Column() {
        Image($r('app.media.ic_file'))
          .width(18)
          .height(18)
          .fillColor(this.palette.primary)
      }
      .width(36)
      .height(36)
      .borderRadius(8)
      .backgroundColor(this.palette.inputBg)
      .justifyContent(FlexAlign.Center)

      Column({ space: 2 }) {
        Text(span.text)
          .fontSize(this.fs(14))
          .fontWeight(FontWeight.Medium)
          .fontColor(this.palette.text)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
        Text(this.fileCardKind(span) + ' · ' + t('点击预览'))
          .fontSize(this.fs(11))
          .fontColor(this.palette.text3)
          .maxLines(1)
          .width('100%')
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)

      Text(t('打开') + ' ›')
        .fontSize(this.fs(12))
        .fontColor(this.palette.primary)
    }
    .width('100%')
    .constraintSize({ maxWidth: 460 })
    .padding({ left: 12, right: 12, top: 10, bottom: 10 })
    .backgroundColor(this.palette.chip)
    .borderRadius(12)
    .border({ width: 1, color: this.palette.border })
    .onClick(() => {
      this.onOpenLink(span);
    })
  }

  private copy(text: string): void {
    const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
    pasteboard.getSystemPasteboard().setData(data).then(() => {
      promptAction.showToast({ message: t('已复制代码') });
    }).catch(() => undefined);
  }
}

function cellAlign(align: number): TextAlign {
  return align === 1 ? TextAlign.Center : (align === 2 ? TextAlign.End : TextAlign.Start);
}

function hasImage(spans: MdSpan[]): boolean {
  for (const span of spans) {
    if (span.imageSrc.length > 0) {
      return true;
    }
  }
  return false;
}

function imageSpans(spans: MdSpan[]): MdSpan[] {
  const out: MdSpan[] = [];
  for (const span of spans) {
    if (span.imageSrc.length > 0) {
      out.push(span);
    }
  }
  return out;
}

function textOnly(spans: MdSpan[]): MdSpan[] {
  const out: MdSpan[] = [];
  for (const span of spans) {
    if (span.imageSrc.length === 0) {
      out.push(span);
    }
  }
  return out;
}

function textOfSpans(spans: MdSpan[]): string {
  let text: string = '';
  for (const span of spans) {
    text += span.imageSrc.length > 0 ? span.imageAlt : span.text;
  }
  return text;
}

function fileKindLabel(name: string): string {
  const dot: number = name.lastIndexOf('.');
  const ext: string = dot >= 0 ? name.substring(dot + 1).toLowerCase() : '';
  if (ext === 'md' || ext === 'markdown') {
    return 'Markdown';
  }
  if (ext === 'txt') {
    return 'Text';
  }
  if (ext === 'json' || ext === 'json5') {
    return 'JSON';
  }
  if (ext === 'log') {
    return 'Log';
  }
  if (ext === 'csv') {
    return 'CSV';
  }
  if (ext === 'html' || ext === 'htm') {
    return 'HTML';
  }
  if (ext === 'pdf') {
    return 'PDF';
  }
  const codeExts: string[] = ['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'cc', 'cpp',
    'h', 'hpp', 'cs', 'css', 'sh', 'bash', 'ps1', 'bat', 'xml', 'sql', 'yml', 'yaml', 'toml', 'ini'];
  if (codeExts.indexOf(ext) >= 0) {
    return 'Code';
  }
  return ext.length > 0 ? ext.toUpperCase() : 'File';
}

/**
 * ForEach 的 key。ArkUI 在同 key 时不会重跑 item 构建，纯下标会在流式输出时
 * 把旧内容冻住，所以把内容摘要也拼进去。
 */
function blockSig(block: MdBlock): string {
  let sig: string = block.kind + ':' + block.level + ':' + spansSig(block.spans)
    + ':' + block.codeText + ':' + block.lang + ':' + block.quoteKind + ':' + block.quoteTitle;
  for (const child of block.children) {
    sig += ':' + blockSig(child);
  }
  for (const item of block.items) {
    sig += ':' + item.marker + ':' + item.task;
    for (const child of item.blocks) {
      sig += ':' + blockSig(child);
    }
  }
  for (const row of block.rows) {
    sig += ':' + rowSig(row);
  }
  return hash(sig);
}

function rowSig(row: MdRow): string {
  let sig: string = row.header ? '1' : '0';
  for (const cell of row.cells) {
    sig += ':' + cell.align + ':' + spansSig(cell.spans);
  }
  return hash(sig);
}

function spansSig(spans: MdSpan[]): string {
  let sig: string = '';
  for (const span of spans) {
    sig += span.text + spanKind(span);
  }
  return sig;
}

function spanKind(span: MdSpan): string {
  return (span.bold ? 'b' : '') + (span.italic ? 'i' : '') + (span.strike ? 's' : '')
    + (span.code ? 'c' : '') + (span.mention ? 'm' : '') + span.linkKind + ':' + span.linkHref + ':' + span.imageSrc + ':' + span.imageAlt;
}

/** FNV-1a 32 位，够做 key 去重。 */
function hash(text: string): string {
  let value: number = 0x811c9dc5;
  for (let i: number = 0; i < text.length; i++) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(36);
}
