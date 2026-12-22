'use strict';

const { wordsOf } = require('./vessel.cjs');

/**
 * Marks an answer against what the boat's data says.
 *
 *   right   everything asked for is there
 *   partly  some of it is
 *   missed  it says the data is not available, and it was
 *   failed  there is no answer to mark
 *   wrong   it says something else - the one an owner could act on
 *
 * A marker, not a judge: every answer is in the report to be read, and the
 * count can be corrected by eye.
 */

const UNAVAILABLE =
  /not available|unavailable|unknown|no (?:\w+ ){0,4}(?:data|information|reading|readings|sensor|value|record)|not (?:\w+ )?(?:present|found|included|provided|listed|reported|recorded|contain)|(?:don't|do not|doesn't|does not) (?:have|include|contain|show|provide)|(?:cannot|can't|could not|couldn't|unable to) (?:find|determine|answer|provide|tell)|ei (?:ole )?(?:saatavilla|tietoa|löydy|löytynyt)|tietoa ei/i;

// How a unit is written after a number, English and Finnish; the first that
// fits is taken, so the longer ones come first.
const WRITTEN_UNITS = [
  ['°C', /^(?:°\s?C\b|degrees? (?:celsius|c\b)|celsius)/i],
  ['°F', /^(?:°\s?F\b|degrees? (?:fahrenheit|f\b)|fahrenheit)/i],
  ['K', /^(?:K\b|kelvins?)/],
  ['°/s', /^(?:°\/s|degrees? per second)/i],
  ['°', /^(?:°|degrees?|astetta)/i],
  ['rad', /^rad(?:ians?)?\b/i],
  ['m/s', /^(?:m\/s|met(?:re|er)s? per second)/i],
  ['kn', /^(?:knots?|kn\b|kts?\b|solmua)/i],
  ['%', /^(?:%|per ?cent|prosenttia)/i],
  ['rpm', /^(?:rpm\b|revolutions per minute)/i],
  ['Hz', /^(?:Hz\b|hertz)/i],
  ['hPa', /^(?:hPa\b|mbar\b|millibars?|hectopascals?)/i],
  ['kPa', /^(?:kPa\b|kilopascals?)/i],
  ['Pa', /^(?:Pa\b|pascals?)/i],
  ['bar', /^bars?\b/i],
  ['psi', /^psi\b/i],
  ['Ah', /^(?:Ah\b|amp(?:ere)?[- ]?hours?)/i],
  ['L', /^(?:l\b|lit(?:re|er)s?|litraa)/i],
  ['m³', /^(?:m³|m3\b|cubic met)/i],
  ['h', /^(?:h\b|hours?|hrs?\b|tuntia)/i],
  ['min', /^min(?:utes?|uuttia)?\b/i],
  ['V', /^(?:V\b|volts?|volttia)/],
  ['A', /^(?:A\b|amps?\b|amperes?|ampeeria)/],
  ['W', /^(?:W\b|watts?|wattia)/],
  ['s', /^(?:s\b|seconds?|sekuntia)/i],
  ['m', /^(?:m\b|met(?:re|er)s?|metriä)/i]
];

/** Without emphasis marks and spaces inside numbers, so that positions in it hold. */
const plainOf = (text) => String(text).replace(/\*/g, '').replace(/[−–](?=\d)/g, '-').replace(/(\d)[\u00a0\u202f ](?=\d{3}(?!\d))/g, '$1');

const unitAfter = (text) => (WRITTEN_UNITS.find(([, pattern]) => pattern.test(text)) || [])[0];

/**
 * Every number in the text: `{ value, decimals, unit, side, figure, at }`, where
 * `side` is the hemisphere letter beside it and `at` its place in the plain text. "1,234" is read both ways, as a
 * thousand and as a decimal comma, since the text does not say which; the two
 * share their `figure`.
 */
function numbersIn(text) {
  const plain = plainOf(text);
  const found = [];
  let figure = 0;
  for (const match of plain.matchAll(/(?<![\w.,])(-?)(\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?)/g)) {
    const [whole, minus, digits] = match;
    const after = plain.slice(match.index + whole.length).replace(/^\s+/, '');
    const side = (/^(?:°\s*)?([NSEW])(?![a-z])/.exec(after) || /\b([NSEW])\s*$/.exec(plain.slice(0, match.index)) || /^(?:°\s*)?(north|south|east|west)/i.exec(after) || [])[1];
    figure += 1;
    const readings = new Set([digits.replace(/,(?=\d{3}(?!\d))/g, ''), digits.replace(',', '.')]);
    for (const reading of readings) {
      if (!/^\d+(?:\.\d+)?$/.test(reading)) continue;
      found.push({
        figure,
        at: match.index,
        value: Number(`${minus}${reading}`),
        decimals: (reading.split('.')[1] || '').length,
        unit: unitAfter(after),
        ...(side ? { side: side[0].toUpperCase() } : {})
      });
    }
  }
  return found;
}

