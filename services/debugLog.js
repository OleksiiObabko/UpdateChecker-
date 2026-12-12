const { performance } = require('node:perf_hooks');
const enabled = !/^(0|false|off)$/i.test(process.env.DEBUG_LOGS || '0');
let cycle = 0;
let active = false;
let started = 0;
let counters = {};
function log(scope, message) {
    if (!enabled) return;
    const time = new Date().toLocaleTimeString('uk-UA', { hour12: false });
    const phase = active ? `Цикл ${cycle}` : 'Поза циклом';
    console.log(`[${time}] [DEBUG] [${phase}] [${scope}] ${message}`);
}
function count(name) { if (active) counters[name] = (counters[name] || 0) + 1; }
async function call(scope, label, fn, metric) {
    const start = performance.now();
    if (metric) count(metric);
    log(scope, `→ ${label}`);
    try {
        const result = await fn();
        log(scope, `✓ ${label} (${Math.round(performance.now() - start)} мс)`);
        return result;
    } catch (error) {
        log(scope, `✗ ${label} (${Math.round(performance.now() - start)} мс; код: ${error?.response?.status || error?.code || 'невідомий'})`);
        throw error;
    }
}
function begin() { cycle++; active = true; started = performance.now(); counters = {}; log('Цикл', 'Початок'); }
function end() {
    log('Цикл', `Тривалість: ${((performance.now()-started)/1000).toFixed(2)} с`);
    log('Цикл', 'Лічильники викликів методів (не точна кількість HTTP/MTProto запитів): ' + (Object.entries(counters).map(([k,v]) => `${k}=${v}`).join('; ') || 'немає'));
    active = false;
}
module.exports = { log, call, count, begin, end };
