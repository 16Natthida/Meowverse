import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import express from 'express'
import { authenticateToken, requireAdmin } from './auth.js'
import { isPlausiblePhoneNumber, normalizePhoneNumber } from './accountUtils.js'
import { lineLoginRateLimiter, sendServerError } from './security.js'

const REGISTRATION_SESSION_TTL_MINUTES = 30
const LINE_API_TIMEOUT_MS = 8_000
const MAX_PAGE_SIZE = 50

export function isLineRegistrationEnabled() {
  return (
    String(process.env.LINE_LOGIN_ENABLED || '').trim().toLowerCase() === 'true' &&
    String(process.env.LINE_REGISTRATION_ENABLED || '').trim().toLowerCase() === 'true'
  )
}

function notFound(res) {
  return res.status(404).json({ success: false, error: 'ไม่พบเส้นทางนี้' })
}

function hashTicket(ticket) {
  return crypto.createHash('sha256').update(String(ticket)).digest('hex')
}

function ticketIsValid(ticket) {
  return /^[a-f0-9]{64}$/i.test(String(ticket || '').trim())
}

function getFrontendOrigin() {
  return (
    String(process.env.FRONTEND_ORIGIN || 'http://localhost:5173')
      .split(',')
      .map((value) => value.trim().replace(/\/+$/, ''))
      .find(Boolean) || 'http://localhost:5173'
  )
}

function cleanText(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength)
}

async function getRegistrationSession(db, ticket) {
  if (!ticketIsValid(ticket)) return null
  const [rows] = await db.query(
    `SELECT id, line_user_id, line_display_name
     FROM line_registration_sessions
     WHERE ticket_hash = ? AND expires_at > NOW()
     LIMIT 1`,
    [hashTicket(ticket)],
  )
  return rows[0] || null
}

export async function createRegistrationSession(db, { lineUserId, displayName }) {
  const ticket = crypto.randomBytes(32).toString('hex')
  await db.query(
    `INSERT INTO line_registration_sessions
       (ticket_hash, line_user_id, line_display_name, expires_at)
     VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ${REGISTRATION_SESSION_TTL_MINUTES} MINUTE))`,
    [hashTicket(ticket), String(lineUserId), cleanText(displayName, 255) || null],
  )
  return ticket
}

async function loadRegistrationRequest(db, session) {
  const [rows] = await db.query(
    `SELECT id, line_user_id, line_display_name, full_name, phone, address,
            status, reject_reason, reviewed_at, created_account_id, created_at
     FROM registration_requests
     WHERE line_user_id = ?
     ORDER BY id DESC
     LIMIT 1`,
    [session.line_user_id],
  )
  return rows[0] || null
}

async function findDuplicateMembers(db, request) {
  const [rows] = await db.query(
    `SELECT user_id, username, full_name, phone_number, line_user_id
     FROM accounts
     WHERE (phone_number_normalized = ? AND ? <> '')
        OR LOWER(TRIM(full_name)) = LOWER(TRIM(?))
     ORDER BY user_id ASC
     LIMIT 10`,
    [request.phone_normalized, request.phone_normalized, request.full_name],
  )
  return rows
}

export async function requestLinePush(lineUserId, text) {
  const accessToken = String(process.env.LINE_MESSAGING_ACCESS_TOKEN || '').trim()
  if (!accessToken) return { status: 'failed', error: 'ยังไม่ได้ตั้งค่า LINE Messaging API' }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), LINE_API_TIMEOUT_MS)
  try {
    const response = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to: lineUserId,
        messages: [{ type: 'text', text }],
      }),
      signal: controller.signal,
    })
    if (!response.ok) return { status: 'failed', error: `LINE Messaging API ตอบกลับ HTTP ${response.status}` }
    return { status: 'sent', error: null }
  } catch (error) {
    if (error?.name === 'AbortError') return { status: 'failed', error: 'LINE Messaging API หมดเวลาเชื่อมต่อ' }
    return { status: 'failed', error: 'เชื่อมต่อ LINE Messaging API ไม่สำเร็จ' }
  } finally {
    clearTimeout(timeout)
  }
}

