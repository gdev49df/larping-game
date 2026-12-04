# Larping

Дуэль на камерах 1 на 1 с ИИ-судьёй. Веб + PWA, RU/EN.

## Запуск (Cloudflare)
    npm install
    npx wrangler login
    npm run deploy

Нужен только аккаунт Cloudflare: Durable Object (SQLite) и Workers AI создаются при деплое.
Камера работает только по https (или на localhost).

## Необязательно
TURN-сервер, если видео не соединяется на мобильном интернете:
`npx wrangler secret put TURN_URL`, затем `TURN_USER` и `TURN_PASS`.

## Локальная проверка без ИИ
Создать `.dev.vars` со строкой `MOCK_JUDGE=1`, затем `npm run dev`.

Разработано gDev
