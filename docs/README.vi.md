<p align="center">
  <img src="images/hero-en.png" alt="DeepSeek Harness Remote — Kết nối một lần, làm việc ở bất cứ đâu." width="100%">
</p>

<p align="center">
  <a href="../README.md">English</a>
  &nbsp;·&nbsp;
  <a href="README.zh.md">中文</a>
  &nbsp;·&nbsp;
  <a href="README.ja.md">日本語</a>
  &nbsp;·&nbsp;
  <a href="README.pt-BR.md">Português</a>
  &nbsp;·&nbsp;
  <a href="README.ru.md">Русский</a>
  &nbsp;·&nbsp;
  <a href="README.es.md">Español</a>
  &nbsp;·&nbsp;
  <strong>Tiếng Việt</strong>
</p>

<p align="center">
  <a href="README.md"><img src="https://img.shields.io/badge/T%C3%A0i%20li%E1%BB%87u-blue?logo=googledocs&amp;logoColor=white" alt="Tài liệu"></a>
  <a href="https://dsh.r2049.cn/app"><img src="https://img.shields.io/badge/Web-4D6BFE?logo=googlechrome&amp;logoColor=white" alt="Web"></a>
  <a href="https://github.com/liguobao/ds-harness-remote/releases/latest"><img src="https://img.shields.io/badge/Android-3DDC84?logo=android&amp;logoColor=white" alt="Android"></a>
  <a href="https://github.com/liguobao/ds-harness-remote/issues/20"><img src="https://img.shields.io/badge/iOS-000000?logo=apple&amp;logoColor=white" alt="iOS"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/ds-harness-remote"><img src="https://img.shields.io/npm/v/ds-harness-remote?color=CB3837&amp;logo=npm" alt="npm"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
  <a href="../apps/server/README.md"><img src="https://img.shields.io/badge/T%E1%BB%B1%20tri%E1%BB%83n%20khai-Docker-2496ED?logo=docker&amp;logoColor=white" alt="Tự triển khai"></a>
  <a href="https://dshfind.com/en/plugins/liguobao/ds-harness-remote?ref=badge"><img src="https://dshfind.com/api/badge/liguobao/ds-harness-remote?metric=downloads&amp;lang=en" alt="Lượt tải trên dshfind"></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/177732" target="_blank"><img src="https://trendshift.io/api/badge/repositories/177732" alt="liguobao%2Fds-harness-remote | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

## Kết nối một lần, tiếp tục công việc ở bất cứ đâu

Bạn có thể quay lại cùng một phiên DeepSeek Harness từ điện thoại, máy tính khác hoặc trình duyệt.

Harness vẫn chạy trên máy tính làm việc của bạn, giữ nguyên không gian làm việc, công cụ và cấu hình dự án. DS Harness Remote mở thêm một cửa sổ để bạn truy cập môi trường đó.

Với phiên bản DeepSeek Harness Desktop mới nhất, bạn chỉ cần cài gói `ds-harness-remote`.

## Tính năng chính

