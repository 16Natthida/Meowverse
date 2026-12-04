import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { canIssueLineLoginToken } from '../server/lineLogin.js'

test('LINE never issues a token for admin or unlinked accounts', () => {
  assert.equal(canIssueLineLoginToken({ role: 'admin', line_user_id: 'U-admin', token_version: 0 }), false)
  assert.equal(canIssueLineLoginToken({ role: 'user', line_user_id: null, token_version: 0 }), false)
  assert.equal(canIssueLineLoginToken({ role: 'user', line_user_id: 'U-user', token_version: 0 }), true)
})

test('a revoked token version invalidates a pending LINE ticket', () => {
  const account = { role: 'user', line_user_id: 'U-user', token_version: 2 }
  assert.equal(canIssueLineLoginToken(account, 1), false)
  assert.equal(canIssueLineLoginToken(account, 2), true)
})

test('LINE link migration has a database unique key and duplicate handling', () => {
  const migration = fs.readFileSync('database/migrations/2026-12-04-line-login.sql', 'utf8')
  const implementation = fs.readFileSync('server/lineLogin.js', 'utf8')
  assert.match(migration, /ADD UNIQUE INDEX uq_accounts_line_user_id \(line_user_id\)/)
  assert.match(implementation, /ER_DUP_ENTRY/)
})
