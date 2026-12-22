#!/usr/bin/env node
/**
 * Asks a local model about twenty questions about the boat, three ways each:
 * with the ticked paths, as the plugin does today; with everything ticked; and
 * with lookups. Reads only; nothing on the server or in the plugin's settings
 * is changed.
 *
 *   node trial/run.mjs                       the Signal K server on this machine
 *   node trial/run.mjs --demo                a made-up boat, only a model needed
 *   SIGNALK_TOKEN=… node trial/run.mjs --signalk https://boat.local:3443 --ollama http://boat.local:11434
 *
 * See trial/README.md.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Ollama } from 'ollama';

const require = createRequire(import.meta.url);
const { getAiAvailability, normalizeAiConfig } = require('../lib/ai-service.cjs');
const { normalizeAiDataPaths } = require('../lib/bridge-service.cjs');
const { normalizeHistoryConfig, resolveHistoryPaths } = require('../lib/history-service.cjs');
const { askToday, askWithLookups } = require('./ask.cjs');
const { startDemoVessel } = require('./demo-vessel.cjs');
const { grade } = require('./grade.cjs');
const { createLookups } = require('./lookups.cjs');
const { buildQuestions } = require('./questions.cjs');
const { reportText } = require('./report.cjs');
const { alarmsOf, appFor, leavesOf } = require('./vessel.cjs');

const HELP = `Usage: node trial/run.mjs [options]
  --signalk <url>     Signal K server (default http://localhost:3000)
  --ollama <url>      Ollama (default: the plugin's own setting; needed when that is "localhost"
                      on another computer)
  --model <name>      Model (default: the plugin's own setting, or gemma4)
  --paths <a,b,…>     Ticked paths for today's method (default: the plugin's saved selection)
  --questions <file>  Your own questions, asked first: [{ "question": "…", "paths": ["…"] }]
  --history-url <url> Signal K server to read history from, when the plugin's setting does not
                      say so from here
  --count <n>         How many questions (default 20)
  --only <method>     today, everything or lookup
  --history <on|off>  History in today's method (default: the plugin's own setting)
  --out <folder>      Where the report goes (default trial-results)
  --report <folder>   Make report.md again from the results.json of a run, and ask nothing
  --demo              A made-up boat instead of a server
  --readings <n>      How many readings the made-up boat has (default 142)
  --allow-http        Trust the network: the login and the model address may cross it unencrypted
The login token, if the server needs one, goes in SIGNALK_TOKEN: a read-only login is enough.
A history server of its own takes its key in SIGNALK_AI_BRIDGE_HISTORY_API_KEY, as in the plugin.`;

const METHODS = ['today', 'everything', 'lookup'];

const isLoopback = (url) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);

const HISTORY_HOURS_ASKED = 6;

function wholeNumber(text, name, least) {
  const number = Number(text);
  if (!/^\d+$/.test(text) || number < least || number > 5000) throw new Error(`${name} is a whole number from ${least} to 5000.`);
  return number;
}

/** A login or key crosses the network only encrypted, unless that is asked for. */
function requireSafe(url, secret, allowed) {
  if (!secret || allowed || new URL(url).protocol === 'https:' || isLoopback(url)) return;
  throw new Error(
    `${new URL(url).origin} is another computer over plain http, where anyone on the network could read the login. ` +
      'Use its https address, or --allow-http on a network you trust.'
  );
}

/** Whether someone on the way could have changed what this server answered. */
const canBeAltered = (base, allowed) => !allowed && !isLoopback(base) && new URL(base).protocol !== 'https:';

/**
 * The history server the plugin is set to read, as reached from here:
 * `{ baseUrl, token, provider, keyHeld? }`, or nothing when that cannot be told.
 *
 * Its own server gets the login. The history key goes only to an address given
 * with --history-url, or to this computer: the plugin's status says where it
 * reads, but anyone who can alter that answer could point the key at themselves.
 *
 * The status says "localhost" both for its own server and for another one on
 * that computer. From elsewhere, only the port tells them apart, so when it
 * differs the address has to be given. So does another server's, when the
 * status could have been altered on the way: nothing is asked of it.
 */
