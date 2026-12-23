'use strict';

const {
  DEFAULT_SYSTEM_PROMPT,
  MAX_ANSWER_CHARS,
  buildRuntimeOptions,
  emptyAnswerError,
  fetchModelCapabilities,
  getOllamaClient,
  isOutOfMemoryError,
  modelIsSettled,
  normalizeModelName,
  outOfMemoryAdviceError,
  requireAnswerable,
  resolveInstalledModel,
  resolveOffload,
  shrinkForRetry,
  toIsoTimestamp,
  tryFetchInstalledModels
} = require('./ai-service.cjs');
const { createTimeoutError } = require('./http-utils.cjs');
const { alarmLine, createLookups, groupsOf } = require('./lookups.cjs');

/**
 * Answering by lookups: the model is told what the boat has, and asks for the
 * readings it needs through the read-only tools in lib/lookups.cjs, instead of
 * being sent the paths ticked in the panel.
 */

// Enough for "search, read, look at history" with one round to spare; a model
// still looking after that is going round in circles. An answer that has to
// start again gets them anew, as what was found before is not in its prompt;
// the time limit is over all of it.
const MAX_ROUNDS = 4;
const MAX_CALLS_PER_ROUND = 4;
// As the ticked data is measured: compact Signal K data is dense in tokens.
const CHARS_PER_TOKEN = 2.5;
const PROSE_CHARS_PER_TOKEN = 4;
// The instructions, the tool list and a question of ordinary length.
const FIXED_TOKENS = 1400;
const ORDINARY_QUESTION_CHARS = 200;
// Below this, the tools, an answer and one search do not fit together.
const MIN_LOOKUP_CTX = 4096;
// The least that what is looked up may take up: one search, cut short.
const MIN_ROOM_CHARS = 1000;

const LOOKUP_PROMPT =
  'You are Signal K AI Bridge, a maritime assistant for vessel operators. ' +
  'You answer from this boat\'s own data, which you look up with the tools. ' +
  'Never state a value you have not looked up, and never guess one. ' +
  'Look up everything the question asks for before answering; never offer to look something up, do it. ' +
  'search_paths shows current values, so one search is often enough; if it finds nothing that fits, try once with other words, then say "not available" for that item. ' +
  'A similar reading is not the one asked for: say what it is, or say "not available". ' +
  'For alarms use list_alarms; for the past or a trend use get_history. ' +
  'Repeat values with the units given; do not convert them. Say so when a value is marked stale. ' +
  'Answer in the language of the question, only what was asked, briefly and in plain prose. ' +
  'Do not claim to have executed vessel commands or changed vessel state.';

/**
 * What an answer by lookups runs with, or `problem`: why this setup cannot do
 * them, in words for the operator. Settled before anything about the boat is
 * sent, so that an answer never changes from lookups to ticked paths halfway.
 */
async function lookupSetup(config, dependencies = {}, question = '') {
  if (config.backend === 'tensorrt-llm') return { problem: 'the plugin does lookups with Ollama only, not TensorRT-LLM or NIM' };
  const runtimeConfig = resolveOffload(config);
  if (runtimeConfig.numCtx < MIN_LOOKUP_CTX) {
    return { problem: `the context window is ${runtimeConfig.numCtx} tokens, and lookups need at least ${MIN_LOOKUP_CTX}` };
  }
  if (roomFor(question, config, runtimeConfig) < MIN_ROOM_CHARS) {
    return { problem: `the question and your own instructions leave no room for lookups in a context window of ${runtimeConfig.numCtx} tokens` };
  }
  const installed = await tryFetchInstalledModels(config, dependencies);
  const model = resolveInstalledModel(config.model, installed);
  if (!model) return { problem: `${normalizeModelName(config.model)} was not found in Ollama's model list` };
  const capabilities = await fetchModelCapabilities(model, installed, config, dependencies);
  if (!capabilities) return { problem: `Ollama does not say whether ${model} can call tools; a newer Ollama does` };
  if (!capabilities.includes('tools')) return { problem: `${model} cannot call tools; gemma4 and qwen3.5 can` };
  return { model, runtimeConfig, fit: fitOf(runtimeConfig), disableThinking: capabilities.includes('thinking') };
}

/** How many characters of what is looked up fit in the prompt, beside all that is always there. */
function roomFor(question, config, runtimeConfig) {
  const extraChars = ownInstructions(config.systemPrompt).length + Math.max(0, question.length - ORDINARY_QUESTION_CHARS);
  const tokens = runtimeConfig.numCtx - buildRuntimeOptions(runtimeConfig).num_predict - FIXED_TOKENS - extraChars / PROSE_CHARS_PER_TOKEN;
  return Math.floor(tokens * CHARS_PER_TOKEN);
}

