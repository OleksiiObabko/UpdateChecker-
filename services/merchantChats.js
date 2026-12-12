const debug = require('./debugLog');
const { getCachedDialogs } = require('./telegramHandler');
const { fillMerchantChatId } = require('./googleSheets');

const SHEET_TITLE = 'Мерчант-чати';

const chatsByName = new Map();
let cachedSheet = null;
let loadPromise = null;

async function loadMerchantChats(doc) {
	const sheet = doc.sheetsByTitle[SHEET_TITLE];
	if (!sheet) {
		throw new Error(`Аркуш "${SHEET_TITLE}" не знайдено! Створіть його вручну з колонками "Назва чату" та "ID чату".`);
	}

	await debug.call('Мерчант-чати', 'Завантаження заголовків', () => sheet.loadHeaderRow(), 'Sheets: читання');
	const rows = await debug.call('Мерчант-чати', 'Читання довідника', () => sheet.getRows(), 'Sheets: читання');

	chatsByName.clear();
	for (const row of rows) {
		const name = (row.get('Назва чату') || '').toString().trim();
		if (!name) continue;
		const id = (row.get('ID чату') || '').toString().trim();
		chatsByName.set(name, { id, row });
	}

	cachedSheet = sheet;
	debug.log('Мерчант-чати', `У кеші назв: ${chatsByName.size}`);
}

async function ensureLoaded(doc) {
	if (cachedSheet) { debug.log('Мерчант-чати', 'Кеш довідника HIT (до оновлення або перезапуску)'); return; }
	debug.log('Мерчант-чати', 'Кеш довідника MISS (перше завантаження)');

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
		debug.log('Мерчант-чати', 'ID знайдено у довіднику');
		return Number(existing.id);
	}

	debug.log('Мерчант-чати', 'ID немає у довіднику; пошук у кеші діалогів');
	const ambiguousByClient = [];

	for (const [index, client] of clients.entries()) {
		const dialogs = getCachedDialogs(client);
		const matches = dialogs.filter(d => (d.title || '').toString().trim() === targetName);

		if (matches.length === 1) {
			const foundChatId = matches[0].id.toString();
			const liveSheet = doc.sheetsByTitle[SHEET_TITLE];
			if (!liveSheet || liveSheet.sheetId !== cachedSheet.sheetId) {
				console.error('[Мерчант-чати] Аркуш змінився. Оберіть «Оновити кеші».');
				return null;
			}
			try { liveSheet.headerValues; } catch { await debug.call('Мерчант-чати', 'Заголовки перед записом', () => liveSheet.loadHeaderRow(), 'Sheets: читання'); }

			if (existing && existing.row) {
				if (!await fillMerchantChatId(liveSheet, existing.row.rowNumber, targetName, foundChatId)) {
					console.error('[Мерчант-чати] Рядок або ID змінився. Оберіть «Оновити кеші».');
					return null;
				}
				existing.id = foundChatId;
			} else {
				const newRow = await debug.call('Мерчант-чати', 'Додавання нового чату', () => liveSheet.addRow({
					'Назва чату': targetName,
					'ID чату': foundChatId
				}), 'Sheets: запис');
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

async function refreshMerchantChats(doc) {
	chatsByName.clear();
	cachedSheet = null;
	loadPromise = null;
	return ensureLoaded(doc);
}

module.exports = { getMerchantChatId, refreshMerchantChats };