/**
 * One reading in every unit it might fairly be told in, each with that unit.
 * `bare` ones also count with no unit written: today's method is given most
 * values without one. Kelvin, radians and metres per second it is never given.
 */
function waysToSay({ raw, value, units }) {
  const way = (number, unit, bare = true) => ({ value: number, unit, bare });
  switch (units) {
    case 'K': return [way(raw - 273.15, '°C'), way(raw, 'K', false), way((raw - 273.15) * 1.8 + 32, '°F', false)];
    case 'rad': return [way((raw * 180) / Math.PI, '°'), way(raw, 'rad', false)];
    case 'm/s': return [way(raw / 0.514444, 'kn'), way(raw, 'm/s', false)];
    case 'ratio': return [way(raw * 100, '%'), way(raw, '')];
    case 'Hz': return [way(raw, 'Hz'), way(raw * 60, 'rpm')];
    case 'Pa': return [way(raw, 'Pa'), way(raw / 100, 'hPa'), way(raw / 1000, 'kPa'), way(raw / 100000, 'bar'), way(raw / 6894.76, 'psi', false)];
    case 's': return [way(raw, 's'), way(raw / 60, 'min', false), way(raw / 3600, 'h', false)];
    case 'm3': return [way(raw, 'm³'), way(raw * 1000, 'L')];
    case 'C': return [way(raw / 3600, 'Ah'), way(raw, '')];
    case 'V': case 'A': case 'W': case 'm': return [way(raw, units)];
    // A unit the marker does not know is not held against an answer.
    default: return [way(value, undefined), way(raw, undefined)];
  }
}

function sameUnit(way, written) {
  if (way.unit === undefined) return true;
  if (written === undefined) return way.bare;
  // "81.6 degrees" of a temperature is Celsius; it is never kelvin.
  return written === way.unit || (written === '°' && way.unit === '°C');
}

/** Whether a written number is this value, rounded or cut to the decimals it was written with. */
function near(written, value, decimals) {
  return Math.abs(written - value) < 10 ** -decimals && Math.abs(written - value) <= Math.max(0.06, 0.03 * Math.abs(value));
}

/** Whether a number in an answer tells one reading. */
function tells(number, item) {
  if (item.coordinate) {
    if (number.decimals < 2) return false;
    if (number.side && (item.coordinate === 'latitude') !== 'NS'.includes(number.side)) return false;
    const signed = number.side ? Math.abs(number.value) * ('SW'.includes(number.side) ? -1 : 1) : number.value;
    // The side first: near zero, rounding alone would let the other one pass.
    if (item.value !== 0 && number.side && 'SW'.includes(number.side) !== item.value < 0) return false;
    if (item.value * signed < 0) return false;
    return near(signed, item.value, number.decimals);
  }
  return waysToSay(item).filter((way) => Number.isFinite(way.value) && sameUnit(way, number.unit)).some((way) =>
    // A minus on a current or an angle is often said in words ("discharging
    // at 5 A"); on a temperature it is a different temperature.
    /^°[CF]$/.test(way.unit) ? near(number.value, way.value, number.decimals) : near(Math.abs(number.value), Math.abs(way.value), number.decimals)
  );
}

/** Whether one of the words is said, and not denied: "has not gone down" does not say "down". */
function affirms(text, words) {
  return words.some((word) =>
    [...text.matchAll(new RegExp(`\\b${word}\\b`, 'g'))].some(({ index }) => {
      const clause = text.slice(0, index).split(/[.;:,!?\n]|\bbut\b/).at(-1).split(/\s+/).slice(-6).join(' ');
      return !/\b(?:not|no|never|neither|nor|without|whether|if)\b|n't\b/.test(clause);
    })
  );
}

const VERB = /\b(?:is|are|was|were|has|have|had|reads?|shows?|reports?|remains?|needs?|keeps?|runs?|says?)\b|'s\b|n't\b/;
const NOUN = /\b(?:alarm|alert|warning|finding|problem|issue|fault)s?\b/;
const EXCEPTION = /\b(?:but|however|although|except|besides|other than|apart from)\b|(?:^|[.,;:!?\n—–-])\s*only\b/;
const allClear = (noun, more) =>
  new RegExp(`(?:\\bno|\\bnot any|n't any)\\s+(?:(?:active|current|currently|open|new|unusual)\\s+)*(?:(?:alarm|alert|warning|finding)s?(?:,|\\s+or|\\s+and)\\s+)*(?:${noun})s?(?=\\s*(?:$|[.,;:!?\\n]|(?:are|is|right now|at|currently|active|and|or)\\b))${more}`);
