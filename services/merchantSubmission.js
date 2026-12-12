const state = require('./state');
const debug = require('./debugLog');
const { getMerchantChatId } = require('./merchantChats');
const { psChatMap, pickClientsForChat } = require('./telegramHandler');
const { markTransactionsSubmitted } = require('./googleSheets');

// Кеш лише в межах одного циклу, окремо для кожного акаунта й чату.
// Невдалі запити не кешуються, щоб наступна транзакція могла повторити спробу.
function getMessagesCached(cycleCache, client, chatId, options) {
	let clientCache = cycleCache.get(client);
	if (!clientCache) {
		clientCache = new Map();
		cycleCache.set(client, clientCache);
	}
	const key = JSON.stringify([chatId.toString(), options]);
	const kind = options.search !== undefined ? 'пошук за ID' : options.maxId !== undefined ? 'медіаальбом' : 'останні повідомлення';
	if (clientCache.has(key)) { debug.count('Telegram: кеш HIT'); debug.log('Telegram', `${kind}: кеш HIT`); return clientCache.get(key); }
	debug.count('Telegram: кеш MISS');
	debug.log('Telegram', `${kind}: кеш MISS`);

	const promise = debug.call('Telegram', `getMessages: ${kind}, limit=${options.limit}`, () => client.getMessages(chatId, options), 'Telegram: getMessages').then(messages => {
		debug.log('Telegram', `Отримано повідомлень: ${messages.length}`);
		return messages;
	});
	clientCache.set(key, promise);
	promise.catch(() => {
		if (clientCache.get(key) === promise) clientCache.delete(key);
	});
	return promise;
}

async function findMerchantMessage(clients, chatId, merchantId, cycleCache) {
	const searchTerm = merchantId.toString().trim();
	const cutoffTs = Math.floor(Date.now() / 1000) - 14 * 24 * 60 * 60;
	const candidateClients = pickClientsForChat(clients, chatId);

	debug.log('Telegram', `Пошук повідомлення: доступних кандидатів-акаунтів ${candidateClients.length}, вік до 14 днів`);
	for (const client of candidateClients) {
		debug.log('Telegram', `Перевірка акаунта ${clients.indexOf(client)+1}`);
		try {
			const recent = await getMessagesCached(cycleCache, client, chatId, { limit: 50 });
			let match = recent.find(m => m.message && m.message.includes(searchTerm) && m.date >= cutoffTs);

			if (!match) {
				debug.log('Telegram', 'Збігу серед останніх повідомлень немає; пошук за ID');
				const searchResults = await getMessagesCached(cycleCache, client, chatId, { search: searchTerm, limit: 10 });
				match = searchResults.find(m => m.date >= cutoffTs);
			}

			if (match) {
				const mediaGroup = [];
				if (match.groupedId) {
					const groupResults = await getMessagesCached(cycleCache, client, chatId, {
						limit: 20,
						maxId: match.id + 10,
						minId: match.id - 10
					});
					const albumMsgs = groupResults.filter(m => m.groupedId && m.groupedId.toString() === match.groupedId.toString());
					for (const m of albumMsgs) {
						if (m.media) mediaGroup.push(m.media);
					}
				} else if (match.media) {
					mediaGroup.push(match.media);
				}

				debug.log('Telegram', `Повідомлення знайдено; вкладень ${mediaGroup.length}`);
				return { message: match, media: mediaGroup, sourceClient: client };
			}
			debug.log('Telegram', 'На цьому акаунті збігу немає');
		} catch (err) {
			console.error(`[MerchantSubmission] Помилка пошуку повідомлення для ${merchantId} у чаті ${chatId}: ${err.message}`);
		}
	}
	return null;
}

function groupRelatedRows(messageText, baseTx) {
	const targetPs = (baseTx.psName || '').toString().trim().toLowerCase();

	return state.activeTransactions.filter(tx => {
		const isSendToPs = (tx.status || '').toString().trim().toLowerCase() === 'send to ps';
		const isSamePs = (tx.psName || '').toString().trim().toLowerCase() === targetPs;

		const merchantId = tx.merchantId && tx.merchantId.toString().trim() !== '' ? tx.merchantId.toString().trim() : '';
		const ufId = tx.ufId && tx.ufId.toString().trim() !== '' ? tx.ufId.toString().trim() : '';

		const isInMessage = (merchantId !== '' && messageText.includes(merchantId)) || (ufId !== '' && messageText.includes(ufId));
		return isSendToPs && isSamePs && isInMessage;
	});
}

