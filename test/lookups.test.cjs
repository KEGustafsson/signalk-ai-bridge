'use strict';

const assert = require('node:assert/strict');
const { afterEach, describe, it } = require('node:test');
const createPlugin = require('../index.cjs');
const { DEFAULT_SYSTEM_PROMPT, normalizeAiConfig, whileModelIsStable } = require('../lib/ai-service.cjs');
const { resetOffloadState, restoreOffloadState } = require('../lib/gpu-offload.cjs');
const { startingPoint } = require('../lib/lookup-chat.cjs');
const { createLookups } = require('../lib/lookups.cjs');
const { alarmsOf, findingsOf, leavesOf, selfTree } = require('../lib/vessel-readings.cjs');

const at = () => new Date().toISOString();
const leaf = (value, units, more = {}) => ({ value, timestamp: at(), $source: 'n2k.1', ...(units ? { meta: { units } } : {}), ...more });

/** A small boat, as the server's data model holds it. */
function boat() {
  return {
    uuid: 'urn:mrn:signalk:uuid:1',
    name: 'Testing',
    navigation: { speedOverGround: leaf(3.2, 'm/s'), position: leaf({ latitude: 60.1052, longitude: 24.9384 }) },
    electrical: { batteries: { house: { voltage: leaf(12.94, 'V'), current: leaf(-8.3, 'A') } } },
    tanks: { fuel: { main: { currentLevel: leaf(0.41, 'ratio') } } },
    galley: { oven: { temperature: leaf(453.15, 'K') } },
    notifications: {
      bilge: leaf({ state: 'alarm', message: 'Bilge water high', method: ['visual'] }),
      depth: leaf({ state: 'normal', message: '' })
    }
  };
}

const read = (tree, path) => path.split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), tree);
const hostOf = (tree) => ({ selfId: tree.uuid, getSelfPath: (path) => read(tree, path), signalk: { self: tree }, config: { settings: { port: 3999 } } });
const call = (name, args = {}) => ({ tool_calls: [{ function: { name, arguments: args } }] });

const GEMMA = { name: 'gemma4:e2b-it-qat', details: { family: 'gemma4' }, capabilities: ['completion', 'tools', 'thinking'] };

/** An Ollama that gives the replies in turn, streamed when asked to; an Error is thrown. */
function model(replies, models = [GEMMA]) {
  const sent = [];
  return {
    sent,
    models,
    chat: async (request) => {
      sent.push(structuredClone(request));
      const reply = replies[Math.min(sent.length, replies.length) - 1];
      if (reply instanceof Error) throw reply;
      const done = { model: request.model, created_at: at(), prompt_eval_count: 100, eval_count: 10, eval_duration: 1e9 };
      if (!request.stream) return { ...done, message: { role: 'assistant', content: '', ...reply } };
      return (async function* stream() {
        for (const word of (reply.content || '').split(/(?<= )/).filter(Boolean)) yield { message: { role: 'assistant', content: word } };
        yield { ...done, message: { role: 'assistant', content: '', ...(reply.tool_calls ? { tool_calls: reply.tool_calls } : {}) } };
      })();
    }
  };
}

const started = [];
afterEach(() => {
  started.splice(0).forEach((plugin) => plugin.stop());
  resetOffloadState();
});

/** The plugin, started with lookups on, and its routes. */
function plugin(ollamaClient, { options = {}, answers = {}, tree = boat(), fetchImpl = async () => new Response('', { status: 404 }) } = {}) {
  const made = createPlugin(hostOf(tree), {
    ollamaClient,
    fetchImpl: async (url, init) =>
      String(url).endsWith('/api/tags') ? new Response(JSON.stringify({ models: ollamaClient.models })) : fetchImpl(url, init)
  });
  const routes = {};
  made.registerWithRouter({ get: (path, handler) => (routes[path] = handler), post: (path, handler) => (routes[path] = handler) });
  made.start({ ...options, aiModel: { warmupOnStart: false, ...options.aiModel }, answers: { lookups: true, ...answers } });
  started.push(made);
  return async (path, body, headers = {}, req = { body, headers }, more = {}) => {
    const lines = [];
    const res = {
      statusCode: 200, writableEnded: false,
      on() {}, off() {}, setHeader() {},
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; },
      write(line) { lines.push(JSON.parse(line)); },
      end() { this.writableEnded = true; },
      ...more
    };
    await routes[path](req, res);
    return { status: res.statusCode, body: res.body, lines };
  };
}
const ask = (request, prompt) => request('/bridge/execute', { toolId: 'ask-vessel-ai', prompt }).then(({ body }) => body);

