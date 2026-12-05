<script setup>
import { computed, ref } from 'vue'

const BASE = '/images/webapp-guide'

const platforms = [
  {
    key: 'safari',
    label: 'Safari (iPhone / iPad)',
    short: 'Safari',
    icon: '🧭',
    device: 'phone',
    hint: 'สำหรับ iPhone และ iPad ที่เปิดเว็บด้วย Safari',
    steps: [
      { title: 'กดปุ่มจุดสามจุด', text: 'เปิดเว็บ Meowverse ใน Safari แล้วกดปุ่ม ⋯ (จุดสามจุด) มุมขวาล่างของหน้าจอ' },
      { title: 'เลือก Share (แชร์)', text: 'จากเมนูที่แสดงขึ้นมา ให้กด Share' },
      { title: 'เลือก Add to Home Screen', text: 'เลื่อนรายการลงมาเล็กน้อย แล้วกด Add to Home Screen (เพิ่มลงในหน้าจอโฮม)' },
      { title: 'ตั้งชื่อแอป', text: 'ช่องชื่อจะขึ้นว่า Meowverse อยู่แล้ว สามารถแก้ชื่อได้ตามต้องการ และแนะนำให้เปิดตัวเลือก Open as Web App ไว้' },
      { title: 'กด Add', text: 'กดปุ่ม Add (เพิ่ม) มุมขวาบน' },
      { title: 'เสร็จแล้ว', text: 'ไอคอน Meowverse จะปรากฏบนหน้าจอโฮม กดเพื่อเปิดใช้งานได้เหมือนแอปทั่วไป' },
    ],
  },
  {
    key: 'chrome',
    label: 'Chrome (มือถือ)',
    short: 'Chrome',
    icon: '🌐',
    device: 'phone',
    hint: 'สำหรับมือถือที่เปิดเว็บด้วย Chrome (ภาพตัวอย่างจาก iPhone)',
    steps: [
      { title: 'กดปุ่มจุดสามจุด', text: 'เปิดเว็บ Meowverse ใน Chrome แล้วกดปุ่ม ⋯ (จุดสามจุด) มุมขวาบนข้างช่องที่อยู่เว็บ' },
      { title: 'เลือก Add to Home Screen', text: 'เลื่อนรายการเมนูลงมา แล้วกด Add to Home Screen (เพิ่มลงในหน้าจอโฮม)' },
      { title: 'ตั้งชื่อแอป', text: 'ช่องชื่อจะขึ้นว่า Meowverse อยู่แล้ว สามารถแก้ชื่อได้ตามต้องการ และแนะนำให้เปิดตัวเลือก Open as Web App ไว้' },
      { title: 'กด Add', text: 'กดปุ่ม Add (เพิ่ม) มุมขวาบน' },
      { title: 'เสร็จแล้ว', text: 'ไอคอน Meowverse จะปรากฏบนหน้าจอโฮม กดเพื่อเปิดใช้งานได้เหมือนแอปทั่วไป' },
    ],
  },
  {
    key: 'pc',
    label: 'Chrome (คอมพิวเตอร์ / PC)',
    short: 'PC',
    icon: '💻',
    device: 'desktop',
    hint: 'สำหรับ Windows / Mac ที่เปิดเว็บด้วย Google Chrome',
    steps: [
      { title: 'กดปุ่มจุดสามจุด', text: 'เปิดเว็บ Meowverse ใน Chrome แล้วกดปุ่ม ⋮ (จุดสามจุด) มุมขวาบนของหน้าต่าง' },
      { title: 'เลือกเมนู แคสต์ บันทึก และแชร์', text: 'ในเมนูที่แสดงขึ้นมา ให้เลื่อนลงมาเลือก แคสต์ บันทึก และแชร์' },
      { title: 'เลือก ติดตั้งหน้าเว็บเป็นแอป', text: 'จากเมนูย่อย กด ติดตั้งหน้าเว็บเป็นแอป…' },
      { title: 'ตั้งชื่อแอป', text: 'หน้าต่างตั้งชื่อจะขึ้นมา ชื่อ Meowverse ถูกใส่ไว้ให้แล้ว สามารถแก้ไขได้ตามต้องการ' },
      { title: 'กด ติดตั้ง', text: 'กดปุ่ม ติดตั้ง ในหน้าต่างนั้น' },
      { title: 'ยืนยันการติดตั้ง', text: 'หากมีหน้าต่างยืนยันขึ้นมาอีกครั้ง ให้กดปุ่ม ติดตั้ง อีกรอบ' },
      { title: 'เสร็จแล้ว', text: 'ไอคอน Meowverse จะปรากฏบนหน้าจอเดสก์ท็อป ดับเบิลคลิกเพื่อเปิดใช้งานได้เลย' },
    ],
  },
].map((p) => ({
  ...p,
  steps: p.steps.map((s, i) => ({ ...s, image: `${BASE}/${p.key}/${i + 1}.jpg` })),
}))