async function submitToPs(downloadClient, sendClient, psChatId, captionText, mediaGroup) {
	try {
		let sentResult;
		if (mediaGroup && mediaGroup.length > 0) {
			const downloadedFiles = [];

			for (let i = 0; i < mediaGroup.length; i++) {
				try {
					const media = mediaGroup[i];
					const buffer = await debug.call('Telegram', `Завантаження вкладення ${i+1}/${mediaGroup.length}`, () => downloadClient.downloadMedia(media), 'Telegram: downloadMedia');
					if (buffer) {
						let fileName = `receipt_${Date.now()}_${i}.jpg`;

						if (media.document) {
							let originalName = null;
							if (media.document.attributes) {
								const nameAttr = media.document.attributes.find(a => a.className === 'DocumentAttributeFilename');
								if (nameAttr && nameAttr.fileName) {
									originalName = nameAttr.fileName;
								}
							}

							if (originalName) {
								fileName = originalName;
							} else if (media.document.mimeType === 'application/pdf') {
								fileName = `document_${Date.now()}_${i}.pdf`;
							} else {
								const ext = media.document.mimeType ? media.document.mimeType.split('/')[1] : 'file';
								fileName = `document_${Date.now()}_${i}.${ext}`;
							}
						}

						buffer.name = fileName;
						downloadedFiles.push(buffer);
						debug.log('Telegram', `Вкладення ${i+1}: ${buffer.length ?? '?'} байт`);
					} else {
						console.error(`[MerchantSubmission] downloadMedia повернув порожній буфер для медіа #${i} (чат ПС: ${psChatId})`);
					}
				} catch (dlErr) {
					console.error(`[MerchantSubmission] Помилка завантаження медіа #${i} (чат ПС: ${psChatId}): ${dlErr.message}`);
				}
			}

			if (downloadedFiles.length === 0) {
				console.error(`[MerchantSubmission] Жодне медіа не вдалось завантажити для відправки в чат ПС ${psChatId}. Відправку скасовано.`);
				return false;
			}

			debug.log('Telegram', `Готово вкладень ${downloadedFiles.length}/${mediaGroup.length}`);
			sentResult = await debug.call('Telegram', 'sendFile()', () => sendClient.sendFile(psChatId, {
				file: downloadedFiles,
				caption: captionText,
				forceDocument: true
			}), 'Telegram: sendFile');
		} else {
			sentResult = await debug.call('Telegram', 'sendMessage()', () => sendClient.sendMessage(psChatId, { message: captionText }), 'Telegram: sendMessage');
		}

		const isSuccess = Array.isArray(sentResult) ? sentResult.length > 0 && sentResult[0].id : sentResult && sentResult.id;
		if (!isSuccess) throw new Error('Telegram API return ID error.');

		return true;
	} catch (error) {
		console.error(`[MerchantSubmission] Помилка відправки в ПС чат ${psChatId}: ${error.message}`);
		return false;
	}
}

