import { test } from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import worker, { CalendarSync } from '../worker/index.js'
import { eventResources, eventKey } from '../worker/google-calendar.js'

if (!globalThis.crypto) globalThis.crypto = webcrypto

const base = { id: 'ev123', user_id: 'owner', day: '2026-12-31', title: 'Встреча', start_time: '23:30', duration_minutes: 90,
  reminder_options: ['day_before', 'hour_before', 'throughout_day'], deleted: false }

test('Москва: переход через полночь и четыре уведомления в течение дня', () => {
  const { main, helpers } = eventResources(base)
  const helper = helpers.find((item) => item.kind === 'throughout_day').body
  assert.deepEqual(main.start, { dateTime: '2026-12-31T23:30:00', timeZone: 'Europe/Moscow' })
  assert.equal(main.end.dateTime, '2027-01-01T01:00:00')
  assert.deepEqual(main.reminders.overrides.map((r) => r.minutes), [1440, 60])
  assert.equal(helper.start.dateTime, '2026-12-31T21:00:00')
  assert.deepEqual(helper.reminders.overrides.map((r) => r.minutes), [720, 480, 240, 0])
  assert.equal(helper.transparency, 'transparent')
})

test('Дата без времени: целый день и уведомление в 09:00 накануне', () => {
  const { main, helpers } = eventResources({ ...base, start_time: null })
  const helper = helpers.find((item) => item.kind === 'day_before').body
  const daily = helpers.find((item) => item.kind === 'throughout_day').body
  assert.deepEqual(main.start, { date: '2026-12-31' })
  assert.deepEqual(main.end, { date: '2027-01-01' })
  assert.deepEqual(main.reminders, { useDefault: false, overrides: [] })
  assert.deepEqual(helper.reminders.overrides.map((r) => r.minutes), [1440])
  assert.equal(helper.start.dateTime, '2026-12-31T09:00:00')
  assert.deepEqual(daily.reminders.overrides.map((r) => r.minutes), [720, 480, 240, 0])
})

test('Снятые напоминания отключают и Google defaults, и вспомогательное событие', () => {
  const { main, helpers } = eventResources({ ...base, reminder_options: [] })
  assert.deepEqual(main.reminders, { useDefault: false, overrides: [] })
  assert.deepEqual(helpers, [])
})

function harness(t, row = { ...base }) {
  const env = { GOOGLE_SYNC_USER_ID: 'owner', GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_REFRESH_TOKEN: 'refresh', WEBHOOK_SECRET: 'webhook', SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'server-only' }
  const state = new Map()
  const google = new Map()
  const apiCalls = []
  let alarm = null
  const ctx = { storage: {
    get: async (key) => state.get(key),
    put: async (key, value) => { state.set(key, value) },
    delete: async (key) => state.delete(key),
    getAlarm: async () => alarm,
    setAlarm: async (value) => { alarm = value },
  } }
  const control = { row, failPatch: false, apiCalls, google, state, get alarm() { return alarm } }
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const address = String(url)
    apiCalls.push({ address, method: init.method || 'GET' })
    if (address.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'access' })
    if (address.includes('/rest/v1/events')) {
      if (init.method === 'PATCH') {
        if (control.failPatch) return new Response('temporary error', { status: 503 })
        Object.assign(control.row, JSON.parse(init.body))
        return new Response(null, { status: 204 })
      }
      return Response.json(control.row ? [control.row] : [])
    }
    if (address.includes('www.googleapis.com/calendar/')) {
      assert.equal(init.headers.authorization, 'Bearer access')
      const id = address.split('/events/')[1]
      if (init.method === 'DELETE') {
        const existed = google.delete(id)
        return new Response(null, { status: existed ? 204 : 404 })
      }
      const body = JSON.parse(init.body)
      if (init.method === 'POST') {
        if (google.has(body.id)) return Response.json({}, { status: 409 })
        google.set(body.id, body)
        return Response.json(body, { status: 201 })
      }
      if (!google.has(id)) return Response.json({}, { status: 404 })
      google.set(id, body)
      return Response.json({ id, ...body })
    }
    throw new Error(`Unexpected request ${address}`)
  })
  t.mock.method(console, 'error', () => {})
  const coordinator = new CalendarSync(ctx, env)
  env.CALENDAR_SYNC = { idFromName: (name) => name, get: () => ({ fetch: (request) => coordinator.fetch(request) }) }
  const webhook = (eventRow, type = 'UPDATE', secret = 'webhook') => worker.fetch(new Request('https://example.test/api/google-calendar', {
    method: 'POST', headers: { 'x-webhook-secret': secret },
    body: JSON.stringify({ schema: 'public', table: 'events', type, record: type === 'DELETE' ? null : eventRow,
      old_record: type === 'DELETE' ? eventRow : null }),
  }), env)
  return { ...control, control, env, coordinator, webhook }
}

