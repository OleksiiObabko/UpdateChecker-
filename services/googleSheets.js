const { GoogleSpreadsheet } = require('google-spreadsheet');
const { JWT } = require('google-auth-library');
const credentials = require('../credentials.json');
const debug = require('./debugLog');
const { logStatusChange } = require('./statusLog');

const SHEET_ID = process.env.SHEET_ID;
let sheetsAuth;

const rowsCache = new Map();
const lastRowCache = new Map(); // абсолютний номер останньої заповненої L
let firstCycleMetadata = false;
// Кеш рядків живе лише протягом одного циклу автоподачі.
function clearSubmissionRowsCache() {
	debug.log('Sheets', `Очищення кешу рядків: ${rowsCache.size} аркушів`);
	rowsCache.clear();
}

const parsedRowsLimit = Number(process.env.SHEET_ROWS_LIMIT);
const RECENT_ROWS_LIMIT = Number.isFinite(parsedRowsLimit) && parsedRowsLimit > 0 ? Math.floor(parsedRowsLimit) : 100;

const TARGET_STATUS = 'send to ps';
const ACTIVE_EXPECT_FROM = new Set(['', 'пс']);

function norm(v) {
	return v === null || v === undefined ? '' : v.toString().trim().toLowerCase();
}

function isRowReadyForSubmission(row) {
	return norm(row.get('Статус')) === TARGET_STATUS &&
		ACTIVE_EXPECT_FROM.has(norm(row.get('Від кого очікуємо відповідь')));
}

async function withRetry(fn, label, attempts = 4) {
	for (let i = 1; i <= attempts; i++) {
		try {
			return await debug.call('Sheets', `${label} (спроба ${i}/${attempts})`, fn, 'Sheets: читання');
		} catch (error) {
			if (i === attempts) throw error;
			const isRateLimit = error.response && error.response.status === 429;
			const delay = isRateLimit ? 5000 * i : 2000 * i;
			console.error(`[Sheets] ${label}: спроба ${i}/${attempts} не вдалась (${error.message}). Повтор через ${delay / 1000}с...`);
			await new Promise(resolve => setTimeout(resolve, delay));
		}
	}
}

// rowCount is grid capacity, not the last occupied row. Search bounded
// windows backwards using only column L ("Чат").
const INITIAL_TAIL_WINDOW = 1024;
const MAX_TAIL_WINDOW = 8192;

