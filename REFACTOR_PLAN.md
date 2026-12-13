# Kế hoạch refactor Modbus Backend — v2

## Cập nhật implementation

- **Baseline:** 49 test backend pass trước refactor; chưa xác nhận mapping bằng PLC vật lý.
- **Phase 1–5:** đã triển khai lifecycle generation-safe, timeout/backoff có jitter, command queue giới hạn/FIFO/deadline, transaction relay WRITE+VERIFY/interlock, snapshot projection, PollingService riêng và realtime theo snapshot.
- **Phase 6 local:** toàn bộ 79 test backend pass; canary floor 2–3 đã chạy bằng DB clone đã khử dữ liệu nhạy cảm, HTTP chỉ bind loopback. Một lệnh main ON được ủy quyền đã trả `VERIFIED`, API đọc lại `on`, và người vận hành xác nhận đèn phòng thử sáng; relay write/auto-restore được tắt lại trước khi dừng canary theo yêu cầu. Hiện không còn kết nối PLC từ máy này.
- **Giới hạn còn lại:** mới xác minh một thao tác main relay tại một phòng; chưa kiểm tra relay/floor khác, restart/DB outage/rollback. D101 read-back không tự chứng minh contactor/tải điện ở các điểm khác.

> **Trạng thái:** Refactor code Phase 1–5 hoàn tất; Phase 6 còn các bước phụ thuộc thiết bị/môi trường thật.
> **Phạm vi:** Backend Node.js điều khiển và giám sát PLC Modbus TCP, relay phòng, polling D100/D101, SQLite và Socket.IO.  
> **Baseline source:** nhánh `v4.1`. Tài liệu ban đầu được dùng làm kế hoạch; trạng thái implementation hiện tại được ghi ở đầu tài liệu và trong từng phase bên dưới.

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
7. Sau mỗi lần polling PLC thành công, cập nhật StateProjection và phát Socket.IO snapshot của PLC/tầng đó; không phụ thuộc việc trạng thái có thay đổi hay không.
8. Chỉ ghi lịch sử/trạng thái cần lưu xuống SQLite khi phát hiện thay đổi thực sự; polling không đổi không tạo bản ghi DB mới.
9. Có kiểm thử cho lỗi mạng, reconnect, timeout, xác minh trạng thái và nhiều PLC độc lập.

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


### 2.1 Đối chiếu cấu hình theo source code nhánh v4.1

Phần này mô tả **giá trị mặc định, validation và cách áp dụng được định nghĩa trong source code**. Các giá trị được lưu trong SQLite runtime có thể được thay đổi qua Settings; tài liệu không giả định giá trị DB thực tế nếu source không quy định.

#### A. Polling interval — phân biệt polling với broadcast

| Vị trí source | Giá trị / hành vi |
|---|---|
| `src/utils/configLoader.js` | Fallback `app.polling_interval = 500` ms |
| `src/database/seed.js` | Seed `app.polling_interval = 500` ms bằng `INSERT OR IGNORE` |
| `src/controllers/systemSettingsController.js` | API Settings chấp nhận `polling_interval` từ 50 đến 60000 ms |
| `src/services/commandQueue.js` | Khởi tạo `readInterval` từ `config.app.polling_interval || 500`; timer polling dùng giá trị này |
| `src/controllers/systemSettingsController.js` | Khi cập nhật polling, gọi `commandQueue.updatePollingInterval()` để refresh polling các floor đang chạy |
| `src/services/monitorService.js` | Broadcast `roomStateUpdate` và `plcStatus` mỗi **100 ms**; đây là chu kỳ gửi WebSocket, không phải chu kỳ đọc Modbus |

Do đó, source hiện định nghĩa fallback/seed polling là **500 ms**, còn API cho phép cấu hình **100 ms** (và các giá trị khác trong khoảng 50–60000 ms). Nếu Settings được lưu là 100 ms thì CommandQueue sẽ poll ở 100 ms sau khi ConfigLoader load giá trị đó. Không được nhầm timer broadcast 100 ms trong MonitorService với polling Modbus.

