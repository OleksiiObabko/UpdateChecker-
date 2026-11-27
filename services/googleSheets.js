const { GoogleSpreadsheet } = require('google-spreadsheet');
const { JWT } = require('google-auth-library');
const credentials = require('../credentials.json');
const state = require('./state');

const SHEET_ID = process.env.SHEET_ID;

const rowsCache = new Map();
const CACHE_TTL_MS = 60000;

// Скільки останніх рядків (рахуючи від нижньої непорожньої) читаємо з кожного аркуша
const parsedRowsLimit = Number(process.env.SHEET_ROWS_LIMIT);
const RECENT_ROWS_LIMIT = Number.isFinite(parsedRowsLimit) && parsedRowsLimit > 0 ? Math.floor(parsedRowsLimit) : 100;

const ACTIVE_STATUSES = new Set(['', 'in progress', 'update', 'send to ps']);
const ACTIVE_EXPECT_FROM = new Set(['', 'пс']);

function norm(v) {
	return v === null || v === undefined ? '' : v.toString().trim().toLowerCase();
}

function isRowActive(row) {
	return ACTIVE_STATUSES.has(norm(row.get('Статус'))) &&
		ACTIVE_EXPECT_FROM.has(norm(row.get('Від кого очікуємо відповідь')));
}

function findActiveRowById(sheet, rows, transactionId) {
	const targetId = transactionId.toString().trim();
	return rows.findLast(r => {
		const bankId = r.get('status.bankTransactionId');
		const ourId = r.get(sheet.headerValues[3]);
		const cpay = r.get('Cpay');

		const matches = (bankId && bankId.toString().trim() === targetId) ||
			(ourId && ourId.toString().trim() === targetId) ||
			(cpay && cpay.toString().trim() === targetId);

		return matches && isRowActive(r);
	});
}

async function withRetry(fn, label, attempts = 4) {
	for (let i = 1; i <= attempts; i++) {
		try {
			return await fn();
		} catch (error) {
			if (i === attempts) throw error;
			const isRateLimit = error.response && error.response.status === 429;
			const delay = isRateLimit ? 5000 * i : 2000 * i;
			console.error(`[Sheets] ${label}: спроба ${i}/${attempts} не вдалась (${error.message}). Повтор через ${delay / 1000}с...`);
			await new Promise(resolve => setTimeout(resolve, delay));
		}
	}
}

function colLetter(index) {
	let n = index + 1;
	let s = '';
	while (n > 0) {
		const r = (n - 1) % 26;
		s = String.fromCharCode(65 + r) + s;
		n = Math.floor((n - 1) / 26);
	}
	return s;
}

// Рахує, скільки рядків даних (після заголовка) доходить до нижньої непорожньої клітинки
// у ключових колонках (ID транзакцій / мерчанта). Читаються лише вузькі колонки.
async function countDataRows(sheet) {
	const headerRow = sheet.headerRowIndex || 1;
	const keyHeaders = ['status.bankTransactionId', 'Cpay', 'ID мерчанта'];

	const columnIndexes = new Set([3]); // колонка "наш ID" (headerValues[3])
	for (const name of keyHeaders) {
		const idx = sheet.headerValues.indexOf(name);
		if (idx !== -1) columnIndexes.add(idx);
	}

	const results = await Promise.all([...columnIndexes].map(idx => {
		const letter = colLetter(idx);
		return sheet.getCellsInRange(`${letter}${headerRow + 1}:${letter}`);
	}));

	let maxRows = 0;
	for (const values of results) {
		if (!Array.isArray(values)) continue;
		let last = values.length;
		while (last > 0) {
			const cell = values[last - 1] && values[last - 1][0];
			if (cell !== undefined && cell !== null && cell.toString().trim() !== '') break;
			last--;
		}
		if (last > maxRows) maxRows = last;
	}
	return maxRows;
}

async function fetchRecentRows(sheet) {
	const total = await countDataRows(sheet);
	if (total === 0) return [];

	const limit = Math.min(RECENT_ROWS_LIMIT, total);
	const offset = total - limit;
	return sheet.getRows({ offset, limit });
}

async function getSheetRowsCached(sheet) {
	try {
		sheet.headerValues;
	} catch {
		await withRetry(() => sheet.loadHeaderRow(), `заголовки "${sheet.title}"`);
	}

	const now = Date.now();
	const cached = rowsCache.get(sheet.sheetId);

	if (cached && now - cached.timestamp < CACHE_TTL_MS) {
		return cached.promise;
	}

	const promise = withRetry(() => fetchRecentRows(sheet), `рядки "${sheet.title}"`);

	promise.catch(() => {
		const current = rowsCache.get(sheet.sheetId);
		if (current && current.promise === promise) {
			rowsCache.delete(sheet.sheetId);
		}
	});

	rowsCache.set(sheet.sheetId, { promise, timestamp: now });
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
	const doc = new GoogleSpreadsheet(SHEET_ID, createServiceAccountAuth());
	await withRetry(() => doc.loadInfo(), 'loadInfo');
	return doc;
}

