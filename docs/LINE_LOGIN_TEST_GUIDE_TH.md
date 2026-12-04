# คู่มือทดสอบ LINE Login บนเครื่องทดลอง

คู่มือนี้ครอบคลุมเฉพาะ LINE Login/การเชื่อมต่อ LINE ของงานส่วนที่ 1 เท่านั้น ยังไม่มีขั้นตอนสมัครสมาชิกหรืออนุมัติสมาชิกของส่วนที่ 2

> ห้ามวางค่า Channel Secret, JWT Secret, access token, id token, authorization code หรือ ticket จริงใน repository, issue, screenshot หรือ log

## 1. สำรองฐานข้อมูลและรัน migration

### สำรองก่อนเริ่ม

บน shell ของเครื่องทดลอง ใช้คำสั่งนี้แล้วกรอกรหัสผ่านเมื่อระบบถาม:

```bash
mkdir -p backups
mysqldump --single-transaction --routines --triggers --events \
  -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER" -p "$DB_NAME" \
  > "backups/meowverse-before-line-login-$(date +%Y%m%d-%H%M%S).sql"
```

ถ้า environment ยังไม่มีตัวแปรฐานข้อมูล ให้ใส่ค่าชั่วคราวในคำสั่งเอง แต่ไม่ต้องบันทึกคำสั่งที่มีรหัสผ่านลงไฟล์หรือ shell history

### ลำดับ migration

ให้รันตามชื่อไฟล์เรียงจากเก่าไปใหม่ดังนี้:

1. `database/migrations/2026-09-01-add-account-address.sql`
2. `database/migrations/2026-09-10-add-product-recommended.sql`
3. `database/migrations/2026-09-17-add-flavor-prices.sql`
4. `database/migrations/2026-09-18-add-preorder-minimum-order-qty.sql`
5. `database/migrations/2026-09-19-category-active-toggle-no-limit.sql`
6. `database/migrations/2026-09-19-set-10-product-categories.sql`
7. `database/migrations/2026-09-20-add-preorder-notifications.sql`
8. `database/migrations/2026-09-21-extend-payment-channels.sql`
9. `database/migrations/2026-09-22-auth-token-revocation.sql`
10. `database/migrations/2026-09-23-expand-product-flavors.sql`
11. `database/migrations/2026-09-24-add-category-image.sql`
12. `database/migrations/2026-10-08-unpaid-preorder-history.sql`
13. `database/migrations/2026-10-31-add-pack-size.sql`
14. `database/migrations/2026-11-01-intake-import-fee-idempotency.sql`
15. `database/migrations/2026-11-28-cart-round-checkout-group.sql`
16. `database/migrations/2026-12-03-phase1-passwords.sql`
17. `database/migrations/2026-12-04-line-login.sql`

คำสั่งแบบ copy-paste สำหรับ Linux/Alwaysdata (รันจาก root โปรเจกต์):

```bash
for f in database/migrations/*.sql; do
  echo "Running $f"
  mysql -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER" -p "$DB_NAME" < "$f" || exit 1
done
```

ถ้าฐานเดิมมี migration เก่าอยู่แล้ว ให้ตรวจ schema ก่อนรันซ้ำและเก็บ backup ไว้เสมอ ไฟล์ phase password และ LINE ใช้ `information_schema`/`CREATE TABLE IF NOT EXISTS` เพื่อให้รันซ้ำได้โดยไม่เพิ่มคอลัมน์หรือ index ซ้ำ

`2026-12-03-phase1-passwords.sql` อยู่ในลำดับที่ 16 และเป็นที่อยู่ของ `phone_number_normalized`, `must_change_password` และ `idx_accounts_phone_number_normalized` ปัจจุบัน `must_change_password` เป็นคอลัมน์ compatibility เท่านั้น เว็บไม่ได้บังคับเปลี่ยนรหัสผ่านและไม่มีฟอร์มให้ผู้ใช้เปลี่ยนเอง

### Rollback

ไฟล์ rollback แยกอยู่ที่:

- `database/rollbacks/2026-12-03-phase1-passwords.rollback.sql`
- `database/rollbacks/2026-12-04-line-login.rollback.sql`

ห้ามรัน rollback โดยไม่ตรวจบัญชีที่ผูก LINE และไม่สำรองฐานข้อมูลก่อน เพราะเป็นคำสั่งลบตาราง/คอลัมน์แบบถาวร

## 2. ตัวแปร `.env` บนเครื่องทดลอง

