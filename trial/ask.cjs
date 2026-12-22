'use strict';

const { buildRuntimeOptions } = require('../lib/ai-service.cjs');
const { createBridgeService } = require('../lib/bridge-service.cjs');
const { authHeadersFor, groupsOf } = require('./lookups.cjs');

/**
 * The ways of asking that the trial compares. Each returns
 * `{ answer, seconds, promptTokens, answerTokens, rounds, … }`, with `sent` and
 * `leftOut` (readings that did not fit) for the plugin's own way, whatever is
 * ticked, and `lookups` for the other.
 */

// Enough for "search, read, look at history" with one round to spare; a model
// still looking after that is going round in circles.
const MAX_ROUNDS = 4;
const MAX_CALLS_PER_ROUND = 4;
// As the plugin measures it: compact Signal K data is dense in tokens.
const CHARS_PER_TOKEN = 2.5;
// The instructions, the tool list and the question.
const FIXED_TOKENS = 1400;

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

const seconds = (ms) => Number((ms / 1000).toFixed(1));

/** Adds up what Ollama reports about each request. */
function newTally() {
  const tally = { promptTokens: 0, answerTokens: 0, promptMs: 0, answerMs: 0, largestPrompt: 0 };
  return {
    tally,
    add(response) {
      const prompt = Number(response.prompt_eval_count) || 0;
      tally.promptTokens += prompt;
      tally.largestPrompt = Math.max(tally.largestPrompt, prompt);
      tally.answerTokens += Number(response.eval_count) || 0;
      tally.promptMs += (Number(response.prompt_eval_duration) || 0) / 1e6;
      tally.answerMs += (Number(response.eval_duration) || 0) / 1e6;
    }
  };
}

/** Today's method: the plugin's own code, given the vessel as its host. */
async function askToday({ app, config, client, question }) {
  const { tally, add } = newTally();
  const counted = {
    chat: async (request) => {
      const response = await client.chat(request);
      add(response);
      return response;
    }
  };
  const service = createBridgeService(app, { ollamaClient: counted });
  const started = Date.now();
  const result = await service.executeTool({ toolId: 'ask-vessel-ai', prompt: question }, config, { authHeaders: authHeadersFor(config.historyApiKey) });
  if (result.type === 'error') throw new Error(result.error.message);
  const sent = result.requestMessages.at(-1).content;
  return {
    answer: String(result.response.answer ?? '').trim(),
    seconds: seconds(Date.now() - started),
    rounds: 1,
    leftOut: Number((/(\d+) further path\(s\) omitted/.exec(sent) || [])[1] || 0),
    sent,
    ...tally
  };
}

/** What the model is told without asking: enough to answer "where are we", and what else there is. */
function startingPoint(source, now = new Date()) {
  const wanted = ['name', 'navigation.state', 'navigation.position', 'navigation.speedOverGround', 'navigation.courseOverGroundTrue'];
  const known = wanted.map((path) => source.leaves.find((leaf) => leaf.path === path)).filter(Boolean);
  return [
    `Time now: ${now.toISOString()}`,
    ...known.map((leaf) => `${leaf.path}: ${leaf.text}`),
    `Active alarms: ${source.alarms.active.length || (source.alarms.normal > 0 ? 'none' : 'unknown')}`,
    `Readings that can be looked up: ${groupsOf(source.leaves)}`
  ].join('\n');
}

/** The lookup method: the model asks for what it needs, a round at a time. */
async function askWithLookups({ source, lookups, config, client, model, disableThinking, question }) {
  const { tally, add } = newTally();
  const options = buildRuntimeOptions(config);
  let room = Math.max(1500, Math.floor((config.numCtx - options.num_predict - FIXED_TOKENS) * CHARS_PER_TOKEN));
  // The first search is made for it, with the question's own words: a small
  // model asked to search sometimes says it has no way to, and stops there.
  // It finds nothing for a question in another language; the model, which can
  // translate, then has to ask in English.
  const begun = (await lookups.call('search_paths', { words: question })).slice(0, room);
  room -= begun.length;
  const messages = [
    { role: 'system', content: LOOKUP_PROMPT },
    {
      role: 'user',
      content:
        `${startingPoint(source)}\n\nQuestion: ${question}\n\n` +
        `A first search with the words of the question gave this. If it does not hold the answer, search again with other English words:\n${begun}`
    }
  ];
  const made = [];
  const seen = new Set();
  const started = Date.now();
  let answer = '';
  let rounds = 0;
  let nudged = false;

  for (;;) {
    // The last round has no tools, so it can only be an answer.
    const last = rounds >= MAX_ROUNDS || room <= 0;
    if (last) messages.push({ role: 'user', content: 'No more lookups. Answer the question now from what you found; write "not available" for the rest.' });
    const response = await client.chat({
      model,
      stream: false,
      keep_alive: config.keepAlive,
      ...(disableThinking ? { think: false } : {}),
      messages,
      ...(last ? {} : { tools: lookups.tools }),
      options
    });
    rounds += 1;
    add(response);
    const { message } = response;
    const calls = last ? [] : (message.tool_calls || []).slice(0, MAX_CALLS_PER_ROUND);
    if (calls.length === 0 && made.length === 0 && !last && !nudged && !/\d/.test(message.content || '')) {
      // An answer with nothing looked up and no figure in it: once, it is
      // sent back, as a small model sometimes says what it could look up.
      nudged = true;
      const asked = 'Look it up with the tools now, then answer.';
      messages.push({ role: 'assistant', content: message.content || '' }, { role: 'user', content: asked });
      room -= (message.content || '').length + asked.length;
      continue;
    }
    if (calls.length === 0) {
      answer = String(message.content || '').trim();
      break;
    }

    messages.push({ role: 'assistant', content: message.content || '', tool_calls: calls });
    // What it said stays in the prompt as much as what it found.
    room -= (message.content || '').length + JSON.stringify(calls).length;
    for (const call of calls) {
      const { name, arguments: args } = call.function;
      const key = `${name} ${JSON.stringify(args)}`;
      const at = Date.now();
      let result = seen.has(key) ? 'Already looked up above. Use that result, or look for something else.' : await lookups.call(name, args);
      seen.add(key);
      if (result.length > room) result = `${result.slice(0, Math.max(0, room))}\n(no room for more)`;
      room -= result.length;
      made.push({ name, args, result, ms: Date.now() - at });
      messages.push({ role: 'tool', tool_name: name, content: result });
    }
  }

  return { answer, seconds: seconds(Date.now() - started), rounds, lookups: made, ...tally };
}

module.exports = { LOOKUP_PROMPT, MAX_ROUNDS, askToday, askWithLookups, startingPoint };
