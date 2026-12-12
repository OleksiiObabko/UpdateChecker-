require('dotenv').config();
const prompts = require('prompts');
const debug = require('./services/debugLog');
const state = require('./services/state');
const { updateCacheShared } = require('./services/cache');
const { initGoogleSheets, clearSubmissionRowsCache, clearLastRowCache, refreshSheetMetadata } = require('./services/googleSheets');
const { initTelegramClients } = require('./services/telegram');
const { initPsChats, prepareTelegramForSubmission, refreshPsChats, refreshTelegramDialogs } = require('./services/telegramHandler');
const { refreshMerchantChats } = require('./services/merchantChats');
const { runMerchantSubmissionCycle } = require('./services/merchantSubmission');

let targetSheets = [];
let cycleRunning = false;

// const ALL_SHEETS = ['Кити', 'Омнік', 'Лелеки', 'Фікси', 'Дракони', 'Корівки', 'Вулик'];
const ALL_SHEETS = ['Лелеки', 'Корівки', 'Вулик'];

async function promptSheetSelection() {
	const response = await prompts({
		type: 'select',
		name: 'sheet',
		message: 'Оберіть аркуш для автоподачі:',
		choices: [
			{ title: 'Усі аркуші', value: 'ALL' },
			{ title: 'Вулик', value: 'Вулик' },
			{ title: 'Лелеки', value: 'Лелеки' },
			{ title: 'Корівки', value: 'Корівки' },
			{ title: 'Кити', value: 'Кити' },
			{ title: 'Омнік', value: 'Омнік' },
			{ title: 'Фікси', value: 'Фікси' },
			{ title: 'Дракони', value: 'Дракони' },
			{ title: 'Запит від мерчантів Slack', value: 'Запит від мерчантів Slack' },
			{ title: 'Запити від TripleC', value: 'Запити від TripleC' }
		],
		initial: 0
	});

	if (!response.sheet) process.exit(0);

	targetSheets = response.sheet === 'ALL' ? ALL_SHEETS : [response.sheet];
}

async function promptSenderAccount(accounts) {
	if (accounts.length === 1) {
		console.log(`Для автоподачі в чати ПС автоматично обрано єдиний акаунт: ${accounts[0].label}`);
		return accounts[0].client;
	}

	const choices = accounts.map(acc => ({
		title: acc.label,
		value: acc.client
	}));

	const response = await prompts({
		type: 'select',
		name: 'senderClient',
		message: 'З якого акаунту здійснювати автоподачу в чати ПС?',
		choices,
		initial: 0
	});

	if (response.senderClient === undefined) process.exit(0);

	return response.senderClient;
}

async function runSubmission(mainDoc, tgClients, preferredSenderClient) {
	if (cycleRunning) return false;
	cycleRunning = true;
	debug.begin();
	try {
		debug.log('Цикл', `Крок 1: оновлення транзакцій; аркуші: ${targetSheets.join(', ')}`);
		await updateCacheShared(mainDoc, targetSheets);
		console.log(`Знайдено транзакцій зі статусом send to ps: ${state.activeTransactions.length}`);
		if (state.activeTransactions.length > 0) {
			debug.log('Цикл', 'Крок 2: підготовка Telegram');
			await prepareTelegramForSubmission(mainDoc, tgClients);
			debug.log('Цикл', 'Крок 3: пошук повідомлень, відправка, оновлення статусів');
			await runMerchantSubmissionCycle(mainDoc, tgClients, preferredSenderClient);
		} else debug.log('Цикл', 'Немає транзакцій — Telegram не опитується');
		return true;
	} catch (error) {
		console.error('Помилка оновлення кешу або автоподачі:', error.message);
		return false;
	} finally {
		clearSubmissionRowsCache();
		state.activeTransactions = [];
		cycleRunning = false;
		debug.log('Цикл', 'Крок 4: кеш рядків та активні транзакції очищено');
		debug.end();
	}
}

async function main() {
	await promptSheetSelection();

	let accounts = [];
	try {
		debug.log('Запуск', 'Підключення Telegram-акаунтів');
		accounts = await initTelegramClients();
	} catch (error) {
		console.error('Помилка ініціалізації Telegram:', error.message);
		process.exit(1);
	}

	const preferredSenderClient = await promptSenderAccount(accounts);
	const tgClients = accounts.map(a => a.client);

	debug.log('Запуск', `Підключено акаунтів: ${accounts.length}; ініціалізація Google Sheets`);
	const mainDoc = await initGoogleSheets();
	await initPsChats(mainDoc);
	console.log('Довідник ПС-чатів завантажено. Для оновлення оберіть «Оновити кеші».');

	const sheetsLogName = targetSheets.length > 1 ? 'Усі аркуші' : targetSheets[0];
	console.log(`\nЗапуск автоподачі для: ${sheetsLogName}`);

	await runManualMode(mainDoc, tgClients, preferredSenderClient);
}

