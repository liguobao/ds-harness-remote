import { parseWorkspaceMode, pluginIdFromWorkspaceMode } from '../net/PluginCatalog';
import { t } from '../services/I18n';
import { lightPalette, Palette } from '../services/Theme';

/** 顶部选项卡：独立组件让 @Prop selected 的更新能刷新样式（@Builder 值传参不会随状态刷新）。 */
@Component
struct WorkspaceTab {
  @Prop palette: Palette = lightPalette();
  @Prop icon: Resource = $r('app.media.ic_agents_tab');
  @Prop label: string = '';
  @Prop selected: boolean = false;
  action: () => void = () => {};

  build() {
    Column() {
      Row({ space: 6 }) {
        Image(this.icon)
          .width(18)
          .height(18)
          .fillColor(this.selected ? this.palette.text : this.palette.text2)
        Text(this.label)
          .fontSize(17)
          .fontWeight(this.selected ? FontWeight.Bold : FontWeight.Medium)
          .fontColor(this.selected ? this.palette.text : this.palette.text2)
      }
      .layoutWeight(1)
      .justifyContent(FlexAlign.Center)
      Column()
        .width(44)
        .height(2.5)
        .borderRadius(2)
        .backgroundColor(this.selected ? this.palette.primary : Color.Transparent)
    }
    .layoutWeight(1)
    .height(48)
    .accessibilityText(this.label)
    .onClick(this.action)
  }
}

// Compact host drawer controls use the same geometry as app-core HostSessionsDrawer.
@Component
export struct WorkspaceToolbar {
  @Prop palette: Palette = lightPalette();
  @Prop connected: boolean = false;
  /** Legacy boolean kept for backward compatibility; superseded by `workspaceMode`. */
  @Prop botMode: boolean = false;
  /** Unified workspace mode: `'agent' | 'plugin:ds-bot' | 'plugin:grind'`. */
  @Prop workspaceMode: string = '';
  @Prop platformLabel: string = 'DeepSeek';
  @Prop searchOpen: boolean = false;
  onAgents: () => void = () => {};
  onBots: () => void = () => {};
  onSelectMode: ((mode: string) => void) | undefined = undefined;
  onSearch: () => void = () => {};
  onOptions: () => void = () => {};
  onCreate: () => void = () => {};
  /** 直接新建会话（先选工作区），不用先点进某个会话。 */
  onNewSession: () => void = () => {};

  private effectiveMode(): string {
    if (this.workspaceMode.length > 0) {
      return parseWorkspaceMode(this.workspaceMode);
    }
    return this.botMode ? 'plugin:ds-bot' : 'agent';
  }

  private selectMode(mode: string): void {
    if (this.onSelectMode !== undefined) {
      this.onSelectMode(mode);
      return;
    }
    if (mode === 'agent') {
      this.onAgents();
    } else {
      this.onBots();
    }
  }

  @Builder
  Action(icon: Resource, label: string, active: boolean, action: () => void) {
    Button({ type: ButtonType.Circle }) {
      Image(icon).width(17).height(17).fillColor(active ? this.palette.text : this.palette.text2)
    }
    .width(34).height(34).padding(0)
    .backgroundColor(Color.Transparent)
    .accessibilityText(label)
    .onClick(action)
  }

  @Builder
  PluginPill(id: string, label: string, active: boolean) {
    Button(label)
      .height(30)
      .fontSize(13)
      .fontWeight(active ? FontWeight.Bold : FontWeight.Medium)
      .fontColor(active ? this.palette.primary : this.palette.text2)
      .backgroundColor(active ? this.palette.chip : Color.Transparent)
      .border({ width: 1, color: active ? this.palette.primary : this.palette.border })
      .borderRadius(15)
      .padding({ left: 12, right: 12 })
      .onClick(() => {
        this.selectMode('plugin:' + id);
      })
  }

  build() {
    Column() {
      Row() {
        WorkspaceTab({
          palette: this.palette,
          icon: $r('app.media.ic_agents_tab'),
          label: t('智能体'),
          selected: this.effectiveMode() === 'agent',
          action: () => { this.selectMode('agent'); }
        })
        WorkspaceTab({
          palette: this.palette,
          icon: $r('app.media.ic_bots_tab'),
          label: t('第三方插件'),
          selected: this.effectiveMode() !== 'agent',
          action: () => {
            const currentPlugin: string = pluginIdFromWorkspaceMode(this.effectiveMode());
            this.selectMode(currentPlugin.length > 0 ? 'plugin:' + currentPlugin : 'plugin:ds-bot');
          }
        })
      }
      // Match the Android drawer tabs: both choices share the full available
      // width so the active indicator stays centered on narrow phones.
      .width('100%')
      .height(42)
      .margin({ left: 16, right: 16, bottom: 8 })
      .border({ width: { bottom: 0.5 }, color: this.palette.border })
      if (this.effectiveMode() !== 'agent') {
        Row({ space: 8 }) {
          this.PluginPill('ds-bot', 'DS-Bot', pluginIdFromWorkspaceMode(this.effectiveMode()) === 'ds-bot')
          this.PluginPill('grind', 'Grind', pluginIdFromWorkspaceMode(this.effectiveMode()) === 'grind')
        }
        .width('100%')
        .padding({ left: 20, right: 16, top: 4, bottom: 8 })
      } else {
        Row({ space: 8 }) {
          Text(t('工作区'))
            .fontSize(18)
            .fontColor(this.palette.text2)
          Row({ space: 3 }) {
            Text(this.platformLabel).fontSize(17).fontWeight(FontWeight.Bold).fontColor(this.palette.text)
            Image($r('app.media.ic_chevron_down'))
              .width(16)
              .height(16)
              .fillColor(this.palette.text2)
          }
          .height(40).padding({ left: 14, right: 12 })
          .borderRadius(20).backgroundColor(this.palette.chip)
          Blank()
          if (this.connected) {
            this.Action($r('app.media.ic_plus'), t('新建会话'), false, this.onNewSession)
            this.Action($r('app.media.ic_search_sessions'), t('搜索'), this.searchOpen, this.onSearch)
            this.Action($r('app.media.ic_workspace_options'), t('视图选项'), false, this.onOptions)
            this.Action($r('app.media.ic_workspace_add'), t('新建工作区'), false, this.onCreate)
          }
        }
        .width('100%')
        .padding({ left: 20, right: 12, top: 12, bottom: 4 })
      }
    }
    .width('100%')
  }
}
