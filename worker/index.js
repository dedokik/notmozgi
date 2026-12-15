import { calendarSignature } from '../src/lib/calendar.js'
import { eventKey, eventResources, syncGoogleEvent } from './google-calendar.js'

const REQUIRED = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN',
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'WEBHOOK_SECRET', 'GOOGLE_SYNC_USER_ID']

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

async function database(env, query, method = 'GET', body) {
  const response = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/events?${query}`, {
    method,
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      'content-type': 'application/json', prefer: 'return=minimal' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error(`Supabase ${method} failed (${response.status})`)
  return method === 'GET' ? response.json() : null
}

export class CalendarSync {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }

  async fetch(request) {
    const { id, user_id } = await request.json()
    await this.ctx.storage.put('event', { id, user_id })
    const alarm = await this.ctx.storage.getAlarm()
    if (!alarm || alarm > Date.now() + 1000) await this.ctx.storage.setAlarm(Date.now() + 1000)
    return json({ queued: true }, 202)
  }

  async alarm() {
    const env = this.env
    const event = await this.ctx.storage.get('event')
    if (!event || event.user_id !== env.GOOGLE_SYNC_USER_ID) return
    try {
      const query = new URLSearchParams({ id: `eq.${event.id}`, user_id: `eq.${event.user_id}` })
      // Always read the newest state, even if webhooks arrive out of order.
      const [current] = await database(env, query)
      const row = current || { ...event, deleted: true }
      const signature = calendarSignature(row)
      if (await this.ctx.storage.get('signature') === signature) return
      let mapping = await this.ctx.storage.get('mapping')
      if (!mapping) mapping = {
        mainId: row.google_event_id || await eventKey(`${env.SUPABASE_URL}:${row.user_id}:${row.id}`),
        helperIds: {}, helperGenerations: {}, helperActive: {},
        legacyHelperId: await eventKey(`${env.SUPABASE_URL}:${row.user_id}:${row.id}:reminders`),
      }
      // Migrate the earlier single-helper mapping without reusing its deleted ID.
      if (!mapping.helperIds) {
        mapping = {
          mainId: mapping.mainId,
          helperIds: {}, helperGenerations: {}, helperActive: {},
          legacyHelperId: mapping.helperId || await eventKey(`${env.SUPABASE_URL}:${row.user_id}:${row.id}:reminders`),
        }
      }
      const neededHelpers = new Set(!row.deleted ? eventResources(row).helpers.map(({ kind }) => kind) : [])
      for (const kind of neededHelpers) {
        if (mapping.helperActive[kind]) continue
        // Google may retain a deleted ID. A re-enabled helper gets a fresh ID,
        // persisted before writing so partial failures cannot create duplicates.
        const generation = (mapping.helperGenerations[kind] || 0) + 1
        mapping.helperGenerations[kind] = generation
        mapping.helperIds[kind] = await eventKey(`${env.SUPABASE_URL}:${row.user_id}:${row.id}:helper:${kind}:${generation}`)
        mapping.helperActive[kind] = true
      }
      await this.ctx.storage.put('mapping', mapping)
      const googleId = await syncGoogleEvent(env, row, mapping)
      for (const kind of Object.keys(mapping.helperActive)) mapping.helperActive[kind] = neededHelpers.has(kind)
      await this.ctx.storage.put('mapping', mapping)
      if (current && current.google_event_id !== googleId) {
        await database(env, query, 'PATCH', { google_event_id: googleId })
      }
      // Commit only after both APIs succeed. A retry uses the same Google IDs.
      await this.ctx.storage.put('signature', signature)
      await this.ctx.storage.delete('failures')
    } catch (error) {
      const failures = (await this.ctx.storage.get('failures') || 0) + 1
      await this.ctx.storage.put('failures', failures)
      console.error('Calendar sync failed', { id: event.id, message: error.message })
      // Persist retries through deployments and long API outages.
      await this.ctx.storage.setAlarm(Date.now() + Math.min(3600000, 5000 * 2 ** Math.min(failures, 10)))
    }
  }
}

export default {
  async scheduled(_controller, env) {
    if (REQUIRED.some((name) => !env[name]) || !env.CALENDAR_SYNC) return
    // Recover missed webhooks and import pre-existing events automatically.
    for (let offset = 0; ; offset += 500) {
      const rows = await database(env, new URLSearchParams({
        select: 'id,user_id', user_id: `eq.${env.GOOGLE_SYNC_USER_ID}`,
        order: 'id', limit: '500', offset: String(offset),
      }))
      for (let i = 0; i < rows.length; i += 10) {
        await Promise.all(rows.slice(i, i + 10).map((row) => enqueue(env, row)))
      }
      if (rows.length < 500) break
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname !== '/api/google-calendar') {
      if (url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404)
      return env.ASSETS.fetch(request)
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
    if (!env.WEBHOOK_SECRET || request.headers.get('x-webhook-secret') !== env.WEBHOOK_SECRET) {
      return json({ error: 'Unauthorized' }, 401)
    }
    const missing = REQUIRED.filter((name) => !env[name])
    if (missing.length || !env.CALENDAR_SYNC) return json({ error: 'Worker secrets/bindings are not configured', missing }, 503)
    let payload
    try { payload = await request.json() } catch { return json({ error: 'Invalid JSON' }, 400) }
    if (payload.schema !== 'public' || payload.table !== 'events' || !['INSERT', 'UPDATE', 'DELETE'].includes(payload.type)) {
      return json({ ignored: true })
    }
    const row = payload.record || payload.old_record
    if (!row?.id) return json({ error: 'Missing event ID' }, 400)
    // One Google account is linked to exactly one Supabase user.
    if (row.user_id !== env.GOOGLE_SYNC_USER_ID) return json({ ignored: true })
    // All requests reach the coordinator. It compares only calendar fields,
    // so unchanged upserts and updates to google_event_id never call Google.
    return enqueue(env, row)
  },
}

function enqueue(env, row) {
  const stub = env.CALENDAR_SYNC.get(env.CALENDAR_SYNC.idFromName(`${row.user_id}:${row.id}`))
  return stub.fetch(new Request('https://calendar-sync.internal/', {
    method: 'POST', body: JSON.stringify({ id: row.id, user_id: row.user_id }),
  }))
}