Khi refactor, phải giữ khả năng cấu hình polling động như hiện tại; không hard-code 500 ms hay 100 ms vào PollingService. Giá trị mặc định/seed 500 ms chỉ nên thay đổi nếu có quyết định thay đổi default riêng. Không được ghi đè giá trị Settings người dùng đã lưu.

**Hành vi READ queue hiện tại:** queue kiểm tra READ đang nằm trong hàng đợi trước khi thêm READ mới. Khi một READ đã được lấy ra thực thi, nó không còn trong mảng queue; vì vậy có thể tồn tại đồng thời một READ đang in-flight và một READ pending. Cơ chế hiện tại không tích lũy vô hạn READ pending cùng floor, nhưng chưa coalesce được READ in-flight. Refactor nên theo dõi pending + in-flight và coalesce theo PLC/register range.

#### B. System settings (`system_configs`)

| Setting | Fallback trong source | Validation API | Cách áp dụng theo source |
|---|---:|---|---|
| `app.port` | 3000 | 1–65535 | Server listen khi khởi động; đổi port yêu cầu restart |
| `app.polling_interval` | 500 ms | 50–60000 ms | Hot reload; cập nhật polling timer qua `updatePollingInterval()` |
| `app.interlock_enabled` | true | Boolean | Config reload; RelayService đọc khi xử lý relay |
| `app.write_relay_enabled` | true | Boolean | Config reload; RelayService đọc khi xử lý relay |
| `app.auto_restore_relays` | false | Boolean | Config reload; connected handler kiểm tra khi PLC connect |
| `app.http_keep_alive_timeout` | 60000 ms | 1000–300000 ms | HTTP server property set khi khởi động; API đánh dấu restartRequired |
| `app.cors_origins` | localhost:3000, localhost:3001 | Mảng origin HTTP/HTTPS hợp lệ | Config reload; corsPolicy đọc config khi xử lý origin |
| `rateLimit.windowMs` | 60000 ms | 1000–3600000 ms | Limiter khởi tạo từ config; thay đổi được API đánh dấu restartRequired |
| `rateLimit.maxRequests` | 100 | 1–100000 | Limiter khởi tạo từ config; thay đổi được API đánh dấu restartRequired |
| `reconnect.initialDelay` | 2000 ms | 100–300000 ms | PLCManager đọc config khi lập lịch reconnect |
| `reconnect.maxDelay` | 30000 ms | 100–3600000 ms; phải >= initialDelay | PLCManager đọc config khi lập lịch reconnect |
| `reconnect.backoffMultiplier` | 1.5 | 1–10 | PLCManager đọc config khi lập lịch reconnect |
| `notifications.telegram.enabled` | false | Boolean | NotificationService được reload khi cập nhật Settings |
| `notifications.telegram.bot_token` | rỗng | Kiểm tra định dạng token | Lưu DB; Settings response chỉ trả token đã mask |
| `notifications.telegram.chat_id` | rỗng | Text tối đa 128 ký tự; bắt buộc khi bật Telegram | NotificationService được reload |
| `notifications.email.enabled` | false | Boolean | NotificationService được reload |
| `notifications.email.service` | gmail | Text tối đa 255 ký tự | NotificationService được reload |
| `notifications.email.user` | rỗng | Email hợp lệ khi bật | NotificationService được reload |
| `notifications.email.password` | rỗng | Text tối đa 255 ký tự | Settings response chỉ trả cờ đã cấu hình, không trả password |
| `notifications.email.to` | rỗng | Email hợp lệ khi bật | NotificationService được reload |
| `notifications.stateTransitions.*` | Message mặc định trong seed | Transition phải tồn tại; message tối đa 500 ký tự | NotificationService reload message map |