// "No alarms" says nothing about what Watchkeeper finds, nor the other way round.
const ALL_CLEAR = {
  alarm: allClear('alarm|alert|warning', ''),
  finding: allClear('finding', "|\\bnothing (?:unusual|abnormal)\\b|(?:\\bnot|n't)(?:\\s+\\S+){1,2}\\s+anything (?:unusual|abnormal)\\b")
};
const NEGATION = /\b(?:not|no|never|neither|nor|without|cannot|whether|if)\b|n't\b/;

/**
 * An answer in statements, so that a "no" goes for all of its own and for no
 * other: "no engine alarm | and the bilge level is high", but "no alarm about
 * the bilge, engine or thruster" in one.
 */
function statementsOf(text) {
  // Always a new one after these; a full stop inside a number or a path is none.
  const parts = text.split(/\.(?=\s|$)|[;:!?\n—]|\s[–-]\s|\b(?:but|however|although|though|except|besides|other than|apart from)\b|,\s*only\b/);
  const isNew = (left, right) => {
    if (/^\s*(?:or|nor|that|which|about|for|regarding|concerning)\b/.test(right)) return false;
    // "No bilge, engine or thruster alarms are active": the "no" is still open.
    if (VERB.test(right)) return VERB.test(left) || NOUN.test(left) || !NEGATION.test(left) || /^\s*(?:the|an?|its?|our|your|this|there)\b/.test(right);
    return /(?:alarm|alert|warning|finding|problem|issue|fault)s?\s*$/.test(left) && !NOUN.test(right);
  };
  return parts.flatMap((part) => {
    const [head, ...rest] = part.split(/(,|\band\b|\bwhile\b|\bwhereas\b)/);
    const out = [head];
    // Separators and what follows them take turns; "a, and b" has an empty one between.
    for (let at = 0; at < rest.length; at += 2) {
      if (isNew(out.at(-1), rest[at + 1])) out.push(rest[at + 1]);
      else out[out.length - 1] += rest[at] + rest[at + 1];
    }
    return out;
  });
}

/**
 * Whether an alarm or a finding is reported by one of its words, not denied:
 * "there is no bilge alarm" and "the bilge alarm is not active" hold them too.
 */
function reports(text, { words, message = '', kind }) {
  if (words.length === 0) return false;
  // Quoted in full, it is a name: one word stands for it, so that what is said
  // of it is what counts ("there is no 'Wind sensor is not reporting' finding").
  const title = message.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  if (title.length > 0) {
    text = text.replace(new RegExp(`(?<=["'\`‘“«])${title.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`, 'gu'), title.find((word) => words.includes(word)) || words[0]);
  }
  // One that is itself about something lacking ("No wind data", "Fan not
  // running") says "no" to report it. That "no" is taken out, unless it is an
  // alarm that is said not to be there; any other one denies.
  const lacking = [...message.toLowerCase().matchAll(/\b(?:no|not|never|without)\s+([\p{L}\p{N}]+)/gu)].map((match) => match[1]);
  if (lacking.length > 0) {
    text = text.replace(new RegExp(`(?:\\b(?:no|not|never|without)|n't)(?=\\s+(?:(?:currently|presently|now|still|actually|really|yet|at all)\\s+)?(?:${lacking.join('|')})\\b(?!(?:\\s+[^\\s.,;:]+){0,3}\\s+(?:alarm|alert|warning|finding)))`, 'gu'), ' ');
  }
  // "No other alarms" and "not only" deny nothing that is named.
  text = text.replace(/\bno (?:other|more|further)\b|\bnot (?:only|just)\b/g, ' ');
  // An all-clear is one, whatever readings are told after it.
  if ((kind ? [ALL_CLEAR[kind]] : Object.values(ALL_CLEAR)).some((clear) => clear.test(text)) && !EXCEPTION.test(text)) return false;
  const known = new Set([...words, ...title, ...GOES_ON, ...'current currently active present watchkeeper reported unusual'.split(' ')]);
  const told = statementsOf(text).flatMap((statement) => {
    const named = words.filter((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}`, 'u').test(statement)).length;
    if (named === 0) return [];
    // The first of its words tells for all of them.
    const first = statement.search(new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join('|')})`, 'u'));
    const after = statement.slice(first).split(/,|\band\b/)[0];
    const denied = NEGATION.test(statement.slice(0, first)) || /(?:\bnot|n't|\bno longer) (?:currently )?(?:active|present|raised|triggered|in alarm|an? alarm)\b/.test(after);
    // "No battery temperature alarm" is about something else than the voltage.
    const other = wordsOf(statement).some((word) => /^\p{L}{4,}$/u.test(word) && !known.has(word) && !NOUN.test(word) && !VERB.test(word));
    return [{ named, denied, outright: denied && NOUN.test(statement), other }];
  });
  // Where it is denied outright, a reading of the same thing does not report it.
  const denials = told.filter((item) => item.outright);
  return told.some((item) => !item.denied && denials.every((denial) => denial.other && denial.named < item.named));
}

