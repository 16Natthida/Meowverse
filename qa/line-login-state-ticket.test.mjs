import assert from 'node:assert/strict'
import test from 'node:test'
import { consumeLoginState, consumeLoginTicket } from '../server/lineLogin.js'

function stateDb({ row = null, affectedRows = 1 } = {}) {
  return {
    async query(sql) {
      if (sql.includes('UPDATE line_login_states')) return [{ affectedRows }]
      if (sql.includes('FROM line_login_states')) return [row ? [row] : []]
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

function ticketDb({ row = null, affectedRows = 1 } = {}) {
  return {
    async query(sql) {
      if (sql.includes('UPDATE line_login_tickets')) return [{ affectedRows }]
      if (sql.includes('FROM line_login_tickets')) return [row ? [row] : []]
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

test('LINE state is consumed once through an atomic update', async () => {
  const state = { id: 1, state: 'state', nonce: 'nonce', mode: 'login', user_id: null }
  assert.deepEqual(await consumeLoginState(stateDb({ row: state }), 'state'), state)
  assert.equal(await consumeLoginState(stateDb({ row: state, affectedRows: 0 }), 'state'), null)
})

test('missing or expired LINE state is rejected', async () => {
  assert.equal(await consumeLoginState(stateDb(), 'forged-state'), null)
})

test('LINE ticket is consumed once and cannot be replayed', async () => {
  const ticket = { id: 1, user_id: 42 }
  assert.deepEqual(await consumeLoginTicket(ticketDb({ row: ticket }), 'a'.repeat(64)), ticket)
  assert.equal(await consumeLoginTicket(ticketDb({ row: ticket, affectedRows: 0 }), 'a'.repeat(64)), null)
})

test('missing or expired LINE ticket is rejected', async () => {
  assert.equal(await consumeLoginTicket(ticketDb(), 'b'.repeat(64)), null)
})

test('concurrent state consumption allows only one winner', async () => {
  const state = { id: 1, state: 'state', nonce: 'nonce', mode: 'login', user_id: null }
  let updates = 0
  const db = {
    async query(sql) {
      if (sql.includes('UPDATE line_login_states')) {
        updates += 1
        return [{ affectedRows: updates === 1 ? 1 : 0 }]
      }
      return [[state]]
    },
  }
  const results = await Promise.all([consumeLoginState(db, 'state'), consumeLoginState(db, 'state')])
  assert.equal(results.filter(Boolean).length, 1)
})
