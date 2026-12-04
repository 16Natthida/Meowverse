import cors from 'cors'
import bcrypt from 'bcryptjs'
import dotenv from 'dotenv'
import express from 'express'
import mysql from 'mysql2/promise'
import path from 'node:path'
import { mkdirSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  assertAuthConfig,
  authenticateToken,
  authorizeApiRequest,
  buildLoginResponse,
  ensureAuthSchema,
  requireAdmin,
  requireOwnership,
  revokeAllUserTokens,
  revokeToken,
} from './auth.js'
import {
  apiErrorHandler,
  apiRateLimiter,
  createImageUpload,
  createUploadsGuard,
  loginRateLimiter,
  parseTrustProxy,
  registerRateLimiter,
  safeEqualStrings,
  securityHeaders,
  sendServerError,
  signUploadUrl,
  uploadsStaticOptions,
  validatePassword,
} from './security.js'
import { isPlausiblePhoneNumber, normalizePhoneNumber } from './accountUtils.js'
import { createLineLoginRouter, ensureLineLoginSchema } from './lineLogin.js'
import { createLineRegistrationRouter, ensureLineRegistrationSchema } from './lineRegistration.js'
import cartRouter from './cart.js'
import orderRouter, { deleteOrder, restoreReadyOrderStock } from './order.js'
import shippingRouter from './shipping.js'
import { DEFAULT_PREORDER_TERMS, normalizePreorderTerms } from './preorderTerms.js'
import { getShippingFeeSettings } from './shippingFees.js'
import { calculateChinaShippingBreakdown } from './chinaShipping.js'
import { aggregatePreorderFlavorBreakdown } from './preorderProgressBreakdown.js'
import {
  getFlavorPrice,
  getLowestFlavorPrice,
  parseFlavorPricesMap,
  serializeFlavorPrices,
} from './productPricing.js'
import {
  allocateImportFeeCents,
  buildImportFeeOptionKey,
  normalizeImportFeePackSize,
  resolvePackSize,
} from './importFeeGrouping.js'

dotenv.config()
assertAuthConfig()

const app = express()

// ถ้า API อยู่หลัง reverse proxy (nginx / Cloudflare) ให้ตั้ง TRUST_PROXY=1 ใน .env
// เพื่อให้ rate limit เห็น IP จริงของผู้ใช้
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY))

// Security headers (CSP, frame-ancestors, nosniff ฯลฯ) — ดู server/security.js
app.use(securityHeaders())

const port = Number(process.env.PORT || process.env.API_PORT || 3001)
const host = process.env.IP || process.env.HOST || '127.0.0.1'

// FRONTEND_ORIGIN ใส่ได้หลายค่าคั่นด้วย , เช่น https://meowversepantry.com,https://www.meowversepantry.com
const frontendOrigins = String(process.env.FRONTEND_ORIGIN || 'http://localhost:5173')
  .split(',')
  .map((value) => value.trim().replace(/\/+$/, ''))
  .filter(Boolean)
const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://192.168.1.25:5173',
]
// production อนุญาตเฉพาะโดเมนใน FRONTEND_ORIGIN, dev อนุญาต localhost เพิ่ม
const ALLOWED_ORIGINS = new Set(
  process.env.NODE_ENV === 'production' ? frontendOrigins : [...frontendOrigins, ...DEV_ORIGINS],
)
const CATEGORY_NAME_MAX_LENGTH = 100
const CATEGORY_DETAIL_MAX_LENGTH = 255
const CATEGORY_MIN_COUNT = 4
const DEFAULT_BANNER_IMAGE_URL = '/images/cat.jpg'
const DEFAULT_BRAND_LOGO_URL = ''
const DEFAULT_THEME_PRIMARY = '#b673ee'
const DEFAULT_THEME_ACCENT = '#ff93b8'
// หมายเหตุ: ค่าส่งจริงถูกอ่านแบบไดนามิกจาก site_settings ผ่าน getShippingFeeSettings()
// (ตั้งค่าได้ที่หน้าแอดมิน "บริษัทขนส่ง") ดูจุดใช้งานที่ createPreorderOrdersForClosedRound
// และ endpoint ยืนยันการชำระเงินด้านล่าง

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const uploadsDir = path.join(__dirname, 'uploads')
const distDir = path.join(__dirname, '..', 'dist')

mkdirSync(uploadsDir, { recursive: true })

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'meowverse',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 10,
  queueLimit: 0,
})

app.locals.db = pool

let hasPreorderQuantitySoldColumn = null
async function ensurePreorderQuantitySoldColumn() {
  if (hasPreorderQuantitySoldColumn !== null) {
    return hasPreorderQuantitySoldColumn
  }

  try {
    const [columns] = await pool.query(
      `SHOW COLUMNS FROM preorder_round_products LIKE 'quantity_sold'`,
    )
    if (columns.length === 0) {
      await pool.query(
        `ALTER TABLE preorder_round_products ADD COLUMN quantity_sold INT NOT NULL DEFAULT 0`,
      )
    }
    hasPreorderQuantitySoldColumn = true
  } catch (error) {
    console.error('Failed to ensure preorder_round_products.quantity_sold column:', error.message)
    hasPreorderQuantitySoldColumn = false
  }

  return hasPreorderQuantitySoldColumn
}

// เงื่อนไข SQL: ออเดอร์นี้ (หรือออเดอร์แม่ กรณีเป็นออเดอร์ที่แยกจากการตกหล่น)
// ต้องมีสลิปชำระเงินครั้งที่ 1 (Order_fee / Ready pay) ที่แอดมินกด "อนุมัติ" แล้วเท่านั้น
// จึงจะนับเป็นของที่ต้องรับเข้า — สลิปที่รอตรวจ / ถูกปฏิเสธ จะไม่ถูกนับ
function approvedFirstPaymentSql(orderAlias = 'o') {
  return `(
    EXISTS (
      SELECT 1 FROM payment pay_ok
      WHERE pay_ok.order_id = ${orderAlias}.order_id
        AND pay_ok.type IN ('Order_fee', 'Ready pay')
        AND pay_ok.status = 'Approved'
    )
    OR (
      COALESCE(${orderAlias}.split_parent_order_id, 0) > 0
      AND EXISTS (
        SELECT 1 FROM payment pay_ok_parent
        WHERE pay_ok_parent.order_id = ${orderAlias}.split_parent_order_id
          AND pay_ok_parent.type IN ('Order_fee', 'Ready pay')
          AND pay_ok_parent.status = 'Approved'
      )
    )
  )`
}

function resolveIntakeStatus(orderedQty, receivedQty) {
  const ordered = Math.max(Number(orderedQty) || 0, 0)
  const received = Math.max(Number(receivedQty) || 0, 0)

  if (ordered <= 0) {
    return 'Pending'
  }

  if (received >= ordered) {
    return 'Arrived'
  }

  // Any shortage, including receiving zero units, waits for the remaining
  // goods instead of becoming a separate Missing state automatically.
  return 'Delayed'
}

function resolveOrderStatusAfterIntake(
  currentStatus,
  fullReceived,
  allMissing,
  autoDelayShortage = false,
) {
  const status = String(currentStatus || '').trim()
  const importFeeStatuses = [
    'Wait_for_Import_Fee',
    'Pending_import_fee',
    'Import_slip_submitted',
    'Invalid import slip',
  ]

  // Receiving stock must not erase the payment step for preorder orders.
  if (importFeeStatuses.includes(status)) {
    return status
  }

  return fullReceived
    ? 'Ready_to_Ship'
    : autoDelayShortage
      ? 'Delayed'
      : allMissing
        ? 'Missing'
        : 'Partially_Received'
}

async function splitDelayedItemsFromOrder(
  connection,
  orderId,
  sourceDetailId = null,
  includeCompleteSource = false,
) {
  const [orderRows] = await connection.query(
    `SELECT order_id, user_id, total_amount, Order_type, deadline, import_fee_total,
            COALESCE(split_parent_order_id, 0) AS split_parent_order_id
     FROM orders
     WHERE order_id = ?
     LIMIT 1`,
    [orderId],
  )

  if (orderRows.length === 0 || Number(orderRows[0].split_parent_order_id) > 0) {
    return null
  }

  const parent = orderRows[0]
  const [delayedRows] = await connection.query(
    `SELECT od.detail_id, od.prod_id, od.flavor, od.pack_size, od.Price AS unit_price,
            od.qty AS ordered_qty, COALESCE(od.received_qty, 0) AS received_qty,
            od.Import_fee AS import_fee, od.item_type, od.preorder_round_id
     FROM order_details od
     WHERE od.order_id = ?
       AND (
         (
           od.detail_id = ?
           AND od.qty > COALESCE(od.received_qty, 0)
         )
         OR (
           ? = 1
           AND od.detail_id = ?
           AND od.qty > 0
         )
         OR (
           LOWER(COALESCE(od.arrival_status, '')) = 'delayed'
           AND od.qty > COALESCE(od.received_qty, 0)
         )
       )
       ORDER BY od.detail_id ASC`,
    [orderId, Number(sourceDetailId) || 0, includeCompleteSource ? 1 : 0, Number(sourceDetailId) || 0],
  )

  if (delayedRows.length === 0) return null

  let childOrderId
  const [existingChildren] = await connection.query(
    `SELECT order_id
     FROM orders
     WHERE split_parent_order_id = ?
       AND COALESCE(split_kind, 'delayed') <> 'refund'
     ORDER BY order_id DESC
     LIMIT 1`,
    [orderId],
  )

  if (existingChildren.length > 0) {
    childOrderId = Number(existingChildren[0].order_id)
  } else {
    const [childResult] = await connection.query(
      `INSERT INTO orders
       (user_id, total_amount, status, Order_type, deadline, import_fee_total, split_parent_order_id, split_kind)
       VALUES (?, 0, 'Delayed', ?, ?, 0, ?, 'delayed')`,
      [parent.user_id, parent.Order_type, parent.deadline || null, orderId],
    )
    childOrderId = Number(childResult.insertId)

    const [shippingRows] = await connection.query(
      `SELECT name, phone, address, notes, Shipping_Carrier
       FROM shipping
       WHERE order_id = ?
       ORDER BY ship_id DESC
       LIMIT 1`,
      [orderId],
    )
    if (shippingRows.length > 0) {
      const shipping = shippingRows[0]
      await connection.query(
        `INSERT INTO shipping (order_id, name, phone, address, notes, Shipping_Carrier)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          childOrderId,
          shipping.name,
          shipping.phone,
          shipping.address,
          shipping.notes,
          shipping.Shipping_Carrier,
        ],
      )
    }
  }

  for (const detail of delayedRows) {
    const orderedQty = Math.max(Number(detail.ordered_qty) || 0, 0)
    if (orderedQty <= 0) continue

    // A line is considered delayed as a whole when even one unit is missing.
    // Do not leave the received portion on the main order: the import-fee
    // workflow must show the original ordered quantity on the delayed side.
    await connection.query(
      `UPDATE order_details
       SET qty = 0, received_qty = 0, arrival_status = 'Delayed', Import_fee = 0
       WHERE detail_id = ?`,
      [detail.detail_id],
    )

    const [childDetailResult] = await connection.query(
      `INSERT INTO order_details
       (order_id, prod_id, flavor, Price, qty, received_qty, arrival_status, Import_fee, item_type, preorder_round_id)
       VALUES (?, ?, ?, ?, ?, 0, 'Delayed', 0, ?, ?)`,
      [
        childOrderId,
        detail.prod_id,
        detail.flavor || null,
        detail.unit_price,
        orderedQty,
        detail.item_type || null,
        detail.preorder_round_id || null,
      ],
    )
    if (detail.pack_size) {
      await connection.query('UPDATE order_details SET pack_size = ? WHERE detail_id = ?', [detail.pack_size, childDetailResult.insertId])
    }
  }

  return childOrderId
}

const PREORDER_PAYMENT_WINDOW_MS = 2 * 24 * 60 * 60 * 1000 // 2 วัน

async function createPreorderOrdersForClosedRound(connection, roundId) {
  const [minimumRows] = await connection.query(
    `SELECT
       prp.prod_id,
       p.prod_name AS name,
       COALESCE(prp.minimum_order_qty, 0) AS minimum_order_qty,
       COALESCE(SUM(c.qty), 0) AS quantity_reserved
     FROM preorder_round_products prp
     LEFT JOIN products p ON p.prod_id = prp.prod_id
     LEFT JOIN cart c
       ON c.preorder_round_id = prp.round_id
      AND c.prod_id = prp.prod_id
      AND c.item_type = 'preorder'
     WHERE prp.round_id = ?
     GROUP BY prp.prod_id, p.prod_name, prp.minimum_order_qty
     ORDER BY prp.prod_id`,
    [roundId],
  )

  const minimumNotReached = minimumRows
    .filter((row) => Number(row.quantity_reserved) < Number(row.minimum_order_qty))
    .map((row) => ({
      prod_id: Number(row.prod_id),
      name: row.name || '',
      minimum_order_qty: Number(row.minimum_order_qty) || 0,
      quantity_reserved: Number(row.quantity_reserved) || 0,
      shortfall: Math.max(
        (Number(row.minimum_order_qty) || 0) - (Number(row.quantity_reserved) || 0),
        0,
      ),
    }))

  const [roundRows] = await connection.query(
    'SELECT round_name AS name FROM preorder_rounds WHERE round_id = ? LIMIT 1',
    [roundId],
  )
  const roundName = roundRows[0]?.name || `รอบพรีออเดอร์ #${roundId}`

  const eligibleProductIds = new Set(
    minimumRows
      .filter((row) => Number(row.quantity_reserved) >= Number(row.minimum_order_qty))
      .map((row) => Number(row.prod_id)),
  )

  const [cartRows] = await connection.query(
    `SELECT
       c.cart_id,
       c.user_id,
       c.prod_id,
       c.qty,
       c.flavor,
       c.pack_size,
       c.item_type,
       c.preorder_round_id,
       p.flavor_prices AS flavorPrices,
       COALESCE(prp.minimum_order_qty, 0) AS minimum_order_qty,
       COALESCE(
         NULLIF(c.round_price, 0),
         NULLIF(prp.round_price, 0),
         NULLIF(p.preorder_price, 0),
         NULLIF(p.base_price, 0)
       ) AS price,
       COALESCE(prp.china_shipping_fee_thb, 0) AS china_shipping_fee_thb,
       p.prod_name AS name
     FROM cart c
     LEFT JOIN products p ON p.prod_id = c.prod_id
     LEFT JOIN preorder_round_products prp
       ON prp.round_id = c.preorder_round_id AND prp.prod_id = c.prod_id
     LEFT JOIN preorder_rounds r ON r.round_id = c.preorder_round_id
     WHERE c.item_type = 'preorder'
       AND c.preorder_round_id = ?
     ORDER BY c.user_id, c.cart_id`,
    [roundId],
  )

  const autoOrderSummary = { created: 0, skipped: 0, errors: [], minimumNotReached }

  const failedProductIds = new Set(minimumNotReached.map((row) => Number(row.prod_id)))
  const failedCartRows = cartRows.filter((row) => failedProductIds.has(Number(row.prod_id)))

  if (failedCartRows.length > 0) {
    const notifiedUsers = new Set()
    for (const row of failedCartRows) {
      const key = `${row.user_id}:${row.prod_id}`
      if (notifiedUsers.has(key)) continue
      notifiedUsers.add(key)

      const failedProduct = minimumNotReached.find(
        (item) => Number(item.prod_id) === Number(row.prod_id),
      )
      if (!failedProduct) continue

      await connection.query(
        `INSERT IGNORE INTO preorder_notifications
          (user_id, round_id, prod_id, notification_type, title, message, expires_at)
         VALUES (?, ?, ?, 'minimum_not_reached', ?, ?, DATE_ADD(NOW(), INTERVAL 1 DAY))`,
        [
          row.user_id,
          roundId,
          row.prod_id,
          'สินค้าไม่ถึงขั้นต่ำ ถูกลบออกจากตะกร้าแล้ว',
          `สินค้า ${failedProduct.name || 'รายการนี้'} ใน${roundName}มียอดรวม ${failedProduct.quantity_reserved}/${failedProduct.minimum_order_qty} ชิ้น ไม่ถึงขั้นต่ำ จึงถูกลบออกจากตะกร้าแล้ว`,
        ],
      )
    }

    await connection.query(
      `DELETE FROM cart
       WHERE preorder_round_id = ?
         AND item_type = 'preorder'
         AND prod_id IN (?)`,
      [roundId, [...failedProductIds]],
    )
  }

  const eligibleCartRows = cartRows.filter((row) => eligibleProductIds.has(Number(row.prod_id)))

  if (eligibleCartRows.length === 0) {
    return autoOrderSummary
  }

  const byUser = new Map()
  for (const row of eligibleCartRows) {
    // Match checkout pricing before calculating totals and saving order details.
    row.price = getFlavorPrice(row.flavorPrices, row.flavor, 'preorder', row.price)
    if (!byUser.has(row.user_id)) byUser.set(row.user_id, [])
    byUser.get(row.user_id).push(row)
  }

  const shippingFeeSettings = await getShippingFeeSettings(connection)

  for (const [userId, items] of byUser.entries()) {
    try {
      const subtotalAmount = items.reduce(
        (sum, item) => sum + (Number(item.price) || 0) * Number(item.qty || 0),
        0,
      )
      const chinaShippingBreakdown = await calculateChinaShippingBreakdown(items, connection)
      const chinaShippingTotalThb = chinaShippingBreakdown.total
      const shippingFee = shippingFeeSettings.preorder
      // Round 1 collects the product price plus China domestic shipping.
      // The Thai flat-rate shipping fee remains reserved for round 2.
      const totalAmount = subtotalAmount + chinaShippingTotalThb

      const deadline = new Date(Date.now() + PREORDER_PAYMENT_WINDOW_MS)
      const [customerRows] = await connection.query(
        'SELECT full_name FROM accounts WHERE user_id = ? LIMIT 1',
        [userId],
      )
      const customerNameSnapshot = customerRows[0]?.full_name || null
      const [orderResult] = await connection.query(
        `INSERT INTO orders
           (user_id, customer_name_snapshot, total_amount, shipping_fee, status, Order_type, deadline,
            china_shipping_total_thb)
         VALUES (?, ?, ?, ?, 'Pending', 'Preorder', ?, ?)`,
        [
          userId,
          customerNameSnapshot,
          totalAmount,
          shippingFee,
          deadline,
          chinaShippingTotalThb,
        ],
      )
      const orderId = orderResult.insertId

      for (const [index, item] of items.entries()) {
        await connection.query(
          `INSERT INTO order_details
             (order_id, prod_id, flavor, Price, qty, received_qty, arrival_status, Import_fee,
              item_type, preorder_round_id, china_shipping_fee_thb)
           VALUES (?, ?, ?, ?, ?, 0, 'Pending', 0, 'preorder', ?, ?)`,
          [
            orderId,
            item.prod_id,
            item.flavor || null,
            item.price,
            item.qty,
            item.preorder_round_id,
            chinaShippingBreakdown.itemFees[index] || 0,
          ],
        )

        await connection.query(
          `UPDATE preorder_round_products
           SET quantity_sold = COALESCE(quantity_sold, 0) + ?
           WHERE round_id = ? AND prod_id = ?`,
          [item.qty, item.preorder_round_id, item.prod_id],
        )
      }

      const cartIds = items.map((item) => item.cart_id)
      await connection.query(
        `DELETE FROM cart WHERE cart_id IN (${cartIds.map(() => '?').join(',')})`,
        cartIds,
      )

      autoOrderSummary.created++
    } catch (userErr) {
      console.error(`[auto-order] user_id=${userId} round_id=${roundId}`, userErr.message)
      autoOrderSummary.errors.push({ user_id: userId, error: userErr.message })
      autoOrderSummary.skipped++
    }
  }

  return autoOrderSummary
}

function resolvePreorderRoundStatus(statusValue, startDate, endDate, now = new Date()) {
  const normalizedStatus = String(statusValue || '').trim().toLowerCase()
  const start = new Date(startDate)
  const end = new Date(endDate)

  // เปลี่ยน Logic สำหรับ scheduled:
  if (normalizedStatus === 'scheduled') {
    // ถ้าเกินวันสิ้นสุดแล้ว ให้ปิดรอบ
    if (now > end) return 'closed'
    // ถ้าถึงวันเริ่มแล้ว (และยังไม่เกินวันปิด) ให้เปิดรอบเป็น active
    if (now >= start && now <= end) return 'active'
    // นอกนั้นให้คงสถานะ scheduled ไว้เหมือนเดิม
    return 'scheduled'
  }

  if (normalizedStatus === 'open') return 'active'
  if (normalizedStatus === 'archived') return 'archived'
  if (normalizedStatus === 'closed') return 'closed'

  // ตรวจสอบวันเวลาสำหรับสถานะอื่นๆ (เช่น active)
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
    return normalizedStatus === 'active' ? 'active' : 'closed'
  }

  if (now > end) return 'closed'

  return 'active'
}

function isImportFeeOnlyRoundName(name) {
  return /\((ตกหล่น|รอบตกหล่น)\)\s*$/i.test(String(name || '').trim())
}

async function createPreorderMinimumReminderNotifications(connection, now = new Date()) {
  const [rows] = await connection.query(
    `SELECT
       c.user_id,
       r.round_id,
       r.round_name,
       r.end_date,
       prp.prod_id,
       p.prod_name,
       COALESCE(prp.minimum_order_qty, 0) AS minimum_order_qty,
       COALESCE((
         SELECT SUM(reserved.qty)
         FROM cart reserved
         WHERE reserved.preorder_round_id = r.round_id
           AND reserved.prod_id = prp.prod_id
           AND reserved.item_type = 'preorder'
       ), 0) AS quantity_reserved
     FROM preorder_rounds r
     JOIN preorder_round_products prp ON prp.round_id = r.round_id
     JOIN products p ON p.prod_id = prp.prod_id
     JOIN cart c
       ON c.preorder_round_id = r.round_id
      AND c.prod_id = prp.prod_id
      AND c.item_type = 'preorder'
     WHERE LOWER(r.status) IN ('active', 'scheduled')
       AND r.start_date <= ?
       AND r.end_date > ?
       AND r.end_date <= DATE_ADD(?, INTERVAL 1 DAY)
     GROUP BY
       c.user_id,
       r.round_id,
       r.round_name,
       r.end_date,
       prp.prod_id,
       p.prod_name,
       prp.minimum_order_qty
     HAVING COALESCE(quantity_reserved, 0) < COALESCE(minimum_order_qty, 0)`,
    [now, now, now],
  )

  for (const row of rows) {
    await connection.query(
      `INSERT IGNORE INTO preorder_notifications
        (user_id, round_id, prod_id, notification_type, title, message, expires_at)
       VALUES (?, ?, ?, 'minimum_reminder', ?, ?, ?)`,
      [
        row.user_id,
        row.round_id,
        row.prod_id,
        'พรีออเดอร์ใกล้ปิดรอบ',
        `สินค้า ${row.prod_name || 'รายการนี้'} มียอดรวม ${Number(row.quantity_reserved) || 0}/${Number(row.minimum_order_qty) || 0} ชิ้น ยังขาดอีก ${Math.max((Number(row.minimum_order_qty) || 0) - (Number(row.quantity_reserved) || 0), 0)} ชิ้น ก่อนปิดรอบ`,
        row.end_date,
      ],
    )
  }
}

async function autoSyncPreorderRoundStatuses() {
  const connection = await pool.getConnection()

  try {
    await connection.beginTransaction()

    await createPreorderMinimumReminderNotifications(connection)

    const [roundRows] = await connection.query(
      `SELECT round_id, status, start_date, end_date
       FROM preorder_rounds
       WHERE LOWER(status) IN ('active', 'open', 'closed', 'scheduled')`,
    )

    const now = new Date()

    for (const row of roundRows) {
      const roundId = Number(row.round_id)
      if (!roundId) continue

      const previousStatus = String(row.status || '').trim().toLowerCase()
      const targetStatus = resolvePreorderRoundStatus(previousStatus, row.start_date, row.end_date, now)

      if (targetStatus === previousStatus) {
        continue
      }

      await connection.query('UPDATE preorder_rounds SET status = ? WHERE round_id = ?', [
        targetStatus,
        roundId,
      ])

      if (targetStatus === 'closed' && previousStatus !== 'closed') {
        await createPreorderOrdersForClosedRound(connection, roundId)
      }
    }

    await connection.commit()
  } catch (error) {
    await connection.rollback()
    console.error('[auto-sync] failed to update preorder round statuses:', error.message)
  } finally {
    connection.release()
  }
}

// ─────────────────────────────────────────────
// ยกเลิกออเดอร์ "พร้อมส่ง" (Ready) ที่ยังไม่ชำระเงินสำเร็จและเลยกำหนดเวลาที่ตั้งไว้ (deadline)
// เนื่องจากตอนนี้สต็อกถูกตัดไปแล้วตั้งแต่ตอนสร้างออเดอร์ (กดสั่งซื้อ) จึงต้องคืนสต็อก
// ก่อนลบออเดอร์เสมอ ครอบคลุมทั้งออเดอร์ที่ยังไม่แนบสลิป (Pending) และออเดอร์ที่แนบสลิป
// แล้วแต่ถูกแอดมินปฏิเสธ (Invalid slip) เพราะถือว่ายังไม่ชำระเงินสำเร็จเช่นกัน
// ส่วนออเดอร์ที่แนบสลิปรอตรวจสอบอยู่ (Slip_submitted) จะไม่ถูกยกเลิกอัตโนมัติ
// ─────────────────────────────────────────────
async function autoCancelExpiredReadyOrders() {
  const connection = await pool.getConnection()

  try {
    const [rows] = await connection.query(
      `SELECT order_id FROM orders
       WHERE Order_type = 'Ready' AND status IN ('Pending', 'Invalid slip')
         AND deadline IS NOT NULL AND deadline < NOW()`,
    )

    for (const row of rows) {
      await connection.beginTransaction()
      try {
        await restoreReadyOrderStock(connection, row.order_id)
        await deleteOrder(connection, row.order_id)
        await connection.commit()
      } catch (error) {
        await connection.rollback()
        console.error(`[auto-cancel] failed to cancel order #${row.order_id}:`, error.message)
      }
    }
  } catch (error) {
    console.error('[auto-cancel] failed to check expired ready orders:', error.message)
  } finally {
    connection.release()
  }
}

// ย้ายออเดอร์พรีออเดอร์รอบแรกที่หมดเวลาชำระไปเก็บเป็นประวัติ
// ใช้ row lock ร่วมกับขั้นตอนส่งสลิป, บันทึก snapshot และคืนยอดจองใน transaction เดียว
async function autoCancelExpiredPreorderOrders() {
  const connection = await pool.getConnection()

  try {
    const [rows] = await connection.query(
      `SELECT order_id FROM orders
       WHERE Order_type = 'Preorder'
         AND split_parent_order_id IS NULL
         AND status IN ('Pending', 'Invalid slip', 'Invalid_Slip')
         AND deadline IS NOT NULL AND deadline < NOW()
       ORDER BY deadline ASC, order_id ASC
       LIMIT 100`,
    )

    for (const row of rows) {
      await connection.beginTransaction()
      try {
        const [orderRows] = await connection.query(
          `SELECT o.order_id, o.user_id, o.customer_name_snapshot,
                  o.total_amount, o.status, o.Order_type,
                  o.Order_date, o.deadline, a.full_name, a.username,
                  pr.round_id, pr.round_name
           FROM orders o
           LEFT JOIN accounts a ON a.user_id = o.user_id
           LEFT JOIN (
             SELECT od.order_id, MIN(od.preorder_round_id) AS round_id
             FROM order_details od
             WHERE od.preorder_round_id IS NOT NULL
             GROUP BY od.order_id
           ) ord ON ord.order_id = o.order_id
           LEFT JOIN preorder_rounds pr ON pr.round_id = ord.round_id
           WHERE o.order_id = ?
             AND o.Order_type = 'Preorder'
             AND o.split_parent_order_id IS NULL
             AND o.status IN ('Pending', 'Invalid slip', 'Invalid_Slip')
             AND o.deadline IS NOT NULL AND o.deadline < NOW()
           LIMIT 1
           FOR UPDATE`,
          [row.order_id],
        )

        // Recheck after locking. A missing row or changed status means payment won the race.
        if (orderRows.length === 0) {
          await connection.rollback()
          continue
        }
        const order = orderRows[0]

        const [paymentRows] = await connection.query(
          `SELECT pay_id, type, amount, slip_img, Slip_date, status, payment_method
           FROM payment
           WHERE order_id = ? AND status IN ('Pending', 'Approved')
           LIMIT 1`,
          [order.order_id],
        )
        if (paymentRows.length > 0) {
          await connection.rollback()
          continue
        }

        const [detailRows] = await connection.query(
          `SELECT od.prod_id, od.flavor, od.qty, od.Price AS unit_price,
                  od.preorder_round_id, p.prod_name AS product_name
           FROM order_details od
           LEFT JOIN products p ON p.prod_id = od.prod_id
           WHERE od.order_id = ? AND od.item_type = 'preorder'
           ORDER BY od.detail_id ASC`,
          [order.order_id],
        )

        if (detailRows.length === 0) {
          throw new Error('expired preorder has no preorder items')
        }

        const [paymentHistory] = await connection.query(
          `SELECT pay_id, type, amount, slip_img, Slip_date, status, payment_method
           FROM payment
           WHERE order_id = ?
           ORDER BY pay_id ASC`,
          [order.order_id],
        )

        const [historyResult] = await connection.query(
          `INSERT INTO unpaid_preorder_orders
             (original_order_id, user_id, customer_name, customer_username,
              preorder_round_id, preorder_round_name, order_date, payment_deadline,
              total_amount, status_before, payment_snapshot, archived_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            order.order_id,
            order.user_id,
            order.customer_name_snapshot || order.full_name || order.username || `ลูกค้า #${order.user_id}`,
            order.username || null,
            order.round_id || null,
            order.round_name || (order.round_id ? `รอบ #${order.round_id}` : null),
            order.Order_date || null,
            order.deadline,
            order.total_amount,
            order.status,
            JSON.stringify(paymentHistory),
          ],
        )
        const historyId = historyResult.insertId

        for (const item of detailRows) {
          await connection.query(
            `INSERT INTO unpaid_preorder_order_items
               (history_id, prod_id, product_name, flavor, quantity, unit_price, line_total,
                preorder_round_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              historyId,
              item.prod_id,
              item.product_name || `สินค้า #${item.prod_id}`,
              item.flavor || null,
              item.qty,
              item.unit_price,
              (Number(item.qty) || 0) * (Number(item.unit_price) || 0),
              item.preorder_round_id || null,
            ],
          )
        }

        await connection.query(
          `UPDATE preorder_round_products prp
           JOIN (
             SELECT preorder_round_id, prod_id, SUM(qty) AS qty
             FROM order_details
             WHERE order_id = ? AND item_type = 'preorder' AND preorder_round_id IS NOT NULL
             GROUP BY preorder_round_id, prod_id
           ) od ON od.preorder_round_id = prp.round_id AND od.prod_id = prp.prod_id
           SET prp.quantity_sold = GREATEST(COALESCE(prp.quantity_sold, 0) - od.qty, 0)`,
          [row.order_id],
        )
        await deleteOrder(connection, row.order_id)
        await connection.commit()
      } catch (error) {
        await connection.rollback()
        console.error(`[auto-cancel] failed to archive preorder order #${row.order_id}:`, error.message)
      }
    }
  } catch (error) {
    console.error('[auto-cancel] failed to check expired preorder orders:', error.message)
  } finally {
    connection.release()
  }
}

function normalizeIntakeQuantity(value, fallback = 0) {
  // Ensure we return a non-negative integer.
  // Accept numbers or numeric strings (with commas or other chars) and clamp to >= 0.
  if (value === undefined || value === null || value === '') {
    return Math.max(0, Number(fallback) || 0)
  }

  // If it's already a number, coerce and truncate
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value))
  }

  // Try parsing strings: remove non-numeric characters except dot and minus
  const cleaned = String(value).replace(/[^0-9.-]+/g, '')
  const parsed = Number(cleaned)
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
    return Math.max(0, Number(fallback) || 0)
  }

  return Math.max(0, Math.trunc(parsed))
}

// อัปโหลดรูป: ตรวจชนิดไฟล์จากเนื้อไฟล์จริง, ตั้งชื่อ/นามสกุลเอง, สลิปแยกไป uploads/slips/
// ใช้งานเหมือนเดิม: upload.single('image') — ดู server/security.js
const upload = createImageUpload({ uploadsDir })

// Hold the order row lock while the slip file is being received. This closes the
// gap where expiry cleanup could archive an order after upload starts but before
// the payment transaction records its Pending payment row.
async function lockOrderDuringSlipUpload(req, res, next) {
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [rows] = await connection.query(
      'SELECT order_id FROM orders WHERE order_id = ? LIMIT 1 FOR UPDATE',
      [req.params.order_id],
    )
    if (!rows.length) {
      await connection.rollback()
      connection.release()
      return res.status(404).json({ error: 'ไม่พบข้อมูลออเดอร์' })
    }
    req.paymentUploadConnection = connection
    return next()
  } catch (error) {
    await connection.rollback().catch(() => {})
    connection.release()
    return next(error)
  }
}

function uploadSlipWhileOrderLocked(req, res, next) {
  // createImageUpload().single() returns an array of middleware functions.
  // Express can flatten that array when it is passed directly to a route, but
  // it cannot be invoked as one function here. Run each middleware in order so
  // the order lock remains active for the whole upload.
  const middlewares = upload.single('slip')
  let index = 0
  let finished = false

  const releaseUploadConnection = async () => {
    const connection = req.paymentUploadConnection
    req.paymentUploadConnection = null
    if (!connection) return

    await connection.rollback().catch(() => {})
    connection.release()
  }

  const fail = async (error) => {
    if (finished) return
    finished = true
    await releaseUploadConnection()
    next(error)
  }

  const runNext = (error) => {
    if (finished) return
    if (error) {
      void fail(error)
      return
    }

    const middleware = middlewares[index++]
    if (!middleware) {
      finished = true
      next()
      return
    }

    let called = false
    const middlewareNext = (middlewareError) => {
      if (called) return
      called = true
      runNext(middlewareError)
    }

    try {
      const result = middleware(req, res, middlewareNext)
      if (result && typeof result.then === 'function') {
        result.catch(middlewareNext)
      }
    } catch (middlewareError) {
      middlewareNext(middlewareError)
    }
  }

  runNext()
}

// CORS: อนุญาตเฉพาะ ALLOWED_ORIGINS (ดูด้านบน)
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || ALLOWED_ORIGINS.has(origin)) {
        return callback(null, true)
      }
      return callback(new Error('Not allowed by CORS'))
    },
    credentials: true,
    // token ที่ต่ออายุแล้วส่งกลับมาใน header นี้ (ดู server/auth.js)
    exposedHeaders: ['X-Refreshed-Token'],
  }),
)
app.use(express.json({ limit: '2mb' }))
// ไฟล์สลิปต้องมี URL ที่เซ็นแล้ว, ทุกไฟล์ถูก sandbox ไม่ให้รันสคริปต์ได้
app.use('/uploads', createUploadsGuard({ db: pool }), express.static(uploadsDir, uploadsStaticOptions))

// ตรวจสิทธิ์ทุกเส้นใต้ /api จากตาราง ACCESS_RULES ใน server/auth.js (default = admin only)
// ต้องอยู่ก่อน mount router ทุกตัว
app.use('/api', apiRateLimiter)
app.use('/api', authorizeApiRequest)
// user ทั่วไปเข้าถึงได้เฉพาะออเดอร์ของตัวเอง (admin ผ่านได้ทุกออเดอร์)
app.param('order_id', requireOwnership('orders', 'order_id', 'ไม่พบออเดอร์ที่ระบุ'))

app.use('/api/auth/line', createLineLoginRouter({ db: pool }))
app.use('/api/registration', createLineRegistrationRouter({ db: pool }))
app.use('/api/cart', cartRouter)
app.use('/api/orders', orderRouter)
app.use('/api/admin', shippingRouter)

// Active shipping providers are safe to expose to the checkout form.
// Management endpoints remain protected by the admin-only router above.
app.get('/api/shipping-providers', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT provider_id, provider_code, provider_name, tracking_url_template
       FROM shipping_providers
       WHERE is_active = 1
       ORDER BY provider_name ASC`,
    )
    res.json(rows)
  } catch (error) {
    console.error('Public shipping providers API Error:', error)
    sendServerError(res, error)
  }
})

// authenticateToken / requireAdmin ย้ายไปอยู่ที่ server/auth.js (ใช้ JWT แทน header x-user-*)

// ---- Login lockout (brute-force protection) ----
// ล็อกอินผิดได้ไม่เกิน 10 ครั้งต่อ username หากผิดครบ 10 ครั้ง
// จะถูกล็อกไม่ให้ login ชั่วคราว 10 นาที (แม้จะกรอกรหัสถูกในภายหลังก็ตาม)
const MAX_LOGIN_ATTEMPTS = 10
const LOGIN_LOCKOUT_MS = 10 * 60 * 1000 // 10 นาที

// เก็บสถานะการพยายาม login ไว้ใน memory ต่อ 1 รหัสสมาชิก/เบอร์โทร
// รูปแบบ: identifier -> { count, lockedUntil }
const loginAttemptsStore = new Map()

function getLoginAttemptKey(identifier) {
  const normalizedPhone = normalizePhoneNumber(identifier)
  return normalizedPhone || String(identifier || '').trim().toLowerCase()
}

function getLoginLockStatus(username) {
  const key = getLoginAttemptKey(username)
  const entry = loginAttemptsStore.get(key)
  if (!entry) return { locked: false, remainingMs: 0 }

  if (entry.lockedUntil && entry.lockedUntil > Date.now()) {
    return { locked: true, remainingMs: entry.lockedUntil - Date.now() }
  }

  // หมดเวลาล็อกแล้ว ให้เริ่มนับใหม่
  if (entry.lockedUntil && entry.lockedUntil <= Date.now()) {
    loginAttemptsStore.delete(key)
  }

  return { locked: false, remainingMs: 0 }
}

function registerFailedLoginAttempt(username) {
  const key = getLoginAttemptKey(username)
  const existing = loginAttemptsStore.get(key)
  const count = (existing?.count || 0) + 1

  if (count >= MAX_LOGIN_ATTEMPTS) {
    loginAttemptsStore.set(key, {
      count,
      lockedUntil: Date.now() + LOGIN_LOCKOUT_MS,
    })
    // ผิดครบ 10 ครั้ง -> ถูกล็อกทันที ส่งเวลาที่เหลือกลับไปให้ผู้เรียกใช้
    return { locked: true, remainingMs: LOGIN_LOCKOUT_MS }
  }

  loginAttemptsStore.set(key, { count, lockedUntil: null })
  return { locked: false, remainingMs: 0 }
}

// สร้าง response ตอนถูกล็อก พร้อม remainingSeconds ให้ frontend ใช้นับถอยหลัง
// (ใช้ "จำนวนวินาทีที่เหลือ" แทนเวลาสิ้นสุดแบบ timestamp เพื่อไม่ให้ผิดเพี้ยนเมื่อนาฬิกาเครื่องผู้ใช้ไม่ตรงกับเซิร์ฟเวอร์)
function buildLockedLoginResponse(remainingMs) {
  const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000))
  const remainingMinutes = Math.ceil(remainingSeconds / 60)
  return {
    success: false,
    locked: true,
    error: `เข้าสู่ระบบผิดเกินกำหนด กรุณาลองใหม่อีกครั้งใน ${remainingMinutes} นาที`,
    remainingSeconds,
    lockoutSeconds: Math.round(LOGIN_LOCKOUT_MS / 1000),
    lockedUntil: Date.now() + remainingMs,
  }
}

// บันทึกการ login ผิด แล้วตอบกลับ: ถ้าครบ 10 ครั้งให้ตอบ 429 (ถูกล็อก) ทันที
function respondFailedLogin(res, username) {
  const attempt = registerFailedLoginAttempt(username)
  if (attempt.locked) {
    return res.status(429).json(buildLockedLoginResponse(attempt.remainingMs))
  }

  return res.status(401).json({
    success: false,
    error: 'รหัสสมาชิก/เบอร์โทรหรือรหัสผ่านไม่ถูกต้อง',
  })
}

function clearLoginAttempts(username) {
  loginAttemptsStore.delete(getLoginAttemptKey(username))
}

async function handleLoginRequest(req, res) {
  const { username, password } = req.body || {}
  const identifier = String(username || '').trim()
  const loginAttemptKey = getLoginAttemptKey(identifier)

  if (!username || !password) {
    return res.status(400).json({
      success: false,
      error: 'กรุณากรอกรหัสสมาชิกหรือเบอร์โทร และรหัสผ่าน',
    })
  }

  const lockStatus = getLoginLockStatus(loginAttemptKey)
  if (lockStatus.locked) {
    return res.status(429).json(buildLockedLoginResponse(lockStatus.remainingMs))
  }

  try {
    let [rows] = await pool.query(
      `SELECT user_id, username, role, full_name, phone_number, password,
              token_version, member_status
       FROM accounts
       WHERE username = ?
       LIMIT 1`,
      [identifier],
    )

    if (rows.length === 0) {
      const normalizedPhone = normalizePhoneNumber(identifier)
      if (normalizedPhone && isPlausiblePhoneNumber(normalizedPhone)) {
        const [phoneRows] = await pool.query(
          `SELECT user_id, username, role, full_name, phone_number, password,
                  token_version, member_status
           FROM accounts
           WHERE phone_number_normalized = ?
           ORDER BY user_id ASC`,
          [normalizedPhone],
        )

        if (phoneRows.length > 1) {
          return res.status(409).json({
            success: false,
            error: 'เบอร์โทรนี้ผูกกับหลายบัญชี กรุณาใช้รหัสสมาชิกเข้าสู่ระบบแทน',
            code: 'DUPLICATE_PHONE_LOGIN',
          })
        }
        rows = phoneRows
      }
    }

    if (rows.length === 0) {
      return respondFailedLogin(res, loginAttemptKey)
    }

    const account = rows[0]
    if (
      String(account.role || '').toLowerCase() === 'user' &&
      account.member_status &&
      String(account.member_status).toLowerCase() !== 'approved'
    ) {
      return res.status(403).json({ success: false, error: 'บัญชีนี้ยังไม่ได้รับอนุมัติให้ใช้งาน' })
    }
    const storedPassword = String(account.password || '')
    const isHashedPassword = /^\$2[aby]\$/.test(storedPassword)

    const isValidPassword = isHashedPassword
      ? await bcrypt.compare(String(password), storedPassword)
      : Boolean(storedPassword) && safeEqualStrings(storedPassword, String(password))

    if (!isValidPassword) {
      return respondFailedLogin(res, loginAttemptKey)
    }

    // บัญชีเก่าที่ยังเก็บรหัสผ่านแบบไม่เข้ารหัส → แปลงเป็น bcrypt ทันทีที่ login สำเร็จ
    if (!isHashedPassword) {
      try {
        const upgradedHash = await bcrypt.hash(String(password), 10)
        await pool.query('UPDATE accounts SET password = ? WHERE user_id = ?', [
          upgradedHash,
          account.user_id,
        ])
      } catch (upgradeError) {
        console.error('[login] failed to upgrade legacy password hash:', upgradeError.message)
      }
    }

    clearLoginAttempts(loginAttemptKey)

    // "จดจำฉัน" → token อายุยาวขึ้น (เฉพาะ user ทั่วไป) — ดู getTokenPolicy ใน server/auth.js
    const remember = req.body?.remember === true || req.body?.remember === 'true'
    return res.json(buildLoginResponse(account, { remember }))
  } catch (error) {
    return sendServerError(res, error, 'error', { success: false })
  }
}

app.post('/login', loginRateLimiter, handleLoginRequest)
app.post('/api/login', loginRateLimiter, handleLoginRequest)

// ออกจากระบบเครื่องนี้: ยกเลิก token ใบที่ใช้อยู่
app.post('/api/logout', async (req, res) => {
  try {
    await revokeToken(pool, {
      tokenId: req.user.tokenId,
      userId: req.user.id,
      expiresAtSeconds: req.user.tokenExpiresAt,
    })
    return res.json({ success: true })
  } catch (error) {
    return sendServerError(res, error)
  }
})

// ออกจากระบบทุกอุปกรณ์: token ทุกใบของบัญชีนี้ใช้ไม่ได้ทันที
app.post('/api/logout-all', async (req, res) => {
  try {
    await revokeAllUserTokens(pool, req.user.id)
    return res.json({ success: true })
  } catch (error) {
    return sendServerError(res, error)
  }
})

app.post('/register', registerRateLimiter, async (req, res) => {
  const { username, password, full_name } = req.body || {}

  if (!username || !password || !full_name) {
    return res.status(400).json({ success: false, error: 'กรุณากรอกข้อมูลให้ครบถ้วน' })
  }

  const passwordError = validatePassword(password, { username })
  if (passwordError) {
    return res.status(400).json({ success: false, error: passwordError })
  }

  const trimmedUsername = String(username).trim()

  try {
    const [existing] = await pool.query(
      'SELECT user_id FROM accounts WHERE username = ? LIMIT 1',
      [trimmedUsername],
    )
    if (existing.length > 0) {
      return res.status(409).json({ success: false, error: 'ชื่อผู้ใช้นี้มีอยู่แล้ว กรุณาใช้ชื่ออื่น' })
    }

    const hashedPassword = await bcrypt.hash(String(password), 10)
    await pool.query(
      'INSERT INTO accounts (username, password, password_set_at, full_name, role) VALUES (?, ?, NOW(), ?, "User")',
      [trimmedUsername, hashedPassword, String(full_name).trim()],
    )

    return res.json({ success: true, message: 'ลงทะเบียนสำเร็จ' })
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, error: 'ชื่อผู้ใช้นี้มีอยู่แล้ว กรุณาใช้ชื่ออื่น' })
    }
    return sendServerError(res, error, 'error', { success: false })
  }
})

app.post('/api/register', registerRateLimiter, async (req, res) => {
  const { username, password, full_name } = req.body || {}

  if (!username || !password || !full_name) {
    return res.status(400).json({ success: false, error: 'กรุณากรอกข้อมูลให้ครบถ้วน' })
  }

  const passwordError = validatePassword(password, { username })
  if (passwordError) {
    return res.status(400).json({ success: false, error: passwordError })
  }

  const trimmedUsername = String(username).trim()

  try {
    const [existing] = await pool.query(
      'SELECT user_id FROM accounts WHERE username = ? LIMIT 1',
      [trimmedUsername],
    )
    if (existing.length > 0) {
      return res.status(409).json({ success: false, error: 'ชื่อผู้ใช้นี้มีอยู่แล้ว กรุณาใช้ชื่ออื่น' })
    }

    const hashedPassword = await bcrypt.hash(String(password), 10)
    await pool.query(
      'INSERT INTO accounts (username, password, password_set_at, full_name, role) VALUES (?, ?, NOW(), ?, "User")',
      [trimmedUsername, hashedPassword, String(full_name).trim()],
    )

    return res.json({ success: true, message: 'ลงทะเบียนสำเร็จ' })
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, error: 'ชื่อผู้ใช้นี้มีอยู่แล้ว กรุณาใช้ชื่ออื่น' })
    }
    return sendServerError(res, error, 'error', { success: false })
  }
})

app.post('/api/users', authenticateToken, requireAdmin, async (req, res) => {
  const { username, password, role, full_name, phone_number, line_id, notes } = req.body || {}

  if (!username || !password || !full_name) {
    return res.status(400).json({ error: 'Username, password, and full_name required' })
  }

  const passwordError = validatePassword(password, { username })
  if (passwordError) {
    return res.status(400).json({ error: passwordError })
  }

  const safeRole = String(role || '')
    .trim()
    .toLowerCase()
  if (!['user', 'admin'].includes(safeRole)) {
    return res.status(400).json({ error: 'Invalid role' })
  }

  const trimmedUsername = String(username).trim()
  const normalizedPhone = normalizePhoneNumber(phone_number)
  if (!isPlausiblePhoneNumber(normalizedPhone)) {
    return res.status(400).json({ error: 'รูปแบบเบอร์โทรศัพท์ไม่ถูกต้อง' })
  }

  try {
    const [existing] = await pool.query(
      'SELECT user_id FROM accounts WHERE username = ? LIMIT 1',
      [trimmedUsername],
    )
    if (existing.length > 0) {
      return res.status(409).json({ error: 'ชื่อผู้ใช้นี้มีอยู่แล้ว กรุณาใช้ชื่ออื่น' })
    }

    if (normalizedPhone) {
      const [duplicatePhones] = await pool.query(
        'SELECT user_id FROM accounts WHERE phone_number_normalized = ? LIMIT 1',
        [normalizedPhone],
      )
      if (duplicatePhones.length > 0) {
        return res.status(409).json({ error: 'เบอร์โทรศัพท์นี้ถูกใช้งานแล้ว กรุณาตรวจสอบอีกครั้ง' })
      }
    }

    const hashedPassword = await bcrypt.hash(String(password), 10)

    await pool.query(
      `INSERT INTO accounts
        (username, password, password_set_at, role, full_name, phone_number, phone_number_normalized,
         line_id, notes)
       VALUES (?, ?, NOW(), ?, ?, ?, ?, ?, ?)`,
      [
        trimmedUsername,
        hashedPassword,
        safeRole,
        String(full_name).trim(),
        phone_number ? String(phone_number).trim() : null,
        normalizedPhone || null,
        line_id || null,
        notes || null,
      ],
    )

    return res.json({ message: 'User added successfully' })
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'ชื่อผู้ใช้นี้มีอยู่แล้ว กรุณาใช้ชื่ออื่น' })
    }
    return sendServerError(res, error)
  }
})

app.get('/api/users/me', authenticateToken, async (req, res) => {
  try {
    const userId = Number(req.user?.id)
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Invalid user id' })
    }

    const [rows] = await pool.query(
      `SELECT user_id, username, full_name, phone_number, line_id, notes, password_set_at
       FROM accounts
       WHERE user_id = ?
       LIMIT 1`,
      [userId],
    )

    if (rows.length === 0) {
      return res.status(404).json({ error: 'User not found' })
    }

    const user = rows[0]
    return res.json({
      user_id: user.user_id,
      username: user.username,
      full_name: user.full_name,
      phone_number: user.phone_number || '',
      line_id: user.line_id || '',
      notes: user.notes || '',
      password_set_at: user.password_set_at,
    })
  } catch (error) {
    return sendServerError(res, error)
  }
})

app.put('/api/users/me/password', authenticateToken, async (req, res) => {
  const currentPassword = String(req.body?.current_password || '')
  const newPassword = String(req.body?.new_password || '')
  const passwordError = validatePassword(newPassword, { username: req.user?.username })
  if (passwordError) return res.status(400).json({ success: false, error: passwordError })

  try {
    const [rows] = await pool.query(
      `SELECT user_id, username, password, password_set_at, line_user_id
       FROM accounts WHERE user_id = ? LIMIT 1`,
      [req.user.id],
    )
    if (!rows.length) return res.status(404).json({ success: false, error: 'ไม่พบบัญชีผู้ใช้' })

    const account = rows[0]
    const freshLineLogin =
      req.user.authMethod === 'line' &&
      Number.isFinite(Number(req.user.authTime)) &&
      Date.now() - Number(req.user.authTime) * 1000 <= 15 * 60 * 1000
    const firstPasswordSetup = !account.password_set_at && account.line_user_id && freshLineLogin

    if (!firstPasswordSetup) {
      if (!currentPassword) {
        return res.status(400).json({ success: false, error: 'กรุณากรอกรหัสผ่านเดิมเพื่อยืนยัน' })
      }
      const storedPassword = String(account.password || '')
      const valid = /^\$2[aby]\$/.test(storedPassword)
        ? await bcrypt.compare(currentPassword, storedPassword)
        : Boolean(storedPassword) && safeEqualStrings(storedPassword, currentPassword)
      if (!valid) return res.status(401).json({ success: false, error: 'รหัสผ่านเดิมไม่ถูกต้อง' })
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10)
    await pool.query(
      `UPDATE accounts SET password = ?, password_set_at = NOW() WHERE user_id = ?`,
      [hashedPassword, req.user.id],
    )
    return res.json({ success: true, message: 'ตั้งรหัสผ่านเรียบร้อยแล้ว' })
  } catch (error) {
    return sendServerError(res, error, 'ไม่สามารถตั้งรหัสผ่านได้')
  }
})

app.put('/api/users/me', authenticateToken, async (req, res) => {
  try {
    const userId = Number(req.user?.id)
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Invalid user id' })
    }

    const { full_name, phone_number, line_id, notes } = req.body || {}

    if (!full_name) {
      return res.status(400).json({ error: 'Full name is required' })
    }

    const normalizedPhone = normalizePhoneNumber(phone_number)
    if (!isPlausiblePhoneNumber(normalizedPhone)) {
      return res.status(400).json({ error: 'รูปแบบเบอร์โทรศัพท์ไม่ถูกต้อง' })
    }

    if (normalizedPhone) {
      const [duplicatePhones] = await pool.query(
        'SELECT user_id FROM accounts WHERE phone_number_normalized = ? AND user_id != ? LIMIT 1',
        [normalizedPhone, userId],
      )
      if (duplicatePhones.length > 0) {
        return res.status(409).json({ error: 'เบอร์โทรศัพท์นี้ถูกใช้งานโดยบัญชีอื่นแล้ว' })
      }
    }

    const [result] = await pool.query(
      `UPDATE accounts
       SET full_name = ?, phone_number = ?, phone_number_normalized = ?, line_id = ?, notes = ?
       WHERE user_id = ?`,
      [
        String(full_name).trim(),
        phone_number ? String(phone_number).trim() : null,
        normalizedPhone || null,
        line_id || null,
        notes || null,
        userId,
      ],
    )

    if (!result.affectedRows) {
      return res.status(404).json({ error: 'User not found' })
    }

    return res.json({ message: 'Profile updated successfully' })
  } catch (error) {
    return sendServerError(res, error)
  }
})

app.put('/api/admin/users/:id', authenticateToken, requireAdmin, async (req, res) => {
  const targetUserId = Number(req.params.id)
  const { username, password, full_name, phone_number, line_id } = req.body || {}

  if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
    return res.status(400).json({ error: 'Invalid user id' })
  }

  if (!username || !full_name) {
    return res.status(400).json({ error: 'Username and full_name are required' })
  }

  if (password !== undefined && password !== null && String(password).trim()) {
    const passwordError = validatePassword(password, { username })
    if (passwordError) {
      return res.status(400).json({ error: passwordError })
    }
  }

  const normalizedPhone = normalizePhoneNumber(phone_number)
  if (!isPlausiblePhoneNumber(normalizedPhone)) {
    return res.status(400).json({ error: 'รูปแบบเบอร์โทรศัพท์ไม่ถูกต้อง' })
  }

  try {
    const connection = await pool.getConnection()

    // Check if username already exists (excluding current user)
    const [existing] = await connection.query(
      'SELECT user_id FROM accounts WHERE username = ? AND user_id != ?',
      [username, targetUserId],
    )

    if (existing.length > 0) {
      connection.release()
      return res.status(400).json({ error: 'Username already exists' })
    }

    if (normalizedPhone) {
      const [duplicatePhones] = await connection.query(
        'SELECT user_id FROM accounts WHERE phone_number_normalized = ? AND user_id != ? LIMIT 1',
        [normalizedPhone, targetUserId],
      )
      if (duplicatePhones.length > 0) {
        connection.release()
        return res.status(409).json({ error: 'เบอร์โทรศัพท์นี้ถูกใช้งานโดยบัญชีอื่นแล้ว' })
      }
    }

    const [targetRows] = await connection.query(
      'SELECT user_id, role FROM accounts WHERE user_id = ? LIMIT 1',
      [targetUserId],
    )
    if (targetRows.length === 0) {
      connection.release()
      return res.status(404).json({ error: 'ไม่พบบัญชีผู้ใช้' })
    }

    // Build update query
    let updateFields = ['username = ?', 'full_name = ?']
    let updateValues = [username, full_name]

    if (password && password.trim()) {
      const hashedPassword = await bcrypt.hash(password, 10)
      updateFields.push('password = ?')
      updateValues.push(hashedPassword)
      updateFields.push('password_set_at = NOW()')
      // เปลี่ยนรหัสผ่านโดยแอดมินแล้ว → token เก่าทุกเครื่องของ user คนนี้ใช้ไม่ได้ทันที
      updateFields.push('token_version = token_version + 1')
    }

    if (phone_number !== undefined) {
      updateFields.push('phone_number = ?')
      updateValues.push(phone_number ? String(phone_number).trim() : null)
      updateFields.push('phone_number_normalized = ?')
      updateValues.push(normalizedPhone || null)
    }

    if (line_id !== undefined) {
      updateFields.push('line_id = ?')
      updateValues.push(line_id || null)
    }

    updateValues.push(targetUserId)

    const updateQuery = `UPDATE accounts SET ${updateFields.join(', ')} WHERE user_id = ?`
    const [result] = await connection.query(updateQuery, updateValues)

    connection.release()

    if (!result.affectedRows) {
      return res.status(404).json({ error: 'User not found' })
    }

    return res.json({ message: 'User updated successfully' })
  } catch (error) {
    return sendServerError(res, error)
  }
})

app.delete('/api/admin/users/:id', authenticateToken, requireAdmin, async (req, res) => {
  const targetUserId = Number(req.params.id)

  if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
    return res.status(400).json({ error: 'Invalid user id' })
  }

  if (req.user?.id && Number(req.user.id) === targetUserId) {
    return res.status(400).json({ error: 'You cannot delete your own account' })
  }

  try {
    const [result] = await pool.query('DELETE FROM accounts WHERE user_id = ?', [targetUserId])

    if (!result.affectedRows) {
      return res.status(404).json({ error: 'User not found' })
    }

    return res.json({ message: 'User deleted successfully' })
  } catch (error) {
    return sendServerError(res, error)
  }
})

function toBooleanNumber(value) {
  return value ? 1 : 0
}

function mapProductRow(row, imageUrlMap) {
  // Parse flavor_stock JSON (e.g., {"Lavender 6L": 1, "Apple 6L": 1})
  let flavorStockMap = {}
  try {
    if (row.flavorStock) {
      flavorStockMap =
        typeof row.flavorStock === 'string' ? JSON.parse(row.flavorStock) : row.flavorStock
    }
  } catch (error) {
    console.warn('Failed to parse flavorStock for product', row.id, error)
    flavorStockMap = {}
  }

  const flavorPrices = parseFlavorPricesMap(row.flavorPrices)
  const basePrice = getLowestFlavorPrice(flavorPrices, 'ready', row.basePrice)
  const preorderPrice = getLowestFlavorPrice(
    flavorPrices,
    'preorder',
    Number(row.preorderPrice) > 0 ? row.preorderPrice : basePrice,
  )

  return {
    id: row.id,
    name: row.name,
    sku: row.sku || '',
    categoryId: row.categoryId,
    categoryName: row.categoryName || '',
    stock: Number(row.stock) || 0,
    flavorStock: flavorStockMap,
    flavorPrices,
    basePrice,
    preorderPrice,
    chinaShippingFeeThb: Number(row.chinaShippingFeeThb) || 0,
    price: Number(row.price ?? row.basePrice) || 0,
    preorderRoundId: row.preorderRoundId ? Number(row.preorderRoundId) : null,
    description: row.description || '',
    flavors: parseFlavorList(row.flavors),
    imageUrls: imageUrlMap.get(row.id) || [],
    preorderEnabled: Boolean(row.preorderEnabled),
    readyToShipEnabled: Boolean(row.readyToShipEnabled),
    isRecommended: Boolean(row.isRecommended),
  }
}

function parseFlavorList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || '').trim()).filter(Boolean)
  }

  const text = String(value || '').trim()
  if (!text) {
    return []
  }

  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item || '').trim()).filter(Boolean)
    }
  } catch {
    // Fall back to line/comma separated input.
  }

  return text
    .split(/\r?\n|,/)
    .map((item) => String(item || '').trim())
    .filter(Boolean)
}

function serializeFlavorList(value) {
  const flavors = parseFlavorList(value)
  return flavors.length > 0 ? JSON.stringify(flavors) : null
}

function parseFlavorStockMap(value) {
  if (!value) {
    return {}
  }

  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }

    return Object.fromEntries(
      Object.entries(parsed).map(([flavor, qty]) => [
        String(flavor || '').trim(),
        Number(qty) || 0,
      ]),
    )
  } catch {
    return {}
  }
}

function getFlavorStockTotal(flavorStockMap) {
  return Object.values(flavorStockMap || {}).reduce((sum, qty) => sum + (Number(qty) || 0), 0)
}

async function adjustProductStock(connection, productId, deltaQty, flavor = '') {
  const [rows] = await connection.query(
    'SELECT stock_qty, flavor_stock FROM products WHERE prod_id = ? LIMIT 1 FOR UPDATE',
    [productId],
  )

  if (rows.length === 0) {
    return false
  }

  const currentStock = Number(rows[0].stock_qty) || 0
  const flavorKey = String(flavor || '').trim()
  const flavorStockMap = parseFlavorStockMap(rows[0].flavor_stock)

  if (flavorKey && Object.keys(flavorStockMap).length > 0 && flavorKey in flavorStockMap) {
    const nextFlavorQty = Math.max(0, (Number(flavorStockMap[flavorKey]) || 0) + Number(deltaQty))
    flavorStockMap[flavorKey] = nextFlavorQty
    const nextTotal = getFlavorStockTotal(flavorStockMap)

    await connection.query(
      'UPDATE products SET stock_qty = ?, flavor_stock = ? WHERE prod_id = ?',
      [nextTotal, JSON.stringify(flavorStockMap), productId],
    )

    return true
  }

  const nextStock = Math.max(0, currentStock + Number(deltaQty))
  await connection.query('UPDATE products SET stock_qty = ? WHERE prod_id = ?', [
    nextStock,
    productId,
  ])
  return true
}

async function queryProductsByIds(productIds, connection = pool) {
  if (productIds.length === 0) {
    return []
  }

  const [productRows] = await connection.query(
    `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.sku AS sku,
        p.description AS description,
        p.flavors AS flavors,
        p.flavor_stock AS flavorStock,
        p.flavor_prices AS flavorPrices,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.base_price AS basePrice,
        p.preorder_price AS preorderPrice,
        (
          SELECT prp.round_price
          FROM preorder_round_products prp
          JOIN preorder_rounds r ON r.round_id = prp.round_id
          WHERE prp.prod_id = p.prod_id
            AND LOWER(r.status) IN ('active', 'open', 'scheduled')
            AND r.start_date <= NOW()
            AND r.end_date >= NOW()
          ORDER BY r.start_date DESC, r.round_id DESC
          LIMIT 1
        ) AS price,
        (
          SELECT prp.china_shipping_fee_thb
          FROM preorder_round_products prp
          JOIN preorder_rounds r ON r.round_id = prp.round_id
          WHERE prp.prod_id = p.prod_id
            AND LOWER(r.status) IN ('active', 'open', 'scheduled')
            AND r.start_date <= NOW()
            AND r.end_date >= NOW()
          ORDER BY r.start_date DESC, r.round_id DESC
          LIMIT 1
        ) AS chinaShippingFeeThb,
        (
          SELECT prp.round_id
          FROM preorder_round_products prp
          JOIN preorder_rounds r ON r.round_id = prp.round_id
          WHERE prp.prod_id = p.prod_id
            AND LOWER(r.status) IN ('active', 'open', 'scheduled')
            AND r.start_date <= NOW()
            AND r.end_date >= NOW()
          ORDER BY r.start_date DESC, r.round_id DESC
          LIMIT 1
        ) AS preorderRoundId,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled,
        p.is_recommended AS isRecommended
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE p.prod_id IN (?)
      ORDER BY p.prod_id DESC
    `,
    [productIds],
  )

  // ในฟังก์ชัน queryProductsByIds หาบรรทัดที่ SELECT จาก product_images ให้เปลี่ยนเป็น:
  const [imageRows] = await connection.query(
    `
      SELECT prod_id AS productId, image_url AS imageUrl, flavor
      FROM product_images
      WHERE prod_id IN (?)
      ORDER BY sort_order ASC, img_id ASC
    `,
    [productIds],
  )

  const imageUrlMap = new Map()
  const fullImageMap = new Map() // แผนที่ใหม่สำหรับเก็บทั้ง url และ flavor
  for (const row of imageRows) {
    const list = imageUrlMap.get(row.productId) || []
    list.push(row.imageUrl)
    imageUrlMap.set(row.productId, list)

    const fullList = fullImageMap.get(row.productId) || []
    fullList.push({ url: row.imageUrl, flavor: row.flavor || '' })
    fullImageMap.set(row.productId, fullList)
  }

  return productRows.map((row) => {
    const mapped = mapProductRow(row, imageUrlMap)
    mapped.images = fullImageMap.get(row.id) || [] // ส่ง array แบบมี flavor ไปให้แอดมิน
    return mapped
  })
}

async function queryAllProducts(connection = pool) {
  const [idRows] = await connection.query(
    'SELECT prod_id AS id FROM products ORDER BY prod_id DESC',
  )
  const productIds = idRows.map((row) => row.id)
  return queryProductsByIds(productIds, connection)
}

async function upsertProductImages(connection, productId, images = []) {
  await connection.query('DELETE FROM product_images WHERE prod_id = ?', [productId])

  if (!Array.isArray(images) || images.length === 0) {
    return
  }

  // รองรับทั้งแบบ object {url, flavor} และแบบ string เดิม
  const values = images
    .filter((img) => {
      const url = typeof img === 'string' ? img : img.url
      return typeof url === 'string' && url.trim() !== ''
    })
    .map((img, index) => {
      const url = typeof img === 'string' ? img.trim() : img.url.trim()
      const flavor = typeof img === 'object' && img.flavor ? String(img.flavor).trim() : null
      return [productId, url, flavor, index]
    })

  if (values.length > 0) {
    await connection.query(
      'INSERT INTO product_images (prod_id, image_url, flavor, sort_order) VALUES ?',
      [values],
    )
  }
}

async function ensureAdminSchema() {
  await pool.query(`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS description TEXT DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS flavors TEXT DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS sku VARCHAR(100) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS flavor_prices TEXT DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS preorder_enabled TINYINT(1) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS ready_to_ship_enabled TINYINT(1) NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS is_recommended TINYINT(1) NOT NULL DEFAULT 0
  `)

  // Older databases created this column as VARCHAR(255). Long flavor lists were
  // silently truncated and became invalid JSON. Only alter legacy schemas so a
  // normal server restart does not rebuild or lock the products table needlessly.
  const [flavorColumns] = await pool.query(`
    SELECT DATA_TYPE AS dataType
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'products'
      AND COLUMN_NAME = 'flavors'
    LIMIT 1
  `)
  if (!['text', 'mediumtext', 'longtext'].includes(String(flavorColumns[0]?.dataType || ''))) {
    await pool.query(`
      ALTER TABLE products
      MODIFY COLUMN flavors TEXT DEFAULT NULL
    `)
  }

  await pool.query(`
    ALTER TABLE categories
    ADD COLUMN IF NOT EXISTS is_active TINYINT(1) NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS cat_image VARCHAR(255) DEFAULT NULL
  `)

  // Extend the existing QR payment table without replacing or removing legacy rows.
  // Existing records are treated as QR channels when the new type column is added.
  await pool.query(`
    ALTER TABLE admin_qrcodes
    MODIFY COLUMN qr_image VARCHAR(255) NULL DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS type VARCHAR(20) NOT NULL DEFAULT 'qr',
    ADD COLUMN IF NOT EXISTS bank_name VARCHAR(255) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS account_name VARCHAR(255) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS account_number VARCHAR(64) DEFAULT NULL
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS shipping_providers (
      provider_id INT NOT NULL AUTO_INCREMENT,
      provider_code VARCHAR(50) NOT NULL,
      provider_name VARCHAR(255) NOT NULL,
      tracking_url_template VARCHAR(500) DEFAULT NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (provider_id),
      UNIQUE KEY uq_shipping_providers_code (provider_code),
      KEY idx_shipping_providers_active (is_active)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS product_images (
      img_id INT NOT NULL AUTO_INCREMENT,
      prod_id INT NOT NULL,
      flavor VARCHAR(255) DEFAULT NULL,
      image_url VARCHAR(255) NOT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (img_id),
      KEY idx_product_images_prod_id (prod_id),
      CONSTRAINT fk_product_images_prod
        FOREIGN KEY (prod_id) REFERENCES products (prod_id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    ALTER TABLE product_images
    ADD COLUMN IF NOT EXISTS flavor VARCHAR(255) DEFAULT NULL
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS cart (
      cart_id INT NOT NULL AUTO_INCREMENT,
      user_id INT NOT NULL,
      prod_id INT NOT NULL,
      qty INT NOT NULL DEFAULT 1,
      item_type VARCHAR(20) DEFAULT NULL,
      flavor VARCHAR(120) DEFAULT NULL,
      round_id INT DEFAULT NULL,
      round_price DECIMAL(10,2) NULL,
      preorder_round_id INT DEFAULT NULL,
      PRIMARY KEY (cart_id),
      KEY idx_cart_user_id (user_id),
      KEY idx_cart_round_id (round_id),
      KEY idx_cart_preorder_round_id (preorder_round_id),
      CONSTRAINT fk_cart_user
        FOREIGN KEY (user_id) REFERENCES accounts (id)
        ON DELETE CASCADE,
      CONSTRAINT fk_cart_prod
        FOREIGN KEY (prod_id) REFERENCES products (prod_id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS preorder_rounds (
      round_id INT NOT NULL AUTO_INCREMENT,
      round_name VARCHAR(255) NOT NULL,
      round_description VARCHAR(255) NULL,
      start_date DATETIME NOT NULL,
      end_date DATETIME NOT NULL,
      status ENUM('active', 'closed', 'archived', 'scheduled') NOT NULL DEFAULT 'active',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (round_id),
      KEY idx_preorder_rounds_status (status),
      KEY idx_preorder_rounds_dates (start_date, end_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    ALTER TABLE preorder_rounds
    MODIFY COLUMN status ENUM('active', 'closed', 'archived', 'scheduled') NOT NULL DEFAULT 'active'
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS site_settings (
      setting_key VARCHAR(100) NOT NULL,
      setting_value TEXT NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (setting_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS preorder_round_products (
      link_id INT NOT NULL AUTO_INCREMENT,
      round_id INT NOT NULL,
      prod_id INT NOT NULL,
      quantity_available INT NOT NULL DEFAULT 0,
      quantity_sold INT NOT NULL DEFAULT 0,
      minimum_order_qty INT NOT NULL DEFAULT 0,
      round_price DECIMAL(10, 2) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (link_id),
      UNIQUE KEY unique_round_product (round_id, prod_id),
      KEY idx_round_products_round_id (round_id),
      KEY idx_round_products_prod_id (prod_id),
      CONSTRAINT fk_preorder_round_products_round
        FOREIGN KEY (round_id) REFERENCES preorder_rounds (round_id)
        ON DELETE CASCADE,
      CONSTRAINT fk_preorder_round_products_product

        FOREIGN KEY (prod_id) REFERENCES products (prod_id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS preorder_notifications (
      notification_id BIGINT NOT NULL AUTO_INCREMENT,
      user_id INT NOT NULL,
      round_id INT NOT NULL,
      prod_id INT NOT NULL,
      notification_type VARCHAR(40) NOT NULL,
      title VARCHAR(255) NOT NULL,
      message TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME NOT NULL,
      PRIMARY KEY (notification_id),
      UNIQUE KEY uq_preorder_notification (user_id, round_id, prod_id, notification_type),
      KEY idx_preorder_notifications_user_expiry (user_id, expires_at),
      KEY idx_preorder_notifications_round_product (round_id, prod_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_intake_sessions (
      intake_id INT NOT NULL AUTO_INCREMENT,
      order_id INT NOT NULL,
      admin_user_id INT NULL,
      expected_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      received_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      refund_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      excess_stock_action VARCHAR(20) NOT NULL DEFAULT 'none',
      status VARCHAR(30) NOT NULL DEFAULT 'Completed',
      note TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (intake_id),
      KEY idx_inventory_intake_sessions_order_id (order_id),
      KEY idx_inventory_intake_sessions_admin_user_id (admin_user_id),
      CONSTRAINT fk_inventory_intake_sessions_order
        FOREIGN KEY (order_id) REFERENCES orders (order_id)
        ON DELETE CASCADE,
      CONSTRAINT fk_inventory_intake_sessions_admin
        FOREIGN KEY (admin_user_id) REFERENCES accounts (user_id)
        ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_intake_session_items (
      item_id INT NOT NULL AUTO_INCREMENT,
      intake_id INT NOT NULL,
      detail_id INT NOT NULL,
      prod_id INT NOT NULL,
      ordered_qty INT NOT NULL DEFAULT 0,
      received_qty INT NOT NULL DEFAULT 0,
      missing_qty INT NOT NULL DEFAULT 0,
      unit_price DECIMAL(10,2) NOT NULL DEFAULT 0,
      refund_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      arrival_status VARCHAR(30) NOT NULL DEFAULT 'Pending',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (item_id),
      KEY idx_inventory_intake_session_items_intake_id (intake_id),
      KEY idx_inventory_intake_session_items_detail_id (detail_id),
      KEY idx_inventory_intake_session_items_prod_id (prod_id),
      CONSTRAINT fk_inventory_intake_session_items_session
        FOREIGN KEY (intake_id) REFERENCES inventory_intake_sessions (intake_id)
        ON DELETE CASCADE,
      CONSTRAINT fk_inventory_intake_session_items_detail
        FOREIGN KEY (detail_id) REFERENCES order_details (detail_id)
        ON DELETE CASCADE,
      CONSTRAINT fk_inventory_intake_session_items_product
        FOREIGN KEY (prod_id) REFERENCES products (prod_id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await pool.query(`
    ALTER TABLE inventory_intake_session_items
    ADD COLUMN IF NOT EXISTS excess_qty INT NOT NULL DEFAULT 0
  `)

  await pool.query(`
    ALTER TABLE inventory_intake_sessions
    ADD COLUMN IF NOT EXISTS excess_stock_action VARCHAR(20) NOT NULL DEFAULT 'none'
  `)

  await pool.query(`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS preorder_price DECIMAL(10,2) NULL AFTER base_price
  `)

  await ensurePreorderQuantitySoldColumn()
  await pool.query(`
    ALTER TABLE preorder_round_products
    ADD COLUMN IF NOT EXISTS quantity_sold INT NOT NULL DEFAULT 0
  `)

  await pool.query(`
    ALTER TABLE preorder_round_products
    ADD COLUMN IF NOT EXISTS minimum_order_qty INT NOT NULL DEFAULT 0
  `)

  await pool.query(`
    ALTER TABLE preorder_round_products
    ADD COLUMN IF NOT EXISTS import_fee_per_products DECIMAL(10,2) NOT NULL DEFAULT 0
  `)

  await pool.query(`
    ALTER TABLE preorder_round_products
    ADD COLUMN IF NOT EXISTS china_shipping_fee_thb DECIMAL(10,2) NOT NULL DEFAULT 0.00
  `)

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS china_shipping_total_thb DECIMAL(10,2) NOT NULL DEFAULT 0.00
  `)

  await pool.query(`
    ALTER TABLE order_details
    ADD COLUMN IF NOT EXISTS china_shipping_fee_thb DECIMAL(10,2) NOT NULL DEFAULT 0.00
  `)

  await pool.query(`
    ALTER TABLE cart
    ADD COLUMN IF NOT EXISTS item_type VARCHAR(20) DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE cart
    ADD COLUMN IF NOT EXISTS flavor VARCHAR(120) DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE cart
    ADD COLUMN IF NOT EXISTS round_id INT NULL
  `)

  await pool.query(`
    ALTER TABLE cart
    ADD COLUMN IF NOT EXISTS round_price DECIMAL(10,2) NULL
  `)

  await pool.query(`
    ALTER TABLE cart
    ADD COLUMN IF NOT EXISTS preorder_round_id INT DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE cart
    ADD COLUMN IF NOT EXISTS pack_size VARCHAR(50) DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE order_details
    ADD COLUMN IF NOT EXISTS flavor VARCHAR(120) DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE order_details
    ADD COLUMN IF NOT EXISTS item_type VARCHAR(20) DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE order_details
    ADD COLUMN IF NOT EXISTS preorder_round_id INT DEFAULT NULL
  `)

  // Pack size is intentionally nullable. Existing order lines do not carry
  // this information, so legacy rows stay in an explicit "unspecified" group
  // instead of being guessed from a product or flavor name.
  await pool.query(`
    ALTER TABLE order_details
    ADD COLUMN IF NOT EXISTS pack_size VARCHAR(50) DEFAULT NULL
  `)

  // Stores the admin-selected aggregate/separate mode and, when separate,
  // the option keys assigned to each import-fee group.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS preorder_import_fee_settings (
      round_id INT NOT NULL,
      prod_id INT NOT NULL,
      fee_segment VARCHAR(20) NOT NULL DEFAULT 'Main',
      mode VARCHAR(20) NOT NULL DEFAULT 'aggregate',
      group_config TEXT DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (round_id, prod_id, fee_segment)
    ) ENGINE=InnoDB
  `)

  // Legacy save marker used by the original import-fee page. Keep it and
  // backfill the new product-level marker so editing an old saved round does
  // not look like a brand-new confirmation.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS preorder_import_fee_saves (
      round_id INT NOT NULL,
      fee_segment VARCHAR(20) NOT NULL,
      saved_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (round_id, fee_segment)
    ) ENGINE=InnoDB
  `)

  // A fee save is not the same as a fee edit.  Keep a durable, product-level
  // first-confirmation marker so missing-item detection is idempotent and a
  // later fee edit cannot re-run it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS preorder_import_fee_confirmations (
      round_id INT NOT NULL,
      prod_id INT NOT NULL,
      fee_segment VARCHAR(20) NOT NULL DEFAULT 'Main',
      first_confirmed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      first_confirmed_by INT NULL,
      missing_checked_at DATETIME NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (round_id, prod_id, fee_segment),
      KEY idx_preorder_import_fee_confirmations_round (round_id, fee_segment)
    ) ENGINE=InnoDB
  `)

  await pool.query(`
    ALTER TABLE preorder_import_fee_confirmations
    ADD COLUMN IF NOT EXISTS confirmation_source VARCHAR(30) NOT NULL DEFAULT 'admin'
  `)

  // Audit trail for both the first confirmation and later amount/group edits.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS preorder_import_fee_history (
      history_id BIGINT NOT NULL AUTO_INCREMENT,
      round_id INT NOT NULL,
      fee_segment VARCHAR(20) NOT NULL DEFAULT 'Main',
      admin_user_id INT NULL,
      action VARCHAR(30) NOT NULL,
      payload_json LONGTEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (history_id),
      KEY idx_preorder_import_fee_history_scope (round_id, fee_segment, created_at)
    ) ENGINE=InnoDB
  `)

  // Idempotency key for the dedicated late-missing receipt flow.  Existing
  // intake sessions remain immutable history; this table only prevents a
  // retried HTTP request from applying the same receipt twice.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_intake_receipts (
      receipt_id BIGINT NOT NULL AUTO_INCREMENT,
      request_id VARCHAR(100) NOT NULL,
      detail_id INT NOT NULL,
      round_id INT NULL,
      incoming_qty INT NOT NULL DEFAULT 0,
      applied_qty INT NOT NULL DEFAULT 0,
      admin_user_id INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (receipt_id),
      UNIQUE KEY uq_inventory_intake_receipt_request (detail_id, request_id),
      KEY idx_inventory_intake_receipts_round (round_id),
      CONSTRAINT fk_inventory_intake_receipts_detail
        FOREIGN KEY (detail_id) REFERENCES order_details (detail_id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB
  `)

  // Never infer a new confirmation from an old fee save. Mark only the
  // auxiliary rows created by the previous compatibility backfill as legacy
  // and leave the original order/fee/missing data untouched.
  await pool.query(`
    UPDATE preorder_import_fee_confirmations c
    JOIN preorder_import_fee_saves s
      ON s.round_id = c.round_id AND s.fee_segment = c.fee_segment
    LEFT JOIN preorder_import_fee_history h
      ON h.round_id = c.round_id
     AND h.fee_segment = c.fee_segment
     AND h.action = 'first_confirmation'
    SET c.confirmation_source = 'legacy_unconfirmed'
    WHERE c.confirmation_source = 'admin'
      AND h.history_id IS NULL
  `)

  // Track manual refund progress per item so refunding one missing item does not
  // mark every missing item in the same order as refunded.
  await pool.query(`
    ALTER TABLE order_details
    ADD COLUMN IF NOT EXISTS refund_status VARCHAR(20) NOT NULL DEFAULT 'pending'
  `)

  // Keep intake decisions in order_details. Older databases only had Pending/Arrived,
  // which silently converted Missing/Delayed to an empty ENUM value.
  await pool.query(`
    ALTER TABLE order_details
    MODIFY COLUMN arrival_status ENUM('Pending', 'Arrived', 'Missing', 'Delayed')
    DEFAULT 'Pending'
  `)

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS deadline DATETIME NULL
  `)

  // Keep every order status used by the payment and intake flows in the ENUM.
  // Without these values MySQL can silently store an invalid ENUM assignment as ''.
  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS import_fee_total DECIMAL(10,2) NOT NULL DEFAULT 0
  `)

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS shipping_fee DECIMAL(10,2) NOT NULL DEFAULT 0
  `)

  // Keep manual refund tracking intentionally simple: pending or paid.
  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS refund_status VARCHAR(20) NOT NULL DEFAULT 'pending'
  `)

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS refund_completed_at DATETIME NULL
  `)

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS refund_completed_by INT NULL
  `)

  // Import_fee is stored as the allocated line total after quantity-based splitting.
  // Rebuild round-two totals so older orders use the same source of truth.
  await pool.query(`
    UPDATE orders o
    SET import_fee_total = (
      SELECT COALESCE(
        SUM(COALESCE(od.Import_fee, 0)),
        0
      )
      FROM order_details od
      WHERE od.order_id = o.order_id
        AND od.item_type = 'preorder'
    )
    WHERE LOWER(o.Order_type) = 'preorder'
  `)

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS split_parent_order_id INT NULL
  `)

  // ประเภทของออเดอร์ที่แยกออกมา: 'delayed' = ออเดอร์ตกหล่น/รอของ, 'refund' = ออเดอร์คืนเงิน
  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS split_kind VARCHAR(20) NULL
  `)

  // ปิดออเดอร์ตกหล่นที่ไม่เหลือสินค้าแล้ว (ของถูกย้ายไปออเดอร์ตกหล่นใบใหม่/ออเดอร์คืนเงินหมด)
  await pool.query(`
    UPDATE orders o
    SET o.status = 'Cancelled', o.total_amount = 0
    WHERE COALESCE(o.split_parent_order_id, 0) > 0
      AND COALESCE(o.split_kind, 'delayed') <> 'refund'
      AND LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'shipped', 'delivered')
      AND EXISTS (SELECT 1 FROM order_details od WHERE od.order_id = o.order_id)
      AND NOT EXISTS (SELECT 1 FROM order_details od WHERE od.order_id = o.order_id AND od.qty > 0)
  `).catch((error) => console.error('[migrate] close empty split orders failed:', error.message))

  // ครั้งที่แยกออเดอร์ตกหล่น (1 = แยกครั้งแรก, 2 = แยกเพิ่มครั้งที่ 2 ...) ใช้แยกกลุ่มในหน้ากรอกค่านำเข้า
  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS split_seq INT NULL
  `)

  // One cart checkout can create several round-specific orders. This additive
  // key links those child orders to the single payment submission.
  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS checkout_group_id VARCHAR(64) NULL
  `)

  await pool.query(`
    ALTER TABLE payment
    ADD COLUMN IF NOT EXISTS checkout_group_id VARCHAR(64) NULL
  `)

  await pool.query(`
    ALTER TABLE orders
    MODIFY COLUMN status ENUM(
      'Pending',
      'Slip_submitted',
      'Paid',
      'Wait_for_Import_Fee',
      'Pending_import',
      'Pending_import_fee',
      'Import_slip_submitted',
      'Ready_to_Ship',
      'Shipped',
      'Delivered',
      'Partially_Received',
      'Missing',
      'Delayed',
      'Cancelled',
      'Invalid slip',
      'Invalid_Slip',
      'Invalid import slip'
    ) DEFAULT 'Pending'
  `)

  // Repair orders created before the missing ENUM values were added.
  await pool.query(`
    UPDATE orders o
    SET o.status = 'Pending_import_fee'
    WHERE (o.status IS NULL OR o.status = '')
      AND COALESCE(o.import_fee_total, 0) > 0
  `)

  await pool.query(`
    UPDATE orders o
    SET o.status = 'Import_slip_submitted'
    WHERE (o.status IS NULL OR o.status = '')
      AND COALESCE(o.import_fee_total, 0) > 0
      AND EXISTS (
        SELECT 1 FROM payment p
        WHERE p.order_id = o.order_id
          AND p.type IN ('Import_Fee', 'import_fee')
          AND p.status = 'Pending'
      )
  `)

  await pool.query(`
    UPDATE orders o
    SET o.status = 'Slip_submitted'
    WHERE (o.status IS NULL OR o.status = '')
      AND NOT EXISTS (
        SELECT 1 FROM payment p
        WHERE p.order_id = o.order_id
          AND p.type IN ('Import_Fee', 'import_fee')
      )
      AND EXISTS (
        SELECT 1 FROM payment p
        WHERE p.order_id = o.order_id
          AND p.type IN ('Order_fee', 'Ready pay')
          AND p.status = 'Pending'
      )
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS postpone (
      post_id INT NOT NULL AUTO_INCREMENT,
      order_id INT DEFAULT NULL,
      new_deadline DATETIME DEFAULT NULL,
      post_detail VARCHAR(500) DEFAULT NULL,
      request_reason VARCHAR(255) DEFAULT NULL,
      contact_phone VARCHAR(50) DEFAULT NULL,
      status ENUM('Pending','Approved','Rejected') DEFAULT 'Pending',
      Post_date DATETIME DEFAULT CURRENT_TIMESTAMP(),
      PRIMARY KEY (post_id),
      KEY order_id (order_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
  `)

  await pool.query(`
    ALTER TABLE postpone
    ADD COLUMN IF NOT EXISTS request_reason VARCHAR(255) DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE postpone
    ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(50) DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE postpone
    ADD COLUMN IF NOT EXISTS post_detail VARCHAR(500) DEFAULT NULL
  `)

  await pool.query(`
    ALTER TABLE postpone
    ADD COLUMN IF NOT EXISTS status ENUM('Pending','Approved','Rejected') DEFAULT 'Pending'
  `)

  await pool.query(`
    ALTER TABLE postpone
    ADD COLUMN IF NOT EXISTS Post_date DATETIME DEFAULT CURRENT_TIMESTAMP()
  `)

  await pool.query(`
    ALTER TABLE preorder_rounds
    ADD COLUMN IF NOT EXISTS round_description VARCHAR(255) NULL AFTER round_name
  `)

  // Orders and order_details tables already exist in the database
  // No need to create them here
}

let phaseOneAuthSchemaReady = false

async function ensurePhaseOneAuthSchema() {
  if (phaseOneAuthSchemaReady) return

  const [columns] = await pool.query(`
    SELECT COLUMN_NAME AS columnName
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'accounts'
      AND COLUMN_NAME IN ('phone_number', 'phone_number_normalized')
  `)
  const columnNames = new Set(columns.map((row) => row.columnName))

  if (!columnNames.has('phone_number')) {
    await pool.query(`ALTER TABLE accounts ADD COLUMN phone_number VARCHAR(50) NULL`)
  }
  if (!columnNames.has('phone_number_normalized')) {
    await pool.query(
      `ALTER TABLE accounts ADD COLUMN phone_number_normalized VARCHAR(32) NULL`,
    )
  }
  const [indexes] = await pool.query(`
    SELECT DISTINCT INDEX_NAME AS indexName
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'accounts'
      AND INDEX_NAME = 'idx_accounts_phone_number_normalized'
  `)
  if (indexes.length === 0) {
    await pool.query(
      `ALTER TABLE accounts ADD INDEX idx_accounts_phone_number_normalized (phone_number_normalized)`,
    )
  }

  const [accounts] = await pool.query(
    `SELECT user_id, phone_number, phone_number_normalized
     FROM accounts
     WHERE phone_number IS NOT NULL AND TRIM(phone_number) <> ''`,
  )
  for (const account of accounts) {
    const normalized = normalizePhoneNumber(account.phone_number)
    if (normalized !== String(account.phone_number_normalized || '')) {
      await pool.query('UPDATE accounts SET phone_number_normalized = ? WHERE user_id = ?', [
        normalized || null,
        account.user_id,
      ])
    }
  }

  phaseOneAuthSchemaReady = true
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1')
    res.json({ ok: true })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.get('/api/categories', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT cat_id AS id, cat_name AS name, cat_detail AS detail, cat_image AS imageUrl, is_active AS isActive FROM categories ORDER BY cat_name ASC',
    )

    res.json(
      rows.map((row) => ({
        ...row,
        isActive: Boolean(row.isActive),
      })),
    )
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.post('/api/categories', async (req, res) => {
  const payload = req.body || {}
  const name = String(payload.name || '').trim()
  const detailText = String(payload.detail || '').trim()
  const detail = detailText || null
  const imageUrlText = String(payload.imageUrl || '').trim()
  const imageUrl = imageUrlText || null

  if (!name) {
    res.status(400).json({ message: 'Category name is required.' })
    return
  }

  if (name.length > CATEGORY_NAME_MAX_LENGTH) {
    res
      .status(400)
      .json({ message: `Category name must be at most ${CATEGORY_NAME_MAX_LENGTH} characters.` })
    return
  }

  if (detail && detail.length > CATEGORY_DETAIL_MAX_LENGTH) {
    res.status(400).json({
      message: `Category detail must be at most ${CATEGORY_DETAIL_MAX_LENGTH} characters.`,
    })
    return
  }

  try {
    const [existingRows] = await pool.query(
      'SELECT cat_id AS id FROM categories WHERE cat_name = ? LIMIT 1',
      [name],
    )

    if (existingRows.length > 0) {
      res.status(409).json({ message: 'Category already exists.' })
      return
    }

    const [insertResult] = await pool.query(
      'INSERT INTO categories (cat_name, cat_detail, cat_image, is_active) VALUES (?, ?, ?, 1)',
      [name, detail, imageUrl],
    )

    res.status(201).json({
      id: insertResult.insertId,
      name,
      detail,
      imageUrl,
      isActive: true,
    })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.patch('/api/categories/:id/status', async (req, res) => {
  const categoryId = Number(req.params.id)
  if (!Number.isInteger(categoryId) || categoryId <= 0) {
    res.status(400).json({ message: 'Valid category id is required.' })
    return
  }

  const { isActive } = req.body || {}

  try {
    const [result] = await pool.query('UPDATE categories SET is_active = ? WHERE cat_id = ?', [
      toBooleanNumber(isActive),
      categoryId,
    ])

    if (result.affectedRows === 0) {
      res.status(404).json({ message: 'Category not found.' })
      return
    }

    const [rows] = await pool.query(
      'SELECT cat_id AS id, cat_name AS name, cat_detail AS detail, cat_image AS imageUrl, is_active AS isActive FROM categories WHERE cat_id = ? LIMIT 1',
      [categoryId],
    )

    if (rows.length === 0) {
      res.status(404).json({ message: 'Category not found.' })
      return
    }

    res.json({
      ...rows[0],
      isActive: Boolean(rows[0].isActive),
    })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.delete('/api/categories/:id', async (req, res) => {
  const categoryId = Number(req.params.id)
  if (!Number.isInteger(categoryId) || categoryId <= 0) {
    res.status(400).json({ message: 'Valid category id is required.' })
    return
  }

  try {
    const [categoryRows] = await pool.query(
      'SELECT cat_id AS id FROM categories WHERE cat_id = ? LIMIT 1',
      [categoryId],
    )

    if (categoryRows.length === 0) {
      res.status(404).json({ message: 'Category not found.' })
      return
    }

    const [countRows] = await pool.query('SELECT COUNT(*) AS total FROM categories')
    const totalCategories = Number(countRows?.[0]?.total) || 0
    if (totalCategories <= CATEGORY_MIN_COUNT) {
      res.status(400).json({
        message: `At least ${CATEGORY_MIN_COUNT} categories are required.`,
      })
      return
    }

    const [productRows] = await pool.query(
      'SELECT COUNT(*) AS total FROM products WHERE cat_id = ?',
      [categoryId],
    )
    const totalProducts = Number(productRows?.[0]?.total) || 0
    if (totalProducts > 0) {
      res.status(409).json({
        message: 'Cannot delete category because products still exist in this category.',
      })
      return
    }

    await pool.query('DELETE FROM categories WHERE cat_id = ?', [categoryId])
    res.status(204).send()
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.get('/api/products', async (_req, res) => {
  try {
    const rows = await queryAllProducts()
    res.json(rows)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.post('/api/uploads/images', upload.single('image'), (req, res) => {
  if (!req.file) {
    res.status(400).json({ message: 'Image file is required.' })
    return
  }

  res.status(201).json({
    url: `/uploads/${req.file.filename}`,
    fileName: req.file.originalname,
  })
})

app.get('/api/site-settings/preorder-terms', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT setting_value FROM site_settings WHERE setting_key = ? LIMIT 1',
      ['preorder_terms'],
    )
    const terms = rows.length ? normalizePreorderTerms(JSON.parse(rows[0].setting_value)) : DEFAULT_PREORDER_TERMS
    if (!terms) throw new Error('Invalid stored preorder terms')
    res.set('Cache-Control', 'no-store').json({ terms })
  } catch {
    res.status(500).json({ message: 'ไม่สามารถโหลดกฎพรีออเดอร์ได้ กรุณาลองใหม่' })
  }
})

app.put('/api/site-settings/preorder-terms', authenticateToken, requireAdmin, async (req, res) => {
  const terms = normalizePreorderTerms(req.body?.terms)
  if (!terms) {
    return res.status(400).json({ message: 'กรุณาระบุกฎ 1–50 ข้อ ข้อละไม่เกิน 1,000 ตัวอักษร และข้อความรวมไม่เกิน 60 KB' })
  }
  try {
    const value = JSON.stringify(terms)
    await pool.query(
      `INSERT INTO site_settings (setting_key, setting_value) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = ?, updated_at = CURRENT_TIMESTAMP`,
      ['preorder_terms', value, value],
    )
    res.json({ terms })
  } catch {
    res.status(500).json({ message: 'ไม่สามารถบันทึกกฎพรีออเดอร์ได้ กรุณาลองใหม่' })
  }
})

app.get('/api/site-settings/banner', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT setting_value AS imageUrl FROM site_settings WHERE setting_key = ? LIMIT 1',
      ['homepage_banner_image'],
    )

    res.json({
      imageUrl: rows[0]?.imageUrl || DEFAULT_BANNER_IMAGE_URL,
    })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.get('/api/site-settings/logo', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT setting_value AS imageUrl FROM site_settings WHERE setting_key = ? LIMIT 1',
      ['brand_logo_image'],
    )

    res.json({
      imageUrl: rows[0]?.imageUrl || DEFAULT_BRAND_LOGO_URL,
    })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.get('/api/site-settings/theme', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `
        SELECT setting_key, setting_value
        FROM site_settings
        WHERE setting_key IN (?, ?)
      `,
      ['theme_primary', 'theme_accent'],
    )

    const settingsMap = new Map(rows.map((row) => [row.setting_key, row.setting_value]))

    res.json({
      primary: settingsMap.get('theme_primary') || DEFAULT_THEME_PRIMARY,
      accent: settingsMap.get('theme_accent') || DEFAULT_THEME_ACCENT,
    })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.put('/api/site-settings/banner', authenticateToken, requireAdmin, async (req, res) => {
  const imageUrl = String(req.body?.imageUrl || '').trim()

  if (!imageUrl) {
    res.status(400).json({ message: 'imageUrl is required.' })
    return
  }

  try {
    await pool.query(
      `
        INSERT INTO site_settings (setting_key, setting_value)
        VALUES (?, ?)
        ON DUPLICATE KEY UPDATE setting_value = ?, updated_at = CURRENT_TIMESTAMP
      `,
      ['homepage_banner_image', imageUrl, imageUrl],
    )

    res.json({ imageUrl })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.put('/api/site-settings/logo', authenticateToken, requireAdmin, async (req, res) => {
  const imageUrl = String(req.body?.imageUrl || '').trim()

  try {
    await pool.query(
      `
        INSERT INTO site_settings (setting_key, setting_value)
        VALUES (?, ?)
        ON DUPLICATE KEY UPDATE setting_value = ?, updated_at = CURRENT_TIMESTAMP
      `,
      ['brand_logo_image', imageUrl, imageUrl],
    )

    res.json({ imageUrl })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.put('/api/site-settings/theme', authenticateToken, requireAdmin, async (req, res) => {
  const primary = String(req.body?.primary || '').trim()
  const accent = String(req.body?.accent || '').trim()
  const hexColorPattern = /^#([0-9a-fA-F]{6})$/

  if (!hexColorPattern.test(primary) || !hexColorPattern.test(accent)) {
    res.status(400).json({ message: 'primary and accent must be 6-digit hex colors.' })
    return
  }

  try {
    await pool.query(
      `
        INSERT INTO site_settings (setting_key, setting_value)
        VALUES (?, ?), (?, ?)
        AS new_val(setting_key, setting_value)
        ON DUPLICATE KEY UPDATE setting_value = new_val.setting_value, updated_at = CURRENT_TIMESTAMP
      `,
      ['theme_primary', primary, 'theme_accent', accent],
    )

    res.json({ primary, accent })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.post('/api/products', async (req, res) => {
  const payload = req.body || {}

  if (!payload.name || !payload.categoryId) {
    res.status(400).json({ message: 'name and categoryId are required.' })
    return
  }

  const connection = await pool.getConnection()

  try {
    await connection.beginTransaction()

    const flavorPrices = serializeFlavorPrices(payload.flavorPrices)
    const basePrice = getLowestFlavorPrice(flavorPrices, 'ready', payload.basePrice)
    const preorderPrice = getLowestFlavorPrice(
      flavorPrices,
      'preorder',
      payload.preorderPrice == null || payload.preorderPrice === ''
        ? basePrice
        : payload.preorderPrice,
    )

    const [insertResult] = await connection.query(
      `
        INSERT INTO products
          (cat_id, prod_name, description, flavors, flavor_stock, flavor_prices, stock_qty, base_price, preorder_price, sku, preorder_enabled, ready_to_ship_enabled, is_recommended)
        VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        Number(payload.categoryId),
        String(payload.name).trim(),
        payload.description ? String(payload.description).trim() : null,
        serializeFlavorList(payload.flavors),
        payload.flavorStock ? JSON.stringify(payload.flavorStock) : '{}',
        flavorPrices,
        Number(payload.stock) || 0,
        basePrice,
        preorderPrice,
        payload.sku ? String(payload.sku).trim() : null,
        toBooleanNumber(payload.preorderEnabled),
        toBooleanNumber(payload.readyToShipEnabled ?? true),
        toBooleanNumber(payload.isRecommended),
      ],
    )

    const productId = insertResult.insertId

    await upsertProductImages(connection, productId, payload.images)

    await connection.commit()

    const [createdProduct] = await queryProductsByIds([productId], connection)
    res.status(201).json(createdProduct)
  } catch (error) {
    await connection.rollback()
    sendServerError(res, error, 'message')
  } finally {
    connection.release()
  }
})

app.put('/api/products/:id', async (req, res) => {
  const productId = Number(req.params.id)
  const payload = req.body || {}

  if (!payload.name || !payload.categoryId) {
    res.status(400).json({ message: 'name and categoryId are required.' })
    return
  }

  const connection = await pool.getConnection()

  try {
    await connection.beginTransaction()

    const flavorPrices = serializeFlavorPrices(payload.flavorPrices)
    const basePrice = getLowestFlavorPrice(flavorPrices, 'ready', payload.basePrice)
    const preorderPrice = getLowestFlavorPrice(
      flavorPrices,
      'preorder',
      payload.preorderPrice == null || payload.preorderPrice === ''
        ? basePrice
        : payload.preorderPrice,
    )

    const [result] = await connection.query(
      `
        UPDATE products
        SET
          cat_id = ?,
          prod_name = ?,
          description = ?,
          flavors = ?,
          flavor_stock = ?,
          flavor_prices = ?,
          stock_qty = ?,
          base_price = ?,
          preorder_price = ?,
          sku = ?,
          preorder_enabled = ?,
          ready_to_ship_enabled = ?,
          is_recommended = ?
        WHERE prod_id = ?
      `,
      [
        Number(payload.categoryId),
        String(payload.name).trim(),
        payload.description ? String(payload.description).trim() : null,
        serializeFlavorList(payload.flavors),
        payload.flavorStock ? JSON.stringify(payload.flavorStock) : '{}',
        flavorPrices,
        Number(payload.stock) || 0,
        basePrice,
        preorderPrice,
        payload.sku ? String(payload.sku).trim() : null,
        toBooleanNumber(payload.preorderEnabled),
        toBooleanNumber(payload.readyToShipEnabled ?? true),
        toBooleanNumber(payload.isRecommended),
        productId,
      ],
    )

    if (result.affectedRows === 0) {
      await connection.rollback()
      res.status(404).json({ message: 'Product not found.' })
      return
    }

    await upsertProductImages(connection, productId, payload.images)

    await connection.commit()

    const [updatedProduct] = await queryProductsByIds([productId], connection)
    res.json(updatedProduct)
  } catch (error) {
    await connection.rollback()
    sendServerError(res, error, 'message')
  } finally {
    connection.release()
  }
})

app.patch('/api/products/:id/status', async (req, res) => {
  const productId = Number(req.params.id)
  const { key, value } = req.body || {}

  const statusColumnMap = {
    preorderEnabled: 'preorder_enabled',
    readyToShipEnabled: 'ready_to_ship_enabled',
    isRecommended: 'is_recommended',
  }

  const column = statusColumnMap[key]
  if (!column) {
    res.status(400).json({ message: 'Invalid status key.' })
    return
  }

  try {
    const [result] = await pool.query(`UPDATE products SET ${column} = ? WHERE prod_id = ?`, [
      toBooleanNumber(value),
      productId,
    ])

    if (result.affectedRows === 0) {
      res.status(404).json({ message: 'Product not found.' })
      return
    }

    const [updatedProduct] = await queryProductsByIds([productId])
    res.json(updatedProduct)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.delete('/api/products/:id', async (req, res) => {
  try {
    const [result] = await pool.query('DELETE FROM products WHERE prod_id = ?', [
      Number(req.params.id),
    ])

    if (result.affectedRows === 0) {
      res.status(404).json({ message: 'Product not found.' })
      return
    }

    res.status(204).send()
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Public API: Get all products for users to browse
app.get('/api/products/public', async (req, res) => {
  try {
    const categoryId = req.query.categoryId
    let sql = `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.description AS description,
        p.flavors AS flavors,
        p.sku AS sku,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.flavor_stock AS flavorStock,
        p.flavor_prices AS flavorPrices,
        p.base_price AS basePrice,
        p.preorder_price AS preorderPrice,
        (
          SELECT prp.round_price
          FROM preorder_round_products prp
          JOIN preorder_rounds r ON r.round_id = prp.round_id
          WHERE prp.prod_id = p.prod_id
            AND LOWER(r.status) IN ('active', 'open', 'scheduled')
            AND r.start_date <= NOW()
            AND r.end_date >= NOW()
          ORDER BY r.start_date DESC, r.round_id DESC
          LIMIT 1
        ) AS price,
        (
          SELECT prp.round_id
          FROM preorder_round_products prp
          JOIN preorder_rounds r ON r.round_id = prp.round_id
          WHERE prp.prod_id = p.prod_id
            AND LOWER(r.status) IN ('active', 'open', 'scheduled')
            AND r.start_date <= NOW()
            AND r.end_date >= NOW()
          ORDER BY r.start_date DESC, r.round_id DESC
          LIMIT 1
        ) AS preorderRoundId,
        COALESCE((
          SELECT prp.china_shipping_fee_thb
          FROM preorder_round_products prp
          JOIN preorder_rounds r ON r.round_id = prp.round_id
          WHERE prp.prod_id = p.prod_id
            AND LOWER(r.status) IN ('active', 'open', 'scheduled')
            AND r.start_date <= NOW()
            AND r.end_date >= NOW()
          ORDER BY r.end_date DESC, r.round_id DESC
          LIMIT 1
        ), 0) AS chinaShippingFeeThb,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled,
        p.is_recommended AS isRecommended
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE (
          p.ready_to_ship_enabled = 1
          OR p.preorder_enabled = 1
          OR EXISTS (
            SELECT 1
            FROM preorder_round_products active_prp
            JOIN preorder_rounds active_round ON active_round.round_id = active_prp.round_id
            WHERE active_prp.prod_id = p.prod_id
              AND LOWER(active_round.status) IN ('active', 'open', 'scheduled')
              AND active_round.start_date <= NOW()
              AND active_round.end_date >= NOW()
          )
        )
        AND (c.is_active = 1 OR c.cat_id IS NULL)
    `
    const params = []

    if (categoryId) {
      sql += ' AND p.cat_id = ?'
      params.push(Number(categoryId))
    }

    sql += ' ORDER BY p.prod_id DESC'

    const [productRows] = await pool.query(sql, params)

    // Get product IDs and fetch images
    const productIds = productRows.map((row) => row.id)
    let imageUrlMap = new Map()
    let fullImageMap = new Map() // เก็บทั้ง url และ flavor ต่อรูป เพื่อให้ front-end จับคู่รสกับรูปได้

    if (productIds.length > 0) {
      const [imageRows] = await pool.query(
        `
        SELECT prod_id AS productId, image_url AS imageUrl, flavor
        FROM product_images
        WHERE prod_id IN (?)
        ORDER BY sort_order ASC, img_id ASC
      `,
        [productIds],
      )

      for (const row of imageRows) {
        const list = imageUrlMap.get(row.productId) || []
        list.push(row.imageUrl)
        imageUrlMap.set(row.productId, list)

        const fullList = fullImageMap.get(row.productId) || []
        fullList.push({ url: row.imageUrl, flavor: row.flavor || '' })
        fullImageMap.set(row.productId, fullList)
      }
    }

    // ทุกรอบพรีออเดอร์ที่เปิดอยู่พร้อมกันของแต่ละสินค้า เพื่อให้ลูกค้าเลือกรอบเองได้
    const preorderRoundsByProduct = new Map()
    if (productIds.length > 0) {
      const [openRoundRows] = await pool.query(
        `
        SELECT
          prp.prod_id AS productId,
          prp.round_id AS roundId,
          prp.round_price AS roundPrice,
          prp.china_shipping_fee_thb AS chinaShippingFeeThb,
          r.round_name AS roundName,
          r.start_date AS startDate,
          r.end_date AS endDate
        FROM preorder_round_products prp
        JOIN preorder_rounds r ON r.round_id = prp.round_id
        WHERE prp.prod_id IN (?)
          AND LOWER(r.status) IN ('active', 'open', 'scheduled')
          AND r.start_date <= NOW()
          AND r.end_date >= NOW()
        ORDER BY r.end_date ASC, r.round_id ASC
      `,
        [productIds],
      )

      for (const roundRow of openRoundRows) {
        if (isImportFeeOnlyRoundName(roundRow.roundName)) continue
        const list = preorderRoundsByProduct.get(roundRow.productId) || []
        list.push({
          roundId: Number(roundRow.roundId),
          name: roundRow.roundName || `รอบที่ ${roundRow.roundId}`,
          startDate: roundRow.startDate,
          endDate: roundRow.endDate,
          price: Number(roundRow.roundPrice) > 0 ? Number(roundRow.roundPrice) : null,
          chinaShippingFeeThb: Number(roundRow.chinaShippingFeeThb) || 0,
        })
        preorderRoundsByProduct.set(roundRow.productId, list)
      }
    }

    const products = productRows.map((row) => {
      const flavorPrices = parseFlavorPricesMap(row.flavorPrices)
      const basePrice = getLowestFlavorPrice(flavorPrices, 'ready', row.basePrice)
      const preorderPrice = getLowestFlavorPrice(
        flavorPrices,
        'preorder',
        Number(row.preorderPrice) > 0 ? row.preorderPrice : basePrice,
      )

      return {
        id: row.id,
        name: row.name,
        description: row.description || '',
        flavors: parseFlavorList(row.flavors),
        sku: row.sku || '',
        categoryId: row.categoryId,
        categoryName: row.categoryName || '',
        stock: Number(row.stock) || 0,
        flavorStock: parseFlavorStockMap(row.flavorStock),
        flavorPrices,
        basePrice,
        preorderPrice,
        price: Number(row.price ?? basePrice) || 0,
        preorderRoundId: row.preorderRoundId ? Number(row.preorderRoundId) : null,
        preorderRounds: preorderRoundsByProduct.get(row.id) || [],
        chinaShippingFeeThb: Number(row.chinaShippingFeeThb) || 0,
        imageUrls: imageUrlMap.get(row.id) || [],
        images: fullImageMap.get(row.id) || [],
        preorderEnabled: Boolean(row.preorderEnabled),
        readyToShipEnabled: Boolean(row.readyToShipEnabled),
        isRecommended: Boolean(row.isRecommended),
      }
    })

    res.json(products)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Get ready-to-ship products for users
app.get('/api/products/ready-to-ship', async (req, res) => {
  try {
    const categoryId = req.query.categoryId
    let sql = `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.description AS description,
        p.flavors AS flavors,
        p.sku AS sku,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.flavor_stock AS flavorStock,
        p.flavor_prices AS flavorPrices,
        p.base_price AS basePrice,
        p.preorder_price AS preorderPrice,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE p.ready_to_ship_enabled = 1
        AND (c.is_active = 1 OR c.cat_id IS NULL)
    `
    const params = []

    if (categoryId) {
      sql += ' AND p.cat_id = ?'
      params.push(Number(categoryId))
    }

    sql += ' ORDER BY p.prod_id DESC'

    const [productRows] = await pool.query(sql, params)

    // Get product IDs and fetch images
    const productIds = productRows.map((row) => row.id)
    let imageUrlMap = new Map()

    if (productIds.length > 0) {
      const [imageRows] = await pool.query(
        `
        SELECT prod_id AS productId, image_url AS imageUrl
        FROM product_images
        WHERE prod_id IN (?)
        ORDER BY sort_order ASC, img_id ASC
      `,
        [productIds],
      )

      for (const row of imageRows) {
        const list = imageUrlMap.get(row.productId) || []
        list.push(row.imageUrl)
        imageUrlMap.set(row.productId, list)
      }
    }

    const products = productRows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description || '',
      flavors: parseFlavorList(row.flavors),
      sku: row.sku || '',
      categoryId: row.categoryId,
      categoryName: row.categoryName || '',
      stock: Number(row.stock) || 0,
      flavorStock: parseFlavorStockMap(row.flavorStock),
      flavorPrices: parseFlavorPricesMap(row.flavorPrices),
      basePrice: Number(row.basePrice) || 0,
      preorderPrice: Number(row.preorderPrice) || 0,
      imageUrls: imageUrlMap.get(row.id) || [],
      preorderEnabled: Boolean(row.preorderEnabled),
      readyToShipEnabled: Boolean(row.readyToShipEnabled),
    }))

    res.json(products)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Get preorder products for users
app.get('/api/products/preorder', async (req, res) => {
  try {
    const categoryId = req.query.categoryId
    let sql = `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.description AS description,
        p.flavors AS flavors,
        p.sku AS sku,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.flavor_stock AS flavorStock,
        p.flavor_prices AS flavorPrices,
        p.base_price AS basePrice,
        p.preorder_price AS preorderPrice,
        COALESCE((
          SELECT prp.china_shipping_fee_thb
          FROM preorder_round_products prp
          JOIN preorder_rounds r ON r.round_id = prp.round_id
          WHERE prp.prod_id = p.prod_id
            AND LOWER(r.status) IN ('active', 'open', 'scheduled')
            AND r.start_date <= NOW()
            AND r.end_date >= NOW()
          ORDER BY r.end_date DESC, r.round_id DESC
          LIMIT 1
        ), 0) AS chinaShippingFeeThb,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE p.preorder_enabled = 1
        AND (c.is_active = 1 OR c.cat_id IS NULL)
    `
    const params = []

    if (categoryId) {
      sql += ' AND p.cat_id = ?'
      params.push(Number(categoryId))
    }

    sql += ' ORDER BY p.prod_id DESC'

    const [productRows] = await pool.query(sql, params)

    // Get product IDs and fetch images
    const productIds = productRows.map((row) => row.id)
    let imageUrlMap = new Map()

    if (productIds.length > 0) {
      const [imageRows] = await pool.query(
        `
        SELECT prod_id AS productId, image_url AS imageUrl
        FROM product_images
        WHERE prod_id IN (?)
        ORDER BY sort_order ASC, img_id ASC
      `,
        [productIds],
      )

      for (const row of imageRows) {
        const list = imageUrlMap.get(row.productId) || []
        list.push(row.imageUrl)
        imageUrlMap.set(row.productId, list)
      }
    }

    const products = productRows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description || '',
      flavors: parseFlavorList(row.flavors),
      sku: row.sku || '',
      categoryId: row.categoryId,
      categoryName: row.categoryName || '',
      stock: Number(row.stock) || 0,
      flavorStock: parseFlavorStockMap(row.flavorStock),
      flavorPrices: parseFlavorPricesMap(row.flavorPrices),
      basePrice: Number(row.basePrice) || 0,
      preorderPrice: Number(row.preorderPrice) || 0,
      chinaShippingFeeThb: Number(row.chinaShippingFeeThb) || 0,
      imageUrls: imageUrlMap.get(row.id) || [],
      preorderEnabled: Boolean(row.preorderEnabled),
      readyToShipEnabled: Boolean(row.readyToShipEnabled),
    }))

    res.json(products)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Public API: Get preorder products in open rounds grouped for users
app.get('/api/products/preorder', async (req, res) => {
  try {
    const categoryId = req.query.categoryId
    let sql = `
      SELECT DISTINCT
        p.prod_id AS id,
        p.prod_name AS name,
        p.sku AS sku,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.flavor_stock AS flavorStock,
        p.flavor_prices AS flavorPrices,
        p.base_price AS basePrice,
        p.preorder_price AS preorderPrice,
        COALESCE(prp.round_price, p.base_price) AS price,
        prp.china_shipping_fee_thb AS chinaShippingFeeThb,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled
      FROM preorder_round_products prp
      JOIN preorder_rounds r ON r.round_id = prp.round_id
      JOIN products p ON p.prod_id = prp.prod_id
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE LOWER(r.status) IN ('active', 'open', 'scheduled')
        AND r.start_date <= NOW()
        AND r.end_date >= NOW()
        AND (c.is_active = 1 OR c.cat_id IS NULL)
    `
    const params = []

    if (categoryId) {
      sql += ' AND p.cat_id = ?'
      params.push(Number(categoryId))
    }

    sql += ' ORDER BY c.cat_name ASC, p.prod_name ASC'

    const [productRows] = await pool.query(sql, params)

    const productIds = productRows.map((row) => row.id)
    let imageUrlMap = new Map()

    if (productIds.length > 0) {
      const [imageRows] = await pool.query(
        `
        SELECT prod_id AS productId, image_url AS imageUrl
        FROM product_images
        WHERE prod_id IN (?)
        ORDER BY sort_order ASC, img_id ASC
      `,
        [productIds],
      )

      for (const row of imageRows) {
        const list = imageUrlMap.get(row.productId) || []
        list.push(row.imageUrl)
        imageUrlMap.set(row.productId, list)
      }
    }

    const products = productRows.map((row) => ({
      id: row.id,
      name: row.name,
      sku: row.sku || '',
      categoryId: row.categoryId,
      categoryName: row.categoryName || '',
      stock: Number(row.stock) || 0,
      flavorStock: parseFlavorStockMap(row.flavorStock),
      flavorPrices: parseFlavorPricesMap(row.flavorPrices),
      basePrice: Number(row.basePrice) || 0,
      preorderPrice: Number(row.preorderPrice) || 0,
      price: Number(row.price) || Number(row.basePrice) || 0,
      chinaShippingFeeThb: Number(row.chinaShippingFeeThb) || 0,
      imageUrls: imageUrlMap.get(row.id) || [],
      preorderEnabled: Boolean(row.preorderEnabled),
      readyToShipEnabled: Boolean(row.readyToShipEnabled),
    }))

    res.json(products)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Update product stock
app.patch('/api/products/:id/stock', async (req, res) => {
  try {
    const productId = Number(req.params.id)
    const payload = req.body || {}
    const quantity = Number(payload.quantity) || 0
    const _type = String(payload.type || '').trim() // 'preorder' or 'ready-to-ship'

    // Get current stock
    const [rows] = await pool.query('SELECT stock_qty FROM products WHERE prod_id = ?', [productId])

    if (rows.length === 0) {
      res.status(404).json({ message: 'Product not found.' })
      return
    }

    const currentStock = Number(rows[0].stock_qty) || 0
    const newStock = Math.max(0, currentStock - quantity) // Decrease stock

    // Update stock
    await pool.query('UPDATE products SET stock_qty = ? WHERE prod_id = ?', [newStock, productId])

    // Get updated product
    const [productRows] = await pool.query(
      `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.sku AS sku,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.base_price AS basePrice,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE p.prod_id = ?
    `,
      [productId],
    )

    if (productRows.length === 0) {
      res.status(404).json({ message: 'Product not found.' })
      return
    }

    const productRow = productRows[0]

    // Get images
    const [imageRows] = await pool.query(
      `
      SELECT image_url AS imageUrl
      FROM product_images
      WHERE prod_id = ?
      ORDER BY sort_order ASC, img_id ASC
    `,
      [productId],
    )

    const updatedProduct = {
      id: productRow.id,
      name: productRow.name,
      sku: productRow.sku || '',
      categoryId: productRow.categoryId,
      categoryName: productRow.categoryName || '',
      stock: Number(productRow.stock) || 0,
      basePrice: Number(productRow.basePrice) || 0,
      imageUrls: imageRows.map((row) => row.imageUrl),
      preorderEnabled: Boolean(productRow.preorderEnabled),
      readyToShipEnabled: Boolean(productRow.readyToShipEnabled),
    }

    res.json(updatedProduct)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Get low stock alerts
app.get('/api/products/alerts/low-stock', async (req, res) => {
  try {
    const threshold = Number(req.query.threshold) || 3

    const [rows] = await pool.query(
      `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.sku AS sku,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.base_price AS basePrice,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE p.stock_qty <= ? AND (p.ready_to_ship_enabled = 1 OR p.preorder_enabled = 1)
      ORDER BY p.stock_qty ASC
    `,
      [threshold],
    )

    // Get product IDs and fetch images
    const productIds = rows.map((row) => row.id)
    let imageUrlMap = new Map()

    if (productIds.length > 0) {
      const [imageRows] = await pool.query(
        `
        SELECT prod_id AS productId, image_url AS imageUrl
        FROM product_images
        WHERE prod_id IN (?)
        ORDER BY sort_order ASC, img_id ASC
      `,
        [productIds],
      )

      for (const row of imageRows) {
        const list = imageUrlMap.get(row.productId) || []
        list.push(row.imageUrl)
        imageUrlMap.set(row.productId, list)
      }
    }

    const alerts = rows.map((row) => ({
      id: row.id,
      name: row.name,
      sku: row.sku || '',
      categoryId: row.categoryId,
      categoryName: row.categoryName || '',
      stock: Number(row.stock) || 0,
      basePrice: Number(row.basePrice) || 0,
      imageUrls: imageUrlMap.get(row.id) || [],
      preorderEnabled: Boolean(row.preorderEnabled),
      readyToShipEnabled: Boolean(row.readyToShipEnabled),
      message: `เธกเธตเน€เธซเธฅเธทเธญเน€เธเธตเธขเธ ${row.stock} เธเธดเนเธ`,
    }))

    res.json(alerts)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// ============== Preorder Rounds Management ==============

// Admin API: Get ALL preorder rounds (ทุกสถานะ)
app.get('/api/preorder-rounds', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    await autoSyncPreorderRoundStatuses()

    const [rounds] = await pool.query(`
      SELECT
        round_id          AS id,
        round_name        AS name,
        round_description AS description,
        start_date        AS startDate,
        end_date          AS endDate,
        status,
        created_at        AS createdAt,
        updated_at        AS updatedAt
      FROM preorder_rounds
      ORDER BY round_id DESC
    `)

    res.json(rounds.filter((round) => !isImportFeeOnlyRoundName(round.name)))
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Public API: Get active preorder rounds for users
app.get('/api/preorder-rounds/active', async (_req, res) => {
  try {
    await autoSyncPreorderRoundStatuses()

    const [rounds] = await pool.query(`
      SELECT
        round_id,
        round_name,
        round_description,
        start_date,
        end_date,
        status
      FROM preorder_rounds
      WHERE LOWER(status) IN ('active', 'scheduled')
        AND start_date <= NOW()
        AND end_date >= NOW()
      ORDER BY end_date ASC
    `)

    res.json(rounds.filter((round) => !isImportFeeOnlyRoundName(round.round_name)))
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// User API: Active preorder notifications for the signed-in user's cart flow.
app.get('/api/preorder-notifications', async (req, res) => {
  const userId = Number(req.query.user_id)
  if (!Number.isInteger(userId) || userId <= 0) {
    res.status(400).json({ message: 'user_id is required' })
    return
  }

  try {
    const [rows] = await pool.query(
      `SELECT
         notification_id AS id,
         notification_type AS type,
         title,
         message,
         created_at AS createdAt,
         expires_at AS expiresAt
       FROM preorder_notifications
       WHERE user_id = ?
         AND expires_at > NOW()
       ORDER BY created_at DESC, notification_id DESC`,
      [userId],
    )
    res.json({ notifications: rows })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Admin API: Live preorder progress across every round and product.
app.get('/api/admin/preorder-progress', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    await autoSyncPreorderRoundStatuses()

    const [rows] = await pool.query(`
      SELECT
        r.round_id AS roundId,
        r.round_name AS roundName,
        r.status AS roundStatus,
        r.start_date AS startDate,
        r.end_date AS endDate,
        prp.prod_id AS productId,
        p.prod_name AS productName,
        p.sku AS sku,
        COALESCE(prp.minimum_order_qty, 0) AS minimumOrderQty,
        COALESCE(reserved.quantityReserved, 0) AS quantityReserved,
        COALESCE(sold.quantitySold, 0) AS quantitySold,
        COALESCE(reserved.quantityReserved, 0) + COALESCE(sold.quantitySold, 0) AS committedQty
      FROM preorder_rounds r
      JOIN preorder_round_products prp ON prp.round_id = r.round_id
      JOIN products p ON p.prod_id = prp.prod_id
      LEFT JOIN (
        SELECT
          c.preorder_round_id AS roundId,
          c.prod_id AS productId,
          SUM(c.qty) AS quantityReserved
        FROM cart c
        JOIN preorder_rounds cart_round ON cart_round.round_id = c.preorder_round_id
        JOIN preorder_round_products cart_product
          ON cart_product.round_id = cart_round.round_id AND cart_product.prod_id = c.prod_id
        WHERE c.preorder_round_id IS NOT NULL
          AND LOWER(COALESCE(c.item_type, '')) IN ('preorder', '')
        GROUP BY c.preorder_round_id, c.prod_id
      ) reserved
        ON reserved.roundId = r.round_id AND reserved.productId = prp.prod_id
      LEFT JOIN (
        SELECT
          od.preorder_round_id AS roundId,
          od.prod_id AS productId,
          SUM(od.qty) AS quantitySold
        FROM order_details od
        JOIN orders o ON o.order_id = od.order_id
        JOIN preorder_rounds order_round ON order_round.round_id = od.preorder_round_id
        JOIN preorder_round_products order_product
          ON order_product.round_id = order_round.round_id AND order_product.prod_id = od.prod_id
        WHERE od.preorder_round_id IS NOT NULL
          AND LOWER(COALESCE(od.item_type, '')) IN ('preorder', '')
          AND od.qty > 0
          AND LOWER(COALESCE(o.status, '')) <> 'cancelled'
        GROUP BY od.preorder_round_id, od.prod_id
      ) sold
        ON sold.roundId = r.round_id AND sold.productId = prp.prod_id
      ORDER BY r.end_date ASC, r.round_id ASC, p.prod_name ASC
    `)

    const progress = rows
      .filter((row) => !isImportFeeOnlyRoundName(row.roundName))
      .map((row) => {
        const minimumOrderQty = Number(row.minimumOrderQty) || 0
        const committedQty = Number(row.committedQty) || 0
        return {
          roundId: Number(row.roundId),
          roundName: row.roundName || '',
          roundStatus: row.roundStatus || '',
          startDate: row.startDate,
          endDate: row.endDate,
          productId: Number(row.productId),
          productName: row.productName || '',
          sku: row.sku || '',
          minimumOrderQty,
          quantityReserved: Number(row.quantityReserved) || 0,
          quantitySold: Number(row.quantitySold) || 0,
          committedQty,
          shortfall: Math.max(minimumOrderQty - committedQty, 0),
          minimumStatus:
            minimumOrderQty <= 0
              ? 'no-minimum'
              : committedQty >= minimumOrderQty
                ? 'reached'
                : 'not-reached',
        }
      })

    res.json({ progress })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Admin API: flavor totals for one product in one real preorder round.
app.get(
  '/api/admin/preorder-progress/:roundId/:productId/breakdown',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const roundId = Number(req.params.roundId)
    const productId = Number(req.params.productId)
    const productCode = String(req.query.sku || '').trim()
    if (!Number.isInteger(roundId) || roundId <= 0 || !Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ message: 'Invalid preorder product or round' })
    }

    try {
      const [productRows] = await pool.query(
        `SELECT p.flavors AS productFlavors
         FROM preorder_round_products prp
         JOIN products p ON p.prod_id = prp.prod_id
         JOIN preorder_rounds r ON r.round_id = prp.round_id
         WHERE prp.round_id = ? AND prp.prod_id = ?
           AND (? = '' OR p.sku = ?)
         LIMIT 1`,
        [roundId, productId, productCode, productCode],
      )
      if (productRows.length === 0) {
        return res.status(404).json({ message: 'Preorder product not found in this round' })
      }

      const [cartRows] = await pool.query(
        `SELECT c.flavor AS flavor, SUM(c.qty) AS qty
         FROM cart c
         JOIN preorder_rounds cart_round ON cart_round.round_id = c.preorder_round_id
         JOIN preorder_round_products cart_product
           ON cart_product.round_id = cart_round.round_id AND cart_product.prod_id = c.prod_id
         WHERE c.preorder_round_id = ?
           AND c.prod_id = ?
           AND LOWER(COALESCE(c.item_type, '')) IN ('preorder', '')
         GROUP BY BINARY c.flavor`,
        [roundId, productId],
      )
      const [orderRows] = await pool.query(
        `SELECT od.flavor AS flavor, SUM(od.qty) AS qty
         FROM order_details od
         JOIN orders o ON o.order_id = od.order_id
         JOIN preorder_rounds order_round ON order_round.round_id = od.preorder_round_id
         JOIN preorder_round_products order_product
           ON order_product.round_id = order_round.round_id AND order_product.prod_id = od.prod_id
         WHERE od.preorder_round_id = ?
           AND od.prod_id = ?
           AND LOWER(COALESCE(od.item_type, '')) IN ('preorder', '')
           AND od.qty > 0
           AND LOWER(COALESCE(o.status, '')) <> 'cancelled'
         GROUP BY BINARY od.flavor`,
        [roundId, productId],
      )

      const sourceRows = [...cartRows, ...orderRows]
      const configuredVariants = parseFlavorList(productRows[0].productFlavors)
      res.json(aggregatePreorderFlavorBreakdown(sourceRows, roundId, productId, configuredVariants))
    } catch (error) {
      sendServerError(res, error, 'message')
    }
  },
)

// Get single preorder round with products
app.get('/api/preorder-rounds/:id', authenticateToken, requireAdmin, async (req, res) => {
  const roundId = Number(req.params.id)

  try {
    const [roundRows] = await pool.query(
      `
      SELECT
        round_id AS id,
        round_name AS name,
        round_description AS description,
        start_date AS startDate,
        end_date AS endDate,
        status
      FROM preorder_rounds
      WHERE round_id = ?
    `,
      [roundId],
    )

    if (roundRows.length === 0) {
      res.status(404).json({ message: 'Preorder round not found' })
      return
    }

    const round = roundRows[0]

    const hasQuantitySold = await ensurePreorderQuantitySoldColumn()
    const productQuery = hasQuantitySold
      ? `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.sku AS sku,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.base_price AS basePrice,
        p.preorder_price AS preorderPrice,
        p.flavor_prices AS flavorPrices,
        prp.quantity_available AS quantityAvailable,
        COALESCE(prp.quantity_sold, 0) AS quantitySold,
        COALESCE(prp.minimum_order_qty, 0) AS minimumOrderQty,
        COALESCE((
          SELECT SUM(c.qty)
          FROM cart c
          WHERE c.preorder_round_id = prp.round_id
            AND c.prod_id = prp.prod_id
            AND c.item_type = 'preorder'
        ), 0) AS quantityReserved,
        (prp.quantity_available - COALESCE(prp.quantity_sold, 0)) AS quantityRemaining,
        prp.round_price AS roundPrice,
        prp.china_shipping_fee_thb AS chinaShippingFeeThb,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled
      FROM preorder_round_products prp
      JOIN products p ON p.prod_id = prp.prod_id
      JOIN preorder_rounds r ON r.round_id = prp.round_id
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE prp.round_id = ?
      ORDER BY p.prod_id DESC
    `
      : `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.sku AS sku,
        p.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.base_price AS basePrice,
        p.preorder_price AS preorderPrice,
        p.flavor_prices AS flavorPrices,
        prp.quantity_available AS quantityAvailable,
        0 AS quantitySold,
        COALESCE(prp.minimum_order_qty, 0) AS minimumOrderQty,
        COALESCE((
          SELECT SUM(c.qty)
          FROM cart c
          WHERE c.preorder_round_id = prp.round_id
            AND c.prod_id = prp.prod_id
            AND c.item_type = 'preorder'
        ), 0) AS quantityReserved,
        prp.quantity_available AS quantityRemaining,
        prp.round_price AS roundPrice,
        prp.china_shipping_fee_thb AS chinaShippingFeeThb,
        p.preorder_enabled AS preorderEnabled,
        p.ready_to_ship_enabled AS readyToShipEnabled
      FROM preorder_round_products prp
      JOIN products p ON p.prod_id = prp.prod_id
      JOIN preorder_rounds r ON r.round_id = prp.round_id
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE prp.round_id = ?
      ORDER BY p.prod_id DESC
    `

    const [productRows] = await pool.query(productQuery, [roundId])

    // Get images for all products
    const productIds = productRows.map((row) => row.id)
    let imageUrlMap = new Map()

    if (productIds.length > 0) {
      const [imageRows] = await pool.query(
        `
        SELECT prod_id AS productId, image_url AS imageUrl
        FROM product_images
        WHERE prod_id IN (?)
        ORDER BY sort_order ASC, img_id ASC
      `,
        [productIds],
      )

      for (const row of imageRows) {
        const list = imageUrlMap.get(row.productId) || []
        list.push(row.imageUrl)
        imageUrlMap.set(row.productId, list)
      }
    }

    const products = productRows.map((row) => {
      const flavorPrices = parseFlavorPricesMap(row.flavorPrices)
      const basePrice = getLowestFlavorPrice(flavorPrices, 'ready', row.basePrice)
      const preorderPrice = getLowestFlavorPrice(
        flavorPrices,
        'preorder',
        Number(row.preorderPrice) > 0 ? row.preorderPrice : basePrice,
      )
      const storedRoundPrice = Number(row.roundPrice)

      return {
        id: row.id,
        name: row.name,
        sku: row.sku || '',
        categoryId: row.categoryId,
        categoryName: row.categoryName || '',
        stock: Number(row.stock) || 0,
        basePrice,
        preorderPrice,
        flavorPrices,
        quantityAvailable: Number(row.quantityAvailable) || 0,
        quantitySold: Number(row.quantitySold) || 0,
        minimumOrderQty: Number(row.minimumOrderQty) || 0,
        quantityReserved: Number(row.quantityReserved) || 0,
        quantityRemaining: Number(row.quantityRemaining) || 0,
        roundPrice:
          Number.isFinite(storedRoundPrice) && storedRoundPrice > 0
            ? storedRoundPrice
            : preorderPrice,
        chinaShippingFeeThb: Number(row.chinaShippingFeeThb) || 0,
        imageUrls: imageUrlMap.get(row.id) || [],
        preorderEnabled: Boolean(row.preorderEnabled),
        readyToShipEnabled: Boolean(row.readyToShipEnabled),
      }
    })

    res.json({
      ...round,
      products,
    })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Create new preorder round
app.post('/api/preorder-rounds', authenticateToken, requireAdmin, async (req, res) => {
  const { name, description, startDate, endDate, status } = req.body || {}

  if (!name || !startDate || !endDate) {
    res.status(400).json({ message: 'name, startDate, and endDate are required' })
    return
  }

  if (isImportFeeOnlyRoundName(name)) {
    res.status(400).json({ message: 'รอบตกหล่นจะแสดงเฉพาะหน้ากรอกค่านำเข้าเท่านั้น' })
    return
  }

  const statusValue =
    status && String(status).trim() ? String(status).trim().toLowerCase() : 'active'
  const normalizedStatus = resolvePreorderRoundStatus(statusValue, startDate, endDate, new Date())

  try {
    const [result] = await pool.query(
      `
      INSERT INTO preorder_rounds (round_name, round_description, start_date, end_date, status)
      VALUES (?, ?, ?, ?, ?)
    `,
      [
        String(name).trim(),
        description ? String(description).trim() : null,
        new Date(startDate),
        new Date(endDate),
        normalizedStatus,
      ],
    )

    const newRound = {
      id: result.insertId,
      name: String(name).trim(),
      description: description ? String(description).trim() : '',
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      status: normalizedStatus,
      products: [],
    }

    res.status(201).json(newRound)
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Update preorder round
app.put('/api/preorder-rounds/:id', authenticateToken, requireAdmin, async (req, res) => {
  const roundId = Number(req.params.id)
  const { name, description, startDate, endDate, status } = req.body || {}

  if (!name || !startDate || !endDate) {
    res.status(400).json({ message: 'name, startDate, and endDate are required' })
    return
  }

  if (isImportFeeOnlyRoundName(name)) {
    res.status(400).json({ message: 'รอบตกหล่นจะแสดงเฉพาะหน้ากรอกค่านำเข้าเท่านั้น' })
    return
  }

  const statusValue =
    status && String(status).trim() ? String(status).trim().toLowerCase() : 'active'
  const normalizedStatus = resolvePreorderRoundStatus(statusValue, startDate, endDate, new Date())

  try {
    const [existingRoundRows] = await pool.query(
      'SELECT status, start_date, end_date FROM preorder_rounds WHERE round_id = ? LIMIT 1',
      [roundId],
    )
    const previousStatus = String(existingRoundRows[0]?.status || '')
      .trim()
      .toLowerCase()
    const [result] = await pool.query(
      `
      UPDATE preorder_rounds
      SET
        round_name = ?,
        round_description = ?,
        start_date = ?,
        end_date = ?,
        status = ?
      WHERE round_id = ?
    `,
      [
        String(name).trim(),
        description ? String(description).trim() : null,
        new Date(startDate),
        new Date(endDate),
        normalizedStatus,
        roundId,
      ],
    )

    if (result.affectedRows === 0) {
      res.status(404).json({ message: 'Preorder round not found' })
      return
    }

    const [updatedRound] = await pool.query(
      `
      SELECT
        round_id AS id,
        round_name AS name,
        round_description AS description,
        start_date AS startDate,
        end_date AS endDate,
        status
      FROM preorder_rounds
      WHERE round_id = ?
    `,
      [roundId],
    )

    // ✅ Auto-create orders เมื่อรอบถูกปิด
    // สร้าง order แยกต่อ user จากสินค้า item_type = 'preorder' ของรอบนี้เท่านั้น
// ✅ Auto-create orders เมื่อรอบถูกปิด
    let autoOrderSummary = { created: 0, skipped: 0, errors: [] }

    // ลบการดักเงื่อนไข roundHasEnded ออก เพื่อให้ทำงานทันทีที่ถูกเปลี่ยนเป็น closed
    if (normalizedStatus === 'closed' && previousStatus !== 'closed') {
      const connection = await pool.getConnection()
      try {
        await connection.beginTransaction()
        autoOrderSummary = await createPreorderOrdersForClosedRound(connection, roundId)

        await connection.commit()
      } catch (autoErr) {
        await connection.rollback()
        console.error('[auto-order] rollback round_id=', roundId, autoErr.message)
      } finally {
        connection.release()
      }
    }

    res.json({ ...updatedRound[0], autoOrderSummary })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Delete preorder round
app.delete('/api/preorder-rounds/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const [result] = await pool.query('DELETE FROM preorder_rounds WHERE round_id = ?', [
      Number(req.params.id),
    ])

    if (result.affectedRows === 0) {
      res.status(404).json({ message: 'Preorder round not found' })
      return
    }

    res.status(204).send()
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Add product to preorder round
app.post('/api/preorder-rounds/:id/products', authenticateToken, requireAdmin, async (req, res) => {
  const roundId = Number(req.params.id)
  const { productIds, quantities, minimumOrderQtys, roundPrices, chinaShippingFeesThb } = req.body || {}

  if (!Array.isArray(productIds) || productIds.length === 0) {
    res.status(400).json({ message: 'productIds array is required' })
    return
  }

  try {
    const [roundRows] = await pool.query(
      'SELECT round_id FROM preorder_rounds WHERE round_id = ? LIMIT 1',
      [roundId],
    )

    if (roundRows.length === 0) {
      res.status(404).json({ message: 'Preorder round not found' })
      return
    }

    const resolvedRoundId = Number(roundRows[0].round_id)
    if (!Number.isFinite(resolvedRoundId) || resolvedRoundId <= 0) {
      res.status(400).json({ message: 'Invalid preorder round id' })
      return
    }

    const [productRows] = await pool.query(
      `SELECT prod_id AS prodId,
              base_price AS basePrice,
              preorder_price AS preorderPrice,
              flavor_prices AS flavorPrices
         FROM products
        WHERE prod_id IN (?)`,
      [productIds.map((pid) => Number(pid))],
    )

    const suggestedPriceMap = new Map(
      productRows.map((row) => {
        const flavorPrices = Object.values(parseFlavorPricesMap(row.flavorPrices))
          .map((entry) => Number(entry.preorderPrice))
          .filter((price) => Number.isFinite(price) && price > 0)
        const preorderPrice = Number(row.preorderPrice)
        const basePrice = Number(row.basePrice)
        const suggestedPrice =
          flavorPrices.length > 0
            ? Math.min(...flavorPrices)
            : Number.isFinite(preorderPrice) && preorderPrice > 0
              ? preorderPrice
              : Number.isFinite(basePrice) && basePrice > 0
                ? basePrice
                : 0

        return [String(row.prodId), suggestedPrice]
      }),
    )

    for (const [index, pid] of productIds.entries()) {
      const quantityValue =
        quantities && quantities[index] !== undefined ? Number(quantities[index]) : 0
      const minimumOrderQtyValue =
        minimumOrderQtys && minimumOrderQtys[index] !== undefined
          ? Number(minimumOrderQtys[index])
          : 0
      const requestedRoundPrice =
        roundPrices && roundPrices[index] !== undefined && roundPrices[index] !== null
          ? Number(roundPrices[index])
          : null
      const roundPriceValue =
        Number.isFinite(requestedRoundPrice) && requestedRoundPrice > 0
          ? requestedRoundPrice
          : (suggestedPriceMap.get(String(pid)) ?? 0)
      const chinaShippingFeeValue =
        chinaShippingFeesThb && chinaShippingFeesThb[index] !== undefined && chinaShippingFeesThb[index] !== null
          ? Number(chinaShippingFeesThb[index])
          : 0

      if (!Number.isFinite(chinaShippingFeeValue) || chinaShippingFeeValue < 0) {
        res.status(400).json({ message: 'chinaShippingFeeThb must be a non-negative number' })
        return
      }

      if (!Number.isInteger(minimumOrderQtyValue) || minimumOrderQtyValue < 0) {
        res.status(400).json({ message: 'minimumOrderQty must be a non-negative integer' })
        return
      }

      await pool.query(
        `
        INSERT INTO preorder_round_products
          (round_id, prod_id, quantity_available, minimum_order_qty, round_price, china_shipping_fee_thb)
        SELECT ?, ?, ?, ?, ?, ?
        FROM preorder_rounds
        WHERE round_id = ?
        ON DUPLICATE KEY UPDATE
          quantity_available = VALUES(quantity_available),
          minimum_order_qty = VALUES(minimum_order_qty),
          round_price = COALESCE(VALUES(round_price), round_price),
          china_shipping_fee_thb = VALUES(china_shipping_fee_thb)
      `,
        [
          resolvedRoundId,
          Number(pid),
          quantityValue,
          minimumOrderQtyValue,
          roundPriceValue,
          chinaShippingFeeValue,
          resolvedRoundId,
        ],
      )
    }

    await pool.query(`UPDATE products SET preorder_enabled = 1 WHERE prod_id IN (?)`, [
      productIds.map((pid) => Number(pid)),
    ])

    res.json({ message: 'Products added to round successfully' })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// Remove product from preorder round
app.delete(
  '/api/preorder-rounds/:id/products/:productId',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    try {
      const [result] = await pool.query(
        `
      DELETE FROM preorder_round_products
      WHERE round_id = ? AND prod_id = ?
    `,
        [Number(req.params.id), Number(req.params.productId)],
      )

      if (result.affectedRows === 0) {
        res.status(404).json({ message: 'Product not found in this round' })
        return
      }

      res.status(204).send()
    } catch (error) {
      sendServerError(res, error, 'message')
    }
  },
)

// Update product quantity and/or price in preorder round
app.put(
  '/api/preorder-rounds/:id/products/:productId',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const roundId = Number(req.params.id)
    const productId = Number(req.params.productId)
    const { quantity, minimumOrderQty, price, roundPrice, chinaShippingFeeThb } = req.body || {}
    const resolvedPrice = roundPrice !== undefined ? roundPrice : price

    if (
      quantity === undefined &&
      minimumOrderQty === undefined &&
      resolvedPrice === undefined &&
      chinaShippingFeeThb === undefined
    ) {
      res.status(400).json({ message: 'quantity, minimumOrderQty, price, or chinaShippingFeeThb must be provided' })
      return
    }

    if (quantity !== undefined && quantity !== null && Number(quantity) < 0) {
      res.status(400).json({ message: 'quantity must be null or a non-negative number' })
      return
    }

    if (
      minimumOrderQty !== undefined &&
      minimumOrderQty !== null &&
      (!Number.isInteger(Number(minimumOrderQty)) || Number(minimumOrderQty) < 0)
    ) {
      res.status(400).json({ message: 'minimumOrderQty must be null or a non-negative integer' })
      return
    }

    if (resolvedPrice !== undefined && resolvedPrice !== null && Number(resolvedPrice) < 0) {
      res.status(400).json({ message: 'price must be null or a non-negative number' })
      return
    }

    if (chinaShippingFeeThb !== undefined && chinaShippingFeeThb !== null && Number(chinaShippingFeeThb) < 0) {
      res.status(400).json({ message: 'chinaShippingFeeThb must be null or a non-negative number' })
      return
    }

    try {
      const updateFields = []
      const values = []

      if (quantity !== undefined) {
        updateFields.push('quantity_available = ?')
        values.push(quantity === null ? null : Number(quantity))
      }

      if (minimumOrderQty !== undefined) {
        updateFields.push('minimum_order_qty = ?')
        values.push(minimumOrderQty === null ? 0 : Number(minimumOrderQty))
      }

      if (resolvedPrice !== undefined) {
        updateFields.push('round_price = ?')
        values.push(resolvedPrice === null ? null : Number(resolvedPrice))
      }

      if (chinaShippingFeeThb !== undefined) {
        updateFields.push('china_shipping_fee_thb = ?')
        values.push(chinaShippingFeeThb === null ? 0 : Number(chinaShippingFeeThb))
      }

      const [result] = await pool.query(
        `
      UPDATE preorder_round_products
      SET ${updateFields.join(', ')}
      WHERE round_id = ? AND prod_id = ?
    `,
        [...values, roundId, productId],
      )

      if (result.affectedRows === 0) {
        res.status(404).json({ message: 'Product not found in this round' })
        return
      }

      res.json({ message: 'Product updated successfully' })
    } catch (error) {
      sendServerError(res, error, 'message')
    }
  },
)

// Get stock information for a preorder round
app.get(
  '/api/preorder-rounds/:id/stock-info',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const roundId = Number(req.params.id)

    try {
      const [stockInfo] = await pool.query(
        `
      SELECT
        prod_id,
        quantity_available,
        COALESCE(quantity_sold, 0) AS quantity_sold,
        (quantity_available - COALESCE(quantity_sold, 0)) AS quantity_remaining
      FROM preorder_round_products
      WHERE round_id = ?
      ORDER BY prod_id
    `,
        [roundId],
      )

      res.json(stockInfo)
    } catch (error) {
      sendServerError(res, error, 'message')
    }
  },
)

// ========== Preorder Import Fee Management ========== //

function getImportFeeDisplayStatus(row) {
  const orderedQty = Math.max(Number(row.ordered_qty ?? row.qty) || 0, 0)
  const receivedQty = Math.max(Number(row.received_qty) || 0, 0)
  const orderStatus = String(row.order_status || '').trim().toLowerCase()
  const arrivalStatus = String(row.arrival_status || '').trim().toLowerCase()

  // Import fee is a payment step for goods that have actually arrived.
  // A delayed order may still carry the old `Delayed` order status after the
  // stock arrives, so quantity completion must take precedence here.
  if (orderedQty > 0 && receivedQty >= orderedQty) return 'Arrived'
  if (arrivalStatus === 'delayed' || orderStatus === 'delayed') return 'Delayed'
  if (arrivalStatus === 'missing' || orderStatus === 'missing') return 'Missing'
  if (arrivalStatus === 'pending') return 'Pending'
  return 'Arrived'
}

// Delayed/missing items stay linked to the original preorder round. The
// import-fee page creates a virtual missing segment for the child order;
// no separate preorder round is created in the database.
// ตกหล่นครั้งที่ 1 = 'Missing' (คงชื่อเดิมไว้ให้เข้ากับข้อมูลที่ยืนยันไปแล้ว), ครั้งที่ 2 ขึ้นไป = 'Missing-2', 'Missing-3' ...
function getImportFeeSegment(row) {
  if (
    Number(row.split_parent_order_id || 0) > 0 &&
    String(row.split_kind || '').toLowerCase() !== 'refund'
  ) {
    const seq = Number(row.split_seq) || 1
    return seq <= 1 ? 'Missing' : `Missing-${seq}`
  }
  return 'Main'
}

function isMissingFeeSegment(segment) {
  return /^Missing(-\d+)?$/.test(String(segment || ''))
}

function getMissingSegmentSeq(segment) {
  const match = /^Missing-(\d+)$/.exec(String(segment || ''))
  return match ? Number(match[1]) : 1
}

function normalizeImportFeeMode(value) {
  return String(value || '').trim().toLowerCase() === 'separate' ? 'separate' : 'aggregate'
}

function parseImportFeeGroupConfig(value) {
  if (Array.isArray(value)) return value
  if (!value) return []
  try {
    const parsed = JSON.parse(String(value))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

// 1A. GET /api/admin/preorder-import-fee/rounds
app.get(
  '/api/admin/preorder-import-fee/rounds',
  authenticateToken,
  requireAdmin,
  async (_req, res) => {
    try {
      // Keep an explicit save marker so a legitimately saved fee of 0.00 is
      // still distinguishable from a round that has never been saved.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS preorder_import_fee_saves (
          round_id INT NOT NULL,
          fee_segment VARCHAR(20) NOT NULL,
          saved_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (round_id, fee_segment)
        ) ENGINE=InnoDB
      `)
      const [savedFeeRows] = await pool.query(
        'SELECT round_id, fee_segment FROM preorder_import_fee_saves',
      )
      const savedFeeKeys = new Set(
        savedFeeRows.map((row) => `${row.round_id}|${row.fee_segment || 'Main'}`),
      )
      const [legacyConfirmationRows] = await pool.query(
        `SELECT round_id, fee_segment
         FROM preorder_import_fee_confirmations
         WHERE confirmation_source = 'legacy_unconfirmed'`,
      )
      const legacyConfirmationKeys = new Set(
        legacyConfirmationRows.map((row) => `${row.round_id}|${row.fee_segment || 'Main'}`),
      )
      const [settingRows] = await pool.query(
        `SELECT round_id, prod_id, fee_segment, mode, group_config
         FROM preorder_import_fee_settings`,
      )
      const settingsByProduct = new Map(
        settingRows.map((row) => [
          `${row.round_id}|${row.prod_id}|${row.fee_segment || 'Main'}`,
          {
            mode: normalizeImportFeeMode(row.mode),
            groups: parseImportFeeGroupConfig(row.group_config),
          },
        ]),
      )

      const [rows] = await pool.query(`
      SELECT
        pr.round_id,
        pr.round_name,
        pr.status AS round_status,
        pr.start_date,
        pr.end_date,
        od.prod_id,
        p.prod_name AS product_name,
        p.flavors AS product_flavors,
        od.flavor,
        NULLIF(TRIM(od.pack_size), '') AS pack_size,
        CASE
          WHEN COALESCE(od.received_qty, 0) >= od.qty
            THEN 'Arrived'
          WHEN LOWER(COALESCE(od.arrival_status, 'Pending')) = 'delayed'
            OR LOWER(COALESCE(o.status, '')) = 'delayed'
            THEN 'Delayed'
          WHEN LOWER(COALESCE(od.arrival_status, 'Pending')) = 'missing'
            OR LOWER(COALESCE(o.status, '')) = 'missing'
            THEN 'Missing'
          WHEN LOWER(COALESCE(od.arrival_status, 'Pending')) = 'pending'
            THEN 'Pending'
          ELSE 'Arrived'
        END AS arrival_status,
        o.status AS order_status,
        SUM(od.qty) AS total_sold_qty,
        SUM(COALESCE(od.received_qty, 0)) AS total_received_qty,
        MIN(od.Price) AS unit_price,
        COALESCE(SUM(od.Import_fee), 0) AS import_fee,
        CASE
          WHEN COALESCE(o.split_parent_order_id, 0) > 0 AND COALESCE(o.split_kind, '') <> 'refund'
            THEN CASE WHEN COALESCE(o.split_seq, 1) <= 1 THEN 'Missing' ELSE CONCAT('Missing-', o.split_seq) END
          ELSE 'Main'
        END AS fee_segment,
        COALESCE(
          (
            SELECT pi.image_url
            FROM product_images pi
            WHERE pi.prod_id = od.prod_id
            ORDER BY
              CASE
                WHEN pi.flavor = od.flavor THEN 1
                WHEN pi.flavor IS NULL OR pi.flavor = '' THEN 2
                ELSE 3
              END ASC,
              pi.sort_order ASC, pi.img_id ASC
            LIMIT 1
          ),
          p.image_url,
          ''
        ) AS image_url
      FROM preorder_rounds pr
      JOIN order_details od ON od.preorder_round_id = pr.round_id
      JOIN orders o ON o.order_id = od.order_id
      LEFT JOIN products p ON p.prod_id = od.prod_id
      WHERE LOWER(o.Order_type) = 'preorder'
        AND LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'invalid slip', 'invalid_slip', 'invalid import slip')
        AND NOT (COALESCE(o.split_parent_order_id, 0) > 0 AND COALESCE(o.split_kind, '') = 'refund')
        AND od.qty > 0
      GROUP BY
        pr.round_id,
        pr.round_name,
        pr.status,
        pr.start_date,
        pr.end_date,
        od.prod_id,
        p.prod_name,
        p.flavors,
        p.image_url,
        od.flavor,
        NULLIF(TRIM(od.pack_size), ''),
        CASE
          WHEN COALESCE(od.received_qty, 0) >= od.qty
            THEN 'Arrived'
          WHEN LOWER(COALESCE(od.arrival_status, 'Pending')) = 'delayed'
            OR LOWER(COALESCE(o.status, '')) = 'delayed'
            THEN 'Delayed'
          WHEN LOWER(COALESCE(od.arrival_status, 'Pending')) = 'missing'
            OR LOWER(COALESCE(o.status, '')) = 'missing'
            THEN 'Missing'
          WHEN LOWER(COALESCE(od.arrival_status, 'Pending')) = 'pending'
            THEN 'Pending'
          ELSE 'Arrived'
        END,
        o.status,
        CASE
          WHEN COALESCE(o.split_parent_order_id, 0) > 0 AND COALESCE(o.split_kind, '') <> 'refund'
            THEN CASE WHEN COALESCE(o.split_seq, 1) <= 1 THEN 'Missing' ELSE CONCAT('Missing-', o.split_seq) END
          ELSE 'Main'
        END
      ORDER BY pr.round_id DESC, od.prod_id ASC, NULLIF(TRIM(od.pack_size), '') ASC, od.flavor ASC
    `)

      // Count unique customers after resolving the same pack-size key used by
      // the fee allocator. This keeps two flavors of one pack size together
      // without double-counting a customer who ordered both flavors.
      const [customerCountRows] = await pool.query(`
        SELECT
          od.preorder_round_id AS round_id,
          od.prod_id,
          od.flavor,
          NULLIF(TRIM(od.pack_size), '') AS pack_size,
          p.flavors AS product_flavors,
          o.user_id,
          od.qty,
          od.received_qty,
          od.arrival_status,
          o.status AS order_status,
          COALESCE(o.split_parent_order_id, 0) AS split_parent_order_id,
          COALESCE(o.split_kind, '') AS split_kind,
          COALESCE(o.split_seq, 1) AS split_seq
        FROM order_details od
        JOIN orders o ON o.order_id = od.order_id
        LEFT JOIN products p ON p.prod_id = od.prod_id
        WHERE od.item_type = 'preorder'
          AND od.qty > 0
          AND COALESCE(od.received_qty, 0) >= od.qty
          AND LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'invalid slip', 'invalid_slip', 'invalid import slip')
          AND NOT (COALESCE(o.split_parent_order_id, 0) > 0 AND COALESCE(o.split_kind, '') = 'refund')
      `)
      const customerIdsByPack = new Map()
      for (const row of customerCountRows) {
        const resolvedPackSize = resolvePackSize(row.pack_size, row.product_flavors, row.flavor)
        const status = getImportFeeDisplayStatus(row)
        const feeSegment = getImportFeeSegment(row)
        const key = `${row.round_id}|${row.prod_id}|${normalizeImportFeePackSize(resolvedPackSize.value)}|${status}|${feeSegment}`.toLowerCase()
        if (!customerIdsByPack.has(key)) customerIdsByPack.set(key, new Set())
        customerIdsByPack.get(key).add(String(row.user_id ?? row.order_id))
      }

      // Split one preorder round into the main and delayed/missing import-fee rounds.
      const roundMap = new Map()
      for (const row of rows) {
        const arrivalStatus = row.arrival_status || 'Pending'
        const feeSegment = row.fee_segment || 'Main'
        const roundKey = `${row.round_id}|${feeSegment}`
        if (!roundMap.has(roundKey)) {
          roundMap.set(roundKey, {
            round_id: row.round_id,
            round_key: roundKey,
            round_name:
              isMissingFeeSegment(feeSegment)
                ? getMissingSegmentSeq(feeSegment) > 1
                  ? `${row.round_name} (ตกหล่น ครั้งที่ ${getMissingSegmentSeq(feeSegment)})`
                  : `${row.round_name} (ตกหล่น)`
                : arrivalStatus === 'Arrived'
                  ? row.round_name
                  : `${row.round_name} (${arrivalStatus})`,
            round_status: row.round_status,
            start_date: row.start_date,
            end_date: row.end_date,
            arrival_status: arrivalStatus,
            fee_segment: feeSegment,
            split_seq: isMissingFeeSegment(feeSegment) ? getMissingSegmentSeq(feeSegment) : 0,
            has_saved_import_fee: savedFeeKeys.has(roundKey),
            requires_admin_confirmation: legacyConfirmationKeys.has(roundKey),
            products: [],
          })
        }
        const round = roundMap.get(roundKey)
        if (legacyConfirmationKeys.has(roundKey)) round.requires_admin_confirmation = true
        if (Number(row.import_fee) > 0) round.has_saved_import_fee = true
        const resolvedPackSize = resolvePackSize(row.pack_size, row.product_flavors, row.flavor)
        const customerKey = `${row.round_id}|${row.prod_id}|${normalizeImportFeePackSize(resolvedPackSize.value)}|${arrivalStatus}|${feeSegment}`.toLowerCase()
        const optionKey = buildImportFeeOptionKey(
          row.prod_id,
          row.flavor,
          resolvedPackSize.value,
          feeSegment,
        )
        const setting = settingsByProduct.get(`${row.round_id}|${row.prod_id}|${feeSegment}`)
        round.products.push({
          key: optionKey,
          option_key: optionKey,
          prod_id: row.prod_id,
          product_name: row.product_name,
          flavor: row.flavor,
          pack_size: resolvedPackSize.value || null,
          pack_size_source: resolvedPackSize.source,
          arrival_status: row.arrival_status || 'Pending',
          order_status: row.order_status || '',
          total_sold_qty: Number(row.total_sold_qty) || 0,
          total_received_qty: Number(row.total_received_qty) || 0,
          unit_price: Number(row.unit_price) || 0,
          current_import_fee: Number(row.import_fee) || 0,
          customer_count: customerIdsByPack.get(customerKey)?.size || 0,
          import_fee_mode: setting?.mode || 'aggregate',
          import_fee_groups: setting?.groups || [],
          image_url: row.image_url || '',
          fee_segment: feeSegment,
        })
      }
      // เรียง: รอบใหม่ก่อน, ในรอบเดียวกัน รอบหลัก → ตกหล่น → ตกหล่นครั้งที่ 2 → ...
      const segmentOrder = (round) => (isMissingFeeSegment(round.fee_segment) ? round.split_seq : 0)
      res.json(
        Array.from(roundMap.values()).sort(
          (a, b) => Number(b.round_id) - Number(a.round_id) || segmentOrder(a) - segmentOrder(b),
        ),
      )
    } catch (error) {
      sendServerError(res, error, 'message')
    }
  },
)

// ─────────────────────────────────────────────
// ร่างค่านำเข้า: กรอกเก็บไว้ได้หลายครั้ง (ยังไม่กระจายยอด/ไม่ยืนยัน) แล้วค่อยกดส่งเมื่อกรอกครบ
// GET/PUT/DELETE /api/admin/preorder-import-fee/:roundId/draft?fee_segment=Main
// ─────────────────────────────────────────────
async function ensureImportFeeDraftTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS preorder_import_fee_drafts (
      round_id INT NOT NULL,
      fee_segment VARCHAR(20) NOT NULL,
      draft_json LONGTEXT NOT NULL,
      updated_by INT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (round_id, fee_segment)
    ) ENGINE=InnoDB
  `)
}

function readDraftParams(req) {
  const roundId = Number(req.params.roundId)
  const feeSegment = String(req.query?.fee_segment || req.body?.fee_segment || 'Main').trim()
  const validSegment = feeSegment === 'Main' || isMissingFeeSegment(feeSegment)
  return { roundId, feeSegment, valid: Number.isInteger(roundId) && roundId > 0 && validSegment }
}

app.get('/api/admin/preorder-import-fee/:roundId/draft', authenticateToken, requireAdmin, async (req, res) => {
  const { roundId, feeSegment, valid } = readDraftParams(req)
  if (!valid) return res.status(400).json({ success: false, message: 'round_id / fee_segment ไม่ถูกต้อง' })
  try {
    await ensureImportFeeDraftTable(pool)
    const [rows] = await pool.query(
      `SELECT d.draft_json, d.updated_at, d.updated_by, a.username AS updated_by_name
       FROM preorder_import_fee_drafts d
       LEFT JOIN accounts a ON a.user_id = d.updated_by
       WHERE d.round_id = ? AND d.fee_segment = ?
       LIMIT 1`,
      [roundId, feeSegment],
    )
    if (rows.length === 0) return res.json({ success: true, draft: null })
    let draft = null
    try { draft = JSON.parse(rows[0].draft_json) } catch { draft = null }
    res.json({
      success: true,
      draft,
      updated_at: rows[0].updated_at,
      updated_by_name: rows[0].updated_by_name || null,
    })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.put('/api/admin/preorder-import-fee/:roundId/draft', authenticateToken, requireAdmin, async (req, res) => {
  const { roundId, feeSegment, valid } = readDraftParams(req)
  if (!valid) return res.status(400).json({ success: false, message: 'round_id / fee_segment ไม่ถูกต้อง' })
  const draft = req.body?.draft
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    return res.status(400).json({ success: false, message: 'draft is required' })
  }
  const draftJson = JSON.stringify(draft)
  if (draftJson.length > 1_000_000) {
    return res.status(413).json({ success: false, message: 'ร่างมีขนาดใหญ่เกินไป' })
  }
  try {
    await ensureImportFeeDraftTable(pool)
    await pool.query(
      `INSERT INTO preorder_import_fee_drafts (round_id, fee_segment, draft_json, updated_by, updated_at)
       VALUES (?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE draft_json = VALUES(draft_json), updated_by = VALUES(updated_by), updated_at = NOW()`,
      [roundId, feeSegment, draftJson, req.user?.id || null],
    )
    res.json({ success: true, message: 'บันทึกร่างเรียบร้อย', updated_at: new Date().toISOString() })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

app.delete('/api/admin/preorder-import-fee/:roundId/draft', authenticateToken, requireAdmin, async (req, res) => {
  const { roundId, feeSegment, valid } = readDraftParams(req)
  if (!valid) return res.status(400).json({ success: false, message: 'round_id / fee_segment ไม่ถูกต้อง' })
  try {
    await ensureImportFeeDraftTable(pool)
    await pool.query('DELETE FROM preorder_import_fee_drafts WHERE round_id = ? AND fee_segment = ?', [
      roundId,
      feeSegment,
    ])
    res.json({ success: true })
  } catch (error) {
    sendServerError(res, error, 'message')
  }
})

// 1B. PUT /api/admin/preorder-import-fee/:roundId
app.put(
  '/api/admin/preorder-import-fee/:roundId',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const roundId = Number(req.params.roundId)
    const { fees } = req.body || {}
    const requestedMode = normalizeImportFeeMode(req.body?.mode)
    const requestedModeConfigs = Array.isArray(req.body?.mode_configs)
      ? req.body.mode_configs
      : []
    const defaultMode = requestedModeConfigs.length === 0 && Array.isArray(fees) && fees.some((item) => item?.pack_size && !item?.mode && !item?.group_id)
      ? 'separate'
      : requestedMode
    const requestedSegment = String(req.body?.segment || '').trim()
    const requestedFeeSegment = String(req.body?.fee_segment || 'Main').trim()
    if (requestedSegment && !['Arrived', 'Pending', 'Delayed'].includes(requestedSegment)) {
      return res.status(400).json({
        success: false,
        message: 'ยังไม่สามารถกรอกค่านำเข้าได้จนกว่าสินค้าจะรับเข้าครบ',
      })
    }
    // A fee confirmation may intentionally close a partially received scope.
    // Only an explicit Arrived filter limits allocation rows; Pending/Delayed
    // are still allowed to trigger the one-time missing check.
    const segment = requestedSegment === 'Arrived' ? 'Arrived' : null
    const feeSegment =
      requestedFeeSegment === 'Main' || isMissingFeeSegment(requestedFeeSegment)
        ? requestedFeeSegment
        : 'Main'
    if (!Array.isArray(fees) || fees.length === 0) {
      return res.status(400).json({ success: false, message: 'fees array is required' })
    }

    const connection = await pool.getConnection()
    try {
      await connection.query(`
        CREATE TABLE IF NOT EXISTS preorder_import_fee_saves (
          round_id INT NOT NULL,
          fee_segment VARCHAR(20) NOT NULL,
          saved_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (round_id, fee_segment)
        ) ENGINE=InnoDB
      `)
      await ensureImportFeeDraftTable(connection)
      await connection.beginTransaction()

      // Update import fee values by the admin-selected allocation mode. Flavor
      // remains a display-only breakdown and is never an allocation boundary.
      // ดึง order_details ที่เป็น preorder ของรอบนี้
      const [detailRows] = await connection.query(
        `SELECT od.detail_id, od.order_id, od.prod_id, od.flavor, od.pack_size, od.qty,
          COALESCE(od.received_qty, 0) AS received_qty,
          COALESCE(od.arrival_status, 'Pending') AS arrival_status,
          COALESCE(od.Import_fee, 0) AS current_import_fee,
          o.status AS order_status,
          COALESCE(o.split_parent_order_id, 0) AS split_parent_order_id,
          COALESCE(o.split_kind, '') AS split_kind,
          COALESCE(o.split_seq, 1) AS split_seq,
          p.flavors AS product_flavors
         FROM order_details od
         JOIN orders o ON o.order_id = od.order_id
         LEFT JOIN products p ON p.prod_id = od.prod_id
         WHERE od.preorder_round_id = ?
           AND od.item_type = 'preorder'
           AND LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'invalid slip', 'invalid_slip', 'invalid import slip')
           AND NOT (COALESCE(o.split_parent_order_id, 0) > 0 AND COALESCE(o.split_kind, '') = 'refund')
           AND od.qty > 0`,
        [roundId],
      )
      for (const row of detailRows) {
        const resolvedPackSize = resolvePackSize(row.pack_size, row.product_flavors, row.flavor)
        row.pack_size = resolvedPackSize.value || null
        row.pack_size_source = resolvedPackSize.source
        row.fee_segment = getImportFeeSegment(row)
        row.import_fee_status = getImportFeeDisplayStatus(row)
        row.option_key = buildImportFeeOptionKey(
          row.prod_id,
          row.flavor,
          row.pack_size,
          row.fee_segment,
        )
      }

      const modeByProduct = new Map()
      const groupIdByOptionKey = new Map()
      if (requestedModeConfigs.length === 0 && defaultMode === 'separate') {
        for (const row of detailRows) {
          if (row.fee_segment !== feeSegment) continue
          modeByProduct.set(`${row.prod_id}|${feeSegment}`, 'separate')
          groupIdByOptionKey.set(
            `${row.prod_id}|${feeSegment}|${row.option_key}`,
            normalizeImportFeePackSize(row.pack_size),
          )
        }
      }
      const normalizedModeConfigs = []
      const raiseInputError = (message) => {
        const error = new Error(message)
        error.expose = true
        error.status = 400
        throw error
      }
      for (const rawConfig of requestedModeConfigs) {
        const prodId = Number(rawConfig?.prod_id)
        if (!Number.isInteger(prodId) || prodId <= 0) continue
        const configSegment = String(rawConfig?.fee_segment || feeSegment).trim()
        if (configSegment !== feeSegment) continue
        const mode = normalizeImportFeeMode(rawConfig?.mode || defaultMode)
        const rawGroups = Array.isArray(rawConfig?.groups) ? rawConfig.groups : []
        const groups = []
        const seenGroupIds = new Set()
        const seenOptionKeys = new Set()
        rawGroups.forEach((rawGroup, index) => {
          const groupId = String(rawGroup?.group_id || rawGroup?.id || `group-${index + 1}`).trim()
          const label = String(rawGroup?.label || rawGroup?.name || `กลุ่ม ${index + 1}`).trim()
          const optionKeys = [
            ...new Set(
              (Array.isArray(rawGroup?.option_keys) ? rawGroup.option_keys : [])
                .map((value) => String(value || '').trim())
                .filter(Boolean),
            ),
          ]
          if (seenGroupIds.has(groupId)) raiseInputError(`พบรหัสกลุ่มค่านำเข้าซ้ำในสินค้า ${prodId}`)
          if (!label) raiseInputError(`กรุณาระบุชื่อกลุ่มค่านำเข้าของสินค้า ${prodId}`)
          seenGroupIds.add(groupId)
          groups.push({ group_id: groupId, label, option_keys: optionKeys })
          for (const optionKey of optionKeys) {
            if (seenOptionKeys.has(optionKey)) {
              raiseInputError(`ตัวเลือกสินค้าถูกจัดอยู่มากกว่าหนึ่งกลุ่มในสินค้า ${prodId}`)
            }
            seenOptionKeys.add(optionKey)
            groupIdByOptionKey.set(`${prodId}|${feeSegment}|${optionKey}`, groupId)
          }
        })
        modeByProduct.set(`${prodId}|${feeSegment}`, mode)
        normalizedModeConfigs.push({ prod_id: prodId, fee_segment: feeSegment, mode, groups })
      }

      const eligibleSegmentRows = detailRows.filter((row) => {
        const status = getImportFeeDisplayStatus(row)
        return (
          getImportFeeSegment(row) === feeSegment &&
          (!segment || status === segment) &&
          (Number(row.received_qty) || 0) >= (Number(row.qty) || 0)
        )
      })
      const allSegmentRows = detailRows.filter(
        (row) => getImportFeeSegment(row) === feeSegment && (Number(row.qty) || 0) > 0,
      )
      for (const config of normalizedModeConfigs) {
        if (config.mode !== 'separate') continue
        const knownOptionKeys = new Set(
          allSegmentRows
            .filter((row) => Number(row.prod_id) === config.prod_id)
            .map((row) => row.option_key),
        )
        const unknownOptionKey = config.groups
          .flatMap((group) => group.option_keys)
          .find((optionKey) => !knownOptionKeys.has(optionKey))
        if (unknownOptionKey) raiseInputError(`พบตัวเลือกที่ไม่อยู่ในสินค้า ${config.prod_id} กรุณาโหลดข้อมูลใหม่ก่อนบันทึก`)
      }
      const productsInRound = new Set(allSegmentRows.map((row) => Number(row.prod_id)))
      for (const prodId of productsInRound) {
        const productMode = modeByProduct.get(`${prodId}|${feeSegment}`) || defaultMode
        if (productMode !== 'separate') continue
        const productRows = allSegmentRows.filter((row) => Number(row.prod_id) === prodId)
        const assignedOptionKeys = new Set(
          productRows
            .map((row) => groupIdByOptionKey.get(`${prodId}|${feeSegment}|${row.option_key}`))
            .filter(Boolean),
        )
        const unassigned = productRows.find(
          (row) => !groupIdByOptionKey.has(`${prodId}|${feeSegment}|${row.option_key}`),
        )
        if (unassigned) {
          raiseInputError(`สินค้า ${prodId} มีตัวเลือกที่ยังไม่ได้จัดเข้ากลุ่มค่านำเข้า`)
        }
        if (assignedOptionKeys.size === 0) {
          raiseInputError(`สินค้า ${prodId} ยังไม่มีกลุ่มค่านำเข้า`)
        }
      }

      const feeByAllocationKey = new Map()
      for (const item of fees) {
        const prodId = Number(item.prod_id)
        const itemConfig = modeByProduct.get(`${prodId}|${feeSegment}`)
        const mode = normalizeImportFeeMode(item.mode || itemConfig || defaultMode)
        const status = String(item.arrival_status || 'Arrived').trim().toLowerCase()
        const itemSegment = String(item.fee_segment || feeSegment).trim().toLowerCase()
        const groupId = String(item.group_id || item.group_key || item.pack_size || '__unspecified__').trim()
        const allocationKey = mode === 'aggregate'
          ? `${prodId}|aggregate|${status}|${itemSegment}`.toLowerCase()
          : `${prodId}|${groupId}|${status}|${itemSegment}`.toLowerCase()
        const feeValue = Math.max(Number(item.import_fee) || 0, 0)
        feeByAllocationKey.set(allocationKey, Number.isNaN(feeValue) ? 0 : feeValue)
      }
      const affectedOrderIds = new Set(eligibleSegmentRows.map((row) => Number(row.order_id)))
      const orderTotals = {}
      for (const row of detailRows) {
        if (!affectedOrderIds.has(Number(row.order_id))) continue
        orderTotals[row.order_id] =
          (orderTotals[row.order_id] || 0) + Number(row.current_import_fee || 0)
      }
      const rowsByKey = new Map()
      for (const row of detailRows) {
        const status = getImportFeeDisplayStatus(row)
        if (getImportFeeSegment(row) !== feeSegment) continue
        if (segment && status !== segment) continue
        if ((Number(row.received_qty) || 0) < (Number(row.qty) || 0)) continue
        const productMode = modeByProduct.get(`${row.prod_id}|${feeSegment}`) || defaultMode
        const groupId = groupIdByOptionKey.get(`${row.prod_id}|${feeSegment}|${row.option_key}`)
        const key = productMode === 'aggregate'
          ? `${row.prod_id}|aggregate|${String(status).toLowerCase()}|${feeSegment}`.toLowerCase()
          : `${row.prod_id}|${groupId || '__unassigned__'}|${String(status).toLowerCase()}|${feeSegment}`.toLowerCase()
        if (!rowsByKey.has(key)) rowsByKey.set(key, [])
        rowsByKey.get(key).push(row)
      }

      for (const key of rowsByKey.keys()) {
        if (!feeByAllocationKey.has(key)) raiseInputError('พบกลุ่มค่านำเข้าที่ไม่ได้ระบุยอด กรุณาตรวจสอบก่อนบันทึก')
      }

      for (const [key, rows] of rowsByKey.entries()) {
        const importFeeTotalForKey = feeByAllocationKey.get(key) || 0
        const allocations = allocateImportFeeCents(importFeeTotalForKey, rows)

        for (const row of rows) {
          orderTotals[row.order_id] =
            (orderTotals[row.order_id] || 0) - Number(row.current_import_fee || 0)

          const detailImportFee = (allocations.get(row.detail_id) || 0) / 100

          await connection.query('UPDATE order_details SET Import_fee = ? WHERE detail_id = ?', [
            detailImportFee,
            row.detail_id,
          ])

          orderTotals[row.order_id] = (orderTotals[row.order_id] || 0) + detailImportFee
        }
      }

      // Confirmation is tracked per product scope.  Only the first save for
      // that scope changes incomplete lines to Missing; later saves are fee
      // edits and never revisit arrival state.
      const confirmedProductIdsInRequest = new Set(
        [
          ...Array.from(rowsByKey.values()).flat().map((row) => Number(row.prod_id)),
          ...fees
            .filter((item) => String(item?.fee_segment || feeSegment).trim() === feeSegment)
            .map((item) => Number(item?.prod_id)),
        ]
          .filter(Boolean),
      )
      const [existingConfirmationRows] = await connection.query(
        `SELECT prod_id
         FROM preorder_import_fee_confirmations
         WHERE round_id = ? AND fee_segment = ?
           AND confirmation_source = 'admin'
         FOR UPDATE`,
        [roundId, feeSegment],
      )
      const existingConfirmedProductIds = new Set(
        existingConfirmationRows.map((row) => Number(row.prod_id)),
      )
      const firstConfirmedProductIds = new Set(
        Array.from(confirmedProductIdsInRequest).filter(
          (prodId) => !existingConfirmedProductIds.has(prodId),
        ),
      )

      for (const prodId of confirmedProductIdsInRequest) {
        await connection.query(
          `INSERT INTO preorder_import_fee_confirmations
             (round_id, prod_id, fee_segment, first_confirmed_at, first_confirmed_by,
              missing_checked_at, confirmation_source)
           VALUES (?, ?, ?, NOW(), ?, ?, 'admin')
           ON DUPLICATE KEY UPDATE
             first_confirmed_at = IF(confirmation_source = 'legacy_unconfirmed', NOW(), first_confirmed_at),
             first_confirmed_by = IF(confirmation_source = 'legacy_unconfirmed', VALUES(first_confirmed_by), first_confirmed_by),
             missing_checked_at = IF(confirmation_source = 'legacy_unconfirmed', VALUES(missing_checked_at), missing_checked_at),
             confirmation_source = 'admin',
             updated_at = NOW()`,
          [
            roundId,
            prodId,
            feeSegment,
            req.user?.id || null,
            firstConfirmedProductIds.has(prodId) && feeSegment === 'Main' ? new Date() : null,
          ],
        )
      }

      const missingOrderIds = new Set()
      if (feeSegment === 'Main' && firstConfirmedProductIds.size > 0) {
        for (const prodId of firstConfirmedProductIds) {
          const [missingRows] = await connection.query(
            `SELECT od.detail_id, od.order_id
             FROM order_details od
             JOIN orders o ON o.order_id = od.order_id
             WHERE od.preorder_round_id = ?
               AND od.prod_id = ?
               AND od.item_type = 'preorder'
               AND od.qty > COALESCE(od.received_qty, 0)
               AND COALESCE(o.split_parent_order_id, 0) = 0
             FOR UPDATE`,
            [roundId, prodId],
          )
          for (const row of missingRows) {
            missingOrderIds.add(Number(row.order_id))
            await connection.query(
              `UPDATE order_details
               SET arrival_status = 'Missing', refund_status = 'pending'
               WHERE detail_id = ?`,
              [row.detail_id],
            )
          }
          await connection.query(
            `UPDATE preorder_import_fee_confirmations
             SET missing_checked_at = NOW()
             WHERE round_id = ? AND prod_id = ? AND fee_segment = 'Main'`,
            [roundId, prodId],
          )
        }
      }

      // Apply the existing order-total model only at first missing detection.
      // A fee edit below never changes order status, received quantity or
      // shortage state.
      for (const orderId of missingOrderIds) {
        const [orderDetailRows] = await connection.query(
          `SELECT od.qty AS ordered_qty, COALESCE(od.received_qty, 0) AS received_qty,
                  COALESCE(od.arrival_status, 'Pending') AS arrival_status,
                  od.Price AS unit_price,
                  o.shipping_fee, LOWER(o.Order_type) AS order_type
           FROM order_details od
           JOIN orders o ON o.order_id = od.order_id
           WHERE od.order_id = ?`,
          [orderId],
        )
        const orderedAmount = orderDetailRows.reduce(
          (sum, row) => sum + (Number(row.ordered_qty) || 0) * (Number(row.unit_price) || 0),
          0,
        )
        const missingAmount = orderDetailRows.reduce((sum, row) => {
          if (String(row.arrival_status || '').toLowerCase() !== 'missing') return sum
          return sum + Math.max(
            (Number(row.ordered_qty) || 0) - (Number(row.received_qty) || 0),
            0,
          ) * (Number(row.unit_price) || 0)
        }, 0)
        const firstOrderRow = orderDetailRows[0]
        await connection.query(
          `UPDATE orders
           SET total_amount = ?
           WHERE order_id = ?`,
          [
            Math.max(
              orderedAmount - missingAmount +
                (String(firstOrderRow?.order_type || '') === 'ready'
                  ? Number(firstOrderRow?.shipping_fee) || 0
                  : 0),
              0,
            ),
            orderId,
          ],
        )
      }

      const settingsToSave = new Map(
        normalizedModeConfigs.map((config) => [
          `${config.prod_id}|${config.fee_segment}`,
          config,
        ]),
      )
      for (const item of fees) {
        const prodId = Number(item.prod_id)
        const key = `${prodId}|${feeSegment}`
        if (!settingsToSave.has(key)) {
          settingsToSave.set(key, {
            prod_id: prodId,
            fee_segment: feeSegment,
            mode: normalizeImportFeeMode(item.mode || defaultMode),
            groups: [],
          })
        }
      }
      for (const setting of settingsToSave.values()) {
        await connection.query(
          `INSERT INTO preorder_import_fee_settings
             (round_id, prod_id, fee_segment, mode, group_config)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             mode = VALUES(mode),
             group_config = VALUES(group_config),
             updated_at = NOW()`,
          [roundId, setting.prod_id, feeSegment, setting.mode, JSON.stringify(setting.groups || [])],
        )
      }

      // Never silently rewrite a customer-facing amount after the import-fee
      // payment has already been approved. Re-saving the exact same amount is
      // still idempotent and remains allowed.
      const affectedOrderIdList = Object.keys(orderTotals).map(Number).filter(Boolean)
      if (affectedOrderIdList.length > 0) {
        const placeholders = affectedOrderIdList.map(() => '?').join(',')
        const [protectedOrders] = await connection.query(
          `SELECT o.order_id, COALESCE(o.import_fee_total, 0) AS import_fee_total,
                  EXISTS (
                    SELECT 1 FROM payment p
                    WHERE p.order_id = o.order_id
                      AND p.type IN ('Import_Fee', 'import_fee')
                      AND p.status = 'Approved'
                  ) AS has_approved_import_payment
           FROM orders o
           WHERE o.order_id IN (${placeholders})`,
          affectedOrderIdList,
        )
        const changedPaidOrder = protectedOrders.find(
          (row) =>
            Number(row.has_approved_import_payment) === 1 &&
            Math.round((Number(row.import_fee_total) || 0) * 100) !==
              Math.round((Number(orderTotals[row.order_id]) || 0) * 100),
        )
        if (changedPaidOrder) {
          await connection.rollback()
          return res.status(409).json({
            success: false,
            message: `ออเดอร์ ${changedPaidOrder.order_id} ชำระค่านำเข้าแล้ว จึงไม่อนุญาตให้แก้ยอดย้อนหลัง`,
          })
        }
      }

      // Keep the legacy round-level fee column equal to all status segments combined.
      const [roundProductFees] = await connection.query(
        `SELECT prod_id,
                COALESCE(SUM(Import_fee), 0) AS import_fee
         FROM order_details
         WHERE preorder_round_id = ? AND item_type = 'preorder'
         GROUP BY prod_id`,
        [roundId],
      )
      for (const row of roundProductFees) {
        await connection.query(
          `UPDATE preorder_round_products
           SET import_fee_per_products = ?
           WHERE round_id = ? AND prod_id = ?`,
          [Number(row.import_fee) || 0, roundId, row.prod_id],
        )
      }

      let updatedOrders = 0
      const orderIds = new Set()
      for (const [orderId, amount] of Object.entries(orderTotals)) {
        await connection.query(`UPDATE orders SET import_fee_total = ? WHERE order_id = ?`, [
          Math.round(amount * 100) / 100,
          Number(orderId),
        ])
        if (Number(amount) > 0) orderIds.add(Number(orderId))
        if (Number(amount) > 0) updatedOrders++
      }

      // รีเซ็ตออเดอร์ที่ไม่มีสินค้าที่รับครบ เพื่อไม่ให้ค่านำเข้ารอบเก่าค้างอยู่
      for (const orderId of affectedOrderIds) {
        if (!Object.prototype.hasOwnProperty.call(orderTotals, orderId)) {
          await connection.query(`UPDATE orders SET import_fee_total = 0 WHERE order_id = ?`, [orderId])
        }
      }

      await connection.query(
        `INSERT INTO preorder_import_fee_saves (round_id, fee_segment, saved_at)
         VALUES (?, ?, NOW())
         ON DUPLICATE KEY UPDATE saved_at = NOW()`,
        [roundId, feeSegment],
      )
      // ส่งจริงแล้ว ร่างของกลุ่มนี้ไม่ต้องใช้อีก
      await connection.query(
        'DELETE FROM preorder_import_fee_drafts WHERE round_id = ? AND fee_segment = ?',
        [roundId, feeSegment],
      )

      await connection.query(
        `INSERT INTO preorder_import_fee_history
           (round_id, fee_segment, admin_user_id, action, payload_json)
         VALUES (?, ?, ?, ?, ?)`,
        [
          roundId,
          feeSegment,
          req.user?.id || null,
          firstConfirmedProductIds.size > 0 ? 'first_confirmation' : 'edit',
          JSON.stringify({
            fees,
            mode_configs: requestedModeConfigs,
            order_totals: orderTotals,
            first_confirmed_product_ids: Array.from(firstConfirmedProductIds),
          }),
        ],
      )

      if (orderIds.size > 0 && firstConfirmedProductIds.size > 0) {
        const orderIdList = Array.from(orderIds)
        const placeholders = orderIdList.map(() => '?').join(',')
        const deadline48h = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000) // 2 วัน

        // เปลี่ยนสถานะและตั้ง deadline เฉพาะออเดอร์ที่แอดมินอนุมัติสลิปรอบแรกแล้ว (Wait_for_Import_Fee) เท่านั้น
        await connection.query(
          `UPDATE orders
           SET status = 'Pending_import_fee',
               deadline = ?
           WHERE order_id IN (${placeholders})
             AND Order_type = 'Preorder'
             AND (
               status IN ('Wait_for_Import_Fee', 'Delayed', 'Paid')
               OR (status = 'Ready_to_Ship' AND COALESCE(split_parent_order_id, 0) > 0)
             )`,
           [deadline48h, ...orderIdList],
        )
      }

      await connection.commit()
      res.json({
        success: true,
        message: 'บันทึกค่านำเข้าเรียบร้อย',
        updated_orders: updatedOrders,
        first_confirmation: firstConfirmedProductIds.size > 0,
        confirmed_product_ids: Array.from(confirmedProductIdsInRequest),
      })
    } catch (error) {
      await connection.rollback()
      sendServerError(res, error, 'message', { success: false })
    } finally {
      connection.release()
    }
  },
)

app.get(
  '/api/admin/preorder-import-fee/:roundId/history',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const roundId = Number(req.params.roundId)
    if (!Number.isInteger(roundId) || roundId <= 0) {
      return res.status(400).json({ error: 'round_id is required' })
    }
    try {
      const [rows] = await pool.query(
        `SELECT history_id, round_id, fee_segment, admin_user_id,
                action, payload_json, created_at
         FROM preorder_import_fee_history
         WHERE round_id = ?
         ORDER BY created_at DESC, history_id DESC`,
        [roundId],
      )
      res.json(rows.map((row) => ({
        ...row,
        history_id: Number(row.history_id),
        round_id: Number(row.round_id),
        admin_user_id: row.admin_user_id == null ? null : Number(row.admin_user_id),
        payload: (() => {
          try {
            return row.payload_json ? JSON.parse(row.payload_json) : null
          } catch {
            return null
          }
        })(),
      })))
    } catch (error) {
      sendServerError(res, error)
    }
  },
)

// POST /api/orders/:order_id/payment
app.post(
  '/api/orders/:order_id/payment',
  lockOrderDuringSlipUpload,
  uploadSlipWhileOrderLocked,
  async (req, res) => {
  const { order_id } = req.params
  const { payment_method, shipping_name, shipping_phone, shipping_address, notes } = req.body
  const { shipping_carrier } = req.body
  // สลิปเก็บใน uploads/slips/ (ต้องใช้ URL ที่เซ็นแล้วถึงจะเปิดดูได้)
  const slip_url = req.file ? req.file.publicUrl : null

  // บังคับให้แนบสลิปการโอนเงินเสมอก่อนบันทึกการชำระเงิน (กันเคส bypass ฝั่ง frontend)
  if (!slip_url) {
    const uploadConnection = req.paymentUploadConnection
    req.paymentUploadConnection = null
    if (uploadConnection) {
      await uploadConnection.rollback().catch(() => {})
      uploadConnection.release()
    }
    return res.status(400).json({ error: 'กรุณาแนบหลักฐานการโอนเงิน (สลิป) ก่อนยืนยันการชำระเงิน' })
  }

  const connection = req.paymentUploadConnection
  req.paymentUploadConnection = null
  try {
    // 1. ตรวจสอบข้อมูล Order เดิมเพื่อยอดเงินและประเภท พร้อมสถานะ
    const [orderRows] = await connection.query(
      `SELECT total_amount, shipping_fee, import_fee_total, Order_type, status,
              checkout_group_id,
              COALESCE(split_parent_order_id, 0) AS split_parent_order_id,
              EXISTS(
                SELECT 1
                FROM order_details od_round
                JOIN preorder_rounds pr ON pr.round_id = od_round.preorder_round_id
                WHERE od_round.order_id = orders.order_id
                  AND LOWER(pr.status) IN ('active', 'open')
              ) AS has_open_preorder_round
        FROM orders
        WHERE order_id = ?
        LIMIT 1
        FOR UPDATE`,
      [order_id],
    )

    if (orderRows.length === 0) {
      throw new Error('ไม่พบข้อมูลออเดอร์')
    }

    const orderData = orderRows[0]
    if (orderData.checkout_group_id) {
      const [groupTotals] = await connection.query(
        `SELECT COALESCE(SUM(total_amount), 0) AS total_amount,
                COALESCE(SUM(shipping_fee), 0) AS shipping_fee
         FROM orders
         WHERE checkout_group_id = ?
           AND LOWER(COALESCE(status, '')) <> 'cancelled'`,
        [orderData.checkout_group_id],
      )
      orderData.total_amount = Number(groupTotals[0]?.total_amount || orderData.total_amount)
      orderData.shipping_fee = Number(groupTotals[0]?.shipping_fee || orderData.shipping_fee)
    }
    const roundScope = orderData.checkout_group_id ? 'o.checkout_group_id = ?' : 'o.order_id = ?'
    const [archivedRoundRows] = await connection.query(
      `SELECT r.round_name
       FROM order_details od
       JOIN orders o ON o.order_id = od.order_id
       JOIN preorder_rounds r ON r.round_id = od.preorder_round_id
       WHERE ${roundScope}
         AND LOWER(r.status) = 'archived'
       LIMIT 1`,
      [orderData.checkout_group_id || order_id],
    )
    if (archivedRoundRows.length > 0) {
      await connection.rollback()
      return res.status(409).json({ error: `Preorder round "${archivedRoundRows[0].round_name}" is archived and cannot be paid` })
    }
    const normalizedOrderType = String(orderData.Order_type || '').trim().toLowerCase()
    const normalizedOrderStatus = String(orderData.status || '')
      .trim()
      .toLowerCase()
      .replace(/[_\s]+/g, ' ')

    if (String(orderData.status || '').trim().toLowerCase() === 'cancelled') {
      await connection.rollback()
      return res.status(409).json({ error: 'ออเดอร์นี้ถูกยกเลิกแล้ว' })
    }

    const currentShippingFeeSettings = await getShippingFeeSettings(connection)
    const isMissingRound = Number(orderData.split_parent_order_id || 0) > 0
    const effectiveShippingFee = isMissingRound
      ? 0
      : Number(orderData.shipping_fee) > 0
        ? Number(orderData.shipping_fee)
        : normalizedOrderType === 'ready'
          ? currentShippingFeeSettings.ready
          : ['preorder', 'pending_import'].includes(normalizedOrderType)
            ? currentShippingFeeSettings.preorder
            : 0
    const importFeeStatuses = [
      'Wait_for_Import_Fee',
      'Pending_import_fee',
      'Import_slip_submitted',
      'Invalid import slip',
    ]
    const isPreorderImportFeeRound =
      orderData.Order_type === 'Preorder' &&
      (importFeeStatuses.includes(orderData.status) ||
        (Number(orderData.import_fee_total) > 0 && !['Paid', 'Ready_to_Ship'].includes(orderData.status)))

    if (
      String(orderData.Order_type || '').toLowerCase() === 'legacy-preorder' &&
      Number(orderData.has_open_preorder_round) === 1
    ) {
      await connection.rollback()
      return res.status(400).json({
        error: 'รอบพรีออเดอร์ยังไม่ปิด จึงยังไม่สามารถส่งหลักฐานการชำระเงินได้',
      })
    }

    // 2. Determine payment type and amount based on order status
    let paymentType, paymentAmount
    if (orderData.Order_type === 'Ready') {
      paymentType = 'Ready pay'
      paymentAmount = Number(orderData.total_amount) + (Number(orderData.shipping_fee) > 0 ? 0 : effectiveShippingFee)
    } else if (isPreorderImportFeeRound) {
      // Round 2: user is paying the import fee
      paymentType = 'Import_Fee'
      paymentAmount =
        (Number(orderData.import_fee_total) || 0) + effectiveShippingFee
    } else if (orderData.Order_type === 'Preorder') {
      // Round 1: user is paying the initial order amount
      paymentType = 'Order_fee'
      paymentAmount = orderData.total_amount
    } else if (orderData.Order_type === 'Pending_import') {
      // กรณี retry รอบ 2
      paymentType = 'Import_Fee'
      paymentAmount =
        (Number(orderData.import_fee_total) || 0) + effectiveShippingFee
    } else {
      return res.status(400).json({ error: 'ไม่รองรับประเภทออเดอร์นี้' })
    }

    if (normalizedOrderType === 'ready') {
      if (!['pending', 'invalid slip'].includes(normalizedOrderStatus)) {
        await connection.rollback()
        return res.status(409).json({ error: 'ออเดอร์นี้ส่งหลักฐานการชำระเงินไปแล้วหรืออยู่ระหว่างตรวจสอบ' })
      }

      // สต็อกของออเดอร์พร้อมส่งถูกตัดไปแล้วตั้งแต่ตอนกดสั่งซื้อ (สร้างออเดอร์)
      // จึงไม่ต้องตัดสต็อกซ้ำอีกครั้งตอนแนบสลิป
    }

    // ป้องกันการส่งสลิปซ้ำของออเดอร์/รอบชำระเงินเดียวกัน
    // ล็อกแถว orders ไว้ตั้งแต่ middleware แล้ว ดังนั้นคำขอที่กดซ้ำจะมาตรวจจุดนี้
    // หลังคำขอแรก commit เสร็จ และจะไม่สามารถ INSERT payment ซ้ำได้
    const [activePayments] = await connection.query(
      `SELECT pay_id
       FROM payment
       WHERE order_id = ?
         AND type = ?
         AND status IN ('Pending', 'Approved')
       ORDER BY pay_id DESC
       LIMIT 1
       FOR UPDATE`,
      [order_id, paymentType],
    )

    if (activePayments.length > 0) {
      // ไฟล์ที่เพิ่งอัปโหลดมาคือคำขอซ้ำ จึงลบทิ้งไม่ให้เหลือไฟล์ orphan
      if (req.file?.path) await unlink(req.file.path).catch(() => {})
      await connection.rollback()
      return res.status(409).json({
        error: 'ออเดอร์นี้มีการส่งหลักฐานการชำระเงินแล้ว กรุณารอแอดมินตรวจสอบ',
      })
    }

    if (effectiveShippingFee > 0 && Number(orderData.shipping_fee) <= 0) {
      await connection.query('UPDATE orders SET shipping_fee = ? WHERE order_id = ?', [
        effectiveShippingFee,
        order_id,
      ])
    }
    await connection.query(
      `INSERT INTO payment (order_id, type, amount, slip_img, Slip_date, status, payment_method, checkout_group_id)
       VALUES (?, ?, ?, ?, NOW(), 'Pending', ?, ?)`,
      [order_id, paymentType, paymentAmount, slip_url, payment_method || null, orderData.checkout_group_id || null],
    )
    // ถ้าเป็นรอบ 2 ของ preorder หรือ retry รอบ 2 ให้เปลี่ยน Order_type เป็น Pending_import
    // แก้ไขใน index.js (ฟังก์ชันส่งสลิปโอนเงิน)
    if (paymentType === 'Import_Fee') {
      // เปลี่ยนเป็น Import_slip_submitted เพื่อให้แอดมินรู้ว่า user แนบสลิปค่านำเข้ามาแล้ว
      await connection.query('UPDATE orders SET status = ? WHERE order_id = ?', [
        'Import_slip_submitted',
        order_id,
      ])
    }

    // 3. บันทึกที่อยู่ลงตาราง shipping
    const safeShippingCarrier = ['preorder', 'pending_import'].includes(normalizedOrderType)
      ? null
      : shipping_carrier || null

    await connection.query(
      `INSERT INTO shipping (order_id, name, phone, address, notes, Shipping_Carrier) VALUES (?, ?, ?, ?, ?, ?)`,
      [
        order_id,
        shipping_name || null,
        shipping_phone || null,
        shipping_address || null,
        notes || null,
        safeShippingCarrier,
      ],
    )

    // 4-8. เฉพาะรอบแรกเท่านั้น (orderData.status !== 'Wait_for_Import_Fee' && orderData.status !== 'Pending_import_fee')
    // Round 1: reset to Pending so admin can see it for approval
    // Round 2: keep import-fee status — do NOT overwrite; admin needs to see it
    if (!isPreorderImportFeeRound) {
      // 4. ดึงรายละเอียดออเดอร์เพื่อเคลียร์ตะกร้าและปรับสต็อกหลังชำระเงินจริง
      const [detailRows] = await connection.query(
        `SELECT od.prod_id, od.qty, od.Price AS unit_price, od.flavor,
                od.item_type, od.preorder_round_id
         FROM order_details od
         WHERE od.order_id = ?`,
        [order_id],
      )

      // 5. ลบรายการในตะกร้าที่ถูกยืนยันชำระแล้ว
      if (detailRows.length > 0) {
        for (const detail of detailRows) {
          await connection.query(
            `DELETE FROM cart
             WHERE prod_id = ?
               AND user_id = (SELECT user_id FROM orders WHERE order_id = ?)
               AND qty = ?
               AND COALESCE(flavor, '') = COALESCE(?, '')
               AND COALESCE(item_type, '') = COALESCE(?, '')
               AND COALESCE(preorder_round_id, 0) = COALESCE(?, 0)
             LIMIT 1`,
            [
              detail.prod_id,
              order_id,
              detail.qty,
              detail.flavor || '',
              detail.item_type || '',
              detail.preorder_round_id || 0,
            ],
          )
        }
      }

      // 7. อัปเดตสถานะในตาราง orders เป็น 'Slip_submitted' เพื่อให้แอดมินรู้ว่า user แนบสลิปมาแล้ว
    await connection.query(
      `UPDATE orders
      SET status = 'Slip_submitted',
          deadline = NULL
      WHERE order_id = ?`,
      [order_id],
    )

    }

    await connection.commit()
    res.json({ success: true, message: 'ส่งหลักฐานและบันทึกที่อยู่เรียบร้อยแล้ว' })
  } catch (error) {
    await connection.rollback()
    console.error('Database Error:', error)
    sendServerError(res, error)
  } finally {
    connection.release()
  }
  },
)

// POST /api/orders/:order_id/shipping
app.post('/api/orders/:order_id/shipping', async (req, res) => {
  const { order_id } = req.params
  const { shipping_name, shipping_phone, shipping_address, shipping_carrier, notes } = req.body

  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()

    const [orderRows] = await connection.query(
      'SELECT order_id, status, import_fee_total, Order_type FROM orders WHERE order_id = ?',
      [order_id],
    )
    const shippingLockedStatuses = [,,
      'Paid',
      'Ready_to_Ship',
      'Shipped',
      'Delivered',
      'Cancelled',
    ]
    const shippingOrder = orderRows[0]
    const shippingStatus = String(shippingOrder?.status || '').trim()
    if (shippingOrder && shippingLockedStatuses.includes(shippingStatus)) {
      await connection.rollback()
      return res.status(403).json({
        error: 'แอดมินอนุมัติสลิปแล้ว ไม่สามารถแก้ไขข้อมูลจัดส่งได้',
      })
    }
    if (orderRows.length === 0) {
      throw new Error('ไม่พบข้อมูลออเดอร์')
    }

    const normalizedOrderType = String(shippingOrder?.Order_type || '').trim().toLowerCase()
    const safeShippingCarrier = ['preorder', 'pending_import'].includes(normalizedOrderType)
      ? null
      : shipping_carrier || null

    await connection.query(
      `INSERT INTO shipping (order_id, name, phone, address, notes, Shipping_Carrier)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        order_id,
        shipping_name || null,
        shipping_phone || null,
        shipping_address || null,
        notes || null,
          safeShippingCarrier,
      ],
    )

    await connection.commit()
    res.json({ success: true, message: 'บันทึกข้อมูลจัดส่งเรียบร้อยแล้ว' })
  } catch (error) {
    await connection.rollback()
    console.error('Database Error:', error)
    sendServerError(res, error)
  } finally {
    connection.release()
  }
})

// ─────────────────────────────────────────────
// GET /api/payments
// ดึงรายการ payment ทั้งหมด (admin)
// ─────────────────────────────────────────────
app.get('/api/payments', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT p.*, o.user_id, o.Order_type, a.username
       FROM payment p
       LEFT JOIN orders o ON p.order_id = o.order_id
       LEFT JOIN accounts a ON o.user_id = a.user_id
       ORDER BY p.Slip_date DESC`,
    )
    // ส่ง URL สลิปแบบมีลายเซ็น (หมดอายุใน ~1 ชม.) เพราะไฟล์สลิปเปิดตรงๆ ไม่ได้แล้ว
    res.json(rows.map((row) => ({ ...row, slip_img: signUploadUrl(row.slip_img) })))
  } catch (err) {
    sendServerError(res, err)
  }
})

// ─────────────────────────────────────────────
// PATCH /api/payments/:pay_id/status
// อัปเดตสถานะสลิป (admin)
// ─────────────────────────────────────────────
app.patch('/api/payments/:pay_id/status', async (req, res) => {
  const { pay_id } = req.params
  const { status } = req.body

  if (!['Approved', 'Rejected', 'Pending'].includes(status)) {
    return res.status(400).json({ error: 'invalid status' })
  }

  try {
    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()
      await connection.query('UPDATE payment SET status = ? WHERE pay_id = ?', [status, pay_id])

      if (status === 'Approved') {
        // Use payment type to determine correct order status for preorder 2-round payment
        const [payRows] = await connection.query(
          `SELECT p.order_id, p.type AS pay_type, o.Order_type, o.import_fee_total
           FROM payment p
           LEFT JOIN orders o ON p.order_id = o.order_id
           WHERE p.pay_id = ? LIMIT 1`,
          [pay_id],
        )

        if (payRows.length > 0) {
          const { order_id, pay_type, Order_type } = payRows[0]

          if (Order_type === 'Preorder' || Order_type === 'Pending_import') {
            if (pay_type === 'Import_Fee') {
              // Round 2 approved: mark Paid and set Order_type back to Preorder
              await connection.query(
                'UPDATE orders SET status = ?, Order_type = ? WHERE order_id = ?',
                ['Paid', 'Preorder', order_id],
              )
            } else {
              // Round 1 (Order_fee) approved: เช็กก่อนว่ามีค่านำเข้าหรือยัง
              const importFeeTotal = Number(payRows[0].import_fee_total || 0)

              if (importFeeTotal > 0) {
                // ถ้าแอดมินเคยใส่ค่านำเข้ารอไว้แล้วตอนสถานะ Pending ให้กระโดดไปรอบ 2 เลย
                const deadline48h = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000) // 2 วัน
                await connection.query(
                  'UPDATE orders SET status = ?, deadline = ? WHERE order_id = ?',
                  ['Pending_import_fee', deadline48h, order_id],
                )
              } else {
                // ถ้ายังไม่มีค่านำเข้า ก็ให้ไปรอตามปกติ
                await connection.query('UPDATE orders SET status = ? WHERE order_id = ?', [
                  'Wait_for_Import_Fee',
                  order_id,
                ])
              }
            }
          } else {
            // Ready order: straightforward approval
            await connection.query('UPDATE orders SET status = ? WHERE order_id = ?', [
              'Paid',
              order_id,
            ])
          }
        }
      }

      await connection.commit()
      res.json({ success: true })
    } catch (error) {
      await connection.rollback()
      sendServerError(res, error)
    } finally {
      connection.release()
    }
  } catch (err) {
    sendServerError(res, err)
  }
})

// ─────────────────────────────────────────────
// GET /api/admin/inventory-intake/orders
// ดึงรายการออเดอร์ที่รอรับสินค้าเข้า พร้อมรายละเอียดแต่ละรายการ
// ─────────────────────────────────────────────
app.get('/api/admin/inventory-intake/orders', authenticateToken, requireAdmin, async (req, res) => {
  const statusFilter = String(req.query.status || '').trim()

  try {
    let orderQuery = `
      SELECT
        o.order_id,
        o.user_id,
        o.total_amount,
        o.status,
        o.refund_status,
        o.refund_completed_at,
        COALESCE(o.split_parent_order_id, 0) AS split_parent_order_id,
        COALESCE(o.split_kind, '') AS split_kind,
        o.Order_type AS order_type,
        o.Order_date AS order_date,
        a.username,
        a.full_name
      FROM orders o
      LEFT JOIN accounts a ON a.user_id = o.user_id
      WHERE LOWER(o.Order_type) = 'preorder'
        AND ${approvedFirstPaymentSql('o')}
    `
    const orderParams = []

    if (statusFilter) {
      orderQuery += ' AND LOWER(o.status) = ?'
      orderParams.push(statusFilter.toLowerCase())
    }

    orderQuery += ' ORDER BY o.Order_date DESC, o.order_id DESC'

    const [orderRows] = await pool.query(orderQuery, orderParams)
    const orderIds = orderRows.map((row) => Number(row.order_id))

    let detailRows = []
    if (orderIds.length > 0) {
      const [rows] = await pool.query(
        `SELECT
           od.detail_id,
           od.order_id,
           od.prod_id,
           od.flavor,
           od.pack_size,
           od.Price AS unit_price,
           od.qty AS ordered_qty,
           COALESCE(od.received_qty, 0) AS received_qty,
           COALESCE(od.arrival_status, 'Pending') AS arrival_status,
           COALESCE(od.refund_status, 'pending') AS refund_status,
           EXISTS (
             SELECT 1
             FROM preorder_import_fee_confirmations pifc
             WHERE pifc.round_id = od.preorder_round_id
               AND pifc.prod_id = od.prod_id
               AND pifc.fee_segment = 'Main'
               AND pifc.confirmation_source = 'admin'
           ) AS intake_confirmed,
           p.prod_name AS product_name,
           p.stock_qty AS stock_qty,
           COALESCE(
         (
           SELECT pi.image_url
           FROM product_images pi
           WHERE pi.prod_id = p.prod_id
             -- ดึงรูปที่รสชาติตรงกัน หรือถ้าไม่เจอให้ดึงรูปรสชาติว่าง (รูปหลัก)
             AND (pi.flavor = od.flavor OR pi.flavor IS NULL OR pi.flavor = '')
           -- เรียงให้ความสำคัญกับรูปที่มีรสชาติตรงกันขึ้นก่อนรูปหลัก
           ORDER BY CASE WHEN pi.flavor = od.flavor THEN 1 ELSE 2 END ASC, pi.sort_order ASC, pi.img_id ASC
           LIMIT 1
         ),
         ''
       ) AS image_url
         FROM order_details od
         LEFT JOIN products p ON p.prod_id = od.prod_id
         WHERE od.order_id IN (?)
         ORDER BY od.order_id DESC, od.detail_id ASC`,
        [orderIds],
      )

      detailRows = rows
    }

    const orderMap = new Map(
      orderRows.map((order) => [Number(order.order_id), { ...order, items: [], summary: null }]),
    )

    for (const detail of detailRows) {
      const order = orderMap.get(Number(detail.order_id))
      if (!order) continue

      const orderedQty = Number(detail.ordered_qty) || 0
      const receivedQty = Number(detail.received_qty) || 0
      const outstandingQty = Math.max(orderedQty - receivedQty, 0)
      const intakeConfirmed = Number(detail.intake_confirmed) === 1
      const missingQty = String(detail.arrival_status || '').toLowerCase() === 'missing'
        ? outstandingQty
        : 0
      const unitPrice = Number(detail.unit_price) || 0
      const lineTotal = orderedQty * unitPrice
      const receivedTotal = receivedQty * unitPrice

      order.items.push({
        detail_id: Number(detail.detail_id),
        prod_id: Number(detail.prod_id),
        product_name: detail.product_name || 'สินค้า',
        flavor: detail.flavor || '',
        ordered_qty: orderedQty,
        received_qty: receivedQty,
        missing_qty: missingQty,
        arrival_status: detail.arrival_status || 'Pending',
        intake_confirmed: intakeConfirmed,
        outstanding_qty: outstandingQty,
        refund_status: String(detail.refund_status || 'pending').toLowerCase() === 'paid' ? 'paid' : 'pending',
        stock_qty: Number(detail.stock_qty) || 0,
        unit_price: unitPrice,
        line_total: lineTotal,
        received_total: receivedTotal,
        refund_amount:
          String(detail.arrival_status || 'Pending').toLowerCase() === 'missing'
            ? missingQty * unitPrice
            : 0,
        image_url: detail.image_url || '',
      })
    }

    const orders = Array.from(orderMap.values()).map((order) => {
      const items = order.items
      const orderedAmount = items.reduce((sum, item) => sum + item.line_total, 0)
      const receivedAmount = items.reduce((sum, item) => sum + item.received_total, 0)
      const missingAmount = items.reduce((sum, item) => sum + (Number(item.refund_amount) || 0), 0)
      const completedItems = items.filter((item) => item.outstanding_qty === 0).length

      return {
        order_id: Number(order.order_id),
        user_id: Number(order.user_id),
        username: order.username || '',
        full_name: order.full_name || '',
        status: order.status || 'Pending',
        refund_status: String(order.refund_status || 'pending').toLowerCase() === 'paid' ? 'paid' : 'pending',
        refund_completed_at: order.refund_completed_at || null,
        split_parent_order_id: Number(order.split_parent_order_id) || null,
        split_kind: Number(order.split_parent_order_id) > 0 ? (order.split_kind || 'delayed') : null,
        order_type: order.order_type || 'Preorder',
        order_date: order.order_date,
        total_amount: Number(order.total_amount) || 0,
        items,
        summary: {
          total_items: items.length,
          completed_items: items.filter((item) => item.outstanding_qty === 0).length,
          partial_items: items.filter((item) => item.outstanding_qty > 0 && item.received_qty > 0)
            .length,
          missing_items: items.filter((item) => item.missing_qty > 0).length,
          ordered_amount: orderedAmount,
          received_amount: receivedAmount,
          missing_amount: missingAmount,
          fully_received: items.length > 0 && items.every((item) => item.outstanding_qty === 0),
        },
      }
    })

    res.json(orders)
  } catch (error) {
    sendServerError(res, error)
  }
})

// ─────────────────────────────────────────────
// GET /api/admin/inventory-intake/rounds
// ดึงรายการรอบพรีออเดอร์ที่รอรับสินค้าเข้า พร้อมสรุปรวมทั้งรอบ
// ─────────────────────────────────────────────
app.get('/api/admin/inventory-intake/rounds', authenticateToken, requireAdmin, async (req, res) => {
  const statusFilter = String(req.query.status || '').trim()

  try {
    let roundSql = `
      SELECT
        pr.round_id,
        pr.round_name,
        pr.status AS round_status,
        pr.start_date,
        pr.end_date
      FROM preorder_rounds pr
    `
    const roundParams = []

    if (statusFilter) {
      roundSql += `
        WHERE TRIM(pr.round_name) NOT LIKE '%(ตกหล่น)'
          AND TRIM(pr.round_name) NOT LIKE '%(รอบตกหล่น)'
          AND LOWER(pr.status) = ?`
      roundParams.push(statusFilter.toLowerCase())
    } else {
      // Intake should only be done after the round is closed.
      roundSql += `
        WHERE TRIM(pr.round_name) NOT LIKE '%(ตกหล่น)'
          AND TRIM(pr.round_name) NOT LIKE '%(รอบตกหล่น)'
          AND LOWER(pr.status) = ?`
      roundParams.push('closed')
    }

    roundSql += ' ORDER BY pr.round_id DESC'

    const [roundRows] = await pool.query(roundSql, roundParams)

    const [intakeHistoryRows] = await pool.query(
      `SELECT od.preorder_round_id AS round_id,
              COUNT(DISTINCT i.intake_id) AS intake_count,
              MAX(i.created_at) AS last_intake_at
       FROM inventory_intake_sessions i
       JOIN inventory_intake_session_items isi ON isi.intake_id = i.intake_id
       JOIN order_details od ON od.detail_id = isi.detail_id
       WHERE od.preorder_round_id IS NOT NULL
       GROUP BY od.preorder_round_id`,
    )
    const intakeHistoryMap = new Map(
      intakeHistoryRows.map((row) => [Number(row.round_id), row]),
    )

    const [confirmationRows] = await pool.query(
      `SELECT round_id,
              COUNT(*) AS confirmed_product_count,
              MAX(first_confirmed_at) AS last_confirmed_at
       FROM preorder_import_fee_confirmations
       WHERE fee_segment = 'Main'
         AND confirmation_source = 'admin'
       GROUP BY round_id`,
    )
    const confirmationMap = new Map(
      confirmationRows.map((row) => [Number(row.round_id), row]),
    )

    let detailSql = `
      SELECT
        od.preorder_round_id AS round_id,
        o.order_id,
        o.user_id,
        o.total_amount,
        o.status AS order_status,
        o.Order_date AS order_date,
        COALESCE(o.split_parent_order_id, 0) AS split_parent_order_id,
        COALESCE(o.split_kind, '') AS split_kind,
        a.username,
        a.full_name,
        od.detail_id,
        od.prod_id,
        od.flavor,
        NULLIF(TRIM(od.pack_size), '') AS pack_size,
        od.Price AS unit_price,
        od.qty AS ordered_qty,
        COALESCE(od.received_qty, 0) AS received_qty,
        COALESCE(od.arrival_status, 'Pending') AS arrival_status,
        EXISTS (
          SELECT 1
          FROM preorder_import_fee_confirmations pifc
          WHERE pifc.round_id = od.preorder_round_id
            AND pifc.prod_id = od.prod_id
            AND pifc.fee_segment = 'Main'
            AND pifc.confirmation_source = 'admin'
        ) AS fee_confirmed,
        p.prod_name AS product_name,
        p.stock_qty AS stock_qty,
        COALESCE(
          (
            SELECT pi.image_url
            FROM product_images pi
            WHERE pi.prod_id = od.prod_id
            ORDER BY pi.sort_order ASC, pi.img_id ASC
            LIMIT 1
          ),
          ''
        ) AS image_url
      FROM order_details od
      JOIN orders o ON o.order_id = od.order_id
      JOIN preorder_rounds pr ON pr.round_id = od.preorder_round_id
      LEFT JOIN accounts a ON a.user_id = o.user_id
      LEFT JOIN products p ON p.prod_id = od.prod_id
      WHERE LOWER(o.Order_type) = 'preorder'
        AND ${approvedFirstPaymentSql('o')}
        AND od.preorder_round_id IS NOT NULL
        AND TRIM(pr.round_name) NOT LIKE '%(ตกหล่น)'
        AND TRIM(pr.round_name) NOT LIKE '%(รอบตกหล่น)'
    `
    const detailParams = []

    if (statusFilter) {
      detailSql += ' AND LOWER(pr.status) = ?'
      detailParams.push(statusFilter.toLowerCase())
    } else {
      detailSql += ' AND LOWER(pr.status) = ?'
      detailParams.push('closed')
    }

    detailSql +=
      ' ORDER BY od.preorder_round_id DESC, o.Order_date DESC, o.order_id DESC, od.detail_id ASC'

    const [rows] = await pool.query(detailSql, detailParams)

    const roundMap = new Map()

    for (const roundRow of roundRows) {
      const roundId = Number(roundRow.round_id)
      if (!roundId) continue

      roundMap.set(roundId, {
        round_id: roundId,
        round_name: roundRow.round_name || `รอบ #${roundId}`,
        round_status: roundRow.round_status || 'active',
        start_date: roundRow.start_date || null,
        end_date: roundRow.end_date || null,
        intake_confirmed: Number(confirmationMap.get(roundId)?.confirmed_product_count || 0) > 0,
        confirmed_product_count: Number(confirmationMap.get(roundId)?.confirmed_product_count || 0),
        last_import_fee_confirmed_at: confirmationMap.get(roundId)?.last_confirmed_at || null,
        last_intake_at: intakeHistoryMap.get(roundId)?.last_intake_at || null,
        ordersMap: new Map(),
        itemsMap: new Map(),
      })
    }

    for (const row of rows) {
      const roundId = Number(row.round_id)
      if (!roundId) continue

      if (!roundMap.has(roundId)) {
        roundMap.set(roundId, {
          round_id: roundId,
          round_name: `รอบ #${roundId}`,
          round_status: 'active',
          start_date: null,
          end_date: null,
          intake_confirmed: Number(confirmationMap.get(roundId)?.confirmed_product_count || 0) > 0,
          confirmed_product_count: Number(confirmationMap.get(roundId)?.confirmed_product_count || 0),
          last_import_fee_confirmed_at: confirmationMap.get(roundId)?.last_confirmed_at || null,
          last_intake_at: intakeHistoryMap.get(roundId)?.last_intake_at || null,
          ordersMap: new Map(),
          itemsMap: new Map(),
        })
      }

      const round = roundMap.get(roundId)
      const orderId = Number(row.order_id)
      // รายการในออเดอร์คืนเงิน: คืนเงินแล้ว ไม่ต้องรับเข้า (นับแยกไว้แสดงป้ายเท่านั้น)
      const isRefundRow =
        Number(row.split_parent_order_id || 0) > 0 &&
        String(row.split_kind || '').toLowerCase() === 'refund'

      if (!isRefundRow && !round.ordersMap.has(orderId)) {
        round.ordersMap.set(orderId, {
          order_id: orderId,
          user_id: Number(row.user_id) || null,
          username: row.username || '',
          full_name: row.full_name || '',
          status: row.order_status || 'Pending',
          order_date: row.order_date,
          total_amount: Number(row.total_amount) || 0,
          item_count: 0,
          total_qty: 0,
        })
      }

      const orderedQty = Number(row.ordered_qty) || 0
      const receivedQty = Number(row.received_qty) || 0
      const unitPrice = Number(row.unit_price) || 0
      const lineKey = `${row.prod_id}|${String(row.flavor || '').trim()}|${String(row.pack_size || '').trim()}|${unitPrice}`

      const order = round.ordersMap.get(orderId)
      if (order) {
        order.item_count += 1
        order.total_qty += orderedQty
      }

      if (!round.itemsMap.has(lineKey)) {
        round.itemsMap.set(lineKey, {
          detail_id: lineKey,
          line_key: lineKey,
          prod_id: Number(row.prod_id),
          product_name: row.product_name || 'สินค้า',
          flavor: row.flavor || '',
          pack_size: row.pack_size || null,
          ordered_qty: 0,
          received_qty: 0,
          arrival_status: 'Pending',
          stock_qty: Number(row.stock_qty) || 0,
          unit_price: unitPrice,
          image_url: row.image_url || '',
          detail_ids: [],
          order_ids: new Set(),
          has_editable_details: false,
          existing_missing: false,
          fee_confirmed: Number(row.fee_confirmed) === 1,
          // นับรายการที่แอดมินยังไม่เคยกดบันทึกรับของ (ยังเป็น Pending ในฐานข้อมูล)
          pending_detail_count: 0,
          // ข้อมูลการแยกออเดอร์ของรายการนี้
          split_delayed_qty: 0,
          split_delayed_outstanding_qty: 0,
          split_delayed_order_ids: new Set(),
          split_refund_qty: 0,
          split_refund_order_ids: new Set(),
          unsplit_outstanding_qty: 0,
        })
      }

      const item = round.itemsMap.get(lineKey)
      if (isRefundRow) {
        item.split_refund_qty += Math.max(orderedQty - receivedQty, 0)
        if (orderedQty > 0) item.split_refund_order_ids.add(orderId)
        continue
      }
      item.ordered_qty += orderedQty
      item.received_qty += receivedQty
      {
        const splitParentId = Number(row.split_parent_order_id) || 0
        const splitKind = String(row.split_kind || '').toLowerCase()
        const detailOutstanding = Math.max(orderedQty - receivedQty, 0)
        if (splitParentId > 0 && splitKind === 'refund') {
          item.split_refund_qty += orderedQty
          if (orderedQty > 0) item.split_refund_order_ids.add(orderId)
        } else if (splitParentId > 0) {
          item.split_delayed_qty += orderedQty
          item.split_delayed_outstanding_qty += detailOutstanding
          if (orderedQty > 0) item.split_delayed_order_ids.add(orderId)
        } else if (String(row.arrival_status || '').toLowerCase() !== 'arrived') {
          item.unsplit_outstanding_qty += detailOutstanding
        }
      }
      item.detail_ids.push(Number(row.detail_id))
      item.order_ids.add(orderId)
      item.fee_confirmed = item.fee_confirmed || Number(row.fee_confirmed) === 1
      if (String(row.arrival_status || '').toLowerCase() !== 'arrived') {
        item.has_editable_details = true
      }
      if (String(row.arrival_status || 'Pending').toLowerCase() === 'pending') {
        item.pending_detail_count += 1
      }
      if (String(row.arrival_status || 'Pending').toLowerCase() === 'missing') {
        item.existing_missing = true
      }
      // ยังไม่เคยบันทึกรับของเลย (ทุกรายการยัง Pending และรับ 0) = "รอรับเข้า"
      // ไม่ใช่ "ตกหล่น" — จะเป็นตกหล่น/รอของก็ต่อเมื่อแอดมินบันทึกรับแล้วแต่ของไม่ครบ
      item.arrival_status = item.existing_missing
        ? 'Missing'
        : item.received_qty === 0 && item.pending_detail_count === item.detail_ids.length
          ? 'Pending'
          : resolveIntakeStatus(item.ordered_qty, item.received_qty)
      if (
        !item.fee_confirmed &&
        item.received_qty < item.ordered_qty &&
        String(item.arrival_status || '').toLowerCase() !== 'missing'
      ) {
        item.arrival_status = 'Pending'
      }
    }

    const rounds = Array.from(roundMap.values()).map((round) => {
      const orders = Array.from(round.ordersMap.values()).sort((a, b) => {
        const aTime = new Date(a.order_date || 0).getTime()
        const bTime = new Date(b.order_date || 0).getTime()
        if (aTime !== bTime) return bTime - aTime
        return Number(b.order_id) - Number(a.order_id)
      })

      const items = Array.from(round.itemsMap.values()).map((item) => {
        const outstandingQty = Math.max(item.ordered_qty - item.received_qty, 0)
        // ส่วนที่ยังไม่ได้รับถูกคืนเงินหมดแล้ว → ล็อกไม่ให้รับเข้าเพิ่ม
        const isRefundLocked = item.split_refund_qty > 0 && outstandingQty === 0
        if (isRefundLocked && String(item.arrival_status || '').toLowerCase() !== 'arrived') {
          item.arrival_status = 'Refunded'
        }
        const missingQty = item.fee_confirmed || item.existing_missing ? outstandingQty : 0
        const lineTotal = item.ordered_qty * item.unit_price
        const receivedTotal = item.received_qty * item.unit_price

        const { pending_detail_count: _pendingDetailCount, ...itemRest } = item
        return {
          ...itemRest,
          split_delayed_order_ids: Array.from(item.split_delayed_order_ids),
          split_refund_order_ids: Array.from(item.split_refund_order_ids),
          is_split_delayed: item.split_delayed_order_ids.size > 0,
          is_split_refund: item.split_refund_order_ids.size > 0,
          refund_locked: isRefundLocked,
          order_count: item.order_ids.size,
          order_ids: Array.from(item.order_ids),
          missing_qty: missingQty,
          outstanding_qty: outstandingQty,
          line_total: lineTotal,
          received_total: receivedTotal,
          refund_amount: missingQty * item.unit_price,
        }
      })

      const orderedAmount = items.reduce((sum, item) => sum + item.line_total, 0)
      const receivedAmount = items.reduce((sum, item) => sum + item.received_total, 0)
      const missingAmount = items.reduce((sum, item) => sum + (Number(item.refund_amount) || 0), 0)
      const totalQty = items.reduce((sum, item) => sum + (Number(item.ordered_qty) || 0), 0)

      return {
        round_id: round.round_id,
        round_name: round.round_name,
        round_status: round.round_status,
        start_date: round.start_date,
        end_date: round.end_date,
        intake_confirmed: round.intake_confirmed,
        last_intake_at: round.last_intake_at,
        orders,
        items,
        summary: {
          total_orders: orders.length,
          total_lines: items.length,
          total_qty: totalQty,
          ordered_amount: orderedAmount,
          received_amount: receivedAmount,
          missing_amount: missingAmount,
          fully_received: items.length > 0 && items.every((item) => item.missing_qty === 0),
        },
      }
    })

    res.json(rounds)
  } catch (error) {
    sendServerError(res, error)
  }
})

// ─────────────────────────────────────────────
// POST /api/admin/inventory-intake/rounds/:round_id/process
// รับสินค้าเข้าตามรอบพรีออเดอร์ โดยเก็บรายการไว้ในออเดอร์เดิมของลูกค้า
// ─────────────────────────────────────────────
app.post(
  '/api/admin/inventory-intake/rounds/:round_id/process',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const roundId = Number(req.params.round_id)
    const payload = req.body || {}
    const receivedItems = Array.isArray(payload.items) ? payload.items : []
    const note = String(payload.note || '').trim()
    const requestId = String(payload.request_id || '').trim()
    const moveExcessToStock =
      payload.move_excess_to_stock !== undefined ? Boolean(payload.move_excess_to_stock) : true

    if (!roundId) {
      return res.status(400).json({ error: 'round_id is required' })
    }
    if (requestId.length > 100) {
      return res.status(400).json({ error: 'request_id is too long' })
    }

    const connection = await pool.getConnection()

    try {
      await connection.beginTransaction()

      const [roundRows] = await connection.query(
        `SELECT round_id, round_name, status, start_date, end_date
         FROM preorder_rounds
         WHERE round_id = ?
         LIMIT 1
         FOR UPDATE`,
        [roundId],
      )
      // ล็อกแถวของรอบไว้จนจบ transaction: ถ้ามีแอดมิน 2 คนกดบันทึกรอบเดียวกันพร้อมกัน
      // คำขอที่สองจะรอจนคำขอแรก commit แล้วค่อยอ่านยอด received_qty ล่าสุด
      // (การล็อกนี้เป็น locking read แรกของ transaction ดังนั้น SELECT ด้านล่างจะเห็นข้อมูลหลังคำขอแรก commit)

      if (roundRows.length === 0) {
        await connection.rollback()
        return res.status(404).json({ error: 'ไม่พบรอบพรีออเดอร์' })
      }

      const normalizedRoundStatus = String(roundRows[0].status || '')
        .trim()
        .toLowerCase()
      if (normalizedRoundStatus !== 'closed') {
        await connection.rollback()
        return res.status(400).json({ error: 'ยังไม่สามารถตรวจรับได้ เนื่องจากรอบนี้ยังไม่ปิด' })
      }

      const [detailRows] = await connection.query(
        `SELECT
           od.detail_id,
           od.order_id,
           od.prod_id,
           od.flavor,
           od.pack_size,
           od.Price AS unit_price,
           od.qty AS ordered_qty,
           COALESCE(od.received_qty, 0) AS received_qty,
           COALESCE(od.arrival_status, 'Pending') AS arrival_status,
           COALESCE(od.refund_status, 'pending') AS refund_status,
           COALESCE(o.split_parent_order_id, 0) AS split_parent_order_id,
           o.total_amount,
           o.status AS order_status,
           o.Order_date AS order_date,
           a.username,
           a.full_name
         FROM order_details od
         JOIN orders o ON o.order_id = od.order_id
         LEFT JOIN accounts a ON a.user_id = o.user_id
         WHERE od.preorder_round_id = ?
           AND LOWER(o.Order_type) = 'preorder'
           AND NOT (COALESCE(o.split_parent_order_id, 0) > 0 AND COALESCE(o.split_kind, '') = 'refund')
           AND ${approvedFirstPaymentSql('o')}
         ORDER BY o.Order_date ASC, o.order_id ASC, od.detail_id ASC`,
        [roundId],
      )

      if (detailRows.length === 0) {
        await connection.rollback()
        return res.status(400).json({ error: 'ไม่มีรายการสินค้าในรอบนี้' })
      }

      if (requestId) {
        const [existingRequestRows] = await connection.query(
          `SELECT receipt_id
           FROM inventory_intake_receipts
           WHERE request_id = ?
           LIMIT 1
           FOR UPDATE`,
          [requestId],
        )
        if (existingRequestRows.length > 0) {
          await connection.commit()
          return res.json({ success: true, round_id: roundId, already_applied: true })
        }
      }

      // แต่ละรายการส่งมาได้ 2 แบบ:
      //  - incoming_qty: จำนวนที่ "รับเพิ่มครั้งนี้" (แบบที่หน้าเว็บใช้) server จะบวกกับยอดล่าสุดในฐานข้อมูลเอง
      //    จึงไม่เสียยอดเมื่อหน้าเว็บค้างข้อมูลเก่า หรือมีแอดมินอีกคนบันทึกไปก่อน
      //  - received_qty: ยอดรวมสะสมแบบ absolute (รูปแบบเดิม เก็บไว้เพื่อความเข้ากันได้)
      const [confirmedProductRows] = await connection.query(
        `SELECT prod_id
         FROM preorder_import_fee_confirmations
         WHERE round_id = ? AND fee_segment = 'Main'
           AND confirmation_source = 'admin'
         FOR UPDATE`,
        [roundId],
      )
      const confirmedProductIds = new Set(
        confirmedProductRows.map((row) => Number(row.prod_id)),
      )

      const requestMap = new Map()
      for (const item of receivedItems) {
        const key = String(item.detail_id || item.line_key || '').trim()
        if (!key) continue
        if (item.incoming_qty !== undefined && item.incoming_qty !== null) {
          requestMap.set(key, { mode: 'increment', qty: normalizeIntakeQuantity(item.incoming_qty, 0) })
        } else {
          requestMap.set(key, { mode: 'absolute', qty: normalizeIntakeQuantity(item.received_qty, 0) })
        }
      }
      let totalIncomingQty = 0

      const lineGroups = new Map()
      for (const detail of detailRows) {
        const unitPrice = Number(detail.unit_price) || 0
        const lineKey = `${detail.prod_id}|${String(detail.flavor || '').trim()}|${String(detail.pack_size || '').trim()}|${unitPrice}`
        if (!lineGroups.has(lineKey)) {
          lineGroups.set(lineKey, [])
        }
        lineGroups.get(lineKey).push(detail)
      }

      // รายการในออเดอร์หลักที่ยืนยันค่านำเข้าแล้ว/ถูกตั้งเป็นขาด (Missing) ถูกปิดสำหรับการรับปกติ
      // ต้องใช้ขั้นตอนรับสินค้าตกหล่น — แต่รายการในออเดอร์ตกหล่น (แยกออกมาแล้ว) ยังรับเข้าได้ตามปกติ
      // เพราะมีค่านำเข้าของรอบตกหล่นแยกต่างหาก
      const isProtectedIntakeDetail = (detail) => {
        const arrival = String(detail.arrival_status || '').toLowerCase()
        if (arrival === 'arrived') return false
        if (Number(detail.split_parent_order_id || 0) > 0) {
          return String(detail.refund_status || '').toLowerCase() === 'paid'
        }
        return confirmedProductIds.has(Number(detail.prod_id)) || arrival === 'missing'
      }
      for (const [lineKey, lineRequest] of requestMap.entries()) {
        if (!lineRequest || lineRequest.mode !== 'increment' || lineRequest.qty <= 0) continue
        const lineDetails = lineGroups.get(lineKey) || []
        const hasReceivableDetail = lineDetails.some(
          (detail) =>
            String(detail.arrival_status || '').toLowerCase() !== 'arrived' &&
            !isProtectedIntakeDetail(detail) &&
            (Number(detail.ordered_qty) || 0) > (Number(detail.received_qty) || 0),
        )
        if (!hasReceivableDetail && lineDetails.some(isProtectedIntakeDetail)) {
          await connection.rollback()
          return res.status(409).json({
            error: 'สินค้านี้ยืนยันค่านำเข้าแล้ว กรุณาใช้ขั้นตอนรับสินค้าตกหล่น',
          })
        }
      }

      const detailResults = []
      const orderSummaryMap = new Map()
      let hasIntakeChange = false
      let totalExcessQty = 0

      for (const [lineKey, lineDetails] of lineGroups.entries()) {
        // ความจุที่รับได้ = ยอดที่ล็อกไว้แล้ว (Arrived / ออเดอร์หลักที่ปิดรับ) + จำนวนสั่งของรายการที่ยังรับได้
        const totalOrderedForLine = lineDetails.reduce((sum, detail) => {
          const ordered = Math.max(0, Number(detail.ordered_qty) || 0)
          const locked =
            String(detail.arrival_status || '').toLowerCase() === 'arrived' ||
            isProtectedIntakeDetail(detail)
          return sum + (locked ? Math.min(Math.max(0, Number(detail.received_qty) || 0), ordered) : ordered)
        }, 0)
        // ยอดที่รับไว้แล้วจริงในฐานข้อมูล (อ่านหลังล็อกรอบ จึงเป็นค่าล่าสุด)
        const currentReceivedForLine = lineDetails.reduce(
          (sum, detail) =>
            sum +
            Math.min(
              Math.max(0, Number(detail.received_qty) || 0),
              Math.max(0, Number(detail.ordered_qty) || 0),
            ),
          0,
        )
        const lineRequest = requestMap.get(lineKey)
        // รายการที่ไม่ได้ส่งมา = คงยอดเดิม (เดิมจะถูกตีเป็น 0 แล้วล้างยอดที่เคยรับ)
        let requestedReceived = currentReceivedForLine
        if (lineRequest?.mode === 'increment') {
          requestedReceived = currentReceivedForLine + lineRequest.qty
          totalIncomingQty += lineRequest.qty
        } else if (lineRequest?.mode === 'absolute') {
          requestedReceived = lineRequest.qty
        }
        const arrivedDetails = lineDetails.filter(
          (detail) =>
            String(detail.arrival_status || '').toLowerCase() === 'arrived' ||
            isProtectedIntakeDetail(detail),
        )
        const immutableArrivedQty = arrivedDetails.reduce(
          (sum, detail) =>
            sum + Math.min(Math.max(0, Number(detail.received_qty) || 0), Math.max(0, Number(detail.ordered_qty) || 0)),
          0,
        )
        // Arrived quantities are final. A correction may only change the
        // remaining non-arrived details, never reduce an Arrived detail.
        const targetReceived = Math.min(
          Math.max(requestedReceived, immutableArrivedQty),
          totalOrderedForLine,
        )
        const finalReceivedByDetail = new Map()
        let remainingExisting = Math.max(targetReceived - immutableArrivedQty, 0)

        for (const detail of arrivedDetails) {
          finalReceivedByDetail.set(
            detail.detail_id,
            Math.min(Math.max(0, Number(detail.received_qty) || 0), Math.max(0, Number(detail.ordered_qty) || 0)),
          )
        }

        const editableDetails = lineDetails.filter(
          (detail) =>
            String(detail.arrival_status || '').toLowerCase() !== 'arrived' &&
            !isProtectedIntakeDetail(detail),
        )

        // Preserve existing quantities for editable details before allocating
        // any newly received quantity in stable order.
        // ต้องวนเฉพาะ editableDetails: รายการ Arrived ถูกนับไว้แล้วใน immutableArrivedQty
        // ถ้าวนรวมด้วยจะหักยอดซ้ำ ทำให้ยอดรับของออเดอร์อื่นพองเกินจริง
        for (const detail of editableDetails) {
          const orderedQty = Math.max(0, Number(detail.ordered_qty) || 0)
          const currentReceived = Math.min(
            Math.max(0, Number(detail.received_qty) || 0),
            orderedQty,
          )
          const retainedQty = Math.min(currentReceived, remainingExisting)
          finalReceivedByDetail.set(detail.detail_id, retainedQty)
          remainingExisting -= retainedQty
        }

        // If the target is higher than the existing total, apply the new
        // quantity only to the remaining capacity in a stable order.
        let remainingNew = targetReceived - [...finalReceivedByDetail.values()].reduce(
          (sum, value) => sum + value,
          0,
        )

        for (const detail of editableDetails) {
          const orderedQty = Math.max(0, Number(detail.ordered_qty) || 0)
          const currentReceived = Math.max(0, Number(detail.received_qty) || 0)
          const retainedQty = finalReceivedByDetail.get(detail.detail_id) || 0
          const extraCapacity = Math.max(orderedQty - retainedQty, 0)
          const extraQty = Math.min(remainingNew, extraCapacity)
          const appliedToOrder = retainedQty + extraQty
          const finalReceivedQty = appliedToOrder
          // Excess belongs to the aggregated line and is moved to stock once
          // below, not once for every order detail in the group.
          const excessQty = 0
          const missingQty = Math.max(orderedQty - finalReceivedQty, 0)
          const unitPrice = Number(detail.unit_price) || 0
          // Before the first import-fee confirmation an incomplete item is
          // still waiting for receipt, not a missing item. Existing missing
          // rows from older rounds remain protected and use the dedicated
          // late-receipt flow.
          // ออเดอร์ตกหล่นไม่อยู่ใต้การยืนยันค่านำเข้ารอบหลัก: ของยังไม่ครบ = รอของ
          const isSplitChild = Number(detail.split_parent_order_id || 0) > 0
          const feeConfirmed = !isSplitChild && confirmedProductIds.has(Number(detail.prod_id))
          const existingMissing =
            !isSplitChild && String(detail.arrival_status || '').toLowerCase() === 'missing'
          const existingDelayed =
            isSplitChild || String(detail.arrival_status || '').toLowerCase() === 'delayed'
          const arrivalStatus = finalReceivedQty >= orderedQty
            ? 'Arrived'
            : feeConfirmed || existingMissing
              ? 'Missing'
              : existingDelayed
                ? 'Delayed'
                : 'Pending'

          remainingNew -= extraQty

          if (finalReceivedQty !== currentReceived || excessQty > 0) {
            hasIntakeChange = true
          }

          await connection.query(
            `UPDATE order_details
             SET received_qty = ?, arrival_status = ?
             WHERE detail_id = ?`,
            [finalReceivedQty, arrivalStatus, detail.detail_id],
          )

          if (!orderSummaryMap.has(Number(detail.order_id))) {
            orderSummaryMap.set(Number(detail.order_id), {
              order_id: Number(detail.order_id),
              order_status: detail.order_status || 'Pending',
              order_date: detail.order_date,
              username: detail.username || '',
              full_name: detail.full_name || '',
              ordered_amount: 0,
              received_amount: 0,
              refund_amount: 0,
              items: [],
            })
          }

          const orderSummary = orderSummaryMap.get(Number(detail.order_id))
          const lineOrderedAmount = orderedQty * unitPrice
          const lineReceivedAmount = finalReceivedQty * unitPrice
          const lineRefundAmount = arrivalStatus === 'Missing' ? missingQty * unitPrice : 0

          orderSummary.ordered_amount += lineOrderedAmount
          orderSummary.received_amount += lineReceivedAmount
          orderSummary.refund_amount += lineRefundAmount
          orderSummary.items.push({
            detail_id: Number(detail.detail_id),
            prod_id: Number(detail.prod_id),
            flavor: detail.flavor || '',
            ordered_qty: orderedQty,
            received_qty: finalReceivedQty,
            excess_qty: excessQty,
            missing_qty: missingQty,
            unit_price: unitPrice,
            arrival_status: arrivalStatus,
          })

          detailResults.push({
            detail_id: Number(detail.detail_id),
            prod_id: Number(detail.prod_id),
            ordered_qty: orderedQty,
            received_qty: finalReceivedQty,
            excess_qty: excessQty,
            missing_qty: missingQty,
            unit_price: unitPrice,
            refund_amount: lineRefundAmount,
            arrival_status: arrivalStatus,
            order_id: Number(detail.order_id),
          })
        }

        const excessQtyForLine = Math.max(requestedReceived - targetReceived, 0)
        if (excessQtyForLine > 0) {
          hasIntakeChange = true
          totalExcessQty += excessQtyForLine

          // Store the excess once on the first detail of this product/flavor/price line.
          // The line can represent multiple customer orders, so duplicating it would
          // over-count the received excess in the intake history.
          const firstDetailId = Number(lineDetails[0]?.detail_id)
          const firstResult = detailResults.find((item) => item.detail_id === firstDetailId)
          if (firstResult) firstResult.excess_qty = excessQtyForLine

          const firstSummary = orderSummaryMap.get(Number(lineDetails[0]?.order_id))
          const firstSummaryItem = firstSummary?.items?.find(
            (item) => item.detail_id === firstDetailId,
          )
          if (firstSummaryItem) firstSummaryItem.excess_qty = excessQtyForLine
        }
        if (excessQtyForLine > 0 && moveExcessToStock) {
          const firstDetail = lineDetails[0]
          await adjustProductStock(
            connection,
            firstDetail.prod_id,
            excessQtyForLine,
            firstDetail.flavor,
          )
        }

      }

      const [statusRows] = await connection.query(
        `SELECT
           od.order_id,
           MAX(o.status) AS current_status,
           MAX(COALESCE(o.shipping_fee, 0)) AS shipping_fee,
           MAX(CASE WHEN LOWER(o.Order_type) = 'ready' THEN 1 ELSE 0 END) AS is_ready_order,
           COALESCE(SUM(od.qty * od.Price), 0) AS ordered_amount,
           COALESCE(SUM(COALESCE(od.received_qty, 0) * od.Price), 0) AS received_amount,
           COALESCE(SUM(
             CASE WHEN LOWER(COALESCE(od.arrival_status, 'Pending')) = 'missing'
               THEN (od.qty - COALESCE(od.received_qty, 0)) * od.Price
               ELSE 0
             END
           ), 0) AS refund_amount,
           SUM(CASE WHEN COALESCE(od.received_qty, 0) = 0 THEN 1 ELSE 0 END) AS missing_items,
           SUM(CASE WHEN COALESCE(od.received_qty, 0) > 0 AND COALESCE(od.received_qty, 0) < od.qty THEN 1 ELSE 0 END) AS partial_items,
           SUM(CASE WHEN COALESCE(od.received_qty, 0) >= od.qty THEN 1 ELSE 0 END) AS completed_items,
           COUNT(*) AS total_items
         FROM order_details od
         JOIN orders o ON o.order_id = od.order_id
         WHERE od.preorder_round_id = ?
           AND ${approvedFirstPaymentSql('o')}
         GROUP BY od.order_id`,
        [roundId],
      )

      for (const row of statusRows) {
        await connection.query(
          'UPDATE orders SET total_amount = ? WHERE order_id = ?',
          [
            Math.max(
              Number(row.ordered_amount) - Number(row.refund_amount) +
                (Number(row.is_ready_order) === 1 ? Number(row.shipping_fee || 0) : 0),
              0,
            ),
            row.order_id,
          ],
        )
      }

      for (const [orderId, summary] of orderSummaryMap.entries()) {
        const newStatus =
          summary.items.length > 0 && summary.items.every((item) => item.missing_qty === 0)
            ? 'Ready_to_Ship'
            : summary.items.length > 0 &&
                summary.items.every((item) => item.arrival_status === 'Missing')
              ? 'Missing'
              : 'Partially_Received'

        if (!hasIntakeChange) {
          continue
        }

        const [sessionResult] = await connection.query(
          `INSERT INTO inventory_intake_sessions
           (order_id, admin_user_id, expected_amount, received_amount, refund_amount, excess_stock_action, status, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            orderId,
            req.user?.id || null,
            summary.ordered_amount,
            summary.received_amount,
            summary.refund_amount,
            summary.items.some((item) => Number(item.excess_qty) > 0)
              ? moveExcessToStock
                ? 'moved_to_stock'
                : 'not_moved'
              : 'none',
            newStatus,
            note ? `ROUND #${roundId}${note ? ` · ${note}` : ''}` : `ROUND #${roundId}`,
          ],
        )

        for (const item of summary.items) {
          await connection.query(
            `INSERT INTO inventory_intake_session_items
             (intake_id, detail_id, prod_id, ordered_qty, received_qty, excess_qty, missing_qty, unit_price, refund_amount, arrival_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              sessionResult.insertId,
              item.detail_id,
              item.prod_id,
              item.ordered_qty,
              item.received_qty,
              item.excess_qty,
              item.missing_qty,
              item.unit_price,
              item.refund_amount || 0,
              item.arrival_status,
            ],
          )
        }
      }

      if (requestId && detailResults.length > 0) {
        const firstResult = detailResults[0]
        await connection.query(
          `INSERT INTO inventory_intake_receipts
             (request_id, detail_id, round_id, incoming_qty, applied_qty, admin_user_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            requestId,
            firstResult.detail_id,
            roundId,
            totalIncomingQty,
            detailResults.reduce((sum, item) => sum + Math.max(Number(item.received_qty) - Math.max(Number(detailRows.find((row) => Number(row.detail_id) === Number(item.detail_id))?.received_qty) || 0, 0), 0), 0),
            req.user?.id || null,
          ],
        )
      }

      await connection.commit()

      const orderedAmount = detailResults.reduce(
        (sum, item) => sum + item.ordered_qty * item.unit_price,
        0,
      )
      const receivedAmount = detailResults.reduce(
        (sum, item) => sum + item.received_qty * item.unit_price,
        0,
      )
      const refundAmount = detailResults.reduce((sum, item) => sum + item.refund_amount, 0)

      res.json({
        success: true,
        round_id: roundId,
        order_count: orderSummaryMap.size,
        ordered_amount: orderedAmount,
        received_amount: receivedAmount,
        refund_amount: refundAmount,
        excess_qty: totalExcessQty,
        incoming_qty: totalIncomingQty,
        excess_stock_action:
          totalExcessQty > 0 ? (moveExcessToStock ? 'moved_to_stock' : 'not_moved') : 'none',
        items: detailResults,
      })
    } catch (error) {
      await connection.rollback()
      console.error('[POST /api/admin/inventory-intake/rounds/:round_id/process]', error)
      sendServerError(res, error)
    } finally {
      connection.release()
    }
  },
)

// ─────────────────────────────────────────────
// POST /api/admin/inventory-intake/:order_id/process
// รับจำนวนสินค้าจริง, อัปเดตสต็อก, ลดยอดขาด และบันทึกผลตรวจรับ
// ─────────────────────────────────────────────
app.post(
  '/api/admin/inventory-intake/:order_id/process',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const orderId = Number(req.params.order_id)
    const payload = req.body || {}
    const receivedItems = Array.isArray(payload.items) ? payload.items : []
    const note = String(payload.note || '').trim()

    if (!orderId) {
      return res.status(400).json({ error: 'order_id is required' })
    }

    const connection = await pool.getConnection()

    try {
      await connection.beginTransaction()

      const [orderRows] = await connection.query(
        `SELECT o.order_id, o.user_id, o.total_amount, o.status, o.Order_type,
                ${approvedFirstPaymentSql('o')} AS first_payment_approved
         FROM orders o
         WHERE o.order_id = ?
         LIMIT 1`,
        [orderId],
      )

      if (orderRows.length === 0) {
        await connection.rollback()
        return res.status(404).json({ error: 'ไม่พบออเดอร์' })
      }

      const order = orderRows[0]

      // รับของเข้าได้เฉพาะออเดอร์ที่แอดมินอนุมัติสลิปชำระเงินครั้งที่ 1 แล้ว
      if (
        String(order.Order_type || '').toLowerCase() === 'preorder' &&
        Number(order.first_payment_approved) !== 1
      ) {
        await connection.rollback()
        return res.status(400).json({
          error: 'ยังรับของเข้าไม่ได้ เนื่องจากแอดมินยังไม่ได้อนุมัติสลิปชำระเงินของออเดอร์นี้',
        })
      }
      const [detailRows] = await connection.query(
        `SELECT
           od.detail_id,
           od.order_id,
           od.prod_id,
           od.flavor,
           od.Price AS unit_price,
           od.qty AS ordered_qty,
           COALESCE(od.received_qty, 0) AS received_qty,
           COALESCE(od.arrival_status, 'Pending') AS arrival_status,
           p.stock_qty AS stock_qty
         FROM order_details od
         LEFT JOIN products p ON p.prod_id = od.prod_id
         WHERE od.order_id = ?
         ORDER BY od.detail_id ASC`,
        [orderId],
      )

      if (detailRows.length === 0) {
        await connection.rollback()
        return res.status(400).json({ error: 'ไม่มีรายการสินค้าในออเดอร์นี้' })
      }

      const receivedMap = new Map(
        receivedItems.map((item) => [
          Number(item.detail_id),
          normalizeIntakeQuantity(item.received_qty, 0),
        ]),
      )

      // Flags for behavior: move excess to ready-to-ship stock; decrement preorder pool
      const moveExcessToStock =
        payload.move_excess_to_stock !== undefined ? Boolean(payload.move_excess_to_stock) : true

      const processResults = []
      let orderedAmount = 0
      let receivedAmount = 0
      let refundAmount = 0
      let allReceived = true
      let allMissing = true
      const splitOrderIds = []

      for (const detail of detailRows) {
        const orderedQty = Math.max(0, Number(detail.ordered_qty) || 0)
        const requestedReceived = receivedMap.has(Number(detail.detail_id))
          ? receivedMap.get(Number(detail.detail_id))
          : 0

        // appliedToOrder is the quantity counted toward fulfilling the order (capped to orderedQty)
        const appliedToOrder = Math.min(requestedReceived, orderedQty)
        const excessQty = Math.max(requestedReceived - appliedToOrder, 0)
        const missingQty = Math.max(orderedQty - appliedToOrder, 0)
        const unitPrice = Number(detail.unit_price) || 0
        const lineOrderedAmount = orderedQty * unitPrice
        const lineReceivedAmount = appliedToOrder * unitPrice
        const lineRefundAmount = missingQty * unitPrice
        const arrivalStatus = resolveIntakeStatus(orderedQty, appliedToOrder)
        const orderType = String(order.Order_type || '').toLowerCase()

        orderedAmount += lineOrderedAmount
        receivedAmount += lineReceivedAmount
        refundAmount += lineRefundAmount

        if (appliedToOrder < orderedQty) {
          allReceived = false
        }
        if (appliedToOrder > 0) {
          allMissing = false
        }
        // Update order detail received and status (record applied amount toward the order)
        await connection.query(
          `UPDATE order_details
             SET received_qty = ?, arrival_status = ?
             WHERE detail_id = ?`,
          [appliedToOrder, arrivalStatus, detail.detail_id],
        )

        // If the item is not fully received, ensure any previously-set import fee is cleared.
        if (appliedToOrder < orderedQty) {
          await connection.query(`UPDATE order_details SET Import_fee = 0 WHERE detail_id = ?`, [
            detail.detail_id,
          ])
          if (orderType === 'preorder') {
            splitOrderIds.push(Number(detail.detail_id))
          }
        }

        // Handle inventory movements:
        // - Preorder orders: no pool decrement (preorder is fulfilled after payment/round close)
        // - Ready orders: add appliedToOrder back into products.stock_qty (receive into warehouse)
        // - Excess (beyond ordered) can be optionally added to products.stock_qty
        if (orderType === 'preorder') {
          // For preorder, do not add appliedToOrder into products.stock_qty (it's allocated to orders)
          if (excessQty > 0 && moveExcessToStock) {
            await adjustProductStock(connection, detail.prod_id, excessQty, detail.flavor)
          }
        } else {
          // Ready-to-ship orders: receiving increases product stock by applied amount
          if (appliedToOrder > 0) {
            await adjustProductStock(connection, detail.prod_id, appliedToOrder, detail.flavor)
          }
          if (excessQty > 0 && moveExcessToStock) {
            await adjustProductStock(connection, detail.prod_id, excessQty, detail.flavor)
          }
        }

        processResults.push({
          detail_id: Number(detail.detail_id),
          prod_id: Number(detail.prod_id),
          ordered_qty: orderedQty,
          received_qty: appliedToOrder,
          excess_qty: excessQty,
          missing_qty: missingQty,
          unit_price: unitPrice,
          refund_amount: lineRefundAmount,
          arrival_status: arrivalStatus,
        })
      }

      let splitOrderId = null
      if (String(order.Order_type || '').toLowerCase() === 'preorder') {
        for (const detailId of splitOrderIds) {
          splitOrderId =
            (await splitDelayedItemsFromOrder(connection, orderId, detailId)) || splitOrderId
        }
      }

      const newStatus = resolveOrderStatusAfterIntake(order.status, allReceived, allMissing, true)
      const newTotalAmount = Math.max(Number(order.total_amount) - refundAmount, 0)

      await connection.query(
        `UPDATE orders
         SET total_amount = ?
         WHERE order_id = ?`,
        [newTotalAmount, orderId],
      )

      const [sessionResult] = await connection.query(
        `INSERT INTO inventory_intake_sessions
         (order_id, admin_user_id, expected_amount, received_amount, refund_amount, status, note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          req.user?.id || null,
          orderedAmount,
          receivedAmount,
          refundAmount,
          newStatus,
          note || null,
        ],
      )

      const intakeId = sessionResult.insertId

      for (const result of processResults) {
        await connection.query(
          `INSERT INTO inventory_intake_session_items
           (intake_id, detail_id, prod_id, ordered_qty, received_qty, excess_qty, missing_qty, unit_price, refund_amount, arrival_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            intakeId,
            result.detail_id,
            result.prod_id,
            result.ordered_qty,
            result.received_qty,
            result.excess_qty || 0,
            result.missing_qty,
            result.unit_price,
            result.refund_amount,
            result.arrival_status,
          ],
        )
      }

      await connection.commit()

      res.json({
        success: true,
        intake_id: intakeId,
        order_id: orderId,
        status: newStatus,
        ordered_amount: orderedAmount,
        received_amount: receivedAmount,
        refund_amount: refundAmount,
        split_order_id: splitOrderId,
        items: processResults,
      })
    } catch (error) {
      await connection.rollback()
      sendServerError(res, error)
    } finally {
      connection.release()
    }
  },
)

// ─────────────────────────────────────────────
// PATCH /api/admin/inventory-intake/item/:detail_id
// ปรับสถานะสินค้าที่ขาดระหว่างการรับสินค้าเข้า: คืนเงินหรือรอของ
// ─────────────────────────────────────────────
// POST /api/admin/inventory-intake/missing/:detail_id/receive
// Receive a previously confirmed missing item. This is intentionally separate
// from normal round intake so a fee edit or a normal retry cannot re-open the
// missing-item calculation.
app.post(
  '/api/admin/inventory-intake/missing/:detail_id/receive',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const detailId = Number(req.params.detail_id)
    const incomingQty = normalizeIntakeQuantity(
      req.body?.incoming_qty ?? req.body?.received_qty,
      0,
    )
    const requestId = String(req.body?.request_id || '').trim()

    if (!detailId || incomingQty <= 0) {
      return res.status(400).json({ error: 'detail_id and a positive incoming_qty are required' })
    }
    if (!requestId || requestId.length > 100) {
      return res.status(400).json({ error: 'request_id is required for an idempotent receipt' })
    }

    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()

      const [existingReceiptRows] = await connection.query(
        `SELECT receipt_id, applied_qty
         FROM inventory_intake_receipts
         WHERE detail_id = ? AND request_id = ?
         LIMIT 1
         FOR UPDATE`,
        [detailId, requestId],
      )
      if (existingReceiptRows.length > 0) {
        await connection.commit()
        return res.json({
          success: true,
          detail_id: detailId,
          applied_qty: Number(existingReceiptRows[0].applied_qty) || 0,
          already_applied: true,
        })
      }

      const [detailRows] = await connection.query(
        `SELECT od.detail_id, od.order_id, od.preorder_round_id AS round_id,
                od.prod_id, od.qty AS ordered_qty,
                COALESCE(od.received_qty, 0) AS received_qty,
                COALESCE(od.arrival_status, 'Pending') AS arrival_status,
                COALESCE(od.refund_status, 'pending') AS refund_status,
                od.Price AS unit_price,
                COALESCE(o.status, 'Pending') AS order_status,
                COALESCE(o.shipping_fee, 0) AS shipping_fee,
                LOWER(COALESCE(o.Order_type, '')) AS order_type,
                COALESCE(o.split_kind, '') AS split_kind
         FROM order_details od
         JOIN orders o ON o.order_id = od.order_id
         WHERE od.detail_id = ?
         LIMIT 1
         FOR UPDATE`,
        [detailId],
      )
      if (detailRows.length === 0) {
        await connection.rollback()
        return res.status(404).json({ error: 'order detail not found' })
      }

      const detail = detailRows[0]
      if (String(detail.split_kind || '').toLowerCase() === 'refund') {
        await connection.rollback()
        return res.status(409).json({ error: 'รายการนี้คืนเงินแล้ว ไม่สามารถรับเข้าเพิ่มได้' })
      }
      const currentArrival = String(detail.arrival_status).toLowerCase()
      if (!['missing', 'delayed'].includes(currentArrival)) {
        await connection.rollback()
        return res.status(409).json({ error: 'item is not marked as missing' })
      }
      if (String(detail.refund_status).toLowerCase() === 'paid') {
        await connection.rollback()
        return res.status(409).json({ error: 'cannot receive an item after its refund was paid' })
      }

      const orderedQty = Math.max(Number(detail.ordered_qty) || 0, 0)
      const currentReceivedQty = Math.min(Math.max(Number(detail.received_qty) || 0, 0), orderedQty)
      const outstandingQty = Math.max(orderedQty - currentReceivedQty, 0)
      if (outstandingQty <= 0) {
        await connection.rollback()
        return res.status(409).json({ error: 'no missing quantity remains' })
      }
      if (incomingQty > outstandingQty) {
        await connection.rollback()
        return res.status(400).json({
          error: 'incoming quantity exceeds the outstanding missing quantity',
          outstanding_qty: outstandingQty,
        })
      }

      const nextReceivedQty = currentReceivedQty + incomingQty
      const nextMissingQty = Math.max(orderedQty - nextReceivedQty, 0)
      const nextArrivalStatus = nextMissingQty === 0
        ? 'Arrived'
        : currentArrival === 'delayed' ? 'Delayed' : 'Missing'

      await connection.query(
        `UPDATE order_details
         SET received_qty = ?, arrival_status = ?
         WHERE detail_id = ?`,
        [nextReceivedQty, nextArrivalStatus, detailId],
      )
      await connection.query(
        `INSERT INTO inventory_intake_receipts
           (request_id, detail_id, round_id, incoming_qty, applied_qty, admin_user_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [requestId, detailId, detail.round_id || null, incomingQty, incomingQty, req.user?.id || null],
      )

      const [orderDetailRows] = await connection.query(
        `SELECT od.qty AS ordered_qty, COALESCE(od.received_qty, 0) AS received_qty,
                COALESCE(od.arrival_status, 'Pending') AS arrival_status,
                od.Price AS unit_price
         FROM order_details od
         WHERE od.order_id = ?`,
        [detail.order_id],
      )
      const orderedAmount = orderDetailRows.reduce(
        (sum, row) => sum + (Number(row.ordered_qty) || 0) * (Number(row.unit_price) || 0),
        0,
      )
      const missingAmount = orderDetailRows.reduce((sum, row) => {
        if (String(row.arrival_status || '').toLowerCase() !== 'missing') return sum
        return sum + Math.max(
          (Number(row.ordered_qty) || 0) - (Number(row.received_qty) || 0),
          0,
        ) * (Number(row.unit_price) || 0)
      }, 0)
      const allReceived = orderDetailRows.every(
        (row) => (Number(row.received_qty) || 0) >= (Number(row.ordered_qty) || 0),
      )
      const allMissing = orderDetailRows.length > 0 && orderDetailRows.every(
        (row) => String(row.arrival_status || '').toLowerCase() === 'missing',
      )
      const nextOrderStatus = resolveOrderStatusAfterIntake(
        detail.order_status,
        allReceived,
        allMissing,
      )

      await connection.query(
        `UPDATE orders
         SET total_amount = ?, status = ?
         WHERE order_id = ?`,
        [
          Math.max(
            orderedAmount - missingAmount +
              (String(detail.order_type || '') === 'ready' ? Number(detail.shipping_fee) || 0 : 0),
            0,
          ),
          nextOrderStatus,
          detail.order_id,
        ],
      )

      const [sessionResult] = await connection.query(
        `INSERT INTO inventory_intake_sessions
           (order_id, admin_user_id, expected_amount, received_amount, refund_amount, status, note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          detail.order_id,
          req.user?.id || null,
          orderedQty * (Number(detail.unit_price) || 0),
          incomingQty * (Number(detail.unit_price) || 0),
          nextMissingQty * (Number(detail.unit_price) || 0),
          nextOrderStatus,
          `MISSING_RECEIPT ${requestId}`,
        ],
      )
      await connection.query(
        `INSERT INTO inventory_intake_session_items
           (intake_id, detail_id, prod_id, ordered_qty, received_qty, missing_qty,
            unit_price, refund_amount, arrival_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sessionResult.insertId,
          detailId,
          detail.prod_id,
          orderedQty,
          nextReceivedQty,
          nextMissingQty,
          Number(detail.unit_price) || 0,
          nextMissingQty * (Number(detail.unit_price) || 0),
          nextArrivalStatus,
        ],
      )

      await connection.commit()
      return res.json({
        success: true,
        detail_id: detailId,
        order_id: Number(detail.order_id),
        applied_qty: incomingQty,
        received_qty: nextReceivedQty,
        missing_qty: nextMissingQty,
        arrival_status: nextArrivalStatus,
        order_status: nextOrderStatus,
        intake_id: sessionResult.insertId,
      })
    } catch (error) {
      await connection.rollback()
      if (error?.code === 'ER_DUP_ENTRY') {
        return res.json({ success: true, detail_id: detailId, already_applied: true })
      }
      sendServerError(res, error)
    } finally {
      connection.release()
    }
  },
)

// ─────────────────────────────────────────────
// คำนวณยอด/สถานะของออเดอร์ใหม่ หลังจากย้ายรายการขาดไปออเดอร์ตกหล่น
// ─────────────────────────────────────────────
async function recalculateOrderAfterShortageSplit(connection, orderId) {
  const [orderRows] = await connection.query(
    `SELECT status, COALESCE(shipping_fee, 0) AS shipping_fee,
            CASE WHEN LOWER(Order_type) = 'ready' THEN 1 ELSE 0 END AS is_ready_order
     FROM orders WHERE order_id = ? LIMIT 1`,
    [orderId],
  )
  if (orderRows.length === 0) return null
  const order = orderRows[0]

  const [orderDetails] = await connection.query(
    `SELECT od.qty AS ordered_qty, COALESCE(od.received_qty, 0) AS received_qty,
            COALESCE(od.arrival_status, 'Pending') AS arrival_status, od.Price AS unit_price
     FROM order_details od
     WHERE od.order_id = ?`,
    [orderId],
  )

  const orderedAmount = orderDetails.reduce(
    (sum, item) => sum + (Number(item.ordered_qty) || 0) * (Number(item.unit_price) || 0),
    0,
  )
  const refundAmount = orderDetails.reduce((sum, item) => {
    if (String(item.arrival_status || '').toLowerCase() !== 'missing') return sum
    const missingQty = Math.max((Number(item.ordered_qty) || 0) - (Number(item.received_qty) || 0), 0)
    return sum + missingQty * (Number(item.unit_price) || 0)
  }, 0)
  const allReceived = orderDetails.every(
    (item) => (Number(item.received_qty) || 0) >= (Number(item.ordered_qty) || 0),
  )
  const allMissing = orderDetails.length > 0 && orderDetails.every(
    (item) =>
      (Number(item.received_qty) || 0) === 0 &&
      String(item.arrival_status || '').toLowerCase() === 'missing',
  )
  const hasDelayedItems = orderDetails.some(
    (item) =>
      (Number(item.ordered_qty) || 0) > (Number(item.received_qty) || 0) &&
      String(item.arrival_status || '').toLowerCase() === 'delayed',
  )
  const lockedStatuses = ['shipped', 'delivered', 'cancelled']
  const newStatus = lockedStatuses.includes(String(order.status || '').toLowerCase())
    ? order.status
    : hasDelayedItems
      ? 'Delayed'
      : resolveOrderStatusAfterIntake(order.status, allReceived, allMissing)
  const totalAmount = Math.max(
    orderedAmount - refundAmount + (Number(order.is_ready_order) === 1 ? Number(order.shipping_fee) || 0 : 0),
    0,
  )

  await connection.query('UPDATE orders SET total_amount = ?, status = ? WHERE order_id = ?', [
    totalAmount,
    newStatus,
    orderId,
  ])

  return { order_id: Number(orderId), status: newStatus, total_amount: totalAmount }
}

// สร้างออเดอร์ตกหล่นใบใหม่ (ไม่ใช้ใบเดิมซ้ำ) เพื่อให้แยกได้หลายครั้ง: ตกหล่นครั้งที่ 1, 2, 3 ...
async function createDelayedChildOrder(connection, rootOrderId, splitSeq = 1) {
  const [rootRows] = await connection.query(
    `SELECT user_id, Order_type, deadline FROM orders WHERE order_id = ? LIMIT 1`,
    [rootOrderId],
  )
  if (rootRows.length === 0) throw new Error(`root order ${rootOrderId} not found`)
  const root = rootRows[0]

  const [insertResult] = await connection.query(
    `INSERT INTO orders
       (user_id, total_amount, status, Order_type, deadline, import_fee_total,
        split_parent_order_id, split_kind, split_seq)
     VALUES (?, 0, 'Delayed', ?, ?, 0, ?, 'delayed', ?)`,
    [root.user_id, root.Order_type, root.deadline || null, rootOrderId, splitSeq],
  )
  const childOrderId = Number(insertResult.insertId)

  const [shippingRows] = await connection.query(
    `SELECT name, phone, address, notes, Shipping_Carrier
     FROM shipping WHERE order_id = ? ORDER BY ship_id DESC LIMIT 1`,
    [rootOrderId],
  )
  if (shippingRows.length > 0) {
    const shipping = shippingRows[0]
    await connection.query(
      `INSERT INTO shipping (order_id, name, phone, address, notes, Shipping_Carrier)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [childOrderId, shipping.name, shipping.phone, shipping.address, shipping.notes, shipping.Shipping_Carrier],
    )
  }
  return childOrderId
}

// ─────────────────────────────────────────────
// POST /api/admin/inventory-intake/rounds/:round_id/split-missing
// เลือกหลายรายการ (รวมทั้งรอบ) แล้วตั้งเป็น "ตกหล่น" + แยกออกเป็นออเดอร์เพิ่ม
// body: { line_keys: string[], note?: string }
// ─────────────────────────────────────────────
app.post(
  '/api/admin/inventory-intake/rounds/:round_id/split-missing',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const roundId = Number(req.params.round_id)
    const lineKeys = Array.isArray(req.body?.line_keys)
      ? [...new Set(req.body.line_keys.map((key) => String(key || '').trim()).filter(Boolean))]
      : []

    if (!roundId) {
      return res.status(400).json({ error: 'round_id is required' })
    }
    if (lineKeys.length === 0) {
      return res.status(400).json({ error: 'กรุณาเลือกรายการสินค้าอย่างน้อย 1 รายการ' })
    }
    if (lineKeys.length > 500) {
      return res.status(400).json({ error: 'เลือกรายการมากเกินไป' })
    }

    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()

      const [roundRows] = await connection.query(
        `SELECT round_id, status FROM preorder_rounds WHERE round_id = ? LIMIT 1 FOR UPDATE`,
        [roundId],
      )
      if (roundRows.length === 0) {
        await connection.rollback()
        return res.status(404).json({ error: 'ไม่พบรอบพรีออเดอร์' })
      }
      if (String(roundRows[0].status || '').trim().toLowerCase() !== 'closed') {
        await connection.rollback()
        return res.status(400).json({ error: 'รอบนี้ยังไม่ปิด จึงยังแยกออเดอร์ตกหล่นไม่ได้' })
      }

      const [detailRows] = await connection.query(
        `SELECT od.detail_id, od.order_id, od.prod_id, od.flavor, od.pack_size,
                od.Price AS unit_price, od.qty AS ordered_qty,
                COALESCE(od.received_qty, 0) AS received_qty,
                COALESCE(od.arrival_status, 'Pending') AS arrival_status,
                COALESCE(o.split_parent_order_id, 0) AS split_parent_order_id,
                COALESCE(o.split_kind, '') AS split_kind,
                COALESCE(od.refund_status, 'pending') AS refund_status,
                od.item_type, od.preorder_round_id,
                p.prod_name AS product_name,
                EXISTS (
                  SELECT 1 FROM preorder_import_fee_confirmations pifc
                  WHERE pifc.round_id = od.preorder_round_id
                    AND pifc.prod_id = od.prod_id
                    AND pifc.fee_segment = 'Main'
                    AND pifc.confirmation_source = 'admin'
                ) AS fee_confirmed
         FROM order_details od
         JOIN orders o ON o.order_id = od.order_id
         LEFT JOIN products p ON p.prod_id = od.prod_id
         WHERE od.preorder_round_id = ?
           AND LOWER(o.Order_type) = 'preorder'
           AND ${approvedFirstPaymentSql('o')}
         ORDER BY o.order_id ASC, od.detail_id ASC
         FOR UPDATE`,
        [roundId],
      )

      const requestedKeys = new Set(lineKeys)
      const selectedDetails = detailRows.filter((detail) => {
        // รายการที่อยู่ในออเดอร์คืนเงินแล้ว ไม่เกี่ยวกับการแยกตกหล่น
        if (String(detail.split_kind || '').toLowerCase() === 'refund') return false
        const unitPrice = Number(detail.unit_price) || 0
        const lineKey = `${detail.prod_id}|${String(detail.flavor || '').trim()}|${String(detail.pack_size || '').trim()}|${unitPrice}`
        return requestedKeys.has(lineKey)
      })

      if (selectedDetails.length === 0) {
        await connection.rollback()
        return res.status(404).json({ error: 'ไม่พบรายการที่เลือกในรอบนี้ (ข้อมูลอาจเปลี่ยนไปแล้ว กรุณารีเฟรช)' })
      }

      // ออเดอร์หลักที่ยืนยันค่านำเข้าแล้ว = ต้องจัดการที่หน้าสินค้าขาด/ตกหล่น (ข้าม)
      // ส่วนรายการในออเดอร์ตกหล่นแยกต่อได้เสมอ (ยกเว้นที่โอนเงินคืนแล้ว)
      const blockedNames = new Set()

      const splitResults = []
      const touchedParentOrders = new Set()
      const childOrderIds = new Set()
      const childByRoot = new Map()
      let skippedCount = 0
      let movedQty = 0

      // การกดแยกแต่ละครั้ง = ตกหล่นครั้งใหม่ของรอบนี้ (ออเดอร์ตกหล่นเก่าที่ยังไม่มีเลข นับเป็นครั้งที่ 1)
      const [seqRows] = await connection.query(
        `SELECT MAX(COALESCE(o.split_seq, 1)) AS max_seq
         FROM orders o
         JOIN order_details od ON od.order_id = o.order_id
         WHERE od.preorder_round_id = ?
           AND COALESCE(o.split_parent_order_id, 0) > 0
           AND COALESCE(o.split_kind, 'delayed') <> 'refund'`,
        [roundId],
      )
      const splitSeq = seqRows[0]?.max_seq == null ? 1 : Number(seqRows[0].max_seq) + 1

      for (const detail of selectedDetails) {
        const orderedQty = Math.max(Number(detail.ordered_qty) || 0, 0)
        const receivedQty = Math.min(Math.max(Number(detail.received_qty) || 0, 0), orderedQty)
        const shortageQty = Math.max(orderedQty - receivedQty, 0)
        const arrival = String(detail.arrival_status || '').toLowerCase()

        const inSplitChild = Number(detail.split_parent_order_id) > 0
        if (shortageQty <= 0 || arrival === 'arrived') {
          skippedCount += 1
          continue
        }
        if (inSplitChild) {
          if (String(detail.refund_status || '').toLowerCase() === 'paid') {
            skippedCount += 1
            continue
          }
        } else if (Number(detail.fee_confirmed) === 1 || arrival === 'missing') {
          blockedNames.add(detail.product_name || `#${detail.prod_id}`)
          skippedCount += 1
          continue
        }

        // แยกได้หลายครั้ง: รายการที่อยู่ในออเดอร์ตกหล่นแล้วก็แยกต่อไปยังออเดอร์ตกหล่นใบใหม่ได้
        // ทุกใบผูกกับออเดอร์หลัก (root) เสมอ เพื่อให้ตรวจสลิปชำระเงินจากออเดอร์หลักได้
        const sourceOrderId = Number(detail.order_id)
        const rootOrderId = Number(detail.split_parent_order_id) > 0
          ? Number(detail.split_parent_order_id)
          : sourceOrderId
        if (!childByRoot.has(rootOrderId)) {
          childByRoot.set(rootOrderId, await createDelayedChildOrder(connection, rootOrderId, splitSeq))
        }
        const childOrderId = childByRoot.get(rootOrderId)
        const unitPrice = Number(detail.unit_price) || 0

        // ส่วนที่รับมาแล้วคงไว้ในออเดอร์เดิม ย้ายไปเฉพาะจำนวนที่ยังไม่มา
        if (receivedQty > 0) {
          await connection.query(
            `UPDATE order_details SET qty = ?, received_qty = ?, arrival_status = 'Arrived' WHERE detail_id = ?`,
            [receivedQty, receivedQty, detail.detail_id],
          )
        } else {
          await connection.query(
            `UPDATE order_details
             SET qty = 0, received_qty = 0, arrival_status = 'Arrived', Import_fee = 0
             WHERE detail_id = ?`,
            [detail.detail_id],
          )
        }

        const [insertResult] = await connection.query(
          `INSERT INTO order_details
             (order_id, prod_id, flavor, Price, qty, received_qty, arrival_status, Import_fee,
              item_type, preorder_round_id)
           VALUES (?, ?, ?, ?, ?, 0, 'Delayed', 0, ?, ?)`,
          [
            childOrderId,
            detail.prod_id,
            detail.flavor || null,
            unitPrice,
            shortageQty,
            detail.item_type || null,
            detail.preorder_round_id || roundId,
          ],
        )
        if (detail.pack_size) {
          await connection.query('UPDATE order_details SET pack_size = ? WHERE detail_id = ?', [
            detail.pack_size,
            insertResult.insertId,
          ])
        }

        await connection.query(
          `UPDATE inventory_intake_session_items
           SET arrival_status = 'Delayed', refund_amount = 0
           WHERE detail_id = ?`,
          [detail.detail_id],
        )

        touchedParentOrders.add(sourceOrderId)
        childOrderIds.add(childOrderId)
        movedQty += shortageQty
        splitResults.push({
          detail_id: Number(detail.detail_id),
          order_id: sourceOrderId,
          root_order_id: rootOrderId,
          split_order_id: childOrderId,
          new_detail_id: Number(insertResult.insertId),
          product_name: detail.product_name || '',
          flavor: detail.flavor || '',
          qty: shortageQty,
        })
      }

      if (splitResults.length === 0) {
        await connection.rollback()
        return res.status(blockedNames.size > 0 ? 409 : 400).json({
          error: blockedNames.size > 0
            ? `สินค้าต่อไปนี้ยืนยันค่านำเข้าแล้ว ต้องจัดการผ่านหน้าสินค้าขาด/ตกหล่น: ${[...blockedNames].join(', ')}`
            : 'รายการที่เลือกรับครบแล้ว ไม่มีจำนวนที่ต้องแยก',
        })
      }

      const parentOrders = []
      for (const orderId of touchedParentOrders) {
        let summary = await recalculateOrderAfterShortageSplit(connection, orderId)
        const [emptyRows] = await connection.query(
          `SELECT COALESCE(SUM(od.qty), 0) AS total_qty,
                  MAX(COALESCE(o.split_parent_order_id, 0)) AS split_parent_order_id
           FROM orders o LEFT JOIN order_details od ON od.order_id = o.order_id
           WHERE o.order_id = ?`,
          [orderId],
        )
        if (
          summary &&
          Number(emptyRows[0]?.total_qty || 0) === 0 &&
          !['shipped', 'delivered', 'cancelled'].includes(String(summary.status || '').toLowerCase())
        ) {
          // ออเดอร์ตกหล่นใบเก่าที่ย้ายของออกหมด = ปิดใบ, ออเดอร์หลักที่ย้ายออกหมด = รอของจากออเดอร์ตกหล่น
          const nextStatus = Number(emptyRows[0]?.split_parent_order_id || 0) > 0 ? 'Cancelled' : 'Delayed'
          await connection.query('UPDATE orders SET status = ?, total_amount = 0 WHERE order_id = ?', [
            nextStatus,
            orderId,
          ])
          summary = { ...summary, status: nextStatus, total_amount: 0 }
        }
        if (summary) parentOrders.push(summary)
      }

      // ออเดอร์ลูกที่ถูกสร้าง/เพิ่มรายการ: ปรับยอดให้ตรงกับรายการที่ย้ายมา
      for (const childId of childOrderIds) {
        await connection.query(
          `UPDATE orders o
           SET o.total_amount = (
             SELECT COALESCE(SUM(od.qty * od.Price), 0)
             FROM order_details od WHERE od.order_id = o.order_id
           )
           WHERE o.order_id = ?`,
          [childId],
        )
      }

      await connection.commit()

      res.json({
        success: true,
        round_id: roundId,
        split_count: splitResults.length,
        split_seq: splitSeq,
        skipped_count: skippedCount,
        moved_qty: movedQty,
        parent_order_count: touchedParentOrders.size,
        split_order_ids: [...childOrderIds],
        parent_orders: parentOrders,
        items: splitResults,
      })
    } catch (error) {
      await connection.rollback()
      console.error('[POST /api/admin/inventory-intake/rounds/:round_id/split-missing]', error)
      sendServerError(res, error)
    } finally {
      connection.release()
    }
  },
)

// ─────────────────────────────────────────────
// POST /api/admin/refunds/items
// คืนเงินหลายรายการพร้อมกัน — รายการที่คืนเงินจะถูก "แยกออกจากออเดอร์เดิม"
// ไปไว้ในออเดอร์คืนเงิน (split_kind = 'refund') ของออเดอร์หลักนั้น
// ส่วนรายการที่มาช้ายังอยู่ในออเดอร์ตกหล่น/ออเดอร์เดิมตามปกติ
// body: { detail_ids: number[], status: 'pending' | 'paid' }
//   pending = แยกออเดอร์ + แจ้งคืนเงิน (ยังไม่โอน)
//   paid    = แยกออเดอร์ (ถ้ายังไม่แยก) + บันทึกว่าโอนเงินคืนแล้ว
// ─────────────────────────────────────────────
async function getOrCreateRefundOrder(connection, rootOrderId, cache) {
  if (cache.has(rootOrderId)) return cache.get(rootOrderId)

  const [existingRows] = await connection.query(
    `SELECT order_id FROM orders
     WHERE split_parent_order_id = ? AND split_kind = 'refund'
     ORDER BY order_id DESC
     LIMIT 1
     FOR UPDATE`,
    [rootOrderId],
  )
  if (existingRows.length > 0) {
    const id = Number(existingRows[0].order_id)
    cache.set(rootOrderId, { order_id: id, created: false })
    return cache.get(rootOrderId)
  }

  const [rootRows] = await connection.query(
    `SELECT user_id, Order_type, deadline FROM orders WHERE order_id = ? LIMIT 1`,
    [rootOrderId],
  )
  if (rootRows.length === 0) throw new Error(`root order ${rootOrderId} not found`)
  const root = rootRows[0]

  const [insertResult] = await connection.query(
    `INSERT INTO orders
       (user_id, total_amount, status, Order_type, deadline, import_fee_total,
        split_parent_order_id, split_kind)
     VALUES (?, 0, 'Missing', ?, ?, 0, ?, 'refund')`,
    [root.user_id, root.Order_type, root.deadline || null, rootOrderId],
  )
  const refundOrderId = Number(insertResult.insertId)

  const [shippingRows] = await connection.query(
    `SELECT name, phone, address, notes, Shipping_Carrier
     FROM shipping WHERE order_id = ? ORDER BY ship_id DESC LIMIT 1`,
    [rootOrderId],
  )
  if (shippingRows.length > 0) {
    const shipping = shippingRows[0]
    await connection.query(
      `INSERT INTO shipping (order_id, name, phone, address, notes, Shipping_Carrier)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [refundOrderId, shipping.name, shipping.phone, shipping.address, shipping.notes, shipping.Shipping_Carrier],
    )
  }

  cache.set(rootOrderId, { order_id: refundOrderId, created: true })
  return cache.get(rootOrderId)
}

async function syncOrderRefundStatus(connection, orderId, adminUserId) {
  const [rows] = await connection.query(
    `SELECT qty AS ordered_qty, COALESCE(received_qty, 0) AS received_qty,
            COALESCE(arrival_status, 'Pending') AS arrival_status,
            COALESCE(refund_status, 'pending') AS refund_status
     FROM order_details WHERE order_id = ?`,
    [orderId],
  )
  const missingRows = rows.filter(
    (row) =>
      (Number(row.ordered_qty) || 0) > (Number(row.received_qty) || 0) &&
      String(row.arrival_status || '').toLowerCase() === 'missing',
  )
  const allPaid =
    missingRows.length > 0 &&
    missingRows.every((row) => String(row.refund_status || '').toLowerCase() === 'paid')
  await connection.query(
    `UPDATE orders
     SET refund_status = ?,
         refund_completed_at = CASE WHEN ? = 1 THEN COALESCE(refund_completed_at, NOW()) ELSE NULL END,
         refund_completed_by = CASE WHEN ? = 1 THEN COALESCE(refund_completed_by, ?) ELSE NULL END
     WHERE order_id = ?`,
    [allPaid ? 'paid' : 'pending', allPaid ? 1 : 0, allPaid ? 1 : 0, adminUserId || null, orderId],
  )
  return allPaid ? 'paid' : 'pending'
}

app.post('/api/admin/refunds/items', authenticateToken, requireAdmin, async (req, res) => {
  const detailIds = Array.isArray(req.body?.detail_ids)
    ? [...new Set(req.body.detail_ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))]
    : []
  const requestedStatus = String(req.body?.status || 'pending').trim().toLowerCase()

  if (detailIds.length === 0) {
    return res.status(400).json({ error: 'กรุณาเลือกรายการที่ต้องการคืนเงินอย่างน้อย 1 รายการ' })
  }
  if (detailIds.length > 500) {
    return res.status(400).json({ error: 'เลือกรายการมากเกินไป' })
  }
  if (!['pending', 'paid'].includes(requestedStatus)) {
    return res.status(400).json({ error: 'status must be pending or paid' })
  }

  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()

    const [detailRows] = await connection.query(
      `SELECT od.detail_id, od.order_id, od.prod_id, od.flavor, od.pack_size,
              od.Price AS unit_price, od.qty AS ordered_qty,
              COALESCE(od.received_qty, 0) AS received_qty,
              COALESCE(od.arrival_status, 'Pending') AS arrival_status,
              COALESCE(od.refund_status, 'pending') AS refund_status,
              od.item_type, od.preorder_round_id,
              COALESCE(o.split_parent_order_id, 0) AS split_parent_order_id,
              COALESCE(o.split_kind, '') AS split_kind,
              p.prod_name AS product_name
       FROM order_details od
       JOIN orders o ON o.order_id = od.order_id
       LEFT JOIN products p ON p.prod_id = od.prod_id
       WHERE od.detail_id IN (?)
       ORDER BY od.order_id ASC, od.detail_id ASC
       FOR UPDATE`,
      [detailIds],
    )

    if (detailRows.length === 0) {
      await connection.rollback()
      return res.status(404).json({ error: 'ไม่พบรายการที่เลือก' })
    }

    const refundOrderCache = new Map()
    const touchedOrders = new Set()
    const results = []
    const skipped = []
    let refundAmount = 0

    for (const detail of detailRows) {
      const orderedQty = Math.max(Number(detail.ordered_qty) || 0, 0)
      const receivedQty = Math.min(Math.max(Number(detail.received_qty) || 0, 0), orderedQty)
      const shortageQty = Math.max(orderedQty - receivedQty, 0)
      const unitPrice = Number(detail.unit_price) || 0
      const label = `${detail.product_name || `#${detail.prod_id}`}${detail.flavor ? ` (${detail.flavor})` : ''}`

      if (shortageQty <= 0) {
        skipped.push({ detail_id: Number(detail.detail_id), reason: 'ไม่มีจำนวนที่ขาด', label })
        continue
      }
      if (String(detail.refund_status || '').toLowerCase() === 'paid') {
        skipped.push({ detail_id: Number(detail.detail_id), reason: 'โอนเงินคืนแล้ว', label })
        continue
      }

      // อยู่ในออเดอร์คืนเงินแล้ว: แค่อัปเดตสถานะการโอน
      if (String(detail.split_kind).toLowerCase() === 'refund') {
        if (requestedStatus === 'paid') {
          await connection.query(
            `UPDATE order_details SET arrival_status = 'Missing', refund_status = 'paid' WHERE detail_id = ?`,
            [detail.detail_id],
          )
          touchedOrders.add(Number(detail.order_id))
          refundAmount += shortageQty * unitPrice
          results.push({
            detail_id: Number(detail.detail_id),
            source_order_id: Number(detail.order_id),
            refund_order_id: Number(detail.order_id),
            refund_detail_id: Number(detail.detail_id),
            qty: shortageQty,
            amount: shortageQty * unitPrice,
            label,
          })
        } else {
          skipped.push({ detail_id: Number(detail.detail_id), reason: 'แยกเป็นออเดอร์คืนเงินแล้ว', label })
        }
        continue
      }

      const sourceOrderId = Number(detail.order_id)
      const rootOrderId = Number(detail.split_parent_order_id) > 0
        ? Number(detail.split_parent_order_id)
        : sourceOrderId
      const refundOrder = await getOrCreateRefundOrder(connection, rootOrderId, refundOrderCache)

      // ออเดอร์เดิมเหลือเฉพาะจำนวนที่รับมาแล้ว (ถ้ามี)
      if (receivedQty > 0) {
        await connection.query(
          `UPDATE order_details
           SET qty = ?, received_qty = ?, arrival_status = 'Arrived', refund_status = 'pending'
           WHERE detail_id = ?`,
          [receivedQty, receivedQty, detail.detail_id],
        )
      } else {
        await connection.query(
          `UPDATE order_details
           SET qty = 0, received_qty = 0, arrival_status = 'Arrived', refund_status = 'pending', Import_fee = 0
           WHERE detail_id = ?`,
          [detail.detail_id],
        )
      }

      const [insertResult] = await connection.query(
        `INSERT INTO order_details
           (order_id, prod_id, flavor, Price, qty, received_qty, arrival_status, refund_status,
            Import_fee, item_type, preorder_round_id)
         VALUES (?, ?, ?, ?, ?, 0, 'Missing', ?, 0, ?, ?)`,
        [
          refundOrder.order_id,
          detail.prod_id,
          detail.flavor || null,
          unitPrice,
          shortageQty,
          requestedStatus,
          detail.item_type || null,
          detail.preorder_round_id || null,
        ],
      )
      if (detail.pack_size) {
        await connection.query('UPDATE order_details SET pack_size = ? WHERE detail_id = ?', [
          detail.pack_size,
          insertResult.insertId,
        ])
      }

      touchedOrders.add(sourceOrderId)
      touchedOrders.add(refundOrder.order_id)
      refundAmount += shortageQty * unitPrice
      results.push({
        detail_id: Number(detail.detail_id),
        source_order_id: sourceOrderId,
        refund_order_id: refundOrder.order_id,
        refund_detail_id: Number(insertResult.insertId),
        qty: shortageQty,
        amount: shortageQty * unitPrice,
        label,
      })
    }

    if (results.length === 0) {
      await connection.rollback()
      return res.status(400).json({
        error: 'ไม่มีรายการที่คืนเงินได้: ' + skipped.map((s) => `${s.label} (${s.reason})`).join(', '),
        skipped,
      })
    }

    const orders = []
    for (const orderId of touchedOrders) {
      let summary = await recalculateOrderAfterShortageSplit(connection, orderId)
      // ออเดอร์ที่ทุกรายการถูกย้ายไปคืนเงินหมดแล้ว (เหลือ qty 0) ไม่ควรขึ้นว่าพร้อมส่ง
      const [qtyRows] = await connection.query(
        `SELECT COALESCE(SUM(od.qty), 0) AS total_qty,
                MAX(COALESCE(o.split_parent_order_id, 0)) AS split_parent_order_id,
                MAX(COALESCE(o.split_kind, '')) AS split_kind
         FROM orders o LEFT JOIN order_details od ON od.order_id = o.order_id
         WHERE o.order_id = ?`,
        [orderId],
      )
      if (summary && Number(qtyRows[0]?.total_qty || 0) === 0 &&
          String(qtyRows[0]?.split_kind || '').toLowerCase() !== 'refund' &&
          !['shipped', 'delivered', 'cancelled'].includes(String(summary.status || '').toLowerCase())) {
        // ออเดอร์ตกหล่นที่ว่างแล้ว = ปิดใบ (ของย้ายไปออเดอร์คืนเงินหมดแล้ว)
        // ออเดอร์หลักที่ว่างแล้ว = Missing (เก็บไว้เพราะมีประวัติการชำระเงิน)
        const nextStatus = Number(qtyRows[0]?.split_parent_order_id || 0) > 0 ? 'Cancelled' : 'Missing'
        await connection.query(`UPDATE orders SET status = ?, total_amount = 0 WHERE order_id = ?`, [
          nextStatus,
          orderId,
        ])
        summary = { ...summary, status: nextStatus, total_amount: 0 }
      }
      const refundStatus = await syncOrderRefundStatus(connection, orderId, req.user?.id)
      if (summary) orders.push({ ...summary, refund_status: refundStatus })
    }

    await connection.commit()
    res.json({
      success: true,
      status: requestedStatus,
      refunded_count: results.length,
      refund_amount: refundAmount,
      refund_order_ids: [...new Set(results.map((r) => r.refund_order_id))],
      items: results,
      skipped,
      orders,
    })
  } catch (error) {
    await connection.rollback()
    console.error('[POST /api/admin/refunds/items]', error)
    sendServerError(res, error)
  } finally {
    connection.release()
  }
})

// PATCH /api/admin/refunds/orders/:order_id/status
// แจ้งคืนเงินหรือบันทึกการโอนเงินคืนเฉพาะรายการที่เลือก
// ─────────────────────────────────────────────
app.patch(
  '/api/admin/refunds/orders/:order_id/status',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const orderId = Number(req.params.order_id)
    const detailId = Number(req.body?.detail_id)
    const requestedStatus = String(req.body?.status || '').trim().toLowerCase()

    if (!orderId) {
      return res.status(400).json({ error: 'order_id is required' })
    }

    if (!detailId) {
      return res.status(400).json({ error: 'detail_id is required' })
    }

    if (!['pending', 'paid'].includes(requestedStatus)) {
      return res.status(400).json({ error: 'status must be pending or paid' })
    }

    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()

      const [orderRows] = await connection.query(
        `SELECT order_id, refund_status, refund_completed_at,
                COALESCE(split_parent_order_id, 0) AS split_parent_order_id
         FROM orders
         WHERE order_id = ?
         LIMIT 1`,
        [orderId],
      )

      if (orderRows.length === 0) {
        await connection.rollback()
        return res.status(404).json({ error: 'ไม่พบออเดอร์นี้' })
      }

      const [detailRows] = await connection.query(
        `SELECT detail_id, preorder_round_id AS round_id, prod_id,
                qty AS ordered_qty, COALESCE(received_qty, 0) AS received_qty,
                COALESCE(arrival_status, 'Pending') AS arrival_status,
                COALESCE(refund_status, 'pending') AS refund_status, Price AS unit_price
         FROM order_details
         WHERE order_id = ? AND detail_id = ?
         LIMIT 1`,
        [orderId, detailId],
      )

      if (detailRows.length === 0) {
        await connection.rollback()
        return res.status(404).json({ error: 'ไม่พบรายการสินค้านี้ในออเดอร์' })
      }

      const detail = detailRows[0]
      const missingQty = Math.max(
        (Number(detail.ordered_qty) || 0) - (Number(detail.received_qty) || 0),
        0,
      )
      const refundAmount = missingQty * (Number(detail.unit_price) || 0)
      const currentArrivalStatus = String(detail.arrival_status || '').toLowerCase()
      const currentRefundStatus = String(detail.refund_status || '').toLowerCase()

      const [confirmationRows] = await connection.query(
        `SELECT confirmation_source
         FROM preorder_import_fee_confirmations
         WHERE round_id = ? AND prod_id = ? AND fee_segment = 'Main'
         LIMIT 1`,
        [detail.round_id, detail.prod_id],
      )
      const hasAdminConfirmation = confirmationRows.some(
        (row) => String(row.confirmation_source || '').toLowerCase() === 'admin',
      )
      // รายการตกหล่น (แยกเป็นออเดอร์ตกหล่น / สถานะรอของ) คืนเงินได้เลย ไม่ต้องรอยืนยันค่านำเข้า
      const isSplitShortage =
        currentArrivalStatus === 'delayed' ||
        Number(orderRows[0].split_parent_order_id || 0) > 0
      if (
        requestedStatus === 'pending' &&
        currentArrivalStatus !== 'missing' &&
        !hasAdminConfirmation &&
        !isSplitShortage
      ) {
        await connection.rollback()
        return res.status(409).json({ error: 'import fee must be confirmed before refund handling' })
      }

      if (missingQty <= 0) {
        await connection.rollback()
        return res.status(400).json({ error: 'รายการนี้ไม่มีสินค้าขาด จึงไม่สามารถคืนเงินได้' })
      }

      if (requestedStatus === 'paid' && currentArrivalStatus !== 'missing') {
        await connection.rollback()
        return res.status(400).json({ error: 'กรุณาแจ้งคืนเงินรายการนี้ก่อนบันทึกว่าโอนแล้ว' })
      }

      if (requestedStatus === 'pending' && currentRefundStatus === 'paid') {
        await connection.rollback()
        return res.status(400).json({ error: 'รายการนี้บันทึกว่าโอนเงินแล้ว' })
      }

      if (requestedStatus === 'pending') {
        // Mark only the selected item as Missing.
        await connection.query(
          `UPDATE order_details
           SET arrival_status = 'Missing', refund_status = 'pending'
           WHERE detail_id = ? AND order_id = ?`,
          [detailId, orderId],
        )

        // Keep intake history consistent when a round was already processed.
        await connection.query(
          `UPDATE inventory_intake_session_items
           SET arrival_status = 'Missing',
               refund_amount = missing_qty * unit_price
           WHERE detail_id = ?`,
          [detailId],
        )
      } else {
        // Record payment only for the selected missing item.
        await connection.query(
          `UPDATE order_details
           SET refund_status = 'paid'
           WHERE detail_id = ? AND order_id = ?`,
          [detailId, orderId],
        )
      }

      const [refundRows] = await connection.query(
        `SELECT qty AS ordered_qty, COALESCE(received_qty, 0) AS received_qty,
                COALESCE(arrival_status, 'Pending') AS arrival_status,
                COALESCE(refund_status, 'pending') AS refund_status
         FROM order_details
         WHERE order_id = ?`,
        [orderId],
      )
      const shortageRows = refundRows.filter((row) => {
        const rowMissingQty = Math.max(
          (Number(row.ordered_qty) || 0) - (Number(row.received_qty) || 0),
          0,
        )
        return rowMissingQty > 0
      })
      const allRefundsPaid =
        shortageRows.length > 0 &&
        shortageRows.every(
          (row) =>
            String(row.arrival_status || '').toLowerCase() === 'missing' &&
            String(row.refund_status || '').toLowerCase() === 'paid',
        )
      const hasDelayedShortage = shortageRows.some(
        (row) => String(row.arrival_status || '').toLowerCase() === 'delayed',
      )
      const nextOrderStatus = hasDelayedShortage ? 'Delayed' : 'Missing'
      const refundAmountToDeduct =
        requestedStatus === 'pending' && currentArrivalStatus !== 'missing' ? refundAmount : 0

      await connection.query(
        `UPDATE orders
         SET refund_status = ?,
             total_amount = GREATEST(COALESCE(total_amount, 0) - ?, 0),
             status = ?,
             refund_completed_at = ?,
             refund_completed_by = ?
         WHERE order_id = ?`,
        [
          allRefundsPaid ? 'paid' : 'pending',
          refundAmountToDeduct,
          nextOrderStatus,
          allRefundsPaid ? new Date() : null,
          allRefundsPaid ? req.user?.id || null : null,
          orderId,
        ],
      )

      await connection.commit()
      res.json({
        success: true,
        order_id: orderId,
        detail_id: detailId,
        refund_status: requestedStatus,
        refund_amount: refundAmount,
        refund_completed_at: allRefundsPaid ? new Date().toISOString() : null,
        already_applied: currentRefundStatus === 'paid',
      })
    } catch (error) {
      await connection.rollback()
      console.error('[PATCH /api/admin/refunds/orders/:order_id/status]', error)
      sendServerError(res, error)
    } finally {
      connection.release()
    }
  },
)

app.patch(
  '/api/admin/inventory-intake/item/:detail_id',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const detailId = Number(req.params.detail_id)
    const action = String(req.body?.action || '')
      .trim()
      .toLowerCase()

    if (!detailId) {
      return res.status(400).json({ error: 'detail_id is required' })
    }

    if (!['refund', 'delay'].includes(action)) {
      return res.status(400).json({ error: 'action must be refund or delay' })
    }

    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()

      const [detailRows] = await connection.query(
        `SELECT od.detail_id, od.order_id, od.preorder_round_id AS round_id, od.prod_id,
                od.qty AS ordered_qty, COALESCE(od.received_qty, 0) AS received_qty,
                od.Price AS unit_price, COALESCE(od.arrival_status, 'Pending') AS arrival_status,
                o.status AS order_status,
                o.shipping_fee AS shipping_fee,
                CASE WHEN LOWER(o.Order_type) = 'ready' THEN 1 ELSE 0 END AS is_ready_order
         FROM order_details od
         JOIN orders o ON o.order_id = od.order_id
         WHERE od.detail_id = ?
         LIMIT 1`,
        [detailId],
      )

      if (detailRows.length === 0) {
        await connection.rollback()
        return res.status(404).json({ error: 'ไม่พบรายการสินค้านี้' })
      }

      const detail = detailRows[0]
      const orderId = Number(detail.order_id)
      const targetStatus = action === 'refund' ? 'Missing' : 'Delayed'

      const [confirmationRows] = await connection.query(
        `SELECT 1
         FROM preorder_import_fee_confirmations
         WHERE round_id = ? AND prod_id = ? AND fee_segment = 'Main'
           AND confirmation_source = 'admin'
         LIMIT 1`,
        [detail.round_id, detail.prod_id],
      )
      if (
        action === 'delay' &&
        (
          confirmationRows.length > 0 ||
          String(detail.arrival_status || '').toLowerCase() === 'missing'
        )
      ) {
        await connection.rollback()
        return res.status(409).json({ error: 'confirmed missing items must use the missing-receipt flow' })
      }

      const missingQty = Math.max(
        (Number(detail.ordered_qty) || 0) - (Number(detail.received_qty) || 0),
        0,
      )
      if (missingQty <= 0) {
        await connection.rollback()
        return res.status(400).json({ error: 'รายการนี้ไม่มีสินค้าขาด จึงไม่สามารถคืนเงินได้' })
      }

      // กดซ้ำได้โดยไม่ทำให้ข้อมูลเสียหาย
      if (String(detail.arrival_status || '').toLowerCase() === targetStatus.toLowerCase()) {
        await connection.rollback()
        return res.json({
          success: true,
          detail_id: detailId,
          order_id: orderId,
          action: targetStatus,
          refund_amount: missingQty * (Number(detail.unit_price) || 0),
          order_status: detail.order_status,
          already_applied: true,
        })
      }

      await connection.query(
        `UPDATE order_details
         SET arrival_status = ?,
             refund_status = CASE WHEN ? = 'Missing' THEN 'pending' ELSE refund_status END
         WHERE detail_id = ?`,
        [targetStatus, targetStatus, detailId],
      )

      let delayedSplitOrderId = null
      if (targetStatus === 'Delayed') {
        delayedSplitOrderId = await splitDelayedItemsFromOrder(connection, orderId, detailId)
      }

      const [orderDetails] = await connection.query(
        `SELECT od.qty AS ordered_qty, COALESCE(od.received_qty, 0) AS received_qty,
                COALESCE(od.arrival_status, 'Pending') AS arrival_status, od.Price AS unit_price
         FROM order_details od
         WHERE od.order_id = ?`,
        [orderId],
      )

      const orderedAmount = orderDetails.reduce(
        (sum, item) => sum + (Number(item.ordered_qty) || 0) * (Number(item.unit_price) || 0),
        0,
      )

      const refundAmount = orderDetails.reduce((sum, item) => {
        const itemMissingQty = Math.max(
          (Number(item.ordered_qty) || 0) - (Number(item.received_qty) || 0),
          0,
        )
        return (
          sum +
          (String(item.arrival_status || 'Pending').toLowerCase() === 'missing'
            ? itemMissingQty * (Number(item.unit_price) || 0)
            : 0)
        )
      }, 0)

      const allReceived = orderDetails.every(
        (item) => (Number(item.received_qty) || 0) >= (Number(item.ordered_qty) || 0),
      )
      const allMissing = orderDetails.every(
        (item) =>
          (Number(item.received_qty) || 0) === 0 &&
          String(item.arrival_status || 'Pending').toLowerCase() === 'missing',
      )
      const hasDelayedItems = orderDetails.some(
        (item) =>
          (Number(item.ordered_qty) || 0) > (Number(item.received_qty) || 0) &&
          String(item.arrival_status || 'Pending').toLowerCase() === 'delayed',
      )
      const newStatus = hasDelayedItems
        ? 'Delayed'
        : resolveOrderStatusAfterIntake(detail.order_status, allReceived, allMissing)

      await connection.query(`UPDATE orders SET total_amount = ?, status = ? WHERE order_id = ?`, [
        Math.max(
          orderedAmount - refundAmount +
            (Number(detail.is_ready_order) === 1 ? Number(detail.shipping_fee || 0) : 0),
          0,
        ),
        newStatus,
        orderId,
      ])

      await connection.query(
        `UPDATE inventory_intake_session_items
         SET arrival_status = ?, refund_amount = CASE WHEN ? = 'Missing' THEN missing_qty * unit_price ELSE 0 END
         WHERE detail_id = ?`,
        [targetStatus, targetStatus, detailId],
      )

      await connection.commit()

      res.json({
        success: true,
        detail_id: detailId,
        order_id: orderId,
        action: targetStatus,
        split_order_id: delayedSplitOrderId,
        refund_amount: refundAmount,
        order_status: newStatus,
        total_amount: Math.max(orderedAmount - refundAmount, 0),
      })
    } catch (error) {
      await connection.rollback()
      sendServerError(res, error)
    } finally {
      connection.release()
    }
  },
)

// ─────────────────────────────────────────────
// GET /api/dashboard/overview
// ส่วนหลัก dashboard data
// ─────────────────────────────────────────────
app.get('/api/dashboard/overview', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    // KPI: จำนวนสินค้า หมวด สต็อก ฯลฯ
    const [productCountRows] = await pool.query('SELECT COUNT(*) AS total FROM products')
    const totalProducts = Number(productCountRows?.[0]?.total) || 0

    const [categoryCountRows] = await pool.query('SELECT COUNT(*) AS total FROM categories')
    const totalCategories = Number(categoryCountRows?.[0]?.total) || 0

    const [stockRows] = await pool.query('SELECT SUM(stock_qty) AS total FROM products')
    const totalStockUnits = Number(stockRows?.[0]?.total) || 0

    const [inventoryValueRows] = await pool.query(
      'SELECT SUM(stock_qty * base_price) AS total FROM products',
    )
    const inventoryValue = Number(inventoryValueRows?.[0]?.total) || 0

    const [lowStockRows] = await pool.query(
      'SELECT COUNT(*) AS total FROM products WHERE stock_qty <= 8',
    )
    const lowStockCount = Number(lowStockRows?.[0]?.total) || 0

    const [severeLowStockRows] = await pool.query(
      'SELECT COUNT(*) AS total FROM products WHERE stock_qty <= 2',
    )
    const severeLowStockCount = Number(severeLowStockRows?.[0]?.total) || 0

    const [orderCountRows] = await pool.query('SELECT COUNT(*) AS total FROM orders')
    const orderCount = Number(orderCountRows?.[0]?.total) || 0

    const kpi = {
      totalProducts,
      totalCategories,
      totalStockUnits,
      inventoryValue,
      lowStockCount,
      severeLowStockCount,
      orderCount,
    }

    const thresholds = {
      lowStock: 8,
      severeLowStock: 2,
    }

    // Chart data: สต็อกรายหมวดหมู่
    const [categoryStockRows] = await pool.query(
      `
      SELECT
        c.cat_name AS label,
        SUM(p.stock_qty) AS value
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      GROUP BY c.cat_id, c.cat_name
      ORDER BY value DESC
      `,
    )

    const byCategoryStock = categoryStockRows.map((row) => ({
      label: row.label || 'ไม่มีหมวดหมู่',
      value: Number(row.value) || 0,
    }))

    // Chart data: มูลค่าสต็อกรายหมวดหมู่
    const [categoryValueRows] = await pool.query(
      `
      SELECT
        c.cat_name AS label,
        SUM(p.stock_qty * p.base_price) AS value
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      GROUP BY c.cat_id, c.cat_name
      ORDER BY value DESC
      `,
    )

    const byCategoryValue = categoryValueRows.map((row) => ({
      label: row.label || 'ไม่มีหมวดหมู่',
      value: Number(row.value) || 0,
    }))

    // Chart data: สินค้าเสี่ยง/ใกล้หมดรายหมวดหมู่
    const [categoryLowStockRows] = await pool.query(
      `
      SELECT
        c.cat_name AS label,
        COUNT(*) AS value
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      WHERE p.stock_qty <= 8
      GROUP BY c.cat_id, c.cat_name
      ORDER BY value DESC
      `,
    )

    const byCategoryLowStock = categoryLowStockRows.map((row) => ({
      label: row.label || 'ไม่มีหมวดหมู่',
      value: Number(row.value) || 0,
    }))

    // Chart data: ยอดขายรายคำสั่งซื้อ (top 5)
    const [recentOrdersRows] = await pool.query(
      `
      SELECT
        CONCAT('Order #', o.order_id) AS label,
        SUM(o.total_amount) AS value
      FROM orders o
      GROUP BY o.order_id
      ORDER BY o.order_id DESC
      LIMIT 5
      `,
    )

    const byRecentOrders = recentOrdersRows.map((row) => ({
      label: row.label || 'ไม่มีออเดอร์',
      value: Number(row.value) || 0,
    }))

    // Chart data: รายได้จากออเดอร์ที่ชำระเงินแล้ว แยกตามประเภทออเดอร์
    const [orderTypeRevenueRows] = await pool.query(
      `
      SELECT
        CASE
          WHEN LOWER(o.Order_type) = 'ready' THEN 'พร้อมส่ง'
          WHEN LOWER(o.Order_type) = 'preorder' THEN 'พรีออเดอร์'
        END AS label,
        SUM(o.total_amount) AS value
      FROM orders o
      WHERE LOWER(o.Order_type) IN ('ready', 'preorder')
        AND REPLACE(LOWER(o.status), '_', ' ') IN ('paid', 'ready to ship', 'shipped', 'delivered')
      GROUP BY LOWER(o.Order_type)
      ORDER BY value DESC
      `,
    )

    const byOrderTypeRevenue = orderTypeRevenueRows.map((row) => ({
      label: row.label || 'ไม่ระบุประเภท',
      value: Number(row.value) || 0,
    }))

    // ล่าสุด 10 สินค้า
    const [latestProductsRows] = await pool.query(
      `
      SELECT
        p.prod_id AS id,
        p.prod_name AS name,
        p.sku,
        c.cat_id AS categoryId,
        c.cat_name AS categoryName,
        p.stock_qty AS stock,
        p.base_price AS basePrice
      FROM products p
      LEFT JOIN categories c ON c.cat_id = p.cat_id
      ORDER BY p.prod_id DESC
      LIMIT 10
      `,
    )

    const latestProducts = latestProductsRows.map((row) => ({
      id: row.id,
      name: row.name || '-',
      sku: row.sku || '',
      categoryId: row.categoryId,
      categoryName: row.categoryName || '-',
      stock: Number(row.stock) || 0,
      basePrice: Number(row.basePrice) || 0,
      imageUrls: [],
    }))

    const charts = {
      byCategoryStock,
      byCategoryValue,
      byCategoryLowStock,
      byRecentOrders,
      byOrderTypeRevenue,
    }

    res.json({
      kpi,
      thresholds,
      charts,
      latestProducts,
    })
  } catch (error) {
    sendServerError(res, error)
  }
})

// ─────────────────────────────────────────────
// GET /api/admin/user-stats
// ดึงจำนวน Users และ Admins ทั้งหมด
// ─────────────────────────────────────────────
app.get('/api/admin/user-stats', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    const [userCountRows] = await pool.query(
      'SELECT role, COUNT(*) AS count FROM accounts GROUP BY role',
    )

    let totalUsers = 0
    let totalAdmins = 0

    for (const row of userCountRows) {
      if (row.role?.toLowerCase() === 'user') {
        totalUsers = Number(row.count) || 0
      } else if (row.role?.toLowerCase() === 'admin') {
        totalAdmins = Number(row.count) || 0
      }
    }

    res.json({
      totalUsers,
      totalAdmins,
      totalAccounts: totalUsers + totalAdmins,
    })
  } catch (error) {
    sendServerError(res, error)
  }
})

// ─────────────────────────────────────────────
// GET /api/admin/unpaid-preorder-history
// ประวัติออเดอร์พรีออเดอร์ที่หมดเวลาชำระ
// ─────────────────────────────────────────────
app.get(
  '/api/admin/unpaid-preorder-history',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    try {
      const search = String(req.query.search || '').trim()
      const roundId = Number(req.query.roundId)
      const fromDate = String(req.query.fromDate || '').trim()
      const toDate = String(req.query.toDate || '').trim()
      const repeatOnly = String(req.query.repeatOnly || '').toLowerCase() === 'true'
      const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1)
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 20))

      const conditions = []
      const params = []
      if (search) {
        const pattern = `%${search}%`
        conditions.push(
          '(h.customer_name LIKE ? OR h.customer_username LIKE ? OR CAST(h.user_id AS CHAR) LIKE ? OR CAST(h.original_order_id AS CHAR) LIKE ?)',
        )
        params.push(pattern, pattern, pattern, pattern)
      }
      if (Number.isInteger(roundId) && roundId > 0) {
        conditions.push('h.preorder_round_id = ?')
        params.push(roundId)
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
        conditions.push('h.payment_deadline >= ?')
        params.push(`${fromDate} 00:00:00`)
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
        conditions.push('h.payment_deadline < DATE_ADD(?, INTERVAL 1 DAY)')
        params.push(`${toDate} 00:00:00`)
      }
      if (repeatOnly) {
        conditions.push(
          'h.user_id IN (SELECT repeated.user_id FROM unpaid_preorder_orders repeated WHERE repeated.user_id IS NOT NULL GROUP BY repeated.user_id HAVING COUNT(*) > 1)',
        )
      }
      const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

      const [[summaryRows], [countRows], [roundRows]] = await Promise.all([
        pool.query(
          `SELECT COUNT(*) AS order_count,
                  COALESCE(SUM(total_amount), 0) AS unpaid_total,
                  COUNT(DISTINCT user_id) AS customer_count
           FROM unpaid_preorder_orders`,
        ),
        pool.query(
          `SELECT COUNT(*) AS total
           FROM unpaid_preorder_orders h ${whereSql}`,
          params,
        ),
        pool.query(
          `SELECT preorder_round_id AS round_id,
                  COALESCE(preorder_round_name, CONCAT('รอบ #', preorder_round_id)) AS round_name
           FROM unpaid_preorder_orders
           WHERE preorder_round_id IS NOT NULL
           GROUP BY preorder_round_id, preorder_round_name
           ORDER BY preorder_round_id DESC`,
        ),
      ])
      const total = Number(countRows[0]?.total) || 0
      const offset = (page - 1) * pageSize
      const [orders] = await pool.query(
        `SELECT h.history_id, h.original_order_id, h.user_id, h.customer_name,
                h.customer_username, h.preorder_round_id, h.preorder_round_name,
                h.order_date, h.payment_deadline, h.archived_at, h.total_amount,
                h.status_before,
                (SELECT COUNT(*) FROM unpaid_preorder_orders repeat_order
                 WHERE repeat_order.user_id = h.user_id) AS customer_unpaid_count
         FROM unpaid_preorder_orders h ${whereSql}
         ORDER BY h.archived_at DESC, h.history_id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )

      let itemsByHistory = {}
      if (orders.length) {
        const ids = orders.map((order) => Number(order.history_id))
        const [items] = await pool.query(
          `SELECT history_id, prod_id, product_name, flavor, quantity,
                  unit_price, line_total, preorder_round_id
           FROM unpaid_preorder_order_items
           WHERE history_id IN (${ids.map(() => '?').join(',')})
           ORDER BY history_item_id ASC`,
          ids,
        )
        itemsByHistory = items.reduce((result, item) => {
          const id = Number(item.history_id)
          if (!result[id]) result[id] = []
          result[id].push({
            prod_id: item.prod_id == null ? null : Number(item.prod_id),
            product_name: item.product_name,
            flavor: item.flavor || '',
            quantity: Number(item.quantity) || 0,
            unit_price: Number(item.unit_price) || 0,
            line_total: Number(item.line_total) || 0,
            preorder_round_id: item.preorder_round_id == null ? null : Number(item.preorder_round_id),
          })
          return result
        }, {})
      }

      res.json({
        summary: {
          order_count: Number(summaryRows[0]?.order_count) || 0,
          unpaid_total: Number(summaryRows[0]?.unpaid_total) || 0,
          customer_count: Number(summaryRows[0]?.customer_count) || 0,
        },
        rounds: roundRows.map((round) => ({
          round_id: Number(round.round_id),
          round_name: round.round_name,
        })),
        orders: orders.map((order) => ({
          ...order,
          history_id: Number(order.history_id),
          original_order_id: Number(order.original_order_id),
          user_id: order.user_id == null ? null : Number(order.user_id),
          preorder_round_id: order.preorder_round_id == null ? null : Number(order.preorder_round_id),
          total_amount: Number(order.total_amount) || 0,
          customer_unpaid_count: Number(order.customer_unpaid_count) || 0,
          items: itemsByHistory[Number(order.history_id)] || [],
        })),
        pagination: { page, pageSize, total, pageCount: Math.ceil(total / pageSize) },
      })
    } catch (error) {
      sendServerError(res, error)
    }
  },
)

app.get(
  '/api/admin/unpaid-preorder-history/:historyId',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const historyId = Number(req.params.historyId)
    if (!Number.isInteger(historyId) || historyId <= 0) {
      return res.status(400).json({ message: 'รหัสประวัติไม่ถูกต้อง' })
    }
    try {
      const [rows] = await pool.query(
        `SELECT h.*,
                (SELECT COUNT(*) FROM unpaid_preorder_orders repeated
                 WHERE repeated.user_id = h.user_id) AS customer_unpaid_count
         FROM unpaid_preorder_orders h
         WHERE h.history_id = ?
         LIMIT 1`,
        [historyId],
      )
      if (!rows.length) return res.status(404).json({ message: 'ไม่พบประวัติออเดอร์' })
      const [items] = await pool.query(
        `SELECT prod_id, product_name, flavor, quantity, unit_price,
                line_total, preorder_round_id
         FROM unpaid_preorder_order_items
         WHERE history_id = ?
         ORDER BY history_item_id ASC`,
        [historyId],
      )
      res.json({
        order: {
          ...rows[0],
          history_id: Number(rows[0].history_id),
          original_order_id: Number(rows[0].original_order_id),
          user_id: rows[0].user_id == null ? null : Number(rows[0].user_id),
          preorder_round_id:
            rows[0].preorder_round_id == null ? null : Number(rows[0].preorder_round_id),
          total_amount: Number(rows[0].total_amount) || 0,
          customer_unpaid_count: Number(rows[0].customer_unpaid_count) || 0,
          items: items.map((item) => ({
            ...item,
            prod_id: item.prod_id == null ? null : Number(item.prod_id),
            quantity: Number(item.quantity) || 0,
            unit_price: Number(item.unit_price) || 0,
            line_total: Number(item.line_total) || 0,
          })),
        },
      })
    } catch (error) {
      sendServerError(res, error)
    }
  },
)

app.patch(
  '/api/admin/unpaid-preorder-history/:historyId/note',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    const historyId = Number(req.params.historyId)
    const note = req.body?.admin_note == null ? '' : String(req.body.admin_note)
    if (!Number.isInteger(historyId) || historyId <= 0) {
      return res.status(400).json({ message: 'รหัสประวัติไม่ถูกต้อง' })
    }
    if (note.length > 5000) {
      return res.status(400).json({ message: 'หมายเหตุต้องไม่เกิน 5,000 ตัวอักษร' })
    }
    try {
      const [result] = await pool.query(
        'UPDATE unpaid_preorder_orders SET admin_note = ? WHERE history_id = ?',
        [note.trim() || null, historyId],
      )
      if (result.affectedRows === 0) {
        const [rows] = await pool.query(
          'SELECT history_id FROM unpaid_preorder_orders WHERE history_id = ? LIMIT 1',
          [historyId],
        )
        if (!rows.length) return res.status(404).json({ message: 'ไม่พบประวัติออเดอร์' })
      }
      res.json({ success: true, admin_note: note.trim() || null })
    } catch (error) {
      sendServerError(res, error)
    }
  },
)

// ─────────────────────────────────────────────
// GET /api/admin/orders
// ดึงรายการออเดอร์ทั้งหมดสำหรับแอดมิน
// ─────────────────────────────────────────────
app.get('/api/admin/orders', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const searchQuery = String(req.query.search || '').trim()
    const statusFilter = String(req.query.status || '').trim()
    const typeFilter = String(req.query.type || '')
      .trim()
      .toLowerCase()

    let query = `
      SELECT
        o.order_id,
        o.user_id,
        o.total_amount,
        o.shipping_fee,
        o.import_fee_total,
        o.china_shipping_total_thb,
        o.status,
        o.deadline,
        o.Order_type,
        o.Order_date,
        a.username,
        a.full_name,
        COUNT(od.detail_id) AS item_count,
        COALESCE(SUM(od.qty), 0) AS total_qty,
        (
          SELECT pr.round_name
          FROM order_details od2
          LEFT JOIN preorder_rounds pr ON pr.round_id = od2.preorder_round_id
          WHERE od2.order_id = o.order_id AND od2.preorder_round_id IS NOT NULL
          ORDER BY od2.detail_id
          LIMIT 1
        ) AS preorder_round_name,
        (
          SELECT od2.preorder_round_id
          FROM order_details od2
          WHERE od2.order_id = o.order_id AND od2.preorder_round_id IS NOT NULL
          ORDER BY od2.detail_id
          LIMIT 1
        ) AS preorder_round_id
      FROM orders o
      LEFT JOIN accounts a ON o.user_id = a.user_id
      LEFT JOIN order_details od ON od.order_id = o.order_id
      WHERE 1=1
    `

    const params = []

    if (searchQuery) {
      const searchPattern = `%${searchQuery}%`
      query += ' AND (CAST(o.order_id AS CHAR) LIKE ? OR a.username LIKE ? OR a.full_name LIKE ?)'
      params.push(searchPattern, searchPattern, searchPattern)
    }

    if (statusFilter) {
      query += ' AND LOWER(o.status) = ?'
      params.push(statusFilter.toLowerCase())
    }

    if (typeFilter === 'preorder') {
      query += " AND LOWER(o.Order_type) = 'preorder'"
    } else if (typeFilter === 'ready') {
      query += " AND LOWER(o.Order_type) = 'ready'"
    }

    query += `
      GROUP BY
        o.order_id,
        o.user_id,
        o.total_amount,
        o.shipping_fee,
        o.import_fee_total,
        o.china_shipping_total_thb,
        o.status,
        o.deadline,
        o.Order_type,
        o.Order_date,
        a.username,
        a.full_name
      ORDER BY o.Order_date DESC, o.order_id DESC
    `

    const [rows] = await pool.query(query, params)

    res.json(
      rows.map((row) => ({
        order_id: Number(row.order_id),
        user_id: Number(row.user_id) || null,
        username: row.username || '',
        full_name: row.full_name || '',
        total_amount: Number(row.total_amount) || 0,
        shipping_fee: Number(row.shipping_fee) || 0,
        import_fee_total: Number(row.import_fee_total) || 0,
        china_shipping_total_thb: Number(row.china_shipping_total_thb) || 0,
        status: row.status || 'Pending',
        deadline: row.deadline || null,
        Order_type: row.Order_type || 'Ready',
        Order_date: row.Order_date || null,
        item_count: Number(row.item_count) || 0,
        total_qty: Number(row.total_qty) || 0,
        preorder_round_id: row.preorder_round_id != null ? Number(row.preorder_round_id) : null,
        preorder_round_name: row.preorder_round_name || null,
      })),
    )
  } catch (error) {
    sendServerError(res, error)
  }
})

// ─────────────────────────────────────────────
// GET /api/admin/order-item-summary
// สรุปยอดขายรายสินค้าแบบรวมทุกออเดอร์สำหรับแอดมิน
// ─────────────────────────────────────────────
app.get('/api/admin/order-item-summary', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT
         od.prod_id,
         p.prod_name AS name,
         c.cat_name AS category_name,
         od.flavor,
         LOWER(COALESCE(NULLIF(od.item_type, ''), CASE WHEN od.preorder_round_id IS NOT NULL THEN 'preorder' END, '')) AS item_type,
         od.Price AS unit_price,
         od.preorder_round_id,
         pr.round_name AS preorder_round_name,
         SUM(
           CASE
             WHEN LOWER(COALESCE(od.arrival_status, '')) IN ('missing', 'delayed')
               THEN COALESCE(od.received_qty, 0)
             ELSE od.qty
           END
         ) AS sold_qty,
         COUNT(od.detail_id) AS line_count,
         COUNT(DISTINCT od.order_id) AS order_count,
         COALESCE(SUM(
           od.Price * (
             CASE
               WHEN LOWER(COALESCE(od.arrival_status, '')) IN ('missing', 'delayed')
                 THEN COALESCE(od.received_qty, 0)
               ELSE od.qty
             END
           )
         ), 0) AS total_amount
       FROM order_details od
       INNER JOIN orders o ON o.order_id = od.order_id
       LEFT JOIN products p ON p.prod_id = od.prod_id
       LEFT JOIN categories c ON c.cat_id = p.cat_id
       LEFT JOIN preorder_rounds pr ON pr.round_id = od.preorder_round_id
       WHERE o.order_id IS NOT NULL
       GROUP BY
         od.prod_id,
         p.prod_name,
         c.cat_name,
         od.flavor,
         LOWER(COALESCE(NULLIF(od.item_type, ''), CASE WHEN od.preorder_round_id IS NOT NULL THEN 'preorder' END, '')),
         od.Price,
         od.preorder_round_id,
         pr.round_name
       ORDER BY sold_qty DESC, name ASC, od.flavor ASC, item_type ASC, unit_price ASC`,
    )

    // ดึงรูปภาพของสินค้าที่เกี่ยวข้องทั้งหมดแยกต่างหาก แล้วค่อยจับคู่ใน JS
    // (หลีกเลี่ยงปัญหา correlated subquery กับบาง MySQL/MariaDB config)
    const relevantProdIds = [...new Set(rows.map((row) => row.prod_id).filter((id) => id != null))]

    const imageByFlavorMap = new Map() // key: `${prod_id}::${flavor}` -> url
    const imageByProdMap = new Map() // key: prod_id -> first url (fallback)

    if (relevantProdIds.length > 0) {
      const [imageRows] = await pool.query(
        `
        SELECT prod_id, flavor, image_url
        FROM product_images
        WHERE prod_id IN (?)
        ORDER BY sort_order ASC, img_id ASC
        `,
        [relevantProdIds],
      )

      for (const imgRow of imageRows) {
        if (!imageByProdMap.has(imgRow.prod_id)) {
          imageByProdMap.set(imgRow.prod_id, imgRow.image_url)
        }
        const flavorKey = String(imgRow.flavor || '').trim()
        if (flavorKey) {
          const combinedKey = `${imgRow.prod_id}::${flavorKey}`
          if (!imageByFlavorMap.has(combinedKey)) {
            imageByFlavorMap.set(combinedKey, imgRow.image_url)
          }
        }
      }
    }

    function resolveRowImage(row) {
      const flavorKey = String(row.flavor || '').trim()
      if (flavorKey) {
        const combinedKey = `${row.prod_id}::${flavorKey}`
        if (imageByFlavorMap.has(combinedKey)) {
          return imageByFlavorMap.get(combinedKey)
        }
      }
      return imageByProdMap.get(row.prod_id) || ''
    }

    res.json(
      rows.map((row) => ({
        prod_id: Number(row.prod_id) || null,
        name: row.name || '-',
        category_name: row.category_name || '',
        flavor: row.flavor || '',
        image_url: resolveRowImage(row),
        item_type: row.item_type || '',
        unit_price: Number(row.unit_price) || 0,
        preorder_round_id: row.preorder_round_id != null ? Number(row.preorder_round_id) : null,
        preorder_round_name: row.preorder_round_name || null,
        sold_qty: Number(row.sold_qty) || 0,
        line_count: Number(row.line_count) || 0,
        order_count: Number(row.order_count) || 0,
        total_amount: Number(row.total_amount) || 0,
      })),
    )
  } catch (error) {
    sendServerError(res, error)
  }
})

// ─────────────────────────────────────────────
// GET /api/admin/preorder-statistics
// สรุปจำนวนและยอดขายสินค้าแยกตามรอบพรีออเดอร์ย้อนหลัง
app.get(
  '/api/admin/preorder-statistics',
  authenticateToken,
  requireAdmin,
  async (req, res) => {
    try {
      const includeCancelled = String(req.query.includeCancelled || '').toLowerCase() === 'true'
      const roundId = Number(req.query.roundId)
      const productId = Number(req.query.productId)
      const search = String(req.query.search || '').trim()

      const conditions = ['od.preorder_round_id IS NOT NULL', 'od.qty > 0']
      const params = []

      if (!includeCancelled) {
        conditions.push("LOWER(COALESCE(o.status, '')) <> 'cancelled'")
      }

      if (Number.isInteger(roundId) && roundId > 0) {
        conditions.push('od.preorder_round_id = ?')
        params.push(roundId)
      }

      if (Number.isInteger(productId) && productId > 0) {
        conditions.push('od.prod_id = ?')
        params.push(productId)
      }

      if (search) {
        conditions.push('(p.sku LIKE ? OR p.prod_name LIKE ?)')
        const searchPattern = `%${search}%`
        params.push(searchPattern, searchPattern)
      }

      const whereClause = conditions.join(' AND ')
      const detailQuery = `
        SELECT
          od.preorder_round_id AS round_id,
          pr.round_name,
          pr.status AS round_status,
          pr.start_date,
          pr.end_date,
          od.prod_id,
          p.sku,
          p.prod_name AS product_name,
          (
            SELECT pi.image_url
            FROM product_images pi
            WHERE pi.prod_id = od.prod_id
            ORDER BY pi.sort_order ASC, pi.img_id ASC
            LIMIT 1
          ) AS image_url,
          COUNT(DISTINCT od.order_id) AS order_count,
          SUM(od.qty) AS total_qty,
          COALESCE(SUM(COALESCE(od.Price, 0) * od.qty), 0) AS total_amount,
          CASE
            WHEN SUM(od.qty) > 0
              THEN COALESCE(SUM(COALESCE(od.Price, 0) * od.qty), 0) / SUM(od.qty)
            ELSE 0
          END AS average_unit_price,
          COUNT(DISTINCT NULLIF(TRIM(COALESCE(od.flavor, '')), '')) AS flavor_count
        FROM order_details od
        INNER JOIN orders o ON o.order_id = od.order_id
        LEFT JOIN products p ON p.prod_id = od.prod_id
        LEFT JOIN preorder_rounds pr ON pr.round_id = od.preorder_round_id
        WHERE ${whereClause}
        GROUP BY
          od.preorder_round_id,
          pr.round_name,
          pr.status,
          pr.start_date,
          pr.end_date,
          od.prod_id,
          p.sku,
          p.prod_name
        ORDER BY od.preorder_round_id DESC, total_amount DESC, od.prod_id ASC
      `

      const summaryQuery = `
        SELECT
          COUNT(DISTINCT od.order_id) AS order_count,
          COUNT(DISTINCT od.prod_id) AS product_count,
          COUNT(DISTINCT od.preorder_round_id) AS round_count,
          COALESCE(SUM(od.qty), 0) AS total_qty,
          COALESCE(SUM(COALESCE(od.Price, 0) * od.qty), 0) AS total_amount
        FROM order_details od
        INNER JOIN orders o ON o.order_id = od.order_id
        LEFT JOIN products p ON p.prod_id = od.prod_id
        WHERE ${whereClause}
      `

      const [rows] = await pool.query(detailQuery, params)
      const [summaryRows] = await pool.query(summaryQuery, params)
      const summary = summaryRows[0] || {}

      const history = rows.map((row) => ({
        round_id: Number(row.round_id) || null,
        round_name: row.round_name || `รอบ #${row.round_id}`,
        round_status: row.round_status || 'unknown',
        start_date: row.start_date || null,
        end_date: row.end_date || null,
        prod_id: Number(row.prod_id) || null,
        sku: row.sku || '',
        product_name: row.product_name || `สินค้า #${row.prod_id}`,
        image_url: row.image_url || '',
        order_count: Number(row.order_count) || 0,
        total_qty: Number(row.total_qty) || 0,
        total_amount: Number(row.total_amount) || 0,
        average_unit_price: Number(row.average_unit_price) || 0,
        flavor_count: Number(row.flavor_count) || 0,
      }))

      const productMap = new Map()
      const roundMap = new Map()

      for (const row of history) {
        const productKey = String(row.prod_id)
        const productSummary = productMap.get(productKey) || {
          prod_id: row.prod_id,
          sku: row.sku,
          product_name: row.product_name,
          round_count: 0,
          total_qty: 0,
          total_amount: 0,
        }
        productSummary.round_count += 1
        productSummary.total_qty += row.total_qty
        productSummary.total_amount += row.total_amount
        productMap.set(productKey, productSummary)

        const roundKey = String(row.round_id)
        const roundSummary = roundMap.get(roundKey) || {
          round_id: row.round_id,
          round_name: row.round_name,
          round_status: row.round_status,
          start_date: row.start_date,
          end_date: row.end_date,
          product_count: 0,
          total_qty: 0,
          total_amount: 0,
        }
        roundSummary.product_count += 1
        roundSummary.total_qty += row.total_qty
        roundSummary.total_amount += row.total_amount
        roundMap.set(roundKey, roundSummary)
      }

      res.json({
        summary: {
          order_count: Number(summary.order_count) || 0,
          product_count: Number(summary.product_count) || 0,
          round_count: Number(summary.round_count) || 0,
          total_qty: Number(summary.total_qty) || 0,
          total_amount: Number(summary.total_amount) || 0,
        },
        history,
        products: [...productMap.values()].sort((a, b) => b.total_qty - a.total_qty),
        rounds: [...roundMap.values()].sort((a, b) => Number(b.round_id) - Number(a.round_id)),
      })
    } catch (error) {
      sendServerError(res, error)
    }
  },
)

// GET /api/admin/preorder-summary
// Read-only report: all aggregates are based on order_details. Payment status
// is resolved with a scalar subquery so multiple payment attempts cannot
// multiply item quantities or amounts.
app.get('/api/admin/preorder-summary', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const includeCancelled = String(req.query.includeCancelled || '').toLowerCase() === 'true'
    const includeDetails = String(req.query.includeDetails || '').toLowerCase() === 'true'
    const roundId = Number(req.query.roundId)
    const productId = Number(req.query.productId)
    const search = String(req.query.search || '').trim()
    const orderStatus = String(req.query.orderStatus || '').trim().toLowerCase()
    const paymentStatus = String(req.query.paymentStatus || '').trim().toLowerCase()

    const conditions = ['od.preorder_round_id IS NOT NULL', 'od.qty > 0']
    const params = []
    if (!includeCancelled) conditions.push("LOWER(COALESCE(o.status, '')) <> 'cancelled'")
    if (Number.isInteger(roundId) && roundId > 0) {
      conditions.push('od.preorder_round_id = ?')
      params.push(roundId)
    }
    if (Number.isInteger(productId) && productId > 0) {
      conditions.push('od.prod_id = ?')
      params.push(productId)
    }
    if (orderStatus) {
      conditions.push("LOWER(COALESCE(o.status, '')) = ?")
      params.push(orderStatus)
    }
    if (paymentStatus) {
      conditions.push(`COALESCE((
        SELECT LOWER(COALESCE(pay_filter.status, ''))
        FROM payment pay_filter
        WHERE pay_filter.order_id = o.order_id
          AND pay_filter.type IN ('Order_fee', 'Ready pay')
        ORDER BY pay_filter.pay_id DESC
        LIMIT 1
      ), 'unpaid') = ?`)
      params.push(paymentStatus)
    }
    if (search) {
      const searchPattern = `%${search}%`
      conditions.push(
        '(a.username LIKE ? OR CAST(o.user_id AS CHAR) LIKE ? OR a.full_name LIKE ? OR p.sku LIKE ? OR p.prod_name LIKE ?)',
      )
      params.push(searchPattern, searchPattern, searchPattern, searchPattern, searchPattern)
    }

    const whereClause = conditions.join(' AND ')
    const imageSql = `(
      SELECT pi.image_url
      FROM product_images pi
      WHERE pi.prod_id = od.prod_id
      ORDER BY pi.sort_order ASC, pi.img_id ASC
      LIMIT 1
    )`
    const latestPaymentSql = `COALESCE((
      SELECT pay.status
      FROM payment pay
      WHERE pay.order_id = o.order_id
        AND pay.type IN ('Order_fee', 'Ready pay')
      ORDER BY pay.pay_id DESC
      LIMIT 1
    ), 'Unpaid')`

    const productQuery = `
      SELECT od.preorder_round_id AS round_id,
        COALESCE(pr.round_name, CONCAT('รอบ #', od.preorder_round_id)) AS round_name,
        pr.status AS round_status, pr.start_date, pr.end_date,
        od.prod_id, COALESCE(p.sku, '') AS sku,
        COALESCE(p.prod_name, CONCAT('สินค้า #', od.prod_id)) AS product_name,
        ${imageSql} AS image_url,
        COUNT(DISTINCT od.order_id) AS order_count,
        COUNT(DISTINCT o.user_id) AS member_count,
        SUM(od.qty) AS total_qty,
        COALESCE(SUM(COALESCE(od.Price, 0) * od.qty), 0) AS total_amount,
        COUNT(DISTINCT NULLIF(TRIM(COALESCE(od.flavor, '')), '')) AS option_count,
        GROUP_CONCAT(DISTINCT NULLIF(TRIM(CONCAT_WS(' / ', NULLIF(od.flavor, ''), NULLIF(od.pack_size, ''))), '') ORDER BY od.flavor, od.pack_size SEPARATOR ', ') AS options
      FROM order_details od
      INNER JOIN orders o ON o.order_id = od.order_id
      LEFT JOIN accounts a ON a.user_id = o.user_id
      LEFT JOIN products p ON p.prod_id = od.prod_id
      LEFT JOIN preorder_rounds pr ON pr.round_id = od.preorder_round_id
      WHERE ${whereClause}
      GROUP BY od.preorder_round_id, pr.round_name, pr.status, pr.start_date, pr.end_date,
        od.prod_id, p.sku, p.prod_name
      ORDER BY od.preorder_round_id DESC, total_qty DESC, product_name ASC
    `
    const summaryQuery = `
      SELECT COUNT(DISTINCT od.prod_id) AS product_count,
        COUNT(DISTINCT o.user_id) AS member_count,
        COUNT(DISTINCT od.order_id) AS order_count,
        COUNT(DISTINCT od.preorder_round_id) AS round_count,
        COALESCE(SUM(od.qty), 0) AS total_qty,
        COALESCE(SUM(COALESCE(od.Price, 0) * od.qty), 0) AS total_amount
      FROM order_details od
      INNER JOIN orders o ON o.order_id = od.order_id
      LEFT JOIN accounts a ON a.user_id = o.user_id
      LEFT JOIN products p ON p.prod_id = od.prod_id
      WHERE ${whereClause}
    `

    const [productResult, summaryResult] = await Promise.all([
      pool.query(productQuery, params),
      pool.query(summaryQuery, params),
    ])

    let detailRows = []
    if (includeDetails) {
      const detailQuery = `
        SELECT od.detail_id, od.preorder_round_id AS round_id,
          COALESCE(pr.round_name, CONCAT('รอบ #', od.preorder_round_id)) AS round_name,
          od.prod_id, COALESCE(p.sku, '') AS sku,
          COALESCE(p.prod_name, CONCAT('สินค้า #', od.prod_id)) AS product_name,
          o.order_id, o.user_id,
          COALESCE(a.username, CONCAT('USER-', o.user_id)) AS member_code,
          COALESCE(a.full_name, o.customer_name_snapshot, '-') AS member_name,
          COALESCE(od.flavor, '') AS flavor, COALESCE(od.pack_size, '') AS pack_size,
          COALESCE(od.qty, 0) AS qty, COALESCE(od.Price, 0) AS unit_price,
          COALESCE(od.Price, 0) * COALESCE(od.qty, 0) AS line_total,
          o.Order_date AS order_date, COALESCE(o.status, 'Pending') AS order_status,
          ${latestPaymentSql} AS payment_status
        FROM order_details od
        INNER JOIN orders o ON o.order_id = od.order_id
        LEFT JOIN accounts a ON a.user_id = o.user_id
        LEFT JOIN products p ON p.prod_id = od.prod_id
        LEFT JOIN preorder_rounds pr ON pr.round_id = od.preorder_round_id
        WHERE ${whereClause}
        ORDER BY o.Order_date DESC, o.order_id DESC, od.detail_id DESC
      `
      const [rows] = await pool.query(detailQuery, params)
      detailRows = rows
    }

    const [roundOptions] = await pool.query(`
      SELECT DISTINCT od.preorder_round_id AS round_id,
        COALESCE(pr.round_name, CONCAT('รอบ #', od.preorder_round_id)) AS round_name,
        pr.status AS round_status, pr.start_date, pr.end_date
      FROM order_details od
      LEFT JOIN preorder_rounds pr ON pr.round_id = od.preorder_round_id
      WHERE od.preorder_round_id IS NOT NULL AND od.qty > 0
      ORDER BY od.preorder_round_id DESC
    `)
    const [productOptions] = await pool.query(`
      SELECT DISTINCT od.prod_id, COALESCE(p.sku, '') AS sku,
        COALESCE(p.prod_name, CONCAT('สินค้า #', od.prod_id)) AS product_name
      FROM order_details od
      LEFT JOIN products p ON p.prod_id = od.prod_id
      WHERE od.preorder_round_id IS NOT NULL AND od.qty > 0
      ORDER BY product_name ASC, od.prod_id ASC
    `)

    const summary = summaryResult[0][0] || {}
    const products = productResult[0].map((row) => ({
      round_id: Number(row.round_id) || null,
      round_name: row.round_name || '-', round_status: row.round_status || 'unknown',
      start_date: row.start_date || null, end_date: row.end_date || null,
      prod_id: Number(row.prod_id) || null, sku: row.sku || '',
      product_name: row.product_name || '-', image_url: row.image_url || '',
      order_count: Number(row.order_count) || 0, member_count: Number(row.member_count) || 0,
      total_qty: Number(row.total_qty) || 0, total_amount: Number(row.total_amount) || 0,
      option_count: Number(row.option_count) || 0, options: row.options || '',
    }))

    res.json({
      summary: {
        product_count: Number(summary.product_count) || 0,
        member_count: Number(summary.member_count) || 0,
        order_count: Number(summary.order_count) || 0,
        round_count: Number(summary.round_count) || 0,
        total_qty: Number(summary.total_qty) || 0,
        total_amount: Number(summary.total_amount) || 0,
      },
      products,
      details: detailRows.map((row) => ({
        detail_id: Number(row.detail_id) || null, round_id: Number(row.round_id) || null,
        round_name: row.round_name || '-', prod_id: Number(row.prod_id) || null,
        sku: row.sku || '', product_name: row.product_name || '-',
        order_id: Number(row.order_id) || null, user_id: Number(row.user_id) || null,
        member_code: row.member_code || '-', member_name: row.member_name || '-',
        flavor: row.flavor || '', pack_size: row.pack_size || '', qty: Number(row.qty) || 0,
        unit_price: Number(row.unit_price) || 0, line_total: Number(row.line_total) || 0,
        order_date: row.order_date || null, order_status: row.order_status || 'Pending',
        payment_status: row.payment_status || 'Unpaid',
      })),
      filterOptions: {
        rounds: roundOptions.map((row) => ({
          round_id: Number(row.round_id) || null, round_name: row.round_name || '-',
          round_status: row.round_status || 'unknown', start_date: row.start_date || null,
          end_date: row.end_date || null,
        })),
        products: productOptions.map((row) => ({
          prod_id: Number(row.prod_id) || null, sku: row.sku || '',
          product_name: row.product_name || '-',
        })),
        orderStatuses: ['pending', 'slip_submitted', 'paid', 'wait_for_import_fee', 'pending_import', 'pending_import_fee', 'import_slip_submitted', 'ready_to_ship', 'shipped', 'delivered', 'partially_received', 'missing', 'delayed', 'cancelled', 'invalid slip', 'invalid_slip', 'invalid import slip'],
        paymentStatuses: ['unpaid', 'pending', 'approved', 'rejected'],
      },
    })
  } catch (error) {
    sendServerError(res, error)
  }
})

// GET /api/admin/users
// ดึงรายชื่อ users ทั้งหมด
// ─────────────────────────────────────────────
app.get('/api/admin/users', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const searchQuery = String(req.query.search || '').trim()
    const roleFilter = String(req.query.role || '').toLowerCase()

    let query =
      'SELECT user_id, username, full_name, role, phone_number, line_id, created_at FROM accounts WHERE 1=1'
    const params = []

    if (searchQuery) {
      query += ' AND (username LIKE ? OR full_name LIKE ?)'
      const searchPattern = `%${searchQuery}%`
      params.push(searchPattern, searchPattern)
    }

    if (roleFilter && ['user', 'admin'].includes(roleFilter)) {
      query += ' AND LOWER(role) = ?'
      params.push(roleFilter)
    }

    query += ' ORDER BY created_at DESC'

    const [rows] = await pool.query(query, params)

    const users = rows.map((row) => ({
      user_id: row.user_id,
      username: row.username,
      full_name: row.full_name,
      role: row.role,
      phone_number: row.phone_number || '',
      line_id: row.line_id || '',
      created_at: row.created_at ? new Date(row.created_at).toISOString().split('T')[0] : '-',
    }))

    res.json(users)
  } catch (error) {
    sendServerError(res, error)
  }
})

// ========== Admin QR Codes Management ==========
const PAYMENT_CHANNEL_FIELDS = `
  q.qr_id, q.type, q.payment_method, q.bank_name, q.account_name,
  q.account_number, q.qr_image, q.user_id, q.is_active, q.updated_at,
  a.username, a.full_name
`

function normalizePaymentChannelType(value) {
  const type = String(value || 'qr').trim().toLowerCase()
  return type === 'bank' ? 'bank' : 'qr'
}

function normalizeAccountNumber(value) {
  return String(value || '').replace(/[\s-]/g, '')
}

function serializePaymentChannel(row) {
  return {
    qr_id: row.qr_id,
    type: normalizePaymentChannelType(row.type),
    payment_method: row.payment_method || null,
    bank_name: row.bank_name || null,
    account_name: row.account_name || null,
    account_number: row.account_number || null,
    qr_image: row.qr_image || null,
    user_id: row.user_id,
    username: row.username || null,
    full_name: row.full_name || null,
    is_active: Boolean(row.is_active),
    updated_at: row.updated_at,
  }
}

function validatePaymentChannel(body, file, existing = null) {
  const type = normalizePaymentChannelType(body?.type || existing?.type || 'qr')
  const paymentMethod = String(body?.payment_method ?? existing?.payment_method ?? '').trim()
  const qrImage = file ? `/uploads/${file.filename}` : existing?.qr_image || null

  if (type === 'qr') {
    if (!paymentMethod) return { error: 'Payment method name is required' }
    if (!qrImage) return { error: 'Image file is required for QR payment' }
    return { type, paymentMethod, bankName: null, accountName: null, accountNumber: null, qrImage }
  }

  const bankName = String(body?.bank_name ?? existing?.bank_name ?? '').trim()
  const accountName = String(body?.account_name ?? existing?.account_name ?? '').trim()
  const accountNumber = normalizeAccountNumber(body?.account_number ?? existing?.account_number)

  if (!bankName) return { error: 'Bank name is required' }
  if (!accountName) return { error: 'Account name is required' }
  if (!accountNumber) return { error: 'Account number is required' }
  if (!/^\d+$/.test(accountNumber)) return { error: 'Account number must contain digits only' }

  return {
    type,
    // Keep the legacy payment_method field populated for existing payment records.
    paymentMethod: paymentMethod || 'bank_transfer',
    bankName,
    accountName,
    accountNumber,
    qrImage: null,
  }
}

async function getPaymentChannel(id) {
  const [rows] = await pool.query(
    `SELECT ${PAYMENT_CHANNEL_FIELDS}
     FROM admin_qrcodes q
     LEFT JOIN accounts a ON a.user_id = q.user_id
     WHERE q.qr_id = ?
     LIMIT 1`,
    [id],
  )
  return rows[0] || null
}

// GET /api/admin/qrcodes - list all payment channels
app.get('/api/admin/qrcodes', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT ${PAYMENT_CHANNEL_FIELDS}
       FROM admin_qrcodes q
       LEFT JOIN accounts a ON a.user_id = q.user_id
       ORDER BY q.updated_at DESC`,
    )

    res.json(rows.map(serializePaymentChannel))
  } catch (error) {
    sendServerError(res, error)
  }
})

// GET /api/qrcodes - public list of active payment channels
app.get('/api/qrcodes', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT ${PAYMENT_CHANNEL_FIELDS}
       FROM admin_qrcodes q
       LEFT JOIN accounts a ON a.user_id = q.user_id
       WHERE q.is_active = 1
       ORDER BY q.updated_at DESC`,
    )

    res.json(rows.map(serializePaymentChannel))
  } catch (error) {
    sendServerError(res, error)
  }
})

// POST /api/admin/qrcodes - add a QR or bank payment channel
app.post(
  '/api/admin/qrcodes',
  authenticateToken,
  requireAdmin,
  upload.single('image'),
  async (req, res) => {
    try {
      const validated = validatePaymentChannel(req.body, req.file)
      if (validated.error) return res.status(400).json({ error: validated.error })
      const userId = req.user?.id || null

      const [result] = await pool.query(
        `INSERT INTO admin_qrcodes
          (type, payment_method, bank_name, account_name, account_number, qr_image, user_id, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          validated.type,
          validated.paymentMethod,
          validated.bankName,
          validated.accountName,
          validated.accountNumber,
          validated.qrImage,
          userId,
          1,
        ],
      )

      res.status(201).json(serializePaymentChannel(await getPaymentChannel(result.insertId)))
    } catch (error) {
      sendServerError(res, error)
    }
  },
)

// PATCH /api/admin/qrcodes/:id - update status, details, and optionally the QR image
app.patch('/api/admin/qrcodes/:id', authenticateToken, requireAdmin, upload.single('image'), async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' })

  try {
    const existing = await getPaymentChannel(id)
    if (!existing) return res.status(404).json({ error: 'Not found' })
    const oldImage = existing.qr_image

    const updates = []
    const params = []
    const body = req.body || {}
    if (body.is_active !== undefined) {
      updates.push('is_active = ?')
      params.push(String(body.is_active).toLowerCase() === 'false' || body.is_active === 0 ? 0 : 1)
    }

    const hasDetails =
      body.type !== undefined ||
      body.payment_method !== undefined ||
      body.bank_name !== undefined ||
      body.account_name !== undefined ||
      body.account_number !== undefined ||
      Boolean(req.file) ||
      String(body.remove_qr || '').toLowerCase() === 'true'

    let validated = null
    if (hasDetails) {
      const validationExisting = { ...existing }
      if (String(body.remove_qr || '').toLowerCase() === 'true' && !req.file) {
        validationExisting.qr_image = null
      }
      validated = validatePaymentChannel(body, req.file, validationExisting)
      if (validated.error) return res.status(400).json({ error: validated.error })

      updates.push('type = ?', 'payment_method = ?', 'bank_name = ?', 'account_name = ?', 'account_number = ?', 'qr_image = ?')
      params.push(
        validated.type,
        validated.paymentMethod,
        validated.bankName,
        validated.accountName,
        validated.accountNumber,
        validated.qrImage,
      )
    }

    if (updates.length === 0) return res.status(400).json({ error: 'No fields to update' })

    params.push(id)
    const [result] = await pool.query(
      `UPDATE admin_qrcodes SET ${updates.join(', ')} WHERE qr_id = ?`,
      params,
    )
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Not found' })

    const newImage = validated?.qrImage
    if (oldImage && newImage !== oldImage) {
      const oldFilePath = path.join(uploadsDir, path.basename(oldImage))
      try {
        await unlink(oldFilePath)
      } catch {
        // Ignore missing legacy files.
      }
    }

    res.json(serializePaymentChannel(await getPaymentChannel(id)))
  } catch (error) {
    sendServerError(res, error)
  }
})

// DELETE /api/admin/qrcodes/:id - remove a payment channel and its uploaded QR file
app.delete('/api/admin/qrcodes/:id', authenticateToken, requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' })

  try {
    const row = await getPaymentChannel(id)
    if (!row) return res.status(404).json({ error: 'Not found' })

    const [result] = await pool.query('DELETE FROM admin_qrcodes WHERE qr_id = ?', [id])
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Not found' })

    if (row.qr_image) {
      const filePath = path.join(uploadsDir, path.basename(row.qr_image))
      try {
        await unlink(filePath)
      } catch {
        // ignore unlink errors
      }
    }

    res.status(204).send()
  } catch (error) {
    sendServerError(res, error)
  }
})

app.use(express.static(distDir))

app.use((req, res, next) => {
  if (req.method === 'GET' && !req.path.startsWith('/api')) {
    return res.sendFile(path.join(distDir, 'index.html'))
  }

  next()
})

// ซ่อนรายละเอียด error ภายใน และแปลง error ของการอัปโหลด/CORS เป็นข้อความที่เข้าใจได้
app.use(apiErrorHandler)

async function startServer() {
  try {
    await ensureAdminSchema()
    await ensureAuthSchema(pool)
    await ensurePhaseOneAuthSchema()
    await ensureLineLoginSchema(pool)
    await ensureLineRegistrationSchema(pool)

    autoSyncPreorderRoundStatuses().catch((error) => {
      console.error('[auto-sync] initial run failed:', error.message)
    })

    const preorderRoundAutoCloseTimer = setInterval(() => {
      autoSyncPreorderRoundStatuses().catch((error) => {
        console.error('[auto-sync] scheduled run failed:', error.message)
      })

    }, 60 * 1000)

    preorderRoundAutoCloseTimer.unref?.()

    autoCancelExpiredReadyOrders().catch((error) => {
      console.error('[auto-cancel] initial run failed:', error.message)
    })

    // เช็คทุก 15 วินาทีเพื่อให้ออเดอร์ที่หมดเวลาถูกยกเลิกเร็วพอกับตัวนับถอยหลังฝั่งลูกค้า
    const readyOrderAutoCancelTimer = setInterval(() => {
      autoCancelExpiredReadyOrders().catch((error) => {
        console.error('[auto-cancel] scheduled run failed:', error.message)
      })
    }, 15 * 1000)

    readyOrderAutoCancelTimer.unref?.()

    autoCancelExpiredPreorderOrders().catch((error) => {
      console.error('[auto-cancel] initial preorder run failed:', error.message)
    })

    const preorderAutoCancelTimer = setInterval(() => {
      autoCancelExpiredPreorderOrders().catch((error) => {
        console.error('[auto-cancel] scheduled preorder run failed:', error.message)
      })
    }, 15 * 1000)

    preorderAutoCancelTimer.unref?.()

    app.listen(port, host, () => {
  console.log(`API server running at ${host}:${port}`)
    })
  } catch (error) {
    console.error('Failed to start API server:', error)
    process.exit(1)
  }
}

startServer()
