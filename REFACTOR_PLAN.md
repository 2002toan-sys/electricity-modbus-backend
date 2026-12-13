# Kế hoạch refactor Modbus Backend — v2

> **Trạng thái:** Tài liệu thiết kế / đề xuất triển khai, chưa phải mô tả implementation đã hoàn tất.  
> **Phạm vi:** Backend Node.js điều khiển và giám sát PLC Modbus TCP, relay phòng, polling D100/D101, SQLite và Socket.IO.  
> **Baseline được rà soát:** nhánh `v4.1`. Tài liệu này bổ sung và điều chỉnh `REFACTORING_NOTES.md`; không thay thế hành vi hiện tại cho đến khi từng phase được triển khai và kiểm thử.

---

## 1. Mục tiêu

Refactor nhằm giảm coupling giữa kết nối PLC, hàng đợi lệnh, logic relay, trạng thái phòng, lưu trữ và realtime; đồng thời làm rõ tính an toàn khi mất mạng hoặc PLC phản hồi không xác định.

Các mục tiêu cụ thể:

1. Mỗi PLC có một luồng điều phối Modbus duy nhất; không cho nhiều service gọi Modbus trực tiếp.
2. WRITE được xử lý FIFO, có timeout/deadline và không bị replay ngoài ý muốn sau reconnect.
3. READ polling không chồng lệnh; tối đa một READ đang chờ hoặc đang thực thi cho mỗi PLC đối với cùng nhóm thanh ghi.
4. Lệnh điều khiển có kết quả phân biệt rõ: đã xếp hàng, đang thực thi, đã xác minh, thất bại hoặc không xác định.
5. Logic interlock được thực thi như một transaction tuần tự, không bị lệnh khác chen vào giữa.
6. Một mẫu dữ liệu PLC được giải mã và áp dụng thành một snapshot nhất quán cho room state và relay state.
7. Socket.IO phát dữ liệu theo snapshot mới, thay vì phát lặp liên tục dữ liệu không đổi.
8. Có kiểm thử cho lỗi mạng, reconnect, timeout, xác minh trạng thái và nhiều PLC độc lập.

### Không nằm trong phạm vi

- Không chuyển backend thành microservices.
- Không thêm Kafka, RabbitMQ hoặc message broker khi chưa có nhu cầu thực tế.
- Không thay SQLite chỉ vì refactor.
- Không thay đổi API/WebSocket payload đang được frontend sử dụng nếu chưa có kế hoạch tương thích.
- Không khẳng định read-back D100/D101 chứng minh contactor hoặc tải điện ngoài thực tế đã đóng/cắt.

---

## 2. Đánh giá baseline hiện tại

Các nhận xét dưới đây dựa trên source nhánh `v4.1`, không phải kết quả chạy test hoặc đo tải thực tế.

| Thành phần | Hành vi hiện tại | Rủi ro / điểm cần cải thiện |
|---|---|---|
| `PLCManager` | Quản lý socket, Modbus client, reconnect và các thao tác đọc/ghi | Chưa thấy connection generation để loại bỏ event cũ từ socket đã thay thế; cần xác minh cấu hình socket timeout và thời điểm reset backoff |
| `CommandQueue` | Một queue cho mỗi floor; READ được thêm cuối, WRITE dùng `unshift()`; chờ kết nối tối đa 60 giây | WRITE có thể đảo thứ tự; READ đang thực thi không còn nằm trong queue nên tick tiếp theo có thể thêm READ mới; lệnh cũ có thể tồn tại qua thời gian mất kết nối |
| `RelayService` | Kiểm tra quyền, gửi WRITE qua queue, cập nhật coil state sau callback | Callback WRITE thành công chưa phải read-back verification; interlock main/sub cần transaction không thể chen ngang |
| `StateManager` | Quản lý room state và coil state riêng; cập nhật SQLite theo từng hàm | Một mẫu PLC bị chia thành nhiều lần cập nhật; hai projection có thể lệch nhau tạm thời hoặc lâu hơn nếu một nhánh lỗi |
| `MonitorService` | Polling do CommandQueue đảm nhiệm; broadcast state định kỳ 100 ms | Có thể phát lặp snapshot không đổi; chưa gắn broadcast với thời điểm có snapshot mới |
| `app.js` | Khi PLC kết nối, có thể gọi restore relay state trước khi queue vận hành bình thường | Chính sách restore khi khởi động/reconnect cần được xác định rõ, tránh bật relay chỉ dựa trên dữ liệu lưu cũ |


### 2.1 Rà soát cấu hình thực tế và nguồn cấu hình

Phần này được đối chiếu với `src/utils/configLoader.js`, `src/database/seed.js`, `src/controllers/systemSettingsController.js`, `src/utils/configPayload.js`, `src/services/commandQueue.js`, `src/services/plcManager.js`, `src/middleware/rateLimit.js`, `.env.example` và `docker-compose.yml`.

**Quan trọng về polling:** người vận hành xác nhận giá trị đang cấu hình trong mục Settings là **100 ms**. Tuy nhiên, source nhánh `v4.1` đang khai báo fallback là **500 ms** ở cả `configLoader.js` và `seed.js`. Đây không nhất thiết là giá trị runtime: `seed.js` dùng `INSERT OR IGNORE`, nên một giá trị `app.polling_interval` đã tồn tại trong SQLite sẽ được giữ nguyên. `ConfigLoader.reload()` đọc giá trị DB và `CommandQueue` sử dụng `config.app.polling_interval`. Vì vậy:
- **Giá trị đang cấu hình theo thông tin vận hành:** 100 ms.
- **Giá trị fallback/seed của source nếu DB chưa có key:** 500 ms.
- **Giá trị runtime thực tế trên server:** cần đối chiếu GET Settings hoặc trực tiếp key `system_configs.app.polling_interval` trong DB khi triển khai; không thể suy ra từ Git repository vì SQLite production không nằm trong repo.

