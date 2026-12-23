import { t } from '../services/I18n';
import { lightPalette, Palette } from '../services/Theme';

@Component
export struct ConnectionScreen {
  @Prop palette: Palette = lightPalette();
  @Prop deviceName: string = '';
  @Prop phase: number = 0;
  @Prop detail: string = '';
  @Prop elapsed: number = 0;
  @Prop embedded: boolean = false;
  @Prop error: string = '';
  @Prop admissionMode: string = '';
  @Prop admissionCanRemember: boolean = false;
  @Prop admissionTokenRejected: boolean = false;
  @State admissionPasswordInput: string = '';
  @State admissionRemember: boolean = false;
  onCancel: () => void = () => {};
  onAdmissionChoose: (method: string) => void = () => {};
  onAdmissionPassword: (password: string, remember: boolean) => void = () => {};

  private chooseAdmission(method: string): void {
    if (method === 'password') {
      this.admissionPasswordInput = '';
      this.admissionRemember = false;
    }
    this.onAdmissionChoose(method);
  }

  private submitAdmissionPassword(): void {
    const password: string = this.admissionPasswordInput;
    const remember: boolean = this.admissionRemember && this.admissionCanRemember;
    this.admissionPasswordInput = '';
    this.admissionRemember = false;
    this.onAdmissionPassword(password, remember);
  }

