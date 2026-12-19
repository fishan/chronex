# Деплой `chronexplorer.dev` на Cloudflare Pages (0 $/мес)

1. В панели Cloudflare открой **Workers & Pages** → **Create** → **Pages** → **Connect to Git** → выбери репозиторий `fishan/chronex`.
2. Настройки сборки:
   - **Production branch:** `main`
   - **Build command:** *(оставить пустым)*
   - **Build output directory:** `site`
3. После первого деплоя открой **Custom domains** → добавь `chronexplorer.dev` (DNS пропишется автоматически).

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
