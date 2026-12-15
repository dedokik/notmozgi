// Общие правила приложения и серверной синхронизации. Все времена — МСК.
export const REMINDER_OPTIONS = [
  { id: 'day_before', label: 'За день' },
  { id: 'hour_before', label: 'За час (нужно время события)' },
  { id: 'throughout_day', label: 'В течение дня: 09:00, 13:00, 17:00, 21:00 МСК' },
]

export function eventTime(event) {
  const explicit = event.start_time?.slice(0, 5)
  if (explicit && /^([01]\d|2[0-3]):[0-5]\d$/.test(explicit)) return explicit
  // Совместимость со старыми событиями, где время было частью названия.
  const match = (event.title || '').match(/(?:^|[^\d:])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])/)
  return match ? `${match[1].padStart(2, '0')}:${match[2]}` : null
}

export function reminderOptions(event) {
  const selected = Array.isArray(event.reminder_options) ? event.reminder_options : ['day_before']
  return REMINDER_OPTIONS.map((o) => o.id).filter((id) => selected.includes(id))
}

export function calendarSignature(event) {
  return JSON.stringify([
    event.day || event.date, event.title || '', eventTime(event),
    Number(event.duration_minutes) || 60, reminderOptions(event), !!event.deleted,
  ])
}