Không được đổi polling về 500 ms trong refactor. Giữ nguyên 100 ms hiện tại, trừ khi có quyết định vận hành riêng sau khi đo tải và độ trễ PLC.

#### A. Cấu hình hệ thống lưu trong SQLite (`system_configs`)

| Key | Fallback trong source / seed | Validate ở API | Áp dụng hiện tại |
|---|---:|---|---|
| `app.port` | 3000 | 1–65535 | Đọc khi khởi động HTTP server; thay đổi yêu cầu restart |
| `app.polling_interval` | 500 ms; cấu hình vận hành được xác nhận là 100 ms | 50–60000 ms | Hot reload: `updatePollingInterval()` refresh polling timer các floor đang chạy |
| `app.interlock_enabled` | true | Boolean | Hot reload qua `config.reload()`; RelayService đọc config khi xử lý lệnh |
| `app.write_relay_enabled` | true | Boolean | Hot reload qua `config.reload()`; RelayService đọc config khi xử lý lệnh |
| `app.auto_restore_relays` | false | Boolean | Hot reload; connected handler kiểm tra khi PLC kết nối |
| `app.http_keep_alive_timeout` | 60000 ms | 1000–300000 ms | Được gán cho HTTP server lúc khởi động; API báo restartRequired |
| `app.cors_origins` | localhost:3000, localhost:3001 | Mảng HTTP/HTTPS origin hợp lệ | Được lưu DB; cors policy cần kiểm tra theo request; API hiện không đánh dấu restartRequired |
| `rateLimit.windowMs` | 60000 ms | 1000–3600000 ms | Middleware tạo limiter từ config khi module khởi tạo; chưa thấy cập nhật limiter khi Settings đổi |
| `rateLimit.maxRequests` | 100 | 1–100000 | Như trên; API hiện không đánh dấu restartRequired dù limiter không được tái tạo |
| `reconnect.initialDelay` | 2000 ms | 100–300000 ms | PLCManager đọc config khi lập lịch reconnect |
| `reconnect.maxDelay` | 30000 ms | 100–3600000 ms; phải >= initialDelay | PLCManager đọc config khi lập lịch reconnect |
| `reconnect.backoffMultiplier` | 1.5 | 1–10 | PLCManager đọc config khi lập lịch reconnect |
| `notifications.telegram.enabled` | false | Boolean | Hot reload qua NotificationService |
| `notifications.telegram.bot_token` | rỗng | Kiểm tra định dạng token khi nhập | Lưu DB; API trả token đã mask |
| `notifications.telegram.chat_id` | rỗng | Text tối đa 128 ký tự; bắt buộc khi bật Telegram | Hot reload qua NotificationService |
| `notifications.email.enabled` | false | Boolean | Hot reload qua NotificationService |
| `notifications.email.service` | gmail | Text tối đa 255 ký tự | Hot reload qua NotificationService |
| `notifications.email.user` | rỗng | Email hợp lệ khi bật | Hot reload qua NotificationService |
| `notifications.email.password` | rỗng | Text tối đa 255 ký tự | Lưu DB; không trả password thô trong Settings response |
| `notifications.email.to` | rỗng | Email hợp lệ khi bật | Hot reload qua NotificationService |
| `notifications.stateTransitions.*` | Các message mặc định trong seed | Chỉ transition đã biết, message tối đa 500 ký tự | Hot reload qua NotificationService |

**Phát hiện cần xử lý trong refactor/config code:**
1. `rateLimit.windowMs` và `rateLimit.maxRequests` được dùng để khởi tạo limiter ở `src/middleware/rateLimit.js`. Khi API cập nhật Settings, controller reload config nhưng không tạo lại limiter. Hai trường này cũng chưa nằm trong biểu thức `restartRequired`. UI có thể báo cập nhật thành công trong khi limiter đang chạy vẫn giữ giá trị cũ cho đến restart. Cần chọn một trong hai: cập nhật limiter runtime đúng cách, hoặc đánh dấu restartRequired cho cả hai.
2. `timings.write_verification_wait=50`, `timings.queue_busy_retry=100`, `timings.modbus_retry_wait=500` được khai báo trong `configLoader.js`, nhưng trong các luồng PLC/queue/relay đã rà soát chưa thấy consumer sử dụng. Không được coi đây là các delay đang có hiệu lực; cần tìm toàn repo và hoặc nối vào implementation có chủ đích, hoặc loại bỏ để tránh config chết.
3. `polling_interval` hiện có giá trị fallback 500 ms ở hai nơi (loader và seed), dễ gây hiểu nhầm khi DB đã lưu 100 ms. Nên thống nhất default mới theo quyết định sản phẩm (giữ 100 ms nếu đó là baseline mong muốn), đồng thời migration/seed phải không ghi đè cấu hình người dùng.
4. API Settings chấp nhận polling tối thiểu 50 ms, trong khi PLC timeout được cấu hình riêng theo từng PLC. Cần không đặt polling interval quá thấp hơn thời gian đáp ứng thực tế; phải đo READ latency và queue depth, không chỉ chọn interval theo mong muốn UI.
5. `CommandQueue` chỉ kiểm tra READ trong mảng pending queue. Khi một READ đã được `shift()` và đang thực thi, lần tick tiếp theo vẫn có thể enqueue READ khác. Với polling 100 ms, nếu một request Modbus kéo dài hơn 100 ms thì READ có thể tích tụ trong queue. Refactor phải theo dõi cả READ pending lẫn in-flight, coalesce theo PLC + register range và bỏ tick khi lần trước chưa hoàn tất.

