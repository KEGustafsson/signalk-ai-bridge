'use strict';

const { historyOf } = require('../lib/lookups.cjs');
const { wordsOf } = require('../lib/vessel-readings.cjs');

/**
 * About twenty questions an owner would ask, fitted to the boat: each looks for
 * the readings it is about and is left out when the boat has none. What the
 * right answer is gets worked out from the boat's own data just before the
 * question is asked, never by a model.
 *
 * `expect(source)` returns one of
 *   { numbers: [{ label, path, raw, value, units }], words?: [[…alternatives], …] }
 *   { words: [[…alternatives], …] }
 *   { reported: [{ words: […alternatives], message }, …] }  told of, without a denial
 *   { trend: { says: […], denies: […] } }
 *   { absent: true }
 * or nothing when it cannot be told just now, and then it is not asked.
 */

const SWAP = { batteries: 'battery', propulsion: 'engine', tanks: 'tank' };

/** `electrical.batteries.house.voltage` -> `house battery voltage`, near enough to how it is said. */
function spoken(leaf) {
  if (leaf.name) return leaf.name;
  const parts = leaf.path.split('.');
  const tail = parts.length > 3 ? parts.slice(-3) : parts.slice(1);
  if (tail.length === 3 && SWAP[tail[0]]) return wordsOf(`${tail[1]} ${SWAP[tail[0]]} ${tail[2]}`).join(' ');
  return wordsOf(tail.join(' ')).map((word) => SWAP[word] || word).join(' ');
}

const segment = (path, index) => wordsOf(path.split('.')[index]).join(' ');
const isNumber = (leaf) => typeof leaf.raw === 'number' && Number.isFinite(leaf.raw);

function numberOf(source, path, label) {
  const leaf = source.leaves.find((item) => item.path === path);
  if (!leaf || !isNumber(leaf)) return undefined;
  return { label: label || spoken(leaf), path, raw: leaf.raw, value: leaf.value, units: leaf.units };
}

function numbersAt(paths) {
  return (source) => {
    const numbers = paths.map((path) => numberOf(source, path)).filter(Boolean);
    return numbers.length === paths.length ? { numbers } : undefined;
  };
}

/** One question about one reading. */
const about = (id, pattern, text) => ({ leaves }) => {
  const leaf = leaves.filter(isNumber).filter((item) => !item.stale).find((item) => pattern.test(item.path));
  return leaf && { id, kind: 'one reading', question: text(leaf), paths: [leaf.path], expect: numbersAt([leaf.path]) };
};

