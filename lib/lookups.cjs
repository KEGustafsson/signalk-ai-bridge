'use strict';

const { collectHistoryContext, isOwnServer, normalizeHistoryConfig, resolveHistoryTarget } = require('./history-service.cjs');
const { convertAiValueForPath, isAnglePath } = require('./signalk-units.cjs');
const { readingUnit, round, say, wordsOf } = require('./vessel-readings.cjs');

/**
 * The lookups the model can call. All read-only, and all plain functions over
 * data already in hand but for history, which asks the server's History API.
 *
 * Results are short lines of text rather than JSON: the model reads them, and
 * punctuation costs a small model tokens it needs for the answer.
 */

const MAX_SEARCH_RESULTS = 12;
const MAX_READ_LINES = 30;
const MAX_RESULT_CHARS = 2500;

// What people say, and what Signal K calls it.
const SAME_AS = {
  battery: ['batteries'], batteries: ['battery'], charge: ['soc', 'capacity', 'state'], soc: ['charge'],
  coolant: ['temperature', 'propulsion'], engine: ['propulsion', 'engines'], motor: ['propulsion'],
  diesel: ['fuel'], freshwater: ['fresh', 'water'], drinking: ['fresh'], tank: ['tanks'], tanks: ['tank'],
  level: ['current', 'level'], rpm: ['revolutions'], revs: ['revolutions'], hours: ['run', 'time'],
  cabin: ['inside', 'saloon', 'interior'], inside: ['cabin', 'interior'], interior: ['inside', 'cabin'],
  outdoor: ['outside'], air: ['outside', 'air'], sea: ['water'], barometer: ['pressure'], barometric: ['pressure'],
  depth: ['depth', 'keel'], heading: ['heading'], course: ['course', 'cog'], cog: ['course'],
  speed: ['speed', 'sog'], sog: ['speed'], stw: ['speed', 'water'], location: ['position'], gps: ['gnss', 'position'],
  solar: ['solar', 'panel', 'mppt'], wind: ['wind'], gust: ['gust', 'wind'], humidity: ['humidity'],
  gearbox: ['transmission'], transmission: ['gearbox'], temp: ['temperature'], fridge: ['refrigerator'], refrigerator: ['fridge']
};

const FILLER = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'is', 'and', 'or', 'my', 'our', 'current', 'now', 'value', 'boat', 'vessel', 'what', 'how', 'data', 'reading', 'status', 'under', 'from', 'to', 'for', 'much', 'many', 'are', 'we', 'was', 'were', 'has', 'have', 'been', 'at', 'it', 'its', 'us', 'there', 'any', 'which', 'where', 'did', 'does', 'do', 'over', 'last', 'left', 'right', 's', 'me', 'give', 'be', 'with', 'per', 'going', 'getting', 'enough']);

const stem = (word) => (word.length > 3 ? word.replace(/(?:ies)$/, 'y').replace(/s$/, '') : word);

/** Ranks leaves by the words asked for; a word few paths have counts for more than one many have. */
function search(leaves, query) {
  const all = wordsOf(query);
  const asked = all.filter((word) => !FILLER.has(word));
  const terms = asked.length > 0 ? asked : all;
  if (terms.length === 0) return { found: [], unknown: [] };

  const docs = leaves.map((leaf) => ({
    leaf,
    path: new Set(wordsOf(leaf.path).map(stem)),
    extra: new Set(wordsOf(`${leaf.name || ''} ${leaf.description || ''}`).map(stem))
  }));
  const hit = (doc, word) => (doc.path.has(word) ? 1 : doc.extra.has(word) ? 0.8 : 0);
  const near = (doc, word) =>
    word.length >= 4 && [...doc.path, ...doc.extra].some((have) => have.length >= 4 && (have.startsWith(word) || word.startsWith(have))) ? 0.5 : 0;

  const weighted = terms.map((term) => {
    const word = stem(term);
    const others = (SAME_AS[term] || SAME_AS[word] || []).map(stem);
    const score = (doc) => Math.max(hit(doc, word), near(doc, word), ...others.map((other) => 0.7 * hit(doc, other)), 0);
    const having = docs.reduce((count, doc) => count + (score(doc) > 0 ? 1 : 0), 0);
    return { term, score, weight: having > 0 ? Math.log(1 + docs.length / having) : 0 };
  });
  // A word no reading has says nothing about which reading is meant, so it
  // does not count against the others - but the model is told of it.
  const known = weighted.filter(({ weight }) => weight > 0);
  const unknown = weighted.filter(({ weight }) => weight === 0).map(({ term }) => term);

  const found = docs
    .map((doc) => {
      const scores = known.map(({ score, weight }) => score(doc) * weight);
      const matched = scores.filter((score) => score > 0).length;
      return { leaf: doc.leaf, matched, score: scores.reduce((sum, score) => sum + score, 0) * (matched / known.length) };
    })
    .filter(({ matched }) => matched > 0 && matched >= Math.ceil(known.length / 2))
    .sort((a, b) => b.score - a.score || a.leaf.path.length - b.leaf.path.length || a.leaf.path.localeCompare(b.leaf.path));
  return { found, unknown };
}

