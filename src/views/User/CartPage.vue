<script setup>
import { ref, computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuth } from '../../composables/useAuth'
import { GUIDE_CART_ITEMS, isGuideMode } from '../../utils/guideDemoData'

const router = useRouter()
const route = useRoute()
const { getUser } = useAuth()
const currentUser = computed(() => getUser())
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE || '/api'

const cartItems = ref([])
const loading = ref(true)
const error = ref(null)
const notice = ref({ msg: '', type: '' })
const updatingId = ref(null)
const deletingId = ref(null)
const activeCartView = ref('ready')
const isCheckingOut = ref(false)
const preorderNotifications = ref([])
const selectedIds = ref(new Set())

// Cache รูปภาพรายสินค้า: { [prod_id]: { default: url, [flavor]: url } }
const productImageMap = ref({})

// ดึงรูปภาพจาก product_images แล้วจัดเก็บใน map
const fetchProductImages = async (prodIds) => {
  const uniqueIds = [...new Set(prodIds)]
  await Promise.all(
    uniqueIds.map(async (prodId) => {
      if (productImageMap.value[prodId]) return // มีแล้ว ไม่ต้องดึงซ้ำ
      try {
        const res = await fetch(`${API_BASE_URL}/product-images?prod_id=${prodId}`)
        if (!res.ok) return
        const imgs = await res.json()
        const arr = Array.isArray(imgs) ? imgs : (imgs.data ?? imgs.images ?? [])
        const map = {}
        arr.forEach((img) => {
          const rawFlavor = img.flavor
          const key = (rawFlavor == null || String(rawFlavor).trim() === '') ? '__default__' : String(rawFlavor).trim()
          // เก็บรูปแรกของแต่ละ flavor (sort_order ต่ำสุด)
          if (map[key] === undefined || img.sort_order < map[key].sort_order) {
            map[key] = { url: img.image_url, sort_order: img.sort_order }
          }
        })
        // แปลงให้เก็บแค่ url
        const urlMap = {}
        Object.entries(map).forEach(([k, v]) => {
          urlMap[k] = v.url
        })
        productImageMap.value[prodId] = urlMap
      } catch {
        // ignore
      }
    }),
  )
}

// หา URL รูปที่ตรงกับ flavor ของ item นั้น
// ลำดับ: รูปของ flavor นั้น → รูป default (sort_order=0) → รูปแรกที่มี → item.image จาก backend
function resolveItemImage(item) {
  const imgs = productImageMap.value[item.prod_id]
  const flavorKey = item.flavor ? String(item.flavor) : null

  if (imgs) {
    if (flavorKey && imgs[flavorKey]) return imgs[flavorKey]
    if (imgs['__default__']) return imgs['__default__']
    const first = Object.values(imgs)[0]
    if (first) return first
  }

  // fallback: รูปที่ backend ส่งมาใน cart row
  return item.image ?? null
}

function resolveUserId(user) {
  return user?.id ?? user?.user_id ?? null
}

async function fetchPreorderNotifications(userId) {
  try {
    const response = await fetch(`${API_BASE_URL}/preorder-notifications?user_id=${userId}`)
    if (!response.ok) return

    const data = await response.json()
    preorderNotifications.value = Array.isArray(data)
      ? data
      : Array.isArray(data.notifications)
        ? data.notifications
        : []
  } catch {
    // Notifications should never block the cart from loading.
  }
}

// ── FETCH CART ──
const fetchCart = async () => {
  const user = currentUser.value
  const userId = resolveUserId(user)
  if (!userId) {
    router.push('/login')
    return
  }
  try {
    loading.value = true
    error.value = null
    const res = await fetch(`${API_BASE_URL}/cart?user_id=${userId}`)
    if (!res.ok) throw new Error(`ดึงข้อมูลตะกร้าไม่สำเร็จ (${res.status})`)
    const data = await res.json()
    // รองรับทั้ง array และ { items: [...] }
    const arr = Array.isArray(data) ? data : (data.items ?? data.data ?? [])
    const sourceItems = arr.length || !isGuideMode(route) ? arr : GUIDE_CART_ITEMS
    cartItems.value = sourceItems
      // ตัดข้อมูลเสียหายออก (เช่น ข้อความเตือนหรือข้อมูลผิด)
      .filter((item) => {
        const itemQty = Number(item.qty) || 0
        const itemName = String(item.name ?? item.prod_name ?? '')
        // ตัดข้อมูลเสียหาย: qty=0 หรือ name มีคำเตือน
        if (itemQty === 0 || itemName.includes('เตือน') || itemName.includes('สะเละ')) {
          return false
        }
        return true
      })
      .map((item) => ({
        cart_id: item.cart_id,
        user_id: item.user_id,
        prod_id: item.prod_id,
        pre_item_id: item.pre_item_id,
        qty: Number(item.qty) || 1,
        // product info joined from backend
        name: item.name ?? item.prod_name ?? item.product_name ?? 'สินค้า',
        price: Number(item.price ?? item.basePrice ?? item.unit_price ?? 0),
        image: item.image ?? item.imageUrl ?? item.imageUrls?.[0] ?? item.images?.[0] ?? null,
        flavor: item.flavor ?? '',
        roundId: item.preorder_round_id ?? item.round_id ?? null,
        preorder_round_status: item.preorder_round_status || null,
        preorderRoundName: item.preorder_round_name || '',
        preorderUnavailableReason: item.preorder_unavailable_reason || null,
        preorderMinimumQty: Number(item.preorder_minimum_qty) || 0,
        preorderQuantityReserved: Number(item.preorder_quantity_reserved) || 0,
        preorderMinimumStatus: item.preorder_minimum_status || 'no-minimum',
        isPreorder:
          Boolean(item.pre_item_id) ||
          item.item_type === 'preorder' ||
          item.preorder_round_id != null ||
          item.round_id != null,
        stock: Number(item.stock ?? 999),
        preorderRemaining:
          item.preorder_remaining == null
            ? null
            : Math.max(0, Number(item.preorder_remaining) || 0),
      }))

    // ดึงรูปภาพตาม prod_id ทั้งหมดในตะกร้า
    await fetchPreorderNotifications(userId)

    const prodIds = cartItems.value.map((it) => it.prod_id).filter(Boolean)
    if (prodIds.length > 0) await fetchProductImages(prodIds)

    const hasReadyItems = cartItems.value.some((item) => !item.isPreorder)
    const hasPreorderItems = cartItems.value.some((item) => item.isPreorder)
    if (hasReadyItems) {
      activeCartView.value = 'ready'
    } else if (hasPreorderItems) {
      activeCartView.value = 'preorder'
    }

    // เลือกสินค้าที่ซื้อได้ทุกชิ้นเป็นค่าเริ่มต้นตอนโหลดครั้งแรก (ผู้ใช้ยกเลิกติ๊กเองได้ทีหลัง)
    // ครั้งต่อ ๆ ไป (เช่น หลังลบสินค้า) จะเลือกเฉพาะรายการที่เพิ่งเพิ่มเข้ามาใหม่ให้อัตโนมัติ
    const nextSelected = new Set(selectedIds.value)
    cartItems.value.forEach((item) => {
      if (!item.preorderUnavailableReason && !nextSelected.has(item.cart_id)) {
        nextSelected.add(item.cart_id)
      }
    })
    selectedIds.value = nextSelected
  } catch (err) {
    if (isGuideMode(route)) {
      error.value = null
      cartItems.value = GUIDE_CART_ITEMS.map((item) => ({ ...item }))
      activeCartView.value = 'ready'
      selectedIds.value = new Set(cartItems.value.map((item) => item.cart_id))
    } else {
      error.value = err.message
    }
  } finally {
    loading.value = false
  }
}

