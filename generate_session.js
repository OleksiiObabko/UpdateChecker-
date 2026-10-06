require('dotenv').config();
const prompts = require('prompts');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

(async () => {
	const { n } = await prompts({
		type: 'select',
		name: 'n',
		message: 'Для якого акаунта генерувати сесію?',
		choices: [
			{ title: 'Акаунт 1 (SESSION_1)', value: 1 },
			{ title: 'Акаунт 2 (SESSION_2)', value: 2 },
			{ title: 'Акаунт 3 (SESSION_3)', value: 3 }
		]
	});
	if (!n) process.exit(0);

	const apiId = parseInt(process.env[`API_ID_${n}`]);
	const apiHash = process.env[`API_HASH_${n}`];

	if (!apiId || !apiHash) {
		console.error(`У .env не знайдено API_ID_${n} або API_HASH_${n}.`);
		process.exit(1);
	}

	const ask = async (type, message) => {
		const r = await prompts({ type, name: 'v', message });
		if (r.v === undefined) process.exit(0); // Ctrl+C
		return r.v;
	};

	console.log(`\nПочинаємо авторизацію акаунта ${n}...`);

	const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
		connectionRetries: 5
	});

	await client.start({
		phoneNumber: async () => await ask('text', 'Номер телефону (у форматі +380...):'),
		password: async () => await ask('password', '2FA-пароль (якщо немає, натисніть Enter):'),
		phoneCode: async () => await ask('text', 'Код з Telegram:'),
		onError: (err) => console.log(err)
	});

	console.log(`\n--- ВАША СЕСІЯ (SESSION_${n}) ---`);
	console.log(client.session.save());
	console.log('------------------------------\n');

	await client.disconnect();
	process.exit(0);
})();