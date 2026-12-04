import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test from 'node:test'
import { resolveApiAccess } from '../server/auth.js'
import { canIssueLineLoginToken } from '../server/lineLogin.js'
import {
  allocateMemberCode,
  isLineRegistrationEnabled,
  requestLinePush,
} from '../server/lineRegistration.js'

const lineRegistrationSource = await fs.readFile(new URL('../server/lineRegistration.js', import.meta.url), 'utf8')
const migrationSource = await fs.readFile(
  new URL('../database/migrations/2026-12-05-line-registration.sql', import.meta.url),
  'utf8',
)

test('LINE registration requires approved user accounts before issuing a LINE token', () => {
  const base = { role: 'user', line_user_id: 'U-test', token_version: 0 }
  assert.equal(canIssueLineLoginToken({ ...base, member_status: 'approved' }), true)
  assert.equal(canIssueLineLoginToken({ ...base, member_status: 'pending' }), false)
  assert.equal(canIssueLineLoginToken({ ...base, member_status: 'rejected' }), false)
  assert.equal(canIssueLineLoginToken({ ...base, role: 'admin', member_status: 'approved' }), false)
})

test('registration endpoints are public only for the opaque LINE session and admin actions require admin access', () => {
  assert.equal(resolveApiAccess('POST', '/api/registration/submit'), 'public')
  assert.equal(resolveApiAccess('GET', '/api/registration/status'), 'public')
  assert.equal(resolveApiAccess('GET', '/api/registration/admin/registrations'), 'admin')
  assert.equal(resolveApiAccess('POST', '/api/registration/admin/registrations/1/approve'), 'admin')
  assert.equal(resolveApiAccess('GET', '/api/registration/admin/members/line-status'), 'admin')
})

test('concurrent approval protections are backed by transaction locks and unique pending key', () => {
  assert.match(lineRegistrationSource, /SELECT \* FROM registration_requests WHERE id = \? LIMIT 1 FOR UPDATE/)
  assert.match(lineRegistrationSource, /SELECT next_value FROM member_code_sequence[\s\S]*FOR UPDATE/)
  assert.match(migrationSource, /UNIQUE KEY uq_registration_pending_line/)
  assert.match(lineRegistrationSource, /status !== 'pending'/)
})

test('member code allocation locks the sequence and skips an existing code', async () => {
  let sequenceRead = 0
  const updates = []
  const connection = {
    async query(sql, params) {
      if (sql.includes('SELECT next_value')) {
        sequenceRead += 1
        return sequenceRead === 1 ? [[]] : [[{ next_value: 601 }]]
      }
      if (sql.includes('INSERT INTO member_code_sequence')) return [{ affectedRows: 1 }]
      if (sql.includes('SELECT user_id FROM accounts')) {
        return [params[0] === 'MN0601' ? [{ user_id: 1 }] : []]
      }
      if (sql.includes('UPDATE member_code_sequence')) {
        updates.push(params[0])
        return [{ affectedRows: 1 }]
      }
      throw new Error(`Unexpected query: ${sql}`)
    },
  }
  assert.equal(await allocateMemberCode(connection), 'MN0602')
  assert.deepEqual(updates, [603])
})

test('LINE notification failure is represented as a failure result and does not throw', async () => {
  const previousToken = process.env.LINE_MESSAGING_ACCESS_TOKEN
  delete process.env.LINE_MESSAGING_ACCESS_TOKEN
  try {
    assert.deepEqual(await requestLinePush('U-test', 'hello'), {
      status: 'failed',
      error: 'ยังไม่ได้ตั้งค่า LINE Messaging API',
    })
  } finally {
    if (previousToken === undefined) delete process.env.LINE_MESSAGING_ACCESS_TOKEN
    else process.env.LINE_MESSAGING_ACCESS_TOKEN = previousToken
  }
})

test('registration flag is independently switchable but still depends on LINE Login', () => {
  const previousLogin = process.env.LINE_LOGIN_ENABLED
  const previousRegistration = process.env.LINE_REGISTRATION_ENABLED
  process.env.LINE_LOGIN_ENABLED = 'true'
  process.env.LINE_REGISTRATION_ENABLED = 'true'
  assert.equal(isLineRegistrationEnabled(), true)
  process.env.LINE_LOGIN_ENABLED = 'false'
  assert.equal(isLineRegistrationEnabled(), false)
  if (previousLogin === undefined) delete process.env.LINE_LOGIN_ENABLED
  else process.env.LINE_LOGIN_ENABLED = previousLogin
  if (previousRegistration === undefined) delete process.env.LINE_REGISTRATION_ENABLED
  else process.env.LINE_REGISTRATION_ENABLED = previousRegistration
})

