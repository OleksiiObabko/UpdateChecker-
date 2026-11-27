require('dotenv').config();
const prompts = require('prompts');
const state = require('./services/state');
const { updateCacheShared } = require('./services/cache');
const { initGoogleSheets } = require('./services/googleSheets');
const { initTelegramClients } = require('./services/telegram');
const { prepareTelegramForSubmission } = require('./services/telegramHandler');
const { runMerchantSubmissionCycle } = require('./services/merchantSubmission');

const CACHE_INTERVAL_SEC = 300;

let targetSheets = [];
let cacheCountdown = CACHE_INTERVAL_SEC;
let cycleRunning = false;

const originalLog = console.log;
console.log = function (...args) {
	process.stdout.write('\x1b[2K\r');
	originalLog.apply(console, args);
};

const originalError = console.error;
console.error = function (...args) {
	process.stdout.write('\x1b[2K\r');
	originalError.apply(console, args);
};

// const ALL_SHEETS = ['Кити', 'Омнік', 'Лелеки', 'Фікси', 'Дракони', 'Корівки', 'Вулик'];
const ALL_SHEETS = ['Лелеки', 'Кити'];

async function promptSheetSelection() {
	const response = await prompts({
		type: 'select',
		name: 'sheet',
		message: 'Оберіть аркуш для автоподачі:',
		choices: [
			{ title: 'Усі аркуші', value: 'ALL' },
			{ title: 'Кити', value: 'Кити' },
			{ title: 'Омнік', value: 'Омнік' },
			{ title: 'Лелеки', value: 'Лелеки' },
			{ title: 'Фікси', value: 'Фікси' },
			{ title: 'Дракони', value: 'Дракони' },
			{ title: 'Корівки', value: 'Корівки' },
			{ title: 'Вулик', value: 'Вулик' },
			{ title: 'Запит від мерчантів Slack', value: 'Запит від мерчантів Slack' },
			{ title: 'Запити від TripleC', value: 'Запити від TripleC' }
		],
		initial: 0
	});

	if (!response.sheet) process.exit(0);

	targetSheets = response.sheet === 'ALL' ? ALL_SHEETS : [response.sheet];
}

async function runSubmission(mainDoc, tgClients) {
	if (cycleRunning) return; // не запускаємо новий цикл, поки попередній ще йде
	cycleRunning = true;
	try {
		await updateCacheShared(mainDoc, targetSheets);
		if (state.activeTransactions.length > 0) {
			await prepareTelegramForSubmission(mainDoc, tgClients);
			await runMerchantSubmissionCycle(mainDoc, tgClients);
		}
	} catch (error) {
		console.error('Помилка оновлення кешу або автоподачі:', error.message);
	} finally {
		cycleRunning = false;
	}
}

async function main() {
	await promptSheetSelection();

	state.targetSheets = targetSheets;

	const mainDoc = await initGoogleSheets();

	const sheetsLogName = targetSheets.length > 1 ? 'Усі аркуші' : targetSheets[0];
	console.log(`\nЗапуск автоподачі для: ${sheetsLogName}`);

	let tgClients = [];
	try {
		const { clients } = await initTelegramClients();
		tgClients = clients;
	} catch (error) {
		console.error('Помилка ініціалізації Telegram:', error);
		process.exit(1); // без Telegram автоподача неможлива
	}

	console.log('Виконуємо першу перевірку автоподачі...');
	await runSubmission(mainDoc, tgClients);
	console.log('Першу перевірку автоподачі завершено.');

	setInterval(async () => {
		cacheCountdown--;

		if (cacheCountdown <= 0) {
			cacheCountdown = CACHE_INTERVAL_SEC;
			await runSubmission(mainDoc, tgClients);
		}

		const m = Math.floor(cacheCountdown / 60).toString().padStart(2, '0');
		const s = (cacheCountdown % 60).toString().padStart(2, '0');
		process.stdout.write(`\x1b[2K\rНаступна автоподача: ${m}:${s}`);
	}, 1000);
}

main();