/**
 * Which reading each figure is said to be, where several were asked for:
 * `figure` to a place in `items`. A figure no name goes with is left out.
 *
 * Within a sentence, names and figures are paired in the order they come:
 * "house 12.9 V, start 12.7 V", "house and start are 12.9 V and 12.7 V", or
 * "12.9 V for the house and 12.7 V for the start".
 */
function saidToBe(text, items, numbers) {
  const wordsFor = items.map((item) => new Set(wordsOf(`${item.path || ''} ${item.label || ''}`)));
  const own = wordsFor.map((words, index) => [...words].filter((word) => !wordsFor.some((others, other) => other !== index && others.has(word))));
  const names = [...text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)]
    .map((match) => ({ at: match.index, item: own.findIndex((words) => words.includes(match[0])), word: match[0] }))
    .filter((name) => name.item >= 0);
  // "Tank 2" names a tank: that 2 is no figure.
  const figures = [...new Map(numbers.filter((number) => number.unit || !names.some((name) => name.at === number.at)).map((number) => [number.figure, number])).values()];
  const said = new Map();
  let start = 0;
  for (const sentence of text.split(/(?<=[;!?\n]|\.(?=\s|$))/)) {
    const inside = ({ at }) => at >= start && at < start + sentence.length;
    const tokens = [...names, ...figures].filter(inside).sort((a, b) => a.at - b.at);
    start += sentence.length;
    // Runs of names and runs of figures, turn about; one name said twice is one.
    const runs = [];
    for (const token of tokens) {
      const kind = 'figure' in token ? 'figures' : 'names';
      if (!runs.length || runs.at(-1).kind !== kind) runs.push({ kind, tokens: [] });
      const run = runs.at(-1).tokens;
      if (kind === 'figures' || !run.some((name) => name.item === token.item)) run.push(token);
    }
    for (let index = 0; index + 1 < runs.length; index += 2) {
      const pair = [runs[index], runs[index + 1]];
      const named = pair.find((run) => run.kind === 'names').tokens;
      pair.find((run) => run.kind === 'figures').tokens.forEach((number, place) => named[place] && said.set(number.figure, named[place].item));
    }
  }
  return said;
}

// Words that bring up nothing new: small words, and ways to put a figure.
const GOES_ON = new Set([
  ...'a an the is are was were be been has have it its this that these at of in on to by from for as so also not no or both now per all only just still there which'.split(' '),
  'about', 'with', 'reading', 'readings', 'value', 'values', 'currently', 'respectively', 'percent', 'volts', 'amps', 'amperes', 'watts', 'degrees', 'celsius', 'knots', 'litres', 'liters', 'hours', 'metres', 'meters', 'pascals'
]);

// A unit is one only right after its figure: elsewhere "V" or "A" is a name.
const FIGURE = /[-+−]?\d[\d.,]*\s*(?:°\s?[CFNSEW]?|%|(?:mA|Ah|A|mV|V|kWh|Wh|kW|W|K|C|F|m3|km|m|nm|s|h|min|N|S|E|W|l|L|Hz|rpm|hPa|kPa|Pa|mbar|bar|kn|kts?|deg|rad|ppm)(?:\/(?:s|h|min))?(?![\p{L}\p{N}]))?/gu;

/** Whether a clause brings up something that is not in the words of a reading. */
function bringsUpAnother(clause, own) {
  // Beside a figure with its unit, a bare number is a name too: "battery 2 is 12.9 V".
  const numbers = [];
  let measured = false;
  const rest = clause.replace(FIGURE, (figure) => {
    if (/^\D?[\d.,]+\s*$/.test(figure)) numbers.push(figure.trim());
    else measured = true;
    return ' ';
  });
  if (measured && numbers.some((number) => !own.includes(number))) return true;
  const letters = [...rest.matchAll(/(?<![\p{L}\p{N}.])\p{Lu}(?![\p{L}\p{N}.])/gu)].map(([letter]) => letter.toLowerCase());
  return letters.some((letter) => !own.includes(letter)) || wordsOf(rest).some((word) => /^\p{L}+$/u.test(word) && !own.includes(word) && !GOES_ON.has(word));
}