#### B. Cấu hình PLC trong bảng `plcs`

Seed mặc định trong source tạo PLC tầng 2–7:
- IP mặc định: `192.168.10.242` đến `192.168.10.247`.
- Port: 502; Slave ID: 1.
- Modbus timeout: 3000 ms.
- Holding-register start address: 100; count: 2 (đọc D100/D101).

Các giá trị này chỉ là **seed ban đầu**, không khẳng định IP/timeout hiện tại trong DB production giống như vậy. Mỗi PLC có cấu hình riêng: `floor`, `ip`, `port`, `slave_id`, `timeout`, `start_address`, `register_count`, `is_active`.

Validation API:
- IP phải hợp lệ.
- Port: 1–65535.
- Slave ID: 1–247.
- Timeout: 100–60000 ms.
- Start address: 0–65535.
- Register count: 1–125 và không vượt phạm vi địa chỉ 65536.

Tạo/cập nhật PLC sẽ lưu DB, reload ConfigLoader và gọi `reconfigurePLC()` để áp dụng kết nối. Xóa PLC bị từ chối nếu còn phòng gán vào tầng đó.

#### C. Cấu hình phòng và mapping Modbus trong bảng `rooms`

Seed ban đầu tạo 6 tầng (2–7), mỗi tầng 6 phòng. Mapping mẫu:
- Main coil: 501–506.
- Sub coil: 509–514.
- X input bit: 0–5.
- D101 output main bit: 0–5.
- D101 output sub bit: 8–13.

Đây là mapping seed, không thay thế việc đọc mapping hiện hành từ DB. Mỗi phòng còn có `description`, `is_active`, `show_in_ui`.

Validation:
- Room number: 1–8 chữ số, không bắt đầu bằng 0.
- Floor: 1–99.
- Coil address: 0–65535.
- Input/output bit: 0–15.
- Description tối đa 200 ký tự.
- `is_active` và `show_in_ui`: 0 hoặc 1.

Thêm/sửa/vô hiệu hóa phòng sẽ reload ConfigLoader. Không được giả định toàn bộ phòng seed còn đang active hoặc mapping chưa từng thay đổi.

#### D. Environment và triển khai Docker

Các biến trong `.env.example`:
- `NODE_ENV=production`.
- `JWT_SECRET`: bắt buộc, tối thiểu 32 ký tự.
- `JWT_ISSUER=hotel-modbus-system`, `JWT_AUDIENCE=hotel-modbus-frontend`.
- `ACCESS_TOKEN_TTL_SECONDS=900`.
- `INITIAL_ADMIN_USERNAME`, `INITIAL_ADMIN_PASSWORD`: chỉ dùng cho migration reset/bootstrap tài khoản một lần.
- `REFRESH_TOKEN_COOKIE_NAME=refresh_token`, `REFRESH_TOKEN_COOKIE_SECURE=true`.
- `API_KEY`: tùy chọn, tối thiểu 32 ký tự nếu bật.
- `BACKEND_DATA_DIR=/opt/hotel-modbus/backend/data`, `BACKEND_LOGS_DIR=/opt/hotel-modbus/backend/logs`.
- `LOG_TO_FILE=true`, `LOG_LEVEL=info`.

Không có biến polling interval trong `.env.example`; polling được quản lý bằng DB system settings. Docker Compose publish port 3000, mount data/logs, dùng external network `my_global_network`, image tag `v11.6` và có cấu hình build local. DB mặc định được lưu ở `data/hotel.db`; production mount persistent volume.

#### E. Phân loại nguồn cấu hình

| Nhóm | Nguồn có thẩm quyền | Ghi chú |
|---|---|---|
| Runtime system settings | SQLite `system_configs` | Seed chỉ thêm key còn thiếu; DB production có thể khác seed |
| PLC endpoint/Modbus parameters | SQLite `plcs` | Mỗi floor một cấu hình |
| Room/coil/bit mapping | SQLite `rooms` | Mapping thực tế không thể suy ra chỉ từ seed |
| Secrets, auth bootstrap, log/data paths | Environment `.env` | Không commit secret |
| Docker port, volumes, network, image | `docker-compose.yml` | Kiểm tra riêng với deployment đang chạy |
| Timing constants | `configLoader.js` | Các giá trị trong `config.timings` cần xác minh consumer |

**Giới hạn kiểm toán:** Git repository không chứa SQLite production và file `.env` thực tế. Vì vậy ngoài polling 100 ms do người vận hành xác nhận, các giá trị runtime còn lại chưa thể khẳng định. Phase 0 phải export Settings, PLC list và room mappings từ server (che IP/secret nếu chia sẻ ra ngoài) để chốt baseline thực tế.

### Điểm không nên giữ nguyên

