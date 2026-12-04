<script setup>
import { computed, onMounted, ref } from 'vue'
import AdminPageHeader from '../../components/AdminPageHeader.vue'

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE || '/api'
const activeStatus = ref('pending')
const items = ref([])
const loading = ref(false)
const error = ref('')
const page = ref(1)
const total = ref(0)
const pageSize = 20
const actionId = ref(null)
const pendingCount = computed(() => (activeStatus.value === 'pending' ? total.value : null))

async function loadRequests() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch(`${API_BASE_URL}/registration/admin/registrations?status=${activeStatus.value}&page=${page.value}&pageSize=${pageSize}`)
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.success) throw new Error(data?.error || 'โหลดคำขอสมัครไม่สำเร็จ')
    items.value = data.items || []
    total.value = Number(data.total || 0)
  } catch (err) {
    error.value = err.message || 'โหลดคำขอสมัครไม่สำเร็จ'
  } finally {
    loading.value = false
  }
}

function selectStatus(status) {
  activeStatus.value = status
  page.value = 1
  loadRequests()
}

async function approve(item) {
  if (!window.confirm(`ยืนยันอนุมัติ ${item.full_name} และสร้างบัญชีสมาชิกหรือไม่?`)) return
  actionId.value = item.id
  error.value = ''
  try {
    const response = await fetch(`${API_BASE_URL}/registration/admin/registrations/${item.id}/approve`, { method: 'POST' })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.success) throw new Error(data?.error || 'อนุมัติไม่สำเร็จ')
    window.alert(`${data.message}\nรหัสสมาชิก: ${data.username}${data.notification?.status === 'failed' ? '\nส่ง LINE ไม่สำเร็จ แต่บัญชีถูกสร้างแล้ว' : ''}`)
    await loadRequests()
  } catch (err) {
    error.value = err.message || 'อนุมัติไม่สำเร็จ'
  } finally {
    actionId.value = null
  }
}