/** For /ai/status: whether lookups are on, and what stops them when they are. */
async function describeLookups(config, dependencies = {}) {
  if (!config.lookups) return { enabled: false };
  const { problem } = await lookupSetup(config, dependencies);
  return { enabled: true, ...(problem ? { problem } : {}) };
}

/**
 * The operator's own instructions, when there are any: what was added to the
 * default ones, or the whole when they were replaced. The default is written
 * for data that was sent along, so here it gives way to LOOKUP_PROMPT.
 */
function ownInstructions(systemPrompt) {
  const text = String(systemPrompt || '').trim();
  return (text.startsWith(DEFAULT_SYSTEM_PROMPT) ? text.slice(DEFAULT_SYSTEM_PROMPT.length) : text).trim();
}

/** An answer that names no alarm because the model only had their number is no use. */
const ALARMS_TOLD = 5;

/** What the model is told without asking: enough to answer "where are we", and what else there is. */
function startingPoint(source, now = new Date()) {
  const wanted = ['name', 'navigation.state', 'navigation.position', 'navigation.speedOverGround', 'navigation.courseOverGroundTrue'];
  const known = wanted.map((path) => source.leaves.find((leaf) => leaf.path === path)).filter(Boolean);
  const { active, normal } = source.alarms;
  const more = active.length - ALARMS_TOLD;
  return [
    `Time now: ${now.toISOString()}`,
    ...known.map((leaf) => `${leaf.path}: ${leaf.text}`),
    `Active alarms: ${active.length || (normal > 0 ? 'none' : 'unknown')}`,
    ...active.slice(0, ALARMS_TOLD).map((alarm) => `- ${alarmLine(alarm).slice(0, 200)}`),
    ...(more > 0 ? [`- and ${more} more: list_alarms has them all`] : []),
    `Readings that can be looked up: ${groupsOf(source.leaves)}`
  ].join('\n');
}

/** Adds up what Ollama reports about each round, as one answer's usage and timings. */
function newTally() {
  const sum = { rounds: 0, last: 0, prompt: 0, answer: 0, total: 0, load: 0, promptEval: 0, eval: 0 };
  const add = (key, value) => {
    sum[key] += Number(value) || 0;
  };
  const ms = (nanoseconds) => Number((nanoseconds / 1e6).toFixed(1));
  return {
    add(response) {
      sum.rounds += 1;
      sum.last = Number(response.eval_count) || 0;
      add('prompt', response.prompt_eval_count);
      add('answer', response.eval_count);
      add('total', response.total_duration);
      add('load', response.load_duration);
      add('promptEval', response.prompt_eval_duration);
      add('eval', response.eval_duration);
    },
    // `answerTokens` is the last round's: what the limit on the answer applies to.
    usage: () => ({ promptTokens: sum.prompt, completionTokens: sum.answer, totalTokens: sum.prompt + sum.answer, answerTokens: sum.last }),
    performance: () => ({
      totalMs: ms(sum.total),
      loadMs: ms(sum.load),
      promptEvalMs: ms(sum.promptEval),
      evalMs: ms(sum.eval),
      ...(sum.eval > 0 ? { tokensPerSecond: Number(((sum.answer / sum.eval) * 1e9).toFixed(2)) } : {}),
      rounds: sum.rounds
    })
  };
}

/** What a call is about, for the line that says what is being looked up. */
function aboutCall(name, args) {
  if (name === 'list_alarms') return 'active alarms';
  if (name === 'watchkeeper_findings') return 'what Watchkeeper finds unusual';
  const what = args.words ?? args.path ?? (Array.isArray(args.paths) ? args.paths.join(', ') : args.paths);
  const text = String(what ?? '').slice(0, 120);
  return name === 'get_history' ? `history of ${text}` : text;
}

/**
 * One end for a whole answer, however it is made: the time is over, or one of
 * `causes` (the client hung up, the plugin stopped). `signal` ends what is under
 * way, the model's requests and the lookups' alike; `check` throws whichever of
 * them it was. The time runs from `start`.
 */
