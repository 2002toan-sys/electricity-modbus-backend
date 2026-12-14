# Kế hoạch refactor luồng Modbus, polling và relay

> **Trạng thái:** Đề xuất để rà soát; chưa triển khai code.
> **Phạm vi:** Backend Hotel Modbus System; tập trung vào quản lý kết nối PLC, queue Modbus, polling, ghi relay, cập nhật RAM/SQLite và WebSocket.

## 1. Mục tiêu

- Tách trách nhiệm polling và điều khiển relay thành các service riêng.
- Giữ một kết nối và một queue điều phối lệnh độc lập cho mỗi PLC.
- Đảm bảo lệnh ghi relay được ưu tiên; lệnh ghi luôn đi cùng bước xác minh.
- Phát dữ liệu polling realtime qua WebSocket sau mỗi lần đọc thành công.
- Chỉ ghi trạng thái hiện tại vào SQLite khi dữ liệu thay đổi; chỉ tạo history/notification khi có chuyển trạng thái nghiệp vụ.
- Xử lý mất kết nối theo chính sách fail-fast: không tự thực thi lại lệnh ghi cũ sau reconnect.

## 2. Quyết định đã thống nhất

1. **Mỗi PLC có kết nối và queue riêng.** PLC ở tầng khác vẫn hoạt động bình thường khi một PLC mất kết nối.
2. **Polling đọc hai holding register** chứa các bit X/Y; không polling coils riêng nếu hai register này đã cung cấp đủ dữ liệu cần dùng.
3. **WRITE được ưu tiên hơn polling đang chờ.** Một giao dịch Modbus đang chạy không thể bị ngắt giữa chừng; WRITE được chọn ngay sau khi giao dịch đó kết thúc.
4. **WRITE và VERIFY là một công việc liền mạch:** `WRITE → đọc lại hai register → xác nhận bit đầu ra`. Không cho lệnh khác chen vào giữa.
5. WRITE có thứ tự FIFO. Polling thường chỉ chạy khi không còn WRITE đang chờ.
6. Sau mỗi lần polling thành công:
   - Cập nhật trạng thái trong RAM.
   - Phát dữ liệu realtime qua WebSocket, kể cả khi giá trị không đổi.
   - Chỉ ghi snapshot hiện tại vào SQLite nếu có thay đổi.
   - Chỉ ghi history/tạo notification nếu trạng thái nghiệp vụ chuyển đổi.
7. Khi PLC mất kết nối:
   - WRITE đang chờ bị trả lỗi và không được replay sau reconnect.
   - WRITE đang thực thi mà chưa xác minh được trả kết quả **không xác định/chưa xác minh**.
   - READ đang chờ bị bỏ; không để polling tích tụ trong lúc mất kết nối.
   - Sau reconnect, đọc dữ liệu mới để cập nhật RAM/WebSocket rồi mới tiếp tục polling.

## 3. Kiến trúc mục tiêu

```text
PollingService ───── READ 2 registers ───┐
                                         ├─> Queue riêng theo PLC ─> PLC connection
RelayWriteService ── WRITE + VERIFY ─────┘                            │
                                                                      └─> Poll sample
                                                                            │
                                                           State projection / StateManager
                                                            ├─ cập nhật RAM
                                                            ├─ SQLite nếu changed
                                                            ├─ history/notification nếu state đổi
                                                            └─ WebSocket mỗi poll thành công
```

### Trách nhiệm các thành phần

- **PLCManager:** tạo/đóng kết nối, theo dõi trạng thái, lên lịch reconnect cho từng PLC.
- **PLC command queue/scheduler:** tuần tự hóa mọi lệnh trên cùng kết nối; chọn WRITE trước poll; xử lý timeout, queue và callback.
- **PollingService:** lập lịch poll hai register cho mỗi PLC; không tạo poll trùng khi poll cùng loại đang chờ hoặc đang chạy.
- **RelayWriteService:** kiểm tra quyền/interlock và gửi công việc WRITE+VERIFY vào queue của PLC tương ứng.
- **State projection/StateManager:** giải mã register thành trạng thái phòng, cập nhật RAM, so sánh thay đổi và điều phối ghi SQLite.
- **Realtime gateway:** phát snapshot poll thành công qua WebSocket; không chặn queue Modbus bằng các tác vụ phụ.

Event nội bộ có thể dùng để nối state projection với history/notification/realtime, ví dụ `PlcSnapshotReceived` và `RoomStateChanged`. Event bus chỉ là cơ chế tách module trong tiến trình hiện tại, không phải message broker hay event sourcing.

## 4. Chính sách ưu tiên và tải queue