describe('lookups in the plugin', () => {
  it('answers from a reading nobody ticked, and shows what was looked up', async () => {
    const client = model([call('read_values', { paths: ['tanks.fuel'] }), { content: 'The fuel tank is at 41%.' }]);
    const result = await ask(plugin(client), 'Do we have enough diesel?');
    assert.equal(result.response.answer, 'The fuel tank is at 41%.');
    assert.deepEqual(result.lookups.map(({ name, about, automatic }) => [name, about, automatic]), [
      ['search_paths', 'Do we have enough diesel?', true],
      ['read_values', 'tanks.fuel', undefined]
    ]);
    assert.match(result.lookups[1].result, /tanks\.fuel\.main\.currentLevel: 41%/);
    assert.equal(result.lookupsNotUsed, undefined);
    // What was sent is shown whole: the request to look, and what came back.
    // In the roles a panel loaded before an update knows, too.
    assert.deepEqual(result.requestMessages.map(({ role }) => role), ['system', 'user', 'assistant', 'user']);
    assert.match(result.requestMessages[2].content, /^\[looks up: /);
    assert.match(result.requestMessages[3].content, /^\[found by [a-z_]+\]\n/);
    assert.match(result.requestMessages[2].content, /looks up: read_values/);
    // Both rounds are counted; the answer's own length is told apart.
    assert.deepEqual(result.response.usage, { promptTokens: 200, completionTokens: 20, totalTokens: 220, answerTokens: 10 });
    assert.equal(client.sent[0].think, false);
    assert.equal(client.sent[0].model, 'gemma4:e2b-it-qat');
  });

  it('is off until switched on', async () => {
    const client = model([{ content: '6.2 knots.' }]);
    const request = plugin(client, { answers: { lookups: undefined } });
    const result = await ask(request, 'How fast?');
    assert.equal(result.lookups, undefined);
    assert.equal(client.sent[0].tools, undefined);
    assert.deepEqual((await request('/ai/status')).body.lookups, { enabled: false });
  });

  it('streams the answer, and says what is being looked up on the way', async () => {
    const client = model([{ content: 'Let me look. ', ...call('list_alarms') }, { content: 'The bilge water is high.' }]);
    const { lines } = await plugin(client)('/bridge/stream', { toolId: 'ask-vessel-ai', prompt: 'Any 1 alarm?' });
    const kinds = lines.map(({ type, text }) => `${type}${type === 'lookup' ? `:${text}` : ''}`);
    assert.ok(kinds.indexOf('lookup:active alarms') > kinds.indexOf('token'), kinds.join());
    // From the last lookup on, the text is the answer.
    const answer = lines.slice(kinds.lastIndexOf('lookup:active alarms') + 1).filter(({ type }) => type === 'token').map(({ text }) => text).join('');
    assert.equal(answer, 'The bilge water is high.');
    assert.equal(lines.at(-1).response.answer, answer);
    assert.match(lines.at(-1).lookups[1].result, /1 active, 1 normal:\nalarm: Bilge water high/);
  });

  it('answers /ai/query the same way', async () => {
    const { status, body } = await plugin(model([{ content: '12.94 V' }]))('/ai/query', { prompt: 'House battery voltage?' });
    assert.equal(status, 200);
    assert.equal(body.answer, '12.94 V');
    assert.equal(body.messages, undefined);
  });

  it('uses the ticked paths, and says why, when lookups cannot be done', async () => {
    const cases = [
      [model([{ content: 'ok 1' }], [{ ...GEMMA, capabilities: ['completion'] }]), {}, /cannot call tools/],
      [model([{ content: 'ok 1' }], []), {}, /was not found in Ollama's model list/],
      // An older Ollama does not list what a model can do, and this one does not tell it when asked either.
      [model([{ content: 'ok 1' }], [{ name: GEMMA.name, details: GEMMA.details }]), {}, /does not say whether gemma4:e2b-it-qat can call tools/],
      [model([{ content: 'ok 1' }]), { advanced: { numCtx: 2048 } }, /context window is 2048 tokens/],
      [model([{ content: 'ok 1' }]), { advanced: { numCtx: 4096 } }, /leave no room for lookups in a context window of 4096 tokens/, `How fast? ${'Please. '.repeat(480)}`]
    ];
    for (const [client, options, why, question = 'How fast?'] of cases) {
      const result = await ask(plugin(client, { options }), question);
      assert.equal(result.response && result.response.answer, 'ok 1', JSON.stringify(result));
      assert.match(result.lookupsNotUsed, why);
      // Nothing went to the model on the way there.
      assert.equal(client.sent.length, 1);
      assert.equal(client.sent[0].tools, undefined);
      assert.equal(result.lookups, undefined);
      assert.ok('navigation.speedOverGround' in result.context.selectedData);
    }
    const request = plugin(cases[0][0]);
    const { lookups } = (await request('/ai/status')).body;
    assert.equal(lookups.enabled, true);
    assert.match(lookups.problem, /cannot call tools/);
  });

  it('asks an Ollama that does not list what a model can do about that model', async () => {
    const asked = [];
    const fetchImpl = async (url, init) => {
      asked.push([url.replace(/^.*(?=\/api)/, ''), JSON.parse(init.body)]);
      return new Response(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'] }));
    };
    const client = model([{ content: '12.94 V' }], [{ name: GEMMA.name, details: GEMMA.details }]);
    const request = plugin(client, { fetchImpl });
    for (let times = 0; times < 2; times += 1) {
      const result = await ask(request, 'House battery voltage?');
      assert.equal(result.lookupsNotUsed, undefined);
      assert.ok(client.sent[times].tools);
      assert.equal(client.sent[times].think, false);
    }
    assert.deepEqual(asked, [['/api/show', { model: GEMMA.name }]]);
  });

  it('tries again smaller when the GPU is out of memory', async () => {
    const client = model([new Error('CUDA error: out of memory'), { content: '12.94 V' }]);
    const result = await ask(plugin(client), 'House battery voltage?');
    assert.equal(result.response.answer, '12.94 V');
    assert.deepEqual(client.sent.map(({ options }) => options.num_ctx), [8192, 4096]);
    assert.ok(client.sent[1].tools);
  });

  it("keeps the operator's own instructions, without the default's", async () => {
    const system = async (systemPrompt) => {
      const client = model([{ content: '12.94 V' }]);
      await ask(plugin(client, { answers: { systemPrompt } }), 'House battery voltage?');
      return client.sent[0].messages[0].content;
    };
    const added = await system(`${DEFAULT_SYSTEM_PROMPT} Always answer in Finnish.`);
    assert.match(added, /own instructions:\nAlways answer in Finnish\.$/);
    assert.doesNotMatch(added, /Use only the provided Signal K context/);
    assert.match(await system('Talk like a pilot.'), /own instructions:\nTalk like a pilot\.$/);
    assert.doesNotMatch(await system(DEFAULT_SYSTEM_PROMPT), /own instructions/);
  });

  it('counts the wait over all rounds, not one by one', async () => {
    const slow = model([call('list_alarms'), call('list_alarms')]);
    const { chat } = slow;
    slow.chat = async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return chat(request);
    };
    const result = await ask(plugin(slow, { answers: { requestTimeoutMs: 50 } }), 'Any alarms?');
    assert.equal(result.type, 'error');
    assert.equal(result.error.code, 'timeout');
    assert.match(result.error.message, /after 50 ms/);
    assert.ok(slow.sent.length < 4, `${slow.sent.length} rounds`);
  });

  it('ends a history server that does not answer, or stops halfway, when the wait is over', async () => {
    const silent = ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    // As fetch does it: the abort ends the body too.
    const halfway = async ({ signal }) =>
      new Response(new ReadableStream({
        start(body) {
          body.enqueue(new TextEncoder().encode('{"values":['));
          signal.addEventListener('abort', () => body.error(signal.reason));
        }
      }));
    for (const reply of [silent, halfway]) {
      let asked = 0;
      const fetchImpl = (_url, init) => {
        asked += 1;
        return reply(init);
      };
      const client = model([call('get_history', { path: 'electrical.batteries.house' }), { content: 'Down.' }]);
      // No limit of its own on history, and a caller that cannot hang up.
      const request = plugin(client, { fetchImpl, answers: { requestTimeoutMs: 80 }, options: { history: { historyEnabled: true, historyTimeoutMs: 0 } } });
      // Stands in for the open connection: the limit alone does not keep the process going.
      const asking = ask(request, 'Battery trend?');
      let open;
      const result = await Promise.race([asking, new Promise((resolve) => (open = setTimeout(resolve, 2000, 'still waiting')))]).finally(() => clearTimeout(open));
      assert.equal(result.error && result.error.code, 'timeout', String(result));
      // The group has two paths; the second is not asked for any more.
      assert.equal(asked, 1);
      assert.equal(client.sent.length, 1);
      // What was looked up by then is still told.
      assert.deepEqual(result.lookups.map(({ name }) => name), ['search_paths', 'get_history']);
    }
  });

  it('has one clock, which starts once the model is settled on the GPU', async () => {
    const fetchImpl = (url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const client = model([call('get_history', { path: 'electrical.batteries.house.voltage' }), { content: 'Down.' }]);
    const request = plugin(client, { fetchImpl, answers: { requestTimeoutMs: 100 }, options: { history: { historyEnabled: true, historyTimeoutMs: 0 } } });
    let settled;
    const settling = whileModelIsStable(() => new Promise((resolve) => (settled = resolve)));
    const open = setTimeout(() => {}, 5000);
    const asking = ask(request, 'Battery trend?');
    // Most of the wait goes by before it starts: it must not count for one and not for the other.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(client.sent.length, 0);
    const from = Date.now();
    settled();
    await settling;
    const result = await asking.finally(() => clearTimeout(open));
    assert.equal(result.error && result.error.code, 'timeout', JSON.stringify(result.response));
    assert.ok(Date.now() - from >= 95, `${Date.now() - from} ms`);
    assert.equal(client.sent.length, 1);
  });

  it('gives an answer that starts again its four rounds anew', async () => {
    const words = ['speed', 'battery', 'fuel', 'oven'].map((word) => call('search_paths', { words: word }));
    const client = model([...words.slice(0, 3), new Error('CUDA error: out of memory'), ...words, { content: '6.2 knots' }]);
    const { response, lookups } = await ask(plugin(client), 'How fast?');
    assert.equal(response.answer, '6.2 knots');
    // Four with tools, and one that can only answer.
    assert.deepEqual(client.sent.map(({ tools }) => Boolean(tools)), [true, true, true, true, true, true, true, true, false]);
    assert.deepEqual(lookups.map(({ earlier }) => Boolean(earlier)), [...Array(4).fill(true), ...Array(5).fill(false)]);
  });

  it('keeps what an attempt that failed had looked up', async () => {
    const memory = new Error('CUDA error: out of memory');
    const again = model([call('list_alarms'), memory, { content: '12.94 V' }]);
    const retried = await ask(plugin(again), 'House battery voltage?');
    assert.equal(retried.response.answer, '12.94 V');
    assert.deepEqual(retried.lookups.map(({ name, earlier }) => [name, earlier]), [['search_paths', true], ['list_alarms', true], ['search_paths', undefined]]);

    // No room for lookups in less than this: smaller batches, then an error, never the ticked paths halfway.
    const small = model([call('list_alarms'), memory]);
    const failed = await ask(plugin(small, { options: { advanced: { numCtx: 4096, numBatch: 128 } } }), 'How fast?');
    assert.match(failed.error.message, /ran out of memory even after retrying smaller \(context window 4096, .*switch off "Let the model look up readings"/);
    assert.ok(small.sent.length > 2);
    assert.ok(small.sent.every(({ tools, options }) => tools && options.num_ctx === 4096));
    assert.deepEqual(failed.lookups.slice(0, 3).map(({ name, earlier }) => [name, earlier]), [['search_paths', true], ['list_alarms', true], ['search_paths', true]]);
  });

  it('tells how a history lookup went to the one who asked, and to nobody else', async () => {
    const path = 'electrical.batteries.house.voltage';
    let reply = () => new Response(JSON.stringify({ values: [{ path, method: 'average' }], data: [[at(), 13.4], [at(), 12.9]] }));
    const request = plugin(
      model([call('get_history', { path }), { content: 'Down 0.5 V.' }, call('get_history', { path }), { content: 'Not available.' }, { content: '12.94 V' }]),
      { fetchImpl: async () => reply(), options: { history: { historyEnabled: true } } }
    );
    const { historyFetch: read } = await ask(request, 'Battery trend?');
    assert.deepEqual([read.ok, read.seriesCount, read.requestedPaths], [true, 1, [path]]);
    reply = () => new Response('', { status: 404 });
    const { historyFetch: missing } = await ask(request, 'Battery trend?');
    assert.equal(missing.ok, false);
    assert.equal(typeof missing.message, 'string');
    // Neither a later question nor the status has it.
    assert.equal((await ask(request, 'House battery voltage?')).historyFetch, undefined);
    assert.equal((await request('/ai/status')).body.history.lastFetch, undefined);
  });

  it('says so when there is history, but not in numbers', async () => {
    const tree = boat();
    tree.navigation.state = leaf('motoring');
    const fetchImpl = async () => new Response(JSON.stringify({ values: [{ path: 'navigation.state', method: 'last' }], data: [[at(), 'anchored'], [at(), 'motoring']] }));
    const { lookups } = await ask(plugin(model([call('get_history', { path: 'navigation.state' }), { content: 'Not available.' }]), { tree, fetchImpl, options: { history: { historyEnabled: true } } }), 'When did we leave?');
    assert.match(lookups[1].result, /^navigation\.state: There is history, but not in numbers/);
  });

  it('shows everything that was sent, also by an attempt that failed', async () => {
    const memory = new Error('CUDA error: out of memory');
    const roles = ({ requestMessages }) => requestMessages.map(({ role }) => role);
    const failed = await ask(plugin(model([call('list_alarms'), new Error('connection reset')])), 'How fast?');
    assert.equal(failed.type, 'error');
    assert.deepEqual(roles(failed), ['system', 'user', 'assistant', 'user']);
    assert.match(failed.requestMessages[1].content, /60\.1/);
    const retried = await ask(plugin(model([call('list_alarms'), memory, { content: '6.2 knots' }])), 'How fast?');
    assert.equal(retried.response.answer, '6.2 knots');
    assert.deepEqual(roles(retried), ['system', 'user', 'assistant', 'user', 'system', 'user']);
  });

  it('looks nothing more up once the plugin has stopped', async () => {
    let reply;
    const waiting = new Promise((resolve) => (reply = resolve));
    const asked = [];
    const client = model([{ content: 'Never.' }]);
    let begun;
    const under = new Promise((resolve) => (begun = resolve));
    client.chat = async () => {
      begun();
      return waiting;
    };
    const request = plugin(client, { fetchImpl: async (url) => asked.push(url), options: { history: { historyEnabled: true } } });
    const asking = ask(request, 'Battery trend?');
    await under;
    started.at(-1).stop();
    started.at(-1).start({ aiModel: { warmupOnStart: false }, answers: { lookups: true } });
    reply({ message: { role: 'assistant', content: '', ...call('get_history', { path: 'electrical.batteries.house.voltage' }) } });
    const { error, lookups } = await asking;
    assert.deepEqual([error.code, error.message], ['disabled', 'AI Bridge stopped or restarted before the answer was ready. Ask again.']);
    assert.deepEqual(lookups.map(({ name }) => name), ['search_paths']);
    assert.deepEqual(asked, []);
  });

  it('sends nothing for a question that was still being prepared when the plugin stopped', async () => {
    let reply;
    const waiting = new Promise((resolve) => (reply = resolve));
    let begun;
    const under = new Promise((resolve) => (begun = resolve));
    const asked = [];
    const client = model([{ content: 'Never.' }], [{ name: GEMMA.name, details: GEMMA.details }]);
    const request = plugin(client, {
      options: { history: { historyEnabled: true } },
      fetchImpl: async (url) => {
        if (!String(url).endsWith('/api/show')) return asked.push(url);
        begun();
        return waiting;
      }
    });
    const asking = ask(request, 'Battery trend?');
    await under;
    started.at(-1).stop();
    // It cannot call tools, which on its own means the ticked paths.
    reply(new Response(JSON.stringify({ capabilities: ['completion'] })));
    assert.equal((await asking).error.code, 'disabled');
    assert.deepEqual([asked, client.sent], [[], []]);
  });

  it('counts the preparing in the wait', async () => {
    const client = model([{ content: 'Never.' }], [{ name: GEMMA.name, details: GEMMA.details }]);
    // Ollama does not get round to saying what the model can do.
    const request = plugin(client, { answers: { requestTimeoutMs: 80 }, fetchImpl: () => new Promise(() => {}) });
    let open;
    const result = await Promise.race([ask(request, 'How fast?'), new Promise((resolve) => (open = setTimeout(resolve, 2000, 'still waiting')))]).finally(() => clearTimeout(open));
    assert.equal(result.error && result.error.code, 'timeout', String(result));
    assert.equal(client.sent.length, 0);
  });

  it('does not start the wait again when it goes over to the ticked paths', async () => {
    const later = (ms, value) => new Promise((resolve) => setTimeout(resolve, ms, value));
    const client = model([{ content: 'Too late.' }], [{ name: GEMMA.name, details: GEMMA.details }]);
    const { chat } = client;
    client.chat = async (request) => later(150, await chat(request));
    const fetchImpl = () => later(100, new Response(JSON.stringify({ capabilities: ['completion'] })));
    // Each fits in the wait, both together do not.
    const result = await ask(plugin(client, { answers: { requestTimeoutMs: 200 }, fetchImpl }), 'How fast?');
    assert.equal(client.sent.length, 1);
    assert.equal(result.error && result.error.code, 'timeout', JSON.stringify(result.response));
    assert.match(result.error.message, /200 ms/);
  });

  it('ends a TensorRT request too, whole or streamed, that stalls before its headers or after', async () => {
    for (const route of ['/bridge/execute', '/bridge/stream']) {
      for (const headers of [false, true]) {
        let ended = 0;
        const fetchImpl = (url, { signal }) => {
          if (!String(url).endsWith('/chat/completions')) return Promise.resolve(new Response(JSON.stringify({ data: [{ id: 'gemma' }] })));
          return new Promise((resolve, reject) => {
            const body = new ReadableStream({ cancel: () => { ended += 1; } });
            if (headers) resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
            else signal.addEventListener('abort', () => { ended += 1; reject(signal.reason); });
          });
        };
        const request = plugin(model([]), { fetchImpl, options: { aiModel: { backend: 'tensorrt-llm', baseUrl: 'http://tensorrt.test:8000', model: 'gemma' } } });
        const asking = request(route, { toolId: 'ask-vessel-ai', prompt: 'How fast?' });
        await new Promise((resolve) => setTimeout(resolve, 30));
        started.at(-1).stop();
        const { body, lines } = await asking;
        const result = body || lines.at(-1);
        assert.equal(result.error.code, 'disabled', `${route} ${JSON.stringify(result)}`);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(ended, 1, `${route}, ${headers ? 'after' : 'before'} its headers`);
      }
    }
  });

  it('lets go of a question at once when the plugin stops while the model is being fitted', async () => {
    const client = model([{ content: 'Never.' }]);
    const request = plugin(client);
    let settled;
    const settling = whileModelIsStable(() => new Promise((resolve) => (settled = resolve)));
    const asking = ask(request, 'How fast?');
    await new Promise((resolve) => setImmediate(resolve));
    started.at(-1).stop();
    let open;
    const result = await Promise.race([asking, new Promise((resolve) => (open = setTimeout(resolve, 1000, 'still waiting')))]).finally(() => clearTimeout(open));
    settled();
    await settling;
    assert.equal(result.error && result.error.code, 'disabled', String(result));
    assert.equal(client.sent.length, 0);
  });

  it('waits for a re-tune between two rounds, and starts again when something else fits', async () => {
    for (const numCtx of [8192, 6144, 2048]) {
      const client = model([call('list_alarms'), { content: '12.94 V' }]);
      const { chat } = client;
      let settle;
      let settling;
      client.chat = async (request) => {
        const reply = await chat(request);
        // An operator tunes the GPU again while the first round is answered.
        settling ??= whileModelIsStable(() => new Promise((resolve) => (settle = resolve)));
        return reply;
      };
      const asking = ask(plugin(client), 'House battery voltage?');
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(client.sent.length, 1, 'not while the model is unloaded');
      const config = normalizeAiConfig({}, {});
      if (numCtx !== 8192) restoreOffloadState(config, { numCtx });
      settle();
      await settling;
      const { response, error, lookups } = await asking;
      if (numCtx === 2048) {
        assert.match(error.message, /fitted on the GPU again meanwhile, and now the context window is 2048 tokens/);
        assert.equal(client.sent.length, 1);
        continue;
      }
      assert.equal(response.answer, '12.94 V');
      assert.deepEqual(client.sent.map(({ options }) => options.num_ctx), [8192, numCtx]);
      assert.deepEqual(lookups.map(({ earlier }) => Boolean(earlier)), numCtx === 8192 ? [false, false] : [true, true, false]);
    }
  });

  it('takes the new fit when a re-tune ends while the question is being prepared', async () => {
    let answer;
    let begun;
    const under = new Promise((resolve) => (begun = resolve));
    const client = model([{ content: '12.94 V' }], [{ name: GEMMA.name, details: GEMMA.details }]);
    const request = plugin(client, {
      fetchImpl: () => new Promise((resolve) => {
        begun();
        answer = () => resolve(new Response(JSON.stringify({ capabilities: ['completion', 'tools'] })));
      })
    });
    const asking = ask(request, 'House battery voltage?');
    await under;
    restoreOffloadState(normalizeAiConfig({}, {}), { numCtx: 6144 });
    answer();
    assert.equal((await asking).response.answer, '12.94 V');
    assert.deepEqual(client.sent.map(({ options }) => options.num_ctx), [6144]);
  });

  it('ends the model request with lookups off too when the plugin stops', async () => {
    for (const route of ['/bridge/execute', '/bridge/stream']) {
      let ended = 0;
      let begun;
      const under = new Promise((resolve) => (begun = resolve));
      const fetchImpl = (_url, { signal }) => new Promise((_resolve, reject) => {
        begun();
        signal.addEventListener('abort', () => { ended += 1; reject(signal.reason); });
      });
      const request = plugin({ models: [GEMMA] }, { fetchImpl, answers: { lookups: false, requestTimeoutMs: 0 } });
      const asking = request(route, { toolId: 'ask-vessel-ai', prompt: 'How fast?' });
      await under;
      started.at(-1).stop();
      const { body, lines } = await asking;
      assert.equal((body || lines.at(-1)).error.code, 'disabled', route);
      assert.equal(ended, 1, route);
    }
  });

  it('takes a lookup without a name for the mistake it is', async () => {
    for (const name of ['', undefined]) {
      const { response, requestMessages } = await ask(plugin(model([call(name), { content: '6.2 knots' }])), 'How fast?');
      assert.equal(response.answer, '6.2 knots');
      assert.deepEqual(requestMessages.map(({ role }) => role), ['system', 'user', 'assistant', 'user']);
      assert.match(requestMessages[3].content, /^\[found by a lookup without a name\]\nThere is no tool/);
    }
  });

  it('stops a model that asks for lookups without end', async () => {
    let chunks = 0;
    const client = model([{}, { content: '6.2 knots' }]);
    const { chat } = client;
    client.chat = async (request) => {
      const reply = await chat(request);
      if (client.sent.length > 1) return reply;
      return (async function* endless() {
        while (chunks < 5000) {
          chunks += 1;
          yield { message: { role: 'assistant', content: '', ...call('search_paths', { words: `speed ${'x'.repeat(1000)}` }) } };
        }
      })();
    };
    const { lines } = await plugin(client)('/bridge/stream', { toolId: 'ask-vessel-ai', prompt: 'How fast?' });
    assert.equal(lines.at(-1).response.answer, '6.2 knots');
    assert.ok(chunks < 300, `${chunks} chunks`);
  });

  it('keeps what the model says and asks for inside the context window', async () => {
    const long = 'speed '.repeat(5000);
    for (const reply of [call('search_paths', { words: long }), { ...call('list_alarms'), content: long }]) {
      const client = model([reply, { content: '6.2 knots' }]);
      const result = await ask(plugin(client), 'How fast?');
      assert.equal(result.response.answer, '6.2 knots');
      const [, second] = client.sent;
      // All of it, at 2.5 characters a token, beside the 2048 kept for the answer.
      assert.ok(JSON.stringify(second.messages).length / 2.5 < 8192 - 2048, `${JSON.stringify(second.messages).length} characters`);
      // No room is left, so this round can only answer.
      assert.equal(second.tools, undefined);
    }
  });

  it('answers with the settings there are once the whole question is in', async () => {
    const late = () => {
      let send;
      const waiting = new Promise((resolve) => (send = resolve));
      const req = { headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(await waiting)); } };
      return { req, send: () => send({ toolId: 'ask-vessel-ai', prompt: 'How fast?' }) };
    };
    for (const route of ['/bridge/execute', '/bridge/stream', '/ai/query']) {
      const client = model([{ content: '6.2 knots' }]);
      const request = plugin(client);
      const [stopped, restarted] = [late(), late()];
      const first = request(route, undefined, {}, stopped.req);
      started.at(-1).stop();
      stopped.send();
      assert.equal((await first).status, 503, route);
      assert.equal(client.sent.length, 0);

      started.at(-1).start({ aiModel: { warmupOnStart: false }, answers: { lookups: true } });
      const second = request(route, undefined, {}, restarted.req);
      started.at(-1).stop();
      started.at(-1).start({ aiModel: { warmupOnStart: false }, answers: { lookups: false } });
      restarted.send();
      assert.equal((await second).status, 200, route);
      // With the new settings: no lookups.
      assert.deepEqual(client.sent.map(({ tools }) => tools), [undefined]);
    }
  });

  it('streams the whole error when the plugin stops before the first word', async () => {
    let begun;
    const under = new Promise((resolve) => (begun = resolve));
    let reply;
    const client = model([]);
    client.chat = () => {
      begun();
      return new Promise((resolve) => (reply = resolve));
    };
    const request = plugin(client);
    const asking = request('/bridge/stream', { toolId: 'ask-vessel-ai', prompt: 'How fast?' });
    await under;
    started.at(-1).stop();
    reply({ message: { role: 'assistant', content: '' } });
    const { status, body } = await asking;
    assert.deepEqual([status, body.type, body.error.code], [503, 'error', 'disabled']);
    assert.deepEqual(body.lookups.map(({ name }) => name), ['search_paths']);
    assert.deepEqual(body.requestMessages.map(({ role }) => role), ['system', 'user']);
  });

  it('ends the model request of a client that hangs up with lookups off too', async () => {
    for (const [route, body] of [['/ai/query', { prompt: 'How fast?' }], ['/bridge/execute', { toolId: 'ask-vessel-ai', prompt: 'How fast?' }], ['/bridge/stream', { toolId: 'ask-vessel-ai', prompt: 'How fast?' }]]) {
      for (const when of ['before', 'during']) {
        const listeners = new Set();
        const hangUp = () => listeners.forEach((onClose) => onClose());
        let sent = 0;
        let ended = 0;
        const fetchImpl = async (url, { signal } = {}) => {
          if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: [GEMMA] }));
          if (String(url).includes('/history/')) {
            hangUp();
            return new Response('', { status: 404 });
          }
          sent += 1;
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => { ended += 1; reject(signal.reason); });
            setImmediate(hangUp);
          });
        };
        // The history is read first, so a client can be gone before the model is asked.
        const request = plugin({ models: [GEMMA] }, { fetchImpl, answers: { lookups: false }, options: { history: { historyEnabled: when === 'before' } } });
        await request(route, body, {}, undefined, { on: (event, listener) => event === 'close' && listeners.add(listener), off: (_event, listener) => listeners.delete(listener) });
        assert.deepEqual([sent, ended], when === 'before' ? [0, 0] : [1, 1], `${route}, ${when}`);
      }
    }
  });

  it('ends a model server that stops halfway through an error when the wait is over', async () => {
    const fetchImpl = async (url, { signal } = {}) => {
      if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: [GEMMA] }));
      return new Response(new ReadableStream({ start: (body) => signal.addEventListener('abort', () => body.error(signal.reason)) }), { status: 500 });
    };
    const made = createPlugin(hostOf(boat()), { fetchImpl });
    const routes = {};
    made.registerWithRouter({ get() {}, post: (path, handler) => (routes[path] = handler) });
    made.start({ aiModel: { warmupOnStart: false }, answers: { lookups: true, requestTimeoutMs: 100 } });
    started.push(made);
    const open = setTimeout(() => {}, 5000);
    const from = Date.now();
    const result = await new Promise((resolve) => {
      routes['/bridge/execute']({ body: { toolId: 'ask-vessel-ai', prompt: 'How fast?' }, headers: {} }, { status() { return this; }, json: resolve, setHeader() {} });
    }).finally(() => clearTimeout(open));
    assert.equal(result.error.code, 'timeout', JSON.stringify(result));
    // An error's own two seconds do not come on top.
    assert.ok(Date.now() - from < 1500, `${Date.now() - from} ms`);
  });

  it('reads history only while the operator has switched it on, here or on another server', async () => {
    const asked = [];
    const fetchImpl = async (url, init) => {
      const { origin, searchParams } = new URL(url);
      const headers = new Headers(init.headers);
      asked.push({ origin, login: headers.get('cookie') || headers.get('authorization'), seconds: (Date.parse(searchParams.get('to')) - Date.parse(searchParams.get('from'))) / 1000 });
      return new Response(JSON.stringify({ values: [{ path: 'electrical.batteries.house.voltage', method: 'average' }], data: [[at(), 13.4], [at(), 12.9]] }));
    };
    const look = async (history, options = {}) => {
      const request = plugin(model([call('get_history', { path: 'electrical.batteries.house.voltage' }), { content: 'Down 0.5 V.' }]), { fetchImpl, options: { history, ...options } });
      const { body } = await request('/bridge/execute', { toolId: 'ask-vessel-ai', prompt: 'Battery trend?' }, { cookie: 'JAUTHENTICATION=me' });
      return body.lookups[1].result;
    };
    const elsewhere = { historyServerUrl: 'https://nas.local:3443', historyApiKey: 'key' };
    for (const history of [{}, elsewhere]) {
      assert.match(await look(history), /History is switched off: turn on "Include recent history"/);
      // Nor where it would not be read without lookups: only wildcards ticked, and no path chosen.
      assert.match(await look({ ...history, historyEnabled: true }, { aiDataPaths: ['electrical.*'] }), /No history path is chosen: choose one under "History Context"/);
    }
    assert.deepEqual(asked, []);
    assert.match(await look({ historyEnabled: true }, { aiDataPaths: ['electrical.*'], historyPaths: ['navigation.speedOverGround'] }), /last 12\.9 V/);
    asked.length = 0;

    // This server as the one who asks, and as far back as the model wants: six hours by default.
    assert.match(await look({ historyEnabled: true }), /over the last 6 h: .*last 12\.9 V/);
    assert.deepEqual(asked.splice(0), [{ origin: 'http://localhost:3999', login: 'JAUTHENTICATION=me', seconds: 6 * 3600 }]);
    // Another with its key, and no further back than the settings say: to the second.
    assert.match(await look({ ...elsewhere, historyEnabled: true }), /over the last 1 h: .* The settings let lookups read this history no further back\.$/);
    for (const seconds of [29, 90]) await look({ ...elsewhere, historyEnabled: true, historyDuration: `PT${seconds}S` });
    assert.deepEqual(asked, [3600, 29, 90].map((seconds) => ({ origin: 'https://nas.local:3443', login: 'Bearer key', seconds })));
  });

  it('refuses an empty question, and one asked while the plugin is off', async () => {
    const client = model([{ content: '1' }]);
    assert.equal((await ask(plugin(client), '  ')).error.code, 'validation-failed');
    assert.equal((await ask(plugin(client, { options: { enabled: false } }), 'Speed?')).error.code, 'disabled');
    assert.equal(client.sent.length, 0);
  });

  it('asks history of this server as the one who asks, and Watchkeeper not at all: its findings are in the data', async () => {
    const asked = [];
    const fetchImpl = async (url, init) => {
      asked.push([String(url).split('?')[0], new Headers(init.headers).get('cookie')]);
      return new Response(JSON.stringify({ values: [{ path: 'electrical.batteries.house.voltage', method: 'average' }], data: [[at(), 13.4], [at(), 12.9]] }));
    };
    const tree = boat();
    tree.notifications.watchkeeper = {
      fan: leaf({ state: 'warn', message: 'Fan low for 3 h: 200 rpm, usually 900 rpm' }),
      pump: leaf({ state: 'normal', message: 'Back to normal: Pump running often' })
    };
    const client = model([
      { tool_calls: [...call('watchkeeper_findings').tool_calls, ...call('get_history', { path: 'electrical.batteries.house.voltage', hours: 3 }).tool_calls] },
      { content: 'Down 0.5 V.' }
    ]);
    const { body } = await plugin(client, { fetchImpl, tree, options: { history: { historyEnabled: true } } })('/bridge/execute', { toolId: 'ask-vessel-ai', prompt: 'Battery trend?' }, { cookie: 'JAUTHENTICATION=me' });
    assert.deepEqual(body.lookups.slice(1).map(({ result }) => result), [
      'warn: Fan low for 3 h: 200 rpm, usually 900 rpm',
      'electrical.batteries.house.voltage over the last 3 h: first 13.4 V, last 12.9 V (down by 0.5 V), lowest 12.9 V, highest 13.4 V, average 13.15 V.'
    ]);
    assert.deepEqual(asked, [['http://localhost:3999/signalk/v2/api/history/values', 'JAUTHENTICATION=me']]);
  });

  it('ends the work for a client that hangs up, on every route', async () => {
    for (const [route, body] of [['/ai/query', { prompt: 'Battery trend?' }], ['/bridge/execute', { toolId: 'ask-vessel-ai', prompt: 'Battery trend?' }], ['/bridge/stream', { toolId: 'ask-vessel-ai', prompt: 'Battery trend?' }]]) {
      const asked = [];
      const client = model([call('get_history', { path: 'electrical.batteries.house.voltage' }), { content: 'Down.' }]);
      const { chat } = client;
      let hangUp;
      client.chat = async (request) => {
        hangUp();
        return chat(request);
      };
      const request = plugin(client, { fetchImpl: async (url) => asked.push(url), options: { history: { historyEnabled: true } } });
      const listeners = new Set();
      hangUp = () => listeners.forEach((onClose) => onClose());
      await request(route, body, {}, undefined, { on: (event, listener) => event === 'close' && listeners.add(listener), off: (_event, listener) => listeners.delete(listener) });
      assert.equal(client.sent.length, 1, route);
      assert.deepEqual(asked, [], route);
      assert.equal(listeners.size, 0, route);
    }
  });
});

