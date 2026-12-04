# คู่มือทดสอบสมัครสมาชิกผ่าน LINE และอนุมัติโดยแอดมิน

เอกสารนี้เป็นส่วนที่ 2 ต่อจาก LINE Login เฟส 1 ประกอบด้วยการสมัครสมาชิกใหม่ผ่าน LINE, การอนุมัติ/ปฏิเสธโดยแอดมิน, การสร้างรหัสสมาชิก, การตั้งรหัสผ่านภายหลัง และการแจ้งผลผ่าน LINE Messaging API

ยังไม่มีระบบแจ้งเตือนทั่วไป เช่น ใกล้ปิดรอบหรือถึงเวลาชำระเงินในเฟสนี้

## 1. Migration

### ฐานเดิมที่มี migration เฟส 1 แล้ว

รันเฉพาะไฟล์นี้จาก root โปรเจกต์:

```bash
mysql -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER" -p "$DB_NAME" \
  < database/migrations/2026-12-05-line-registration.sql
```

ไฟล์นี้เพิ่ม/ปรับ:

- `accounts.member_status` โดยบัญชีเดิมเป็น `approved`
- `accounts.password_set_at`
- `line_registration_sessions`
- `registration_requests`
- `member_code_sequence`
- `registration_audit_log`
- `line_notification_log`
- เพิ่ม mode `register` ให้ `line_login_states`

### ฐานใหม่

รัน migration ทุกไฟล์ตามชื่อไฟล์จากเก่าไปใหม่:

```bash
for f in database/migrations/*.sql; do
  echo "Running $f"
  mysql -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER" -p "$DB_NAME" < "$f" || exit 1
done
```

ห้ามรันไฟล์ rollback ต่อท้าย migration ปกติ

### Rollback เฟส 2

หยุด API ก่อน และตรวจว่าต้องการลบคำขอสมัคร/ประวัติ audit/ลอกรายการแจ้งเตือนจริงหรือไม่:

```bash
mysql -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER" -p "$DB_NAME" \
  < database/rollbacks/2026-12-05-line-registration.rollback.sql
```

Rollback นี้เป็นคำสั่งลบข้อมูลของเฟส 2 ไม่ควรรันบน production โดยไม่สำรองฐานข้อมูลก่อน

## 2. ตั้งค่า `.env`

ตัวอย่าง local:

```env
NODE_ENV=development
API_PORT=3001
FRONTEND_ORIGIN=http://localhost:5173

DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=root
DB_PASSWORD=
DB_NAME=meowverse
DB_CONNECTION_LIMIT=10

LINE_LOGIN_ENABLED=true
LINE_REGISTRATION_ENABLED=true
LINE_LOGIN_CHANNEL_ID=ใส่ค่าใน LINE Developers
LINE_LOGIN_CHANNEL_SECRET=ใส่ค่าใน LINE Developers
LINE_LOGIN_CALLBACK_URL=http://localhost:5173/api/auth/line/callback
LINE_OA_ADD_FRIEND_URL=https://line.me/R/ti/p/@รหัสโอเอ
LINE_MESSAGING_ACCESS_TOKEN=ใส่ Channel access token ของ Messaging API

JWT_SECRET=ค่าคงที่ยาวอย่างน้อย 32 ตัวอักษร
JWT_EXPIRES_IN=12h
JWT_REMEMBER_EXPIRES_IN=7d
JWT_ADMIN_EXPIRES_IN=12h
JWT_USER_MAX_SESSION=30d
JWT_ADMIN_MAX_SESSION=7d
TRUST_PROXY=
```

บน Alwaysdata ให้เปลี่ยนเป็น:

```env
NODE_ENV=production
FRONTEND_ORIGIN=https://natthida.alwaysdata.net
LINE_LOGIN_CALLBACK_URL=https://natthida.alwaysdata.net/api/auth/line/callback
TRUST_PROXY=1
```

`JWT_SECRET` ต้องเป็นค่าเดิมทุกครั้งที่ restart production ห้ามใช้ค่าเดียวกับตัวอย่างนี้ใน production