async function runMerchantSubmissionCycle(mainDoc, clients, preferredSenderClient = null) {
	const candidates = state.activeTransactions.filter(tx =>
		(tx.status || '').toString().trim().toLowerCase() === 'send to ps' &&
		(tx.chatName || '').trim() !== '' &&
		((tx.merchantId && tx.merchantId.toString().trim() !== '') || (tx.ufId && tx.ufId.toString().trim() !== ''))
	);

	debug.log('Автоподача', `Кандидатів з чатом та ID: ${candidates.length}/${state.activeTransactions.length}`);
	if (candidates.length === 0) return;

	const processedSearchTerms = new Set();
	const cycleCache = new Map();

	let sentGroups = 0, sentRows = 0, statusOk = 0, statusFailed = 0, skipped = 0, failed = 0;
	try {
	for (const [index, baseTx] of candidates.entries()) {
		debug.log('Автоподача', `Кандидат ${index+1}/${candidates.length}; аркуш «${baseTx.sheetName}»`);
		const searchTerm = (baseTx.merchantId && baseTx.merchantId.toString().trim() !== '')
			? baseTx.merchantId.toString().trim()
			: baseTx.ufId.toString().trim();

		if (processedSearchTerms.has(searchTerm)) { skipped++; debug.log('Автоподача', 'ID вже включено до групи — пропуск'); continue; }

		try {
			const merchantChatId = await getMerchantChatId(mainDoc, clients, baseTx.chatName);
			if (!merchantChatId) { skipped++; debug.log('Автоподача', 'Мерчант-чат не знайдено — пропуск'); continue; }

			const foundData = await findMerchantMessage(clients, merchantChatId, searchTerm, cycleCache);
			if (!foundData) { skipped++; debug.log('Автоподача', 'Повідомлення не знайдено — пропуск'); continue; }

			const group = groupRelatedRows(foundData.message.message || '', baseTx);
			const validGroup = [];
			const psIds = [];

			for (const tx of group) {
				if (tx.transactionId && tx.transactionId.toString().trim() !== '') {
					validGroup.push(tx);
					const txSearchTerm = (tx.merchantId && tx.merchantId.toString().trim() !== '')
						? tx.merchantId.toString().trim()
						: tx.ufId.toString().trim();
					processedSearchTerms.add(txSearchTerm);
				}
			}

			debug.log('Автоподача', `У групі транзакцій: ${validGroup.length}`);
			if (validGroup.length === 0) { skipped++; debug.log('Автоподача', 'Група порожня — пропуск'); continue; }

			const psName = (baseTx.psName || '').toString().trim().toLowerCase();
			const psChatIds = psChatMap.get(psName);
			if (!psChatIds || psChatIds.length === 0) { skipped++; debug.log('Автоподача', 'ПС-чат відсутній у довіднику — пропуск'); continue; }

			const targetPsChatId = psChatIds[0];
			const submissionClient = preferredSenderClient || pickClientsForChat(clients, targetPsChatId)[0];
			const downloadClient = foundData.sourceClient;

			for (const tx of validGroup) {
				let idText = tx.transactionId.toString().trim();
				if (tx.requestType && tx.requestType.toLowerCase() === 'арн-код') idText += '\nUTR';
				psIds.push(idText);
			}

			const captionText = psIds.join('\n');
			debug.log('Автоподача', `Відправка групи: ${validGroup.length} транзакцій; акаунт ${clients.indexOf(submissionClient)+1}; варіантів ПС-чату ${psChatIds.length}`);
			const success = await submitToPs(downloadClient, submissionClient, targetPsChatId, captionText, foundData.media);

			if (success) {
				sentGroups++; sentRows += validGroup.length;
				debug.log('Автоподача', 'Telegram підтвердив відправку; оновлення статусів');
				const updated = await markTransactionsSubmitted(mainDoc, validGroup, 'in progress');
				statusOk += updated.size;
				statusFailed += validGroup.length - updated.size;
				if (updated.size !== validGroup.length) console.error(`[Автоподача] Відправлено в Telegram, але ${validGroup.length - updated.size} статусів не підтверджено. Ризик повторної відправки!`);
			} else { failed++; debug.log('Автоподача', 'Відправку не підтверджено; статуси не змінюються'); }
		} catch (error) {
			failed++;
			if (error.message && error.message.includes('Мерчант-чати')) {
				console.error(`[MerchantSubmission] Відсутній аркуш: ${error.message}`);
				return;
			}
			console.error(`[MerchantSubmission] Неочікувана помилка обробки транзакції ${baseTx.transactionId}: ${error.message}`);
		}
	}
	} finally {
		debug.log('Автоподача', `Підсумок: груп відправлено ${sentGroups}; транзакцій у відправлених групах ${sentRows}; статусів оновлено ${statusOk}; не оновлено ${statusFailed}; пропущено кандидатів ${skipped}; помилок обробки/відправки ${failed}`);
		cycleCache.clear();
		debug.log('Telegram', 'Кеш повідомлень циклу очищено');
	}
}

module.exports = { runMerchantSubmissionCycle };