// Читаємо невеликі блоки вниз; зупиняємося на першій порожній L.
const FORWARD_WINDOW = 100;
function clearLastRowCache() {
	debug.log('Sheets', `Скидання кешу позицій L: ${lastRowCache.size} аркушів`);
	lastRowCache.clear();
	clearSubmissionRowsCache();
}
async function refreshSheetMetadata(doc) {
	await withRetry(() => doc.loadInfo(), 'оновлення метаданих таблиці');
}
function quoteTitle(title) { return "'" + title.replace(/'/g, "''") + "'"; }
function colLetter(index) {
	let n = index + 1, out = '';
	while (n > 0) { n--; out = String.fromCharCode(65 + n % 26) + out; n = Math.floor(n / 26); }
	return out;
}
function valuesUrl(action) { return `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(SHEET_ID)}/values:${action}`; }
async function readRanges(ranges, label) {
	const params = new URLSearchParams({ majorDimension: 'ROWS', valueRenderOption: 'FORMATTED_VALUE' });
	for (const range of ranges) params.append('ranges', range);
	const response = await withRetry(() => sheetsAuth.request({ url: `${valuesUrl('batchGet')}?${params}`, method: 'GET' }), label);
	const result = response.data?.valueRanges;
	if (!Array.isArray(result) || result.length !== ranges.length) throw new Error('Некоректна відповідь values:batchGet');
	return result;
}
async function countDataRows(sheet) {
	const headerRow = sheet.headerRowIndex || 1;
	const firstDataRow = headerRow + 1;
	if (norm(sheet.headerValues[11]) !== 'чат') throw new Error(`Аркуш "${sheet.title}": очікується заголовок "Чат" у колонці L.`);
	const gridEnd = sheet.rowCount;
	const previous = lastRowCache.get(sheet.sheetId);
	const title = quoteTitle(sheet.title);
	async function readWindowValues(start, end) {
		const [range] = await readRanges([`${title}!L${start}:L${end}`], `пошук останнього рядка "${sheet.title}" (${start}:${end})`);
		return range.values || [];
	}
	async function readWindow(start, end) {
		const values = await readWindowValues(start, end);
		for (let i = values.length - 1; i >= 0; i--) if (String(values[i]?.[0] ?? '').trim() !== '') return start + i;
		debug.log('Sheets', `«${sheet.title}»: L${start}:L${end} порожній`);
		return 0;
	}
	function remember(last) {
		if (last) lastRowCache.set(sheet.sheetId, last); else lastRowCache.delete(sheet.sheetId);
		debug.log('Sheets', `«${sheet.title}»: ${last ? `останній заповнений рядок L${last}; позицію збережено` : 'колонка L порожня'}`);
		return last ? last - headerRow : 0;
	}
	let end = gridEnd;
	if (previous >= firstDataRow && previous <= gridEnd) {
		debug.log('Sheets', `«${sheet.title}»: кеш позиції HIT L${previous}; пошук вниз блоками по ${FORWARD_WINDOW} до першої порожньої L`);
		let start = previous;
		while (start <= gridEnd) {
			const stop = Math.min(gridEnd, start + FORWARD_WINDOW - 1);
			const values = await readWindowValues(start, stop);
			for (let row = start; row <= stop; row++) {
				// API може не повертати порожні клітинки наприкінці діапазону.
				if (String(values[row - start]?.[0] ?? '').trim() !== '') continue;
				debug.log('Sheets', `«${sheet.title}»: перша порожня L${row}`);
				if (row === previous) {
					// Стару позицію очищено: перевіряємо весь аркуш, а не довіряємо кешу.
					debug.log('Sheets', 'Попередня позиція порожня; повний пошук з кінця сітки');
					break;
				}
				return remember(row - 1);
			}
			if (start === previous && String(values[0]?.[0] ?? '').trim() === '') break;
			start = stop + 1;
			if (start > gridEnd) return remember(gridEnd);
		}
	} else debug.log('Sheets', `«${sheet.title}»: кеш позиції MISS або сітку скорочено; розмір ${gridEnd}`);
	let windowSize = INITIAL_TAIL_WINDOW;
	while (end >= firstDataRow) {
		const start = Math.max(firstDataRow, end - windowSize + 1);
		const last = await readWindow(start, end);
		if (last) return remember(last);
		end = start - 1;
		windowSize = Math.min(windowSize * 2, MAX_TAIL_WINDOW);
	}
	return remember(0);
}

async function fetchRecentRows(sheet) {
	const total = await countDataRows(sheet);
	if (total === 0) { debug.log('Sheets', `«${sheet.title}»: немає заповнених клітинок L`); return []; }

	const limit = Math.min(RECENT_ROWS_LIMIT, total);
	const offset = total - limit;
	debug.log('Sheets', `«${sheet.title}»: читання ${limit} рядків, offset=${offset}`);
	return withRetry(() => sheet.getRows({ offset, limit }), `рядки "${sheet.title}"`);
}

async function getSheetRowsCached(sheet) {
	try {
		sheet.headerValues;
	} catch {
		await withRetry(() => sheet.loadHeaderRow(), `заголовки "${sheet.title}"`);
	}

	const cached = rowsCache.get(sheet.sheetId);
	if (cached) { debug.count('Sheets: кеш рядків HIT'); debug.log('Sheets', `«${sheet.title}»: кеш рядків HIT`); return cached; }
	debug.count('Sheets: кеш рядків MISS');
	debug.log('Sheets', `«${sheet.title}»: кеш рядків MISS`);

	const promise = fetchRecentRows(sheet);

	promise.catch(() => {
		const current = rowsCache.get(sheet.sheetId);
		if (current === promise) {
			rowsCache.delete(sheet.sheetId);
		}
	});

	rowsCache.set(sheet.sheetId, promise);
	return promise;
}

function createServiceAccountAuth() {
	return new JWT({
		email: credentials.client_email,
		key: credentials.private_key,
		scopes: ['https://www.googleapis.com/auth/spreadsheets'],
	});
}

async function initGoogleSheets() {
	sheetsAuth = createServiceAccountAuth();
	const doc = new GoogleSpreadsheet(SHEET_ID, sheetsAuth);
	await withRetry(() => doc.loadInfo(), 'loadInfo');
	firstCycleMetadata = true;
	return doc;
}

async function fetchSubmissionTransactions(doc, targetSheets) {
	// Кожен новий цикл завжди отримує свіжий знімок рядків.
	clearSubmissionRowsCache();
	// Refresh grid capacity once per cycle; other users may have added rows.
	if (firstCycleMetadata) {
		firstCycleMetadata = false;
		debug.log('Sheets', 'Перший цикл: використовуємо метадані з ініціалізації (без повторного loadInfo)');
	} else await withRetry(() => doc.loadInfo(), 'оновлення метаданих таблиці');
	const transactions = [];

	for (const sheetName of targetSheets) {
		const sheet = doc.sheetsByTitle[sheetName.trim()];
		if (!sheet) { debug.log('Sheets', `Аркуш «${sheetName}» відсутній — пропуск`); continue; }

		const before = transactions.length;
		let skippedStatus = 0, skippedId = 0;
		const rows = await getSheetRowsCached(sheet);
		for (const row of rows) {
			if (!isRowReadyForSubmission(row)) { skippedStatus++; continue; }

			const bankTransactionIdRaw = row.get('status.bankTransactionId');
			const cpayRaw = row.get('Cpay');
			const psNameRaw = row.get('ПС');
			const ourIdRaw = row.get(sheet.headerValues[3]);
			const merchantIdRaw = row.get('ID мерчанта');
			const chatNameRaw = row.get('Чат');
			const requestTypeRaw = row.get('Тип запиту');

			const bankTxId = bankTransactionIdRaw ? bankTransactionIdRaw.toString().trim() : '';
			const cpayId = cpayRaw ? cpayRaw.toString().trim() : '';
			const ourId = ourIdRaw ? ourIdRaw.toString().trim() : '';

			const trackingId = bankTxId || cpayId;
			if (!trackingId) { skippedId++; continue; }

			transactions.push({
				transactionId: trackingId,
				rowNumber: row.rowNumber,
				sheetId: sheet.sheetId,
				bankTxId,
				cpayId,
				ufId: ourId,
				psName: psNameRaw ? psNameRaw.toString().trim() : '',
				sheetName: sheetName.trim(),
				status: TARGET_STATUS,
				merchantId: merchantIdRaw ? merchantIdRaw.toString().trim() : '',
				chatName: chatNameRaw ? chatNameRaw.toString().trim() : '',
				requestType: requestTypeRaw ? requestTypeRaw.toString().trim() : ''
			});
		}
		debug.log('Sheets', `«${sheetName}»: отримано ${rows.length}, кандидатів ${transactions.length-before}, пропуск за статусом/очікуванням ${skippedStatus}, без ID ${skippedId}`);
	}

	return transactions;
}

// Пакетна перевірка і запис одразу після успішної відправки групи.
// Не відкладаємо до кінця циклу: менше часу, коли Telegram вже відправив,
// а таблиця ще містить send to ps. API не підтримує атомарний compare-and-set.
async function markTransactionsSubmitted(doc, transactions, newStatus = 'in progress') {
	const updated = new Set();
	const seen = new Set();
	const entries = [];
	const clean = v => String(v ?? '').trim();
	for (const tx of transactions) {
		const sheet = doc.sheetsByTitle[tx.sheetName];
		if (!sheet || sheet.sheetId !== tx.sheetId || !Number.isInteger(tx.rowNumber)) continue;
		const key = `${sheet.sheetId}:${tx.rowNumber}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const headers = sheet.headerValues;
		const fields = [['Статус', null], ['Від кого очікуємо відповідь', null], ['status.bankTransactionId', tx.bankTxId], ['Cpay', tx.cpayId], [headers[3], tx.ufId], ['ID мерчанта', tx.merchantId], ['Чат', tx.chatName], ['ПС', tx.psName], ['Тип запиту', tx.requestType]];
		const allCols = fields.map(([name, value]) => ({ index: headers.indexOf(name), value, name }));
		// Optional empty fields can be absent in some sheet layouts.
		if (allCols.some((c, i) => c.index < 0 && (i < 2 || clean(c.value) !== ''))) { debug.log('Sheets', `Рядок ${tx.rowNumber}: відсутні потрібні заголовки; запис пропущено`); continue; }
		const cols = allCols.filter(c => c.index >= 0);
		const start = Math.min(...cols.map(c => c.index));
		const end = Math.max(...cols.map(c => c.index));
		const row = tx.rowNumber, title = quoteTitle(sheet.title);
		entries.push({ tx, sheet, cols, start, range: `${title}!${colLetter(start)}${row}:${colLetter(end)}${row}`, writeRange: `${title}!${colLetter(cols[0].index)}${row}` });
	}
	// Обмежуємо довжину URL та розмір пакета; типово група потребує 1+1 виклик.
	for (let i = 0; i < entries.length; i += 25) {
		const chunk = entries.slice(i, i + 25);
		try {
			const ranges = await readRanges(chunk.map(e => e.range), `Пакетна перевірка ${chunk.length} рядків (статус, ID, чат, ПС)`);
			const valid = chunk.filter((e, j) => {
				const row = ranges[j].values?.[0] || [];
				const value = c => row[c.index - e.start];
				const ok = norm(value(e.cols[0])) === TARGET_STATUS && ACTIVE_EXPECT_FROM.has(norm(value(e.cols[1]))) && e.cols.slice(2).every(c => clean(value(c)) === clean(c.value));
				if (!ok) debug.log('Sheets', `«${e.tx.sheetName}», рядок ${e.tx.rowNumber}: дані змінилися; запис пропущено`);
				return ok;
			});
			if (!valid.length) continue;
			const result = await debug.call('Sheets', `Пакетний запис ${valid.length} статусів ${newStatus}`, () => sheetsAuth.request({ url: valuesUrl('batchUpdate'), method: 'POST', data: { valueInputOption: 'RAW', data: valid.map(e => ({ range: e.writeRange, values: [[newStatus]] })) } }), 'Sheets: запис');
			if (result.data?.totalUpdatedCells !== valid.length) throw new Error('Google Sheets не підтвердив очікувану кількість записаних клітинок');
			for (const e of valid) {
				const before = e.tx.status;
				e.tx.status = newStatus;
				updated.add(e.tx);
				const cached = rowsCache.get(e.sheet.sheetId);
				if (cached) {
					const row = (await cached).find(r => r.rowNumber === e.tx.rowNumber);
					if (row) row.set('Статус', newStatus);
				}
				logStatusChange('Автоподача ПС', e.tx, before, newStatus);
			}
		} catch (error) { console.error(`[Sheets] Пакетне оновлення не підтверджено: ${error.message}`); }
	}
	return updated;
}

async function markTransactionSubmitted(doc, tx, newStatus = 'in progress') {
	return tx ? (await markTransactionsSubmitted(doc, [tx], newStatus)).has(tx) : false;
}

// Довідник кешується до перезапуску, тому перед зміною старого рядка
// перевіряємо його назву та ID і записуємо лише одну клітинку.
async function fillMerchantChatId(sheet, rowNumber, expectedName, foundId) {
	const headers = sheet.headerValues;
	const nameCol = headers.indexOf('Назва чату');
	const idCol = headers.indexOf('ID чату');
	if (nameCol < 0 || idCol < 0) throw new Error('Некоректні заголовки довідника мерчант-чатів');
	const title = quoteTitle(sheet.title);
	const nameRange = `${title}!${colLetter(nameCol)}${rowNumber}`;
	const idRange = `${title}!${colLetter(idCol)}${rowNumber}`;
	const [name, id] = await readRanges([nameRange, idRange], 'Перевірка рядка довідника перед записом ID');
	if (String(name.values?.[0]?.[0] ?? '').trim() !== expectedName) return false;
	const current = String(id.values?.[0]?.[0] ?? '').trim();
	if (current) return current === foundId;
	const result = await debug.call('Sheets', 'Заповнення лише клітинки ID мерчант-чату', () => sheetsAuth.request({ url: valuesUrl('batchUpdate'), method: 'POST', data: { valueInputOption: 'RAW', data: [{ range: idRange, values: [[foundId]] }] } }), 'Sheets: запис');
	return result.data?.totalUpdatedCells === 1;
}

module.exports = { initGoogleSheets, fetchSubmissionTransactions, markTransactionSubmitted, markTransactionsSubmitted, clearSubmissionRowsCache, clearLastRowCache, refreshSheetMetadata, fillMerchantChatId };
