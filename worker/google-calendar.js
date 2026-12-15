import { eventTime, reminderOptions } from '../src/lib/calendar.js'

const TIME_ZONE = 'Europe/Moscow'

export async function eventKey(value) {
  // Hex is a subset of Calendar's permitted base32hex alphabet.
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return `nm${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

function localDateTime(day, time, extraMinutes = 0) {
  const date = new Date(`${day}T${time}:00Z`)
  date.setUTCMinutes(date.getUTCMinutes() + extraMinutes)
  // No Z: Google interprets the wall-clock time in Europe/Moscow.
  return { dateTime: date.toISOString().slice(0, 19), timeZone: TIME_ZONE }
}

export function eventResources(row) {
  const time = eventTime(row)
  const options = reminderOptions(row)
  const mainMinutes = []
  if (time && options.includes('day_before')) mainMinutes.push(1440)
  if (time && options.includes('hour_before')) mainMinutes.push(60)
  const reminders = (minutes) => ({ useDefault: false, overrides: minutes.map((m) => ({ method: 'popup', minutes: m })) })
  const main = {
    summary: row.title || 'Событие NotMozgi',
    description: `Из NotMozgi. Время — МСК. Изменения в приложении обновляют это событие.`,
    extendedProperties: { private: { notmozgiId: row.id, notmozgiUser: row.user_id } },
    reminders: reminders(mainMinutes),
  }
  if (time) {
    const duration = Math.max(15, Math.min(1440, Number(row.duration_minutes) || 60))
    main.start = localDateTime(row.day, time)
    main.end = localDateTime(row.day, time, duration)
  } else {
    const nextDay = new Date(`${row.day}T00:00:00Z`)
    nextDay.setUTCDate(nextDay.getUTCDate() + 1)
    main.start = { date: row.day }
    main.end = { date: nextDay.toISOString().slice(0, 10) }
  }
  const helpers = []
  if (!time && options.includes('day_before')) {
    helpers.push({
      kind: 'day_before',
      body: {
        summary: `Напоминание за день: ${row.title || 'Событие NotMozgi'}`,
        description: 'Служебное напоминание NotMozgi. Сигнал — в 09:00 МСК накануне события.',
        start: localDateTime(row.day, '09:00'),
        end: localDateTime(row.day, '09:00', 1),
        reminders: reminders([1440]),
      },
    })
  }
  if (options.includes('throughout_day')) {
    helpers.push({
      kind: 'throughout_day',
      body: {
        summary: `Напоминания в течение дня: ${row.title || 'Событие NotMozgi'}`,
        description: 'Служебное напоминание NotMozgi. Сигналы — в 09:00, 13:00, 17:00 и 21:00 МСК.',
        start: localDateTime(row.day, '21:00'),
        end: localDateTime(row.day, '21:00', 1),
        reminders: reminders([720, 480, 240, 0]),
      },
    })
  }
  return {
    main,
    helpers: helpers.map(({ kind, body }) => ({
      kind,
      body: {
        ...body,
        transparency: 'transparent',
        extendedProperties: { private: { notmozgiId: row.id, notmozgiUser: row.user_id, notmozgiHelper: kind } },
      },
    })),
  }
}

async function googleToken(env) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(15000),
  })
  const body = await response.json()
  if (!response.ok || !body.access_token) throw new Error(`Google OAuth failed (${response.status}, ${body.error || 'no access token'})`)
  return body.access_token
}

async function googleRequest(token, id, method, body) {
  return fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events${id ? `/${encodeURIComponent(id)}` : ''}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  })
}

async function remove(token, id) {
  const response = await googleRequest(token, id, 'DELETE')
  if (!response.ok && response.status !== 404 && response.status !== 410) throw new Error(`Google delete failed (${response.status})`)
}

async function upsert(token, id, body) {
  // PUT replaces start/end completely when switching between all-day and timed.
  let response = await googleRequest(token, id, 'PUT', body)
  if (response.status === 404) {
    response = await googleRequest(token, null, 'POST', { id, ...body })
    if (response.status === 409) response = await googleRequest(token, id, 'PUT', body)
  }
  if (!response.ok) throw new Error(`Google event write failed (${response.status})`)
}

export async function syncGoogleEvent(env, row, mapping) {
  const { mainId, helperIds = {}, legacyHelperId } = mapping
  const token = await googleToken(env)
  if (row.deleted) {
    await remove(token, mainId)
    for (const id of Object.values(helperIds)) await remove(token, id)
    if (legacyHelperId) await remove(token, legacyHelperId)
  } else {
    const { main, helpers } = eventResources(row)
    await upsert(token, mainId, main)
    const current = new Map(helpers.map(({ kind, body }) => [kind, body]))
    for (const [kind, id] of Object.entries(helperIds)) {
      if (current.has(kind)) await upsert(token, id, current.get(kind))
      else await remove(token, id)
    }
    if (legacyHelperId) await remove(token, legacyHelperId)
  }
  return mainId
}