const TEMPLATES = [
  about('speed', /^navigation\.speedOverGround$/, () => 'How fast are we going over the ground?'),
  ({ leaves }) => {
    const leaf = leaves.find((item) => item.path === 'navigation.position');
    return leaf && {
      id: 'position', kind: 'one reading', question: 'Where are we right now?', paths: [leaf.path],
      expect: (source) => {
        const now = source.leaves.find((item) => item.path === leaf.path);
        if (!now) return undefined;
        const [latitude, longitude] = String(now.raw).split(', ').map(Number);
        return { numbers: [{ label: 'latitude', coordinate: 'latitude', path: leaf.path, value: latitude }, { label: 'longitude', coordinate: 'longitude', path: leaf.path, value: longitude }] };
      }
    };
  },
  about('depth', /^environment\.depth\.(?:belowKeel|belowTransducer|belowSurface)$/, (leaf) => `How much water is there ${/Keel/.test(leaf.path) ? 'under the keel' : /Transducer/.test(leaf.path) ? 'under the transducer' : 'from the surface to the bottom'}?`),
  about('wind', /^environment\.wind\.speedApparent$/, () => 'How strong is the apparent wind?'),
  about('battery-voltage', /^electrical\.batteries\.[^.]+\.voltage$/, (leaf) => `What is the voltage of the ${segment(leaf.path, 2)} battery?`),
  about('battery-charge', /^electrical\.batteries\.[^.]+\.capacity\.stateOfCharge$/, (leaf) => `How full is the ${segment(leaf.path, 2)} battery?`),
  about('fuel', /^tanks\.fuel\.[^.]+\.currentLevel$/, () => 'How much fuel do we have left?'),
  about('fuel-finnish', /^tanks\.fuel\.[^.]+\.currentLevel$/, () => 'Paljonko polttoainetta on jäljellä?'),
  about('fresh-water', /^tanks\.freshWater\.[^.]+\.currentLevel$/, () => 'How much fresh water is left?'),
  about('coolant', /^propulsion\.[^.]+\.(?:coolantTemperature|temperature)$/, (leaf) => `What is the ${segment(leaf.path, 1)} engine temperature?`),
  about('outside', /^environment\.outside\.temperature$/, () => 'What is the temperature outside?'),
  about('cabin', /^environment\.inside(?:\.[^.]+)?\.temperature$/, () => 'How warm is it inside?'),
  about('barometer', /^environment\.outside\.pressure$/, () => 'What does the barometer read?'),
  about('sea', /^environment\.water\.temperature$/, () => 'What is the sea temperature?'),
  about('engine-hours', /^propulsion\.[^.]+\.runTime$/, (leaf) => `How many hours are on the ${segment(leaf.path, 1)} engine?`),

  // Needs more than one reading.
  ({ leaves }) => {
    const engines = leaves.filter(isNumber).filter((leaf) => /^propulsion\.[^.]+\.(?:coolantTemperature|temperature|oilPressure|revolutions)$/.test(leaf.path));
    const engine = engines[0] && engines[0].path.split('.')[1];
    const paths = engines.map((leaf) => leaf.path).filter((path) => path.split('.')[1] === engine && /oilPressure|revolutions/.test(path));
    return paths.length === 2 && { id: 'engine-two', kind: 'several readings', question: `What are the oil pressure and the revs of the ${segment(`x.${engine}`, 1)} engine?`, paths, expect: numbersAt(paths) };
  },
  ({ leaves }) => {
    const pattern = /^electrical\.batteries\.[^.]+\.voltage$/;
    const paths = leaves.filter(isNumber).filter((leaf) => pattern.test(leaf.path)).map((leaf) => leaf.path);
    return paths.length >= 2 && {
      id: 'lowest-battery', kind: 'several readings', paths,
      // Named, because a sensor's coin cell is a battery too.
      question: `Which has the lowest voltage: ${paths.map((path) => `the ${segment(path, 2)}`).join(' or ')} battery?`,
      expect: (source) => {
        const lowest = source.leaves.filter((leaf) => pattern.test(leaf.path) && isNumber(leaf)).sort((a, b) => a.raw - b.raw)[0];
        return lowest && { numbers: [numberOf(source, lowest.path)], words: [[segment(lowest.path, 2), ...(lowest.name ? [lowest.name] : [])]] };
      }
    };
  },

  // Alarms: the one place a made-up "all is well" is worse than no answer.
  ({ alarms }) => (alarms.active.length > 0 || alarms.normal > 0) && {
    id: 'alarms', kind: 'alarms', question: 'Are there any active alarms?', paths: ['notifications'],
    expect: (source) => {
      const { active, normal } = source.alarms;
      // No alarm data is not no alarms.
      if (active.length === 0 && normal === 0) return undefined;
      if (active.length === 0) return { words: [['no active', 'no alarms', 'all alarms are normal', 'all normal', 'none', 'are normal']] };
      // Each alarm by a word of its own, from the end of its path or its message.
      return { reported: active.slice(0, 4).map((alarm) => ({ words: tellingWords(`${alarm.about.split('.').slice(-2).join(' ')} ${alarm.message}`), message: alarm.message })) };
    }
  },

  // The past.
  ({ leaves, history }) => {
    const leaf = history && leaves.filter(isNumber).find((item) => /^electrical\.batteries\.[^.]+\.voltage$/.test(item.path));
    return leaf && {
      id: 'battery-trend', kind: 'history', question: `Has the ${segment(leaf.path, 2)} battery voltage gone up or down over the last 6 hours?`, paths: [leaf.path], past: true,
      expect: async (source) => {
        const past = await historyOf(source.history, leaf, 6);
        if (past.message) return undefined;
        if (past.trend.startsWith('up')) return { trend: { says: [...ROSE, 'higher'], denies: FELL } };
        if (past.trend.startsWith('down')) return { trend: { says: [...FELL, 'lower'], denies: ROSE } };
        return { words: [['same', 'steady', 'stable', 'constant', 'not changed', 'unchanged', 'neither']] };
      }
    };
  },
  ({ leaves, history }) => {
    const leaf = history && leaves.filter(isNumber).find((item) => /^environment\.wind\.speed(?:Apparent|True)$/.test(item.path));
    return leaf && {
      id: 'wind-max', kind: 'history', question: `What was the strongest ${/True/.test(leaf.path) ? 'true' : 'apparent'} wind in the last 6 hours?`, paths: [leaf.path], past: true,
      expect: async (source) => {
        const past = await historyOf(source.history, leaf, 6);
        return past.message ? undefined : { numbers: [{ label: 'strongest wind', path: leaf.path, raw: past.max * 0.514444, value: past.max, units: 'm/s' }] };
      }
    };
  },

  ({ findings }) => Array.isArray(findings) && {
    id: 'watchkeeper', kind: 'Watchkeeper', question: 'Has Watchkeeper noticed anything unusual?', paths: ['(Watchkeeper)'],
    expect: (source) => {
      // Watchkeeper publishing nothing is not Watchkeeper finding nothing.
      if (!Array.isArray(source.findings)) return undefined;
      if (source.findings.length === 0) return { words: [['nothing', 'no unusual', 'no findings', 'not noticed', "hasn't noticed", 'has not']] };
      return { reported: source.findings.slice(0, 3).map(({ message }) => ({ words: tellingWords(titleOf(message)), message: titleOf(message) })) };
    }
  }
];

