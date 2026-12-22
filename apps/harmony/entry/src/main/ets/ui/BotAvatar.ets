import { botAvatarBody, botAvatarStyle, BotAvatarStyle } from '../services/BotAvatar';
import { eyePath, scalePath } from '../util/BotAvatarGeometry';
import { lightPalette, Palette } from '../services/Theme';

/**
 * 画一个 Bot 头像。
 *
 * 角色矢量是 100×100 视图坐标，用 Shape 的 viewPort 原样绘制再缩放，
 * 路径数据一个字都不用改——与 Android 同源，所以两边长得一样。
 * 眼睛用底色填充，等价于 Android 的蒙版挖空（ArkUI 没有 SVG 蒙版）。
 *
 * 角色路径与配色来自 DeepSeek-Bot v0.2.0–v0.4.1（Apache-2.0，见 rawfile/bot/LICENSE）。
 */
@Component
export struct BotAvatar {
  /** bot 名册 id：形状与配色都由它确定性推导。 */
  @Prop botId: string = '';
  /** bot 自带外观配置，为空则按 id 哈希。 */
  @Prop avatarShape: string = '';
  @Prop avatarColor: string = '';
  @Prop avatarSize: number = 40;
  @Prop palette: Palette = lightPalette();
  /** 深色模式下同一配色取更亮的一档，与 Android 一致。 */
  @Prop dark: boolean = false;
  /** 眼睛要「挖」成的颜色，通常是头像所在卡片的背景。 */
  @Prop backdrop: string = '#FFFFFF';

  private look(): BotAvatarStyle {
    return botAvatarStyle(this.botId, this.avatarShape, this.avatarColor, this.dark, this.backdrop);
  }

  /** 100 单位视图 → 目标尺寸的比例。 */
  private unitScale(): number {
    return this.avatarSize / 100;
  }

  build() {
    Stack() {
      // Path 的 commands 用绝对 vp 坐标、没有 viewBox，所以这里把 100×100 的
      // 角色路径按 k 缩放到目标尺寸后再画（Shape 的 viewPort 对嵌套 Path 不生效）。
      Path()
        .width(this.avatarSize)
        .height(this.avatarSize)
        .commands(scalePath(botAvatarBody(this.look().shape), this.unitScale()))
        .fill(this.look().fill)
      if (this.look().shade.length > 0) {
        Path()
          .width(this.avatarSize)
          .height(this.avatarSize)
          .commands(scalePath(this.look().shade, this.unitScale()))
          .fill('#000000')
          .opacity(0.14)
      }
      if (this.look().light.length > 0) {
        Path()
          .width(this.avatarSize)
          .height(this.avatarSize)
          .commands(scalePath(this.look().light, this.unitScale()))
          .fill('#FFFFFF')
          .opacity(0.16)
      }
      // 眼睛：用底色覆盖，模拟 Android 的蒙版挖空
      ForEach(this.look().eyes, (eye: number[], index: number) => {
        Path()
          .width(this.avatarSize)
          .height(this.avatarSize)
          .commands(scalePath(eyePath(eye), this.unitScale()))
          .fill(this.look().eyeColor)
      }, (eye: number[], index: number) => index.toString() + ':' + eye.join(',') + ':' + this.avatarSize)
    }
    .width(this.avatarSize)
    .height(this.avatarSize)
    .borderRadius(this.avatarSize * 0.28)
    .clip(true)
  }
}
