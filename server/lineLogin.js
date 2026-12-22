import crypto from 'node:crypto'
import express from 'express'
import bcrypt from 'bcryptjs'
import { buildLoginResponse, authenticateToken } from './auth.js'
import { lineLoginRateLimiter, PublicError, safeEqualStrings } from './security.js'
import { createRegistrationSession, isLineRegistrationEnabled } from './lineRegistration.js'

const LINE_AUTHORIZE_URL = 'https://access.line.me/oauth2/v2.1/authorize'
const LINE_TOKEN_URL = 'https://api.line.me/oauth2/v2.1/token'
const LINE_VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify'
const LINE_FRIENDSHIP_URL = 'https://api.line.me/friendship/v1/status'
const LINE_API_TIMEOUT_MS = 8_000
const STATE_TTL_MINUTES = 10
const TICKET_TTL_SECONDS = 60

function isEnabled() {
  return String(process.env.LINE_LOGIN_ENABLED || '').trim().toLowerCase() === 'true'
}

function frontendOrigin() {
  const origin = String(process.env.FRONTEND_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .find(Boolean)
  return origin || 'http://localhost:5173'
}

function getLineConfig() {
  return {
    channelId: String(process.env.LINE_LOGIN_CHANNEL_ID || '').trim(),
    channelSecret: String(process.env.LINE_LOGIN_CHANNEL_SECRET || '').trim(),
    callbackUrl: String(process.env.LINE_LOGIN_CALLBACK_URL || '').trim(),
  }
}

function hasLineConfig() {
  const config = getLineConfig()
  return Boolean(config.channelId && config.channelSecret && config.callbackUrl)
}

export function canIssueLineLoginToken(account, expectedTokenVersion = null) {
  if (!account || String(account.role || '').toLowerCase() !== 'user') return false
  if (!account.line_user_id) return false
  if (account.member_status && String(account.member_status).toLowerCase() !== 'approved') return false
  if (expectedTokenVersion === null || expectedTokenVersion === undefined) return true
  return Number(account.token_version) === Number(expectedTokenVersion)
}

function notFound(res) {
  return res.status(404).json({ success: false, error: 'ไม่พบเส้นทางนี้' })
}

function singleQueryValue(value) {
  if (Array.isArray(value)) return String(value[0] || '')
  return String(value || '')
}

function redirectTo(res, path, query = {}) {
  const url = new URL(path, frontendOrigin())
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value)
  }
  return res.redirect(302, url.toString())
}

function redirectLogin(res, reason) {
  return redirectTo(res, '/login', { line: reason })
}

function lineConfigError() {
  return new PublicError('ระบบ LINE ยังตั้งค่าไม่ครบ กรุณาติดต่อผู้ดูแลระบบ', 503)
}

async function requestLineApi(url, options, errorMessage) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), LINE_API_TIMEOUT_MS)
  try {
    const response = await fetch(url, { ...options, signal: controller.signal })
    if (!response.ok) throw new PublicError(errorMessage, 502)
    return await response.json()
  } catch (error) {
    if (error instanceof PublicError) throw error
    if (error?.name === 'AbortError') {
      throw new PublicError('เชื่อมต่อ LINE ใช้เวลานานเกินไป กรุณาลองใหม่', 504)
    }
    throw new PublicError(errorMessage, 502)
  } finally {
    clearTimeout(timeout)
  }
}

