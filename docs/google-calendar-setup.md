# Подключение основного Google-календаря

Сайт остаётся `https://not.mozgi.workers.dev`; отдельный Worker не нужен.
События из таблицы `events` идут в Google, затем отображаются в Notion Calendar
и на телефоне с этим Google-аккаунтом.

## 1. Supabase: добавить поля

Открой **SQL Editor → New query**, вставь и выполни содержимое
[`supabase/migrations/20261216_google_calendar.sql`](../supabase/migrations/20261216_google_calendar.sql).
Он только добавляет колонки интеграции, существующие данные сохраняются.

## 2. Cloudflare: секреты работающего Worker

Открой **Workers & Pages → not → Settings → Variables and Secrets**.
Это runtime-настройки, а не переменные раздела Builds. Добавь:

| Имя | Значение |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Уже полученный OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | Уже полученный refresh token |
| `SUPABASE_URL` | `https://jeehzjznaqwgdjanykcp.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API Keys → Legacy API Keys → `service_role` |
| `GOOGLE_SYNC_USER_ID` | Supabase → Authentication → Users → UID твоего пользователя приложения |
| `WEBHOOK_SECRET` | Случайный длинный пароль; тот же нужно вставить в вебхук ниже |

Ключи, токены и пароль выбирай типа **Secret**. URL и UID можно добавить как
обычный Text. UID привязывает один пользовательский аккаунт приложения к одному
Google-календарю — чужие пользователи в него не попадут.

Если Google-переменные раньше были добавлены только в Builds, добавь их также
в runtime. Никакие серверные секреты не должны попадать в `public/config.js`,
переменные с префиксом `VITE_`, репозиторий или сообщения чата.

## 3. Cloudflare: сборка и деплой

В **Settings → Builds** для существующего Worker:

- ветка: `main`;
- build command: `npm run build`;
- deploy command: `npx wrangler deploy`;
- корень проекта: корень репозитория.

Сохрани изменения и запусти Retry build/Deploy. Конфигурация `wrangler.toml`
подключит API, статические файлы `dist`, Durable Object `CalendarSync` и Cron
раз в 5 минут. Это служебные ресурсы того же Worker. Деплой может начать перенос
существующих событий уже после добавления секретов, даже до настройки вебхука.

## 4. Supabase: вебхук

Открой **Database → Webhooks** (в некоторых версиях — **Integrations → Database Webhooks**).
Включи Webhooks, если предлагается, и выбери **Create a new hook**:

- name: `events-to-google`;
- schema/table: `public.events`;
- events: **INSERT**, **UPDATE**, **DELETE**;
- HTTP request: **POST**;
- URL: `https://not.mozgi.workers.dev/api/google-calendar`;
- timeout: **10000 ms**, если есть такое поле;
- headers:
  - `Content-Type`: `application/json`;
  - `x-webhook-secret`: значение `WEBHOOK_SECRET` из Cloudflare.

Ответ `202` означает, что запрос надёжно поставлен в очередь. Ответ `401` —
не совпал пароль; `503` — ещё не заполнены runtime-переменные или привязки.
Worker перечитывает строку из базы, поэтому порядок прихода вебхуков не важен.

## 5. Google и телефон

- Refresh token должен быть выдан с доступом к календарю, например scope
  `https://www.googleapis.com/auth/calendar.events`, для того Google-аккаунта,
  чей основной календарь должен получать события.
- Если OAuth consent screen остаётся в режиме External / Testing, Calendar
  refresh token обычно истекает через 7 дней. Переведи приложение в Production
  и при необходимости выпусти новый token со своими OAuth credentials.
- В Google Calendar проверь часовой пояс **Москва**. Для уведомлений на телефоне
  включи синхронизацию этого календаря и разреши уведомления календарному приложению.
- В Notion Calendar подключи тот же Google-аккаунт и включи основной календарь.

## 6. Проверка

1. Обнови PWA. Создай «Проверка синхронизации» на будущую дату, время 15:00 МСК,
   выбери «За час». Проверь одно событие с этим названием в Google.
2. Нажми его название в приложении, измени название, дату и время. В Google
   должно обновиться то же событие.
3. Включи «В течение дня»: появится дополнительное прозрачное событие
   «Напоминания». Для события без времени с включённым «За день» появится ещё
   одно служебное событие в 09:00. Выключи и снова включи режим: дубликатов быть
   не должно.
4. Удали событие в приложении: основное и дополнительное исчезнут из Google.

Если Google не обновился, смотри **Cloudflare → not → Observability → Logs**.
Временные сбои повторяются автоматически. Потерянные вебхуки и старые события
обнаруживаются сверкой раз в 5 минут. В офлайне сначала нужно дождаться отправки
из приложения в Supabase. Даты, найденные внутри текста заметок, сюда не входят:
интеграция работает с отдельными календарными событиями.
