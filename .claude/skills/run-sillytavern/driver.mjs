#!/usr/bin/env node
// Drives a throwaway SillyTavern: isolated server + mock LLM + headless browser.
// Reads one command per line from stdin (or a file argument), runs them in
// order, tears everything down on EOF. Run `help` for the command list.
//
//   node .claude/skills/run-sillytavern/driver.mjs [--fresh] [--headed] [--port N] [--dir PATH]
//        [--startup-timeout SEC] [--ready-timeout SEC] [script-file]
//
// Never touches ./data or ./config.yaml: all state lives in --dir.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const SAMPLES = path.join(ROOT, 'public/scripts/extensions/world-forge/samples');
const WORLD = 'Driver World';
const MARKER = '.st-driver';

const { values: opts, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        fresh: { type: 'boolean', default: false },
        headed: { type: 'boolean', default: false },
        port: { type: 'string', default: '8123' },
        dir: { type: 'string', default: path.join(os.tmpdir(), 'st-driver') },
        'startup-timeout': { type: 'string', default: '180' },
        'ready-timeout': { type: 'string', default: '120' },
    },
});
/** A flag given in seconds, as milliseconds. */
function timeoutMs(name) {
    const sec = Number(opts[name]);
    if (!(sec > 0)) {
        console.error(`--${name} needs a positive number of seconds, got "${opts[name]}"`);
        process.exit(1);
    }
    return sec * 1000;
}

const STARTUP_TIMEOUT = timeoutMs('startup-timeout'); // server answers (cold webpack build)
const READY_TIMEOUT = timeoutMs('ready-timeout'); // page reaches APP_READY
const PORT = Number(opts.port);
const MOCK_PORT = PORT + 1;
const DIR = path.resolve(opts.dir);
const SHOTS = path.join(DIR, 'shots');
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK_URL = `http://127.0.0.1:${MOCK_PORT}/v1`;

const say = (...a) => console.log(...a);
const wait = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------ mock LLM -------------------------------- */

// Main generations and side-LLM calls (scene scan, key moments, WI filter, memory) get
// separate queues: a background auto-scan would otherwise eat a queued chat reply.
// Side calls are recognisable as a single user message, except npc-memory without a
// summary profile: that goes through generateRaw() as [system, user], and is known by
// the system prompt in npc-memory/summarize.js (requestLLM).
const requests = { main: [], side: [] };
const replies = { main: [], side: [] };
const MEMORY_SYSTEM = /^You write terse, factual memory notes\b/;
const kindOf = ({ messages: m = [] }) => {
    const single = m.length === 1 && m[0].role === 'user';
    const memory = m.length === 2 && m[0].role === 'system' && MEMORY_SYSTEM.test(m[0].content);
    return single || memory ? 'side' : 'main';
};
const SIDE_DEFAULT = '{}';
const DEFAULT_REPLY = 'Mock reply: the fire crackles and nobody says anything for a while.';

const mock = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const json = body => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    if (req.url.endsWith('/models')) return json({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] });
    if (!req.url.endsWith('/chat/completions')) return void res.writeHead(404).end();
    const body = JSON.parse(raw);
    const kind = kindOf(body);
    requests[kind].push(body);
    const content = replies[kind].shift() ?? (kind === 'side' ? SIDE_DEFAULT : DEFAULT_REPLY);
    if (!body.stream) {
        return json({ id: 'mock', object: 'chat.completion', model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content }, null], [{}, 'stop']]) {
        res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
});

/* ------------------------------ lifecycle ------------------------------- */

let server, browser, browserChannel, page;
const consoleLog = [];

function assertPortFree(port) {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', () => reject(new Error(`port ${port} is in use; pass --port N (N+1 is used too)`)));
        s.listen(port, '127.0.0.1', () => s.close(resolve));
    });
}

function prepareDir() {
    const marker = path.join(DIR, MARKER);
    if (fs.existsSync(DIR) && fs.readdirSync(DIR).length && !fs.existsSync(marker)) {
        throw new Error(`${DIR} is not empty and was not made by this driver; pick another --dir`);
    }
    if (opts.fresh) fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(marker, '');
}