- Không dùng `unshift()` làm chính sách ưu tiên WRITE mặc định. Với thao tác điều khiển, thứ tự người dùng gửi thường quan trọng hơn việc luôn chen lên đầu.
- Không giữ WRITE trong queue chờ PLC online 60 giây rồi tự chạy lại mà không có chính sách hết hạn và xác nhận ý định.
- Không coi Modbus write response là bằng chứng chắc chắn rằng output vật lý đã chuyển trạng thái.
- Không để nhiều service tự gọi `plcManager.read*/write*` ngoài scheduler.

---

## 3. Nguyên tắc thiết kế

### 3.1 Một chủ sở hữu cho Modbus I/O

Mọi thao tác Modbus phải đi qua scheduler/queue của PLC tương ứng. `PLCManager` chỉ sở hữu vòng đời kết nối và cung cấp transport; service nghiệp vụ không gọi Modbus client trực tiếp.

### 3.2 Cô lập theo PLC

Mỗi PLC có queue, trạng thái kết nối, polling và metrics riêng. PLC tầng này lỗi không được làm dừng queue của PLC khác.

### 3.3 Ưu tiên tính đúng đắn hơn retry mù

Nếu kết nối rơi sau khi đã gửi WRITE nhưng trước khi nhận phản hồi, backend không thể biết chắc PLC đã thực thi hay chưa. Kết quả phải là `UNKNOWN`, không tự gửi lại lệnh cũ.

### 3.4 Desired state khác observed state

- **Desired state:** trạng thái mà người dùng hoặc automation yêu cầu.
- **Observed state:** trạng thái đọc được từ PLC.
- **Command state:** trạng thái xử lý của một yêu cầu điều khiển.

Không ghi đè observed state bằng desired state chỉ vì WRITE callback thành công.

### 3.5 Snapshot là nguồn dữ liệu cho realtime

Frontend nhận trạng thái từ snapshot được đọc thành công và áp dụng vào StateProjection. Không broadcast liên tục cùng một dữ liệu chỉ để giữ kết nối.

---

## 4. Kiến trúc mục tiêu

```text
HTTP API / Socket.IO clients
          |
          v
  Controllers / Auth / RBAC
          |
          v
  RelayWriteService        PollingService
          |                       |
          +-----------+-----------+
                      |
                      v
              PLC Scheduler
          (one scheduler per PLC)
                      |
                      v
               PLCManager
        socket lifecycle + Modbus transport
                      |
                      v
                  PLC(s)

Successful PLC snapshot
          |
          v
    StateProjection
      |          |
      v          v
    SQLite    Domain events
                  |
          +-------+--------+
          |                |
          v                v
   RealtimeGateway   History/Notification
      Socket.IO
```

### Trách nhiệm module

| Module | Trách nhiệm | Không được làm |
|---|---|---|
| Controllers | Validate request, xác thực, RBAC, trả HTTP response | Gọi Modbus trực tiếp |
| RelayWriteService | Kiểm tra quyền, validate mapping, tạo relay transaction, trả command result | Tự quản lý socket hoặc queue nội bộ |
| PollingService | Lập lịch đọc snapshot theo PLC, xử lý chu kỳ và stale state | Gọi Modbus client trực tiếp |
| PlcScheduler | FIFO, coalesce READ, serialize I/O, timeout, hủy lệnh pending khi disconnect | Quyết định nghiệp vụ phòng |
| PLCManager | Connect/disconnect, reconnect, socket generation, transport read/write | Lưu room state hoặc quyết định interlock |
| StateProjection | Decode snapshot, cập nhật RAM/SQLite, phát event khi có thay đổi | Gửi lệnh xuống PLC |
| RealtimeGateway | Gửi snapshot và connection/command status đến client | Poll PLC hoặc tự tính trạng thái |
| History/Notification | Ghi lịch sử và gửi thông báo theo domain event | Làm chậm hoặc khóa scheduler Modbus |

Có thể giữ các module trong cùng Node.js process. Chưa cần microservices.

---

## 5. Hợp đồng điều phối lệnh

### 5.1 Command model

Mỗi command nên có cấu trúc tương đương:

```js
{
  commandId: "uuid",
  correlationId: "request-or-workflow-id",
  plcId: "floor_2",
  type: "READ" | "WRITE" | "TRANSACTION",
  createdAt: "ISO-8601",
  deadlineAt: "ISO-8601",
  status: "QUEUED",
  payload: {},
  source: "api" | "polling" | "restore" | "automation"
}
```

Các trường bắt buộc về mặt logic: định danh command, PLC đích, loại lệnh, thời điểm tạo, deadline và nguồn phát sinh. Có thể điều chỉnh tên field khi triển khai nhưng không bỏ ý nghĩa của chúng.

### 5.2 Trạng thái command

| Trạng thái | Ý nghĩa |
|---|---|
| `QUEUED` | Đã nhận và đang chờ scheduler |
| `EXECUTING` | Đã bắt đầu gửi thao tác đến PLC |
| `VERIFIED` | WRITE đã được read-back xác nhận theo mapping đã cấu hình |
| `FAILED` | Có bằng chứng lệnh không thực hiện được hoặc bị từ chối trước khi gửi |
| `UNKNOWN` | Mất kết nối/timeout sau khi dispatch; không xác định PLC đã thực thi hay chưa |
| `VERIFY_FAILED` | WRITE response thành công nhưng read-back không khớp hoặc hết thời gian xác minh |