export function historyTarget({ saved = {}, base, override, token = '', key = '', wanted = false, allowed = false }) {
  const provider = saved.provider || '';
  const at = (url) => {
    const own = new URL(url).origin === new URL(base).origin;
    const trusted = own || Boolean(override) || isLoopback(url);
    return { baseUrl: url.replace(/\/+$/, ''), token: own ? token : trusted ? key : '', provider, ...(key && !trusted ? { keyHeld: true } : {}) };
  };
  if (override) return at(override);
  if (!/^https?:/.test(saved.serverUrl || '')) return at(base);
  const port = (url) => new URL(url).port || (new URL(url).protocol === 'https:' ? '443' : '80');
  if (!isLoopback(saved.serverUrl)) {
    if (new URL(saved.serverUrl).origin === new URL(base).origin || !canBeAltered(base, allowed)) return at(saved.serverUrl);
    if (!wanted) return undefined;
    throw new Error(
      `The plugin reads history from ${saved.serverUrl}, but that was read over plain http, where it can be altered on the way. ` +
        'Give it with --history-url if it is right.'
    );
  }
  if (port(saved.serverUrl) === port(base)) return at(base);
  if (isLoopback(base)) return at(saved.serverUrl);
  if (!wanted) return undefined;
  throw new Error(
    `The plugin reads history from ${saved.serverUrl} on the Signal K computer. Say where that is from here with --history-url: ` +
      `${base} if it is the Signal K server itself.`
  );
}

/**
 * The model server to ask, which gets the boat's data: the one given, the one
 * the plugin is set to, or else Ollama on this computer, never one that some
 * environment variable names. The plugin's answer only counts when nobody on the
 * way could have altered it, and "localhost" there is not localhost here.
 */
export function modelServer({ given, saved, base, allowed = false }) {
  if (given || !saved || isLoopback(base)) return given || saved || 'http://localhost:11434';
  if (isLoopback(saved)) throw new Error(`The plugin's model server is ${saved} on the Signal K computer. Say where that is from here with --ollama.`);
  if (canBeAltered(base, allowed)) {
    throw new Error(
      `The plugin's model server is ${saved}, but that was read over plain http, where it can be altered on the way. ` +
        "The boat's data would go there, so give it with --ollama if it is right."
    );
  }
  return saved;
}

/** Written beside and moved into place, so stopping halfway leaves the last whole one. */
async function writeWhole(file, text) {
  // A name of its own, so that two at once do not write into each other's.
  const fresh = `${file}.${randomUUID()}.new`;
  try {
    await writeFile(fresh, text, { mode: 0o600, flag: 'wx' });
    await rename(fresh, file);
  } catch (error) {
    await rm(fresh, { force: true });
    throw error;
  }
}