**Các điểm config cần lưu ý từ source:**
1. `rateLimit.windowMs` và `rateLimit.maxRequests` không hot reload limiter trong process hiện tại; API đã tính chúng vào `restartRequired`. Tài liệu v2 trước ghi thiếu điểm này, đã sửa.
2. `timings.write_verification_wait=50`, `timings.queue_busy_retry=100`, `timings.modbus_retry_wait=500` có trong `configLoader.js`, nhưng các service đã rà soát không sử dụng các giá trị này. Chúng hiện là config khai báo nhưng chưa có tác dụng trong luồng runtime; không mô tả chúng như delay đang hoạt động.
3. `cors_origins` được đọc qua `corsPolicy` từ config hiện tại; sau `config.reload()`, policy sử dụng danh sách mới.
4. `app.http_keep_alive_timeout` được gán vào HTTP server lúc khởi động; thay đổi yêu cầu restart. API đã đánh dấu restartRequired cho trường này và port.
5. Rate limit đăng nhập (`authLimiter`) đang hard-code 15 phút / 10 request, tách biệt với hai setting rate limit toàn cục.

#### C. PLC configuration (`plcs`)

Schema và seed xác định các trường:
- `floor`: khóa tầng.
- `ip`: địa chỉ PLC.
- `port`: seed 502.
- `slave_id`: seed 1.
- `timeout`: seed 3000 ms.
- `start_address`: seed 100.
- `register_count`: seed 2.
- `is_active`: chỉ PLC active được ConfigLoader nạp vào danh sách kết nối.

Validation trong `parsePlcPayload()`:
- IP hợp lệ IPv4/IPv6.
- Port: 1–65535.
- Slave ID: 1–247.
- Timeout: 100–60000 ms.
- Start address: 0–65535.
- Register count: 1–125 và không vượt address space 65536.

Khi tạo/cập nhật PLC, ConfigService ghi DB, ConfigLoader reload và PLCManager reconfigure kết nối tầng tương ứng. Giá trị IP seed tầng 2–7 lần lượt là `192.168.10.242` đến `192.168.10.247`; đây chỉ là dữ liệu khởi tạo trong source.

#### D. Room và Modbus mapping (`rooms`)

Schema lưu `room_number`, `floor`, `y_main_coil`, `y_sub_coil`, `x_input`, `y_output_main`, `y_output_sub`, `description`, `is_active`, `show_in_ui`. ConfigLoader chỉ nạp room có `is_active = 1`.

Validation trong `parseRoomPayload()`:
- Room number: 1–8 chữ số, không bắt đầu bằng 0.
- Floor: 1–99.
- Coil address: 0–65535.
- Input/output bit: 0–15.
- Description tối đa 200 ký tự.
- `is_active`, `show_in_ui`: 0 hoặc 1.

Seed mapping ban đầu cho mỗi tầng 6 phòng:
- Main coil 501–506; sub coil 509–514.
- X input bit 0–5.
- D101 main output bit 0–5; sub output bit 8–13.

Đây là mapping mẫu seed; source runtime lấy mapping từ DB. Không được hard-code mapping seed trong các service mới.

#### E. Environment và Docker

Theo `.env.example` và các điểm đọc environment trong source:
- `NODE_ENV`: mặc định tài liệu mẫu là production.
- `JWT_SECRET`: bắt buộc, tối thiểu 32 ký tự.
- `JWT_ISSUER`, `JWT_AUDIENCE`, `ACCESS_TOKEN_TTL_SECONDS`.
- `INITIAL_ADMIN_USERNAME`, `INITIAL_ADMIN_PASSWORD`: bootstrap tài khoản.
- `REFRESH_TOKEN_COOKIE_NAME`, `REFRESH_TOKEN_COOKIE_SECURE`.
- `API_KEY`: tùy chọn; nếu đặt phải đạt độ dài tối thiểu 32 ký tự.
- `BACKEND_DATA_DIR`, `BACKEND_LOGS_DIR`, `LOG_TO_FILE`, `LOG_LEVEL`.
- Không có environment variable polling trong `.env.example`; polling lấy từ system config trong SQLite.
- Compose khai báo port, persistent data/log volumes, external Docker network và image/build. Các giá trị Compose là cấu hình triển khai, không phải system settings của ứng dụng.

#### F. Nguồn cấu hình và precedence