Không chuyển `UNKNOWN` thành `FAILED` chỉ để đơn giản hóa UI. Hai trạng thái này có ý nghĩa vận hành khác nhau.

### 5.3 Chính sách queue

**WRITE**
- FIFO theo thứ tự nhận lệnh trên cùng PLC.
- Không tự động ưu tiên WRITE bằng cách chèn đầu queue.
- Có giới hạn queue depth và deadline.
- Nếu queue đầy: từ chối sớm với lỗi có thể nhận biết, không âm thầm bỏ lệnh.
- Khi PLC disconnect: từ chối WRITE mới hoặc trả trạng thái unavailable theo API contract.
- Khi disconnect: hủy các WRITE chưa dispatch và đánh dấu thất bại do PLC unavailable; WRITE đang dispatch mà kết quả không rõ phải đánh dấu `UNKNOWN`.
- Không replay WRITE cũ khi reconnect.

**READ**
- Coalesce READ cùng loại/range: chỉ một READ pending hoặc in-flight cho mỗi PLC và nhóm thanh ghi.
- READ polling có thể bỏ tick nếu lần đọc trước chưa hoàn tất; không tích lũy backlog.
- READ không được làm chậm vô hạn WRITE. Tuy nhiên không chen ngang một transaction đang thực hiện.
- Mỗi lần đọc có timeout và cập nhật `lastSuccessfulReadAt`.

**TRANSACTION**
- Một transaction chiếm quyền scheduler trên PLC cho đến khi hoàn thành hoặc thất bại.
- Các command khác không được chen vào giữa các bước transaction.
- Nếu mất kết nối giữa transaction, đánh dấu transaction `UNKNOWN`/failed step phù hợp; không tự chạy tiếp từ bước giữa sau reconnect nếu chưa reconcile trạng thái PLC.

### 5.4 Quy tắc reconnect

1. PLCManager tạo connection generation mới cho mỗi lần tạo socket.
2. Event `connect/error/close/timeout` chỉ được phép cập nhật trạng thái nếu generation của event vẫn là generation hiện tại.
3. Reconnect dùng exponential backoff có jitter và giới hạn tối đa.
4. Chỉ reset backoff sau khi kết nối ổn định trong một khoảng thời gian cấu hình, không reset ngay khi socket vừa connect.
5. Khi kết nối mới thành công: đánh dấu online, thực hiện initial read/reconcile, sau đó mới cho polling và lệnh mới hoạt động.
6. Không tự replay các WRITE tồn đọng từ connection generation trước.

---

## 6. Relay transaction và interlock

### 6.1 WRITE + VERIFY

Luồng chuẩn cho một relay:

```text
Validate request + RBAC
        |
        v
Enqueue transaction
        |
        v
WRITE coil/register
        |
        v
Read-back mapped PLC output
        |
   +----+-----+
   |          |
 match      mismatch/timeout
   |          |
   v          v
VERIFIED   VERIFY_FAILED
   |
   v
Apply observed snapshot / emit result
```

Nếu mất kết nối sau WRITE nhưng trước read-back, trả `UNKNOWN`, không báo thành công và không tự gửi WRITE lần nữa.

### 6.2 Main OFF → Sub OFF

Nếu quy tắc vận hành yêu cầu tắt relay phụ khi tắt relay chính, transaction cần giữ scheduler lock xuyên suốt:

1. WRITE main = OFF.
2. VERIFY main = OFF.
3. WRITE sub = OFF.
4. VERIFY sub = OFF.
5. Hoàn tất transaction và phát kết quả tổng hợp.

Nếu bước 2 thất bại, không tiếp tục bước 3 trừ khi có quyết định an toàn được xác định rõ trong yêu cầu nghiệp vụ. Nếu mất kết nối giữa các bước, đánh dấu transaction chưa xác định và reconcile bằng snapshot mới trước khi nhận hành động tiếp theo.

### 6.3 Giới hạn của VERIFY

Read-back từ coil/register hoặc output image D100/D101 chỉ xác nhận giá trị logic mà PLC trả về. Nó **không chứng minh** relay vật lý, contactor, nguồn 220V hay điều hòa thực tế đã đóng/cắt.

Nếu cần xác nhận phần cứng, phải có tín hiệu feedback riêng (ví dụ tiếp điểm phụ contactor đưa về input PLC) và mapping riêng. Không đặt tên trạng thái UI là “đã cấp điện thực tế” nếu chỉ có PLC output read-back.

### 6.4 Auto-restore relay state

Không mặc định restore relay từ SQLite mỗi khi reconnect. Trước khi bật lại tính năng này, phải thống nhất chính sách:

- Restore là desired state hay chỉ là trạng thái gần nhất đã quan sát?
- Có restore sau mất điện/restart backend không, hay chỉ trong reconnect ngắn?
- Relay nào được phép tự bật lại?
- Có cần xác nhận occupancy, trạng thái phòng hoặc điều kiện an toàn khác?
- Nếu DB state cũ nhưng PLC đang có trạng thái khác, nguồn nào được ưu tiên?

Đề xuất mặc định an toàn: reconnect → đọc snapshot hiện tại → reconcile và hiển thị trạng thái → chỉ restore khi có policy rõ ràng, được cấu hình theo loại relay và có audit log. Không restore mù toàn bộ relay từ bản ghi cũ.

---

## 7. StateProjection và dữ liệu trạng thái

### 7.1 Một snapshot đầu vào

Chuẩn hóa dữ liệu đọc từ PLC thành một object:

