require('dotenv').config();
const fs = require('fs');
const path = require('path');
const prompts = require('prompts');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

function writeSessionToEnv(envPath, key, value) {
	let raw = '';
	if (fs.existsSync(envPath)) {
		raw = fs.readFileSync(envPath, 'utf8');
	}

	const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const lineRegex = new RegExp(`^${escapedKey}=.*$`, 'm');
	const newLine = `${key}="${value}"`;

	if (lineRegex.test(raw)) {
		raw = raw.replace(lineRegex, newLine);
	} else {
		const needsNewline = raw.length > 0 && !raw.endsWith('\n');
		raw = `${raw}${needsNewline ? '\n' : ''}${newLine}\n`;
	}

	fs.writeFileSync(envPath, raw, 'utf8');
}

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
		if (r.v === undefined) process.exit(0);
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

	const sessionString = client.session.save();
	const sessionKey = `SESSION_${n}`;
	const envFilePath = path.resolve(process.cwd(), '.env');

	writeSessionToEnv(envFilePath, sessionKey, sessionString);

	console.log(`\n--- ВАША СЕСІЯ (${sessionKey}) ---`);
	console.log(sessionString);
	console.log(`Автоматично записано у: ${envFilePath}`);
	console.log('------------------------------\n');

	await client.disconnect();
	process.exit(0);
})();