const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

// Скільки акаунтів підтримуємо (API_ID_1..N, API_HASH_1..N, SESSION_1..N)
const MAX_ACCOUNTS = 3;

async function initTelegramClients() {
	const clients = [];
	const ourUserIds = [];

	for (let i = 1; i <= MAX_ACCOUNTS; i++) {
		const apiId = parseInt(process.env[`API_ID_${i}`]);
		const apiHash = process.env[`API_HASH_${i}`];
		const session = process.env[`SESSION_${i}`];

		// Акаунт необов'язковий: без SESSION або API-даних просто пропускаємо
		if (!session || !session.trim() || !Number.isFinite(apiId) || !apiHash) {
			console.log(`Telegram: акаунт ${i} не налаштований, пропускаємо.`);
			continue;
		}

		try {
			const client = new TelegramClient(new StringSession(session.trim()), apiId, apiHash, {
				connectionRetries: 5,
			});
			client.setLogLevel('none');
			await client.connect();
			const me = await client.getMe();

			clients.push(client);
			ourUserIds.push(me.id.toString());
			console.log(`Telegram: акаунт ${i} підключено.`);
		} catch (error) {
			console.error(`Telegram: не вдалося підключити акаунт ${i}, пропускаємо: ${error.message}`);
		}
	}

	if (clients.length === 0) {
		throw new Error('Жодного Telegram-акаунта не підключено. Перевірте SESSION_* та API_ID_*/API_HASH_* у .env.');
	}

	return { clients, ourUserIds };
}

module.exports = { initTelegramClients };