const selectedKey = ref(null)
const selected = computed(() => platforms.find((p) => p.key === selectedKey.value) || null)
const zoomImage = ref('')

function choose(key) {
  selectedKey.value = key
  window.scrollTo?.({ top: 0, behavior: 'smooth' })
}
function back() {
  selectedKey.value = null
}
</script>

<template>
  <section class="webapp-guide">
    <header class="webapp-guide__hero">
      <p class="eyebrow">Meowverse · Web App</p>
      <h1>คู่มือติดตั้งเว็บแอป</h1>
      <p class="lead">
        เพิ่ม Meowverse ไว้บนหน้าจอโฮมหรือเดสก์ท็อป เปิดใช้งานได้ทันทีเหมือนแอปทั่วไป ไม่ต้องพิมพ์ที่อยู่เว็บทุกครั้ง
      </p>
    </header>

    <!-- เลือกอุปกรณ์ -->
    <div v-if="!selected" class="webapp-guide__picker">
      <h2 class="picker-title">คุณใช้อุปกรณ์/เบราว์เซอร์ไหน?</h2>
      <div class="picker-grid">
        <button
          v-for="p in platforms"
          :key="p.key"
          type="button"
          class="picker-card"
          @click="choose(p.key)"
        >
          <span class="picker-card__icon" aria-hidden="true">{{ p.icon }}</span>
          <strong>{{ p.label }}</strong>
          <small>{{ p.hint }}</small>
          <span class="picker-card__go">ดูวิธีติดตั้ง →</span>
        </button>
      </div>
    </div>

    <!-- ขั้นตอน -->
    <div v-else class="webapp-guide__steps">
      <div class="steps-toolbar">
        <button type="button" class="back-btn" @click="back">← เลือกอุปกรณ์อื่น</button>
        <div class="tabs" role="tablist">
          <button
            v-for="p in platforms"
            :key="p.key"
            type="button"
            role="tab"
            :aria-selected="p.key === selected.key"
            class="tab"
            :class="{ 'tab--active': p.key === selected.key }"
            @click="choose(p.key)"
          >
            {{ p.icon }} {{ p.short }}
          </button>
        </div>
      </div>

      <h2 class="steps-title">{{ selected.label }}</h2>
      <p class="steps-hint">{{ selected.hint }} · ทั้งหมด {{ selected.steps.length }} ขั้นตอน</p>

      <ol class="step-list">
        <li
          v-for="(step, index) in selected.steps"
          :key="step.image"
          class="step"
          :class="{ 'step--desktop': selected.device === 'desktop' }"
        >
          <div class="step__text">
            <span class="step__num">{{ index + 1 }}</span>
            <div>
              <h3>{{ step.title }}</h3>
              <p>{{ step.text }}</p>
            </div>
          </div>
          <button type="button" class="step__shot" :aria-label="`ขยายรูปขั้นตอนที่ ${index + 1}`" @click="zoomImage = step.image">
            <img :src="step.image" :alt="`ขั้นตอนที่ ${index + 1}: ${step.title}`" loading="lazy" />
          </button>
        </li>
      </ol>

      <p class="steps-note">
        ต้องการใช้งานบนอุปกรณ์อื่นด้วย? กด <strong>เลือกอุปกรณ์อื่น</strong> ด้านบนได้เลย
      </p>
    </div>

    <!-- ขยายรูป -->
    <div v-if="zoomImage" class="zoom" @click="zoomImage = ''">
      <button type="button" class="zoom__close" aria-label="ปิดรูป" @click="zoomImage = ''">×</button>
      <img :src="zoomImage" alt="รูปขยาย" @click.stop />
    </div>
  </section>
</template>