- Dùng hàng đợi WRITE ưu tiên riêng hoặc scheduler tương đương; giữ FIFO giữa các WRITE.
- Không dùng `unshift()` đơn giản cho WRITE: cách đó làm lệnh mới nhất chạy trước và đảo thứ tự.
- WRITE+VERIFY được xem là một đơn vị không thể chen ngang.
- Poll được coalesce: tối đa một poll cùng loại đang chờ/đang chạy cho mỗi PLC; không tích lũy poll cũ.
- Nếu WRITE đến trong lúc poll đang chạy, để poll hoàn tất hoặc timeout, sau đó chạy WRITE trước poll kế tiếp.
- Queue WRITE cần giới hạn độ dài/thời gian chờ và trả lỗi rõ khi quá tải; không được bỏ lệnh ghi âm thầm.
- Theo dõi thời điểm poll thành công cuối cùng để dashboard có thể đánh dấu dữ liệu stale nếu lượng WRITE liên tục làm poll bị trì hoãn.

## 5. Mất kết nối và reconnect

### Khi phát hiện PLC mất kết nối

1. Đánh dấu PLC disconnected và chặn dispatch lệnh mới.
2. Dừng lịch polling của PLC đó, xóa READ đang chờ.
3. Trả lỗi một lần cho từng WRITE đang chờ rồi xóa chúng; không giữ để chạy muộn.
4. Nếu kết nối rớt trong WRITE hoặc trước khi VERIFY hoàn tất, trả trạng thái chưa xác minh. Không tự retry WRITE.
5. Lên lịch reconnect đúng một lần cho PLC đó.

### Khi kết nối lại

1. Xác nhận socket/client mới là kết nối hiện hành.
2. Thực hiện một poll ngay để lấy trạng thái phần cứng mới nhất.
3. Cập nhật RAM, SQLite nếu thay đổi và phát WebSocket.
4. Khởi động lại polling định kỳ.
5. Không phục hồi các WRITE cũ từ queue.

PLCManager hiện có exponential backoff với delay cấu hình được, mặc định tăng từ 2 giây đến tối đa 30 giây. Khi refactor cần bổ sung/kiểm chứng:

- Timeout rõ ràng cho bước thiết lập TCP; listener `timeout` cần đi kèm việc cấu hình timeout thực tế.
- Error/close phải cập nhật trạng thái và lên lịch reconnect idempotent, không tạo nhiều timer reconnect.
- Chỉ reset backoff sau khi kết nối ổn định, tránh reconnect chập chờn liên tục quay về delay ban đầu.
- Dùng generation/token cho socket nếu cần để bỏ qua sự kiện đến muộn từ kết nối cũ.
- Phát trạng thái kết nối cho dashboard và lưu thời điểm poll thành công cuối.

### Lưu ý về khôi phục relay

Backend hiện có `auto_restore_relays`. Quyết định “reconnect chỉ poll, không replay WRITE” không bao gồm tự khôi phục relay. Nếu vẫn muốn tự khôi phục, cần giữ nó như một policy riêng, được bật rõ ràng, có log và VERIFY; không trộn với queue cũ hoặc retry ngầm.

## 6. Các bước refactor

### Giai đoạn 0 — Baseline và hợp đồng

- Ghi nhận API relay, payload Socket.IO, mapping hai register và mapping bit cho từng phòng.
- Bổ sung/đảm bảo test baseline cho queue, PLC connection, reconnect, state persistence và WebSocket.

**Điều kiện qua bước:** hợp đồng API/Socket.IO được xác định; mapping PLC được xác minh trên thiết bị hoặc dữ liệu tích hợp.

### Giai đoạn 1 — Chuẩn hóa kết nối và trạng thái PLC

- Chuẩn hóa lifecycle `connecting / connected / disconnected / reconnecting / stopped`.
- Thêm timeout kết nối và bảo đảm error/close không tạo reconnect trùng.
- Tách lỗi hiện tại/không xác minh khỏi lỗi chắc chắn không ghi thành công.

**Điều kiện qua bước:** mất một PLC không ảnh hưởng queue hoặc kết nối của PLC khác; reconnect được kiểm soát và quan sát được.

### Giai đoạn 2 — Queue ưu tiên và WRITE+VERIFY

- Thay queue WRITE kiểu LIFO bằng FIFO ưu tiên.
- Gói WRITE và VERIFY thành một job nguyên tử.
- Thêm fail-fast: fail toàn bộ WRITE đang chờ khi PLC disconnect, dọn READ, callback đúng một lần, không replay sau reconnect.
- Coalesce poll bao gồm cả trạng thái đang thực thi; giới hạn queue và timeout của command.

**Điều kiện qua bước:** WRITE chạy trước poll đang chờ; VERIFY ngay sau WRITE; không có WRITE cũ chạy sau reconnect.

### Giai đoạn 3 — Tách PollingService và RelayWriteService

