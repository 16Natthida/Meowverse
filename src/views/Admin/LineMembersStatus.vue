<script setup>
import { onMounted, ref } from 'vue'
import AdminPageHeader from '../../components/AdminPageHeader.vue'

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE || '/api'
const search = ref('')
const linked = ref('all')
const items = ref([])
const loading = ref(false)
const error = ref('')

async function loadMembers() {
  loading.value = true
  error.value = ''
  try {
    const query = new URLSearchParams({ search: search.value, linked: linked.value, pageSize: '50' })
    const response = await fetch(`${API_BASE_URL}/registration/admin/members/line-status?${query}`)
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.success) throw new Error(data?.error || 'โหลดสมาชิกไม่สำเร็จ')
    items.value = data.items || []
  } catch (err) {
    error.value = err.message || 'โหลดสมาชิกไม่สำเร็จ'
  } finally {
    loading.value = false
  }
}

onMounted(loadMembers)
</script>

<template>
  <main class="members-page">
    <AdminPageHeader title="สถานะสมาชิก LINE" description="ค้นหาและตรวจสอบสมาชิกที่ผูก LINE แล้วหรือยัง">
      <template #details><RouterLink to="/admin/registrations" class="back-link">กลับคำขอสมัคร</RouterLink></template>
    </AdminPageHeader>
    <div class="filters"><input v-model="search" placeholder="ค้นหารหัสสมาชิก ชื่อ หรือเบอร์โทร" @keyup.enter="loadMembers" /><select v-model="linked"><option value="all">ทั้งหมด</option><option value="linked">ผูก LINE แล้ว</option><option value="unlinked">ยังไม่ผูก LINE</option></select><button type="button" @click="loadMembers">ค้นหา</button></div>
    <p v-if="error" class="error-box">{{ error }}</p><p v-if="loading" class="empty">กำลังโหลด...</p>
    <div v-else class="table-wrap"><table><thead><tr><th>รหัสสมาชิก</th><th>ชื่อ</th><th>เบอร์โทร</th><th>สถานะ</th><th>ชื่อใน LINE</th><th>วันที่ผูก</th></tr></thead><tbody><tr v-for="item in items" :key="item.user_id"><td>{{ item.username }}</td><td>{{ item.full_name }}</td><td>{{ item.phone_number || '-' }}</td><td><span :class="item.line_user_id ? 'linked' : 'unlinked'">{{ item.line_user_id ? 'ผูกแล้ว' : 'ยังไม่ผูก' }}</span></td><td>{{ item.line_display_name || '-' }}</td><td>{{ item.line_linked_at || '-' }}</td></tr><tr v-if="!items.length"><td colspan="6" class="empty">ไม่พบข้อมูล</td></tr></tbody></table></div>
  </main>
</template>

<style scoped>
.members-page { min-height: 100vh; padding: 1.5rem; background: #faf8ff; color: #3f2f5d; font-family: 'Kanit', sans-serif; }.back-link { color: #6d42a2; text-decoration: none; }.filters { display: flex; gap: 0.6rem; margin: 1rem 0; }.filters input, .filters select { padding: 0.7rem; border: 1px solid #dfd2f1; border-radius: 10px; font: inherit; }.filters input { flex: 1; }.filters button { padding: 0.7rem 1rem; border: 0; border-radius: 10px; background: #8b5ac1; color: #fff; font: inherit; font-weight: 700; }.table-wrap { overflow-x: auto; border: 1px solid #e8dff4; border-radius: 16px; background: #fff; }table { width: 100%; border-collapse: collapse; }th, td { padding: 0.8rem; border-bottom: 1px solid #f0eafa; text-align: left; }th { color: #71558d; }.linked, .unlinked { padding: 0.25rem 0.45rem; border-radius: 7px; font-size: 0.82rem; }.linked { color: #166534; background: #dcfce7; }.unlinked { color: #92400e; background: #fef3c7; }.error-box { padding: 0.75rem; border-radius: 10px; color: #991b1b; background: #fee2e2; }.empty { padding: 1.5rem; text-align: center; color: #8b7897; }@media (max-width: 700px) { .members-page { padding: 1rem; }.filters { flex-direction: column; } }
</style>

