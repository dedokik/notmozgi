import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pushEventRows, pullEventRows } from '../src/lib/event-sync.js'

const owner = 'owner'
const localEvent = (id, patch = {}) => ({ id, date: '2026-12-23', title: id, updatedAt: 1000,
  dimension: null, deleted: 0, is_pinned: 0, reminder_options: ['day_before'], ...patch })

function table(events = []) {
  const rows = new Map(events.map((event) => [event.id, structuredClone(event)]))
  return {
    rows,
    toArray: async () => structuredClone([...rows.values()]),
    get: async (id) => structuredClone(rows.get(id)),
    update: async (id, patch) => { Object.assign(rows.get(id), patch) },
    put: async (event) => { rows.set(event.id, structuredClone(event)) },
  }
}

function server(rows = []) {
  const data = new Map(rows.map((row) => [row.id, structuredClone(row)]))
  const writes = []
  const failures = new Map()
  return { data, writes, failures, from: () => ({
    select: async () => ({ data: structuredClone([...data.values()].filter((row) => row.user_id === owner)) }),
    upsert: async (row) => {
      writes.push(structuredClone(row))
      if (failures.has(row.id)) return { error: failures.get(row.id) }
      if (data.has(row.id) && data.get(row.id).user_id !== owner) {
        return { error: { code: '42501', message: 'new row violates row-level security policy' } }
      }
      assert.equal(row.user_id, owner)
      data.set(row.id, structuredClone(row))
      return { error: null }
    },
  }) }
}

test('Старая строка без владельца не блокирует новые события; повтор не создаёт дублей', async () => {
  const sb = server([{ id: 'legacy', user_id: null, title: 'inaccessible' }])
  const pc = table([localEvent('legacy'), localEvent('new')])
  assert.equal(await pushEventRows(sb, pc, owner), 2)
  assert.equal(sb.data.get('legacy').user_id, null)
  assert.equal(sb.data.get('legacy').title, 'inaccessible')
  assert.equal(pc.rows.get('legacy').cloud_id, 'legacy_owner')
  assert.equal(sb.data.get('legacy_owner').user_id, owner)
  const writes = sb.writes.length
  assert.equal(await pushEventRows(sb, pc, owner), 0)
  assert.equal(sb.writes.length, writes)
  const phone = table()
  assert.equal(await pullEventRows(sb, phone), 2)
  assert.equal(phone.rows.size, 2)
})

test('Второе устройство усыновляет восстановленный ID и получает более свежую правку', async () => {
  const sb = server([{ id: 'legacy', user_id: null }])
  const pc = table([localEvent('legacy')])
  await pushEventRows(sb, pc, owner)
  const phone = table([localEvent('legacy', { updatedAt: 500 })])
  sb.data.get('legacy_owner').title = 'С ПК'
  sb.data.get('legacy_owner').updated_at = new Date(2000).toISOString()
  assert.equal(await pushEventRows(sb, phone, owner), 0)
  assert.equal(await pullEventRows(sb, phone), 1)
  assert.equal(phone.rows.size, 1)
  assert.equal(phone.rows.get('legacy').title, 'С ПК')
  await phone.update('legacy', { title: 'С телефона', updatedAt: 3000 })
  await pushEventRows(sb, phone, owner)
  await pullEventRows(sb, pc)
  assert.equal(pc.rows.get('legacy').title, 'С телефона')
  await phone.update('legacy', { deleted: 1, updatedAt: 4000 })
  await pushEventRows(sb, phone, owner)
  await pullEventRows(sb, pc)
  assert.equal(pc.rows.get('legacy').deleted, 1)
  assert.equal(pc.rows.size, 1)
})

test('Сбой одной записи не мешает остальным и возвращается как ошибка', async () => {
  const sb = server()
  sb.failures.set('bad', { code: '23503', message: 'invalid dimension' })
  const pc = table([localEvent('bad'), localEvent('good')])
  await assert.rejects(pushEventRows(sb, pc, owner), /Не отправлено событий: 1.*invalid dimension/)
  assert.ok(sb.data.has('good'))
  assert.equal(pc.rows.get('bad').cloud_id, undefined)
  sb.failures.clear()
  await pushEventRows(sb, pc, owner)
  assert.ok(sb.data.has('bad'))
})

test('Неудавшееся восстановление сохраняет ID для повтора после перезапуска', async () => {
  const sb = server([{ id: 'legacy', user_id: null }])
  const pc = table([localEvent('legacy')])
  sb.failures.set('legacy_owner', { code: '503', message: 'offline' })
  await assert.rejects(pushEventRows(sb, pc, owner), /offline/)
  assert.equal(pc.rows.get('legacy').cloud_id, 'legacy_owner')
  const restarted = table(await pc.toArray())
  sb.failures.clear()
  await pushEventRows(sb, restarted, owner)
  assert.equal(sb.data.size, 2)
})

test('Pull не затирает локальную правку, сделанную во время запроса', async () => {
  const sb = server()
  const pc = table([localEvent('event')])
  await pushEventRows(sb, pc, owner)
  await pc.update('event', { title: 'Несохранённая правка', updatedAt: 3000 })
  assert.equal(await pullEventRows(sb, pc), 0)
  assert.equal(pc.rows.get('event').title, 'Несохранённая правка')
})

test('Ошибка чтения облака не превращается в успешную пустую синхронизацию', async () => {
  const sb = { from: () => ({ select: async () => ({ error: new Error('network failure') }) }) }
  const pc = table([localEvent('event')])
  await assert.rejects(pushEventRows(sb, pc, owner), /network failure/)
  await assert.rejects(pullEventRows(sb, pc), /network failure/)
  assert.equal(pc.rows.size, 1)
})
