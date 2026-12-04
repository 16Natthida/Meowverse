<script setup>
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const route = useRoute()
const router = useRouter()
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE || '/api'
const TICKET_KEY = 'meowverse-line-registration-ticket'
const loading = ref(true)
const error = ref('')
const request = ref(null)

async function fetchStatus() {
  const ticket = sessionStorage.getItem(TICKET_KEY) || ''
  if (!ticket) {
    error.value = 'ไม่พบเซสชันสมัคร กรุณาเริ่มสมัครผ่าน LINE ใหม่'
    loading.value = false
    return
  }
  try {
    const response = await fetch(`${API_BASE_URL}/registration/status`, {
      headers: { 'X-Registration-Ticket': ticket },
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.success) throw new Error(data?.error || 'ตรวจสอบสถานะไม่สำเร็จ')
    request.value = data.request
  } catch (err) {
    error.value = err.message || 'ตรวจสอบสถานะไม่สำเร็จ'
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  const fromUrl = String(route.query.ticket || '').trim()
  if (fromUrl) {
    sessionStorage.setItem(TICKET_KEY, fromUrl)
    await router.replace({ path: '/register-line/status' })
  }
  await fetchStatus()
})
</script>

<template>
  <main class="status-page">
    <section class="status-card">
      <div class="line-mark">LINE</div>
      <h1>สถานะคำขอสมัครสมาชิก</h1>
      <p v-if="loading" class="muted">กำลังตรวจสอบสถานะ...</p>
      <p v-else-if="error" class="error-box" role="alert">{{ error }}</p>
      <template v-else-if="request">
        <div class="status-pill" :class="`status-${request.status}`">{{ request.statusLabel }}</div>
        <p class="muted">ชื่อ: {{ request.full_name }}</p>
        <p v-if="request.status === 'pending'" class="muted">กรุณารอแอดมินตรวจสอบ ระบบจะแจ้งผลทาง LINE</p>
        <p v-if="request.status === 'rejected'" class="reason">เหตุผล: {{ request.reject_reason || '-' }}</p>
        <p v-if="request.status === 'approved'" class="success-box">อนุมัติแล้ว คุณสามารถออกจากหน้านี้และเข้าสู่ระบบด้วย LINE ได้</p>
      </template>
      <div class="actions">
        <button type="button" @click="fetchStatus">ตรวจสอบอีกครั้ง</button>
        <button v-if="request?.status === 'rejected'" type="button" class="secondary" @click="router.replace('/register-line')">สมัครใหม่</button>
        <button type="button" class="secondary" @click="router.replace('/login')">กลับหน้า Login</button>
      </div>
    </section>
  </main>
</template>

<style scoped>
.status-page { min-height: 100vh; display: grid; place-items: center; padding: 1rem; background: #f8f5ff; color: #3f2f5d; font-family: 'Kanit', sans-serif; }
.status-card { width: min(100%, 480px); padding: 2rem; border: 1px solid #e8dff4; border-radius: 24px; background: #fff; text-align: center; box-shadow: 0 16px 40px rgba(111, 80, 160, 0.1); }
.line-mark { display: inline-flex; padding: 0.35rem 0.8rem; border-radius: 999px; background: #06c755; color: #fff; font-weight: 800; }
h1 { margin: 1rem 0; font-size: 1.45rem; }
.muted { color: #756581; line-height: 1.7; }
.status-pill { display: inline-block; margin: 0.5rem 0; padding: 0.45rem 1rem; border-radius: 999px; font-weight: 800; }
.status-pending { color: #92400e; background: #fef3c7; }
.status-approved { color: #166534; background: #dcfce7; }
.status-rejected { color: #991b1b; background: #fee2e2; }
.reason, .error-box, .success-box { padding: 0.75rem; border-radius: 10px; line-height: 1.6; }
.reason, .error-box { color: #9f1239; background: #fff1f2; }
.success-box { color: #166534; background: #f0fdf4; }
.actions { display: grid; gap: 0.65rem; margin-top: 1.25rem; }
button { width: 100%; border: 0; border-radius: 12px; padding: 0.75rem 1rem; font: inherit; font-weight: 700; cursor: pointer; background: #8b5ac1; color: #fff; }
button.secondary { color: #6d42a2; background: #fff; border: 1px solid #dfd2f1; }
</style>

