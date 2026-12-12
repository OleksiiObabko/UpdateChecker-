const debug = require('./debugLog');
const psChatMap = new Map();
const clientChatAccess = new Map();
const clientDialogsCache = new Map();

let psChatsPromise = null;

async function syncPsChats(doc) {
	const sheetName = 'ПС-чати';
	const sheet = doc.sheetsByTitle[sheetName];
	if (!sheet) {
		throw new Error(`Аркуш "${sheetName}" не знайдено в таблиці!`);
	}

	await debug.call('ПС-чати', 'Завантаження заголовків', () => sheet.loadHeaderRow(), 'Sheets: читання');
	const rows = await debug.call('ПС-чати', 'Завантаження довідника', () => sheet.getRows(), 'Sheets: читання');

	psChatMap.clear();

	for (const row of rows) {
		const name = (row.get('Назва чату') || '').toString().trim();
		const id = (row.get('ID чату') || '').toString().trim();
		if (!name || !id) continue;

		const cIdNum = Number(id);
		const norm = name.toLowerCase();

		if (!psChatMap.has(norm)) psChatMap.set(norm, []);
		if (!psChatMap.get(norm).includes(cIdNum)) psChatMap.get(norm).push(cIdNum);
	}
	debug.log('ПС-чати', `Завантажено рядків ${rows.length}, назв ${psChatMap.size}; кеш до оновлення або перезапуску`);
}

// Один успішний знімок ПС-чатів на весь запуск програми.
// Після зміни довідника скористайтеся меню оновлення кешів.
function initPsChats(doc) {
	if (psChatsPromise) debug.log('ПС-чати', 'Кеш HIT (довідник не читається повторно)');
	if (!psChatsPromise) {
		psChatsPromise = syncPsChats(doc).catch(error => {
			psChatsPromise = null;
			throw error;
		});
	}
	return psChatsPromise;
}

async function warmupTelegramClients(clients) {
	let failures = 0;
	for (let i = 0; i < clients.length; i++) {
		const client = clients[i];
		if (clientDialogsCache.has(client)) { debug.log('Telegram', `Акаунт ${i+1}: кеш діалогів HIT (до оновлення або перезапуску)`); continue; }
		try {
			const dialogs = await debug.call('Telegram', `Акаунт ${i+1}: getDialogs()`, () => client.getDialogs(), 'Telegram: getDialogs');
			debug.log('Telegram', `Акаунт ${i+1}: отримано діалогів ${dialogs.length}`);
			clientDialogsCache.set(client, dialogs);

			if (!clientChatAccess.has(client)) {
				clientChatAccess.set(client, new Set());
			}
			const accessSet = clientChatAccess.get(client);
			dialogs.forEach(d => accessSet.add(d.id.toString()));
		} catch (err) {
			failures++;
			console.error(`Помилка прогріву діалогів клієнта ${i + 1}:`, err.message);
		}
	}
	return failures;
}

async function refreshPsChats(doc) {
	psChatsPromise = null;
	psChatMap.clear();
	return initPsChats(doc);
}

async function refreshTelegramDialogs(clients) {
	clientDialogsCache.clear();
	clientChatAccess.clear();
	return warmupTelegramClients(clients);
}

function getCachedDialogs(client) {
	return clientDialogsCache.get(client) || [];
}

function pickClientsForChat(clients, chatId) {
	const targetId = chatId.toString();
	const withAccess = clients.filter(c => {
		const ids = clientChatAccess.get(c);
		return ids && ids.has(targetId);
	});
	return withAccess.length > 0 ? withAccess : clients;
}

async function prepareTelegramForSubmission(doc, clients) {
	await initPsChats(doc);

	await warmupTelegramClients(clients);
}

module.exports = {
	initPsChats,
	refreshPsChats,
	refreshTelegramDialogs,
	prepareTelegramForSubmission,
	psChatMap,
	pickClientsForChat,
	getCachedDialogs
};
