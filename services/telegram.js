const debug = require('./debugLog');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

const MAX_ACCOUNTS = 3;

async function initTelegramClients() {
	const accounts = [];

	for (let i = 1; i <= MAX_ACCOUNTS; i++) {
		const apiId = parseInt(process.env[`API_ID_${i}`]);
		const apiHash = process.env[`API_HASH_${i}`];
		const session = process.env[`SESSION_${i}`];

		if (!session || !session.trim() || !Number.isFinite(apiId) || !apiHash) {
			console.log(`Telegram: акаунт ${i} не налаштований, пропускаємо.`);
			continue;
		}

		try {
			const client = new TelegramClient(new StringSession(session.trim()), apiId, apiHash, {
				connectionRetries: 5,
			});
			client.setLogLevel('none');
			await debug.call('Telegram', `Акаунт ${i}: connect()`, () => client.connect());
			const me = await debug.call('Telegram', `Акаунт ${i}: getMe()`, () => client.getMe());

			const fullName = [me.firstName, me.lastName].filter(Boolean).join(' ') || 'Без імені';
			const username = me.username ? ` (@${me.username})` : '';
			const label = `Акаунт ${i} — ${fullName}${username}`;

			accounts.push({
				index: i,
				label,
				client,
				userId: me.id.toString()
			});

			console.log(`Telegram: ${label} підключено.`);
		} catch (error) {
			console.error(`Telegram: не вдалося підключити акаунт ${i}, пропускаємо: ${error.message}`);
		}
	}

	if (accounts.length === 0) {
		throw new Error('Жодного Telegram-акаунта не підключено. Перевірте SESSION_* та API_ID_*/API_HASH_* у .env.');
	}

	return accounts;
}

module.exports = { initTelegramClients };