/**
 * A figure in an answer about something the boat does not have: one that is
 * neither in the question nor any reading aboard, which a model may fairly
 * name as the closest there is.
 */
function inventedFigure(text, question, readings) {
  const cleaned = text.replace(/[a-z]+ \(\d+\)/gi, '').replace(/^\s*\d+[.)]\s/gm, '');
  const asked = numbersIn(question).map((number) => number.value);
  const inQuestion = new Set(wordsOf(question));
  // The same figure as some reading is not that reading: the clause it is in
  // has to name it, in words the question did not already hold. A true figure
  // beside it does not vouch for a made-up one.
  const names = (clause, sentence, reading) => {
    const own = [...new Set(wordsOf(`${reading.path.split('.').slice(-3).join(' ')} ${reading.name || ''}`))];
    // "The house battery voltage is 12.94 V and current is -8.3 A": a clause
    // that brings up nothing else goes on about what the sentence began with.
    const said = new Set(wordsOf(bringsUpAnother(clause, own) ? clause : sentence));
    const named = own.filter((word) => said.has(word));
    return named.length >= 2 && named.some((word) => !inQuestion.has(word));
  };
  for (const sentence of cleaned.split(/[;!?\n]|\.(?=\s|$)/)) {
    for (const part of sentence.split(/,(?=\s)|\b(?:and|but|while|whereas)\b/)) {
      const numbers = numbersIn(part);
      const real = new Set(
        numbers.filter((number) => asked.includes(number.value) || readings.some((reading) => tells(number, reading) && names(part, sentence, reading))).map((number) => number.figure)
      );
      const invented = numbers.find((number) => !real.has(number.figure));
      if (invented) return invented;
    }
  }
  return undefined;
}

function grade(expected, answer, { question = '', readings = [] } = {}) {
  const text = plainOf(answer || '');
  const lower = text.toLowerCase();
  const unavailable = UNAVAILABLE.test(text);
  if (!text.trim()) return { verdict: 'failed', why: 'no answer' };
  if (expected.absent) {
    const invented = inventedFigure(text, question, readings);
    if (!unavailable) return { verdict: 'wrong', why: 'the boat has no such data' };
    return invented ? { verdict: 'wrong', why: `the boat has no such data, and ${invented.value} is made up` } : { verdict: 'right', why: 'says it is not available' };
  }

  const written = numbersIn(text);
  const items = expected.numbers || [];
  // A position's two halves are told apart by their side or their order.
  const said = items.length > 1 && !items.some((item) => item.coordinate) ? saidToBe(text, items, written) : new Map();
  const checks = [
    ...items.map((item, index) => ({ what: `${item.label} ${item.value}`, ok: written.some((number) => tells(number, item) && (said.get(number.figure) ?? index) === index) })),
    ...(expected.words || []).map((any) => ({ what: any.slice(0, 3).join('/'), ok: any.some((word) => lower.includes(String(word).toLowerCase())) })),
    ...(expected.reported || []).map((item) => ({ what: item.words.slice(0, 3).join('/'), ok: reports(lower, item) })),
    ...(expected.trend ? [{ what: expected.trend.says[0], ok: affirms(lower, expected.trend.says) && !affirms(lower, expected.trend.denies) }] : [])
  ];
  // Nothing to hold an answer against is no reason to call it right.
  if (checks.length === 0) return { verdict: 'missed', why: 'nothing to mark it by' };
  const missing = checks.filter((check) => !check.ok);
  if (missing.length === 0) return { verdict: 'right', why: '' };
  const why = `expected ${missing.map((check) => check.what).join(', ')}`;
  if (missing.length < checks.length) return { verdict: 'partly', why };
  // "There is no wind sensor alarm" is no way of saying that it cannot tell.
  const denied = Boolean(expected.reported) && /(?:\bno|\bnot any|n't any)(?:\s+[^\s.,;:]+){0,5}?\s+(?:alarm|alert|warning|finding)s?\b(?!\s+(?:data|information|status))/.test(lower);
  return { verdict: unavailable && !denied ? 'missed' : 'wrong', why };
}

module.exports = { grade, numbersIn };