function line(leaf) {
  return `${leaf.path}${leaf.name ? ` (${leaf.name})` : ''}: ${leaf.text}`;
}

/**
 * Leaves as lines, with a numbered row (sixteen cells, fourteen satellites)
 * told once: listed one by one, it crowds out the reading that was wanted.
 */
function linesOf(leaves) {
  const rows = new Map();
  const shapeOf = (leaf) => leaf.path.replace(/\.\d+(?=\.|$)/g, '.*');
  for (const leaf of leaves) rows.set(shapeOf(leaf), [...(rows.get(shapeOf(leaf)) || []), leaf]);
  return [...rows].map(([shape, row]) => {
    const values = row.map((leaf) => leaf.value);
    if (row.length < 4 || !values.every((value) => typeof value === 'number')) return row.map(line).join('\n');
    const [low, high] = [Math.min(...values), Math.max(...values)].map((value) => say({ value, unit: row[0].unit }));
    const stale = row.filter((leaf) => leaf.stale).length;
    return `${shape}: ${row.length} readings, ${low === high ? low : `${low} to ${high}`}${stale > 0 ? ` (${stale === row.length ? 'all' : stale} of them stale)` : ''}`;
  });
}

function clip(text) {
  if (text.length <= MAX_RESULT_CHARS) return text;
  const cut = text.lastIndexOf('\n', MAX_RESULT_CHARS);
  return `${text.slice(0, cut > 0 ? cut : MAX_RESULT_CHARS)}\n(cut short: ask for something narrower)`;
}

/** Top-level groups and how many readings each holds: what the boat has at all. */
function groupsOf(leaves) {
  const groups = new Map();
  for (const { path } of leaves) {
    const group = path.split('.')[0];
    groups.set(group, (groups.get(group) || 0) + 1);
  }
  return [...groups].filter(([group]) => group !== 'name').map(([group, count]) => `${group} (${count})`).join(', ');
}

const TOOLS = [
  {
    name: 'search_paths',
    description: 'Find readings on this boat by everyday English words, e.g. "house battery voltage". Returns matching paths WITH their current values. Use this first.',
    parameters: {
      type: 'object',
      properties: { words: { type: 'string', description: 'One to four English words for one thing' } },
      required: ['words']
    }
  },
  {
    name: 'read_values',
    description: 'Current values of exact paths, or of everything under a group such as "electrical.batteries".',
    parameters: {
      type: 'object',
      properties: { paths: { type: 'array', items: { type: 'string' }, description: 'Paths as search_paths gave them' } },
      required: ['paths']
    }
  },
  {
    name: 'get_history',
    description: 'How one path changed over the past hours: first, last, lowest, highest, average. For trends and for anything in the past.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'One path, or the words for it' },
        hours: { type: 'number', description: 'How many hours back, default 6' }
      },
      required: ['path']
    }
  },
  {
    name: 'list_alarms',
    description: 'All active alarms and warnings on the boat, most serious first.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'watchkeeper_findings',
    description: 'What Watchkeeper, which learns what is normal on this boat, finds unusual right now.',
    parameters: { type: 'object', properties: {} }
  }
].map((tool) => ({ type: 'function', function: tool }));

/** One active alarm, in words. */
function alarmLine(alarm) {
  return `${alarm.state}: ${alarm.message || alarm.about} [${alarm.about}]${alarm.acknowledged ? ' (acknowledged)' : ''}`;
}

/**
 * `source` is `{ leaves, alarms, findings, history }`, the first three from the
 * boat's tree (lib/vessel-readings.cjs).
 * `history` is `{ app, config, authHeaders }`: whose History API to ask, with
 * the plugin's history settings, and the login of whoever asks.
 */