// ── UPDATE QTY ──
const updateQty = async (item, newQty) => {
  if (newQty < 1 || item.preorderUnavailableReason) return
  if (!item.isPreorder && newQty > item.stock) {
    showNotice(`สต็อกมีเพียง ${item.stock} ชิ้น`, 'warn')
    return
  }
  updatingId.value = item.cart_id
  if (isGuideMode(route)) {
    item.qty = newQty
    updatingId.value = null
    showNotice('โหมดสาธิต: เปลี่ยนจำนวนให้ดูตัวอย่างแล้ว (ยังไม่บันทึกจริง)', 'success')
    return
  }
  try {
    const res = await fetch(`${API_BASE_URL}/cart/${item.cart_id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ qty: newQty }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`)
    }
    item.qty = newQty
    window.dispatchEvent(new CustomEvent('meowverse:cart-updated'))
  } catch (err) {
    showNotice(err.message, 'error')
  } finally {
    updatingId.value = null
  }
}

// ── REMOVE ITEM ──
const removeItem = async (item) => {
  deletingId.value = item.cart_id
  if (isGuideMode(route)) {
    cartItems.value = cartItems.value.filter((cartItem) => cartItem.cart_id !== item.cart_id)
    selectedIds.value.delete(item.cart_id)
    deletingId.value = null
    showNotice('โหมดสาธิต: ลบรายการตัวอย่างแล้ว (ยังไม่ลบข้อมูลจริง)', 'success')
    return
  }
  try {
    console.debug('[removeItem] Removing cart item', item.cart_id, 'item:', item)
    const deleteUrl = `${API_BASE_URL}/cart/${item.cart_id}?user_id=${resolveUserId(currentUser.value)}`
    console.debug('[removeItem] DELETE URL:', deleteUrl)

    const res = await fetch(deleteUrl, {
      method: 'DELETE',
    })
    console.debug('[removeItem] Response status:', res.status, 'ok:', res.ok)

    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      console.error('[removeItem] Delete failed, response body:', body)
      throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`)
    }

    console.debug('[removeItem] Delete successful, refreshing cart...')
    // Refresh cart from server to keep UI in sync (handles server-side merges)
    await fetchCart()
    window.dispatchEvent(new CustomEvent('meowverse:cart-updated'))
    console.debug('[removeItem] Cart refreshed, total items:', cartItems.value.length)
    showNotice(`ลบ "${item.name}" ออกจากตะกร้าแล้ว`, 'success')
  } catch (err) {
    console.error('[removeItem] Error:', err.message, err)
    showNotice(err.message, 'error')
  } finally {
    deletingId.value = null
  }
}

// ── SEPARATE ITEMS BY TYPE ──
const readyToShipItems = computed(() => {
  return cartItems.value.filter((item) => !item.isPreorder)
})

const preorderItems = computed(() => {
  return cartItems.value.filter((item) => item.isPreorder)
})

const preorderGroups = computed(() => {
  const groups = new Map()
  preorderItems.value.forEach((item) => {
    const key = item.roundId == null ? 'unknown' : `round:${item.roundId}`
    if (!groups.has(key)) {
      const name = item.preorderRoundName || `รอบพรีออเดอร์ #${item.roundId ?? '-'}`
      groups.set(key, {
        key,
        name,
        items: [],
        isSpecial: /พิเศษ|special/i.test(name),
        isMain: /หลัก|ปกติ|preorder\s*round/i.test(name),
      })
    }
    groups.get(key).items.push(item)
  })

  return [...groups.values()].sort((a, b) => {
    if (a.isSpecial !== b.isSpecial) return a.isSpecial ? -1 : 1
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
    return String(a.name).localeCompare(String(b.name), 'th')
  })
})

const belowMinimumItems = computed(() => {
  return preorderItems.value.filter((item) => item.preorderMinimumStatus === 'not-reached')
})

// ── COMPUTED ──
const activeItems = computed(() =>
  (activeCartView.value === 'preorder' ? preorderItems.value : readyToShipItems.value)
    .filter((item) => !item.preorderUnavailableReason),
)

// ── SELECTION (checkbox แบบ Shopee) ──
function isSelected(item) {
  return selectedIds.value.has(item.cart_id)
}
function toggleSelect(item) {
  const next = new Set(selectedIds.value)
  if (next.has(item.cart_id)) {
    next.delete(item.cart_id)
  } else {
    next.add(item.cart_id)
  }
  selectedIds.value = next
}
const allSelectedInView = computed(() => {
  if (activeItems.value.length === 0) return false
  return activeItems.value.every((item) => selectedIds.value.has(item.cart_id))
})
function toggleSelectAll() {
  const next = new Set(selectedIds.value)
  if (allSelectedInView.value) {
    activeItems.value.forEach((item) => next.delete(item.cart_id))
  } else {
    activeItems.value.forEach((item) => next.add(item.cart_id))
  }
  selectedIds.value = next
}

const selectedActiveItems = computed(() =>
  activeItems.value.filter((item) => selectedIds.value.has(item.cart_id)),
)
const activeSubtotal = computed(() =>
  selectedActiveItems.value.reduce((sum, item) => sum + item.price * item.qty, 0),
)
const activeRoundTotals = computed(() => {
  if (activeCartView.value !== 'preorder') return []

  return preorderGroups.value
    .map((group) => ({
      ...group,
      subtotal: selectedActiveItems.value
        .filter((item) => {
          const itemKey = item.roundId == null ? 'unknown' : `round:${item.roundId}`
          return itemKey === group.key
        })
        .reduce((sum, item) => sum + item.price * item.qty, 0),
    }))
    .filter((group) => group.subtotal > 0)
})
const activeLabel = computed(() =>
  activeCartView.value === 'preorder' ? 'ยอดพรีออเดอร์ที่เลือก' : 'ยอดพร้อมส่งที่เลือก',
)
const checkoutLabel = computed(() =>
  activeCartView.value === 'preorder' ? 'สั่งซื้อพรีออเดอร์' : 'สั่งซื้อพร้อมส่ง',
)

let noticeTimer = null
function showNotice(msg, type = 'success') {
  notice.value = { msg, type }
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    notice.value = { msg: '', type: '' }
  }, 3500)
}

