<script setup>
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import AdminPageHeader from '../../components/AdminPageHeader.vue'

const router = useRouter()
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE || '/api'
const loading = ref(false)
const detailLoading = ref(false)
const error = ref('')
const detailError = ref('')
const report = ref({ summary: {}, products: [], details: [], filterOptions: {} })
const filters = ref({ search: '', roundId: '', productId: '', orderStatus: '', paymentStatus: '' })
const includeCancelled = ref(false)
const selectedProduct = ref(null)
const previewImage = ref(null)
const detailPanel = ref(null)

const statusOptions = [
  ['pending', 'รอดำเนินการ'], ['slip_submitted', 'ส่งสลิปแล้ว'], ['paid', 'ชำระแล้ว'],
  ['wait_for_import_fee', 'รอค่าส่งนำเข้า'], ['pending_import_fee', 'รอชำระค่าส่งนำเข้า'],
  ['ready_to_ship', 'พร้อมจัดส่ง'], ['shipped', 'จัดส่งแล้ว'], ['delivered', 'จัดส่งสำเร็จ'],
  ['cancelled', 'ยกเลิก'],
]
const paymentOptions = [['unpaid', 'ยังไม่ชำระ'], ['pending', 'รอตรวจสอบ'], ['approved', 'อนุมัติแล้ว'], ['rejected', 'ถูกปฏิเสธ']]
const summary = computed(() => report.value.summary || {})
const products = computed(() => report.value.products || [])
const options = computed(() => report.value.filterOptions || {})
const details = computed(() => {
  if (!selectedProduct.value) return []
  return (report.value.details || []).filter(
    (row) => String(row.round_id) === String(selectedProduct.value.round_id)
      && String(row.prod_id) === String(selectedProduct.value.prod_id),
  )
})
const memberTotals = computed(() => {
  const map = new Map()
  for (const row of details.value) {
    const key = `${row.user_id || row.member_code}`
    const current = map.get(key) || { member_code: row.member_code, member_name: row.member_name, user_id: row.user_id, qty: 0, order_count: 0, total_amount: 0, orders: new Set() }
    current.qty += Number(row.qty) || 0
    current.total_amount += Number(row.line_total) || 0
    current.orders.add(row.order_id)
    current.order_count = current.orders.size
    map.set(key, current)
  }
  return [...map.values()].sort((a, b) => b.qty - a.qty)
})

