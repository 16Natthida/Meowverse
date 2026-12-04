# LINE Login — Part 1 QA cases

สถานะเอกสาร: ชุดเคสสำหรับตรวจส่วน Login/ผูก LINE เท่านั้น ยังไม่รวมระบบสมัครสมาชิกและอนุมัติในส่วนที่ 2

## เตรียมระบบ

1. รัน `database/migrations/2026-12-04-line-login.sql` กับฐานข้อมูล Meowverse หรือให้ server startup สร้าง schema ให้เอง
2. ตั้งค่าใน `.env` ให้ครบ:
   - `LINE_LOGIN_ENABLED=true`
   - `LINE_LOGIN_CHANNEL_ID`
   - `LINE_LOGIN_CHANNEL_SECRET`
   - `LINE_LOGIN_CALLBACK_URL=https://โดเมนของเว็บ/api/auth/line/callback`
   - `LINE_OA_ADD_FRIEND_URL`
3. ตั้ง Callback URL ใน LINE Developers ให้ตรงทุกตัวอักษร
4. ตรวจว่า Login ด้วยรหัสสมาชิก/เบอร์โทร/รหัสผ่านเดิมยังใช้งานได้

## เคสหลัก

| ID | กรณี | ผลที่คาดหวัง |
| --- | --- | --- |
| LINE-01 | เปิด `LINE_LOGIN_ENABLED=false` | ปุ่ม LINE ไม่แสดง และ `/api/auth/line/start`, `/callback`, `/exchange` ตอบ 404 |
| LINE-02 | กดเริ่ม Login ด้วย LINE | ได้หน้า LINE authorize โดยมี `state`, `nonce`, `redirect_uri` ที่ตั้งไว้ |
| LINE-03 | callback ด้วย state ที่ถูกต้อง | state ถูก mark ใช้แล้ว และไม่สามารถใช้ซ้ำได้ |
| LINE-04 | callback ด้วย state ซ้ำ/ปลอม/หมดอายุ | ไม่ออก ticket และกลับ `/login?line=error` |
| LINE-05 | ผู้ใช้กดยกเลิกที่ LINE | กลับ `/login?line=cancelled` |
| LINE-06 | LINE ที่ยังไม่ผูกกับบัญชี | กลับ `/login?line=not_linked` พร้อมคำแนะนำให้ Login แบบเดิมแล้วไปเชื่อมต่อ LINE |
| LINE-07 | สมาชิก Login เดิมเข้าโปรไฟล์แล้วเชื่อมต่อ LINE | บันทึก `line_user_id`, ชื่อ LINE และเวลาที่เชื่อมต่อใน accounts |
| LINE-08 | LINE ไม่ได้เป็นเพื่อน OA ตอนเชื่อมต่อ | ไป `/line/add-friend` และไม่บันทึกการผูกบัญชี |
| LINE-09 | LINE เดิมพยายามผูกกับสมาชิกคนที่สอง | ปฏิเสธและแสดงว่า LINE นี้ผูกกับบัญชีอื่นแล้ว |
| LINE-10 | เชื่อมต่อสำเร็จ แล้ว Logout และ Login ด้วย LINE | ได้ one-time ticket → exchange สำเร็จ → ได้ JWT แบบ remember และไป Dashboard |
| LINE-11 | ใช้ ticket ซ้ำหรือใช้หลัง 60 วินาที | exchange ไม่สำเร็จและไม่ออก JWT |
| LINE-12 | Admin พยายาม Login ด้วย LINE | ไม่พบ account ที่ role เป็น user และกลับ `not_linked` |
| LINE-13 | สมาชิกยกเลิกการเชื่อมต่อ | ต้องยืนยันรหัสผ่านเดิมก่อน แล้วล้างเฉพาะคอลัมน์ `line_user_id`/ข้อมูล LINE ที่เชื่อถือได้ |
| LINE-14 | Login ด้วยรหัสสมาชิก/เบอร์โทรหลังเพิ่ม LINE Login | ยัง Login ได้ตามเดิม |
| LINE-15 | LINE API timeout/ตอบ error | ไม่แสดง secret/token/code และกลับข้อความภาษาไทยที่เข้าใจได้ |

## การทดสอบเมื่อไม่มี LINE credentials จริง

ให้ mock `fetch` ของ Node ที่เรียก `api.line.me` ให้ตอบ token, verify id token/nonce และ friendship status ตามเคส แล้วตรวจ state/ticket ที่ฐานข้อมูลจริงหรือฐานข้อมูลทดสอบ โดยห้ามใส่ credential จริงลง repository และห้าม log ค่า `code`, `id_token`, `access_token`, `state` หรือ ticket

## Manual flow ด้วยบัญชีตัวเอง

1. Login ด้วยรหัสเดิม
2. เปิด “บัญชีของฉัน” → “เชื่อมต่อ LINE”
3. อนุญาต LINE และตรวจว่าเป็นเพื่อน OA
4. ตรวจว่าการ์ดแสดงชื่อ LINE ที่ผูกแล้ว
5. Logout
6. กด “เข้าสู่ระบบด้วย LINE”
7. ตรวจว่าเข้า Dashboard ได้ และ URL ไม่มี JWT (มีได้เฉพาะ ticket ชั่วคราวก่อน exchange)
8. กลับไปโปรไฟล์ ยกเลิกการเชื่อมต่อด้วยรหัสผ่านเดิม