describe('what the model is told first', () => {
  it('names the most serious alarms, so that an answer can', () => {
    const start = (count) => {
      const active = Array.from({ length: count }, (_, index) => ({ state: 'warn', message: `Tank ${index + 1} low`, about: `tanks.t${index + 1}` }));
      return startingPoint({ leaves: [], alarms: { active, normal: 3 } });
    };
    assert.match(start(0), /Active alarms: none\n[^-]/);
    assert.match(start(2), /Active alarms: 2\n- warn: Tank 1 low \[tanks\.t1\]\n- warn: Tank 2 low \[tanks\.t2\]\nReadings/);
    assert.match(start(9), /- warn: Tank 5 low \[tanks\.t5\]\n- and 4 more: list_alarms has them all\n/);
    assert.match(startingPoint({ leaves: [], alarms: { active: [], normal: 0 } }), /Active alarms: unknown/);
  });
});

describe("the boat's readings", () => {
  it('tell a Watchkeeper that finds nothing from one that has said nothing', () => {
    const findings = (watchkeeper) => findingsOf({ notifications: { watchkeeper } });
    assert.equal(findingsOf({}), undefined);
    assert.equal(findings({}), undefined);
    assert.deepEqual(findings({ fan: leaf({ state: 'normal', message: 'Back to normal: Fan low' }) }), []);
    assert.deepEqual(findings({ fan: leaf({ state: 'warn', message: 'Fan low' }) }).map(({ state, message }) => [state, message]), [['warn', 'Fan low']]);
  });

  it('include branches the plugin does not know, and survive data that points at itself', async () => {
    const tree = boat();
    tree.galley.loop = tree.galley;
    const odd = {};
    odd.self = odd;
    tree.galley.odd = leaf([odd]);
    tree.notifications.loop = tree.notifications;
    const whole = selfTree(hostOf(tree), ['navigation', 'tanks']);
    const leaves = leavesOf(whole);
    assert.equal(leaves.find(({ path }) => path === 'galley.oven.temperature').text, '180 °C');
    assert.equal(leaves.find(({ path }) => path === 'galley.odd').text, '[unreadable]');
    assert.equal(alarmsOf(whole).active.length, 1);
    const lookups = createLookups({ leaves, alarms: alarmsOf(whole) });
    assert.match(await lookups.call('search_paths', { words: 'oven' }), /180 °C/);
    // A server that lists nothing still gives the branches asked for.
    assert.deepEqual(Object.keys(selfTree({ getSelfPath: (path) => read(tree, path) }, ['tanks'])), ['name', 'tanks']);
  });
});
