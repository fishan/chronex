# Деплой `chronexplorer.dev` на Cloudflare Pages (0 $/мес)

1. В панели Cloudflare открой **Workers & Pages** → **Create** → **Pages** → **Connect to Git** → выбери репозиторий `fishan/chronex`.
2. Настройки сборки:
   - **Production branch:** `main`
   - **Build command:** *(оставить пустым)*
   - **Build output directory:** `/` *(или `.`)*
   - **Root directory (advanced):** `site` — **обязательно**, иначе Cloudflare не увидит папку `site/functions/` для `/api/*`!
3. Нажми **Save and Deploy**. После первого деплоя открой **Custom domains** → добавь `chronexplorer.dev` (DNS пропишется автоматически).

## Настройка формы обратной связи (`POST /api/feedback`)
1. Зарегистрируйся на [resend.com](https://resend.com) (бесплатно до 3 000 писем/мес), подтверди домен `chronexplorer.dev` (через Cloudflare DNS) и создай API Key.
2. В Cloudflare Pages → **Settings** → **Environment variables** добавь:
   - `RESEND_API_KEY` = твой ключ Resend
   - *(опционально)* `FEEDBACK_TO` = `chronexplorer@gmail.com`
   - *(опционально)* `FEEDBACK_FROM` = `Chronex Feedback <feedback@chronexplorer.dev>`

## Настройка бесплатной лицензии в 1 клик и счётчика пользователей (`POST /api/license-free`)
1. В Cloudflare Pages → **Settings** → **Environment variables** добавь **Secret**:
   - `LICENSE_PRIVATE_KEY_PEM` = содержимое твоего локального файла `scripts/license-private.pem`.
2. *(Для подсчёта количества пользователей по языкам и странам)*:
   - В Cloudflare → **Storage & Databases** → **KV** создай namespace `CHRONEX_STATS`.
   - В настройках проекта Pages → **Bindings** → добавь KV-привязку с именем `CHRONEX_STATS`.
3. Перезапусти деплой (**Retry deployment**).

## Настройка приёма оплат через Stripe и автоматической выдачи лицензий

Все платёжные эндпоинты работают прямо на Cloudflare Pages Functions без аренды отдельного сервера:
- `POST /api/checkout` — создаёт Stripe Checkout Session с учётом региональных PPP-цен (`ru`/`zh` −50%, `hi` −60%), валют, промокодов и сбора B2B Tax ID (EU VAT).
- `GET /api/license-from-session?session_id=...` — проверяет оплату и сразу подписывает офлайн-ключ Ed25519 (`CHX1...`) для страницы `/success.html`.
- `POST /api/stripe-webhook` — принимает вебхуки Stripe (`checkout.session.completed` и `invoice.paid`), отправляет ключ (и обновлённый ключ при продлении подписки) на почту через Resend и считает статистику в `CHRONEX_STATS`.

### Пошаговая настройка:
1. В [Stripe Dashboard](https://dashboard.stripe.com/):
   - Включи нужные способы оплаты в **Settings → Payment methods** (Cards, Apple Pay, Google Pay, SEPA, Alipay, WeChat Pay, JCB, Multibanco и др. — Stripe Checkout покажет их автоматически в зависимости от валюты).
   - Скопируй секретный ключ в **Developers → API keys**: `sk_test_...` (для теста) или `sk_live_...` (для продакшена).
2. Создай Webhook в **Developers → Webhooks → Add endpoint**:
   - **Endpoint URL:** `https://chronexplorer.dev/api/stripe-webhook`
   - **Events to listen to:**
     - `checkout.session.completed`
     - `invoice.paid`
   - Скопируй **Signing secret** (`whsec_...`).
3. В Cloudflare Pages → **Settings → Environment variables** добавь **Secrets** (для Production и/или Preview):
   - `STRIPE_SECRET_KEY` = `sk_live_...` (или `sk_test_...`)
   - `STRIPE_WEBHOOK_SECRET` = `whsec_...`
   - `LICENSE_PRIVATE_KEY_PEM` = содержимое `scripts/license-private.pem` *(если ещё не добавлено)*
   - `RESEND_API_KEY` = ключ Resend *(для отправки ключа на почту и при продлениях)*
   - *(опционально)* `LICENSE_FROM_EMAIL` = `Chronex <noreply@chronexplorer.dev>`
4. Перезапусти деплой (**Retry deployment**).
5. **Проверка в тестовом режиме:**
   - Поставь в Preview (или временно в Production) ключи `sk_test_...` и `whsec_...` из Test Mode Stripe.
   - Нажми кнопку покупки на сайте, оплати тестовой картой `4242 4242 4242 4242` (любая будущая дата и CVC).
   - После редиректа на `/success.html` должен сразу появиться подписанный ключ `CHX1...`. Вставь его в VS Code через `Chronex: Manage License` → `Enter License Key` и убедись, что статус стал `Commercial` / `Team`.
