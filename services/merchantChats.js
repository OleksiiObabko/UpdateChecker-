const { getCachedDialogs } = require('./telegramHandler');

const SHEET_TITLE = 'Мерчант-чати';
const CACHE_TTL_MS = 120000; // аркуш перечитуємо не частіше ніж раз на 2 хвилини

// name -> { id: string, row: GoogleSpreadsheetRow | null }
const chatsByName = new Map();
let cachedSheet = null;
let loadedAt = 0;
let loadPromise = null;

async function loadMerchantChats(doc) {
	const sheet = doc.sheetsByTitle[SHEET_TITLE];
	if (!sheet) {
		throw new Error(`Аркуш "${SHEET_TITLE}" не знайдено! Створіть його вручну з колонками "Назва чату" та "ID чату".`);
	}

	await sheet.loadHeaderRow();
	const rows = await sheet.getRows();

	chatsByName.clear();
	for (const row of rows) {
		const name = (row.get('Назва чату') || '').toString().trim();
		if (!name) continue;
		const id = (row.get('ID чату') || '').toString().trim();
		chatsByName.set(name, { id, row });
	}

	cachedSheet = sheet;
	loadedAt = Date.now();
}

async function ensureLoaded(doc) {
	if (cachedSheet && Date.now() - loadedAt < CACHE_TTL_MS) return;

	if (!loadPromise) {
		loadPromise = loadMerchantChats(doc).finally(() => {
			loadPromise = null;
		});
	}
	await loadPromise;
}

async function getMerchantChatId(doc, clients, chatName) {
	if (!chatName) return null;
	const targetName = chatName.toString().trim();

	await ensureLoaded(doc);

	const existing = chatsByName.get(targetName);
	if (existing && existing.id !== '') {
		return Number(existing.id);
	}

	const ambiguousByClient = [];

	for (const [index, client] of clients.entries()) {
		const dialogs = getCachedDialogs(client);
		const matches = dialogs.filter(d => (d.title || '').toString().trim() === targetName);

		if (matches.length === 1) {
			const foundChatId = matches[0].id.toString();

			if (existing && existing.row) {
				existing.row.set('ID чату', foundChatId);
				await existing.row.save();
				existing.id = foundChatId;
			} else {
				const newRow = await cachedSheet.addRow({
					'Назва чату': targetName,
					'ID чату': foundChatId
				});
				chatsByName.set(targetName, { id: foundChatId, row: newRow });
			}
			return Number(foundChatId);
		} else if (matches.length > 1) {
			ambiguousByClient.push({ clientIndex: index + 1, ids: matches.map(m => m.id.toString()) });
		}
	}

	if (ambiguousByClient.length > 0) {
		const details = ambiguousByClient
			.map(a => `клієнт ${a.clientIndex}: [${a.ids.join(', ')}]`)
			.join(' | ');
		console.log(`[MerchantChats] Неоднозначна назва чату "${targetName}" — жоден клієнт не дав однозначного збігу. Кандидати: ${details}. Додайте правильний ID вручну в аркуш "${SHEET_TITLE}".`);
		return null;
	}

	return null;
}

module.exports = { getMerchantChatId };