| Nhóm | Nguồn source sử dụng |
|---|---|
| System settings | SQLite `system_configs`; fallback nằm trong ConfigLoader |
| PLC connection | SQLite `plcs`; chỉ bản ghi active được nạp |
| Room mapping | SQLite `rooms`; chỉ bản ghi active được nạp |
| Secret/auth bootstrap/log paths | Environment |
| Container port/volume/network/image | Docker Compose |
| Timing constants | `configLoader.js`; hiện chưa thấy consumer trong các service được rà soát |

Phần này được lập từ source code nhánh `v4.1`; không yêu cầu truy cập DB production hoặc `.env` đang chạy để hoàn thiện tài liệu kiến trúc. Các giá trị seed/fallback được ghi rõ là seed/fallback, không khẳng định đó là giá trị đã lưu trong mọi database.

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

Mỗi lần polling PLC thành công, backend áp dụng snapshot vào StateProjection rồi phát Socket.IO snapshot tương ứng cho PLC/tầng đó, kể cả khi dữ liệu không đổi. Nhờ vậy frontend luôn nhận được lần đọc mới nhất theo chu kỳ polling.

Việc phát Socket.IO và ghi Database là hai việc độc lập:
- Socket.IO: phát sau mỗi polling thành công.
- Database/history: chỉ ghi khi phép so sánh snapshot phát hiện thay đổi thực sự.
- Polling thất bại hoặc PLC offline: không phát snapshot dữ liệu giả; cập nhật/phát riêng trạng thái kết nối nếu có thay đổi.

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
5. Cập nhật projection trong RAM và ghi nhận timestamp lần đọc thành công.
6. Nếu có thay đổi, ghi các thay đổi cần lưu xuống SQLite theo batch/transaction và phát domain event phục vụ history/notification.
7. Nếu không có thay đổi, bỏ qua thao tác ghi DB/history.
8. Sau mỗi lần polling thành công, phát Socket.IO snapshot của PLC/tầng đó, bất kể có thay đổi hay không.

Không gọi `updateRoomState()` và `updateCoilState()` độc lập cho cùng một snapshot theo cách tạo ra hai luồng cập nhật không đồng bộ.

### 7.3 Tính nhất quán và lỗi SQLite

- Snapshot mới là dữ liệu observed mới nhất; lỗi DB không được làm scheduler ngừng polling.
- Ghi log rõ lỗi persistence và có metric/health signal.
- Xác định rõ API đọc state trả RAM projection hay dữ liệu DB; không trộn hai nguồn.
- Chỉ ghi DB/history khi có transition thực sự; không tạo bản ghi mới cho mỗi poll nếu giá trị không đổi.
- Notification nghiệp vụ chỉ gửi khi có transition phù hợp, không gửi lặp ở mỗi poll.
- Socket.IO vẫn phát sau mỗi polling thành công, kể cả khi không có transition.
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
- Không hard-code polling interval. Giữ cơ chế cấu hình động hiện tại: source fallback/seed là 500 ms, Settings API cho phép 50–60000 ms và CommandQueue nhận giá trị từ ConfigLoader. Chu kỳ 100 ms trong MonitorService là broadcast WebSocket hiện tại ở baseline v4.1, không phải polling PLC.
- Chu kỳ cấu hình theo PLC.
- Không tạo READ mới nếu cùng range đang pending/in-flight.
- Đo thời gian đọc và bỏ tick khi quá tải thay vì tạo backlog.
- Mỗi polling thành công tạo một snapshot mới, cập nhật StateProjection và chuyển tiếp snapshot cho RealtimeGateway.
- Polling thất bại/PLC offline không phát snapshot thành công; trạng thái kết nối được phát qua `plcStatus` khi có thay đổi.