```js
{
  plcId: "floor_2",
  floor: 2,
  registers: {
    d100: 0,
    d101: 0
  },
  observedAt: "ISO-8601",
  connectionGeneration: 1
}
```

Tên và kiểu field cần được đối chiếu với cấu hình PLC thực tế. Không hard-code số bit nếu mapping đã có trong config.

### 7.2 Một lần apply snapshot

Đề xuất API nội bộ:

```js
stateProjection.applyPlcSnapshot(snapshot)
```

Nhiệm vụ:
1. Validate snapshot và generation.
2. Decode tất cả room state và relay output theo mapping.
3. Tạo projection mới trong RAM một cách nhất quán.
4. Phát hiện thay đổi so với projection trước.
5. Persist thay đổi vào SQLite (ưu tiên transaction/batch cho một snapshot).
6. Sau khi cập nhật projection, phát domain event chứa thay đổi.
7. Ghi nhận timestamp lần đọc thành công.

Không gọi `updateRoomState()` và `updateCoilState()` độc lập cho cùng một snapshot theo cách tạo ra hai luồng cập nhật không đồng bộ.

### 7.3 Tính nhất quán và lỗi SQLite

- Snapshot mới là dữ liệu observed mới nhất; lỗi DB không được làm scheduler ngừng polling.
- Ghi log rõ lỗi persistence và có metric/health signal.
- Xác định rõ API đọc state trả RAM projection hay dữ liệu DB; không trộn hai nguồn.
- Chỉ ghi history/notification khi có transition thực sự, tránh gửi lặp ở mỗi poll.
- Timestamp snapshot phải phản ánh thời điểm đọc PLC thành công, không phải thời điểm broadcast.

### 7.4 Stale state

Nếu quá một ngưỡng cấu hình mà không có snapshot thành công, đánh dấu PLC/floor là stale. UI cần phân biệt:
- Online + dữ liệu mới.
- Online nhưng dữ liệu stale.
- Offline.
- Đang reconnect.

Không diễn giải giá trị cũ trong RAM như trạng thái hiện tại khi PLC mất kết nối.

---

## 8. Polling và Realtime

### PollingService
- Giữ nguyên chu kỳ đang cấu hình là **100 ms**; không tự đổi sang 500 ms trong refactor. Source hiện có fallback/seed 500 ms nếu DB chưa có key, vì vậy cần thống nhất default và xác minh runtime DB ở Phase 0.
- Chu kỳ cấu hình theo PLC.
- Không tạo READ mới nếu cùng range đang pending/in-flight.
- Đo thời gian đọc và bỏ tick khi quá tải thay vì tạo backlog.
- Có thể điều chỉnh interval sau khi có số liệu latency và tải PLC.

### RealtimeGateway
- Phát `roomStateUpdate` khi có snapshot mới hoặc khi có thay đổi projection theo hợp đồng đã chọn.
- Gửi snapshot hiện tại ngay khi client kết nối/xác thực thành công để client không phải đợi chu kỳ broadcast.
- Phát `plcStatus` khi trạng thái kết nối/queue thay đổi.
- Giữ nguyên tên event và shape payload hiện tại trong giai đoạn tương thích; nếu cần thay đổi, version hóa hoặc triển khai backward-compatible.
- Có thể giữ heartbeat riêng nếu cần phát hiện client connection; heartbeat không nên gửi lại toàn bộ room state 10 lần/giây.

---

## 9. API và tương thích frontend

Refactor nội bộ không nên buộc frontend thay đổi đồng thời.

Yêu cầu:
- Giữ nguyên endpoint, HTTP status, field names và Socket.IO event hiện tại cho đến khi kiểm kê đầy đủ consumer.
- Relay API cần trả kết quả có thể phân biệt `VERIFIED`, `UNKNOWN`, `VERIFY_FAILED`, `FAILED`.
- Nếu API hiện tại đang chờ Promise rồi trả success/error, cần thiết kế tương thích: chỉ trả success khi đã xác minh; trả lỗi có mã rõ ràng khi verify fail; trả trạng thái không xác định khi transport rơi sau dispatch.
- Gắn `commandId` vào response/log để truy vết.
- Không trả thông báo “đã bật/tắt” trước khi trạng thái được xác minh nếu contract nghiệp vụ yêu cầu xác minh.

Cần lập bảng kiểm kê API và Socket.IO consumer từ frontend trước khi đổi payload. Tài liệu source hiện tại chưa đủ để xác nhận toàn bộ consumer.

---

## 10. Logging, metrics và health

Mỗi command log tối thiểu:
- `commandId`, `correlationId`, `plcId/floor`, command type, source.
- Thời điểm enqueue, dispatch, response, verify.
- Duration, kết quả và error code.
- Connection generation.

Metrics đề xuất:
- `plc_connected` / `plc_connection_generation`.
- `plc_reconnect_total`, `plc_disconnect_total`.
- `modbus_read_duration_ms`, `modbus_write_duration_ms`.
- `command_queue_depth`, `command_rejected_total`.
- `command_unknown_total`, `command_verify_failed_total`.
- `snapshot_age_ms`, `snapshot_apply_error_total`.
- Số lần polling tick bị bỏ do READ trước chưa hoàn tất.

Không log token, mật khẩu hoặc dữ liệu xác thực.

---

## 11. Kế hoạch triển khai theo phase