async function reject(item) {
  const reason = window.prompt('กรุณาระบุเหตุผลที่ปฏิเสธ')
  if (!reason?.trim()) return
  actionId.value = item.id
  error.value = ''
  try {
    const response = await fetch(`${API_BASE_URL}/registration/admin/registrations/${item.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.success) throw new Error(data?.error || 'ปฏิเสธไม่สำเร็จ')
    await loadRequests()
  } catch (err) {
    error.value = err.message || 'ปฏิเสธไม่สำเร็จ'
  } finally {
    actionId.value = null
  }
}

onMounted(loadRequests)
</script>

<template>
  <main class="admin-registration-page">
    <AdminPageHeader title="คำขอสมัครสมาชิก" description="ตรวจสอบและอนุมัติสมาชิกใหม่ที่สมัครผ่าน LINE">
      <template #details><span class="total-label">ทั้งหมด {{ pendingCount ?? total }} รายการ</span></template>
    </AdminPageHeader>

    <div class="page-actions">
      <button v-for="status in ['pending', 'approved', 'rejected']" :key="status" type="button" :class="{ active: activeStatus === status }" @click="selectStatus(status)">
        {{ status === 'pending' ? 'รอตรวจสอบ' : status === 'approved' ? 'อนุมัติแล้ว' : 'ปฏิเสธแล้ว' }}
      </button>
      <RouterLink class="members-link" to="/admin/line-members">ดูสถานะสมาชิก LINE</RouterLink>
    </div>

    <p v-if="error" class="error-box" role="alert">{{ error }}</p>
    <p v-if="loading" class="empty">กำลังโหลด...</p>
    <div v-else-if="items.length" class="table-wrap">
      <table>
        <thead><tr><th>ผู้สมัคร</th><th>เบอร์โทร</th><th>ที่อยู่</th><th>คำเตือน</th><th>สถานะ LINE</th><th>จัดการ</th></tr></thead>
        <tbody>
          <tr v-for="item in items" :key="item.id">
            <td><strong>{{ item.full_name }}</strong><small>{{ item.line_display_name || item.line_user_id }}</small></td>
            <td>{{ item.phone }}</td>
            <td class="address-cell">{{ item.address }}</td>
            <td><span v-if="item.hasDuplicateWarning" class="warning">พบชื่อ/เบอร์ใกล้เคียง ({{ item.duplicateMembers.length }})</span><span v-else>-</span></td>
            <td><span v-if="item.notification_status === 'sent'" class="sent">ส่งแล้ว</span><span v-else-if="item.notification_status === 'failed'" class="failed">ส่งไม่สำเร็จ</span><span v-else>-</span></td>
            <td class="actions" v-if="item.status === 'pending'"><button type="button" class="approve" :disabled="actionId === item.id" @click="approve(item)">อนุมัติ</button><button type="button" class="reject" :disabled="actionId === item.id" @click="reject(item)">ปฏิเสธ</button></td>
            <td v-else>{{ item.statusLabel }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="empty">ยังไม่มีรายการ</p>
    <div class="pagination"><button type="button" :disabled="page <= 1" @click="page--; loadRequests()">ก่อนหน้า</button><span>หน้า {{ page }}</span><button type="button" :disabled="page * pageSize >= total" @click="page++; loadRequests()">ถัดไป</button></div>
  </main>
</template>

<style scoped>
.admin-registration-page { min-height: 100vh; padding: 1.5rem; background: #faf8ff; color: #3f2f5d; font-family: 'Kanit', sans-serif; }
.total-label { color: #71558d; }
.page-actions { display: flex; flex-wrap: wrap; gap: 0.6rem; margin: 1rem 0; align-items: center; }
.page-actions button, .members-link { padding: 0.65rem 0.9rem; border: 1px solid #dfd2f1; border-radius: 10px; background: #fff; color: #604678; font: inherit; font-weight: 700; cursor: pointer; text-decoration: none; }
.page-actions button.active { background: #8b5ac1; color: #fff; border-color: #8b5ac1; }
.members-link { margin-left: auto; }
.table-wrap { overflow-x: auto; border: 1px solid #e8dff4; border-radius: 16px; background: #fff; }
table { width: 100%; min-width: 920px; border-collapse: collapse; }
th, td { padding: 0.85rem; border-bottom: 1px solid #f0eafa; text-align: left; vertical-align: top; }
th { color: #71558d; font-size: 0.85rem; background: #fcfaff; }
td small { display: block; margin-top: 0.25rem; color: #927fa5; }
.address-cell { max-width: 240px; white-space: pre-wrap; }
.warning, .sent, .failed { display: inline-block; padding: 0.25rem 0.45rem; border-radius: 7px; font-size: 0.82rem; }
.warning { color: #92400e; background: #fef3c7; }.sent { color: #166534; background: #dcfce7; }.failed { color: #991b1b; background: #fee2e2; }
.actions { display: flex; gap: 0.4rem; }.actions button { border: 0; border-radius: 8px; padding: 0.45rem 0.65rem; color: #fff; font: inherit; cursor: pointer; }.approve { background: #16a34a; }.reject { background: #dc2626; }.actions button:disabled { opacity: 0.5; }
.error-box { padding: 0.75rem; border-radius: 10px; color: #991b1b; background: #fee2e2; }.empty { padding: 2rem; text-align: center; color: #8b7897; }.pagination { display: flex; justify-content: center; align-items: center; gap: 1rem; margin: 1rem; }.pagination button { padding: 0.5rem 0.75rem; border: 1px solid #dfd2f1; border-radius: 8px; background: #fff; cursor: pointer; }.pagination button:disabled { opacity: 0.5; cursor: not-allowed; }
@media (max-width: 700px) { .admin-registration-page { padding: 1rem; }.members-link { margin-left: 0; } }
</style>