async function exchangeCodeForLineIdentity(code) {
  const config = getLineConfig()
  const tokenBody = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.callbackUrl,
    client_id: config.channelId,
    client_secret: config.channelSecret,
  })
  const tokenData = await requestLineApi(
    LINE_TOKEN_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody,
    },
    'ไม่สามารถเชื่อมต่อบัญชี LINE ได้ กรุณาลองใหม่',
  )

  if (!tokenData.id_token || !tokenData.access_token) {
    throw new PublicError('LINE ไม่ส่งข้อมูลยืนยันตัวตนกลับมา กรุณาลองใหม่', 502)
  }

  const verifyBody = new URLSearchParams({
    id_token: String(tokenData.id_token),
    client_id: config.channelId,
  })
  const identity = await requestLineApi(
    LINE_VERIFY_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: verifyBody,
    },
    'ตรวจสอบตัวตน LINE ไม่สำเร็จ กรุณาลองใหม่',
  )

  if (!identity.sub || !identity.nonce) {
    throw new PublicError('ข้อมูลยืนยันตัวตน LINE ไม่ครบถ้วน กรุณาลองใหม่', 502)
  }

  const friendship = await requestLineApi(
    LINE_FRIENDSHIP_URL,
    { headers: { Authorization: `Bearer ${tokenData.access_token}` } },
    'ตรวจสอบสถานะการเป็นเพื่อนกับ LINE OA ไม่สำเร็จ กรุณาลองใหม่',
  )

  return {
    lineUserId: String(identity.sub),
    displayName: String(identity.name || '').trim().slice(0, 255),
    nonce: String(identity.nonce),
    friendFlag: friendship.friendFlag === true,
  }
}

export async function consumeLoginState(db, state) {
  const [result] = await db.query(
    `UPDATE line_login_states
     SET used_at = NOW()
     WHERE state = ? AND used_at IS NULL AND expires_at > NOW()`,
    [state],
  )
  if (result.affectedRows !== 1) return null

  const [rows] = await db.query(
    `SELECT id, state, nonce, mode, user_id
     FROM line_login_states
     WHERE state = ?
     LIMIT 1`,
    [state],
  )
  return rows[0] || null
}

async function createLoginTicket(db, userId, tokenVersion) {
  const ticket = crypto.randomBytes(32).toString('hex')
  const ticketHash = crypto.createHash('sha256').update(ticket).digest('hex')
  await db.query(
    `INSERT INTO line_login_tickets (ticket_hash, user_id, token_version, expires_at)
     VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ${TICKET_TTL_SECONDS} SECOND))`,
    [ticketHash, userId, Number(tokenVersion) || 0],
  )
  return ticket
}

export async function consumeLoginTicket(db, ticket) {
  const ticketHash = crypto.createHash('sha256').update(ticket).digest('hex')
  const [result] = await db.query(
    `UPDATE line_login_tickets
     SET used_at = NOW()
     WHERE ticket_hash = ? AND used_at IS NULL AND expires_at > NOW()`,
    [ticketHash],
  )
  if (result.affectedRows !== 1) return null

  const [rows] = await db.query(
    `SELECT id, user_id, token_version
     FROM line_login_tickets
     WHERE ticket_hash = ?
     LIMIT 1`,
    [ticketHash],
  )
  return rows[0] || null
}

async function ensureAccountLineColumns(db) {
  const [columns] = await db.query(`
    SELECT COLUMN_NAME AS columnName
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'accounts'
      AND COLUMN_NAME IN ('line_user_id', 'line_display_name', 'line_linked_at')
  `)
  const columnNames = new Set(columns.map((row) => row.columnName))
  if (!columnNames.has('line_user_id')) {
    await db.query('ALTER TABLE accounts ADD COLUMN line_user_id VARCHAR(64) NULL')
  }
  if (!columnNames.has('line_display_name')) {
    await db.query('ALTER TABLE accounts ADD COLUMN line_display_name VARCHAR(255) NULL')
  }
  if (!columnNames.has('line_linked_at')) {
    await db.query('ALTER TABLE accounts ADD COLUMN line_linked_at DATETIME NULL')
  }

  const [indexes] = await db.query(`
    SELECT INDEX_NAME AS indexName
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'accounts'
      AND INDEX_NAME = 'uq_accounts_line_user_id'
    LIMIT 1
  `)
  if (!indexes.length) {
    await db.query('ALTER TABLE accounts ADD UNIQUE INDEX uq_accounts_line_user_id (line_user_id)')
  }
}