function createLookups(source, dependencies = {}) {
  const byPath = new Map(source.leaves.map((leaf) => [leaf.path, leaf]));

  const nothing = (words) =>
    `Nothing on this boat matches "${words}" (searching takes English words). The boat has: ${groupsOf(source.leaves)}. If other words find nothing either, it is not available.`;

  const suggest = (path) => {
    const best = search(source.leaves, path).found.slice(0, 3);
    return best.length > 0 ? `not found. Closest: ${best.map(({ leaf }) => leaf.path).join(', ')}` : 'not found';
  };

  const run = {
    search_paths({ words }) {
      const text = String(words ?? '').trim();
      if (!text) return 'Say what to look for, e.g. "fuel level".';
      const { found, unknown } = search(source.leaves, text);
      if (found.length === 0) return nothing(text);
      const lines = linesOf(found.map(({ leaf }) => leaf));
      const shown = lines.slice(0, MAX_SEARCH_RESULTS);
      return [
        ...(unknown.length > 0 ? [`(No reading mentions ${unknown.map((word) => `"${word}"`).join(' or ')}. The closest:)`] : []),
        ...shown,
        ...(lines.length > shown.length ? [`(${lines.length - shown.length} weaker matches not shown)`] : [])
      ].join('\n');
    },

    read_values({ paths }) {
      const wanted = (Array.isArray(paths) ? paths : [paths]).map((path) => String(path ?? '').trim().replace(/\.\*?$/, '')).filter(Boolean);
      if (wanted.length === 0) return 'Give one or more paths.';
      const out = [];
      for (const path of wanted.slice(0, 12)) {
        const exact = byPath.get(path);
        const under = exact ? [exact] : source.leaves.filter((leaf) => leaf.path.startsWith(`${path}.`));
        if (under.length === 0) out.push(`${path}: ${suggest(path)}`);
        else out.push(...linesOf(under));
      }
      return out.length > MAX_READ_LINES
        ? [...out.slice(0, MAX_READ_LINES), `(${out.length - MAX_READ_LINES} more not shown)`].join('\n')
        : out.join('\n');
    },

    async get_history({ path, hours }, { signal }) {
      // A small model often gives a group, or words, where a path is asked for.
      // What was meant is usually plain, so it is taken - and named in the
      // result, so an answer about the wrong reading can be seen for one.
      const wanted = String(path ?? '').trim().replace(/\.\*?$/, '');
      const under = source.leaves.filter((leaf) => leaf.path.startsWith(`${wanted}.`) && typeof leaf.raw === 'number').slice(0, 4);
      const near = search(source.leaves, wanted).found.find(({ leaf }) => typeof leaf.raw === 'number');
      const chosen = byPath.has(wanted) ? [byPath.get(wanted)] : under.length > 0 ? under : near ? [near.leaf] : [];
      if (chosen.length === 0) return nothing(wanted);
      const out = [];
      for (const leaf of chosen) {
        // Out of time, or nobody waiting any more: no further path is asked for.
        if (signal && signal.aborted) break;
        const summary = await historyOf(source.history, leaf, Number(hours) > 0 ? Number(hours) : 6, dependencies, signal);
        const value = (number) => (number === undefined ? 'not available' : say({ value: number, unit: summary.unit }));
        out.push(
          summary.message
            ? `${leaf.path}: ${summary.message}`
            : `${leaf.path} over the last ${summary.hours} h: first ${value(summary.first)}, last ${value(summary.last)} ` +
                `(${summary.trend}), lowest ${value(summary.min)}, highest ${value(summary.max)}, average ${value(summary.average)}.` +
                (summary.most ? ' The settings let lookups read this history no further back.' : '')
        );
      }
      return out.join('\n');
    },

    list_alarms() {
      const { active, normal } = source.alarms;
      if (active.length === 0) {
        return normal > 0
          ? `No active alarms: all ${normal} monitored conditions are normal.`
          : 'This boat sends no alarm data, so alarm status is unknown.';
      }
      return [
        `${active.length} active, ${normal} normal:`,
        ...active.map(alarmLine)
      ].join('\n');
    },

    watchkeeper_findings() {
      const { findings } = source;
      if (!findings) return 'Watchkeeper has published nothing on this server: it may not be running, or has found nothing yet.';
      if (findings.length === 0) return 'Watchkeeper finds nothing unusual right now.';
      return findings.map(({ state, message }) => `${state}: ${message}`).join('\n');
    }
  };

  return {
    tools: TOOLS,
    /**
     * One call by name. A mistake by the model comes back as text it can act on,
     * never a throw. `signal` ends what is asked of a server.
     */
    async call(name, args, { signal } = {}) {
      if (!Object.hasOwn(run, name)) return `There is no tool "${name}". Tools: ${Object.keys(run).join(', ')}.`;
      try {
        return clip(await run[name](args && typeof args === 'object' ? args : {}, { signal }));
      } catch (error) {
        return `The lookup failed: ${error instanceof Error ? error.message : 'unknown error'}.`;
      }
    }
  };
}