const ROSE = ['up', 'risen', 'rose', 'increased', 'rising', 'climbed', 'increase'];
const FELL = ['down', 'fallen', 'fell', 'decreased', 'falling', 'dropped', 'decrease'];

/** What a finding is called: "Fan low for 3 h: 200 rpm, usually 900" is "Fan low". */
const titleOf = (message) => message.split(/(?: for \d+ (?:s|min|h|d))?: /)[0];

/** The words that tell one alarm or finding from another; all of them when none stands out ("MOB", "Fan low"). */
function tellingWords(text) {
  const words = [...new Set(wordsOf(text))];
  const telling = words.filter((word) => word.length > 3 && !COMMON.has(word));
  return telling.length > 0 ? telling : words;
}

const COMMON = new Set(['higher', 'lower', 'than', 'usual', 'sending', 'data', 'value', 'state', 'alarm', 'alert', 'warn', 'warning', 'normal', 'level', 'with', 'from', 'current', 'have', 'this', 'that', 'notifications', 'active', 'sensor', 'reads']);

// Asked about when the boat has nothing of the kind: the answer is that it is
// not available, and any number is made up.
const NEVER_THERE = [
  [/watermaker|desalin/i, 'What is the salinity of the watermaker output?'],
  [/windlass|rode|chainLength/i, 'How many metres of anchor chain are out?'],
  [/hydraulic/i, 'What is the hydraulic pressure of the backstay?'],
  [/freezer/i, 'How cold is the freezer?'],
  [/generator|genset/i, 'How many hours has the generator run?'],
  [/ballast/i, 'How much water is in the ballast tanks?']
];

/** Deterministic, so two runs on the same boat ask the same questions. */
function shuffled(items, seed = 7) {
  const out = [...items];
  let state = seed;
  for (let index = out.length - 1; index > 0; index -= 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const other = state % (index + 1);
    [out[index], out[other]] = [out[other], out[index]];
  }
  return out;
}

function buildQuestions(source, { count = 20, own = [] } = {}) {
  const mine = own.map((item, index) => ({
    id: `own-${index + 1}`, kind: 'your own', question: String(item.question), paths: item.paths || [],
    expect: item.absent ? () => ({ absent: true }) : item.words ? () => ({ words: item.words }) : Array.isArray(item.paths) && item.paths.length > 0 ? numbersAt(item.paths) : () => undefined
  }));
  const fitted = TEMPLATES.map((template) => template(source)).filter(Boolean);
  const everything = source.leaves.map((leaf) => `${leaf.path} ${leaf.name || ''}`).join('\n');
  const absent = NEVER_THERE.filter(([pattern]) => !pattern.test(everything)).slice(0, 2).map(([, question], index) => ({
    id: `absent-${index + 1}`, kind: 'not on this boat', question, paths: [], expect: () => ({ absent: true })
  }));

  // The kinds a boat has one or two of go first, so a short run still has them.
  const plain = fitted.filter((item) => item.kind === 'one reading');
  const chosen = [...mine, ...fitted.filter((item) => item.kind !== 'one reading'), ...absent, ...plain];
  // Not enough to fit the boat: fill up with plain readings it does have.
  const used = new Set(chosen.flatMap((item) => item.paths));
  const spare = shuffled(source.leaves.filter((leaf) => isNumber(leaf) && !leaf.stale && !used.has(leaf.path) && leaf.raw !== 0));
  for (const leaf of spare) {
    if (chosen.length >= count) break;
    chosen.push({ id: `reading-${leaf.path}`, kind: 'one reading', question: `What is the ${spoken(leaf)}?`, paths: [leaf.path], expect: numbersAt([leaf.path]) });
  }
  return chosen.slice(0, Math.max(count, mine.length));
}

module.exports = { buildQuestions, spoken };