Không gộp tất cả thay đổi vào một lần refactor lớn. Mỗi phase cần có commit nhỏ, test, review và khả năng rollback.

### Phase 0 — Baseline và hợp đồng tương thích

**Công việc**
- Chạy toàn bộ test hiện có và lưu kết quả baseline.
- Kiểm kê API, Socket.IO event/payload, frontend consumer.
- Xác minh PLC mapping: địa chỉ coil, D100/D101, bit X/Y, quan hệ giữa write coil và output image.
- Ghi nhận hành vi hiện tại của auto-restore và polling.
- Thêm fixture/mock PLC và fault injection cơ bản.

**Acceptance criteria**
- Có test baseline và báo cáo pass/fail.
- Có tài liệu mapping được xác nhận từ PLC config/tài liệu phần cứng.
- Có danh sách API/event không được phá vỡ.

### Phase 1 — PLC connection lifecycle

**Công việc**
- Thêm connection generation.
- Bảo đảm stale socket event không thay đổi trạng thái socket mới.
- Cấu hình timeout thực sự cho socket/Modbus request.
- Reconnect exponential backoff + jitter; reset sau stable window.
- Phân biệt offline, reconnecting, online và stale.

**Acceptance criteria**
- Mô phỏng socket cũ phát `close/error` sau khi socket mới connect: trạng thái socket mới không bị đổi.
- PLC disconnect không ảnh hưởng scheduler của PLC khác.
- Reconnect không tạo nhiều timer/socket trùng.
- Timeout được test bằng fake timers hoặc socket mock.

### Phase 2 — PLC Scheduler / CommandQueue

**Công việc**
- Chuyển WRITE sang FIFO.
- Theo dõi READ pending và in-flight riêng.
- Thêm deadline, queue limit, commandId và status.
- Fail-fast khi disconnect; phân biệt pending WRITE với WRITE đã dispatch.
- Không replay WRITE qua reconnect.
- Có transaction executor giữ scheduler lock.

**Acceptance criteria**
- Hai WRITE A rồi B luôn dispatch theo A rồi B.
- Polling nhiều tick trong khi READ đang chạy chỉ có tối đa một READ cùng range.
- Disconnect trước dispatch: WRITE pending bị reject/cancel.
- Disconnect sau dispatch trước response: WRITE chuyển `UNKNOWN`.
- Reconnect không chạy lại WRITE cũ.
- Một transaction không bị command khác chen vào giữa.

### Phase 3 — RelayWriteService và interlock

**Công việc**
- Tách quyền điều khiển và business rules khỏi transport.
- Chuẩn hóa relay command result.
- Thêm WRITE + VERIFY.
- Chuyển main OFF/sub OFF thành transaction.
- Định nghĩa lại auto-restore theo policy an toàn.

**Acceptance criteria**
- Unauthorized request không tạo Modbus command.
- WRITE success + read-back match → `VERIFIED`.
- WRITE success + read-back mismatch → `VERIFY_FAILED`.
- Mất kết nối sau dispatch → `UNKNOWN`.
- Interlock đúng thứ tự và không có lệnh chen ngang.
- Không auto-restore nếu policy chưa bật/không thỏa điều kiện.

### Phase 4 — StateProjection

**Công việc**
- Tạo `applyPlcSnapshot()`.
- Decode room + coil projection từ cùng snapshot.
- Persist batch/transaction theo thay đổi.
- Emit domain event sau khi projection đã được cập nhật.
- Xử lý riêng lỗi persistence.

**Acceptance criteria**
- Cùng một snapshot cập nhật room state và relay state nhất quán.
- Không ghi DB/history/notification khi giá trị không đổi.
- DB lỗi không làm scheduler ngừng polling.
- Snapshot cũ từ generation cũ không ghi đè projection mới.

### Phase 5 — Polling và Realtime

**Công việc**
- Tách PollingService khỏi CommandQueue lifecycle.
- Phát event theo snapshot mới.
- Gửi initial snapshot khi Socket.IO client kết nối.
- Giữ payload compatibility.
- Thêm stale state và metrics.

**Acceptance criteria**
- Client mới nhận initial snapshot ngay sau khi được xác thực.
- Không broadcast toàn bộ state lặp mỗi 100 ms khi không có snapshot mới (trừ heartbeat riêng).
- Polling không tạo backlog khi PLC chậm.
- Frontend hiện tại hoạt động không cần sửa hoặc có migration được version hóa.

### Phase 6 — Integration, fault test và rollout

**Công việc**
- Chạy unit + integration tests.
- Test nhiều PLC song song.
- Test mất mạng ở từng thời điểm của transaction.
- Test restart backend, restart PLC, DB unavailable.
- Canary một PLC/floor trước, sau đó mở rộng.
- Chuẩn bị rollback theo từng phase.

**Acceptance criteria**
- Tất cả test bắt buộc pass.
- Không có WRITE replay ngoài ý muốn.
- Không có cross-PLC blocking.
- Có log/metrics đủ truy vết command.
- Có checklist vận hành và rollback.

---

## 12. Ma trận kiểm thử bắt buộc

