# Kế hoạch: tách app riêng cho quản lý và đăng bài đa kênh

Trạng thái: **bản nháp kế hoạch, chưa làm** (04/12/2026). Nguồn gốc: nhu cầu của khách cần đăng bài hằng ngày cho
nhân viên, xem `memory/posting-assistant-client`.

## 1. Mục tiêu

Một app desktop riêng (macOS/Windows), **chỉ** làm quản lý và đăng bài đa kênh:

- kết nối tài khoản Facebook, TikTok, YouTube, Zalo;
- soạn nội dung, AI viết lại caption cho từng nơi;
- lên lịch và **tự đăng** (nhóm FB, trang cá nhân FB, TikTok, YouTube), không cần người bấm;
- xem số liệu kênh.

App giữ giao diện hiện tại (design system `apps/desktop/src/components/ui`, layout, sidebar) và bỏ toàn bộ phần
lồng tiếng.

Yêu cầu sản phẩm đã chốt:

- Khách **không thấy cơ chế** đăng nhập web trong app (kết nối xong thì cửa sổ tự đóng, app báo "Đã kết nối").
- Đăng **tự động hoàn toàn**.
- TikTok/YouTube hẹn giờ thẳng trên Studio khi được.

## 2. Giữ, sửa, bỏ các tab

| Tab hiện tại | Quyết định | Ghi chú |
|---|---|---|
| **Trợ lý đăng bài** (`PostAssistant.tsx`) | **Giữ, là phần lõi** | Nên tách thành 3 màn hình: *Tài khoản*, *Soạn & lên lịch*, *Lịch đăng* |
| **Kênh** (`Channels.tsx`) | Giữ | OAuth YouTube/FB Page/TikTok + kênh nhập tay + đồng bộ số liệu |
| **Lịch nội dung** (`Calendar.tsx`) | Giữ, **gộp** với Lịch đăng | Hiện là kế hoạch và theo dõi, có đăng FB Page qua API. Gộp thành một lịch duy nhất cho mọi bài |
| **Tổng quan** (`Dashboard.tsx`) | Sửa | Bỏ widget job lồng tiếng và review. Thêm: bài hôm nay, lỗi cần xử lý, tài khoản cần kết nối lại, số liệu kênh |
| **Trợ lý AI** (`Assistant.tsx`) | Chỉ giữ **cài đặt nhà cung cấp AI** | Cần cho việc viết lại caption. Phần chat để sau, có thể thành "trợ lý viết bài" |
| **Cài đặt** (`Config.tsx`) | Sửa | Chỉ giữ: AI, ngôn ngữ, giao diện, cập nhật |
| **Xu hướng** (`Trends.tsx`, viral) | Bỏ ở v1 | Có thể bán thêm sau (tìm nội dung hot) |
| **Tự động Douyin** (`Autopilot.tsx`) | Bỏ | Phụ thuộc pipeline lồng tiếng |
| Video mới, Dự án, Tiến trình, Biên tập, Giọng đọc, Tính năng | Bỏ | Phần lồng tiếng |

## 3. Mang sang app mới

- **Rust:** `src-tauri/src/post_assistant.rs` và `post_fill.js` (cửa sổ tài khoản, đăng nền, hẹn giờ Studio, kiểm
  tra đăng nhập), dependency `objc2` (macOS), plugin dialog/updater/process.
- **Frontend:**
  - `lib/post-assistant.ts` (kho trạng thái, bộ chạy nền, kiểm tra kết nối) và `screens/PostAssistant.tsx`;
  - `lib/channels-api.ts`, `lib/calendar-api.ts`;
  - các component `channels/`, `calendar/`, `ui/`, `layout/`;
  - `i18n.tsx`, chỉ giữ các key cần.
- **Backend (Python):**
  - `post_assistant_api.py` (AI viết lại caption);
  - `channels_api.py` cùng `services/channels/*`;
  - `calendar_api.py` cùng `services/content_calendar.py` và `services/publishing.py` (FB Page qua Graph API);
  - phần cài đặt nhà cung cấp AI trong `services/assistant/*` (settings, providers) và `services/viral/llm.py`
    (hàm `complete_json`). Nên chuyển hàm này ra một module `llm` chung.
- **Bài học kỹ thuật:** `memory/posting-assistant-webview-lessons`. Đọc trước khi sửa phần đăng nền.

## 4. Kiến trúc: hai lựa chọn

**A. Giữ backend Python nhưng cắt gọn (khuyên làm ở v1)**

- Tạo entry riêng (ví dụ `apps/api/app/main_posting.py`) chỉ include các router ở mục 3.
- Requirements riêng: không có onnxruntime, OCR, TTS, ffmpeg, torch.
- PyInstaller spec riêng, nên nhẹ và khởi động nhanh hơn nhiều so với bản 20 giây+ hiện tại.
- Ưu: tái dùng gần hết code channels, calendar, AI. Nhược: vẫn phải đóng gói Python.

**B. Bỏ Python, dồn vào Rust và TypeScript (làm sau nếu cần)**