ตัวอย่างนี้ไม่มีค่าจริง:

```env
NODE_ENV=production
API_PORT=3001
FRONTEND_ORIGIN=https://natthida.alwaysdata.net

DB_HOST=your-alwaysdata-db-host
DB_PORT=3306
DB_USER=your-db-user
DB_PASSWORD=
DB_NAME=your-db-name
DB_CONNECTION_LIMIT=10

# ต้องเป็นค่าสุ่มเดิมตลอด ไม่เปลี่ยนทุกครั้งที่ restart
JWT_SECRET=ใส่ค่าสุ่มยาวอย่างน้อย 32 ตัวอักษร
JWT_EXPIRES_IN=12h
JWT_REMEMBER_EXPIRES_IN=7d
JWT_ADMIN_EXPIRES_IN=12h
JWT_USER_MAX_SESSION=30d
JWT_ADMIN_MAX_SESSION=7d

# ถ้าอยู่หลัง reverse proxy ให้ตั้งตามจำนวน proxy จริง
TRUST_PROXY=1

LINE_LOGIN_ENABLED=true
LINE_LOGIN_CHANNEL_ID=
LINE_LOGIN_CHANNEL_SECRET=
LINE_LOGIN_CALLBACK_URL=https://natthida.alwaysdata.net/api/auth/line/callback
LINE_OA_ADD_FRIEND_URL=https://line.me/R/ti/p/@your-oa
```

ใน LINE Developers ต้องตั้ง Callback URL ให้ตรงกับ `LINE_LOGIN_CALLBACK_URL` ทุกตัวอักษร และต้องใช้ Provider/Channel เดียวกับ LINE Official Account ที่ใช้ตรวจ friend status

## 3. Build และ restart บน Alwaysdata

รันจาก root โปรเจกต์:

```bash
npm ci
npx vite build
node --check server/auth.js
node --check server/index.js
node --check server/lineLogin.js
```

จากนั้น restart process ตามวิธีที่ตั้งไว้ใน Alwaysdata (Dashboard หรือ process manager ของแอป) แล้วตรวจ health:

```bash
curl -i https://natthida.alwaysdata.net/api/health
```

คาดหวัง HTTP 200 และ JSON ที่มี `ok: true`

## 4. ขั้นตอนทดสอบ

### 4.1 ผูก LINE แล้ว Login ด้วย LINE

1. Login ด้วยรหัสสมาชิก/เบอร์โทรและรหัสผ่านเดิม
2. ไป `บัญชีของฉัน` → `เชื่อมต่อ LINE`
3. อนุญาต LINE และเป็นเพื่อน LINE OA ของร้าน
4. กลับหน้าโปรไฟล์ ต้องเห็นชื่อ LINE ที่ผูก
5. Logout
6. เปิดหน้า Login แล้วกด `เข้าสู่ระบบด้วย LINE`
7. หลังสำเร็จต้องไป Dashboard และ URL สุดท้ายต้องไม่มี `ticket`

### 4.2 LINE ยังไม่ผูก

ใช้บัญชี LINE ที่ยังไม่ผูก กด Login ด้วย LINE ต้องกลับหน้า Login พร้อมข้อความว่า LINE ยังไม่ได้ผูก และยังต้อง Login แบบเดิมได้

### 4.3 ผู้ใช้กดยกเลิกที่หน้า LINE

กด Login ด้วย LINE แล้วกด Cancel/ปฏิเสธที่ LINE ต้องกลับหน้า Login พร้อมข้อความยกเลิก ไม่เป็นหน้าขาว

### 4.4 ไม่ได้เป็นเพื่อน OA

เริ่มเชื่อมต่อจากโปรไฟล์ด้วยบัญชีที่ยังไม่ได้เป็นเพื่อน OA ต้องไป `/line/add-friend` และไม่มีการบันทึก `line_user_id` จนกว่าจะเชื่อมต่อใหม่สำเร็จ

### 4.5 LINE เดียวกันผูก 2 บัญชี

ผูก LINE เดิมกับสมาชิก A แล้ว Login สมาชิก B และพยายามเชื่อมต่อ LINE เดิม ต้องถูกปฏิเสธด้วยข้อความว่า LINE นี้ผูกกับบัญชีอื่นแล้ว การป้องกันชั้นสุดท้ายมาจาก unique key `uq_accounts_line_user_id`

### 4.6 เปิด callback ซ้ำ / ticket หมดอายุ