- Truy cập Harness trên máy của bạn từ trình duyệt, máy tính khác hoặc thiết bị di động. Ngoài DSH, bạn cũng có thể dùng Codex, Cursor và Antigravity.
- Làm việc ngay trong giao diện gốc của DeepSeek Harness Desktop sau khi cài plugin, không cần giao diện trò chuyện riêng cho phiên từ xa.
- Tạo không gian làm việc, cấu hình mô hình và chuyển mô hình ngay trong cuộc trò chuyện như khi dùng trực tiếp trên máy.
- **[Chia sẻ mô hình giữa các thiết bị](model-sharing.md)** — Chia sẻ mô hình một lần trên máy chủ (Host) để sử dụng từ nhiều thiết bị qua kết nối mã hóa đầu cuối. Tác tử và cuộc trò chuyện vẫn ở trên thiết bị của bạn.
- Host chạy Harness không cần IP công cộng hay mở cổng ra Internet. Bạn có thể kết nối từ bất cứ đâu có Internet qua kênh hai chiều được mã hóa đầu cuối.
- Remote ưu tiên kết nối P2P trực tiếp. Nếu không kết nối được, Remote thử các nút TURN trên toàn cầu, sau đó mới dùng các máy chủ Relay dự phòng.
- Từ thanh bên của Harness, bạn có thể duyệt tệp trong không gian làm việc, xem trước ở chế độ chỉ đọc, mở terminal từ xa và xem trước các dịch vụ phát triển cục bộ đã được cấp quyền.
- [Remote Tools](remote-tools.md) được nạp khi cần. Tác tử có thể tìm Host và không gian làm việc, tạo và quản lý phiên Harness, đọc lịch sử, chờ tác vụ hoàn tất, yêu cầu ngắt tác vụ và truyền các tệp được phép.
- Mở không gian làm việc gốc của Codex qua App Server hoặc của Cursor, Google Antigravity, Pi, OpenCode, Claude Code, Harness Agent và các công cụ khác qua tích hợp ACP. Bạn có thể duyệt tệp và dùng terminal từ xa.
- Chọn ứng dụng cho Android, iOS, HarmonyOS, trình duyệt web hoặc dùng trực tiếp trong DSH.
- Nhiều máy khách có thể kết nối đồng thời với cùng một Host chạy Harness. Các lệnh gọi RPC và luồng dữ liệu được tách riêng theo từng kết nối.
- [Ví dụ cấp quyền RPC cho plugin bên thứ ba](../examples/dsh-rpc-demo/README.md) — Một công tắc cho mỗi plugin kiểm soát quyền truy cập cả ba giao diện RPC, Fetch và WebServer.

## Các máy khách được hỗ trợ