  @Builder
  Stage(index: number, label: string) {
    Row({ space: 12 }) {
      if (this.phase === index) {
        LoadingProgress().width(24).height(24).color(this.palette.primary)
      } else if (this.phase > index) {
        Image($r('app.media.ic_check'))
          .width(18)
          .height(18)
          .fillColor(this.palette.success)
          .margin({ left: 3, right: 3 })
      } else {
        Text('·')
          .fontSize(17)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.phase > index ? this.palette.success : this.palette.text2)
          .width(24)
          .height(24)
          .textAlign(TextAlign.Center)
      }
      Text(label)
        .layoutWeight(1)
        .fontSize(15)
        .fontWeight(this.phase === index ? FontWeight.Medium : FontWeight.Normal)
        .fontColor(this.phase === index ? this.palette.text : this.palette.text2)
    }
    .width('100%')
    .height(52)
    .padding({ left: 16, right: 16 })
  }

  build() {
    Scroll() {
      Column({ space: 16 }) {
        Stack({ alignContent: Alignment.Center }) {
          Image($r('app.media.ic_host'))
            .width(78)
            .height(66)
            .fillColor(this.palette.text)
          Image($r('app.media.ic_fish'))
            .width(27)
            .aspectRatio(23.16 / 17.04)
            .fillColor(this.palette.primary)
            .margin({ bottom: 9 })
        }
        .width(104)
        .height(104)
        .borderRadius(30)
        .backgroundColor(this.palette.primarySoft)
        Text(t('正在建立安全连接…'))
          .fontSize(14)
          .fontColor(this.palette.text2)
        if (this.deviceName.length > 0) {
          Text(this.deviceName)
            .fontSize(26)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.palette.text)
            .textAlign(TextAlign.Center)
            .maxLines(2)
        }
        Column() {
          this.Stage(0, t('验证主机'))
          this.Stage(1, t('建立加密通道'))
          this.Stage(2, t('准备连接'))
          this.Stage(3, t('订阅会话'))
        }
        .width('100%')
        .borderRadius(22)
        .backgroundColor(this.palette.card)
        Text(this.detail + (this.elapsed > 0 ? ' · ' + this.elapsed + 's' : ''))
          .fontSize(13)
          .fontColor(this.palette.text2)
          .textAlign(TextAlign.Center)
        if (this.admissionMode === 'choose') {
          Column({ space: 10 }) {
            Text(t('主机要求连接验证，请选择验证方式'))
              .fontSize(16)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.palette.text)
              .textAlign(TextAlign.Center)
            if (this.admissionTokenRejected) {
              Text(t('之前记住的连接凭据已失效，请重新验证。'))
                .fontSize(13)
                .fontColor(this.palette.text2)
                .textAlign(TextAlign.Center)
            }
            Button(t('使用密码验证'), { type: ButtonType.Capsule })
              .height(44)
              .width('100%')
              .fontColor('#FFFFFF')
              .backgroundColor(this.palette.primary)
              .onClick(() => { this.chooseAdmission('password'); })
            Button(t('请求主机批准'), { type: ButtonType.Capsule })
              .height(44)
              .width('100%')
              .fontColor(this.palette.text)
              .backgroundColor(this.palette.chip)
              .onClick(() => { this.chooseAdmission('approval'); })
            Text(t('批准仅对本次连接有效，不会生成可重复使用的凭据。'))
              .fontSize(12)
              .fontColor(this.palette.text2)
              .textAlign(TextAlign.Center)
          }
          .width('100%')
          .padding(16)
          .borderRadius(18)
          .backgroundColor(this.palette.card)
        }
        if (this.admissionMode === 'password') {
          Column({ space: 10 }) {
            Text(this.admissionTokenRejected ? t('之前的记住凭据已失效，请输入主机访问密码')
              : t('请输入主机访问密码'))
              .fontSize(15)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.palette.text)
              .textAlign(TextAlign.Center)
            TextInput({ text: this.admissionPasswordInput, placeholder: t('主机访问密码') })
              .type(InputType.Password)
              .height(48)
              .width('100%')
              .backgroundColor(this.palette.chip)
              .fontColor(this.palette.text)
              .placeholderColor(this.palette.text3)
              .caretColor(this.palette.primary)
              .borderRadius(14)
              .padding({ left: 14, right: 14 })
              .onChange((value: string) => { this.admissionPasswordInput = value; })
              .onSubmit(() => {
                if (this.admissionPasswordInput.length > 0) this.submitAdmissionPassword();
              })
            if (this.admissionCanRemember) {
              Row({ space: 10 }) {
                Text(t('记住此主机（使用系统安全存储）'))
                  .fontSize(13)
                  .fontColor(this.palette.text2)
                  .layoutWeight(1)
                Toggle({ type: ToggleType.Switch, isOn: this.admissionRemember })
                  .selectedColor(this.palette.primary)
                  .accessibilityText(t('记住此主机（使用系统安全存储）'))
                  .onChange((value: boolean) => { this.admissionRemember = value; })
              }
              .width('100%')
              .constraintSize({ minHeight: 40 })
            }
            Button(t('验证并连接'), { type: ButtonType.Capsule })
              .height(44)
              .width('100%')
              .fontColor('#FFFFFF')
              .backgroundColor(this.palette.primary)
              .opacity(this.admissionPasswordInput.length > 0 ? 1 : 0.45)
              .enabled(this.admissionPasswordInput.length > 0)
              .onClick(() => { this.submitAdmissionPassword(); })
          }
          .width('100%')
          .padding(16)
          .borderRadius(18)
          .backgroundColor(this.palette.card)
        }
        if (this.admissionMode === 'approval-pending') {
          Column({ space: 10 }) {
            Row({ space: 8 }) {
              LoadingProgress().width(22).height(22).color(this.palette.primary)
              Text(t('等待主机本地批准…'))
                .fontSize(16)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.palette.text)
            }
            Text(t('请在主机上确认本次连接；批准只对本次连接有效。'))
              .fontSize(13)
              .fontColor(this.palette.text2)
              .textAlign(TextAlign.Center)
          }
          .width('100%')
          .padding(16)
          .borderRadius(18)
          .backgroundColor(this.palette.card)
        }
        if (this.admissionMode === 'verifying-password') {
          Row({ space: 8 }) {
            LoadingProgress().width(22).height(22).color(this.palette.primary)
            Text(t('正在验证主机访问密码…'))
              .fontSize(15)
              .fontColor(this.palette.text)
          }
          .padding(16)
          .borderRadius(18)
          .backgroundColor(this.palette.card)
        }
        if (this.error.length > 0) {
          Text(this.error)
            .fontSize(13)
            .fontColor(this.palette.danger)
            .textAlign(TextAlign.Center)
        }
        Button(t('取消'), { type: ButtonType.Capsule })
          .height(44)
          .padding({ left: 24, right: 24 })
          .fontColor(this.palette.text)
          .backgroundColor(this.palette.chip)
          .onClick(this.onCancel)
      }
      .width('100%')
      .constraintSize({ maxWidth: 520 })
      .padding({ left: 0, right: 0, top: this.embedded ? 6 : 36, bottom: 12 })
    }
    .width('100%')
    .constraintSize({ maxHeight: this.embedded ? 490 : '100%' })
    .scrollBar(BarState.Off)
    .align(Alignment.Top)
  }
}