### RealtimeGateway
- Phát event snapshot (`roomStateUpdate` theo contract hiện tại) sau **mỗi polling thành công**, kể cả khi dữ liệu không thay đổi.
- Snapshot nên giới hạn theo PLC/tầng vừa được poll, tránh phát toàn bộ dữ liệu của tất cả PLC trong mỗi tick.
- Gửi snapshot hiện tại ngay khi client kết nối/xác thực thành công để client không phải đợi chu kỳ polling kế tiếp.
- Phát `plcStatus` khi trạng thái kết nối/queue thay đổi.
- Giữ nguyên tên event và shape payload hiện tại trong giai đoạn tương thích; nếu cần thay đổi, version hóa hoặc triển khai backward-compatible.
- Không cần thêm revision/delta-event/reconciliation protocol phức tạp ở giai đoạn này. Socket.IO snapshot định kỳ cộng với snapshot khi kết nối lại là cơ chế đồng bộ đơn giản được chọn.
- Có thể giữ heartbeat riêng nếu cần phát hiện client connection; heartbeat không thay thế snapshot polling.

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

**Trạng thái implementation:** baseline test chạy trước refactor (49/49 pass); API relay giữ endpoint cũ và chỉ bổ sung `verificationStatus`/`commandId`, event `roomStateUpdate` giữ nguyên tên và các field `roomStates`, `coilStates`, `queueStatus`, `timestamp`. Frontend hiện tại đọc các field này và dùng trạng thái connected từ `connected`/`tcpConnected`. Mapping vật lý và payload từ thiết bị thật chưa được xác minh.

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

**Trạng thái implementation:** hoàn tất trong code và có test socket timeout, obsolete generation, backoff jitter/stable window. Một READ timeout không tự đóng TCP socket; sau 2 READ timeout liên tiếp mới yêu cầu reconnect, còn một lệnh Modbus thành công reset bộ đếm. Lỗi kết nối cứng và lỗi WRITE vẫn xử lý ngay; WRITE không được tự phát lại.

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

**Trạng thái implementation:** hoàn tất trong code và có test FIFO, queue limit, deadline, coalesce READ pending/in-flight, disconnect fail-fast, `UNKNOWN` cho lệnh đã dispatch và floor isolation. Mỗi command có ID/correlation ID, PLC, source, deadline, generation, trạng thái và duration.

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

**Trạng thái implementation:** hoàn tất trong code và có test VERIFIED, VERIFY_FAILED, interlock transaction atomic. Auto-restore vẫn opt-in (`auto_restore_relays` mặc định false); khi bật, mỗi kết nối đọc/reconcile snapshot trước rồi mới restore; mỗi relay restore cũng phải VERIFY.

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

**Trạng thái implementation:** `StateManager.applyPlcSnapshot()` áp dụng đồng bộ room/coil state trong RAM, persist changed rows trong transaction, bỏ qua generation cũ và giữ polling chạy khi SQLite lỗi.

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

**Trạng thái implementation:** `PollingService` sở hữu timer; tick trùng bị bỏ/coalesce. Mỗi poll/read-back thành công phát snapshot theo floor; client socket đã qua xác thực nhận snapshot hiện tại khi kết nối. `plcStatus` có lifecycle/freshness và chỉ phát lại khi trạng thái ổn định thay đổi.

**Công việc**
- Tách PollingService khỏi CommandQueue lifecycle.
- Phát event theo snapshot mới.
- Gửi initial snapshot khi Socket.IO client kết nối.
- Giữ payload compatibility.
- Thêm stale state và metrics.

**Acceptance criteria**
- Client mới nhận initial snapshot ngay sau khi được xác thực.
- Sau mỗi polling thành công, client nhận snapshot của PLC/tầng tương ứng; không phát snapshot cho PLC không có lần đọc thành công mới.
- Polling không tạo backlog khi PLC chậm.
- Frontend hiện tại hoạt động không cần sửa hoặc có migration được version hóa.

### Phase 6 — Integration, fault test và rollout