<style scoped>
.webapp-guide { color: #3f2f5d; padding: 6px 0 36px; }
.webapp-guide__hero {
  padding: 26px 30px; border: 1px solid #eadff5; border-radius: 24px;
  background: linear-gradient(135deg, #f7efff, #fff4f7); box-shadow: 0 12px 30px rgba(76, 48, 103, 0.08);
}
.eyebrow { margin: 0 0 7px; color: #8b56b8; font-size: 0.77rem; font-weight: 900; letter-spacing: 0.08em; text-transform: uppercase; }
.webapp-guide h1 { margin: 0; font-size: clamp(1.5rem, 3vw, 2.3rem); line-height: 1.2; }
.lead { margin: 10px 0 0; color: #786b87; max-width: 680px; }

.picker-title { margin: 26px 0 14px; color: #5e3b7c; font-size: 1.15rem; }
.picker-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
.picker-card {
  display: grid; gap: 6px; justify-items: start; text-align: left; padding: 22px;
  border: 1px solid #eadff5; border-radius: 18px; background: #fff; cursor: pointer; font: inherit; color: inherit;
  box-shadow: 0 8px 20px rgba(76, 48, 103, 0.05); transition: 0.15s;
}
.picker-card:hover { border-color: #bd91dc; background: #fcf9ff; transform: translateY(-3px); }
.picker-card__icon { font-size: 2rem; line-height: 1; }
.picker-card strong { color: #5e3b7c; font-size: 1.05rem; }
.picker-card small { color: #887a95; font-size: 0.82rem; }
.picker-card__go { margin-top: 6px; color: #8c56bd; font-size: 0.85rem; font-weight: 800; }

.steps-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin: 22px 0 6px; }
.back-btn {
  border: 1px solid #e5d7ee; border-radius: 999px; padding: 0.5rem 0.95rem; background: #fff; color: #745f86;
  font: inherit; font-size: 0.85rem; font-weight: 700; cursor: pointer;
}
.back-btn:hover { background: #f7efff; }
.tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.tab {
  border: 1px solid #eadff5; border-radius: 999px; padding: 0.45rem 0.9rem; background: #fff; color: #745f86;
  font: inherit; font-size: 0.82rem; font-weight: 700; cursor: pointer;
}
.tab--active { border-color: transparent; background: linear-gradient(135deg, #8c56bd, #c47eb4); color: #fff; }

.steps-title { margin: 16px 0 2px; color: #5e3b7c; font-size: 1.35rem; }
.steps-hint { margin: 0 0 18px; color: #887a95; font-size: 0.9rem; }

.step-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 14px; }
.step {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 20px; align-items: center;
  padding: 18px 20px; border: 1px solid #eadff5; border-radius: 18px; background: #fff;
  box-shadow: 0 8px 20px rgba(76, 48, 103, 0.05);
}
.step--desktop { grid-template-columns: 1fr; }
.step__text { display: flex; gap: 14px; align-items: flex-start; }
.step__num {
  flex: none; display: grid; place-items: center; width: 36px; height: 36px; border-radius: 50%;
  background: linear-gradient(135deg, #8c56bd, #c47eb4); color: #fff; font-weight: 900;
}
.step h3 { margin: 4px 0 4px; color: #5e3b7c; font-size: 1.05rem; }
.step p { margin: 0; color: #766785; font-size: 0.92rem; line-height: 1.6; }
.step__shot { border: 0; padding: 0; background: none; cursor: zoom-in; }
.step__shot img {
  display: block; width: 210px; max-width: 100%; height: auto; border: 1px solid #eadff5; border-radius: 14px;
  box-shadow: 0 6px 16px rgba(76, 48, 103, 0.12);
}
.step--desktop .step__shot img { width: 100%; max-width: 860px; }
.steps-note { margin: 18px 0 0; color: #887a95; font-size: 0.88rem; }

.zoom {
  position: fixed; inset: 0; z-index: 5000; display: grid; place-items: center; padding: 20px;
  background: rgba(26, 15, 38, 0.78); cursor: zoom-out;
}
.zoom img { max-width: min(96vw, 1200px); max-height: 92vh; border-radius: 12px; background: #fff; cursor: default; }
.zoom__close {
  position: absolute; top: 14px; right: 18px; border: 0; background: transparent; color: #fff; font-size: 2.2rem; line-height: 1; cursor: pointer;
}

@media (max-width: 800px) {
  .picker-grid { grid-template-columns: 1fr; }
  .step { grid-template-columns: 1fr; }
  .step__shot { justify-self: center; }
  .step__shot img { width: min(260px, 100%); }
  .step--desktop .step__shot { justify-self: stretch; }
  .step--desktop .step__shot img { width: 100%; }
  .webapp-guide__hero { padding: 22px 18px; }
}
</style>