ถ้าปิด `LINE_REGISTRATION_ENABLED=false` ปุ่มสมัครและ endpoint สมัครจะถูกซ่อน/ตอบ 404 แต่ LINE Login เดิมยังทำงานได้ถ้า `LINE_LOGIN_ENABLED=true`

## 3. ตั้งค่า LINE Developers และ LINE OA

LINE Login ต้องใช้ Callback URL ที่ตรงกับ `LINE_LOGIN_CALLBACK_URL` ทุกตัวอักษร รวม `https`, path และ trailing slash โดย Callback URL ตั้งในแท็บ LINE Login ของ channel ตามคู่มือ LINE Developers ([Getting started with LINE Login](https://developers.line.biz/en/docs/line-login/getting-started/), [security checklist](https://developers.line.biz/en/docs/line-login/security-checklist/))

### 3.1 Provider และ LINE Login channel

1. เข้า [LINE Developers Console](https://developers.line.biz/console/)
2. เลือก Provider เดียวกับ LINE Official Account ของร้าน
3. เปิดหรือสร้าง LINE Login channel ใต้ Provider เดียวกัน
4. ตั้ง App type เป็น Web app
5. เปิด LINE Login tab แล้วเพิ่ม Callback URL:
   - local: `http://localhost:5173/api/auth/line/callback`
   - ทดลองบนเว็บ: `https://natthida.alwaysdata.net/api/auth/line/callback`
6. คัดลอก Channel ID และ Channel secret ลง `.env`
7. เปิด scope อย่างน้อย `profile` และ `openid`
8. Link LINE Official Account ของร้านเข้ากับ LINE Login channel เดียวกัน

โค้ดใช้ `bot_prompt=aggressive` เพื่อให้ LINE แสดงขั้นตอนเพิ่มเพื่อนหลังยินยอม โดย LINE ระบุว่าโหมดนี้ใช้เปิดหน้าการเพิ่ม Official Account หลังผู้ใช้ยินยอม ([Add a LINE Official Account as a friend](https://developers.line.biz/en/docs/line-login/web/link-a-bot/))

### 3.2 Messaging API สำหรับแจ้งผล

1. เปิด Messaging API channel ของ Official Account ร้าน
2. สร้างหรือออก Channel access token ในแท็บ Messaging API
3. ใส่ token ใน `LINE_MESSAGING_ACCESS_TOKEN`
4. ห้ามใช้ LINE Login channel secret แทน Messaging API access token
5. ตรวจว่า OA และ LINE Login channel อยู่ Provider เดียวกัน เพื่อให้ LINE user ID ตรงกัน
6. บัญชี LINE ที่ทดสอบต้องเป็นเพื่อน OA มิฉะนั้นระบบจะแสดงหน้าเพิ่มเพื่อนก่อน

การแจ้งผลใช้ Messaging API push message ไปยัง LINE user ID หลังอนุมัติ/ปฏิเสธ ถ้าการส่งล้มเหลว ระบบยังคงผลอนุมัติ/ปฏิเสธไว้ และแสดงสถานะส่งไม่สำเร็จให้แอดมินเห็น

### 3.3 Channel Developing

ถ้า channel ยังอยู่สถานะ Developing ต้องเพิ่ม LINE account ที่จะทดสอบเป็น tester/ผู้มีสิทธิ์ทดสอบ และใช้ LINE account ที่ผูกกับ Business ID ตามเงื่อนไขของ LINE Developers ([testing a Developing channel](https://developers.line.biz/en/docs/line-login/getting-started/))

## 4. Build และ restart

จาก root โปรเจกต์:

```bash
npm ci
npx vite build
node --check server/auth.js
node --check server/index.js
node --check server/lineLogin.js
node --check server/lineRegistration.js
```

จากนั้น restart process บน Alwaysdata แล้วตรวจ:

```bash
curl -i https://natthida.alwaysdata.net/api/health
curl -s https://natthida.alwaysdata.net/api/auth/line/config
```

เมื่อเปิดเฟส 2 ควรเห็น `enabled:true` และ `registrationEnabled:true`

## 5. ขั้นตอนทดสอบจริง

### 5.1 ลูกค้าใหม่สมัคร

1. เปิดหน้า Login
2. กด `ลูกค้าใหม่ สมัครสมาชิกผ่าน LINE`
3. อนุญาต LINE และเป็นเพื่อน OA
4. กรอกชื่อ เบอร์โทร และที่อยู่
5. กดส่งคำขอ
6. คาดหวัง: เห็นสถานะ `กำลังรอแอดมินตรวจสอบ` และไม่สร้างบัญชีใน `accounts` ทันที
7. เปิดหน้า status ซ้ำ คาดหวังว่ายังเห็นคำขอของ LINE ตัวเดิม

### 5.2 คำขอซ้ำ

กดส่งฟอร์มซ้ำหรือเปิดสองแท็บแล้วส่งพร้อมกัน คาดหวัง:

- สร้าง `registration_requests` pending ได้เพียง 1 รายการ
- อีกคำขอได้ข้อความไทยว่า LINE นี้มีคำขอรออนุมัติอยู่แล้ว
- ต้องอาศัย unique key `uq_registration_pending_line` ไม่ใช่เช็กใน frontend อย่างเดียว

### 5.3 แอดมินอนุมัติ

1. Login ด้วยบัญชี admin
2. เปิดเมนู `คำขอสมัครสมาชิก`
3. ตรวจชื่อ/เบอร์และคำเตือนสมาชิกซ้ำ
4. กด `อนุมัติ`
5. คาดหวัง:
   - คำขอเป็น `approved`
   - สร้างบัญชี role `user`, `member_status='approved'`
   - รหัสสมาชิกต่อจากเลขสูงสุดเดิม เช่น `MN0601`
   - LINE ถูกผูกกับบัญชีใหม่
   - ส่งข้อความอนุมัติทาง LINE
6. Login ด้วย LINE ได้ทันที

กดอนุมัติซ้ำหรือกดพร้อมกันสองแท็บ คาดหวังว่าสร้างบัญชีได้เพียงบัญชีเดียว

### 5.4 ตั้งรหัสผ่านหลังอนุมัติ

1. Login ด้วย LINE บัญชีใหม่
2. ไป `บัญชีของฉัน`
3. กรอกรหัสผ่านใหม่ในส่วน `ตั้งรหัสผ่าน`
4. สำหรับบัญชีที่ยังไม่เคยมีรหัสผ่าน ช่องรหัสผ่านเดิมไม่ต้องกรอก
5. หลังตั้งสำเร็จ ให้ logout แล้วทดสอบ Login ด้วยรหัสสมาชิกและรหัสผ่านใหม่

บัญชีเดิมที่มีรหัสผ่านแล้วต้องกรอกรหัสผ่านเดิมก่อนเปลี่ยนรหัสผ่าน

### 5.5 ปฏิเสธคำขอ

1. แอดมินเปิดคำขอ pending
2. กด `ปฏิเสธ`
3. ใส่เหตุผล
4. คาดหวังว่าคำขอเป็น `rejected` และมีเหตุผล
5. ตรวจ LINE ต้องได้รับเหตุผลสั้น ๆ
6. ลูกค้ากลับมากด `สมัครใหม่` ได้

### 5.6 ส่ง LINE ล้มเหลว

ทดสอบบนเครื่องทดลองโดยใส่ token ผิดหรือเอา token ออกชั่วคราว:

- การอนุมัติยังต้องสำเร็จ
- หน้าแอดมินต้องเห็น `ส่งไม่สำเร็จ`
- ตาราง `line_notification_log` ต้องมี status `failed`
- error ต้องไม่มี access token หรือข้อมูลลับ

### 5.7 LINE เดิมผูกบัญชีอยู่แล้ว

ใช้ LINE ที่ผูกกับลูกค้าเก่าแล้วกดสมัครใหม่ คาดหวังให้ระบบพาไป Login ด้วย LINE ปกติ ไม่สร้างคำขอใหม่

### 5.8 pending/rejected Login

บัญชีที่ `member_status` เป็น `pending` หรือ `rejected` ต้องไม่ออก JWT และต้องเห็นหน้าสถานะคำขอ

### 5.9 ลูกค้าเก่า

ทดสอบครบทั้ง Login ด้วยรหัสสมาชิกเดิม, เบอร์โทรเดิม, รหัสผ่านเดิม, LINE ที่ผูกไว้เดิม และการดูออเดอร์หลัง Login ผลต้องเหมือนเดิมทั้งหมด

## 6. ตรวจฐานข้อมูลหลังทดสอบ

```sql
SELECT id, line_user_id, full_name, status, reject_reason, created_account_id
FROM registration_requests ORDER BY id DESC;

SELECT username, role, member_status, line_user_id, password_set_at
FROM accounts WHERE line_user_id IS NOT NULL ORDER BY user_id DESC;

SELECT registration_request_id, notification_type, status, error_message, created_at
FROM line_notification_log ORDER BY id DESC;
```

## 7. แก้ปัญหา

| อาการ | สาเหตุที่เป็นไปได้ | วิธีเช็ก |
|---|---|---|
| Callback URI ไม่ตรง | `.env` กับ LINE Developers ต่างกันแม้แต่ slash เดียว | เทียบ `LINE_LOGIN_CALLBACK_URL` กับ Callback URL ใน LINE Login tab |
| ได้ 404 ตอนสมัคร | `LINE_REGISTRATION_ENABLED=false` หรือ LINE Login ปิด | ตรวจ `/api/auth/line/config` แล้ว restart API |
| LINE ไม่เห็นปุ่มสมัคร | build เก่าหรือ config ไม่ตอบ `registrationEnabled:true` | build ใหม่และล้าง cache/browser |
| ถูกส่งไปเพิ่มเพื่อนซ้ำ | บัญชี LINE ยังไม่เป็นเพื่อน OA หรือ OA คนละ channel | ตรวจ Provider, channel และ `LINE_OA_ADD_FRIEND_URL` |
| ส่งแจ้งผล LINE ไม่สำเร็จ | token ว่าง/หมดอายุ/เป็น token ผิด channel | ออก Messaging API channel access token ใหม่ ห้ามใช้ Login secret |
| สมัครซ้ำไม่ได้ | มี pending request เดิม | ตรวจ `registration_requests.pending_line_user_id` |
| รหัสสมาชิกซ้ำ | sequence ไม่ตรงกับข้อมูลเดิม | ตรวจ `member_code_sequence` และ unique `accounts.username` |
| ทดสอบ Developing ไม่ได้ | LINE account ไม่อยู่ใน tester หรือ Business ID ไม่ผูก | เพิ่ม tester และใช้ LINE account ที่ได้รับสิทธิ์ |
| Cloudflare/ModSecurity บล็อก | WAF บล็อก query `code`/`state` หรือ callback | ดู proxy log และ allow `/api/auth/line/*` ตามนโยบาย |
| เห็นหน้าขาวหลัง LINE | route SPA/build ไม่ตรง | ตรวจ `/register-line`, `/register-line/status` ใน build ล่าสุด |

## 8. Log ที่ควรเห็นและห้ามเห็น

ควรเห็นเพียงข้อความทั่วไป เช่น server start, health check, จำนวนผลลัพธ์ หรือ error แบบสรุป

ห้ามเห็นใน console, response, URL หลังจบ flow หรือ `line_notification_log`:

- LINE channel secret
- LINE Messaging API access token
- authorization code
- access token หรือ ID token
- JWT
- registration ticket แบบเต็ม

ticket สมัครมีอยู่ชั่วคราวใน URL ตอน redirect จาก callback แล้วหน้าเว็บจะเก็บไว้ใน session storage และลบออกจาก URL ด้วย `router.replace`

## 9. ขอบเขตการทดสอบ

ทดสอบด้วย mock/unit test ใน repository: atomic pending request, member-code sequence, admin-only access, pending/rejected token policy และ notification failure handling

ต้องทดสอบด้วย LINE จริงบนเครื่องทดลอง: การเพิ่มเพื่อน OA, LINE Login callback, friendship status, Messaging API push, channel Developing และการตั้งค่า Provider/Channel