// Кожна дія оновлює лише обраний компонент. Автоподача не запускається.
async function refreshCachesMenu(mainDoc, tgClients, shouldExit) {
    const actions = [
        {
            title: 'Оновити метадані Google Sheets', value: 'metadata',
            run: () => refreshSheetMetadata(mainDoc)
        },
        {
            title: 'Скинути позиції останніх рядків', value: 'lastRows',
            run: () => {
                clearLastRowCache();
                console.log('Позиції скинуто. Наступна автоподача виконає повний пошук з кінця аркушів.');
            }
        },
        {
            title: 'Перезавантажити довідник ПС-чатів', value: 'psChats',
            run: () => refreshPsChats(mainDoc)
        },
        {
            title: 'Перезавантажити довідник мерчант-чатів', value: 'merchantChats',
            run: () => refreshMerchantChats(mainDoc)
        },
        {
            title: 'Перезавантажити Telegram-діалоги', value: 'telegramDialogs',
            run: async () => {
                const failed = await refreshTelegramDialogs(tgClients);
                if (failed) throw new Error(`Не оновлено акаунтів: ${failed}`);
            }
        }
    ];
    // Однакова обробка для окремого кешу та послідовного оновлення всіх.
    async function executeAction(action) {
        debug.log('Кеші', `Початок: ${action.title}`);
        try {
            await action.run();
            debug.log('Кеші', `Завершено: ${action.title}`);
            console.log(`Готово: ${action.title}.`);
            return true;
        } catch (error) {
            console.error(`[Кеші] ${action.title}: ${error.message}`);
            return false;
        }
    }
    const allIndex = actions.length;
    let initial = 0;
    while (!shouldExit()) {
        debug.log('Кеші', 'Очікування вибору компонента; запитів до API немає');
        const response = await prompts({
            type: 'select', name: 'cacheAction', message: 'Оберіть кеш для оновлення:',
            choices: [
                ...actions.map(({ title, value }) => ({ title, value })),
                { title: 'Оновити усі кеші', value: 'all' },
                { title: 'Назад', value: 'back' }
            ], initial
        });
        if (shouldExit() || !response.cacheAction || response.cacheAction === 'back') return;
        if (response.cacheAction === 'all') {
            initial = allIndex;
            let succeeded = 0;
            let failed = 0;
            debug.log('Кеші', `Оновлення усіх кешів: ${actions.length} компонентів`);
            for (const [index, action] of actions.entries()) {
                if (shouldExit()) break;
                debug.log('Кеші', `Крок ${index + 1}/${actions.length}: ${action.title}`);
                if (await executeAction(action)) succeeded++;
                else failed++;
            }
            const skipped = actions.length - succeeded - failed;
            const summary = `Оновлення усіх кешів: успішно ${succeeded}/${actions.length}; помилок ${failed}; пропущено ${skipped}.`;
            debug.log('Кеші', summary);
            if (failed || skipped) console.error(summary);
            else console.log(summary);
            continue;
        }
        const actionIndex = actions.findIndex(item => item.value === response.cacheAction);
        if (actionIndex === -1) return;
        initial = actionIndex;
        await executeAction(actions[actionIndex]);
    }
}

// Меню відкривається лише після завершення циклу; паралельні цикли неможливі.
async function runManualMode(mainDoc, tgClients, preferredSenderClient) {
    let exitRequested = false;
    const onSignal = () => {
        exitRequested = true;
        if (cycleRunning) console.log('Вихід після завершення поточного циклу.');
    };
    process.on('SIGINT', onSignal);
    try {
        console.log('Виконуємо першу перевірку автоподачі...');
        let action = 'run';
        while (!exitRequested) {
            if (action === 'run') {
                const ok = await runSubmission(mainDoc, tgClients, preferredSenderClient);
                console.log(ok ? 'Цикл завершено. Перевірте підсумкові логи.' : 'Цикл перервано через помилку.');
            } else if (action === 'refresh') {
                try { await refreshCachesMenu(mainDoc, tgClients, () => exitRequested); }
                catch (error) { console.error('Помилка оновлення кешів:', error.message); }
            }
            if (exitRequested) break;
            if (!process.stdin.isTTY) {
                console.log('Інтерактивний термінал недоступний. Завершення після першого циклу.');
                break;
            }
            debug.log('Меню', 'Очікування вибору; запитів до Sheets немає');
            const response = await prompts({
                type: 'select', name: 'action', message: 'Оберіть дію:',
                choices: [
                    { title: 'Запустити автоподачу', value: 'run' },
                    { title: 'Оновити кеші', value: 'refresh' },
                    { title: 'Завершити роботу', value: 'exit' }
                ], initial: 0
            }, { onCancel: () => { exitRequested = true; } });
            if (exitRequested || !['run', 'refresh'].includes(response.action)) break;
            action = response.action;
            debug.log('Меню', action === 'run' ? 'Обрано новий цикл автоподачі' : 'Обрано оновлення кешів');
        }
    } finally {
        process.removeListener('SIGINT', onSignal);
        debug.log('Вихід', 'Відключення Telegram-акаунтів');
        const results = await Promise.allSettled(tgClients.map(client => debug.call('Telegram', 'disconnect()', () => client.disconnect())));
        const failures = results.filter(r => r.status === 'rejected').length;
        if (failures) console.error(`Не вдалося відключити акаунтів: ${failures}`);
        console.log('Роботу програми завершено.');
    }
}

main().catch(error => {
	console.error('Критична помилка:', error.message);
	process.exit(1);
});