function formatNotificationDate(value) {
  if (!value) return ''
  return new Date(value).toLocaleString('th-TH', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function goBack() {
  router.push('/')
}

// ── CHECKOUT ──
const checkout = async () => {
  const user = currentUser.value
  const userId = resolveUserId(user)
  if (!userId) {
    router.push('/login')
    return
  }

  if (selectedActiveItems.value.length === 0) {
    showNotice('กรุณาเลือกสินค้าที่ต้องการชำระเงิน', 'error')
    return
  }

  isCheckingOut.value = true

  try {
    // ส่งเฉพาะรายการที่ติ๊กเลือกไว้ (frontend จะส่ง subset ให้ backend)
    const payload = {
      user_id: userId,
      items: selectedActiveItems.value.map((it) => ({
        cart_id: it.cart_id,
        prod_id: it.prod_id,
        pre_item_id: it.pre_item_id ?? null,
        qty: Number(it.qty) || 1,
        price: Number(it.price) || 0,
        flavor: it.flavor || null,
        item_type: it.isPreorder ? 'preorder' : 'ready-to-ship',
      })),
    }

    const res = await fetch(`${API_BASE_URL}/orders/checkout-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })

    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error ?? body.message ?? `HTTP ${res.status}`)
    }

    const data = await res.json()
    const newOrderType = String(data.order_type || data.orderType || '').toLowerCase()

    if (newOrderType === 'preorder') {
      // พรีออเดอร์: ยังคงสร้างออเดอร์จริงตอนแนบสลิปเหมือนเดิม (ไม่เปลี่ยนพฤติกรรม)
      // ล้าง deadline เก่าทิ้งทุกครั้งที่เริ่ม checkout ใหม่ ไม่งั้นเวลานับถอยหลังของออเดอร์ก่อนหน้า
      // (ที่ค้างอยู่ใน sessionStorage) จะถูกใช้ต่อทั้งที่เป็นคำสั่งซื้อคนละรายการกัน
      sessionStorage.removeItem('pending_order_deadline')
      sessionStorage.setItem(
        'pending_order_data',
        JSON.stringify({
          user_id: userId,
          items: selectedActiveItems.value,
          order_type: data.order_type,
          shipping_fee: data.shipping_fee,
          total_amount: data.total_amount,
          item_count: data.item_count,
          order_id: null,
        }),
      )

      showNotice('กำลังไปหน้าชำระเงิน...', 'success')
      setTimeout(() => router.push('/preorder-payment-temp'), 1500)
      return
    }

    // สินค้าพร้อมส่ง: สร้างออเดอร์จริงและตัดสต็อกทันทีตอนกดสั่งซื้อ
    // (ไม่ต้องรอให้แนบสลิปก่อน) เพื่อให้เวลานับถอยหลัง 1 ชั่วโมงเริ่มนับทันที
    // และยังคงนับต่อเนื่องแม้ลูกค้าจะออกจากหน้านี้แล้วกลับมาใหม่
    const confirmRes = await fetch(`${API_BASE_URL}/orders/confirm-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })

    if (!confirmRes.ok) {
      const body = await confirmRes.json().catch(() => ({}))
      throw new Error(body.error ?? body.message ?? `HTTP ${confirmRes.status}`)
    }

    const orderData = await confirmRes.json()
    sessionStorage.removeItem('pending_order_data')
    sessionStorage.removeItem('pending_order_deadline')

    showNotice('สร้างออเดอร์สำเร็จ กำลังไปหน้าชำระเงิน...', 'success')
    setTimeout(() => router.push(`/ready-payment/${orderData.order_id}`), 1500)

    // อัปเดตตะกร้าฝั่ง client ให้ตรงกับฝั่งเซิร์ฟเวอร์ (รายการที่สั่งซื้อแล้วถูกลบออกจากตะกร้า)
    const orderedCartIds = new Set(selectedActiveItems.value.map((it) => it.cart_id))
    cartItems.value = cartItems.value.filter((it) => !orderedCartIds.has(it.cart_id))
    orderedCartIds.forEach((id) => selectedIds.value.delete(id))
  } catch (err) {
    console.error('[checkout] Error:', err)
    const msg = String(err?.message || err || '')

    // ถ้าเป็นข้อความสต็อกจาก backend ให้แสดงข้อความที่เป็นมิตรกว่า
    try {
      // Use a more forgiving regex to match backend stock messages
      // Avoid Unicode code-point escapes which caused "Invalid escape" in some browsers
      const stockRegex = /สินค้า\s*"?([^"]+?)"?\s*มีสต.?อกไม่เพียงพอ\s*\(?เหลือ\s*(\d+)\s*ชิ้น\)?/i
      const m = msg.match(stockRegex)
      if (m) {
        const prod = m[1].trim()
        const remain = Number(m[2])
        showNotice(`สต็อกไม่เพียงพอ: ${prod} (เหลือ ${remain} ชิ้น)`, 'error')
      } else if (/สต็อก|หมดสต็อก|ไม่เพียงพอ/i.test(msg)) {
        // generic stock-related fallback
        showNotice('มีสินค้าในตะกร้าที่สต็อกไม่เพียงพอ โปรดปรับจำนวนหรือเอาออก', 'error')
      } else {
        showNotice(`เกิดข้อผิดพลาด: ${msg}`, 'error')
      }
    } catch (parseErr) {
      console.error('Error parsing checkout error message', parseErr)
      showNotice('เกิดข้อผิดพลาดระหว่างสร้างออเดอร์', 'error')
    }
  } finally {
    isCheckingOut.value = false
  }
}

onMounted(fetchCart)
</script>

