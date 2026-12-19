# Деплой `chronexplorer.dev` на Cloudflare Pages (0 $/мес)

1. В панели Cloudflare открой **Workers & Pages** → **Create** → **Pages** → **Connect to Git** → выбери репозиторий `fishan/chronex`.
2. Настройки сборки:
   - **Production branch:** `main`
   - **Build command:** *(оставить пустым)*
   - **Build output directory:** `site`
3. После первого деплоя открой **Custom domains** → добавь `chronexplorer.dev` (DNS пропишется автоматически).
4. Чтобы заработала форма обратной связи (`POST /api/feedback` с сайта и из VS Code):
   - Зарегистрируйся на [resend.com](https://resend.com) (бесплатный тариф — 3 000 писем/мес), подтверди домен `chronexplorer.dev` (1 клик через Cloudflare DNS) и создай API Key.
   - В Cloudflare Pages → **Settings** → **Environment variables** добавь:
     - `RESEND_API_KEY` = твой ключ Resend
     - *(опционально)* `FEEDBACK_TO` = `chronexplorer@gmail.com`
     - *(опционально)* `FEEDBACK_FROM` = `Chronex Feedback <feedback@chronexplorer.dev>`
   - Перезапусти деплой (**Retry deployment**).