| ID | Tình huống | Kết quả mong đợi |
|---|---|---|
| Q-01 | Enqueue WRITE A rồi B | Dispatch A trước B |
| Q-02 | Poll tick lặp trong lúc READ chưa xong | Chỉ một READ pending/in-flight cùng range |
| Q-03 | PLC offline trước khi WRITE dispatch | Reject/cancel, không giữ lệnh để chạy muộn |
| Q-04 | Socket rơi sau khi WRITE dispatch | Command `UNKNOWN`, không retry mù |
| Q-05 | Reconnect sau Q-04 | Không tự replay command cũ |
| Q-06 | Socket generation cũ phát close | Không thay đổi trạng thái generation mới |
| Q-07 | Queue đầy | Reject có mã lỗi, không tăng bộ nhớ vô hạn |
| R-01 | WRITE + read-back khớp | `VERIFIED` |
| R-02 | WRITE + read-back không khớp | `VERIFY_FAILED` |
| R-03 | Main OFF yêu cầu Sub OFF | Đúng thứ tự, không bị chen lệnh |
| R-04 | Mất kết nối giữa các bước interlock | Transaction không tiếp tục mù sau reconnect |
| S-01 | Snapshot thay đổi | Room và coil projection cùng được cập nhật |
| S-02 | Snapshot không đổi | Không phát history/notification trùng |
| S-03 | SQLite lỗi | Polling tiếp tục, lỗi persistence được ghi nhận |
| S-04 | Snapshot generation cũ đến muộn | Không ghi đè trạng thái mới |
| M-01 | Client Socket.IO mới kết nối | Nhận initial snapshot |
| M-02 | Không có snapshot mới | Không phát state payload lặp liên tục |
| P-01 | Một PLC offline, PLC khác online | PLC online vẫn polling/điều khiển bình thường |
| P-02 | Backend restart | Không restore relay nếu policy chưa cho phép |

---

## 13. Rủi ro và quyết định cần xác nhận

Các mục dưới đây cần được xác nhận bằng cấu hình, sơ đồ PLC hoặc hành vi vận hành thực tế trước khi chốt implementation:

1. **Mapping Modbus:** `writeSingleCoil` có thực sự điều khiển cùng output được phản ánh trong D101 hay không? Địa chỉ coil và bit output cần đối chiếu.
2. **VERIFY source:** dùng read coil hay holding register D101? Chọn nguồn phản ánh đúng logic PLC và xác nhận độ trễ cập nhật.
3. **Physical feedback:** có input feedback từ contactor/relay hay chỉ có output image?
4. **Interlock:** khi main OFF thành công nhưng sub OFF thất bại, trạng thái vận hành và thao tác khắc phục mong muốn là gì?
5. **Auto-restore:** có được phép tự bật lại relay sau restart backend/mất điện/reconnect hay không?
6. **API timeout:** frontend hiện tại chờ relay API trong bao lâu; có cần trả command ID để client theo dõi kết quả không?
7. **Polling load:** với cấu hình 100 ms hiện tại, thời gian READ thực tế, queue depth và tải của từng PLC có đáp ứng được không? Cần đo latency trước khi quyết định giữ hoặc thay đổi interval.

Không tự suy đoán các quyết định này trong code. Nếu chưa có xác nhận, chọn hành vi bảo thủ: không replay WRITE, không restore relay tự động, báo trạng thái unknown/stale rõ ràng.

---

## 14. Cấu trúc thư mục gợi ý

Đây là cấu trúc đích tham khảo; chỉ tạo module khi phase tương ứng bắt đầu:

```text
src/
  controllers/
  services/
    plc/
      PLCManager.js
      PlcScheduler.js
      PollingService.js
      command/
        Command.js
        TransactionExecutor.js
    relay/
      RelayWriteService.js
      RelayPolicy.js
    state/
      StateProjection.js
      plcSnapshotDecoder.js
    realtime/
      RealtimeGateway.js
    history/
    notification/
  repositories/
    RoomStateRepository.js
  domain/
    events/
    errors/
  utils/
  routes/
  middleware/
  database/
```

Không cần di chuyển toàn bộ file ngay lập tức. Có thể giữ tên module hiện tại và tách dần để giảm phạm vi diff.

---

## 15. Definition of Done

Một phase chỉ được coi là hoàn thành khi:

- [ ] Có unit test cho logic mới và test regression cho logic cũ.
- [ ] Có test lỗi mạng/timeout phù hợp với thay đổi.
- [ ] API và Socket.IO compatibility đã được kiểm tra.
- [ ] Không có đường gọi Modbus trực tiếp ngoài PLC Scheduler (trừ test/adapter được chỉ định).
- [ ] Log có commandId và PLC/floor để truy vết.
- [ ] Có cập nhật tài liệu vận hành và rollback.
- [ ] Code review xác nhận không có WRITE replay hoặc auto-restore ngoài policy.

---

## 16. Kết luận và thứ tự ưu tiên

**Đề xuất: triển khai refactor theo hướng incremental, không viết lại backend từ đầu.**

Ưu tiên cao nhất:
1. PLC connection generation + lifecycle an toàn.
2. Queue FIFO, in-flight READ coalescing, fail-fast và không replay WRITE.
3. WRITE + VERIFY và interlock transaction.
4. StateProjection theo snapshot.
5. Polling/Realtime event-driven và stale state.

Message broker, microservices hoặc thay database chưa giải quyết vấn đề coupling cốt lõi ở giai đoạn này; không đưa vào phạm vi hiện tại.

**Lưu ý trạng thái:** source baseline đã được đọc để lập kế hoạch; chưa chạy test suite, chưa triển khai code refactor và chưa xác minh mapping trên PLC phần cứng. Các kết quả trên cần được kiểm chứng trong Phase 0 trước khi triển khai các phase tiếp theo.