- PollingService chỉ lập lịch và yêu cầu đọc hai register.
- RelayWriteService chỉ điều phối lệnh điều khiển và xử lý kết quả xác minh.
- Cả hai dùng chung scheduler/queue theo PLC; không gọi Modbus song song trên cùng socket.

**Điều kiện qua bước:** service độc lập về trách nhiệm nhưng không phá tính tuần tự của Modbus.

### Giai đoạn 4 — Snapshot, RAM, SQLite và WebSocket

- Chuẩn hóa một luồng xử lý sample polling cho cả poll thường và poll VERIFY.
- Cập nhật RAM trước khi phát WebSocket.
- Phát snapshot sau mọi lần đọc thành công; ghi snapshot SQLite chỉ khi changed.
- Ghi history/notification theo chuyển trạng thái nghiệp vụ, không theo từng chu kỳ poll.
- Giữ snapshot ban đầu khi client WebSocket kết nối; không để Socket.IO làm chậm queue Modbus.

**Điều kiện qua bước:** dashboard nhận dữ liệu mới mỗi poll; dữ liệu không đổi không làm SQLite/history/notification tăng liên tục.

### Giai đoạn 5 — Tích hợp, fault injection và triển khai

- Kiểm thử PLC ngắt kết nối lúc idle, đang poll, sau WRITE trước VERIFY và khi có nhiều WRITE đang chờ.
- Triển khai theo từng bước, theo dõi command latency, verify failures, queue depth, thời điểm poll cuối và reconnect count.
- Chuẩn bị rollback nếu thay đổi payload WebSocket hoặc hành vi relay ảnh hưởng frontend/PMS.

## 7. Danh sách kiểm thử bắt buộc

- Nhiều PLC hoạt động độc lập; lỗi một PLC không dừng polling/ghi relay PLC khác.
- WRITE đang chờ được chọn trước poll; WRITE giữ FIFO.
- Poll đang chạy không bị ngắt; WRITE chạy ngay sau khi poll kết thúc.
- WRITE và VERIFY không bị lệnh khác chen vào; mismatch/timeout được trả đúng trạng thái.
- Poll không tích lũy khi thời gian phản hồi PLC dài hơn chu kỳ polling.
- Mỗi poll thành công phát WebSocket, kể cả sample không đổi.
- Sample không đổi không ghi lại SQLite; chuyển trạng thái nghiệp vụ tạo history/notification đúng một lần.
- Ngắt kết nối làm fail WRITE chờ đúng một lần, xóa READ chờ và không replay WRITE sau reconnect.
- Mất kết nối giữa WRITE và VERIFY cho kết quả chưa xác minh; sample đầu tiên sau reconnect cập nhật trạng thái thực tế.
- Timeout thiết lập TCP, socket error/close và reconnect không treo khởi động hoặc tạo timer trùng.
- Xác định và kiểm thử rõ hành vi `auto_restore_relays`.

## 8. Rủi ro và điểm cần xác minh

- Xác nhận D100/D101 (hoặc địa chỉ cấu hình tương ứng) phản ánh đúng trạng thái output sau khi ghi coil, để VERIFY dùng cùng nguồn dữ liệu với dashboard.
- WRITE ưu tiên nghiêm ngặt có thể làm poll stale nếu tải ghi liên tục; cần giới hạn queue và hiển thị freshness.
- Ngắt kết nối sau khi PLC nhận WRITE nhưng trước khi client nhận phản hồi tạo kết quả không xác định; cần đối soát bằng poll, không retry mù.
- SQLite hiện là lưu trữ nội bộ đồng bộ; không cần message broker ở giai đoạn này. Chỉ cân nhắc outbox/broker nếu có yêu cầu xử lý bền vững qua restart hoặc nhiều tiến trình.
- Giữ nguyên payload WebSocket hiện tại trong giai đoạn đầu; nếu chuyển sang event delta theo PLC/phòng, cần phiên bản hóa và cập nhật frontend có phối hợp.

## 9. Hiện trạng liên quan

- [PLCManager](../src/services/plcManager.js): kết nối riêng theo tầng, reconnect backoff, gọi ngược CommandQueue khi kết nối lại.
- [CommandQueue](../src/services/commandQueue.js): queue theo tầng, polling và WRITE hiện dùng chung queue; WRITE đang được đưa lên đầu queue.
- [RelayService](../src/services/relayService.js): kiểm tra quyền/interlock, gửi WRITE và cập nhật state sau khi write trả về.
- [StateManager](../src/services/stateManager.js): giữ state trong RAM, so sánh thay đổi và ghi SQLite; xử lý state transition.
- [MonitorService](../src/services/monitorService.js): phát trạng thái qua Socket.IO theo timer riêng.
- [app.js](../src/app.js): khởi tạo PLC, polling/realtime và đăng ký khôi phục relay khi PLC kết nối.