async function logLineNotification(db, { requestId, lineUserId, type, result }) {
  await db.query(
    `INSERT INTO line_notification_log
       (registration_request_id, line_user_id, notification_type, status, error_message, sent_at)
     VALUES (?, ?, ?, ?, ?, IF(? = 'sent', NOW(), NULL))`,
    [requestId, lineUserId, type, result.status, result.error, result.status],
  )
}

async function notifyRegistrationResult(db, request, type, message) {
  const result = await requestLinePush(request.line_user_id, message)
  try {
    await logLineNotification(db, {
      requestId: request.id,
      lineUserId: request.line_user_id,
      type,
      result,
    })
  } catch (error) {
    console.error('[line-registration] notification log failed:', error.message)
  }
  return result
}

function statusMessage(status) {
  if (status === 'approved') return 'อนุมัติแล้ว'
  if (status === 'rejected') return 'ไม่อนุมัติ'
  if (status === 'cancelled') return 'ยกเลิกแล้ว'
  return 'กำลังรอแอดมินตรวจสอบ'
}

export async function allocateMemberCode(connection) {
  const [sequenceRows] = await connection.query(
    `SELECT next_value FROM member_code_sequence
     WHERE sequence_name = 'member_code'
     FOR UPDATE`,
  )
  if (!sequenceRows.length) {
    await connection.query(
      `INSERT INTO member_code_sequence (sequence_name, next_value)
       VALUES ('member_code', 1)`,
    )
  }

  const [lockedRows] = await connection.query(
    `SELECT next_value FROM member_code_sequence
     WHERE sequence_name = 'member_code'
     FOR UPDATE`,
  )
  let nextValue = Math.max(1, Number(lockedRows[0]?.next_value) || 1)
  for (let attempts = 0; attempts < 10000; attempts += 1) {
    const code = `MN${String(nextValue).padStart(4, '0')}`
    const [existing] = await connection.query(
      'SELECT user_id FROM accounts WHERE username = ? LIMIT 1 FOR UPDATE',
      [code],
    )
    if (!existing.length) {
      await connection.query(
        `UPDATE member_code_sequence SET next_value = ? WHERE sequence_name = 'member_code'`,
        [nextValue + 1],
      )
      return code
    }
    nextValue += 1
  }
  throw new Error('member code sequence exhausted')
}

function parsePagination(query) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1)
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(query.pageSize, 10) || 20))
  return { page, pageSize, offset: (page - 1) * pageSize }
}

