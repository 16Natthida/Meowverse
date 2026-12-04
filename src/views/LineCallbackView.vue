<script setup>
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuth } from '../composables/useAuth'

const router = useRouter()
const route = useRoute()
const { login } = useAuth()
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE || '/api'
const error = ref('')

async function exchangeTicket() {
  const ticket = String(route.query.ticket || '')
  if (!/^[a-f0-9]{64}$/i.test(ticket)) {
    await router.replace({ path: '/login', query: { line: 'error' } })
    return
  }

  try {
    const response = await fetch(`${API_BASE_URL}/auth/line/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.success || !data?.token || !data?.user) {
      throw new Error(data?.error || 'เข้าสู่ระบบด้วย LINE ไม่สำเร็จ')
    }

    login(
      {
        id: data.user.user_id,
        username: data.user.username,
        role: data.user.role || 'user',
        full_name: data.user.full_name || '',
      },
      true,
      data.token,
    )
    await router.replace({ path: '/dashboard' })
  } catch (err) {
    error.value = err.message || 'เข้าสู่ระบบด้วย LINE ไม่สำเร็จ'
    await router.replace({ path: '/login', query: { line: 'error' } })
  }
}

onMounted(exchangeTicket)
</script>

<template>
  <main class="line-callback-page">
    <section class="line-callback-card">
      <div class="line-mark">LINE</div>
      <h1>กำลังเข้าสู่ระบบ</h1>
      <p>{{ error || 'กำลังตรวจสอบบัญชี LINE ของคุณ...' }}</p>
      <div class="loader" aria-hidden="true"></div>
    </section>
  </main>
</template>

<style scoped>
.line-callback-page {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: #f8f5ff;
  color: #3f2f5d;
  font-family: 'Kanit', sans-serif;
}

.line-callback-card {
  width: min(100%, 420px);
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
  margin: 1rem 0 0.35rem;
  font-size: 1.35rem;
}

p {
  margin: 0;
  color: #6b5a84;
}

.loader {
  width: 34px;
  height: 34px;
  margin: 1.25rem auto 0;
  border: 4px solid #dcfce7;
  border-top-color: #06c755;
  border-radius: 50%;
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}
</style>