function formatMoney(value) { return new Intl.NumberFormat('th-TH', { style: 'currency', currency: 'THB', maximumFractionDigits: 0 }).format(Number(value) || 0) }
function formatNumber(value) { return new Intl.NumberFormat('th-TH').format(Number(value) || 0) }
function formatDate(value, withTime = false) { if (!value) return '-'; return new Date(value).toLocaleString('th-TH', withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' }) }
function statusLabel(status) { const key = String(status || '').toLowerCase(); return Object.fromEntries(statusOptions)[key] || Object.fromEntries(paymentOptions)[key] || status || '-' }
function statusClass(status, kind = 'order') { const key = String(status || '').toLowerCase(); if (key === 'approved' || key === 'paid' || key === 'delivered') return `${kind}-status status--success`; if (key === 'cancelled' || key === 'rejected' || key.includes('invalid')) return `${kind}-status status--danger`; if (key === 'pending' || key === 'unpaid' || key === 'slip_submitted') return `${kind}-status status--warning`; return `${kind}-status status--neutral` }
function optionText(row) { return [row.flavor, row.pack_size].filter(Boolean).join(' · ') || 'ไม่มีตัวเลือก' }
function openImage(url, title) { if (url) previewImage.value = { url, title } }
function closeImage() { previewImage.value = null }
function buildParams({ product = null, includeDetails = false } = {}) {
  const params = new URLSearchParams(); const current = filters.value
  if (current.search.trim()) params.set('search', current.search.trim())
  if (current.roundId) params.set('roundId', current.roundId)
  if (current.productId) params.set('productId', current.productId)
  if (current.orderStatus) params.set('orderStatus', current.orderStatus)
  if (current.paymentStatus) params.set('paymentStatus', current.paymentStatus)
  if (product) { params.set('roundId', product.round_id); params.set('productId', product.prod_id) }
  if (includeCancelled.value) params.set('includeCancelled', 'true')
  if (includeDetails) params.set('includeDetails', 'true')
  return params
}
async function fetchReport(params) {
  const response = await fetch(`${API_BASE_URL}/admin/preorder-summary?${params.toString()}`)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.message || data.error || `โหลดข้อมูลไม่สำเร็จ (${response.status})`)
  return data
}
async function loadReport() {
  loading.value = true; error.value = ''
  try { const data = await fetchReport(buildParams({ includeDetails: true })); report.value = data; selectedProduct.value = null }
  catch (err) { error.value = err instanceof Error ? err.message : 'โหลดข้อมูลไม่สำเร็จ' }
  finally { loading.value = false }
}
async function showProduct(product) {
  selectedProduct.value = product
  detailError.value = ''
  detailLoading.value = false
  nextTick(() => detailPanel.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
}
function closeProduct() { selectedProduct.value = null; report.value = { ...report.value, details: [] } }
function clearFilters() { filters.value = { search: '', roundId: '', productId: '', orderStatus: '', paymentStatus: '' }; includeCancelled.value = false; closeProduct(); loadReport() }
function selectMember(memberCode) { closeProduct(); filters.value = { ...filters.value, search: memberCode, productId: '', roundId: '' }; loadReport() }
onMounted(loadReport)
</script>

<template>
  <main class="preorder-summary-page">
    <AdminPageHeader title="สรุปยอดพรีออเดอร์" description="ตรวจสอบสินค้า รอบพรีออเดอร์ สมาชิก รหัสคำสั่งซื้อ และจำนวนที่สั่งจากข้อมูลจริงในระบบ">
      <button class="button button--ghost" type="button" @click="router.push('/admin/preorder-rounds')">จัดการรอบพรีออเดอร์</button>
      <button class="button button--primary" type="button" :disabled="loading" @click="loadReport">{{ loading ? 'กำลังโหลด…' : 'รีเฟรชข้อมูล' }}</button>
    </AdminPageHeader>

    <section class="panel filters-panel">
      <div class="filters-grid">
        <label class="field field--wide"><span>ค้นหารหัสสมาชิก ชื่อสมาชิก รหัสสินค้า หรือชื่อสินค้า</span><input v-model="filters.search" type="search" placeholder="เช่น M0001 หรือ Happy Christmas Bib" @keyup.enter="loadReport"></label>
        <label class="field"><span>รอบพรีออเดอร์</span><select v-model="filters.roundId"><option value="">ทุกรอบ</option><option v-for="round in options.rounds || []" :key="round.round_id" :value="round.round_id">{{ round.round_name }}</option></select></label>
        <label class="field"><span>สินค้า</span><select v-model="filters.productId"><option value="">ทุกสินค้า</option><option v-for="product in options.products || []" :key="product.prod_id" :value="product.prod_id">{{ product.sku || `#${product.prod_id}` }} · {{ product.product_name }}</option></select></label>
        <label class="field"><span>สถานะคำสั่งซื้อ</span><select v-model="filters.orderStatus"><option value="">ทุกสถานะ</option><option v-for="item in statusOptions" :key="item[0]" :value="item[0]">{{ item[1] }}</option></select></label>
        <label class="field"><span>สถานะการชำระเงิน</span><select v-model="filters.paymentStatus"><option value="">ทุกสถานะ</option><option v-for="item in paymentOptions" :key="item[0]" :value="item[0]">{{ item[1] }}</option></select></label>
      </div>
      <div class="filter-actions"><label class="check"><input v-model="includeCancelled" type="checkbox"> รวมคำสั่งซื้อที่ยกเลิก</label><div class="button-row"><button class="button button--ghost" type="button" @click="clearFilters">ล้างตัวกรอง</button><button class="button button--primary" type="button" :disabled="loading" @click="loadReport">ค้นหา</button></div></div>
      <p class="filter-hint">ยอดรวมจะนับจากรายการใน order_details เพียงครั้งเดียว และเลือกสถานะการชำระเงินล่าสุดของคำสั่งซื้อ</p>
    </section>

    <div v-if="loading" class="state-box"><span class="spinner"></span><p>กำลังโหลดสรุปยอดพรีออเดอร์…</p></div>
    <div v-else-if="error" class="state-box state-box--error"><strong>เกิดข้อผิดพลาด</strong><p>{{ error }}</p><button class="button button--primary" type="button" @click="loadReport">ลองใหม่</button></div>
    <template v-else>
      <section class="summary-grid" aria-label="สรุปยอด"><article class="summary-card"><span class="summary-icon">▦</span><div><p>สินค้าพรีออเดอร์</p><strong>{{ formatNumber(summary.product_count) }}</strong><small>รหัสสินค้าไม่ซ้ำ</small></div></article><article class="summary-card"><span class="summary-icon">♙</span><div><p>สมาชิกที่สั่งซื้อ</p><strong>{{ formatNumber(summary.member_count) }}</strong><small>นับจาก User ID จริง</small></div></article><article class="summary-card"><span class="summary-icon">×</span><div><p>สินค้าที่ถูกสั่ง</p><strong>{{ formatNumber(summary.total_qty) }}</strong><small>{{ formatNumber(summary.order_count) }} คำสั่งซื้อ</small></div></article><article class="summary-card summary-card--accent"><span class="summary-icon">฿</span><div><p>ยอดรวมคำสั่งซื้อ</p><strong>{{ formatMoney(summary.total_amount) }}</strong><small>{{ formatNumber(summary.round_count) }} รอบพรีออเดอร์</small></div></article></section>

      <section class="panel"><div class="panel-heading"><div><p class="eyebrow">PRE-ORDER PRODUCTS</p><h2>รายการสินค้าพรีออเดอร์</h2><p class="muted">กด “ดูสมาชิก” เพื่อดูคำสั่งซื้อแต่ละครั้งและยอดรวมของสมาชิก</p></div><span class="result-count">{{ products.length }} รายการสินค้า/รอบ</span></div><div v-if="products.length === 0" class="empty-box">ไม่พบรายการตามตัวกรอง</div><div v-else class="table-wrap"><table class="data-table product-table"><thead><tr><th>สินค้า / ตัวเลือก</th><th>รอบพรีออเดอร์</th><th>สมาชิก</th><th>จำนวนสั่ง</th><th>ยอดรวม</th><th></th></tr></thead><tbody><tr v-for="product in products" :key="`${product.round_id}-${product.prod_id}`"><td><div class="product-cell"><button v-if="product.image_url" class="thumb-button" type="button" @click="openImage(product.image_url, product.product_name)"><img :src="product.image_url" :alt="product.product_name"></button><div><strong class="sku">{{ product.sku || `#${product.prod_id}` }}</strong><p>{{ product.product_name }}</p><small v-if="product.options">{{ product.options }}</small><small v-else-if="product.option_count">{{ product.option_count }} ตัวเลือก</small></div></div></td><td><span class="round-badge">{{ product.round_name }}</span><small class="date-line">{{ formatDate(product.start_date) }} – {{ formatDate(product.end_date) }}</small></td><td>{{ formatNumber(product.member_count) }} คน<br><small>{{ formatNumber(product.order_count) }} ออเดอร์</small></td><td><strong>{{ formatNumber(product.total_qty) }}</strong> ชิ้น</td><td class="amount">{{ formatMoney(product.total_amount) }}</td><td><button class="button button--small" type="button" @click="showProduct(product)">ดูสมาชิก →</button></td></tr></tbody></table></div></section>

      <section v-if="selectedProduct" ref="detailPanel" class="panel detail-panel"><div class="panel-heading detail-heading"><div><p class="eyebrow">MEMBER ORDER DETAILS</p><h2>{{ selectedProduct.product_name }}</h2><p class="muted"><span class="sku">{{ selectedProduct.sku || `#${selectedProduct.prod_id}` }}</span> · {{ selectedProduct.round_name }}</p></div><button class="button button--ghost" type="button" @click="closeProduct">ปิดรายละเอียด</button></div><div v-if="detailLoading" class="state-box state-box--compact"><span class="spinner"></span><p>กำลังโหลดรายการสมาชิก…</p></div><div v-else-if="detailError" class="state-box state-box--error"><p>{{ detailError }}</p></div><template v-else><div class="detail-kpis"><div><span>สมาชิก</span><strong>{{ memberTotals.length }}</strong></div><div><span>จำนวนรวม</span><strong>{{ formatNumber(details.reduce((sum, row) => sum + row.qty, 0)) }} ชิ้น</strong></div><div><span>ยอดรวม</span><strong>{{ formatMoney(details.reduce((sum, row) => sum + row.line_total, 0)) }}</strong></div></div><h3 class="subheading">ยอดรวมแยกตามสมาชิก</h3><div class="table-wrap"><table class="data-table member-table"><thead><tr><th>รหัสสมาชิก / User ID</th><th>ชื่อสมาชิก</th><th>จำนวนรวม</th><th>จำนวนออเดอร์</th><th>ยอดรวม</th><th></th></tr></thead><tbody><tr v-for="member in memberTotals" :key="member.member_code"><td><strong class="member-code">{{ member.member_code }}</strong><small>User ID: {{ member.user_id || '-' }}</small></td><td>{{ member.member_name }}</td><td><strong>{{ formatNumber(member.qty) }}</strong> ชิ้น</td><td>{{ member.order_count }}</td><td class="amount">{{ formatMoney(member.total_amount) }}</td><td><button class="link-button" type="button" @click="selectMember(member.member_code)">ดูประวัติสมาชิก</button></td></tr></tbody></table></div><h3 class="subheading">คำสั่งซื้อแต่ละครั้ง</h3><div v-if="details.length === 0" class="empty-box">ไม่พบรายการสมาชิกตามตัวกรอง</div><div v-else class="table-wrap"><table class="data-table order-detail-table"><thead><tr><th>สมาชิก / User ID</th><th>รหัสคำสั่งซื้อ / วันที่</th><th>ตัวเลือก</th><th>จำนวน</th><th>ราคาต่อชิ้น</th><th>ยอดรวม</th><th>สถานะ</th><th>ชำระเงิน</th></tr></thead><tbody><tr v-for="row in details" :key="row.detail_id"><td><strong class="member-code">{{ row.member_code }}</strong><small>User ID: {{ row.user_id || '-' }} · {{ row.member_name }}</small></td><td><strong>#{{ row.order_id }}</strong><small>{{ formatDate(row.order_date, true) }}</small></td><td>{{ optionText(row) }}</td><td><strong>{{ formatNumber(row.qty) }}</strong></td><td>{{ formatMoney(row.unit_price) }}</td><td class="amount">{{ formatMoney(row.line_total) }}</td><td><span :class="statusClass(row.order_status)">{{ statusLabel(row.order_status) }}</span></td><td><span :class="statusClass(row.payment_status, 'payment')">{{ statusLabel(row.payment_status) }}</span></td></tr></tbody></table></div></template></section>
    </template>
    <div v-if="selectedProduct" class="detail-overlay" @click.self="closeProduct"></div>
    <div v-if="previewImage" class="modal-backdrop" @click.self="closeImage"><div class="image-modal"><button class="modal-close" type="button" @click="closeImage">×</button><img :src="previewImage.url" :alt="previewImage.title"><p>{{ previewImage.title }}</p></div></div>
  </main>
</template>

<style scoped>
.preorder-summary-page{--ink:#432f61;--muted:#7d6d91;--line:#eadff3;--purple:#a66de6;max-width:1440px;margin:1.5rem auto;padding:0 1rem 3rem;display:grid;gap:1rem;color:var(--ink);font-family:'Kanit',sans-serif}.panel,.summary-card{background:rgba(255,255,255,.92);border:1px solid var(--line);border-radius:18px;box-shadow:0 5px 18px rgba(89,56,126,.05)}.panel{padding:1.35rem}.filters-panel{background:#fffaff}.filters-grid{display:grid;grid-template-columns:2fr repeat(4,1fr);gap:.8rem}.field{display:grid;gap:.35rem;color:#604d7f;font-size:.78rem;font-weight:700}.field--wide{min-width:220px}.field input,.field select{width:100%;box-sizing:border-box;border:1px solid #ddd1ed;border-radius:10px;padding:.62rem .75rem;color:var(--ink);background:#fff;font:inherit;font-size:.84rem}.field input:focus,.field select:focus{outline:none;border-color:var(--purple);box-shadow:0 0 0 3px #a66de622}.filter-actions,.button-row,.panel-heading,.detail-heading{display:flex;align-items:center;justify-content:space-between;gap:.8rem;flex-wrap:wrap}.filter-actions{margin-top:1rem}.check{color:var(--muted);font-size:.82rem}.check input{accent-color:var(--purple)}.filter-hint,.muted,.date-line,small{color:var(--muted);font-size:.78rem}.filter-hint{margin:.8rem 0 0}.button{border:0;border-radius:10px;padding:.62rem 1rem;font:inherit;font-weight:700;cursor:pointer;transition:.18s ease}.button:disabled{cursor:wait;opacity:.55}.button--primary{color:#fff;background:linear-gradient(135deg,#a66de6,#ff93b8)}.button--ghost{color:#553b77;background:#faf5ff;border:1px solid #d9c7ed}.button--small{padding:.45rem .75rem;color:#fff;background:#9e6cdb;font-size:.8rem}.button:hover:not(:disabled){transform:translateY(-1px);filter:brightness(1.03)}.summary-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:.9rem}.summary-card{display:flex;gap:.9rem;align-items:center;padding:1rem}.summary-card--accent{background:linear-gradient(135deg,#fff7fb,#f5edff)}.summary-icon{display:grid;place-items:center;width:42px;height:42px;border-radius:13px;color:#fff;background:linear-gradient(135deg,#a66de6,#ff93b8);font-size:1.2rem;font-weight:800}.summary-card p{margin:0;color:var(--muted);font-size:.82rem}.summary-card strong{display:block;margin:.1rem 0;font-size:1.45rem}.summary-card small{font-size:.72rem}.eyebrow{margin:0 0 .2rem;color:var(--purple);font-size:.7rem;font-weight:800;letter-spacing:.08em}h2{margin:0;font-size:1.25rem}.panel-heading{align-items:flex-start;margin-bottom:1rem}.result-count{color:var(--muted);font-size:.8rem}.table-wrap{overflow-x:auto}.data-table{width:100%;min-width:980px;border-collapse:collapse}.data-table th{padding:.75rem .7rem;border-bottom:2px solid #f1e8f7;color:#88749e;text-align:left;font-size:.7rem;white-space:nowrap}.data-table td{padding:.8rem .7rem;border-bottom:1px solid #f2eaf8;vertical-align:middle;font-size:.84rem}.data-table tr:last-child td{border-bottom:0}.data-table tbody tr:hover{background:#fdfaff}.data-table td small{display:block;margin-top:.22rem}.product-cell{display:flex;align-items:center;gap:.7rem;min-width:250px}.product-cell p{margin:.12rem 0;font-weight:700}.sku,.member-code{color:#7446a7;font-weight:800}.thumb-button{padding:0;border:0;background:none;cursor:zoom-in}.thumb-button img{width:54px;height:54px;object-fit:cover;border-radius:11px;border:1px solid var(--line)}.round-badge{display:inline-block;padding:.26rem .55rem;border-radius:999px;color:#68419a;background:#f2eaff;font-size:.75rem;font-weight:700}.date-line{display:block;margin-top:.35rem;white-space:nowrap}.amount{color:#9756c9;font-weight:800;white-space:nowrap}.detail-panel{border-color:#dcc8ee}.detail-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:.7rem;margin:0 0 1.2rem}.detail-kpis div{padding:.7rem .85rem;border-radius:12px;background:#faf6ff;border:1px solid var(--line)}.detail-kpis span{display:block;color:var(--muted);font-size:.75rem}.detail-kpis strong{font-size:1.15rem}.subheading{margin:1.2rem 0 .6rem;font-size:1rem}.link-button{border:0;padding:0;color:#8c52c1;background:transparent;font:inherit;font-size:.76rem;font-weight:700;cursor:pointer}.link-button:hover{text-decoration:underline}.order-status,.payment-status{display:inline-block;border-radius:999px;padding:.25rem .55rem;font-size:.7rem;font-weight:700;white-space:nowrap}.status--success{color:#18794e;background:#e9f8ef}.status--warning{color:#9b6500;background:#fff6dc}.status--danger{color:#b23b4b;background:#ffebef}.status--neutral{color:#6f5a82;background:#f1eaf7}.state-box,.empty-box{padding:2.5rem 1rem;text-align:center;color:var(--muted)}.state-box--compact{padding:1rem}.state-box--error{color:#b23b4b}.state-box p{margin:.35rem 0 1rem}.spinner{display:inline-block;width:28px;height:28px;border:3px solid #a66de633;border-top-color:var(--purple);border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}.modal-backdrop{position:fixed;inset:0;z-index:20;display:grid;place-items:center;padding:1rem;background:#432f6180}.image-modal{position:relative;width:min(520px,100%);padding:1rem;border-radius:18px;background:#fff;text-align:center}.image-modal img{max-width:100%;max-height:70vh;object-fit:contain;border-radius:12px}.image-modal p{margin:.6rem 0 0;font-weight:700}.modal-close{position:absolute;right:.6rem;top:.5rem;width:30px;height:30px;border:1px solid var(--line);border-radius:50%;background:#fff;color:var(--ink);font-size:1.3rem;cursor:pointer}@media (max-width:1100px){.filters-grid{grid-template-columns:repeat(2,1fr)}.field--wide{grid-column:1/-1}.summary-grid{grid-template-columns:repeat(2,1fr)}}@media (max-width:650px){.preorder-summary-page{padding:0 .6rem 2rem;margin-top:.7rem}.panel{padding:1rem;border-radius:15px}.filters-grid,.summary-grid,.detail-kpis{grid-template-columns:1fr}.field--wide{grid-column:auto}.summary-card strong{font-size:1.25rem}.button-row{width:100%}.button-row .button{flex:1}h2{font-size:1.1rem}}
.detail-panel{position:fixed;inset:4vh 4vw;z-index:30;max-height:92vh;overflow:auto;background:#fff;opacity:1;border-color:#dcc8ee;box-shadow:0 24px 70px rgba(67,47,97,.28),0 0 0 100vmax rgba(67,47,97,.55);overscroll-behavior:contain}.detail-heading{position:sticky;top:-1.35rem;z-index:1;padding:0 0 1rem;background:#fff}
@media (max-width:650px){.detail-panel{inset:1rem .6rem;max-height:calc(100vh - 2rem)}.detail-heading{top:-1rem}}
.detail-overlay{position:fixed;inset:0;z-index:29;background:rgba(67,47,97,.58)}.detail-panel{inset:auto;top:50%;left:50%;width:min(1320px,calc(100vw - 32px));height:min(88vh,820px);max-height:none;transform:translate(-50%,-50%);box-shadow:0 24px 70px rgba(67,47,97,.34)}
@media (max-width:650px){.detail-panel{width:calc(100vw - 20px);height:calc(100vh - 32px);max-height:none}}
</style>
