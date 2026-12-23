'use strict';

const {
  DEFAULT_SYSTEM_PROMPT,
  MAX_ANSWER_CHARS,
  buildRuntimeOptions,
  emptyAnswerError,
  getOllamaClient,
  isMissingModelError,
  isOutOfMemoryError,
  modelIsSettled,
  modelSupportsThinking,
  normalizeModelName,
  requireAnswerable,
  resolveInstalledModel,
  resolveOffload,
  shrinkForRetry,
  toIsoTimestamp,
  tryFetchInstalledModels
} = require('./ai-service.cjs');
const { createTimeoutError, isAbortError } = require('./http-utils.cjs');
const { alarmLine, createLookups, groupsOf } = require('./lookups.cjs');

/**
 * Answering by lookups: the model is told what the boat has, and asks for the
 * readings it needs through the read-only tools in lib/lookups.cjs, instead of
 * being sent the paths ticked in the panel.
 */

// Enough for "search, read, look at history" with one round to spare; a model
// still looking after that is going round in circles.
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
const MIN_ROOM_CHARS = 1500;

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

/** Thrown when this setup cannot do lookups at all, so the ticked paths are to be used. */
function noLookups(reason) {
  const error = new Error(reason);
  error.code = 'no-lookups';
  return error;
}

/**
 * Why lookups cannot be used here, in words for the operator, or undefined.
 * An Ollama too old to report what a model can do gets the benefit of the
 * doubt: it refuses the request itself if the model cannot.
 */
function lookupProblem(config, model, installedModels) {
  if (config.backend === 'tensorrt-llm') return 'the plugin does lookups with Ollama only, not TensorRT-LLM or NIM';
  if (config.numCtx < MIN_LOOKUP_CTX) {
    return `the context window is ${config.numCtx} tokens, and lookups need at least ${MIN_LOOKUP_CTX}`;
  }
  const name = normalizeModelName(model);
  const entry = installedModels.find((item) => normalizeModelName(item && item.name) === name);
  if (entry && Array.isArray(entry.capabilities) && !entry.capabilities.includes('tools')) {
    return `${entry.name} cannot call tools; gemma4 and qwen3.5 can`;
  }
  return undefined;
}

