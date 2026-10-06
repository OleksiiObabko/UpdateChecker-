# Update Checker

Програма, що автоматично зв'язує робочу Google-таблицю запитів із чатами платіжних систем (ПС) у Telegram і Slack. Вона виконує три задачі:

- **Автоподача.** Для запитів зі статусом `send to ps` знаходить квитанцію мерчанта і відправляє її разом з ID транзакції в чат ПС.
- **Live-моніторинг.** Миттєво реагує на нові повідомлення й реакції в Telegram і Slack та змінює статус запиту в таблиці.
- **Бекфіл.** Періодично скanує історію чатів, щоб підхопити пропущені апдейти.

## Вимоги

* **Node.js 18+** (у коді використовується `Array.prototype.findLast`)
* **npm**
* Ключ сервісного акаунта Google (`credentials.json`)
* Slack App (Socket Mode): Bot Token, App Token, User Token
* **Три** Telegram-акаунти з `API_ID`, `API_HASH` і рядком сесії

## Встановлення

```bash
npm install dotenv prompts google-spreadsheet google-auth-library @slack/bolt telegram
```

## Конфігурація

### 1. Google Sheets
1. Увімкни Google Sheets API у Google Cloud і створи сервісний акаунт.
2. Збережи його ключ як `credentials.json` у корені проєкту.
3. Додай `client_email` сервісного акаунта до таблиці як **редактора**.

Службові аркуші:
- `ПС-чати` створюється програмою автоматично. Колонки: назва ПС, ID чату, незнайдені чати.
- `Мерчант-чати` треба створити **вручну** з колонками `Назва чату` та `ID чату`. Без нього автоподача не працює.

### 2. Змінні оточення (.env)

```env
SHEET_ID=ідентифікатор_таблиці

API_ID_1=
API_HASH_1=
SESSION_1=

API_ID_2=
API_HASH_2=
SESSION_2=

API_ID_3=
API_HASH_3=
SESSION_3=

SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_USER_TOKEN=xoxp-...
OUR_SLACK_USER_ID=U0123456789

# Назви ПС у Slack (через кому, якщо їх кілька)
SLACK_PS=triplec
SLACK_TICKET_PS=ivy

# Опційно: глибина Telegram-бекфілу в днях (за замовчуванням 60)
TELEGRAM_BACKFILL_DAYS=60
```

### 3. Генерація Telegram-сесії

```bash
node generate-session.js
```

Обери акаунт (1–3), введи телефон, код із Telegram і 2FA-пароль (якщо є). Отриманий рядок встав у `.env` як `SESSION_n`.

### 4. Slack
- Увімкни Socket Mode.
- Підпиши застосунок на події повідомлень і реакцій та додай бота в канали ПС.
- `SLACK_USER_TOKEN` потрібен для пошуку повідомлень у бекфілі (`search:read`).

## Запуск

```bash
node index.js
```

Далі вибери аркуш для моніторингу або «Усі аркуші».
