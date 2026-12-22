# ProBot XP Farmer — Bản Tối Ưu Treo 24/7 Dài Ngày Trên Render.com (Free Tier)

> [!CAUTION]
> **Cảnh báo Điều khoản Dịch vụ (Discord ToS):** Việc tự động hóa tài khoản người dùng (selfbot) vi phạm [Discord Terms of Service](https://discord.com/terms) và luôn tiềm ẩn rủi ro bị hạn chế hoặc khóa tài khoản. Chỉ sử dụng trong kênh/server riêng với sự chấp nhận rủi ro của chính bạn. **Tuyệt đối không commit Token thật lên GitHub!**

---

## Điểm cải tiến vượt trội so với bản gốc

1. **Tương thích hoàn hảo với Render.com (Gói Free):**
   - Tích hợp sẵn HTTP Health Server bằng `node:http` thuần (**0 thư viện phụ**, tốn ~0 MB RAM), bind chuẩn `0.0.0.0:$PORT`, hỗ trợ cả `GET` lẫn `HEAD` (tương thích 100% với **Render Health Check**, **UptimeRobot** và **Cron-job.org**).
   - Không tiết lộ tên tài khoản Discord hay ID kênh ra URL công khai `.onrender.com` để đảm bảo riêng tư.
2. **Kiểm soát RAM chặt chẽ dưới 100 MB (Tránh lỗi OOM 512 MB khi treo nhiều tuần):**
   - Khóa cứng `Options.cacheWithLimits` (tắt cache `Presence`, `VoiceState`, `Reaction`, `Emoji`, `Sticker`... vốn gây phình hàng trăm MB RAM ở tài khoản tham gia nhiều server).
   - Tự động quét dọn cache định kỳ (`sweepers`) + giới hạn V8 Heap (`--max-old-space-size=350 --expose-gc`) + **Memory Watchdog** tự giải phóng RAM nếu vượt ngưỡng 400 MB.
3. **Chuẩn hóa theo Cooldown 60 giây của ProBot & Giảm rủi ro bị phát hiện:**
   - Thay `setInterval(..., 43000)` cố định bằng vòng lặp `setTimeout` tuần tự với **random jitter 63s – 88s** (100% tin nhắn vượt qua cooldown 60s của ProBot, giảm ~40% tin spam thừa).
   - **Nhịp nghỉ tự nhiên (Rest Breaks):** Cứ mỗi `35–65` tin nhắn sẽ tự nghỉ ngắn `3–8 phút` (có thể bật/tắt), kết hợp tùy chọn **Khung giờ ngủ (`QUIET_HOURS`)** giúp hành vi giống người thật khi treo hàng chục ngày.
   - **Thuật toán tráo bài Fisher-Yates (`messages.txt`):** Không bao giờ gửi lặp 2 tin giống nhau liên tiếp và khóa `allowedMentions` để không bao giờ vô tình tag `@everyone` / `@user`.
4. **Chống sập tiến trình & Tự hồi phục 24/7:**
   - Tự nhận diện **Slowmode** của kênh Discord và tự giãn thời gian gửi.
   - Backoff cấp số nhân khi mạng chập chờn hoặc Discord lỗi `502/503/429`.
   - **Cầu chì an toàn (Safety Stop):** Tự động tạm dừng nếu Discord yêu cầu xác minh tài khoản / Captcha / mất quyền gửi tin nhắn hoặc sai Token (tránh spam lỗi làm khóa IP/tài khoản).
   - **Zombie WebSocket Watchdog:** Nếu mất kết nối Gateway quá 10 phút không tự resume được, hệ thống tự hủy client cũ sạch sẽ và khởi tạo phiên mới mà không rò rỉ bộ nhớ.

---

## Hướng dẫn Deploy lên Render.com (Gói Free) chạy xuyên tháng

### Quy tắc 750 giờ miễn phí/tháng của Render (Rất quan trọng)
- Render cấp **750 giờ Free Web Service / tháng** cho mỗi tài khoản.
- Một tháng tối đa 31 ngày = `31 × 24 = 744 giờ` (< 750 giờ).
- Nghĩa là nếu bạn **chỉ chạy duy nhất 1 Free Web Service** trong tài khoản Render, bạn có thể giữ nó thức **24/7 suốt cả tháng hoàn toàn miễn phí (0 USD)** mà không bị hết giờ! *(Không tạo 2 Free Web Service chạy song song trên cùng 1 tài khoản).*

### Bước 1: Đưa code lên GitHub của bạn
Push bộ code này lên một GitHub repository (khuyên để chế độ **Private**). Kiểm tra chắc chắn rằng bạn **không** điền token thật vào `config.json`.

### Bước 2: Tạo Web Service trên Render.com
1. Đăng nhập [Render Dashboard](https://dashboard.render.com/).
2. Chọn **New +** -> **Blueprint** (tự nhận file `render.yaml`) **hoặc** chọn **New +** -> **Web Service** và kết nối tới repo GitHub của bạn:
   - **Runtime:** `Node`
   - **Build Command:** `npm ci --omit=dev || npm install --omit=dev`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
3. Trong mục **Environment Variables**, thêm 2 biến bắt buộc:
   - `TOKEN` = Token tài khoản Discord của bạn
   - `CHANNEL_ID` = ID kênh Discord dùng để farm XP
   *(Có thể thêm `QUIET_HOURS=02:00-05:30` hoặc `STATUS_TOKEN=matkhau123` nếu muốn).*
4. Nhấn **Deploy Web Service** và đợi khoảng 30 giây tới khi trạng thái báo **Live**. Copy đường dẫn dịch vụ của bạn (ví dụ: `https://probot-xp-farmer-xxxx.onrender.com`).

### Bước 3: Chống ngủ đông 15 phút (Keep-Alive miễn phí)
Render sẽ cho Free Web Service ngủ nếu **15 phút liên tiếp không có HTTP request từ bên ngoài**. Hãy cài đặt **1 trong 2** dịch vụ miễn phí sau để ping đánh thức mỗi **10–12 phút**:

- **Cách A — Cron-job.org (Khuyên dùng, cực ổn định):**
  1. Tạo tài khoản miễn phí tại [cron-job.org](https://cron-job.org/).
  2. Chọn **Create Cronjob**:
     - **URL:** `https://<ten-app-cua-ban>.onrender.com/health`
     - **Execution schedule:** Mỗi **10 phút** (`*/10 * * * *`).
  3. Lưu lại và bật kích hoạt.
- **Cách B — UptimeRobot:**
  1. Tạo tài khoản tại [uptimerobot.com](https://uptimerobot.com/).
  2. Chọn **Add New Monitor** -> Loại **HTTP(s)**:
     - **URL:** `https://<ten-app-cua-ban>.onrender.com/health`
     - **Monitoring Interval:** **5 minutes** hoặc **10 minutes** (Server đã hỗ trợ sẵn `HEAD` request của UptimeRobot).

---

## Các lệnh điều khiển trực tiếp ngay trong Discord

Chỉ tài khoản của chính bạn mới gọi được các lệnh này (dùng được ở bất kỳ server nào hoặc trong DM riêng để kín đáo):

| Lệnh | Chức năng |
| :--- | :--- |
| `=help` | Xem danh sách toàn bộ lệnh |
| `=status` (hoặc `=stats`) | Xem trạng thái chạy, tổng tin đã gửi, thời gian gửi kế tiếp và mức **RAM / 512 MB** |
| `=pause` / `=resume` | Tạm dừng hoặc tiếp tục farm XP ngay lập tức không cần vào Render |
| `=channel [id]` | Xem hoặc đổi nóng sang kênh farm XP khác |
| `=reload` | Tải lại danh sách tin nhắn từ `messages.txt` |
| `=gc` | Quét sạch bộ nhớ đệm và ép V8 thu gom rác ngay lập tức |
| `=ping` / `=uptime` | Kiểm tra độ trễ mạng & thời gian treo máy liên tục |
| `=avatar [@user]` / `=servericon` | Lấy ảnh đại diện người dùng hoặc biểu tượng server |

---

## Chạy thử trên máy cá nhân (Local)

```bash
cp .env.example .env
# Điền TOKEN và CHANNEL_ID vào file .env
npm install
npm start
```