async function fetchActiveTransactions(doc, targetSheets) {
	const activeTransactions = [];
	const slackPsList = process.env.SLACK_PS ? process.env.SLACK_PS.split(',').map(s => s.trim().toLowerCase()) : [];
	const slackTicketPsList = process.env.SLACK_TICKET_PS ? process.env.SLACK_TICKET_PS.split(',').map(s => s.trim().toLowerCase()) : [];
	const allSlackPs = [...slackPsList, ...slackTicketPsList];

	for (const sheetName of targetSheets) {
		const sheet = doc.sheetsByTitle[sheetName.trim()];
		if (!sheet) continue;

		const rows = await getSheetRowsCached(sheet);
		for (const row of rows) {
			const expectFromRaw = row.get('Від кого очікуємо відповідь');
			const statusRaw = row.get('Статус');
			const bankTransactionIdRaw = row.get('status.bankTransactionId');
			const cpayRaw = row.get('Cpay');
			const psNameRaw = row.get('ПС');
			const ourIdRaw = row.get(sheet.headerValues[3]);
			const currencyRaw = row.get('Валюта') || row.get(sheet.headerValues[2]);
			const merchantIdRaw = row.get('ID мерчанта');
			const chatNameRaw = row.get('Чат');
			const requestTypeRaw = row.get('Тип запиту');
			const methodRaw = row.get('Метод');

			const expectFrom = expectFromRaw ? expectFromRaw.toString().trim().toLowerCase() : '';
			const status = statusRaw ? statusRaw.toString().trim().toLowerCase() : '';
			const psName = psNameRaw ? psNameRaw.toString().trim().toLowerCase() : '';
			const currency = currencyRaw ? currencyRaw.toString().trim().toUpperCase() : null;
			const requestType = requestTypeRaw ? requestTypeRaw.toString().trim() : '';
			const method = methodRaw ? methodRaw.toString().trim() : '';

			const bankTxId = bankTransactionIdRaw ? bankTransactionIdRaw.toString().trim() : '';
			const cpayId = cpayRaw ? cpayRaw.toString().trim() : '';
			const ourId = ourIdRaw ? ourIdRaw.toString().trim() : '';

			const isStatusValid = ACTIVE_STATUSES.has(status);
			const isExpectFromValid = ACTIVE_EXPECT_FROM.has(expectFrom);

			if (isExpectFromValid && isStatusValid) {
				const isSlackPs = allSlackPs.includes(psName);
				let trackingId = '';

				if (isSlackPs && ourId !== '') {
					trackingId = ourId;
				} else if (bankTxId !== '') {
					trackingId = bankTxId;
				} else if (cpayId !== '') {
					trackingId = cpayId;
				}

				if (trackingId !== '') {
					activeTransactions.push({
						transactionId: trackingId,
						ufId: ourId,
						bankTransactionId: bankTxId,
						cpay: cpayId,
						psName: psNameRaw,
						sheetName: sheetName.trim(),
						status: status,
						currency,
						merchantId: merchantIdRaw ? merchantIdRaw.toString().trim() : '',
						chatName: chatNameRaw ? chatNameRaw.toString().trim() : '',
						requestType: requestType,
						method: method
					});
				}
			}
		}
	}

	return activeTransactions;
}

async function updateTransactionStatus(doc, sheetName, transactionId, newStatus) {
	const sheet = doc.sheetsByTitle[sheetName];
	if (!sheet) return false;

	const rows = await getSheetRowsCached(sheet);

	const row = findActiveRowById(sheet, rows, transactionId);
	if (!row) return false;

	const colIndex = sheet.headerValues.indexOf('Статус');
	const rowIndex = row.rowNumber - 1;

	if (colIndex !== -1) {
		await sheet.loadCells({
			startRowIndex: rowIndex, endRowIndex: rowIndex + 1,
			startColumnIndex: colIndex, endColumnIndex: colIndex + 1
		});

		const statusCell = sheet.getCell(rowIndex, colIndex);

		if (!ACTIVE_STATUSES.has(norm(statusCell.value))) return false;

		statusCell.value = newStatus;

		await sheet.saveUpdatedCells();
		row.set('Статус', newStatus);
	} else {
		row.set('Статус', newStatus);
		await row.save();
	}

	return true;
}

async function findTransactionAnySheet(doc, targetSheets, transactionId) {
	const targetId = transactionId.toString().trim();

	for (const sheetName of targetSheets) {
		const sheet = doc.sheetsByTitle[sheetName.trim()];
		if (!sheet) continue;

		const rows = await getSheetRowsCached(sheet);
		const row = findActiveRowById(sheet, rows, targetId);

		if (row) return { sheetName: sheetName.trim(), row };
	}
	return null;
}

module.exports = {
	initGoogleSheets,
	fetchActiveTransactions,
	updateTransactionStatus,
	findTransactionAnySheet
};