/** For /ai/status: whether lookups are on, and what stops them when they are. */
async function describeLookups(config, dependencies = {}) {
  if (!config.lookups) return { enabled: false };
  const installed = config.backend === 'tensorrt-llm' ? [] : await tryFetchInstalledModels(config, dependencies);
  const model = resolveInstalledModel(config.model, installed) || config.model;
  const problem = lookupProblem(resolveOffload(config), model, installed);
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

function throwIfAborted(signal) {
  if (!signal || !signal.aborted) return;
  const error = new Error('Client closed the connection.');
  error.code = 'aborted';
  throw error;
}

/**
 * One request to the model, whole or streamed. Returns `{ last, content,
 * calls, thinking }`, where `last` carries the counters.
 */
async function chatOnce(client, request, { onToken, signal }) {
  const response = await client.chat({ ...request, stream: Boolean(onToken) });
  const chunks = response && typeof response[Symbol.asyncIterator] === 'function' ? response : [response];
  const said = { last: {}, content: '', calls: [], thinking: '' };
  for await (const chunk of chunks) {
    // Leaving the loop is what tells the client library to stop the model.
    if (signal && signal.aborted) break;
    const message = (chunk && chunk.message) || {};
    said.last = chunk || {};
    if (typeof message.thinking === 'string') said.thinking = said.thinking || message.thinking;
    if (Array.isArray(message.tool_calls)) said.calls.push(...message.tool_calls.filter((call) => call && call.function));
    if (typeof message.content === 'string' && message.content) {
      said.content += message.content;
      if (onToken) onToken(message.content);
      if (said.content.length > MAX_ANSWER_CHARS) break;
    }
  }
  throwIfAborted(signal);
  return said;
}

/** The question asked and answered in one context window. */
async function converse({ question, source, lookups, config, runtimeConfig, model, disableThinking, clientFor, clock, record, onToken, onLookup, signal }) {
  const options = buildRuntimeOptions(runtimeConfig);
  const own = ownInstructions(config.systemPrompt);
  const extraTokens = (own.length + Math.max(0, question.length - ORDINARY_QUESTION_CHARS)) / PROSE_CHARS_PER_TOKEN;
  let room = Math.max(MIN_ROOM_CHARS, Math.floor((runtimeConfig.numCtx - options.num_predict - FIXED_TOKENS - extraTokens) * CHARS_PER_TOKEN));
  const tally = newTally();
  const made = [];
  const seen = new Set();

  const lookUp = async (name, args, more = {}) => {
    clock.left();
    const key = `${name} ${JSON.stringify(args)}`;
    const started = Date.now();
    let result = seen.has(key) ? 'Already looked up above. Use that result, or look for something else.' : await lookups.call(name, args, { signal: clock.signal });
    seen.add(key);
    if (result.length > room) result = `${result.slice(0, Math.max(0, room))}\n(no room for more)`;
    room -= result.length;
    made.push({ name, args, about: aboutCall(name, args), ...more, result, ms: Date.now() - started });
    record(made.at(-1));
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
  for (let rounds = 0; ; rounds += 1) {
    throwIfAborted(signal);
    // The last round has no tools, so it can only be an answer.
    const last = rounds >= MAX_ROUNDS || room <= 0;
    if (last) messages.push({ role: 'user', content: 'No more lookups. Answer the question now from what you found; write "not available" for the rest.' });
    const said = await chatOnce(
      clientFor(),
      {
        model,
        keep_alive: config.keepAlive,
        ...(disableThinking ? { think: false } : {}),
        messages: [...messages],
        ...(last ? {} : { tools: lookups.tools }),
        options
      },
      { onToken, signal }
    );
    tally.add(said.last);
    const calls = last ? [] : said.calls.slice(0, MAX_CALLS_PER_ROUND);

    if (calls.length === 0 && made.length === 1 && !last && !nudged && !/\d/.test(said.content)) {
      // An answer with nothing looked up and no figure in it: once, it is
      // sent back, as a small model sometimes says what it could look up.
      nudged = true;
      const asked = 'Look it up with the tools now, then answer.';
      messages.push({ role: 'assistant', content: said.content }, { role: 'user', content: asked });
      room -= said.content.length + asked.length;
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
        performance: tally.performance(),
        messages
      };
    }

    messages.push({ role: 'assistant', content: said.content, tool_calls: calls });
    // What it said stays in the prompt as much as what it found.
    room -= said.content.length + JSON.stringify(calls).length;
    for (const { function: call } of calls) {
      throwIfAborted(signal);
      const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
      onLookup(aboutCall(call.name, args));
      messages.push({ role: 'tool', tool_name: call.name, content: await lookUp(call.name, args) });
    }
  }
}

const isNoToolsError = (error) => /does not support tools/i.test(String(error && error.message));

/**
 * Answer a question by lookups.
 *
 * `onToken` gets the text as it is written; without it the answer comes whole.
 * `onLookup` is told of each lookup, and with '' when an answer is sent back:
 * either way, text streamed before it was not the answer.
 *
 * "Wait for an answer" covers the whole of it, the lookups too, however many
 * rounds it takes. Throws with code `no-lookups` when this setup cannot do them.
 *
 * What was looked up may have gone to the model server even when that attempt
 * came to nothing. So `lookups` in the result holds it all, with `earlier` on
 * what an attempt before the last one found, and a thrown error carries it too.
 */
async function askWithLookups(request, config, dependencies = {}) {
  requireAnswerable(request.prompt, config);
  if (config.backend === 'tensorrt-llm') throw noLookups(lookupProblem(config));
  const { signal } = request;
  // Fitting the model on the GPU is not part of the wait, as without lookups.
  await modelIsSettled();
  throwIfAborted(signal);

  const made = [];
  // One clock for all of it. What a lookup asks of a server ends when the time
  // is over or the client hangs up, by a signal of its own: the two are told apart.
  const limit = config.requestTimeoutMs;
  const deadline = limit > 0 ? Date.now() + limit : undefined;
  const ending = new AbortController();
  const end = () => ending.abort();
  let late = false;
  const timer = limit > 0 ? setTimeout(() => { late = true; end(); }, limit) : undefined;
  // As the other time limits here: none is a reason for the process to stay.
  if (timer) timer.unref();
  if (signal) signal.addEventListener('abort', end, { once: true });
  const clock = {
    signal: ending.signal,
    /** What is left, in ms, or undefined without a limit. Throws when nothing is. */
    left() {
      if (deadline === undefined) return undefined;
      const left = deadline - Date.now();
      if (late || left <= 0) throw createTimeoutError(limit);
      return left;
    }
  };
  try {
    return { ...(await answerByLookups(request, config, dependencies, { made, clock })), lookups: made };
  } catch (error) {
    if (made.length > 0 && error && typeof error === 'object') error.lookups = made;
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', end);
  }
}

async function answerByLookups({ prompt, source, signal, onToken, onLookup = () => {} }, config, dependencies, { made, clock }) {
  const question = requireAnswerable(prompt, config);
  const lookups = createLookups(source, dependencies);
  const clientFor = () => {
    const left = clock.left();
    return getOllamaClient(left === undefined ? config : { ...config, requestTimeoutMs: left }, dependencies);
  };

  const installed = await tryFetchInstalledModels(config, dependencies);
  const model = resolveInstalledModel(config.model, installed) || normalizeModelName(config.model);
  let runtimeConfig = resolveOffload(config);
  let shown = false;
  const showing = onToken && ((text) => {
    shown = true;
    onToken(text);
  });

  for (;;) {
    const problem = lookupProblem(runtimeConfig, model, installed);
    if (problem) throw noLookups(problem);
    try {
      return await converse({
        question, source, lookups, config, runtimeConfig, model,
        disableThinking: modelSupportsThinking(model, installed),
        clientFor, clock, record: (lookup) => made.push(lookup),
        onToken: showing, onLookup, signal
      });
    } catch (error) {
      if (signal && signal.aborted) throw error;
      // The time left was a round's limit, but the operator set the whole.
      if (isAbortError(error) || (error && error.code === 'timeout')) throw createTimeoutError(config.requestTimeoutMs);
      if (isNoToolsError(error)) throw noLookups(`${model} cannot call tools; gemma4 and qwen3.5 can`);
      // The listing was unreadable, so the tag could not be told; the way of
      // asking with ticked paths looks for it again.
      if (isMissingModelError(error, model)) throw noLookups(`${model} was not found on the model server`);
      const smaller = isOutOfMemoryError(error) ? shrinkForRetry(runtimeConfig) : undefined;
      if (!smaller) throw error;
      if (shown) onLookup('');
      for (const lookup of made) lookup.earlier = true;
      runtimeConfig = smaller;
    }
  }
}

module.exports = {
  LOOKUP_PROMPT,
  MAX_ROUNDS,
  MIN_LOOKUP_CTX,
  askWithLookups,
  describeLookups,
  lookupProblem,
  ownInstructions,
  startingPoint
};