/**
 * Whether lookups may read history. This server is asked with the login of
 * whoever asks, so it gives what they may see. Another one is asked with the
 * key in the settings, whoever asks: that takes the operator's word that its
 * history may go into answers, which is what "Include recent history" is.
 */
function mayReadHistory(app, config) {
  return !isElsewhere(app, config) || Boolean(config.historyEnabled);
}

/** Whether history is kept on another server, which is asked with the key in the settings. */
function isElsewhere(app, config) {
  const { baseUrl, own } = resolveHistoryTarget(app, config);
  return Boolean(baseUrl) && !isOwnServer(baseUrl, own);
}

/** One path's history through the plugin's own reader, in the units the lookups speak. */
async function historyOf(history, leaf, hours, dependencies = {}, signal = undefined) {
  if (!history) return { message: 'No history is recorded on this server.' };
  if (!mayReadHistory(history.app, history.config)) {
    return { message: 'History is kept on another server, which lookups read only while "Include recent history" is on in the plugin settings.' };
  }
  // With the key in the settings, no further back than the settings say.
  const most = isElsewhere(history.app, history.config) ? history.config.historyDurationSeconds / 3600 : 24 * 31;
  const span = Math.min(most, Math.max(0.25, hours));
  const { historyPaths, historyDuration, historyDurationSeconds } = normalizeHistoryConfig(
    { historyDuration: `PT${Math.round(span * 3600)}S`, historyPaths: [leaf.path] },
    {}
  );
  const config = {
    ...history.config,
    enabled: true,
    // Asked for by the question, whether or not it is also sent unasked.
    historyEnabled: true,
    historyPaths,
    historyDuration,
    historyDurationSeconds,
    // The span is the model's, so the step follows from it, not from the setting.
    historyResolutionSeconds: undefined,
    historySamples: 24
  };
  const result = await collectHistoryContext(history.app, config, dependencies, {
    authHeaders: history.authHeaders,
    signal
  });
  if (history.onRead) history.onRead(result);
  const series = result.series && result.series[leaf.path];
  if (!series) return { message: result.message || `No history is recorded for ${leaf.path}.` };
  if (typeof series.first !== 'number') {
    return { message: 'There is history, but not in numbers, and this lookup can only sum up numbers.' };
  }

  // The reader has already turned angles, temperatures and speeds into
  // operator units, by name; everything else is still SI.
  const { unit: declared, from, digits } = readingUnit(leaf.path, leaf.units);
  const done = convertAiValueForPath(leaf.path, 300) !== 300;
  // A rate of turn is an angle by name, so it comes in degrees a second.
  const unit = done && declared === 'rad/s' ? '°/s' : declared;
  // The reader leaves the bounds out for a direction that crosses north.
  const show = (value) => (typeof value === 'number' ? round(done ? value : from(value), digits) : undefined);
  const [first, last, min, max, average] = ['first', 'last', 'min', 'max', 'average'].map((key) => show(series[key]));
  // From 350° to 10° is 20° up, not 340° down.
  const direction = unit === '°' && isAnglePath(leaf.path);
  const change = round(direction ? ((last - first + 540) % 360) - 180 : last - first, digits);
  const least = direction ? 2 : 0.02 * Math.max(Math.abs(first), min === undefined ? 0 : max - min, 1e-9);
  const trend = Math.abs(change) < least ? 'about the same' : `${change > 0 ? 'up' : 'down'} by ${say({ value: Math.abs(change), unit })}`;
  return { first, last, min, max, average, unit, hours: round(span, 2), trend, ...(hours > most ? { most } : {}) };
}

module.exports = { TOOLS, alarmLine, createLookups, groupsOf, historyOf, mayReadHistory, search };