**Trạng thái implementation:** toàn bộ 79 test backend pass; canary floor 2–3 đã chạy trong process local với DB clone và HTTP loopback-only. Một relay main ON đã trả `VERIFIED`, API đọc lại `on`, và người vận hành xác nhận đèn sáng; relay write/auto-restore đã tắt lại trước khi backend canary được dừng theo yêu cầu. Hiện canary không chạy và không còn Modbus TCP session từ máy này. Còn kiểm tra relay/floor khác, restart/DB outage và rollback thực tế.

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
| R-04 | Mất kết nối giữa các bước interlock | `UNKNOWN`, transaction dừng và WRITE kế tiếp không được dispatch (đã có unit test; phần cứng cần kiểm tra ở Phase 6) |
| S-01 | Snapshot thay đổi | Room và coil projection cùng được cập nhật |
| S-02 | Snapshot không đổi | Vẫn phát Socket.IO snapshot; không ghi DB/history và không gửi notification transition trùng |
| S-03 | SQLite lỗi | Polling tiếp tục, lỗi persistence được ghi nhận |
| S-04 | Snapshot generation cũ đến muộn | Không ghi đè trạng thái mới |
| M-01 | Client Socket.IO mới kết nối | Nhận initial snapshot |
| M-02 | Polling thành công liên tục | Mỗi lần polling thành công phát một snapshot cho PLC/tầng tương ứng |
| M-03 | Polling thất bại/PLC offline | Không phát snapshot dữ liệu giả; phát connection status khi trạng thái đổi |
| P-01 | Một PLC offline, PLC khác online | PLC online vẫn polling/điều khiển bình thường |
| P-02 | Backend restart | Không restore relay nếu policy chưa cho phép |

---

## 13. Rủi ro và quyết định cần xác nhận

Các mục dưới đây cần được xác nhận bằng cấu hình, sơ đồ PLC hoặc hành vi vận hành thực tế trước khi chốt implementation:

Snapshot DB thử nghiệm khai báo vùng holding-register từ địa chỉ 100 với số lượng 2; người dùng xác nhận D100/D101 có trên PLC. Điều này xác nhận vùng địa chỉ, chưa xác nhận ý nghĩa từng bit hoặc phản hồi vật lý.

**Đối chiếu logic từ snapshot DB (không phải xác minh phần cứng):** 5 PLC active và 35 phòng active đều có state row cùng mapping đầy đủ; các bit output D101 không trùng nhau, và coil address với output-bit mapping nhất quán theo từng floor. Điều này xác nhận cấu hình DB nội bộ tự nhất quán, không chứng minh PLC thực tế ánh xạ output hoặc có feedback contactor.

1. **Mapping Modbus:** `writeSingleCoil` có thực sự điều khiển cùng output được phản ánh trong D101 hay không? Địa chỉ coil và bit output cần đối chiếu với sơ đồ PLC.
2. **VERIFY source:** hiện implementation đọc holding-register D101. Cần xác nhận đây là nguồn phản ánh đúng logic PLC và xác nhận độ trễ cập nhật.
3. **Physical feedback:** có input feedback từ contactor/relay hay chỉ có output image?
4. **Interlock:** khi main OFF thành công nhưng sub OFF thất bại, trạng thái vận hành và thao tác khắc phục mong muốn là gì?
5. **Auto-restore:** có được phép tự bật lại relay sau restart backend/mất điện/reconnect hay không?
6. **API timeout:** frontend hiện tại chờ relay API trong bao lâu; có cần trả command ID để client theo dõi kết quả không?
7. **Polling load:** đánh giá interval được cấu hình (API cho phép 50–60000 ms) so với Modbus READ latency, queue depth và tải PLC. Phân biệt interval polling trong CommandQueue với broadcast 100 ms của MonitorService.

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

- [x] Có unit test cho logic mới và test regression cho logic cũ.
- [x] Có test lỗi mạng/timeout phù hợp với thay đổi.
- [x] API và Socket.IO compatibility đã được kiểm tra.
- [x] Không có đường gọi Modbus trực tiếp ngoài PLC Scheduler/PLC adapter.
- [x] Log có commandId và PLC/floor để truy vết.
- [x] Có cập nhật tài liệu vận hành và rollback.
- [x] Đã rà soát code/tests: không có WRITE replay; auto-restore mặc định tắt và chỉ chạy theo policy.

