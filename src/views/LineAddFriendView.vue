<script setup>
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const router = useRouter()
const route = useRoute()
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE || '/api'
const addFriendUrl = ref('')
const registrationEnabled = ref(false)
const loading = ref(true)
const mode = String(route.query.mode || '')
const isRegistrationMode = mode === 'register'
const returnPath = mode === 'link' ? '/profile' : '/login'

async function fetchLineConfig() {
  try {
    const response = await fetch(`${API_BASE_URL}/auth/line/config`)
    const data = await response.json().catch(() => null)
    if (response.ok && data?.enabled) {
      addFriendUrl.value = String(data.addFriendUrl || '')
      registrationEnabled.value = data.registrationEnabled === true
    }
  } catch {
    addFriendUrl.value = ''
  } finally {
    loading.value = false
  }
}

async function continueFlow() {
  if (!isRegistrationMode || !registrationEnabled.value) {
    router.push(returnPath)
    return
  }
  try {
    const response = await fetch(`${API_BASE_URL}/auth/line/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'register' }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.authorizeUrl) {
      throw new Error(data?.error || 'ไม่สามารถเริ่มสมัครสมาชิกผ่าน LINE ได้')
    }
    window.location.assign(data.authorizeUrl)
  } catch (error) {
    window.alert(error.message || 'ไม่สามารถเริ่มสมัครสมาชิกผ่าน LINE ได้')
  }
}

onMounted(fetchLineConfig)
</script>

<template>
  <main class="line-friend-page">
    <section class="line-friend-card">
      <div class="line-mark">LINE</div>
      <h1>เพิ่มเพื่อน LINE Official Account</h1>
      <p>กรุณาเพิ่มเพื่อน LINE ของร้านก่อน แล้วกลับมาลองเชื่อมต่อบัญชีอีกครั้ง</p>

      <a
        v-if="!loading && addFriendUrl"
        class="line-button"
        :href="addFriendUrl"
        target="_blank"
        rel="noopener noreferrer"
      >
        ไปเพิ่มเพื่อนใน LINE
      </a>
      <p v-else-if="!loading" class="error-text">ยังไม่พบลิงก์ LINE OA กรุณาติดต่อผู้ดูแลระบบ</p>

      <button type="button" class="secondary-button" @click="continueFlow">
        {{ isRegistrationMode && registrationEnabled ? 'ตรวจสอบและเริ่มสมัครต่อ' : 'กลับไปลองใหม่' }}
      </button>
    </section>
  </main>
</template>

<style scoped>
.line-friend-page {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: #f8f5ff;
  color: #3f2f5d;
  font-family: 'Kanit', sans-serif;
}

.line-friend-card {
  width: min(100%, 460px);
  padding: 2rem;
  border: 1px solid #e8dff4;
  border-radius: 24px;
  background: #fff;
  text-align: center;
  box-shadow: 0 16px 40px rgba(111, 80, 160, 0.08);
}

.line-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 64px;
  height: 38px;
  padding: 0 0.75rem;
  border-radius: 999px;
  background: #06c755;
  color: #fff;
  font-weight: 800;
}

h1 {
  margin: 1rem 0 0.5rem;
  font-size: 1.35rem;
}

p {
  margin: 0;
  line-height: 1.7;
  color: #6b5a84;
}

.line-button,
.secondary-button {
  display: block;
  width: 100%;
  margin-top: 1.25rem;
  padding: 0.9rem 1rem;
  border-radius: 14px;
  font: inherit;
  font-weight: 700;
  text-align: center;
  cursor: pointer;
}

.line-button {
  background: #06c755;
  color: #fff;
  text-decoration: none;
}

.secondary-button {
  border: 1px solid #dfd2f1;
  background: #fff;
  color: #5f3d88;
}

.error-text {
  margin-top: 1rem;
  color: #b91c1c;
}
</style>
