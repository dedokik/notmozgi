import { useEffect, useRef, useState } from 'react'
import { eventTime, REMINDER_OPTIONS } from '../lib/calendar.js'

// Модалка «новое событие»: вызывается тапом по дню в сетке календаря.
// Все зоны нажатия крупные — попадать стилусом/пальцем.
export default function EventModal({ day, event, dims, onClose, onCreate }) {
  const [title, setTitle] = useState(event?.title || '')
  const [date, setDate] = useState(event?.date || `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`)
  const [dim, setDim] = useState(event?.dimension || dims[0]?.id || '')
  const [pinned, setPinned] = useState(!!event?.is_pinned)
  const [time, setTime] = useState(event ? eventTime(event) || '' : '')
  const [duration, setDuration] = useState(event?.duration_minutes || 60)
  const [reminders, setReminders] = useState(event?.reminder_options || ['day_before'])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef(null)

  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 60)
    const onKey = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      clearTimeout(t)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const submit = async () => {
    const v = title.trim()
    if (!v || !date || saving) return
    setSaving(true)
    setError('')
    try {
      await onCreate(v, dim || null, pinned, {
        date, start_time: time || null, duration_minutes: Number(duration),
        reminder_options: reminders.filter((r) => r !== 'hour_before' || eventTime({ title: v, start_time: time })),
      })
    } catch (e) {
      setError(e.message || 'Не удалось сохранить событие')
      setSaving(false)
    }
  }

  const label = day ? day.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' }) : ''

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="text-xs uppercase opacity-50 mb-1">{event?.id ? 'Изменить событие' : 'Новое событие'}</div>
        <div className="text-lg font-bold mb-3 capitalize">{label}</div>

        <input
          ref={inputRef}
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit()
          }}
          placeholder="Встреча в 15:00"
          className="w-full text-lg rounded px-4 py-3 mb-3"
        />

        <div className="flex flex-wrap gap-3 mb-3">
          <label className="text-sm flex-1">Дата
            <input aria-label="Дата события" type="date" value={date} onChange={(e) => setDate(e.target.value)} className="w-full px-3 py-2 mt-1" />
          </label>
          <label className="text-sm flex-1">Время (МСК)
            <input aria-label="Время события по Москве" type="time" value={time} onChange={(e) => setTime(e.target.value)} className="w-full px-3 py-2 mt-1" />
          </label>
          <label className="text-sm flex-1">Длительность
            <select aria-label="Длительность события" value={duration} onChange={(e) => setDuration(e.target.value)} className="w-full px-3 py-2 mt-1">
              {[15, 30, 60, 90, 120, 180, 240].map((n) => <option key={n} value={n}>{n} мин.</option>)}
            </select>
          </label>
        </div>
        <div className="text-xs opacity-60 mb-3">Без времени — событие на весь день. Старые названия «Встреча в 15:00» тоже распознаются.</div>
        <fieldset className="mb-4">
          <legend className="text-xs uppercase opacity-50 mb-2">Напоминания Google Calendar</legend>
          {REMINDER_OPTIONS.map((option) => (
            <label key={option.id} className="flex gap-3 items-center py-2 text-sm">
              <input type="checkbox" checked={reminders.includes(option.id)}
                disabled={option.id === 'hour_before' && !eventTime({ title, start_time: time })}
                onChange={(e) => setReminders((prev) => e.target.checked ? [...prev, option.id] : prev.filter((r) => r !== option.id))} />
              {option.label}
            </label>
          ))}
          <div className="text-xs opacity-60 mt-1">Можно выбрать несколько или снять все. Для уведомлений в течение дня появится дополнительное событие «Напоминания» в Google. Для даты без времени «за день» означает 09:00 МСК накануне.</div>
        </fieldset>

        <div className="text-xs uppercase opacity-50 mb-2">Измерение</div>
        <div className="flex flex-wrap gap-2 mb-3">
          {dims.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => setDim(d.id)}
              className="px-4 py-2.5 rounded panel flex items-center gap-2"
              style={dim === d.id ? { borderColor: d.color, background: d.color + '22', fontWeight: 700 } : {}}
            >
              <span className="w-3 h-3 rounded-sm inline-block" style={{ background: d.color }} />
              {d.name}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => setPinned((v) => !v)}
          className="w-full mb-4 px-4 py-3 rounded panel flex items-center justify-center gap-2"
          style={pinned ? { borderColor: 'var(--accent)', fontWeight: 700 } : {}}
          aria-pressed={pinned}
        >
          <span style={{ fontSize: 20 }}>{pinned ? '📌' : '📍'}</span>
          {pinned ? 'Важная дата — будет закреплена' : 'Закрепить как важную дату'}
        </button>

        <div className="flex gap-2">
          <button onClick={onClose} className="flex-1 px-4 py-3 rounded panel">
            Отмена
          </button>
          <button
            onClick={submit}
            disabled={saving || !title.trim() || !date}
            className="flex-1 px-4 py-3 rounded accent-bg text-black font-bold"
            style={!title.trim() ? { opacity: 0.5 } : undefined}
          >
            {saving ? 'Сохраняю…' : event?.id ? 'Сохранить' : 'Добавить'}
          </button>
        </div>
        {error && <div role="alert" className="danger-text text-sm mt-2">{error}</div>}
      </div>
    </div>
  )
}