export async function ensureLineLoginSchema(db) {
  await ensureAccountLineColumns(db)
  await db.query(`
    CREATE TABLE IF NOT EXISTS line_login_states (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      state CHAR(64) NOT NULL,
      nonce CHAR(64) NOT NULL,
      mode ENUM('login', 'link') NOT NULL,
      user_id INT NULL,
      expires_at DATETIME NOT NULL,
      used_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_line_login_states_state (state),
      KEY idx_line_login_states_expires_at (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS line_login_tickets (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      ticket_hash CHAR(64) NOT NULL,
      user_id INT NOT NULL,
      token_version INT NOT NULL DEFAULT 0,
      expires_at DATETIME NOT NULL,
      used_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_line_login_tickets_hash (ticket_hash),
      KEY idx_line_login_tickets_expires_at (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  const [ticketColumns] = await db.query(`
    SELECT COLUMN_NAME AS columnName
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'line_login_tickets'
      AND COLUMN_NAME = 'token_version'
  `)
  if (!ticketColumns.length) {
    await db.query(
      'ALTER TABLE line_login_tickets ADD COLUMN token_version INT NOT NULL DEFAULT 0 AFTER user_id',
    )
  }

  const cleanup = () =>
    Promise.all([
      db.query('DELETE FROM line_login_states WHERE expires_at < NOW() OR used_at < DATE_SUB(NOW(), INTERVAL 1 HOUR)'),
      db.query('DELETE FROM line_login_tickets WHERE expires_at < NOW() OR used_at < DATE_SUB(NOW(), INTERVAL 1 HOUR)'),
    ]).catch(() => {})
  cleanup()
  setInterval(cleanup, 10 * 60 * 1000).unref?.()
}

function checkNonce(state, identity) {
  const expected = Buffer.from(state.nonce)
  const actual = Buffer.from(identity.nonce)
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

export function createLineLoginRouter({ db }) {
  const router = express.Router()

  router.get('/config', lineLoginRateLimiter, async (_req, res) => {
    return res.json({
      enabled: isEnabled(),
      registrationEnabled: isLineRegistrationEnabled(),
      addFriendUrl: isEnabled() ? String(process.env.LINE_OA_ADD_FRIEND_URL || '').trim() : '',
    })
  })

  router.post('/start', lineLoginRateLimiter, async (req, res) => {
    if (!isEnabled()) return notFound(res)
    if (!hasLineConfig()) return res.status(503).json({ success: false, error: lineConfigError().message })

    const mode = String(req.body?.mode || 'login')
    if (!['login', 'link', 'register'].includes(mode)) {
      return res.status(400).json({ success: false, error: 'รูปแบบการเชื่อมต่อ LINE ไม่ถูกต้อง' })
    }

    const createState = async () => {
      const state = crypto.randomBytes(32).toString('hex')
      const nonce = crypto.randomBytes(32).toString('hex')
      const userId = mode === 'link' ? Number(req.user?.id) : null
      if (mode === 'link' && (!Number.isInteger(userId) || userId <= 0)) {
        return res.status(401).json({ success: false, error: 'กรุณาเข้าสู่ระบบก่อนเชื่อมต่อ LINE' })
      }
      if (mode === 'link' && String(req.user?.role || '').toLowerCase() !== 'user') {
        return res.status(403).json({ success: false, error: 'เฉพาะบัญชีสมาชิกเท่านั้นที่เชื่อมต่อ LINE ได้' })
      }

      await db.query(
        `INSERT INTO line_login_states (state, nonce, mode, user_id, expires_at)
         VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ${STATE_TTL_MINUTES} MINUTE))`,
        [state, nonce, mode, userId],
      )

      const params = new URLSearchParams({
        response_type: 'code',
        client_id: getLineConfig().channelId,
        redirect_uri: getLineConfig().callbackUrl,
        state,
        nonce,
        scope: 'profile openid',
        bot_prompt: 'aggressive',
      })
      return res.json({ authorizeUrl: `${LINE_AUTHORIZE_URL}?${params.toString()}` })
    }

    if (mode === 'register' && !isLineRegistrationEnabled()) return notFound(res)
    if (mode === 'link') return authenticateToken(req, res, createState)
    return createState()
  })

  router.get('/callback', lineLoginRateLimiter, async (req, res) => {
    if (!isEnabled()) return notFound(res)
    if (!hasLineConfig()) return redirectLogin(res, 'error')

    const stateValue = singleQueryValue(req.query.state)
    const state = stateValue ? await consumeLoginState(db, stateValue) : null
    if (!state) return redirectLogin(res, 'error')
    if (singleQueryValue(req.query.error) === 'access_denied') return redirectLogin(res, 'cancelled')

    const code = singleQueryValue(req.query.code)
    if (!code) return redirectLogin(res, 'error')

    try {
      const identity = await exchangeCodeForLineIdentity(code)
      if (!checkNonce(state, identity)) return redirectLogin(res, 'error')

      if (state.mode === 'link') {
        if (!identity.friendFlag) return redirectTo(res, '/line/add-friend', { mode: 'link' })

        const connection = await db.getConnection()
        try {
          await connection.beginTransaction()
          const [existing] = await connection.query(
            'SELECT user_id FROM accounts WHERE line_user_id = ? LIMIT 1 FOR UPDATE',
            [identity.lineUserId],
          )
          if (existing.length && Number(existing[0].user_id) !== Number(state.user_id)) {
            await connection.rollback()
            return redirectTo(res, '/profile', { line: 'already_linked' })
          }

          const [targetRows] = await connection.query(
            "SELECT user_id FROM accounts WHERE user_id = ? AND LOWER(role) = 'user' LIMIT 1 FOR UPDATE",
            [state.user_id],
          )
          if (!targetRows.length) {
            await connection.rollback()
            return redirectTo(res, '/profile', { line: 'error' })
          }

          await connection.query(
            `UPDATE accounts
             SET line_user_id = ?, line_display_name = ?, line_linked_at = NOW()
             WHERE user_id = ?`,
            [identity.lineUserId, identity.displayName || null, state.user_id],
          )
          await connection.commit()
          return redirectTo(res, '/profile', { line: 'linked' })
        } catch (error) {
          await connection.rollback().catch(() => {})
          if (error?.code === 'ER_DUP_ENTRY') return redirectTo(res, '/profile', { line: 'already_linked' })
          return redirectTo(res, '/profile', { line: 'error' })
        } finally {
          connection.release()
        }
      }

      const [accounts] = await db.query(
        `SELECT user_id, username, role, full_name, token_version, line_user_id, member_status
         FROM accounts
         WHERE line_user_id = ?
         LIMIT 1`,
        [identity.lineUserId],
      )
      if (accounts.length && String(accounts[0].role || '').toLowerCase() !== 'user') {
        return redirectLogin(res, 'not_allowed')
      }
      if (accounts.length && !canIssueLineLoginToken(accounts[0])) {
        if (isLineRegistrationEnabled()) {
          const statusTicket = await createRegistrationSession(db, {
            lineUserId: identity.lineUserId,
            displayName: identity.displayName,
          })
          return redirectTo(res, '/register-line/status', { ticket: statusTicket })
        }
        return redirectLogin(res, 'not_approved')
      }
      if (!accounts.length) {
        if (!identity.friendFlag) return redirectTo(res, '/line/add-friend', { mode: 'register' })
        const registrationTicket = await createRegistrationSession(db, {
          lineUserId: identity.lineUserId,
          displayName: identity.displayName,
        })
        return redirectTo(res, '/register-line', { ticket: registrationTicket })
      }

      const ticket = await createLoginTicket(db, accounts[0].user_id, accounts[0].token_version)
      return redirectTo(res, '/line/callback', { ticket })
    } catch (error) {
      if (error?.expose) return redirectLogin(res, 'error')
      return redirectLogin(res, 'error')
    }
  })

  router.post('/exchange', lineLoginRateLimiter, async (req, res) => {
    if (!isEnabled()) return notFound(res)
    const ticket = String(req.body?.ticket || '').trim()
    if (!/^[a-f0-9]{64}$/i.test(ticket)) {
      return res.status(400).json({ success: false, error: 'ลิงก์เข้าสู่ระบบ LINE ไม่ถูกต้องหรือหมดอายุ' })
    }

    try {
      const consumed = await consumeLoginTicket(db, ticket)
      if (!consumed) {
        return res.status(400).json({ success: false, error: 'ลิงก์เข้าสู่ระบบ LINE ไม่ถูกต้องหรือหมดอายุ' })
      }
      const [accounts] = await db.query(
        `SELECT user_id, username, role, full_name, token_version, line_user_id, member_status
         FROM accounts
         WHERE user_id = ?
           AND token_version = ?
           AND line_user_id IS NOT NULL
           AND LOWER(role) = 'user'
         LIMIT 1`,
        [consumed.user_id, consumed.token_version],
      )
      if (!accounts.length || !canIssueLineLoginToken(accounts[0], consumed.token_version)) {
        return res.status(401).json({ success: false, error: 'ไม่พบบัญชีสมาชิกนี้แล้วหรือเซสชันถูกยกเลิก' })
      }
      return res.json(buildLoginResponse(accounts[0], { remember: true, authMethod: 'line' }))
    } catch {
      return res.status(500).json({ success: false, error: 'ไม่สามารถเข้าสู่ระบบด้วย LINE ได้ กรุณาลองใหม่' })
    }
  })

  router.get('/status', lineLoginRateLimiter, authenticateToken, async (req, res) => {
    if (!isEnabled()) return notFound(res)
    if (String(req.user?.role || '').toLowerCase() !== 'user') return notFound(res)
    const [rows] = await db.query(
      'SELECT line_user_id, line_display_name FROM accounts WHERE user_id = ? LIMIT 1',
      [req.user.id],
    )
    if (!rows.length) return res.status(404).json({ success: false, error: 'ไม่พบบัญชีผู้ใช้' })
    return res.json({
      linked: Boolean(rows[0].line_user_id),
      displayName: rows[0].line_display_name || '',
    })
  })

  router.post('/unlink', lineLoginRateLimiter, authenticateToken, async (req, res) => {
    if (!isEnabled()) return notFound(res)
    if (String(req.user?.role || '').toLowerCase() !== 'user') return notFound(res)
    const password = String(req.body?.password || '')
    if (!password) return res.status(400).json({ success: false, error: 'กรุณากรอกรหัสผ่านเพื่อยืนยันการยกเลิก' })

    const [rows] = await db.query(
      'SELECT user_id, password, line_user_id FROM accounts WHERE user_id = ? LIMIT 1',
      [req.user.id],
    )
    if (!rows.length) return res.status(404).json({ success: false, error: 'ไม่พบบัญชีผู้ใช้' })
    if (!rows[0].line_user_id) return res.status(400).json({ success: false, error: 'บัญชีนี้ยังไม่ได้เชื่อมต่อ LINE' })

    const storedPassword = String(rows[0].password || '')
    const valid = /^\$2[aby]\$/.test(storedPassword)
      ? await bcrypt.compare(password, storedPassword)
      : Boolean(storedPassword) && safeEqualStrings(storedPassword, password)
    if (!valid) return res.status(401).json({ success: false, error: 'รหัสผ่านไม่ถูกต้อง' })

    await db.query(
      `UPDATE accounts
       SET line_user_id = NULL, line_display_name = NULL, line_linked_at = NULL
       WHERE user_id = ?`,
      [req.user.id],
    )
    return res.json({ success: true, message: 'ยกเลิกการเชื่อมต่อ LINE เรียบร้อยแล้ว' })
  })

  return router
}