async function startServer() {
    const logFile = path.join(DIR, 'server.log');
    const fd = fs.openSync(logFile, 'w');
    server = spawn(process.execPath, [
        'server.js', '--port', String(PORT), '--listen', 'false', '--browserLaunchEnabled', 'false',
        '--configPath', path.join(DIR, 'config.yaml'), '--dataRoot', path.join(DIR, 'data'),
    ], { cwd: ROOT, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    const deadline = Date.now() + STARTUP_TIMEOUT;
    while (Date.now() < deadline) {
        if (server.exitCode !== null) break;
        if (await fetch(BASE).then(r => r.ok, () => false)) return;
        await wait(200);
    }
    throw new Error(`server did not come up (--startup-timeout ${opts['startup-timeout']}s); tail of ${logFile}:\n${fs.readFileSync(logFile, 'utf8').slice(-2000)}`);
}

async function launchBrowser() {
    // Playwright is a dependency of tests/, not of the root package.
    const { chromium } = createRequire(path.join(ROOT, 'tests/package.json'))('@playwright/test');
    const errors = [];
    // Bundled Chromium if installed, else whatever Chrome/Edge the machine has.
    for (const channel of [undefined, 'chrome', 'msedge']) {
        try {
            browser = await chromium.launch({ channel, headless: !opts.headed });
            browserChannel = channel;
            say(`browser: ${channel ?? 'chromium'} ${browser.version()}`);
            break;
        } catch (e) { errors.push(`${channel ?? 'chromium'}: ${e.message.split('\n')[0]}`); }
    }
    if (!browser) throw new Error(`no browser could be launched:\n${errors.join('\n')}`);
    page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(15_000);
    page.on('console', m => consoleLog.push({ type: m.type(), text: m.text() }));
    page.on('pageerror', e => consoleLog.push({ type: 'error', text: `UNCAUGHT ${e.stack ?? e}` }));
    await openApp();
}

async function openApp() {
    const deadline = Date.now() + READY_TIMEOUT;
    await page.goto(BASE, { timeout: READY_TIMEOUT });
    // The preloader going away is NOT readiness: on a fresh data root the persona
    // popup opens after that and blocks the rest of init. APP_READY is the signal
    // (it re-fires for late listeners), so watch for both.
    await page.waitForFunction(() => globalThis.SillyTavern?.getContext, null, { timeout: Math.max(1, deadline - Date.now()) });
    await page.evaluate(() => {
        const { eventSource, eventTypes } = SillyTavern.getContext();
        eventSource.on(eventTypes.APP_READY, () => { globalThis.__driverReady = true; });
    });
    const onboarding = page.locator('dialog[open]:has(.onboarding)');
    while (!await page.evaluate(() => globalThis.__driverReady === true)) {
        if (Date.now() > deadline) throw new Error(`app never reached APP_READY (--ready-timeout ${opts['ready-timeout']}s)`);
        if (await onboarding.isVisible()) {
            await onboarding.locator('.popup-button-ok').click();
            await onboarding.waitFor({ state: 'detached' });
        }
        await wait(100);
    }
}

async function shutdown() {
    await browser?.close().catch(() => { });
    mock.closeAllConnections?.();
    mock.close();
    if (server && server.exitCode === null) {
        const gone = new Promise(r => server.once('exit', r));
        server.kill();
        await gone;
    }
}

/* ------------------------------ commands -------------------------------- */

const slash = text => page.evaluate(async t => {
    const r = await SillyTavern.getContext().executeSlashCommandsWithOptions(t, { handleParserErrors: false, handleExecutionErrors: false });
    return r?.pipe ?? '';
}, text);

function showRequest(kind, re) {
    const last = requests[kind].at(-1);
    if (!last) throw new Error(`the mock LLM has received no ${kind} request`);
    const msgs = last.messages.map(m => `[${m.role}] ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`)
        .filter(m => !re || new RegExp(re, 'i').test(m));
    if (!msgs.length) throw new Error(`no message in the last ${kind} request matches /${re}/`);
    say(`${kind} request #${requests[kind].length}, ${last.messages.length} messages, max_tokens ${last.max_tokens}\n${msgs.join('\n---\n')}`);
}

function carrierWorld() {
    const read = f => {
        const o = JSON.parse(fs.readFileSync(path.join(SAMPLES, f), 'utf8'));
        delete o._comment;
        return JSON.stringify(o);
    };
    const manifest = {
        schema: 1,
        lorebook: { name: WORLD, kind: 'world' },
        npcs: [
            { id: 'anna_larsson', displayName: 'Anna Larsson', aliases: ['Anna', 'Anna Larsson'], facets: { combined: 3 } },
            { id: 'mr_black', displayName: 'Mr. Black', aliases: ['Mr. Black', 'Black'], facets: { combined: 4 } },
        ],
    };
    return [
        { comment: '[[NPC_MANIFEST]]', content: JSON.stringify(manifest), disable: true },
        { comment: '[[BODY_CYCLES]]', content: read('body-cycles.sample.json') },
        { comment: '[[DICE_TABLES]]', content: read('dice-tables.commune.json') },
        { comment: 'NPC — Anna Larsson', content: 'Anna Larsson: tall, dry-humoured, keeps the greenhouse.', key: ['Anna', 'Anna Larsson'] },
        { comment: 'NPC — Mr. Black', content: 'Mr. Black: says little, notices everything.', key: ['Mr. Black', 'Black'] },
    ];
}

const commands = {
    help: ['', 'list commands', () => say(Object.entries(commands).map(([k, [a, d]]) => `  ${`${k} ${a}`.padEnd(30)} ${d}`).join('\n'))],

    setup: ['[character]', 'mock LLM + sample world + fresh chat (default Seraphina)', async arg => {
        await commands.mock[2]();
        await commands.world[2]('');
        await commands.char[2](arg || 'Seraphina');
    }],
    mock: ['', 'point main API and the side-LLM profile at the mock', async () => {
        await page.evaluate(async url => {
            const set = (sel, v) => $(sel).val(v).trigger('input').trigger('change');
            set('#main_api', 'openai');
            set('#chat_completion_source', 'custom');
            set('#custom_api_url_text', url);
            set('#custom_model_id', 'mock-model');
            $('#api_button_openai').trigger('click');
            // Side-LLM calls (scene scan, key moments, WI filter) go through the
            // Connection Profile chosen under World Info -> LLM Filter.
            const ctx = SillyTavern.getContext();
            const cm = ctx.extensionSettings.connectionManager;
            if (!cm.profiles.some(p => p.id === 'driver-mock')) {
                const profile = { id: 'driver-mock', mode: 'cc', name: 'Driver mock', api: 'custom', 'api-url': url, model: 'mock-model', exclude: [] };
                cm.profiles.push(profile);
                await ctx.eventSource.emit(ctx.eventTypes.CONNECTION_PROFILE_CREATED, profile);
            }
            cm.profiles.find(p => p.id === 'driver-mock')['api-url'] = url;
            // That dropdown only rebuilds when the filter toggle fires; without the
            // option present, .val() silently selects nothing.
            const $filter = $('#world_info_llm_filter_profile');
            if (!$filter.find('option[value="driver-mock"]').length) $filter.append(new Option('Driver mock', 'driver-mock'));
            set($filter, 'driver-mock');
            const wi = await import('./scripts/world-info.js');
            if (wi.world_info_llm_filter_profile !== 'driver-mock') throw new Error('side-LLM profile was not applied');
        }, MOCK_URL);
        await page.waitForFunction(() => SillyTavern.getContext().onlineStatus !== 'no_connection');
        say('mock LLM connected');
    }],
    world: ['[entries.json]', 'install+activate a lorebook; default: World-Forge sample carriers', async file => {
        const entries = file ? JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')) : carrierWorld();
        await page.evaluate(async ({ name, entries }) => {
            const wi = await import('./scripts/world-info.js');
            const data = { entries: {} };
            for (const e of entries) Object.assign(wi.createWorldInfoEntry(name, data), e);
            await wi.saveWorldInfo(name, data, true);
            await wi.updateWorldInfoList();
        }, { name: WORLD, entries });
        await slash(`/world state=on silent=true ${WORLD}`);
        say(`world "${WORLD}" active with ${entries.length} entries`);
    }],
    char: ['<name>', 'open a character and start a new chat', async name => {
        await slash(`/go ${name}`);
        await page.waitForFunction(n => SillyTavern.getContext().name2 === n && SillyTavern.getContext().getCurrentChatId(), name);
        await slash('/newchat');
        await page.waitForTimeout(1000); // CHAT_CHANGED seeding (calendar, cycles) is async
        say(`chat: ${await page.evaluate(() => SillyTavern.getContext().getCurrentChatId())}`);
    }],
    reply: ['<text>', 'queue the next mock LLM reply (FIFO; \\n = newline)', t => { replies.main.push(t.replace(/\\n/g, '\n')); }],
    'side-reply': ['<text>', 'queue the next side-LLM reply (usually JSON)', t => { replies.side.push(t); }],
    send: ['<text>', 'send a chat message through the UI, wait for the reply', async text => {
        const before = await page.locator('#chat .mes').count();
        await page.fill('#send_textarea', text);
        // Enter, not #send_but: the floating Scene Tracker can cover the button.
        await page.press('#send_textarea', 'Enter');
        await page.waitForFunction(n => document.querySelectorAll('#chat .mes').length >= n + 2
            && !document.body.dataset.generating, before);
        say(await page.locator('#chat .mes').last().locator('.mes_text').innerText());
    }],
    prompt: ['[regex]', 'print the last main request the mock got (or matching messages)', re => showRequest('main', re)],
    'side-prompt': ['[regex]', 'same, for the last side-LLM request', re => showRequest('side', re)],
    slash: ['</command>', 'run a slash command, print its pipe', async t => say(await slash(t))],
    click: ['<selector>', 'Playwright click (real hit-testing)', s => page.click(s)],
    fill: ['<selector> => <text>', 'fill an input and fire change', async a => {
        const [s, t] = a.split(/ => (.*)/s);
        await page.fill(s, t);
        await page.locator(s).dispatchEvent('change');
    }],
    select: ['<selector> => <value>', 'choose a <select> option', a => page.selectOption(...a.split(' => '))],
    press: ['<key>', 'press a key', k => page.keyboard.press(k)],
    'wait-for': ['<selector>', 'wait until visible (text=... works)', s => page.locator(s).first().waitFor()],
    text: ['<selector>', 'print visible text of matches', async s => {
        const all = await page.locator(s).allInnerTexts();
        if (!all.length) throw new Error(`nothing matches ${s}`);
        say(all.join('\n'));
    }],
    eval: ['<js>', 'evaluate in the page (await and import() work)', async js => {
        const r = await page.evaluate(`(async () => (${js}))()`);
        say(typeof r === 'string' ? r : JSON.stringify(r, null, 2));
    }],
    ss: ['[name] [selector]', 'screenshot the page or one element', async a => {
        const [name = 'shot', ...sel] = a.split(' ').filter(Boolean);
        const file = path.join(SHOTS, `${name}.png`);
        await (sel.length ? page.locator(sel.join(' ')).first() : page).screenshot({ path: file });
        say(file);
    }],
    reload: ['', 'reload the page (picks up public/ edits)', async () => {
        await page.waitForTimeout(1500);
        await openApp();
    }],
    e2e: ['[file-filter] [flags]', "run the repo's Playwright suite against this server", async args => {
        await page.waitForTimeout(1500); // let the dismissed onboarding reach settings.json
        // tests/playwright.config.js names no channel, so it only works with a
        // downloaded Chromium. Same settings here, plus the browser we found.
        const config = path.join(DIR, 'e2e.config.mjs');
        fs.writeFileSync(config, `export default ${JSON.stringify({
            testDir: path.join(ROOT, 'tests'), testMatch: '*.e2e.js', workers: 4, fullyParallel: true, reporter: 'line',
            outputDir: path.join(DIR, 'e2e-results'), use: { baseURL: BASE, channel: browserChannel },
        })};`);
        const cli = path.join(ROOT, 'tests/node_modules/@playwright/test/cli.js');
        const code = await new Promise(r => spawn(process.execPath, [cli, 'test', '--config', config, ...args.split(' ').filter(Boolean)],
            { cwd: path.join(ROOT, 'tests'), stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ST_BASE_URL: BASE } }).once('exit', r));
        if (code) throw new Error(`e2e exited with ${code}`);
    }],
    console: ['[regex]', 'print browser errors, or all lines matching a regex', re => {
        const hits = consoleLog.filter(l => re ? new RegExp(re, 'i').test(l.text) : l.type === 'error');
        say(hits.length ? hits.map(l => `[${l.type}] ${l.text}`).join('\n') : '(none)');
    }],
};

/* -------------------------------- main ---------------------------------- */

let failed = false;
let ready = false;
process.on('SIGINT', async () => { await shutdown(); process.exit(130); });
try {
    await assertPortFree(PORT);
    await assertPortFree(MOCK_PORT);
    prepareDir();
    await new Promise(r => mock.listen(MOCK_PORT, '127.0.0.1', r));
    await startServer();
    await launchBrowser();
    ready = true;
    say(`ready: ${BASE}  state: ${DIR}`);
    const input = positionals[0] ? fs.createReadStream(positionals[0]) : process.stdin;
    for await (const raw of readline.createInterface({ input })) {
        const line = raw.replace(/^\uFEFF/, '').trim();
        if (!line || line.startsWith('#')) continue;
        if (line === 'quit') break;
        say(`> ${line}`);
        const [, name, arg] = line.match(/^(\S+)\s*(.*)$/s);
        if (!commands[name]) throw new Error(`unknown command "${name}" (try help)`);
        await commands[name][2](arg);
    }
} catch (e) {
    failed = true;
    console.error(`FAILED: ${e.message.replace(/\x1b\[\d+m/g, '')}`);
    if (ready) {
        const file = path.join(SHOTS, 'failure.png');
        await page.screenshot({ path: file }).then(() => console.error(`screenshot: ${file}`), () => { });
    }
} finally {
    await shutdown();
}
process.exit(failed ? 1 : 0);