- Dữ liệu dùng SQLite qua plugin Tauri; AI gọi thẳng từ Rust (OpenAI-compatible); OAuth và đồng bộ kênh viết lại.
- Ưu: app rất nhẹ, một file. Nhược: phải viết lại channels OAuth và sync, khối lượng lớn.

Thêm: dữ liệu Trợ lý đăng bài hiện nằm trong **localStorage**. App mới nên chuyển sang **SQLite** (bảng accounts,
targets, tasks), để bền hơn và sau này có thể làm báo cáo cho quản lý.

## 5. Cách tổ chức repo: hai lựa chọn

**1. App mới trong monorepo (khuyên):** `apps/posting/` là app Tauri riêng.

- Frontend import component dùng chung qua alias từ `apps/desktop/src/components`.
- Dài hạn: tách thành `packages/ui`.
- Backend dùng chung `apps/api` với entry riêng.
- Ưu: sửa một lần dùng cho cả hai app. Nhược: phải giữ ranh giới import cho gọn.

**2. Một codebase, hai "flavor" build:** biến `VITE_APP_FLAVOR=posting` ẩn tab, thêm `tauri.posting.conf.json`.

- Nhanh nhất để có bản chạy.
- Nhưng app vẫn chứa toàn bộ code và phụ thuộc lồng tiếng. Không hợp với mục tiêu "app riêng, gọn".

Tiền lệ: VietDub Studio đã ship với app id và repo cập nhật riêng (`memory/studio-redesign-multichannel`).

## 6. Danh tính app (cần chốt)

- Tên: chưa chốt (gợi ý *VietDub Post*, *ĐăngNhanh*…).
- App id ví dụ `com.vietdub.post`, thư mục dữ liệu riêng.
- **Repo cập nhật riêng**: không dùng `kaisye/VietDubPublic`, cũng không dùng `vietdub-studio-app`.
- Ký bằng khoá hiện có trong `~/.tauri`. Không commit khoá.
- Đổi tên thì đổi cả `store_id` (salt `vietdub-post-profile:`) hay giữ nguyên? Đây là app mới nên không ảnh hưởng.

## 7. Các bước (ước lượng)

1. **Chốt quyết định** ở mục 9.
2. **Commit phần đăng bài hiện tại** trên nhánh đang làm (`feature/studio-redesign`), để tách được sạch.
3. **Khung app mới:** Tauri config, sidebar mới, Tài khoản / Soạn / Lịch / Kênh / Tổng quan / Cài đặt. Khoảng 1 ngày.
4. **Backend gọn:** entry, requirements và spec riêng; chuyển `llm` ra module chung; test. Khoảng 1 ngày.
5. **Chuyển dữ liệu Trợ lý đăng bài sang SQLite** và API tương ứng. Khoảng 1 ngày.
6. **Gộp Lịch:** bài kế hoạch (calendar) và bài tự đăng (tasks) hiện trên một lịch. Khoảng 1 ngày.
7. **Hoàn thiện đăng bài:**
   - giới hạn số nhóm/ngày theo tuổi nick (mặc định khoảng 10, tối đa 20–30);
   - nhận diện "Chờ duyệt";
   - Page FB đăng dưới danh nghĩa Page (hoặc qua Graph API sẵn có);
   - tự xoá bài đã hẹn trên Studio khi huỷ.
8. **Đóng gói và phát hành:** build macOS/Windows, updater, repo cập nhật riêng; Windows cần kiểm tra phần thay cho
   occlusion/throttling (mới làm cho macOS).

## 8. Rủi ro đã biết

- Facebook, TikTok và YouTube đổi giao diện thì phần tự điền và tự bấm phải sửa (đã có chẩn đoán trong thông báo
  lỗi để sửa nhanh).
- Sự kiện chuột do script tạo có `isTrusted=false`. Nếu nền tảng bắt đầu chặn, phải chuyển sang cú bấm cấp hệ
  điều hành hoặc AI agent.
- Đăng nhập FB trong webview có thể bị chặn "thiết bị lạ": đã sửa user agent theo Safari thật và chờ qua 2FA.
- **Windows** chưa test: cửa sổ nền, chống throttling, tắt tiếng mới chỉ làm cho macOS (WebView2 có API riêng).
- Zalo không tự đăng được (web không hỗ trợ nhật ký).

## 9. Câu hỏi cần chốt

1. Tên app và app id?
2. Kiến trúc backend: A (Python gọn) hay B (không Python)? Khuyên A cho v1.
3. Repo: app mới trong monorepo hay flavor build? Khuyên app mới.
4. Giữ những gì: tab **Kênh** (số liệu kênh)? **Xu hướng**? **Chat AI**? Khuyên giữ Kênh, bỏ Xu hướng và Chat ở v1.
5. Có cần **nhiều nhân viên / báo cáo cho quản lý** ngay v1 không, hay mỗi máy một app độc lập?
6. Windows có cần ngay ở v1 không? Khách dùng máy gì?
