import { calendarSignature } from './calendar.js'

const sameEvent = (a, b) => calendarSignature(a) === calendarSignature(b)
  && (a.dimension || null) === (b.dimension || null)
  && !!a.is_pinned === !!b.is_pinned

// Older installs can have IDs that already exist in an inaccessible legacy row.
// Keep the local ID (an editor may be open) and persist a separate cloud ID.
const recoveredId = (event, userId) => `${event.id}_${userId}`

function eventRow(event, userId) {
  return {
    id: event.cloud_id || event.id,
    user_id: userId,
    day: event.date,
    title: event.title || '',
    dimension: event.dimension || null,
    deleted: !!event.deleted,
    is_pinned: !!event.is_pinned,
    start_time: event.start_time || null,
    duration_minutes: Number(event.duration_minutes) || 60,
    reminder_options: Array.isArray(event.reminder_options) ? event.reminder_options : ['day_before'],
    updated_at: new Date(event.updatedAt || Date.now()).toISOString(),
  }
}

export async function pushEventRows(sb, table, userId, log = async () => {}) {
  const events = await table.toArray()
  if (!events.length) return 0
  const { data, error } = await sb.from('events').select('*')
  if (error) throw error
  const remoteById = new Map((data || []).map((event) => [event.id, event]))
  const failures = []
  let pushed = 0
  for (const event of events) {
    try {
      // A second device with the same legacy ID adopts the recovered row too.
      if (!event.cloud_id && remoteById.has(recoveredId(event, userId))) {
        event.cloud_id = recoveredId(event, userId)
        await table.update(event.id, { cloud_id: event.cloud_id })
      }
      const remote = remoteById.get(event.cloud_id || event.id)
      if (remote && (sameEvent(event, remote)
        || (event.updatedAt || 0) < new Date(remote.updated_at).getTime())) continue

      let result = await sb.from('events').upsert(eventRow(event, userId), { onConflict: 'id' })
      if (result.error?.code === '42501' && !remote && !event.cloud_id) {
        // Never take ownership of an invisible row or weaken its access policy.
        // Save the mapping before the request, so retries use exactly the same ID.
        event.cloud_id = recoveredId(event, userId)
        await table.update(event.id, { cloud_id: event.cloud_id })
        await log(`events recovered legacy id: ${event.id}`)
        result = await sb.from('events').upsert(eventRow(event, userId), { onConflict: 'id' })
      }
      if (result.error) throw result.error
      pushed++
    } catch (error) {
      failures.push(error)
      await log(`events push FAIL ${event.id}: ${String(error.message || error).slice(0, 140)}`)
    }
  }
  if (failures.length) throw new Error(`Не отправлено событий: ${failures.length}. ${failures[0].message || failures[0]}`)
  return pushed
}

export async function pullEventRows(sb, table) {
  const { data, error } = await sb.from('events').select('*')
  if (error) throw error
  const locals = await table.toArray()
  const localIds = new Map(locals.map((event) => [event.cloud_id || event.id, event.id]))
  let pulled = 0
  for (const remote of data || []) {
    const id = localIds.get(remote.id) || remote.id
    // Re-read after the request: an open editor may have saved newer changes.
    const existing = await table.get(id)
    const cloudTime = new Date(remote.updated_at).getTime() || 0
    if (existing && (existing.updatedAt || 0) > cloudTime) continue
    const patch = {
      id,
      ...(existing?.cloud_id ? { cloud_id: existing.cloud_id } : {}),
      date: remote.day,
      title: remote.title || '',
      dimension: remote.dimension || null,
      start_time: remote.start_time || null,
      duration_minutes: Number(remote.duration_minutes) || 60,
      reminder_options: Array.isArray(remote.reminder_options) ? remote.reminder_options : ['day_before'],
      deleted: remote.deleted ? 1 : 0,
      is_pinned: remote.is_pinned ? 1 : 0,
      updatedAt: cloudTime || Date.now(),
    }
    if (!existing || !sameEvent(existing, patch)) {
      await table.put(patch)
      pulled++
    }
  }
  return pulled
}
