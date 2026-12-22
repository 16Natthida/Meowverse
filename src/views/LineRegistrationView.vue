<script setup>
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const route = useRoute()
const router = useRouter()
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE || '/api'
const TICKET_KEY = 'meowverse-line-registration-ticket'

const fullName = ref('')
const phone = ref('')
const address = ref('')
const ticket = ref('')
const loading = ref(false)
const error = ref('')

function storeTicket() {
  const fromUrl = String(route.query.ticket || '').trim()
  if (fromUrl) {
    ticket.value = fromUrl
    sessionStorage.setItem(TICKET_KEY, fromUrl)
    router.replace({ path: '/register-line' })
    return
  }
  ticket.value = sessionStorage.getItem(TICKET_KEY) || ''
}

async function submitRegistration() {
  error.value = ''
  if (!ticket.value) {
    error.value = 'ลิงก์สมัครหมดอายุ กรุณาเริ่มสมัครผ่าน LINE ใหม่'
    return
  }
  if (!fullName.value.trim() || !phone.value.trim() || !address.value.trim()) {
    error.value = 'กรุณากรอกชื่อ เบอร์โทร และที่อยู่ให้ครบถ้วน'
    return
  }

  loading.value = true
  try {
    const response = await fetch(`${API_BASE_URL}/registration/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticket: ticket.value,
        full_name: fullName.value,
        phone: phone.value,
        address: address.value,
      }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.success) throw new Error(data?.error || 'ส่งคำขอสมัครไม่สำเร็จ')
    await router.replace({ path: '/register-line/status' })
  } catch (err) {
    error.value = err.message || 'ส่งคำขอสมัครไม่สำเร็จ'
  } finally {
    loading.value = false
  }
}

onMounted(storeTicket)
</script>

<template>
  <main class="registration-page">
    <section class="registration-card">
      <div class="line-mark">LINE</div>
      <p class="eyebrow">สมัครสมาชิกใหม่</p>
      <h1>สมัครสมาชิกผ่าน LINE</h1>
      <p class="intro">กรอกข้อมูลให้ครบถ้วน ระบบจะส่งคำขอให้แอดมินตรวจสอบ และแจ้งผลผ่าน LINE</p>

      <form @submit.prevent="submitRegistration">
        <label>
          ชื่อ-นามสกุล
          <input v-model="fullName" type="text" maxlength="255" autocomplete="name" required />
        </label>
        <label>
          เบอร์โทรศัพท์
          <input v-model="phone" type="tel" maxlength="50" autocomplete="tel" required />
        </label>
        <label>
          ที่อยู่
          <textarea v-model="address" rows="4" maxlength="1000" autocomplete="street-address" required></textarea>
        </label>
        <p v-if="error" class="error-box" role="alert">{{ error }}</p>
        <button type="submit" :disabled="loading">
          {{ loading ? 'กำลังส่งคำขอ...' : 'ส่งคำขอสมัคร' }}
        </button>
      </form>

      <p class="privacy-note">ข้อมูลนี้ใช้สำหรับตรวจสอบและสร้างบัญชีสมาชิกของร้านเท่านั้น</p>
      <button class="back-button" type="button" @click="router.replace('/login')">กลับหน้า Login</button>
    </section>
  </main>
</template>

<style scoped>
.registration-page { min-height: 100vh; display: grid; place-items: center; padding: 1rem; background: #f8f5ff; color: #3f2f5d; font-family: 'Kanit', sans-serif; }
.registration-card { width: min(100%, 520px); padding: 2rem; border: 1px solid #e8dff4; border-radius: 24px; background: #fff; box-shadow: 0 16px 40px rgba(111, 80, 160, 0.1); }
.line-mark { display: inline-flex; padding: 0.35rem 0.8rem; border-radius: 999px; background: #06c755; color: #fff; font-weight: 800; }
.eyebrow { margin: 1rem 0 0.2rem; color: #8b6caf; font-size: 0.85rem; font-weight: 700; }
h1 { margin: 0; font-size: 1.6rem; }
.intro, .privacy-note { color: #756581; line-height: 1.7; }
form { display: grid; gap: 1rem; margin-top: 1.25rem; }
label { display: grid; gap: 0.4rem; color: #604678; font-weight: 700; font-size: 0.9rem; }
input, textarea { width: 100%; box-sizing: border-box; border: 1px solid #dfd2f1; border-radius: 12px; padding: 0.75rem; font: inherit; color: #35284f; background: #fcfaff; }
textarea { resize: vertical; }
button { width: 100%; border: 0; border-radius: 12px; padding: 0.8rem 1rem; font: inherit; font-weight: 700; cursor: pointer; background: #8b5ac1; color: #fff; }
button:disabled { opacity: 0.6; cursor: wait; }
.error-box { margin: 0; padding: 0.7rem; border-radius: 10px; color: #9f1239; background: #fff1f2; }
.privacy-note { margin: 1rem 0 0; font-size: 0.82rem; }
.back-button { margin-top: 0.75rem; color: #6d42a2; background: transparent; border: 1px solid #dfd2f1; }
</style>