export async function ensureLineRegistrationSchema(db) {
  const [columns] = await db.query(`
    SELECT COLUMN_NAME AS columnName
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'accounts'
      AND COLUMN_NAME IN ('member_status', 'password_set_at')
  `)
  const names = new Set(columns.map((row) => row.columnName))
  if (!names.has('member_status')) {
    await db.query(
      `ALTER TABLE accounts
       ADD COLUMN member_status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'approved'`,
    )
  }
  if (!names.has('password_set_at')) {
    await db.query('ALTER TABLE accounts ADD COLUMN password_set_at DATETIME NULL')
  }
  await db.query(
    `UPDATE accounts SET member_status = 'approved'
     WHERE member_status IS NULL OR member_status NOT IN ('pending', 'approved', 'rejected')`,
  )
  await db.query(
    `UPDATE accounts SET password_set_at = NOW()
     WHERE password_set_at IS NULL AND password IS NOT NULL AND TRIM(password) <> ''`,
  )

  const [usernameIndexes] = await db.query(`
    SELECT INDEX_NAME AS indexName
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accounts'
      AND COLUMN_NAME = 'username' AND NON_UNIQUE = 0
    LIMIT 1
  `)
  if (!usernameIndexes.length) {
    await db.query('ALTER TABLE accounts ADD UNIQUE INDEX uq_accounts_username (username)')
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS line_registration_sessions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      ticket_hash CHAR(64) NOT NULL,
      line_user_id VARCHAR(64) NOT NULL,
      line_display_name VARCHAR(255) NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id), UNIQUE KEY uq_line_registration_sessions_hash (ticket_hash),
      KEY idx_line_registration_sessions_expires_at (expires_at),
      KEY idx_line_registration_sessions_line_user (line_user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS registration_requests (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      line_user_id VARCHAR(64) NOT NULL,
      line_display_name VARCHAR(255) NULL,
      full_name VARCHAR(255) NOT NULL,
      phone VARCHAR(50) NOT NULL,
      phone_normalized VARCHAR(32) NOT NULL,
      address TEXT NOT NULL,
      status ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
      pending_line_user_id VARCHAR(64) NULL,
      reject_reason VARCHAR(500) NULL,
      reviewed_by INT NULL, reviewed_at DATETIME NULL,
      created_account_id INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id), UNIQUE KEY uq_registration_pending_line (pending_line_user_id),
      KEY idx_registration_requests_status_created (status, created_at),
      KEY idx_registration_requests_phone (phone_normalized),
      KEY idx_registration_requests_line_user (line_user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS member_code_sequence (
      sequence_name VARCHAR(50) NOT NULL, next_value INT NOT NULL,
      PRIMARY KEY (sequence_name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)
  await db.query(`
    INSERT INTO member_code_sequence (sequence_name, next_value)
    SELECT 'member_code', COALESCE(MAX(CAST(SUBSTRING(username, 3) AS UNSIGNED)), 0) + 1
    FROM accounts WHERE username REGEXP '^MN[0-9]{4}$'
    ON DUPLICATE KEY UPDATE sequence_name = VALUES(sequence_name)
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS registration_audit_log (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      registration_request_id BIGINT UNSIGNED NOT NULL,
      actor_user_id INT NOT NULL,
      action ENUM('approved','rejected') NOT NULL,
      reason VARCHAR(500) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id), KEY idx_registration_audit_request (registration_request_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS line_notification_log (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      registration_request_id BIGINT UNSIGNED NOT NULL,
      line_user_id VARCHAR(64) NOT NULL,
      notification_type VARCHAR(40) NOT NULL,
      status ENUM('sent','failed') NOT NULL,
      error_message VARCHAR(500) NULL, sent_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id), KEY idx_line_notification_request (registration_request_id),
      KEY idx_line_notification_status (status, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  const [modeColumns] = await db.query(`
    SELECT COLUMN_TYPE AS columnType FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'line_login_states' AND COLUMN_NAME = 'mode'
  `)
  if (modeColumns[0] && !String(modeColumns[0].columnType).includes('register')) {
    await db.query(
      `ALTER TABLE line_login_states MODIFY COLUMN mode ENUM('login','link','register') NOT NULL`,
    )
  }
}

export function createLineRegistrationRouter({ db }) {
  const router = express.Router()
  const guard = (req, res, next) => {
    if (!isLineRegistrationEnabled()) return notFound(res)
    return next()
  }

  router.post('/submit', lineLoginRateLimiter, guard, async (req, res) => {
    const ticket = cleanText(req.body?.ticket, 64)
    const fullName = cleanText(req.body?.full_name, 255)
    const phone = cleanText(req.body?.phone, 50)
    const address = cleanText(req.body?.address, 1000)
    const phoneNormalized = normalizePhoneNumber(phone)
    if (!ticketIsValid(ticket) || !fullName || fullName.length < 2 || !address) {
      return res.status(400).json({ success: false, error: 'กรุณากรอกชื่อ ที่อยู่ และข้อมูลให้ครบถ้วน' })
    }
    if (!isPlausiblePhoneNumber(phoneNormalized)) {
      return res.status(400).json({ success: false, error: 'รูปแบบเบอร์โทรศัพท์ไม่ถูกต้อง' })
    }

    const session = await getRegistrationSession(db, ticket)
    if (!session) return res.status(401).json({ success: false, error: 'ลิงก์สมัครหมดอายุ กรุณาเริ่มใหม่' })

    const connection = await db.getConnection()
    try {
      await connection.beginTransaction()
      const [linked] = await connection.query(
        `SELECT user_id FROM accounts WHERE line_user_id = ? LIMIT 1 FOR UPDATE`,
        [session.line_user_id],
      )
      if (linked.length) {
        await connection.rollback()
        return res.status(409).json({ success: false, error: 'LINE นี้ผูกกับบัญชีสมาชิกแล้ว กรุณาเข้าสู่ระบบด้วย LINE' })
      }

      const [pending] = await connection.query(
        `SELECT id FROM registration_requests
         WHERE pending_line_user_id = ? AND status = 'pending'
         LIMIT 1 FOR UPDATE`,
        [session.line_user_id],
      )
      if (pending.length) {
        await connection.rollback()
        return res.status(409).json({ success: false, error: 'LINE นี้มีคำขอสมัครที่กำลังรออนุมัติอยู่แล้ว' })
      }

      const [result] = await connection.query(
        `INSERT INTO registration_requests
          (line_user_id, line_display_name, full_name, phone, phone_normalized, address,
           status, pending_line_user_id)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
        [session.line_user_id, session.line_display_name, fullName, phone, phoneNormalized, address, session.line_user_id],
      )
      await connection.commit()
      return res.status(201).json({
        success: true,
        requestId: result.insertId,
        message: 'ส่งคำขอสมัครแล้ว กรุณารอแอดมินอนุมัติ ระบบจะแจ้งผลทาง LINE',
      })
    } catch (error) {
      await connection.rollback().catch(() => {})
      if (error?.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ success: false, error: 'LINE นี้มีคำขอสมัครที่กำลังรออนุมัติอยู่แล้ว' })
      }
      return sendServerError(res, error, 'ไม่สามารถส่งคำขอสมัครได้')
    } finally {
      connection.release()
    }
  })

  router.get('/status', lineLoginRateLimiter, guard, async (req, res) => {
    const session = await getRegistrationSession(db, req.get('X-Registration-Ticket'))
    if (!session) return res.status(401).json({ success: false, error: 'เซสชันสมัครหมดอายุ กรุณาเริ่มใหม่' })
    try {
      const request = await loadRegistrationRequest(db, session)
      if (!request) return res.status(404).json({ success: false, error: 'ยังไม่พบคำขอสมัครของ LINE นี้' })
      return res.json({
        success: true,
        request: {
          ...request,
          statusLabel: statusMessage(request.status),
        },
      })
    } catch (error) {
      return sendServerError(res, error, 'ไม่สามารถตรวจสอบสถานะคำขอได้')
    }
  })

  router.get('/admin/registrations', lineLoginRateLimiter, authenticateToken, requireAdmin, async (req, res) => {
    if (!isLineRegistrationEnabled()) return notFound(res)
    const status = ['pending', 'approved', 'rejected'].includes(String(req.query.status))
      ? String(req.query.status)
      : 'pending'
    const { page, pageSize, offset } = parsePagination(req.query)
    try {
      const [countRows] = await db.query(
        'SELECT COUNT(*) AS total FROM registration_requests WHERE status = ?',
        [status],
      )
      const [rows] = await db.query(
        `SELECT rr.id, rr.line_user_id, rr.line_display_name, rr.full_name, rr.phone,
                rr.phone_normalized,
                rr.address, rr.status, rr.reject_reason, rr.reviewed_by, rr.reviewed_at,
                rr.created_account_id, rr.created_at,
                n.status AS notification_status, n.error_message AS notification_error,
                n.created_at AS notification_at
         FROM registration_requests rr
         LEFT JOIN line_notification_log n ON n.id = (
           SELECT MAX(n2.id) FROM line_notification_log n2
           WHERE n2.registration_request_id = rr.id
         )
         WHERE rr.status = ?
         ORDER BY rr.created_at DESC, rr.id DESC
         LIMIT ? OFFSET ?`,
        [status, pageSize, offset],
      )
      const items = []
      for (const row of rows) {
        const duplicateMembers = await findDuplicateMembers(db, row)
        items.push({
          ...row,
          statusLabel: statusMessage(row.status),
          duplicateMembers,
          hasDuplicateWarning: duplicateMembers.length > 0,
        })
      }
      return res.json({ success: true, items, page, pageSize, total: Number(countRows[0]?.total || 0) })
    } catch (error) {
      return sendServerError(res, error, 'ไม่สามารถโหลดคำขอสมัครได้')
    }
  })

  router.post('/admin/registrations/:id/approve', lineLoginRateLimiter, authenticateToken, requireAdmin, async (req, res) => {
    if (!isLineRegistrationEnabled()) return notFound(res)
    const requestId = Number(req.params.id)
    if (!Number.isInteger(requestId) || requestId <= 0) return res.status(400).json({ success: false, error: 'รหัสคำขอไม่ถูกต้อง' })

    const connection = await db.getConnection()
    let approvedRequest
    let username
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query(
        `SELECT * FROM registration_requests WHERE id = ? LIMIT 1 FOR UPDATE`,
        [requestId],
      )
      if (!rows.length) {
        await connection.rollback()
        return res.status(404).json({ success: false, error: 'ไม่พบคำขอสมัครนี้' })
      }
      const request = rows[0]
      if (request.status !== 'pending') {
        await connection.rollback()
        return res.status(409).json({ success: false, error: `คำขอนี้ถูกดำเนินการแล้ว (${statusMessage(request.status)})` })
      }

      const [linked] = await connection.query(
        `SELECT user_id FROM accounts WHERE line_user_id = ? LIMIT 1 FOR UPDATE`,
        [request.line_user_id],
      )
      if (linked.length) {
        await connection.query(
          `UPDATE registration_requests
           SET status = 'rejected', pending_line_user_id = NULL,
               reject_reason = 'LINE นี้ถูกผูกกับบัญชีอื่นแล้ว', reviewed_by = ?, reviewed_at = NOW()
           WHERE id = ?`,
          [req.user.id, requestId],
        )
        await connection.query(
          `INSERT INTO registration_audit_log (registration_request_id, actor_user_id, action, reason)
           VALUES (?, ?, 'rejected', ?)`,
          [requestId, req.user.id, 'LINE นี้ถูกผูกกับบัญชีอื่นแล้ว'],
        )
        await connection.commit()
        const notification = await notifyRegistrationResult(
          db,
          { ...request, id: requestId },
          'rejected',
          'คำขอสมัคร Meowverse ไม่สามารถอนุมัติได้ เนื่องจาก LINE นี้ถูกผูกกับบัญชีอื่นแล้ว กรุณาติดต่อร้าน',
        )
        return res.status(409).json({ success: false, error: 'LINE นี้ถูกผูกกับบัญชีอื่นแล้ว จึงไม่สามารถอนุมัติได้', notification })
      }

      username = await allocateMemberCode(connection)
      const randomPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10)
      const [accountResult] = await connection.query(
        `INSERT INTO accounts
          (username, password, password_set_at, role, full_name, phone_number,
           phone_number_normalized, address, line_user_id, line_display_name,
           line_linked_at, member_status, token_version)
         VALUES (?, ?, NULL, 'user', ?, ?, ?, ?, ?, ?, NOW(), 'approved', 0)`,
        [username, randomPasswordHash, request.full_name, request.phone, request.phone_normalized,
          request.address, request.line_user_id, request.line_display_name],
      )
      await connection.query(
        `UPDATE registration_requests
         SET status = 'approved', pending_line_user_id = NULL, reviewed_by = ?,
             reviewed_at = NOW(), created_account_id = ?
         WHERE id = ?`,
        [req.user.id, accountResult.insertId, requestId],
      )
      await connection.query(
        `INSERT INTO registration_audit_log (registration_request_id, actor_user_id, action)
         VALUES (?, ?, 'approved')`,
        [requestId, req.user.id],
      )
      await connection.commit()
      approvedRequest = {
        ...request,
        id: requestId,
        created_account_id: accountResult.insertId,
        full_name: request.full_name,
        line_user_id: request.line_user_id,
      }
    } catch (error) {
      await connection.rollback().catch(() => {})
      if (error?.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ success: false, error: 'สร้างบัญชีไม่สำเร็จเนื่องจากรหัสสมาชิกซ้ำ กรุณาลองใหม่' })
      }
      return sendServerError(res, error, 'ไม่สามารถอนุมัติคำขอสมัครได้')
    } finally {
      connection.release()
    }

    const notification = await notifyRegistrationResult(
      db,
      approvedRequest,
      'approved',
      `อนุมัติสมาชิก Meowverse แล้ว\nรหัสสมาชิก: ${username}\nเข้าสู่ระบบได้ที่ ${getFrontendOrigin()}/login\nคุณสามารถตั้งรหัสผ่านได้ภายหลังที่บัญชีของฉัน`,
    )
    return res.json({ success: true, username, notification, message: 'อนุมัติสมาชิกและสร้างบัญชีเรียบร้อยแล้ว' })
  })

  router.post('/admin/registrations/:id/reject', lineLoginRateLimiter, authenticateToken, requireAdmin, async (req, res) => {
    if (!isLineRegistrationEnabled()) return notFound(res)
    const requestId = Number(req.params.id)
    const reason = cleanText(req.body?.reason, 500)
    if (!Number.isInteger(requestId) || requestId <= 0 || reason.length < 2) {
      return res.status(400).json({ success: false, error: 'กรุณาระบุรหัสคำขอและเหตุผลการปฏิเสธ' })
    }

    const connection = await db.getConnection()
    let rejectedRequest
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query(
        'SELECT * FROM registration_requests WHERE id = ? LIMIT 1 FOR UPDATE',
        [requestId],
      )
      if (!rows.length) {
        await connection.rollback()
        return res.status(404).json({ success: false, error: 'ไม่พบคำขอสมัครนี้' })
      }
      if (rows[0].status !== 'pending') {
        await connection.rollback()
        return res.status(409).json({ success: false, error: `คำขอนี้ถูกดำเนินการแล้ว (${statusMessage(rows[0].status)})` })
      }
      await connection.query(
        `UPDATE registration_requests
         SET status = 'rejected', pending_line_user_id = NULL, reject_reason = ?,
             reviewed_by = ?, reviewed_at = NOW()
         WHERE id = ?`,
        [reason, req.user.id, requestId],
      )
      await connection.query(
        `INSERT INTO registration_audit_log (registration_request_id, actor_user_id, action, reason)
         VALUES (?, ?, 'rejected', ?)`,
        [requestId, req.user.id, reason],
      )
      await connection.commit()
      rejectedRequest = { ...rows[0], id: requestId, line_user_id: rows[0].line_user_id }
    } catch (error) {
      await connection.rollback().catch(() => {})
      return sendServerError(res, error, 'ไม่สามารถปฏิเสธคำขอสมัครได้')
    } finally {
      connection.release()
    }

    const notification = await notifyRegistrationResult(
      db,
      rejectedRequest,
      'rejected',
      `คำขอสมัคร Meowverse ยังไม่ผ่านการอนุมัติ\nเหตุผล: ${reason}\nหากต้องการสอบถาม กรุณาติดต่อร้าน`,
    )
    return res.json({ success: true, notification, message: 'ปฏิเสธคำขอและบันทึกเหตุผลแล้ว' })
  })

  router.get('/admin/members/line-status', lineLoginRateLimiter, authenticateToken, requireAdmin, async (req, res) => {
    if (!isLineRegistrationEnabled()) return notFound(res)
    const search = cleanText(req.query.search, 100)
    const linked = ['linked', 'unlinked'].includes(String(req.query.linked)) ? String(req.query.linked) : 'all'
    const { page, pageSize, offset } = parsePagination(req.query)
    const params = []
    const conditions = ["LOWER(role) = 'user'"]
    if (search) {
      conditions.push('(username LIKE ? OR full_name LIKE ? OR phone_number LIKE ?)')
      params.push(`%${search}%`, `%${search}%`, `%${search}%`)
    }
    if (linked === 'linked') conditions.push('line_user_id IS NOT NULL')
    if (linked === 'unlinked') conditions.push('line_user_id IS NULL')
    try {
      const where = conditions.join(' AND ')
      const [countRows] = await db.query(`SELECT COUNT(*) AS total FROM accounts WHERE ${where}`, params)
      const [rows] = await db.query(
        `SELECT user_id, username, full_name, phone_number, line_user_id, line_display_name,
                member_status, line_linked_at
         FROM accounts WHERE ${where} ORDER BY user_id DESC LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )
      return res.json({ success: true, items: rows, total: Number(countRows[0]?.total || 0), page, pageSize })
    } catch (error) {
      return sendServerError(res, error, 'ไม่สามารถโหลดสถานะสมาชิก LINE ได้')
    }
  })

  return router
}