<template>
  <div class="cart-page">
    <!-- ── NAVBAR ── -->
    <nav class="navbar">
      <button class="back-btn" @click="goBack">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="back-icon"
        >
          <path d="M19 12H5M12 5l-7 7 7 7" />
        </svg>
        กลับร้านค้า
      </button>
      <div class="navbar__logo">
        <span class="logo-icon">🐱</span>
        <span class="logo-text">Meowverse</span>
      </div>
      <div class="navbar__title">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="title-cart-icon"
        >
          <circle cx="9" cy="21" r="1" />
          <circle cx="20" cy="21" r="1" />
          <path d="M1 1h4l2.68 13.39a2 2 0 001.98 1.61h9.72a2 2 0 001.98-1.69l1.38-7.31H6" />
        </svg>
        ตะกร้าสินค้า
        <span v-if="cartItems.length > 0" class="item-count">({{ cartItems.length }} รายการ)</span>
      </div>
    </nav>

    <!-- ── NOTICE ── -->
    <transition name="slide-down">
      <div v-if="notice.msg" :class="['notice', `notice--${notice.type}`]">
        <svg
          v-if="notice.type === 'success'"
          viewBox="0 0 20 20"
          fill="currentColor"
          class="notice-icon"
        >
          <path
            fill-rule="evenodd"
            d="M16.707 5.293a1 1 0 00-1.414 0L8 12.586 4.707 9.293a1 1 0 00-1.414 1.414l4 4a1 1 0 001.414 0l8-8a1 1 0 000-1.414z"
            clip-rule="evenodd"
          />
        </svg>
        <svg
          v-else-if="notice.type === 'error'"
          viewBox="0 0 20 20"
          fill="currentColor"
          class="notice-icon"
        >
          <path
            fill-rule="evenodd"
            d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
            clip-rule="evenodd"
          />
        </svg>
        <svg v-else viewBox="0 0 20 20" fill="currentColor" class="notice-icon">
          <path
            fill-rule="evenodd"
            d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z"
            clip-rule="evenodd"
          />
        </svg>
        {{ notice.msg }}
      </div>
    </transition>

    <!-- ── CONTENT ── -->
    <div class="content">
      <section
        v-if="!loading && preorderNotifications.length > 0"
        class="preorder-notification-list"
        aria-live="polite"
      >
        <div
          v-for="notification in preorderNotifications"
          :key="notification.id"
          class="preorder-notification"
          :class="{ 'preorder-notification--removed': notification.type === 'minimum_not_reached' }"
        >
          <div class="preorder-notification__icon" aria-hidden="true">!</div>
          <div>
            <strong>{{ notification.title }}</strong>
            <p>{{ notification.message }}</p>
            <small>แจ้งเมื่อ {{ formatNotificationDate(notification.createdAt) }} · แสดงไว้ 1 วัน</small>
          </div>
        </div>
      </section>

      <!-- Loading -->
      <div v-if="loading" class="state-wrap">
        <svg class="spin state-icon" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="10" stroke="rgba(111,80,160,0.2)" stroke-width="3" />
          <path
            d="M12 2a10 10 0 0110 10"
            stroke="#9a7dbf"
            stroke-width="3"
            stroke-linecap="round"
          />
        </svg>
        <p class="state-msg">กำลังโหลดตะกร้าสินค้า...</p>
      </div>

      <!-- Error -->
      <div v-else-if="error" class="state-wrap">
        <div class="error-box">{{ error }}</div>
        <button class="btn btn--primary" @click="fetchCart">ลองใหม่</button>
      </div>

      <!-- Empty -->
      <div v-else-if="cartItems.length === 0" class="state-wrap empty-wrap">
        <div class="empty-emoji">🛒</div>
        <h2 class="empty-title">ตะกร้าของคุณว่างเปล่า</h2>
        <p class="empty-sub">เลือกสินค้าสักชิ้นใส่ตะกร้าก่อนนะครับ</p>
        <button class="btn btn--primary" @click="goBack">เลือกซื้อสินค้า</button>
      </div>

      <!-- Cart items + summary -->
      <div v-else class="cart-layout">
        <!-- LEFT: item list -->
        <div class="cart-items">
          <div class="section-header">
            <h2 class="section-title">รายการสินค้า</h2>
            <div class="view-toggle">
              <button
                class="view-toggle__btn"
                :class="{ 'view-toggle__btn--active': activeCartView === 'ready' }"
                @click="activeCartView = 'ready'"
              >
                สินค้าพร้อมส่ง
              </button>
              <button
                class="view-toggle__btn"
                :class="{ 'view-toggle__btn--active': activeCartView === 'preorder' }"
                @click="activeCartView = 'preorder'"
              >
                สินค้าพรีออเดอร์
              </button>
            </div>
          </div>

          <!-- ── READY TO SHIP SECTION ── -->
          <div
            v-if="activeCartView === 'preorder' && belowMinimumItems.length > 0"
            class="minimum-alert"
            role="alert"
          >
            <div class="minimum-alert__title">⚠️ สินค้ายังไม่ถึงขั้นต่ำ</div>
            <div class="minimum-alert__body">
              รายการต่อไปนี้ยังมียอดจองไม่ครบขั้นต่ำของรอบ กรุณารอให้ยอดจองครบก่อนปิดรอบ
            </div>
            <ul class="minimum-alert__list">
              <li v-for="item in belowMinimumItems" :key="`minimum-${item.cart_id}`">
                {{ item.name }} — จองแล้ว {{ item.preorderQuantityReserved }} / ขั้นต่ำ {{ item.preorderMinimumQty }} ชิ้น
                <span v-if="item.preorderUnavailableReason">(รอบปิดแล้ว สั่งซื้อรายการนี้ไม่ได้)</span>
              </li>
            </ul>
          </div>

          <div
            v-if="activeCartView === 'ready' && readyToShipItems.length > 0"
            class="item-section"
          >
            <!-- <h3 class="item-section-title">สินค้าพร้อมส่ง</h3> -->

            <transition-group name="list" tag="div" class="item-list">
              <div
                v-for="item in readyToShipItems"
                :key="item.cart_id"
                :class="['cart-item', { 'cart-item--deleting': deletingId === item.cart_id }]"
              >
                <!-- Select checkbox -->
                <label class="item-checkbox">
                  <input
                    type="checkbox"
                    :checked="isSelected(item)"
                    @change="toggleSelect(item)"
                  />
                  <span class="item-checkbox__box" aria-hidden="true"></span>
                </label>

                <!-- Thumbnail -->
                <div class="item-img">
                  <img
                    v-if="resolveItemImage(item)"
                    :src="resolveItemImage(item)"
                    :alt="item.name"
                  />
                  <div v-else class="item-img-placeholder">
                    <svg viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg" width="32" height="32">
                      <rect width="40" height="40" rx="8" fill="#f0e6ff"/>
                      <path d="M13 27c0-3.866 3.134-7 7-7s7 3.134 7 7" stroke="#c9a8f0" stroke-width="2" stroke-linecap="round"/>
                      <circle cx="20" cy="15" r="4" stroke="#c9a8f0" stroke-width="2"/>
                    </svg>
                  </div>
                </div>

                <!-- Info -->
                <div class="item-info">
                  <p class="item-name">{{ item.name }}</p>
                  <p v-if="item.preorderRoundName" class="item-round">รอบ: {{ item.preorderRoundName }}</p>
                  <p v-if="item.flavor" class="item-flavor">รสชาติ: {{ item.flavor }}</p>
                  <p class="item-price-unit">฿{{ Number(item.price).toLocaleString() }} / ชิ้น</p>
                </div>

                <!-- Qty controls -->
                <div class="item-qty">
                  <button
                    class="qty-btn"
                    :disabled="!!item.preorderUnavailableReason || item.qty <= 1 || updatingId === item.cart_id"
                    @click="updateQty(item, item.qty - 1)"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" width="14" height="14">
                      <path
                        fill-rule="evenodd"
                        d="M3 10a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1z"
                        clip-rule="evenodd"
                      />
                    </svg>
                  </button>

                  <span v-if="updatingId === item.cart_id" class="qty-loading">
                    <svg class="spin" viewBox="0 0 24 24" fill="none" width="14" height="14">
                      <circle
                        cx="12"
                        cy="12"
                        r="10"
                        stroke="rgba(111,80,160,0.2)"
                        stroke-width="3"
                      />
                      <path
                        d="M12 2a10 10 0 0110 10"
                        stroke="#9a7dbf"
                        stroke-width="3"
                        stroke-linecap="round"
                      />
                    </svg>
                  </span>
                  <span v-else class="qty-value">{{ item.qty }}</span>

                  <button
                    class="qty-btn"
                    :disabled="
                      (item.isPreorder
                        ? item.preorderRemaining != null
                          ? item.qty >= item.preorderRemaining
                          : false
                        : item.qty >= item.stock) || updatingId === item.cart_id
                    "
                    @click="updateQty(item, item.qty + 1)"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" width="14" height="14">
                      <path
                        fill-rule="evenodd"
                        d="M10 3a1 1 0 011 1v5h5a1 1 0 110 2h-5v5a1 1 0 11-2 0v-5H4a1 1 0 110-2h5V4a1 1 0 011-1z"
                        clip-rule="evenodd"
                      />
                    </svg>
                  </button>
                </div>

                <!-- Subtotal -->
                <div class="item-subtotal">฿{{ (item.price * item.qty).toLocaleString() }}</div>

                <!-- Delete -->
                <button
                  class="delete-btn"
                  :disabled="deletingId === item.cart_id"
                  @click="removeItem(item)"
                  title="ลบออก"
                >
                  <svg
                    v-if="deletingId === item.cart_id"
                    class="spin"
                    viewBox="0 0 24 24"
                    fill="none"
                    width="16"
                    height="16"
                  >
                    <circle cx="12" cy="12" r="10" stroke="rgba(232,64,92,0.2)" stroke-width="3" />
                    <path
                      d="M12 2a10 10 0 0110 10"
                      stroke="#e8405c"
                      stroke-width="3"
                      stroke-linecap="round"
                    />
                  </svg>
                  <svg v-else viewBox="0 0 20 20" fill="currentColor" width="16" height="16">
                    <path
                      fill-rule="evenodd"
                      d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm5-1a1 1 0 00-1 1v6a1 1 0 102 0V8a1 1 0 00-1-1z"
                      clip-rule="evenodd"
                    />
                  </svg>
                </button>
              </div>
            </transition-group>
          </div>

          <!-- ── PREORDER SECTION ── -->
          <div
            v-if="activeCartView === 'preorder' && preorderItems.length > 0"
            class="item-section"
          >
            <h3 class="item-section-title">สินค้าพรีออเดอร์</h3>

            <template v-for="group in preorderGroups" :key="group.key">
              <div class="preorder-round-heading">
                <h4 class="preorder-round-heading__title">
                  {{ group.isSpecial ? 'รอบพิเศษ' : group.isMain ? 'รอบหลัก' : group.name }}
                </h4>
                <span
                  v-if="group.name !== (group.isSpecial ? 'รอบพิเศษ' : group.isMain ? 'รอบหลัก' : group.name)"
                  class="preorder-round-heading__name"
                >
                  {{ group.name }}
                </span>
              </div>

            <transition-group name="list" tag="div" class="item-list">
              <div
                v-for="item in group.items"
                :key="item.cart_id"
                :class="['cart-item', { 'cart-item--deleting': deletingId === item.cart_id }]"
              >
                <!-- Select checkbox -->
                <label class="item-checkbox">
                  <input
                    type="checkbox"
                    :disabled="!!item.preorderUnavailableReason"
                    :checked="isSelected(item)"
                    @change="toggleSelect(item)"
                  />
                  <span class="item-checkbox__box" aria-hidden="true"></span>
                </label>

                <!-- Thumbnail -->
                <div class="item-img">
                  <img
                    v-if="resolveItemImage(item)"
                    :src="resolveItemImage(item)"
                    :alt="item.name"
                  />
                  <div v-else class="item-img-placeholder">
                    <svg viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg" width="32" height="32">
                      <rect width="40" height="40" rx="8" fill="#f0e6ff"/>
                      <path d="M13 27c0-3.866 3.134-7 7-7s7 3.134 7 7" stroke="#c9a8f0" stroke-width="2" stroke-linecap="round"/>
                      <circle cx="20" cy="15" r="4" stroke="#c9a8f0" stroke-width="2"/>
                    </svg>
                  </div>
                  <span class="item-preorder-badge">พรีออเดอร์</span>
                </div>

                <!-- Info -->
                <div class="item-info">
                  <p class="item-name">{{ item.name }}</p>
                  <p v-if="item.preorderRoundName" class="item-round">รอบ: {{ item.preorderRoundName }}</p>
                  <p v-if="item.flavor" class="item-flavor">รสชาติ: {{ item.flavor }}</p>
                  <p class="item-price-unit">฿{{ Number(item.price).toLocaleString() }} / ชิ้น</p>
                </div>

                <!-- Qty controls -->
                <div class="item-qty">
                  <button
                    class="qty-btn"
                    :disabled="!!item.preorderUnavailableReason || item.qty <= 1 || updatingId === item.cart_id"
                    @click="updateQty(item, item.qty - 1)"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" width="14" height="14">
                      <path
                        fill-rule="evenodd"
                        d="M3 10a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1z"
                        clip-rule="evenodd"
                      />
                    </svg>
                  </button>

                  <span v-if="updatingId === item.cart_id" class="qty-loading">
                    <svg class="spin" viewBox="0 0 24 24" fill="none" width="14" height="14">
                      <circle
                        cx="12"
                        cy="12"
                        r="10"
                        stroke="rgba(111,80,160,0.2)"
                        stroke-width="3"
                      />
                      <path
                        d="M12 2a10 10 0 0110 10"
                        stroke="#9a7dbf"
                        stroke-width="3"
                        stroke-linecap="round"
                      />
                    </svg>
                  </span>
                  <span v-else class="qty-value">{{ item.qty }}</span>

                  <button
                    class="qty-btn"
                    :disabled="
                      !!item.preorderUnavailableReason || (!item.isPreorder && item.qty >= item.stock) || updatingId === item.cart_id
                    "
                    @click="updateQty(item, item.qty + 1)"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" width="14" height="14">
                      <path
                        fill-rule="evenodd"
                        d="M10 3a1 1 0 011 1v5h5a1 1 0 110 2h-5v5a1 1 0 11-2 0v-5H4a1 1 0 110-2h5V4a1 1 0 011-1z"
                        clip-rule="evenodd"
                      />
                    </svg>
                  </button>
                </div>

                <!-- Subtotal -->
                <div class="item-subtotal">฿{{ (item.price * item.qty).toLocaleString() }}</div>

                <!-- Delete -->
                <button
                  class="delete-btn"
                  :disabled="deletingId === item.cart_id"
                  @click="removeItem(item)"
                  title="ลบออก"
                >
                  <svg
                    v-if="deletingId === item.cart_id"
                    class="spin"
                    viewBox="0 0 24 24"
                    fill="none"
                    width="16"
                    height="16"
                  >
                    <circle cx="12" cy="12" r="10" stroke="rgba(232,64,92,0.2)" stroke-width="3" />
                    <path
                      d="M12 2a10 10 0 0110 10"
                      stroke="#e8405c"
                      stroke-width="3"
                      stroke-linecap="round"
                    />
                  </svg>
                  <svg v-else viewBox="0 0 20 20" fill="currentColor" width="16" height="16">
                    <path
                      fill-rule="evenodd"
                      d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm5-1a1 1 0 00-1 1v6a1 1 0 102 0V8a1 1 0 00-1-1z"
                      clip-rule="evenodd"
                    />
                  </svg>
                </button>
              </div>
            </transition-group>
            </template>
          </div>
        </div>

        <!-- RIGHT: order summary -->
        <aside class="cart-summary">
          <div class="summary-card">
            <h3 class="summary-title">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                width="18"
                height="18"
              >
                <path
                  d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"
                />
              </svg>
              สรุปคำสั่งซื้อ
            </h3>

            <div class="summary-rows">
              <template v-if="activeCartView === 'preorder' && activeRoundTotals.length">
                <div v-for="group in activeRoundTotals" :key="`summary-${group.key}`" class="summary-row summary-row--round">
                  <span>{{ group.name }}</span>
                  <span class="summary-round-price">฿{{ group.subtotal.toLocaleString() }}</span>
                </div>
                <div class="summary-divider"></div>
              </template>
              <div class="summary-row summary-row--total">
                <span>{{ activeLabel }}</span>
                <span class="total-price">฿{{ activeSubtotal.toLocaleString() }}</span>
              </div>
            </div>

            <p v-if="activeCartView === 'preorder'" class="preorder-auto-note">
              เมื่อแอดมินปิดรอบพรีออเดอร์ ระบบจะสร้างออเดอร์ให้อัตโนมัติ ไม่ต้องกดสั่งซื้อหรือชำระเงินจากหน้านี้
            </p>

            <button
              v-else
              class="btn-checkout"
              :disabled="selectedActiveItems.length === 0 || isCheckingOut"
              @click="checkout"
            >
              <svg
                v-if="isCheckingOut"
                class="spin"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                width="18"
                height="18"
              >
                <circle cx="12" cy="12" r="10" stroke="rgba(255,255,255,0.3)" stroke-width="3" />
                <path d="M12 2a10 10 0 0110 10" stroke="white" stroke-width="3" />
              </svg>
              <svg
                v-else
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                width="18"
                height="18"
              >
                <path d="M5 12h14M12 5l7 7-7 7" />
              </svg>
              {{ isCheckingOut ? 'กำลังสร้างออเดอร์...' : checkoutLabel }}
            </button>

            <button class="btn-continue" @click="goBack">← เลือกสินค้าเพิ่ม</button>
          </div>
        </aside>
      </div>
    </div>

    <!-- ── MOBILE STICKY CHECKOUT BAR ── -->
    <div v-if="!loading && !error && cartItems.length > 0" class="mobile-checkout-bar">
      <label class="mobile-checkout-bar__all">
        <input
          type="checkbox"
          :checked="allSelectedInView"
          @change="toggleSelectAll"
        />
        <span class="item-checkbox__box" aria-hidden="true"></span>
        <span>ทั้งหมด</span>
      </label>

      <div class="mobile-checkout-bar__total">
        <span class="mobile-checkout-bar__label">{{ activeLabel }}</span>
        <span class="mobile-checkout-bar__price">฿{{ activeSubtotal.toLocaleString() }}</span>
      </div>

      <button
        v-if="activeCartView !== 'preorder'"
        class="mobile-checkout-bar__btn"
        :disabled="selectedActiveItems.length === 0 || isCheckingOut"
        @click="checkout"
      >
        {{ isCheckingOut ? 'กำลังสั่งซื้อ...' : `${checkoutLabel} (${selectedActiveItems.length})` }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.item-unavailable { color: #9a3412; font-size: 0.85rem; line-height: 1.6; margin-top: 8px; }
.minimum-alert {
  margin: 0 0 1rem;
  padding: 1rem 1.1rem;
  border: 1px solid #f0c36d;
  border-radius: 14px;
  background: linear-gradient(145deg, #fffaf0, #fff4d8);
  color: #7a5311;
  box-shadow: 0 6px 18px rgba(174, 119, 28, 0.08);
}
.minimum-alert__title { font-weight: 900; color: #8b5e12; }
.minimum-alert__body { margin-top: 0.35rem; font-size: 0.86rem; line-height: 1.55; }
.minimum-alert__list { margin: 0.45rem 0 0; padding-left: 1.2rem; font-size: 0.82rem; line-height: 1.65; }
.preorder-notification-list { display: grid; gap: 0.7rem; margin: 0 auto 1rem; width: min(1180px, calc(100% - 2rem)); }
.preorder-notification { display: flex; gap: 0.75rem; padding: 0.9rem 1rem; border: 1px solid #f0c36d; border-radius: 14px; background: #fffaf0; color: #7a5311; box-shadow: 0 6px 18px rgba(174, 119, 28, 0.08); }
.preorder-notification--removed { border-color: #efb1bd; background: #fff3f5; color: #8e3547; }
.preorder-notification__icon { display: grid; place-items: center; flex: 0 0 1.5rem; width: 1.5rem; height: 1.5rem; border-radius: 50%; background: #e2a93b; color: #fff; font-weight: 900; }
.preorder-notification--removed .preorder-notification__icon { background: #d86679; }
.preorder-notification strong { display: block; font-size: 0.92rem; }
.preorder-notification p { margin: 0.2rem 0; font-size: 0.84rem; line-height: 1.55; }
.preorder-notification small { color: #9b7d43; font-size: 0.72rem; }
.preorder-notification--removed small { color: #a86572; }
.cart-page {
  --primary: #6f50a0;
  --primary-light: #cda2fb;
  --primary-dark: #3f2f5d;
  --bg: #f8f5ff;
  --border: #eadff5;
  --text: #3f2f5d;
  --muted: #75658f;
  --radius: 14px;
  --radius-sm: 10px;

  font-family: inherit;
  background: var(--bg);
  min-height: 100vh;
  color: var(--text);
}

/* ── NAVBAR ── */
.navbar {
  display: flex;
  align-items: center;
  gap: 1rem;
  padding: 0 1.5rem;
  height: 58px;
  background: rgba(255, 255, 255, 0.95);
  border-bottom: 1px solid var(--border);
  position: sticky;
  top: 0;
  z-index: 100;
  box-shadow: 0 2px 16px rgba(89, 61, 125, 0.08);
  backdrop-filter: blur(8px);
}
.back-btn {
  display: flex;
  align-items: center;
  gap: 0.38rem;
  background: linear-gradient(160deg, #f8f2ff, #f0e6ff);
  border: 1px solid #dcc8f5;
  border-radius: 999px;
  padding: 0.3rem 0.75rem;
  font-size: 0.8rem;
  font-weight: 800;
  color: var(--primary);
  cursor: pointer;
  font-family: inherit;
  transition: all 0.2s;
  white-space: nowrap;
}
.back-btn:hover {
  background: linear-gradient(180deg, #cda2fb, #bc8aed);
  color: #fff;
  border-color: #b788ea;
}
.back-btn:hover .back-icon {
  stroke: #fff;
}
.back-icon {
  width: 15px;
  height: 15px;
  stroke: var(--primary);
  transition: stroke 0.2s;
}
.navbar__logo {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex-shrink: 0;
}
.logo-icon {
  font-size: 1.4rem;
}
.logo-text {
  font-weight: 900;
  font-size: 1.05rem;
  color: var(--primary);
}
.navbar__title {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  margin-left: auto;
  font-size: 1rem;
  font-weight: 900;
  color: var(--primary-dark);
}
.title-cart-icon {
  width: 20px;
  height: 20px;
  stroke: var(--primary);
}
.item-count {
  font-size: 0.8rem;
  font-weight: 700;
  color: var(--muted);
}

/* ── NOTICE ── */
.notice {
  position: fixed;
  top: 66px;
  right: 1.5rem;
  z-index: 200;
  pointer-events: none;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  border-radius: 12px;
  padding: 0.65rem 1rem;
  font-size: 0.86rem;
  font-weight: 700;
  box-shadow: 0 8px 24px rgba(89, 61, 125, 0.14);
  border: 1px solid;
}
.notice--success {
  background: linear-gradient(160deg, #f0fdf5, #e4f8ef);
  border-color: #bcebd8;
  color: #1f7a5a;
}
.notice--error {
  background: linear-gradient(160deg, #fef2f2, #fde9e9);
  border-color: #f3cbcb;
  color: #8f3131;
}
.notice--warn {
  background: linear-gradient(160deg, #fffbeb, #fff8dd);
  border-color: #f5e8ad;
  color: #7d5e23;
}
.notice-icon {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
}

.slide-down-enter-active,
.slide-down-leave-active {
  transition: all 0.3s ease;
}
.slide-down-enter-from,
.slide-down-leave-to {
  opacity: 0;
  transform: translateY(-10px);
}

/* ── CONTENT ── */
.content {
  max-width: 1100px;
  margin: 0 auto;
  padding: 2rem 1.5rem;
}

/* ── STATES ── */
.state-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1rem;
  padding: 5rem 1rem;
}
.state-icon {
  width: 36px;
  height: 36px;
}
.state-msg {
  color: var(--muted);
  font-size: 0.9rem;
  font-weight: 700;
}
.error-box {
  background: #fde9e9;
  border: 1px solid #f3cbcb;
  border-radius: 10px;
  padding: 0.7rem 1.2rem;
  color: #8f3131;
  font-size: 0.86rem;
  font-weight: 700;
}
.empty-wrap {
  gap: 0.75rem;
}
.empty-emoji {
  font-size: 4rem;
}
.empty-title {
  font-size: 1.3rem;
  font-weight: 900;
  color: var(--primary-dark);
  margin: 0;
}
.empty-sub {
  font-size: 0.88rem;
  color: var(--muted);
  margin: 0;
}

/* ── LAYOUT ── */
.cart-layout {
  display: grid;
  grid-template-columns: 1fr 340px;
  gap: 1.5rem;
  align-items: start;
}

/* ── CART ITEMS ── */
.cart-items {
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
  min-width: 0;
}
.section-header {
  margin-bottom: 0.4rem;
}
.section-title {
  font-size: 1.1rem;
  font-weight: 900;
  color: var(--primary-dark);
}
.view-toggle {
  display: flex;
  gap: 0.55rem;
  margin-top: 0.75rem;
  flex-wrap: wrap;
}
.view-toggle__btn {
  border: 1px solid #d8c6f0;
  background: linear-gradient(180deg, #ffffff, #f5effd);
  color: var(--primary-dark);
  border-radius: 999px;
  padding: 0.72rem 1.05rem;
  font-size: 0.92rem;
  font-weight: 800;
  cursor: pointer;
  transition:
    transform 0.2s ease,
    background 0.2s ease,
    color 0.2s ease,
    box-shadow 0.2s ease,
    border-color 0.2s ease;
}
.view-toggle__btn:hover {
  transform: translateY(-1px);
  border-color: #c2a6ea;
  box-shadow: 0 6px 16px rgba(111, 80, 160, 0.12);
}
.view-toggle__btn--active {
  background: linear-gradient(180deg, #cda2fb, #ab7fe4);
  color: #fff;
  border-color: #b88eee;
  box-shadow: 0 10px 18px rgba(111, 80, 160, 0.2);
}

/* ── ITEM SECTIONS ── */
.item-section {
  margin-bottom: 1.5rem;
}
.item-section-title {
  font-size: 0.95rem;
  font-weight: 800;
  color: var(--primary);
  margin: 1rem 0 0.8rem 0;
  padding-bottom: 0.8rem;
  border-bottom: 2px solid var(--border);
  display: flex;
  align-items: center;
  gap: 6px;
}

.item-list {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}
.preorder-round-heading {
  display: flex;
  align-items: baseline;
  gap: 0.55rem;
  margin: 0.35rem 0;
  padding-left: 0.7rem;
  border-left: 3px solid #cda2fb;
}
.preorder-round-heading__title {
  margin: 0;
  color: var(--primary-dark);
  font-size: 0.95rem;
  font-weight: 900;
}
.preorder-round-heading__name {
  color: var(--muted);
  font-size: 0.78rem;
  font-weight: 700;
}

.cart-item {
  display: flex;
  align-items: center;
  gap: 1rem;
  background: linear-gradient(165deg, rgba(255, 255, 255, 0.96), rgba(251, 246, 255, 0.9));
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.85rem 1rem;
  box-shadow: 0 4px 14px rgba(79, 62, 108, 0.07);
  transition:
    opacity 0.3s,
    transform 0.3s;
}
.cart-item--deleting {
  opacity: 0.4;
  transform: scale(0.97);
  pointer-events: none;
}

/* Select checkbox */
.item-checkbox {
  position: relative;
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.item-checkbox input {
  position: absolute;
  inset: 0;
  opacity: 0;
  margin: 0;
  cursor: pointer;
}
.item-checkbox__box {
  width: 20px;
  height: 20px;
  border-radius: 6px;
  border: 2px solid #d8c6f0;
  background: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s ease;
}
.item-checkbox__box::after {
  content: '';
  width: 6px;
  height: 10px;
  border-right: 2px solid #fff;
  border-bottom: 2px solid #fff;
  transform: rotate(45deg) scale(0);
  transition: transform 0.15s ease;
  margin-bottom: 2px;
}
.item-checkbox input:checked + .item-checkbox__box {
  background: linear-gradient(180deg, #cda2fb, #b97be8);
  border-color: #b97be8;
}
.item-checkbox input:checked + .item-checkbox__box::after {
  transform: rotate(45deg) scale(1);
}
.item-checkbox input:disabled + .item-checkbox__box {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Item image */
.item-img {
  width: 72px;
  height: 72px;
  border-radius: 10px;
  background: linear-gradient(135deg, #f3effa, #fde9f3);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  position: relative;
  flex-shrink: 0;
}
.item-img img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.item-img-placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #f8f2ff, #ede0ff);
  border-radius: inherit;
}
.item-preorder-badge {
  position: absolute;
  bottom: 3px;
  left: 50%;
  transform: translateX(-50%);
  background: #fff2d9;
  color: #9b6210;
  border: 1px solid #f7ddb0;
  font-size: 0.6rem;
  font-weight: 800;
  padding: 0.1rem 0.38rem;
  border-radius: 999px;
  white-space: nowrap;
}

/* Item info */
.item-info {
  flex: 1;
  min-width: 0;
}
.item-name {
  font-size: 0.92rem;
  font-weight: 800;
  color: var(--primary-dark);
  margin: 0 0 0.22rem;
  white-space: normal;
  word-break: break-word;
  overflow-wrap: break-word;
}
.item-round {
  display: inline-block;
  margin: 0 0 0.2rem;
  padding: 0.1rem 0.5rem;
  border-radius: 999px;
  background: #fff1e8;
  color: #d56639;
  font-size: 0.72rem;
  font-weight: 800;
}
.item-flavor {
  margin: 0 0 0.15rem;
  font-size: 0.74rem;
  font-weight: 700;
  color: #8b7ba3;
}
.item-price-unit {
  font-size: 0.78rem;
  color: var(--muted);
  margin: 0;
  font-weight: 700;
}

/* Qty controls */
.item-qty {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex-shrink: 0;
}
.qty-btn {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid #dcc8f5;
  background: linear-gradient(160deg, #f8f2ff, #f0e6ff);
  color: var(--primary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.18s;
  flex-shrink: 0;
}
.qty-btn:hover:not(:disabled) {
  background: linear-gradient(180deg, #cda2fb, #bc8aed);
  color: #fff;
  border-color: #b788ea;
}
.qty-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.qty-value {
  font-size: 0.92rem;
  font-weight: 900;
  color: var(--primary-dark);
  min-width: 24px;
  text-align: center;
}
.qty-loading {
  min-width: 24px;
  display: flex;
  justify-content: center;
}

/* Item subtotal */
.item-subtotal {
  font-size: 1rem;
  font-weight: 900;
  color: var(--primary-dark);
  flex-shrink: 0;
  min-width: 80px;
  text-align: right;
}

/* Delete */
.delete-btn {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  border: 1px solid #f3cbcb;
  background: linear-gradient(160deg, #fff0f0, #ffe8eb);
  color: #c0404a;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.18s;
  flex-shrink: 0;
}
.delete-btn:hover:not(:disabled) {
  background: linear-gradient(180deg, #ff6b8a, #e8405c);
  color: #fff;
  border-color: #e8405c;
  box-shadow: 0 4px 12px rgba(232, 64, 92, 0.3);
}
.delete-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* ── SUMMARY ── */
.cart-summary {
  position: sticky;
  top: 74px;
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
}

.summary-card {
  background: linear-gradient(165deg, rgba(255, 255, 255, 0.97), rgba(251, 246, 255, 0.95));
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 1.4rem;
  box-shadow: 0 8px 24px rgba(79, 62, 108, 0.1);
}
.summary-title {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 1rem;
  font-weight: 900;
  color: var(--primary-dark);
  margin: 0 0 1.2rem;
  stroke: var(--primary);
}
.summary-rows {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  margin-bottom: 1.3rem;
}
.summary-row {
  display: flex;
  justify-content: space-between;
  font-size: 0.88rem;
  font-weight: 700;
  color: var(--muted);
}
.summary-row--round {
  gap: 0.75rem;
  padding: 0.45rem 0.55rem;
  border: 1px solid #eadff5;
  border-radius: 8px;
  background: #fcf9ff;
  font-size: 0.8rem;
}
.summary-round-price {
  flex-shrink: 0;
  color: var(--primary-dark);
  font-weight: 900;
}
.summary-row--total {
  color: var(--primary-dark);
  font-size: 1rem;
}
.total-price {
  font-size: 1.3rem;
  font-weight: 900;
  color: var(--primary-dark);
}
.summary-divider {
  border: none;
  border-top: 1px dashed #e2d5f0;
  margin: 0.3rem 0;
}
.summary-note {
  margin: 0.8rem 0 0.2rem;
  font-size: 0.78rem;
  line-height: 1.45;
  color: var(--muted);
}

.preorder-auto-note {
  margin: 0 0 0.8rem;
  padding: 0.7rem 0.85rem;
  border-radius: 10px;
  background: #fff7f3;
  border: 1px solid #ffe3d5;
  color: #a2623f;
  font-size: 0.8rem;
  font-weight: 700;
  line-height: 1.5;
}
.btn-checkout {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  padding: 0.75rem;
  border-radius: var(--radius-sm);
  border: 1px solid #b788ea;
  background: linear-gradient(180deg, #cda2fb, #b97be8);
  color: #fff;
  font-family: inherit;
  font-weight: 900;
  font-size: 0.96rem;
  cursor: pointer;
  transition: all 0.22s;
  box-shadow: 0 8px 18px rgba(132, 86, 179, 0.28);
  margin-bottom: 0.6rem;
}
.btn-checkout:hover {
  transform: translateY(-1px);
  box-shadow: 0 11px 22px rgba(132, 86, 179, 0.35);
}

.btn-continue {
  width: 100%;
  padding: 0.55rem;
  border: 1px solid #dcc8f5;
  border-radius: var(--radius-sm);
  background: linear-gradient(160deg, #f8f2ff, #f0e6ff);
  color: var(--primary);
  font-family: inherit;
  font-weight: 800;
  font-size: 0.84rem;
  cursor: pointer;
  transition: all 0.18s;
}
.btn-continue:hover {
  background: #ece0ff;
  border-color: #c9adf0;
}

/* ── MOBILE STICKY CHECKOUT BAR (hidden on desktop) ── */
.mobile-checkout-bar {
  display: none;
}

/* ── SHIPPING PROGRESS ── */
.ship-progress-card {
  background: linear-gradient(165deg, rgba(255, 255, 255, 0.97), rgba(251, 246, 255, 0.95));
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 1rem 1.2rem;
  box-shadow: 0 4px 14px rgba(79, 62, 108, 0.07);
}
.ship-free {
  border-color: #bcebd8;
  background: linear-gradient(165deg, #f0fdf5, #e4f8ef);
}
.ship-progress-label {
  font-size: 0.82rem;
  font-weight: 700;
  color: var(--muted);
  margin: 0 0 0.55rem;
}
.ship-free .ship-progress-label {
  color: #1f7a5a;
}
.ship-bar-bg {
  height: 6px;
  background: #eadff5;
  border-radius: 999px;
  overflow: hidden;
}
.ship-bar-fill {
  height: 100%;
  background: linear-gradient(90deg, #cda2fb, #b97be8);
  border-radius: 999px;
  transition: width 0.5s cubic-bezier(0.34, 1.2, 0.64, 1);
}
.ship-free .ship-bar-fill {
  background: linear-gradient(90deg, #6ee7b7, #34d399);
}

/* ── SHARED BUTTONS ── */
.btn {
  padding: 0.55rem 1.3rem;
  border-radius: 999px;
  font-family: inherit;
  font-weight: 800;
  font-size: 0.84rem;
  cursor: pointer;
  transition: all 0.22s;
  border: none;
}
.btn--primary {
  background: linear-gradient(180deg, #cda2fb, #b97be8);
  color: #fff;
  box-shadow: 0 8px 18px rgba(132, 86, 179, 0.28);
}
.btn--primary:hover {
  transform: translateY(-1px);
}

/* ── ANIMATIONS ── */
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.spin {
  animation: spin 0.8s linear infinite;
}

.list-move,
.list-enter-active,
.list-leave-active {
  transition: all 0.35s ease;
}
.list-enter-from {
  opacity: 0;
  transform: translateY(-12px);
}
.list-leave-to {
  opacity: 0;
  transform: translateX(30px);
}
.list-leave-active {
  position: absolute;
  width: 100%;
}

/* ── RESPONSIVE ── */
@media (max-width: 1150px) {
  .cart-layout {
    grid-template-columns: 1fr;
  }
  .cart-summary {
    position: static;
  }
}
@media (max-width: 600px) {
  .content {
    padding: 0.75rem 0.75rem 6.5rem;
  }

  /* Shopee-style compact list, no right sidebar — summary lives in the sticky bottom bar */
  .cart-summary {
    display: none;
  }

  .section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .view-toggle {
    margin-top: 0.5rem;
  }
  .view-toggle__btn {
    padding: 0.5rem 0.85rem;
    font-size: 0.82rem;
    flex: 1;
    text-align: center;
  }

  .cart-item {
    position: relative;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 0.55rem;
    padding: 0.7rem 2.4rem 0.65rem 0.6rem;
  }
  .item-checkbox {
    order: 1;
    margin-top: 2px;
  }
  .item-img {
    order: 2;
    width: 64px;
    height: 64px;
    flex: 0 0 64px;
    border-radius: 10px;
  }
  .item-info {
    order: 3;
    flex: 1 1 auto;
    min-width: 0;
  }
  .item-name {
    font-size: 0.86rem;
  }

  /* Qty row moves to its own full-width line under the checkbox/thumbnail */
  .item-qty {
    order: 4;
    flex: 1 1 100%;
    justify-content: flex-end;
    margin-top: 0.15rem;
  }

  /* Per-line subtotal is redundant with the sticky bottom total on mobile */
  .item-subtotal {
    display: none;
  }

  .delete-btn {
    order: 5;
    position: absolute;
    top: 0.55rem;
    right: 0.55rem;
    width: 28px;
    height: 28px;
    min-width: 28px;
    min-height: 28px;
  }

  .navbar {
    padding: 0 0.85rem;
  }
  .navbar__title {
    font-size: 0.88rem;
  }
  .qty-btn {
    width: 30px;
    height: 30px;
  }

  /* ── Sticky bottom checkout bar (Shopee-style) ── */
  .mobile-checkout-bar {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 40;
    background: #fff;
    border-top: 1px solid var(--border);
    box-shadow: 0 -6px 18px rgba(79, 62, 108, 0.12);
    padding: 0.6rem 0.75rem;
    padding-bottom: calc(0.6rem + env(safe-area-inset-bottom, 0px));
  }
  .mobile-checkout-bar__all {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    flex-shrink: 0;
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--muted);
    cursor: pointer;
  }
  .mobile-checkout-bar__all input {
    position: absolute;
    opacity: 0;
    width: 20px;
    height: 20px;
    margin: 0;
    cursor: pointer;
  }
  .mobile-checkout-bar__total {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    line-height: 1.25;
  }
  .mobile-checkout-bar__label {
    font-size: 0.66rem;
    font-weight: 700;
    color: var(--muted);
  }
  .mobile-checkout-bar__price {
    font-size: 1.05rem;
    font-weight: 900;
    color: var(--primary-dark);
  }
  .mobile-checkout-bar__btn {
    flex-shrink: 0;
    border: none;
    border-radius: 999px;
    padding: 0.65rem 1.1rem;
    background: linear-gradient(180deg, #cda2fb, #b97be8);
    color: #fff;
    font-family: inherit;
    font-weight: 900;
    font-size: 0.82rem;
    white-space: nowrap;
    cursor: pointer;
    box-shadow: 0 8px 18px rgba(132, 86, 179, 0.3);
  }
  .mobile-checkout-bar__btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
    box-shadow: none;
  }
}
</style>