- เปิด callback URL เดิมซ้ำหลัง state ถูกใช้แล้ว → กลับ `/login?line=error`
- ใช้ `/line/callback?ticket=...` หลังเกิน 60 วินาที → exchange ไม่ออก JWT
- กด exchange ticket เดิมซ้ำ → ไม่ออก JWT ครั้งที่สอง

### 4.7 ปิด LINE Login

ตั้ง `LINE_LOGIN_ENABLED=false` แล้ว restart:

```bash
curl -i -X POST https://natthida.alwaysdata.net/api/auth/line/start \
  -H 'Content-Type: application/json' \
  --data '{"mode":"login"}'
```

คาดหวัง HTTP 404 และปุ่ม LINE ต้องไม่แสดงบนหน้า Login

### 4.8 Admin และ Login เดิม

- Admin กด Login ด้วย LINE → ไม่ได้ token และกลับข้อความ LINE ยังไม่ผูก
- Login ด้วยรหัสสมาชิก/เบอร์โทร/รหัสผ่านเดิม → ยังเข้าได้ตามปกติ
- Logout-all แล้ว ticket ที่สร้างก่อน logout-all → exchange ต้องไม่ออก token เพราะ `token_version` ไม่ตรง

## 5. ตารางแก้ปัญหา

| อาการ | สาเหตุที่เป็นไปได้ | วิธีเช็ก |
| --- | --- | --- |
| LINE แจ้ง redirect URI ไม่ตรง | Callback URL ใน Developers ไม่ตรง `.env` | เทียบ `LINE_LOGIN_CALLBACK_URL` ทุกตัวอักษร รวม scheme/path/trailing slash |
| state หมดอายุ | ใช้ flow เกิน 10 นาที หรือ callback ซ้ำ | เริ่ม Login ใหม่ และตรวจเวลาใน `line_login_states` |
| ticket หมดอายุ | ใช้เกิน 60 วินาทีหรือใช้ซ้ำ | เริ่ม Login ใหม่ ห้าม refresh หน้า callback ซ้ำ |
| LINE อยู่โหมด Developing | บัญชี LINE ที่ทดสอบไม่ได้อยู่ใน tester | เพิ่มบัญชีทดสอบใน LINE Developers หรือเปลี่ยน channel ตามนโยบายของ LINE |
| ไม่ได้เป็นเพื่อน OA | ใช้ OA คนละ Provider/Channel หรือยังไม่กดเพิ่มเพื่อน | ตรวจ `LINE_OA_ADD_FRIEND_URL`, Channel และ Provider ให้เป็นชุดเดียวกัน |
| Cloudflare/ModSecurity บล็อก callback | WAF บล็อก query `code`/`state` หรือ POST exchange | ดู access/error log ของ proxy และ allow เฉพาะเส้น `/api/auth/line/*` ตามนโยบายความปลอดภัย |
| ปุ่ม LINE ไม่ขึ้น | `LINE_LOGIN_ENABLED` ไม่ใช่ `true` หรือ config endpoint ใช้ไม่ได้ | `curl GET /api/auth/line/config` และตรวจว่าได้ `enabled:true` |
| ได้ 404 ตอนเริ่ม | feature flag ปิดอยู่ | ตรวจ `.env` แล้ว restart process |
| ถูกส่งกลับ Login ทันที | JWT_SECRET เปลี่ยนหลัง restart หรือ token ถูก revoke | ตรวจว่า JWT_SECRET คงที่ และตรวจ token_version/revoked_tokens |

## 6. Log ที่ควรเห็นและไม่ควรเห็น

ควรเห็นได้เพียงข้อความทั่วไป เช่น health check, server start, หรือ error ระดับระบบที่ไม่เปิดเผยข้อมูลลับ

ต้องไม่เห็นสิ่งต่อไปนี้ใน console/log/error response/URL หลัง flow เสร็จ:

- `LINE_LOGIN_CHANNEL_SECRET`
- access token, id token, authorization code
- JWT
- ticket ใน error response หรือ log (ticket มีได้ชั่วคราวใน callback URL ตาม flow แล้วต้องถูกลบด้วย `router.replace` ทันที)

การทดสอบ state/ticket/policy ใน repository ใช้ mock database และไม่เรียก LINE จริง ส่วนการผูก LINE, friend status, callback จริง และ behavior ของ LINE Developers ยังต้องทดสอบด้วย credentials ของเครื่องทดลองเท่านั้น
