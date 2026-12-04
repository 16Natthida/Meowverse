export function normalizePhoneNumber(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''

  let digits = raw.replace(/\D/g, '')
  if (raw.startsWith('+66')) {
    digits = `0${digits.slice(2)}`
  } else if (digits.startsWith('66') && digits.length === 11) {
    digits = `0${digits.slice(2)}`
  }

  return digits
}

export function isPlausiblePhoneNumber(value) {
  const normalized = normalizePhoneNumber(value)
  return normalized === '' || /^\d{8,15}$/.test(normalized)
}