/** A folder of its own for this run, readable by nobody else: the report holds the boat's position. */
async function makeRunFolder(out) {
  await mkdir(path.resolve(out), { recursive: true, mode: 0o700 });
  const name = path.resolve(out, new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
  for (let extra = 0; ; extra += 1) {
    const folder = extra === 0 ? name : `${name}-${extra + 1}`;
    try {
      await mkdir(folder, { mode: 0o700 });
      return folder;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function getJson(url, token) {
  const response = await fetch(url, {
    headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw Object.assign(new Error(`${new URL(url).pathname} answered ${response.status}`), { status: response.status });
  return response.json();
}

const quietly = (promise) => promise.catch(() => undefined);

/** Every group the boat has, alarms first: earlier ones get the room when it runs out. */
function everythingIn(tree) {
  const groups = Object.keys(tree).filter((key) => typeof tree[key] === 'object' && tree[key] !== null);
  return groups.sort((a, b) => (b === 'notifications') - (a === 'notifications')).map((group) => `${group}.*`);
}

/** Whether the ticked paths hold what a question needs. */
function isCovered(question, selection, history, historyPaths) {
  if (question.paths.length === 0) return true;
  const has = (wanted) =>
    selection.some((ticked) => {
      const base = ticked.replace(/\.\*$/, '');
      return ticked === wanted || base === wanted || wanted.startsWith(`${base}.`);
    });
  // The past comes from the history paths alone ("path:average" is that path),
  // and from no further back than the plugin reads.
  if (question.past) {
    const recorded = historyPaths.map((spec) => spec.split(':')[0]);
    return history.historyEnabled && history.historyDurationSeconds >= HISTORY_HOURS_ASKED * 3600 && question.paths.every((wanted) => recorded.includes(wanted));
  }
  return question.paths.every((wanted) => (wanted === '(Watchkeeper)' ? has('notifications.watchkeeper') : has(wanted)));
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      signalk: { type: 'string' }, ollama: { type: 'string' }, model: { type: 'string' }, paths: { type: 'string' },
      questions: { type: 'string' }, count: { type: 'string', default: '20' }, only: { type: 'string' }, history: { type: 'string' }, 'history-url': { type: 'string' },
      out: { type: 'string', default: 'trial-results' }, demo: { type: 'boolean' }, 'allow-http': { type: 'boolean' }, readings: { type: 'string' }, report: { type: 'string' }, help: { type: 'boolean' }
    }
  });
  if (args.help) return console.log(HELP);
  if (args.report) {
    const kept = JSON.parse(await readFile(path.join(args.report, 'results.json'), 'utf8'));
    await writeWhole(path.join(args.report, 'report.md'), reportText(kept));
    return console.log(`Report: ${path.join(args.report, 'report.md')}`);
  }
  if (args.only && !METHODS.includes(args.only)) throw new Error(`--only is one of ${METHODS.join(', ')}.`);
  if (args.history && !['on', 'off'].includes(args.history)) throw new Error('--history is on or off.');
  const count = wholeNumber(args.count, '--count', 1);
  const readings = args.readings === undefined ? 0 : wholeNumber(args.readings, '--readings', 0);

  const demo = args.demo ? await startDemoVessel({ readings }) : undefined;
  try {
    const base = (demo ? demo.url : args.signalk || 'http://localhost:3000').replace(/\/+$/, '');
    const token = demo ? '' : process.env.SIGNALK_TOKEN || '';
    requireSafe(base, token, args['allow-http']);
    const readTree = () =>
      getJson(`${base}/signalk/v1/api/vessels/self`, token).catch((error) => {
        throw new Error(
          error.status === 401 || error.status === 403
            ? 'The Signal K server wants a login: put a token in SIGNALK_TOKEN (see trial/README.md).'
            : `Could not read the vessel from ${base}: ${/redirect/.test(error.cause?.message) ? 'it sends to another address, so give that one with --signalk' : error.message}.`
        );
      });
    const firstTree = await readTree();

    // The plugin's own settings, so "today" is today's setup and not a guess.
    const status = await quietly(getJson(`${base}/plugins/signalk-ai-bridge/ai/status`, token));
    if (status && status.backend && status.backend !== 'ollama') console.log(`The plugin uses ${status.backend}; the trial asks Ollama.`);
    const fromPlugin = status && status.backend === 'ollama' ? status : {};
    const ollamaUrl = modelServer({ given: args.ollama, saved: fromPlugin.baseUrl, base, allowed: args['allow-http'] });
    const pick = (keys) => Object.fromEntries(keys.filter((key) => fromPlugin[key] !== undefined).map((key) => [key, fromPlugin[key]]));
    const config = {
      ...normalizeAiConfig({
        ...pick(['maxTokens', 'numCtx', 'numGpu', 'numBatch', 'numThread', 'keepAlive']),
        backend: 'ollama', baseUrl: ollamaUrl, model: args.model || fromPlugin.model, requestTimeoutMs: 300000
      }, {}),
      enabled: true
    };
    const selection = normalizeAiDataPaths({ aiDataPaths: args.paths ? args.paths.split(',') : status && status.aiDataPaths });

    const saved = (status && status.history) || {};
    const useHistory = args.history ? args.history === 'on' : saved.enabled === true;
    const history = historyTarget({
      saved, base, override: args['history-url'], token, key: process.env.SIGNALK_AI_BRIDGE_HISTORY_API_KEY, wanted: useHistory, allowed: args['allow-http']
    });
    if (history) requireSafe(history.baseUrl, history.token, args['allow-http']);
    const recent = new URLSearchParams({
      paths: 'navigation.speedOverGround', from: new Date(Date.now() - 600000).toISOString(), to: new Date().toISOString(), resolution: '60',
      ...(history && history.provider ? { provider: history.provider } : {})
    });
    const recorded = Boolean(history && await quietly(getJson(`${history.baseUrl}/signalk/v2/api/history/values?${recent}`, history.token)));
    const historyConfig = normalizeHistoryConfig({
      historyEnabled: useHistory,
      ...(history ? { historyServerUrl: history.baseUrl, historyApiKey: history.token, historyProvider: history.provider } : {}),
      ...(saved.durationSeconds ? { historyDuration: `PT${Math.round(saved.durationSeconds)}S` } : {}),
      ...(saved.resolutionSeconds ? { historyResolution: `PT${Math.round(saved.resolutionSeconds)}S` } : {}),
      ...(saved.samples ? { historySamples: saved.samples } : {}),
      ...(saved.derived === false && Array.isArray(saved.paths) ? { historyPaths: saved.paths } : {})
    }, {});
    // The same history whatever is ticked, so only the live data differs.
    const historyPaths = resolveHistoryPaths({ ...historyConfig, aiDataPaths: selection });

    const readSource = async (tree) => {
      const watch = await quietly(getJson(`${base}/plugins/signalk-watchkeeper/watch/status`, token));
      return {
        leaves: leavesOf(tree),
        alarms: alarmsOf(tree),
        findings: watch && Array.isArray(watch.activeFindings) ? watch.activeFindings.filter((finding) => finding.clearedAt === undefined) : undefined,
        history: recorded ? history : undefined
      };
    };

    const available = await getAiAvailability(config);
    if (!available.available) throw new Error(`The model is not ready at ${config.baseUrl}: ${available.message || config.model}`);
    const model = available.resolvedModel || config.model;
    const client = new Ollama({ host: config.baseUrl, fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(config.requestTimeoutMs) }) });
    const { capabilities = [] } = await client.show({ model });
    if ((!args.only || args.only === 'lookup') && !capabilities.includes('tools')) throw new Error(`${model} cannot call tools, so it cannot do lookups. Try gemma4 or qwen3.5.`);
    const disableThinking = capabilities.includes('thinking');

    const own = args.questions ? JSON.parse(await readFile(args.questions, 'utf8')) : [];
    if (!Array.isArray(own) || own.some((item) => !item || typeof item.question !== 'string')) throw new Error('--questions is a list of { "question": "…" }.');
    const firstSource = await readSource(firstTree);
    const questions = buildQuestions(firstSource, { count, own });
    const facts = [
      `${demo ? 'Made-up demo boat' : 'Signal K server'}, ${new Date().toISOString()}`,
      `Model: ${model}, context window ${config.numCtx} tokens`,
      `Boat: ${firstSource.leaves.length} readings, ${selection.length} paths ticked${status ? '' : ' (the plugin was not readable: its default selection, not yours)'}`,
      `History: ${firstSource.history ? 'recorded' : !history ? 'not read, as its address is not known from here (--history-url)' : history.keyHeld ? `not readable without its key, which only goes to an address given with --history-url (${history.baseUrl}?)` : 'not recorded'}, ${historyConfig.historyEnabled ? 'on' : 'off'} in today\'s method. Watchkeeper: ${firstSource.findings ? 'running' : 'not there'}`
    ];
    console.log(facts.map((fact) => `  ${fact}`).join('\n'));
    const open = !isLoopback(config.baseUrl) && new URL(config.baseUrl).protocol === 'http:';
    console.log(`  Questions and boat data, position included, go to ${new URL(config.baseUrl).origin}${open ? ' unencrypted, as they do from the plugin' : ''}.`);

    // Loaded first, so the first question is not timed with the model's start.
    await client.chat({ model, messages: [{ role: 'user', content: 'Hello' }], keep_alive: config.keepAlive, ...(disableThinking ? { think: false } : {}), options: { num_ctx: config.numCtx, num_batch: config.numBatch, num_predict: 1, ...(config.numGpu >= 0 ? { num_gpu: config.numGpu } : {}), ...(config.numThread > 0 ? { num_thread: config.numThread } : {}) } });

    const rows = [];
    const folder = await makeRunFolder(args.out);
    const methods = METHODS.filter((name) => !args.only || name === args.only);
    const chosen = questions.map(({ id, question }) => ({ key: id, question }));
    // The results first: the report can be made from them again (--report), so
    // stopping between the two loses nothing.
    const save = async (finished) => {
      await writeWhole(path.join(folder, 'results.json'), JSON.stringify({ finished, answers: rows.length, facts, methods, questions: chosen, rows }, null, 2));
      await writeWhole(path.join(folder, 'report.md'), reportText({ rows, facts, methods, finished, questions: chosen }));
    };

    for (const [index, question] of questions.entries()) {
      // Turn about, so none always finds another's work still in cache.
      const order = METHODS.map((_, place) => METHODS[(place + index) % METHODS.length]);
      for (const method of order.filter((name) => methods.includes(name))) {
        // Read afresh, so the values are live and what is right matches them.
        const tree = await readTree();
        const source = await readSource(tree);
        const row = { key: question.id, method, question: question.question, kind: question.kind, covered: isCovered(question, selection, historyConfig, historyPaths) };
        const expected = await question.expect(source);
        if (!expected) continue;
        const started = Date.now();
        try {
          const ticked = method === 'everything' ? everythingIn(tree) : selection;
          const result = method !== 'lookup'
            ? await askToday({ app: appFor(tree), config: { ...config, ...historyConfig, historyPaths, aiDataPaths: ticked }, client, question: question.question })
            : await askWithLookups({ source, lookups: createLookups(source), config, client, model, disableThinking, question: question.question });
          Object.assign(row, result, grade(expected, result.answer, { question: question.question, readings: source.leaves.filter((leaf) => typeof leaf.raw === 'number') }));
        } catch (error) {
          Object.assign(row, { verdict: 'failed', why: error.message, seconds: Number(((Date.now() - started) / 1000).toFixed(1)), answer: '' });
        }
        rows.push({ ...row, expected });
        await save(false);
        console.log(`${String(index + 1).padStart(2)}/${questions.length} ${method.padEnd(10)} ${row.verdict.padEnd(6)} ${String(row.seconds).padStart(5)} s  ${question.question}`);
      }
    }
    await save(true);

    console.log(`\n${(await readFile(path.join(folder, 'report.md'), 'utf8')).split('## Every question')[0]}`);
    console.log(`Report: ${path.join(folder, 'report.md')}`);
  } finally {
    if (demo) await demo.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Every address asked is one that was given or checked, so none may send on
  // to another, the plugin's own code included.
  const direct = globalThis.fetch;
  globalThis.fetch = (url, init) => direct(url, { redirect: 'error', ...init });
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