| Máy khách | Hình thức | Trạng thái | Ghi chú |
| --- | --- | --- | --- |
| Plugin DSH | Thanh bên Remote | Đã hỗ trợ | Có thể điều khiển thiết bị khác hoặc cho phép thiết bị khác kết nối vào |
| Web | Trang web | Đã hỗ trợ | Mở [https://dsh.r2049.cn](https://dsh.r2049.cn) để dùng giao diện gốc của Harness |
| Android | Ứng dụng gốc | Đã hỗ trợ | Tải APK từ [Releases](https://github.com/liguobao/ds-harness-remote/releases/latest). Xem [hướng dẫn Android](../apps/android/README.md) |
| HarmonyOS | Ứng dụng gốc | Đã hỗ trợ | Tải từ [Releases](https://github.com/liguobao/ds-harness-remote/releases/latest) |
| DSH Go | Ứng dụng của ccch1mneyyy | Đã hỗ trợ | Xem [ccch1mneyyy/dsh-go](https://github.com/ccch1mneyyy/dsh-go) |
| iOS | TestFlight | Đã hỗ trợ | Chưa phát hành công khai. Xem [issue #20](https://github.com/liguobao/ds-harness-remote/issues/20) |
| Linux | Máy chủ đám mây | Đã hỗ trợ | Đăng nhập [trang chính thức](https://dsh.r2049.cn/) để cài đặt bằng một cú nhấp chuột |

Khi nhiều máy khách cùng kết nối với một Host, mỗi kết nối có các lệnh gọi RPC và luồng dữ liệu riêng.

## Cài đặt

### DeepSeek Harness Desktop

Trong DeepSeek Harness Desktop, mở **Extensions / Plugin management**, chọn cài từ **npm** và nhập `ds-harness-remote`. Cài xong, hãy khởi động lại Desktop.

Bạn cũng có thể cài plugin bằng trình khởi chạy chính thức `dsh` với lệnh sau.

`dsh plugin --profile desktop add -w ds-harness-remote`

Từ DSH 0.2.2, nếu cài qua npm, bạn có thể kiểm tra phiên bản và cập nhật bằng một cú nhấp chuột ngay trên trang quản lý plugin. Nếu cập nhật nóng thất bại, DSH sẽ thử khôi phục phiên bản trước. Nếu đã cài từ GitHub hoặc qua liên kết cục bộ, hãy [chuyển sang npm](installation.md#online-updates-in-dsh-plugin-management) trước.

## Ứng dụng khách

DSH Remote là ứng dụng di động mã nguồn mở do nhóm phát triển dự án này duy trì.

### Ứng dụng Android

Tải APK mới nhất từ [GitHub Releases](https://github.com/liguobao/ds-harness-remote/releases/latest) rồi đăng nhập cùng tài khoản để xem danh sách Host của bạn.

### Ứng dụng iOS

- [Đăng ký tham gia thử nghiệm kín](https://github.com/liguobao/ds-harness-remote/issues/20)

## Ứng dụng khách của bên thứ ba

- [ccch1mneyyy/dsh-go](https://github.com/ccch1mneyyy/dsh-go) cho phép bạn chạy DSH ngay trên điện thoại hoặc điều khiển DSH trên máy tính từ xa.

## Bắt đầu nhanh

1. Mở **Remote** trên thanh bên của DeepSeek Harness.
2. Chọn cách đăng nhập, chẳng hạn như Zhihu, GitHub, Google hoặc QQ.
3. Trên thiết bị khác, cài cùng plugin trong DeepSeek Harness rồi lặp lại bước 1 và 2 với cùng tài khoản và cách đăng nhập. Nếu dùng Remote Web, iOS, Android hoặc DSH Go, bạn không cần cài plugin trên máy khách.
4. Chọn một Host đang trực tuyến. Mở không gian làm việc có sẵn hoặc duyệt các thư mục trên Host rồi mở thư mục bạn muốn.

Theo mặc định, ứng dụng sử dụng máy chủ Remote do dự án vận hành tại [https://dsh.r2049.cn](https://dsh.r2049.cn).

Nếu ở ngoài châu Á, bạn cũng có thể dùng [https://ds-harness-remote.com](https://ds-harness-remote.com).

Nếu muốn tự triển khai, bạn có thể dùng [máy chủ tối giản](../apps/server/README.md) trong kho mã này. Máy chủ hỗ trợ điều phối kết nối WebRTC qua LAN, P2P và TURN, đồng thời chuyển tiếp dữ liệu đã mã hóa qua Relay. Bạn cần tự triển khai coturn để dùng TURN. Phiên bản này chưa có đầy đủ tính năng của dịch vụ Remote Web do dự án vận hành.

## Ảnh chụp màn hình

### Trên máy tính

Trên máy tính khác, chọn một Host đang trực tuyến để mở DSH hoặc các không gian làm việc ACP từ bảng điều khiển từ xa. Phiên làm việc chạy ngay trong giao diện gốc của Harness. Phía trên màn hình hiển thị Host hiện tại, chi tiết đường truyền P2P và trạng thái mã hóa đầu cuối.

<p align="center">
  <img src="images/desktop-showcase-en.png" alt="Phiên làm việc từ xa trên máy tính, trạng thái mã hóa đầu cuối qua P2P và bảng chọn tác tử" width="100%">
</p>

Để ngăn máy tính này điều khiển các Host khác, mở danh sách Host trên [trang web](https://dsh.r2049.cn/) rồi bật chế độ “Chỉ nhận kết nối”. Máy tính này sẽ không còn thấy các thiết bị khác trong tài khoản. Bạn vẫn có thể kết nối đến máy tính này từ trình duyệt và các ứng dụng khách khác.

### Android

- Chọn giao diện sáng hoặc tối. Dùng menu bên để chuyển nhanh giữa các Host đang trực tuyến và các không gian làm việc ACP dùng những công cụ khác nhau.
- Trong trung tâm ứng dụng, bạn có thể mở [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot), [SenmuuuuW/dsh-Grind](https://github.com/SenmuuuuW/dsh-Grind) và kiểm tra hạn mức sử dụng.
- Gửi yêu cầu bằng văn bản hoặc hình ảnh, đổi mô hình, điều chỉnh mức suy luận, xem trước tệp trên thẻ, kiểm tra thay đổi trong trình xem Git Diff tích hợp và dùng terminal từ xa.

<p align="center">
  <img src="images/mobile-showcase-en.png" alt="Menu chọn Host và ACP trên Android, giao diện trò chuyện, nhận tệp và xem thay đổi Git" width="100%">
</p>

Trong phần cài đặt trên thiết bị di động, chế độ hội thoại thu gọn áp dụng cho mọi cuộc trò chuyện và mặc định tắt. Thay đổi có hiệu lực vào lần tiếp theo bạn mở cuộc trò chuyện.

## Cách hoạt động

```text
DSH Desktop / Remote Web / Android
  ↔ Kênh đã xác thực và được mã hóa đầu cuối
Plugin Remote trên Host
  ↔ Các tính năng Harness được hỗ trợ hoặc tích hợp Codex tùy chọn
Phiên hoặc không gian làm việc Harness, hoặc dự án Codex
```

Host chạy Harness không cần mở cổng ra Internet. Bạn có thể kết nối từ bất cứ đâu có Internet. ds-harness-remote truyền dữ liệu qua kênh hai chiều được mã hóa đầu cuối.

Máy khách chuyển sang dùng API gốc của Harness trên Host đã chọn. Không gian làm việc, công cụ và quy trình cấp quyền vẫn nằm trên máy đó.

Bạn cũng có thể thay đổi cài đặt Harness và plugin trên Host từ xa. Những mục có thể chỉnh sửa phụ thuộc vào các tùy chọn mà Harness và từng plugin cung cấp qua giao diện cài đặt chính thức.

## Không gian làm việc ACP thử nghiệm

Host khởi chạy các tác tử hỗ trợ ACP trên máy. Yêu cầu, phản hồi dạng luồng và yêu cầu phê duyệt được truyền qua ds-harness-remote. Mỗi tác tử dùng không gian làm việc và phiên riêng. Remote chỉ chuyển đổi dữ liệu sang định dạng phiên DSH, không ghi vào kho lưu trữ của Harness.

Mặc định, mọi tích hợp tác tử đều tắt. Hãy bật riêng từng tác tử cần dùng trong phần cài đặt Remote trên Host.

Các tác tử sau hiện được hỗ trợ.

- **Codex** kết nối qua App Server và dùng chung trình chọn không gian làm việc.
- **Cursor** kết nối qua giao diện ACP của CLI.
- **Antigravity (AGY)** dùng bộ chuyển đổi cho giao diện `stream-json` của CLI.
- **Pi Agent (thử nghiệm)** tìm Pi và `pi-acp` đã cài đặt và cấu hình sau khi bạn bật tích hợp. Các công cụ chạy với quyền của người dùng trên Host và mặc định không yêu cầu xác nhận riêng cho từng công cụ.
- **OpenCode** kết nối qua `opencode acp`, hỗ trợ không gian làm việc và lịch sử. Để lưu trữ phiên, bạn cần phiên bản có API xác thực. Hiện chưa thể khôi phục phiên đã lưu trữ.
- **Claude** dùng `claude-agent-acp` đã được cấp quyền trên máy. Khi bật, bạn có thể gửi văn bản và phê duyệt thao tác. Hiện chưa hỗ trợ hình ảnh.
- **Hermes** kết nối qua `hermes acp`. Khi bật, bạn có thể gửi văn bản và hình ảnh, nhận phản hồi dạng luồng, phê duyệt thao tác và chọn mô hình.
- **Kimi** kết nối qua `kimi acp`. Khi bật, bạn có thể gửi văn bản và hình ảnh, nhận phản hồi dạng luồng, phê duyệt thao tác, chọn mô hình, mức suy luận và chế độ.
- **Copilot** kết nối qua `copilot --acp`. Khi bật, bạn có thể gửi văn bản, nhận phản hồi dạng luồng, phê duyệt từng thao tác, chọn mô hình, mức suy luận và chế độ. Autopilot bị vô hiệu hóa.

Claude, Hermes, Kimi và Copilot cho phép truy cập trực tiếp Files và Terminal, tuân theo giới hạn đường dẫn của không gian làm việc và cài đặt quyền terminal trên Host.

Xem [hướng dẫn tích hợp không gian làm việc của tác tử](acp-remote.md) để biết cách cấu hình và phát triển bộ chuyển đổi.

Trên Desktop và Android, danh sách mô hình của Cursor, Claude, Hermes, Kimi, Copilot, Pi, OpenCode và AGY lấy từ danh mục thực tế trên Host do giao diện ACP của từng tác tử cung cấp.

Các mức suy luận có thể chọn tùy thuộc vào từng tác tử. Cursor chạy mỗi phiên trong một tiến trình riêng, nên việc đổi mô hình không ảnh hưởng đến các phiên khác.

## Mã hóa đầu cuối

Máy khách mã hóa dữ liệu Harness bằng `Noise_IK_25519_ChaChaPoly_SHA256`. Chỉ Host đã chọn mới có thể giải mã.

Để kết nối, hệ thống phải xác nhận hai thiết bị thuộc cùng tài khoản và kiểm tra khóa định danh của thiết bị có khớp với khóa đã ghim cục bộ hay không.

Máy chủ điều phối kết nối và thấy các siêu dữ liệu mạng cần thiết. Máy chủ không thể đọc tin nhắn, yêu cầu, kết quả công cụ, đường dẫn không gian làm việc hay nội dung tệp từ xa.

Xem [Mã hóa đầu cuối](end-to-end-encryption.md) để tìm hiểu về quá trình bắt tay, vòng đời của khóa, siêu dữ liệu có thể quan sát, cơ chế chống phát lại và giới hạn bảo mật.

## Mạng và truyền dữ liệu

Host chủ động kết nối đến máy chủ. Khi tải tệp lên qua LAN hoặc truy cập DSH Web trong mạng nội bộ, Host có thể tạm thời lắng nghe trên các địa chỉ cục bộ được phép. Bạn không cần cấu hình chuyển tiếp cổng trên bộ định tuyến.

Remote chọn đường truyền theo thứ tự `LAN -> P2P -> TURN -> Relay`.

Nếu WebRTC không khả dụng hoặc kết nối thất bại, Remote chuyển sang kênh mã hóa qua WebSocket Relay.

Mọi đường truyền đều mang cùng dữ liệu đã mã hóa bằng Noise và áp dụng cùng quy tắc xác minh danh tính của Host và máy khách.

Xem [Mạng và truyền dữ liệu](network.md) để tìm hiểu về cấu trúc mạng, kênh điều khiển và kênh dữ liệu, NAT, cơ chế chuyển sang đường truyền dự phòng, kết nối lại và tình trạng kiểm thử.

## Giới hạn bảo mật

- Với LAN và P2P, chỉ các thông điệp điều phối kết nối đi qua máy chủ. TURN dùng máy chủ mã nguồn mở coturn, còn Relay chuyển tiếp dữ liệu qua WebSocket.
- Toàn bộ lưu lượng của phiên được mã hóa đầu cuối. Máy chủ chỉ chuyển tiếp bản mã, không lưu nội dung phiên ở dạng rõ hay khóa riêng của thiết bị.
- Các thiết bị cùng tài khoản không cần xác nhận thêm khi kết nối. Xem [Độ tin cậy và quyền của thiết bị](end-to-end-encryption.md#2-设备身份与信任).
- [Remote Tools](remote-tools.md) bổ sung các công cụ tùy chọn `remote_*` vào phiên. Các công cụ này mặc định được bật và có thể quản lý trong phần cài đặt nâng cao của Remote.
- Terminal tương tác chịu sự kiểm soát của tùy chọn `terminal.enabled` trên Host (mặc định bật). Terminal chạy với quyền của người dùng trên Host, độc lập với quy trình phê duyệt của tác tử.
- Remote không cung cấp RPC để gọi công cụ tùy ý hay quyền điều khiển toàn bộ màn hình máy tính từ xa.
- Trình chọn không gian làm việc chỉ liệt kê thư mục và trả về một số siêu dữ liệu thư mục ở chế độ chỉ đọc.
- Khi xem trước tệp từ xa, bạn không thể ghi, xóa, tải lên, thực thi tệp hoặc mở tệp bằng ứng dụng bên ngoài trên Host.
- Hình ảnh Markdown trong tin nhắn tuân theo cùng giới hạn về đường dẫn trong không gian làm việc của phiên và liên kết tượng trưng như `workspaceFiles/*`. Bạn không thể xem trước từ xa hình ảnh nằm ngoài không gian làm việc của phiên hoặc được truy cập qua liên kết tượng trưng. Hãy lưu biểu đồ và hình ảnh trong không gian làm việc của phiên hoặc xem trực tiếp trên Host.
- Codex Remote và Agent ACP là các tính năng tùy chọn có thể tắt. Chúng tuân theo cùng quy tắc mã hóa và phân quyền trên Host như các tính năng Remote khác.
- Khi bạn xóa một thiết bị, thông tin xác thực và tư cách thành viên của thiết bị trong tài khoản mất hiệu lực. Các kết nối Remote hiện có của thiết bị cũng bị ngắt.

## Câu hỏi thường gặp

**Tôi có cần IP công cộng hoặc chuyển tiếp cổng không?**

Không. Host chủ động kết nối tới máy chủ nên không cần mở cổng ra Internet.

**Máy chủ có đọc được nội dung phiên của tôi không?**

Không. Máy chủ chỉ chuyển tiếp bản mã và thấy siêu dữ liệu điều khiển cần thiết để cấp quyền, theo dõi trạng thái trực tuyến, chọn đường truyền và giới hạn tần suất yêu cầu. Ví dụ gồm tài khoản sở hữu thiết bị, trạng thái trực tuyến, thời điểm kết nối và `connectionId`. Máy chủ không đọc được yêu cầu, nội dung cuộc trò chuyện, đầu vào và đầu ra của công cụ, đường dẫn không gian làm việc hay nội dung xem trước của tệp.

**Thiết bị nào có thể làm Host?**

Bạn có thể dùng Harness trên Windows, macOS, Linux hoặc ngay cả DSH Go làm Host sau khi cài plugin Remote và đăng nhập.

**Bao nhiêu thiết bị có thể kết nối cùng lúc với một Host?**

Hiện chưa có giới hạn. Các lệnh gọi RPC và luồng dữ liệu của từng kết nối được tách riêng.

**Những phiên bản Harness nào được hỗ trợ?**

Phiên bản tham chiếu hiện tại là `dsh-v0.2.3-alpha.4`. Các phiên bản `dsh-v0.2.1-rc.5` và `0.2.0` rc.2 / rc.1 vẫn tương thích khi dùng cùng cơ chế truyền tải chính thức. Xem [hướng dẫn về khả năng tương thích](compatibility.md).

Plugin trên Host, máy khách Remote đi kèm và ứng dụng Android đã ngừng hỗ trợ ApiProxy của Harness `0.1.1-rc.2`. Hãy dùng Host có cơ chế truyền tải Typert Remote chính thức.

Nếu Host cũ chỉ cung cấp ApiProxy hoặc không hỗ trợ truy vấn các tính năng hiện có, Remote sẽ từ chối kết nối và không chuyển về giao thức cũ.

Codex và ACP giữ các kênh dữ liệu độc lập. Desktop dùng Typert để biểu diễn các phiên trong bộ nhớ.

**Tại sao cần quyền root khi cài trên Linux?**

Tập lệnh cài đặt cần cấu hình dịch vụ hệ thống bằng systemd. Vì vậy, Host, các công cụ của tác tử và terminal từ xa đều chạy với quyền root. Chỉ cấp quyền truy cập cho tài khoản đáng tin cậy.

**Tôi có thể cài trực tiếp trên iOS không?**

Ứng dụng hiện chỉ được thử nghiệm kín qua TestFlight và chưa phát hành công khai. Xem [issue #20](https://github.com/liguobao/ds-harness-remote/issues/20).

**Remote khác gì so với frp, đường hầm mạng hoặc phần mềm điều khiển máy tính từ xa?**

Khi chuyển tiếp cổng qua máy chủ TCP, toàn bộ lưu lượng đi qua máy chủ và bị giới hạn bởi băng thông của máy chủ đó.

Remote lần lượt thử bốn phương thức kết nối để ưu tiên đường truyền P2P trực tiếp ngay cả trong môi trường mạng phức tạp.

Phần mềm điều khiển máy tính từ xa phải ghi lại toàn bộ màn hình và hiển thị lại trên máy khách. Việc này tiêu tốn tài nguyên xử lý lẫn băng thông tải lên và tải xuống.

Remote chỉ mã hóa và truyền những thông điệp mà giao diện phiên gốc của Harness cần. Remote không cung cấp RPC để gọi công cụ tùy ý hay quyền điều khiển màn hình. Việc phân quyền và phê duyệt vẫn diễn ra trên Host.

Tùy nhu cầu, bạn cũng có thể cân nhắc Tailscale, CF TURN hoặc UU Remote.

## Plugin nên dùng cùng Remote

### Intelligent UI

[Intelligent UI](https://github.com/dreamfarer-space/deepseek-harness-intelligent-ui) cho phép mô hình trả lời bằng thẻ, bảng, biểu đồ và biểu mẫu.
Ứng dụng Android hiển thị trực tiếp các nội dung này. Trong **Plugins → Remote ready**, bạn có thể bật, tắt plugin và thay đổi cài đặt theo thời gian thực.

### [Fei2411/DS-Bot](https://github.com/Fei2411/DS-Bot)

DS Bot là plugin biến DeepSeek Harness (DSH) thành bot. Bạn có thể tạo bot của riêng mình để trò chuyện và làm việc cùng.

### [AkaraChen/Agent Share](https://github.com/AkaraChen/agent-share)

Từ không gian làm việc DSH trên máy của mình, bạn có thể dùng Codex, DSH, Claude Code và các tác tử khác đang chạy trên một máy tính khác, kể cả máy của bạn bè.

## Tài liệu

- [Hướng dẫn về plugin](../packages/plugin/README.md)
- [Hướng dẫn cài đặt](installation.md)
- [Chi tiết kỹ thuật về Codex Remote](codex-remote.md)
- [Chi tiết kỹ thuật về ACP Remote và bộ chuyển đổi tác tử](acp-remote.md)
- [Mục lục tài liệu](README.md)
- [Hướng dẫn đóng góp](../.github/CONTRIBUTING.md) ([中文](CONTRIBUTING.zh.md))
- [Mã hóa đầu cuối](end-to-end-encryption.md)
- [Mạng và truyền dữ liệu](network.md)
- [Giao thức Remote](protocol.md)
- [Tiến độ và lộ trình phát triển](TODO.md)
- [Nhật ký thay đổi](CHANGELOG.md)
- [Quyền riêng tư](PRIVACY.md)
- [Hướng dẫn Android](../apps/android/README.md)

## Dự án và cộng đồng liên quan

- [DSH Go](https://github.com/ccch1mneyyy/dsh-go) — Mang DeepSeek Harness theo bên mình. Chạy trực tiếp trên điện thoại hoặc điều khiển máy tính từ xa. Đã tích hợp Remote.
- [Agent Share](https://github.com/AkaraChen/agent-share) — Dùng Claude Code hoặc Codex trên máy tính khác từ không gian làm việc DSH cục bộ.
- [DSH Grind](https://github.com/SenmuuuuW/dsh-Grind) — Plugin lớp học AI cho DeepSeek Harness. Bạn có thể tải giáo trình lên, theo dõi bài giảng trên bảng trắng và làm bài tập ngay trong giờ học.
- [akazwz/hostc](https://github.com/akazwz/hostc) — Chỉ với một lệnh, bạn có thể tạo URL HTTPS công cộng cho máy chủ phát triển, hỗ trợ WebSocket và tải lại nóng. Dịch vụ chạy trên Cloudflare Workers, miễn phí và không cần tài khoản.
- [Cộng đồng LINUX DO](https://linux.do/)

## Lịch sử lượt gắn sao trên GitHub

<a href="https://www.star-history.com/?repos=liguobao%2Fds-harness-remote&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&legend=top-left" />
   <img alt="Biểu đồ lượt gắn sao" src="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&legend=top-left" />
 </picture>
</a>

## Người đóng góp

Cộng đồng mã nguồn mở cùng phát triển và duy trì `ds-harness-remote`. Mỗi người dùng, người kiểm thử, người sửa tài liệu hay chia sẻ ý tưởng đều góp phần định hình dự án.

Dù có kinh nghiệm kỹ thuật hay không, bạn đều có thể tham gia.

- **Mở issue.** Nếu phát hiện lỗi, có ý tưởng về tính năng mới hoặc muốn cải thiện trải nghiệm sử dụng, hãy mở issue để cùng thảo luận.
- **Tài liệu và bản dịch.** Cải thiện hướng dẫn, chỉnh sửa cách diễn đạt hoặc giúp đồng bộ các bản dịch.
- **Kiểm thử trên nhiều thiết bị.** Dùng thử Desktop, Web hoặc Android trong môi trường thực tế của bạn và chia sẻ kết quả.
- **Lập trình và đánh giá mã.** Nhận một việc trong danh sách, sửa lỗi, phát triển tính năng mới hoặc giúp đánh giá pull request của cộng đồng.

Trước khi bắt đầu, hãy đọc [hướng dẫn đóng góp](../.github/CONTRIBUTING.md) ([中文](CONTRIBUTING.zh.md)) để biết cách thiết lập môi trường phát triển, chạy các lệnh kiểm tra và gửi pull request.

<p align="center">
  <a href="https://github.com/liguobao/ds-harness-remote/graphs/contributors">
    <img src="https://contrib.rocks/image?repo=liguobao/ds-harness-remote&max=100" alt="Những người đóng góp cho dự án" />
  </a>
</p>

<p align="center">
  <em>Cảm ơn tất cả những ai đã giúp dự án ngày càng tốt hơn!</em>
</p>

## Khắc phục sự cố kết nối

**Android.** Sau khi tái hiện sự cố, mở **Settings → Diagnostics → Export connection log** rồi chọn thư mục để lưu tệp `.txt`. Nhật ký giữ tối đa 500 mục chẩn đoán kết nối gần nhất kể từ khi ứng dụng khởi chạy. Nhật ký được xóa khi khởi động lại ứng dụng và không chứa thông tin xác thực hay nội dung phiên.

**Host.** Bật nhật ký gỡ lỗi trong **Plugins → Remote settings**. Cài đặt có hiệu lực ngay và được lưu lại. Sau khi kiểm tra xong, hãy tắt chế độ này để trở về mức `info`. Trên Desktop, tìm các dòng có tiền tố `[ds-harness-remote]` trong `desktop.log`. Nếu cấu hình thủ công, đặt `logLevel: debug`.

## Thông tin dự án và nhãn hiệu

Đây là dự án độc lập của cộng đồng, không phải sản phẩm chính thức của DeepSeek. Tên DeepSeek, các tên liên quan và nhãn hiệu thuộc về chủ sở hữu tương ứng.

## Giấy phép

[MIT](../packages/plugin/LICENSE)
