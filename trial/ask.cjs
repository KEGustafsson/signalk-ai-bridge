'use strict';

const { createBridgeService } = require('../lib/bridge-service.cjs');
const { normalizeHistoryConfig } = require('../lib/history-service.cjs');
const { answerClock, askWithLookups } = require('../lib/lookup-chat.cjs');

/**
 * The ways of asking that the trial compares, each through the plugin's own
 * code. Each returns `{ answer, seconds, promptTokens, answerTokens, rounds,
 * … }`, with `sent` and `leftOut` (readings that did not fit) for ticked data,
 * whatever is ticked, and `lookups` for the other.
 */

const seconds = (ms) => Number((ms / 1000).toFixed(1));

/** Adds up what Ollama reports about each request. */
function newTally() {
  const tally = { rounds: 0, promptTokens: 0, answerTokens: 0, promptMs: 0, answerMs: 0, largestPrompt: 0 };
  return {
    tally,
    add(response) {
      tally.rounds += 1;
      const prompt = Number(response.prompt_eval_count) || 0;
      tally.promptTokens += prompt;
      tally.largestPrompt = Math.max(tally.largestPrompt, prompt);
      tally.answerTokens += Number(response.eval_count) || 0;
      tally.promptMs += (Number(response.prompt_eval_duration) || 0) / 1e6;
      tally.answerMs += (Number(response.eval_duration) || 0) / 1e6;
    }
  };
}

/** The model client, with what each request cost added up. */
function counting(client) {
  const { tally, add } = newTally();
  return {
    tally,
    client: {
      chat: async (request) => {
        const response = await client.chat(request);
        add(response);
        return response;
      }
    }
  };
}

/**
 * A login for the history reader. It takes one address on this computer for its
 * own server, by a guessed port, and there uses this instead of the API key.
 */
function authHeadersFor(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** A history server given by address, as the plugin's lookups take one. */
function historyAt({ baseUrl, token = '', provider = '' }) {
  return {
    app: {},
    // Given for the trial, so it may be read wherever it is.
    config: normalizeHistoryConfig({ historyEnabled: true, historyDuration: 'P31D', historyServerUrl: baseUrl, historyApiKey: token, historyProvider: provider, historyTimeoutMs: 15000 }, {}),
    authHeaders: authHeadersFor(token)
  };
}

/** The tree as the plugin host presents it, for the plugin's own code. */
function appFor(tree) {
  return {
    selfId: typeof tree.uuid === 'string' ? tree.uuid : undefined,
    getSelfPath: (path) =>
      String(path)
        .split('.')
        .reduce((node, key) => (typeof node === 'object' && node !== null && Object.hasOwn(node, key) ? node[key] : undefined), tree)
  };
}

/** The ticked paths, sent along with the question. */
async function askTicked({ app, config, client, question }) {
  const counted = counting(client);
  const service = createBridgeService(app, { ollamaClient: counted.client });
  const started = Date.now();
  const result = await service.executeTool(
    { toolId: 'ask-vessel-ai', prompt: question },
    { ...config, lookups: false },
    { authHeaders: authHeadersFor(config.historyApiKey) }
  );
  if (result.type === 'error') throw new Error(result.error.message);
  const sent = result.requestMessages.at(-1).content;
  return {
    answer: String(result.response.answer ?? '').trim(),
    seconds: seconds(Date.now() - started),
    leftOut: Number((/(\d+) further path\(s\) omitted/.exec(sent) || [])[1] || 0),
    sent,
    ...counted.tally
  };
}

/**
 * Lookups: the model asks for what it needs, a round at a time. `clientFor`
 * gives a client whose requests end with the signal, as the plugin's own do.
 */
async function askLookingUp({ source, config, clientFor, question, fetchImpl }) {
  const started = Date.now();
  const record = { lookups: [], attempts: [] };
  const clock = answerClock(config.requestTimeoutMs);
  const counted = counting(clientFor(clock.signal));
  const { problem, answer } = await askWithLookups(
    { prompt: question, source, clock },
    config,
    { ollamaClient: counted.client, ...(fetchImpl ? { fetchImpl } : {}) },
    record
  ).finally(clock.stop);
  if (problem) throw new Error(`Lookups cannot be used: ${problem}.`);
  return {
    answer,
    seconds: seconds(Date.now() - started),
    lookups: record.lookups.filter((call) => !call.automatic && !call.earlier),
    ...counted.tally
  };
}

module.exports = { appFor, askLookingUp, askTicked, historyAt };