test('Вебхук защищён секретом и фильтрует другого пользователя', async (t) => {
  const h = harness(t)
  assert.equal((await h.webhook(base, 'INSERT', 'wrong')).status, 401)
  assert.deepEqual(await (await h.webhook({ ...base, user_id: 'another' })).json(), { ignored: true })
  assert.equal(h.state.size, 0)
  assert.equal(h.apiCalls.length, 0)
})

test('Запоздалый webhook читает актуальную строку; служебный UPDATE не образует цикл', async (t) => {
  const h = harness(t, { ...base, title: 'Новая встреча', start_time: '12:00' })
  assert.equal((await h.webhook({ ...base, title: 'Устаревшее название' })).status, 202)
  assert.equal(h.apiCalls.length, 0)
  await h.coordinator.alarm()
  const main = h.google.get(h.control.row.google_event_id)
  assert.equal(main.summary, 'Новая встреча')
  assert.equal(main.start.dateTime, '2026-12-31T12:00:00')
  h.apiCalls.length = 0
  await h.webhook(h.control.row)
  await h.coordinator.alarm()
  assert.equal(h.apiCalls.filter((c) => c.address.includes('googleapis.com')).length, 0)
})

test('Сбой сохранения Google ID: повтор безопасен и не создаёт дубликатов', async (t) => {
  const h = harness(t)
  h.control.failPatch = true
  await h.webhook(base, 'INSERT')
  await h.coordinator.alarm()
  assert.equal(h.google.size, 2)
  assert.equal(h.state.get('signature'), undefined)
  assert.equal(h.state.get('failures'), 1)
  assert.ok(h.control.alarm > Date.now())
  const ids = [...h.google.keys()]
  h.control.failPatch = false
  await h.coordinator.alarm()
  assert.deepEqual([...h.google.keys()], ids)
  assert.ok(h.control.row.google_event_id)
  assert.equal(h.state.has('failures'), false)
})

test('Изменение даты и режима времени обновляет то же событие; отключение удаляет helper', async (t) => {
  const h = harness(t)
  await h.webhook(base)
  await h.coordinator.alarm()
  const id = h.control.row.google_event_id
  Object.assign(h.control.row, { day: '2027-01-03', start_time: null, reminder_options: [] })
  await h.webhook(base)
  await h.coordinator.alarm()
  assert.equal(h.google.size, 1)
  assert.equal(h.control.row.google_event_id, id)
  assert.deepEqual(h.google.get(id).start, { date: '2027-01-03' })
  assert.equal(h.google.get(id).start.dateTime, undefined)
})

test('Soft-delete и физический DELETE убирают основное и вспомогательное события', async (t) => {
  const h = harness(t)
  await h.webhook(base)
  await h.coordinator.alarm()
  h.control.row.deleted = true
  await h.webhook(h.control.row)
  await h.coordinator.alarm()
  assert.equal(h.google.size, 0)
  h.control.row = null
  await h.webhook(base, 'DELETE')
  await h.coordinator.alarm()
  assert.equal(h.google.size, 0)
})

test('Периодическая сверка подхватывает пропущенный webhook и старые события', async (t) => {
  const h = harness(t)
  await worker.scheduled({}, h.env)
  assert.deepEqual(h.state.get('event'), { id: 'ev123', user_id: 'owner' })
  await h.coordinator.alarm()
  assert.equal(h.google.size, 2)
})

test('Google IDs стабильны, допустимы и различаются между аккаунтами', async () => {
  const id = await eventKey('project:owner:ev123')
  assert.match(id, /^[0-9a-v]{5,1024}$/)
  assert.equal(id, await eventKey('project:owner:ev123'))
  assert.notEqual(id, await eventKey('project:another:ev123'))
})