function answerClock(limitMs, causes = []) {
  const ending = new AbortController();
  let why;
  const end = (error) => {
    why ??= error;
    ending.abort();
  };
  let timer;
  const listening = causes.filter(({ signal }) => signal).map(({ signal, error }) => {
    const onAbort = () => end(error || signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  });
  return {
    signal: ending.signal,
    start() {
      if (!(limitMs > 0)) return;
      timer = setTimeout(() => end(createTimeoutError(limitMs)), limitMs);
      // As the other time limits here: none is a reason for the process to stay.
      timer.unref();
    },
    check() {
      if (why) throw why;
    },
    /** What `work` gives, unless the end comes first: for work that others share, and so is not ended. */
    within(work) {
      return new Promise((resolve, reject) => {
        const onEnd = () => reject(why);
        if (why) onEnd();
        ending.signal.addEventListener('abort', onEnd, { once: true });
        work.then(resolve, reject).finally(() => ending.signal.removeEventListener('abort', onEnd));
      });
    },
    stop() {
      clearTimeout(timer);
      for (const remove of listening) remove();
    }
  };
}

/**
 * One request to the model, whole or streamed. Returns `{ last, content,
 * calls, thinking }`, where `last` carries the counters.
 */
async function chatOnce(client, request, { onToken, clock }) {
  const response = await client.chat({ ...request, stream: Boolean(onToken) });
  const chunks = response && typeof response[Symbol.asyncIterator] === 'function' ? response : [response];
  const said = { last: {}, content: '', calls: [], thinking: '' };
  let written = 0;
  for await (const chunk of chunks) {
    // Leaving the loop is what tells the client library to stop the model.
    if (clock.signal.aborted) break;
    const message = (chunk && chunk.message) || {};
    said.last = chunk || {};
    if (typeof message.thinking === 'string') said.thinking = said.thinking || message.thinking;
    if (Array.isArray(message.tool_calls)) {
      said.calls.push(...message.tool_calls.filter((call) => call && call.function));
      written += JSON.stringify(message.tool_calls).length;
    }
    if (typeof message.content === 'string' && message.content) {
      said.content += message.content;
      if (onToken) onToken(message.content);
      written += message.content.length;
    }
    // Whatever it writes, words or calls, is not kept without end.
    if (written > MAX_ANSWER_CHARS) break;
  }
  clock.check();
  return said;
}

/** The model was fitted on the GPU again in the middle of a conversation. */
class RefittedError extends Error {}

/** The question asked and answered in one context window. */
async function converse({ question, source, lookups, config, runtimeConfig, model, disableThinking, stillFits, client, clock, record, onToken, onLookup }) {
  const options = buildRuntimeOptions(runtimeConfig);
  const own = ownInstructions(config.systemPrompt);
  let room = roomFor(question, config, runtimeConfig);
  const tally = newTally();
  const made = [];
  const seen = new Set();

  /** Text for the prompt, as far as there is room for it. */
  const keep = (text) => {
    const kept = text.slice(0, Math.max(0, room));
    room -= kept.length;
    return kept;
  };

  const lookUp = async (name, args, more = {}) => {
    clock.check();
    const key = `${name} ${JSON.stringify(args)}`;
    const started = Date.now();
    let result = seen.has(key) ? 'Already looked up above. Use that result, or look for something else.' : await lookups.call(name, args, { signal: clock.signal });
    seen.add(key);
    const cut = result.length > room;
    result = keep(result) + (cut ? '\n(no room for more)' : '');
    made.push({ name, args, about: aboutCall(name, args), ...more, result, ms: Date.now() - started });
    record.lookups.push(made.at(-1));
    return result;
  };

  // The first search is made for it, with the question's own words: a small
  // model asked to search sometimes says it has no way to, and stops there.
  // It finds nothing for a question in another language; the model, which can
  // translate, then has to ask in English.
  const begun = await lookUp('search_paths', { words: question }, { automatic: true });
  const messages = [
    { role: 'system', content: own ? `${LOOKUP_PROMPT}\n\nThe operator's own instructions:\n${own}` : LOOKUP_PROMPT },
    {
      role: 'user',
      content:
        `${startingPoint(source)}\n\nQuestion: ${question}\n\n` +
        `A first search with the words of the question gave this. If it does not hold the answer, search again with other English words:\n${begun}`
    }
  ];

  let nudged = false;
  const attempt = record.attempts.push([]) - 1;
  for (let rounds = 0; ; rounds += 1) {
    // Not while the model is unloaded and fitted on the GPU again between two
    // rounds, and not on with what fitted before.
    await clock.within(modelIsSettled());
    if (!stillFits()) throw new RefittedError();
    // The last round has no tools, so it can only be an answer.
    const last = rounds >= MAX_ROUNDS || room <= 0;
    if (last) messages.push({ role: 'user', content: 'No more lookups. Answer the question now from what you found; write "not available" for the rest.' });
    record.attempts[attempt] = [...messages];
    const said = await chatOnce(
      client,
      {
        model,
        keep_alive: config.keepAlive,
        ...(disableThinking ? { think: false } : {}),
        messages: [...messages],
        ...(last ? {} : { tools: lookups.tools }),
        options
      },
      { onToken, clock }
    );
    tally.add(said.last);
    const calls = last ? [] : said.calls.slice(0, MAX_CALLS_PER_ROUND);

    if (calls.length === 0 && made.length === 1 && !last && !nudged && !/\d/.test(said.content)) {
      // An answer with nothing looked up and no figure in it: once, it is
      // sent back, as a small model sometimes says what it could look up.
      nudged = true;
      const asked = 'Look it up with the tools now, then answer.';
      messages.push({ role: 'assistant', content: keep(said.content) }, { role: 'user', content: asked });
      room -= asked.length;
      onLookup('');
      continue;
    }
    if (calls.length === 0) {
      const answer = said.content.trim();
      if (!answer) {
        if (!last || said.thinking) throw emptyAnswerError({ thinking: said.thinking });
        throw Object.assign(new Error('The model looked things up but wrote no answer. Try again, or ask for less at once.'), { code: 'unknown' });
      }
      return {
        answer,
        model: typeof said.last.model === 'string' && said.last.model.trim() ? said.last.model : model,
        createdAt: toIsoTimestamp(said.last.created_at),
        usage: tally.usage(),
        performance: tally.performance()
      };
    }

    // What it said stays in the prompt as much as what it found. Calls too long
    // for what is left are dropped, and the next round is the last.
    const size = JSON.stringify(calls).length;
    if (size > room) {
      room = 0;
      onLookup('');
      continue;
    }
    room -= size;
    messages.push({ role: 'assistant', content: keep(said.content), tool_calls: calls });
    for (const { function: call } of calls) {
      const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
      onLookup(aboutCall(call.name, args));
      messages.push({ role: 'tool', tool_name: call.name, content: await lookUp(call.name, args) });
    }
  }
}

/**
 * Answer a question by lookups.
 *
 * `onToken` gets the text as it is written; without it the answer comes whole.
 * `onLookup` is told of each lookup, and with '' when an answer is sent back:
 * either way, text streamed before it was not the answer.
 *
 * `clock` ends it. "Wait for an answer" covers the whole of it, the lookups too,
 * however many rounds it takes. When this setup cannot do lookups, nothing is
 * sent and the result is only `{ problem }`: the clock then runs on, for the
 * answer from the ticked paths.
 *
 * `record` is filled on the way, so that it holds after an error too:
 * `lookups` is all that was looked up, with `earlier` on what an attempt before
 * the last one found, and `attempts` the messages each attempt sent.
 */
async function askWithLookups(
  { prompt, source, clock, onToken, onLookup = () => {} },
  config,
  dependencies = {},
  record = { lookups: [], attempts: [] }
) {
  const question = requireAnswerable(prompt, config);
  // Fitting the model on the GPU is not part of the wait, as without lookups.
  await clock.within(modelIsSettled());
  clock.start();
  let { problem, ...setup } = await clock.within(lookupSetup(config, dependencies, question));
  if (problem) return { problem };

  const lookups = createLookups(source, dependencies);
  // The clock ends its requests, so a round has no limit of its own.
  const client = getOllamaClient({ ...config, requestTimeoutMs: 0 }, { ...dependencies, endSignal: clock.signal });
  let shown = false;
  const showing = onToken && ((text) => {
    shown = true;
    onToken(text);
  });

  // Against what the setup was made with, so that a re-tune during it counts.
  const stillFits = () => fitOf(resolveOffload(config)) === setup.fit;

  for (;;) {
    try {
      return await converse({ ...setup, stillFits, question, source, lookups, config, client, clock, record, onToken: showing, onLookup });
    } catch (error) {
      clock.check();
      if (error instanceof RefittedError) {
        ({ problem, ...setup } = await clock.within(lookupSetup(config, dependencies, question)));
        if (problem) throw new Error(`The model was fitted on the GPU again meanwhile, and now ${problem}. Ask again.`);
      } else {
        if (!isOutOfMemoryError(error)) throw error;
        const smaller = smallerForLookups(setup.runtimeConfig, question, config);
        if (!smaller) throw outOfMemoryAdviceError(error, setup.runtimeConfig, 'switch off "Let the model look up readings"');
        setup.runtimeConfig = smaller;
      }
      // From the start: what it said and found was for another window.
      if (shown) onLookup('');
      for (const lookup of record.lookups) lookup.earlier = true;
    }
  }
}

/** What a tuner may have changed about how the model runs. */
function fitOf({ numCtx, numGpu }) {
  return `${numCtx}|${numGpu}`;
}

/** The next smaller footprint that lookups still fit in, or undefined when there is none. */
function smallerForLookups(runtimeConfig, question, config) {
  const next = shrinkForRetry(runtimeConfig);
  if (!next) return undefined;
  const smaller = { ...next, numCtx: Math.max(MIN_LOOKUP_CTX, next.numCtx) };
  const same = smaller.numCtx === runtimeConfig.numCtx && smaller.numBatch === runtimeConfig.numBatch;
  return same || roomFor(question, config, smaller) < MIN_ROOM_CHARS ? undefined : smaller;
}

module.exports = {
  LOOKUP_PROMPT,
  MAX_ROUNDS,
  MIN_LOOKUP_CTX,
  answerClock,
  askWithLookups,
  describeLookups,
  ownInstructions,
  startingPoint
};