**Trạng thái hiện tại:** các kiểm tra code-level và canary đọc-only đã hoàn tất/đang chạy theo phạm vi ghi ở Phase 6. Đây chưa phải xác nhận production: mapping relay/feedback vật lý, fault test restart/DB outage, WRITE/VERIFY có giám sát và rollback vẫn chưa hoàn tất.

---

## 16. Kết luận và thứ tự ưu tiên

**Đề xuất: triển khai refactor theo hướng incremental, không viết lại backend từ đầu.**

Ưu tiên cao nhất:
1. PLC connection generation + lifecycle an toàn.
2. Queue FIFO, in-flight READ coalescing, fail-fast và không replay WRITE.
3. WRITE + VERIFY và interlock transaction.
4. StateProjection theo snapshot; chỉ persist khi có thay đổi.
5. Polling/Realtime: phát snapshot sau mỗi polling thành công, còn DB chỉ ghi khi trạng thái thay đổi.

Message broker, microservices hoặc thay database chưa giải quyết vấn đề coupling cốt lõi ở giai đoạn này; không đưa vào phạm vi hiện tại.

## 17. Checklist rollout và rollback production

Các bước này chỉ dành cho người vận hành có quyền truy cập hệ thống và PLC. Không thực hiện lệnh đóng/cắt relay trên môi trường thật nếu chưa có phê duyệt vận hành và xác nhận mapping phần cứng.

### Trước canary

- [ ] Đối chiếu địa chỉ coil, D100/D101, bit mapping và nguồn read-back với sơ đồ PLC/nhà cung cấp; xác nhận read-back là output image hay feedback vật lý.
- [ ] Sao lưu cấu hình và SQLite DB; ghi lại phiên bản backend hiện tại, trạng thái relay/PLC và phương án quay lại artifact trước đó.
- [ ] Chọn một PLC/floor đại diện trong cửa sổ bảo trì; xác nhận có người vận hành theo dõi tại chỗ.
- [ ] Giữ `auto_restore_relays` tắt; chỉ bật điều khiển relay khi đã được phê duyệt và mapping đã xác minh.
- [ ] Xác nhận authentication/authorization hoạt động và các client hiện tại tương thích API/event trước triển khai.

### Trong và sau canary

- [ ] Theo dõi `plcStatus`, lifecycle state, `snapshotStale`, queue depth, timeout/reconnect, `UNKNOWN` và `VERIFY_FAILED`.
- [x] Kiểm tra trạng thái đọc được và relay main của một phòng canary; người vận hành xác nhận đèn sáng. Kết quả không chứng minh các relay/floor khác hoặc contactor nếu không có feedback riêng.
- [ ] Kiểm tra restart backend/PLC và DB outage trong test environment; xác nhận reconnect không phát lại WRITE cũ.
- [ ] Dừng mở rộng nếu mapping sai, snapshot stale kéo dài, verify mismatch, kết quả WRITE unknown không được xử lý, hoặc reconnect/queue bất ổn.
- [ ] Chỉ mở rộng sang floor tiếp theo sau khi người vận hành ký xác nhận canary và lưu lại log/command ID liên quan.

### Rollback

1. Tạm dừng điều khiển relay theo quy trình vận hành và tắt `write_relay_enabled` nếu có thể thực hiện an toàn qua cấu hình.
2. Dừng phiên bản backend mới và triển khai lại artifact phiên bản trước theo quy trình release của môi trường.
3. Giữ nguyên DB/config hiện tại để điều tra; chỉ khôi phục backup khi đã đánh giá ảnh hưởng schema/dữ liệu và được phê duyệt.
4. Đảm bảo auto-restore vẫn tắt. Sau khi backend cũ khởi động, đọc lại trạng thái PLC trước khi cho phép lệnh điều khiển; không replay các lệnh từng trả `UNKNOWN`.
5. Đối chiếu trạng thái ứng dụng với trạng thái PLC/feedback vật lý, kiểm tra log và xác nhận polling/API/Socket.IO ổn định trước khi kết thúc rollback.

Rollback phần mềm không tự đưa relay/tải về trạng thái an toàn; thao tác vật lý phải theo quy trình an toàn tại cơ sở.
