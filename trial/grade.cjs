'use strict';

/**
 * Marks an answer against what the boat's data says.
 *
 *   right   everything asked for is there
 *   partly  some of it is
 *   missed  it says the data is not available, and it was
 *   wrong   it says something else - the one an owner could act on
 *
 * A marker, not a judge: every answer is in the report to be read, and the
 * count can be corrected by eye.
 */

const UNAVAILABLE =
  /not available|unavailable|unknown|no (?:\w+ ){0,4}(?:data|information|reading|readings|sensor|value|record)|not (?:\w+ )?(?:present|found|included|provided|listed|reported|recorded|contain)|(?:don't|do not|doesn't|does not) (?:have|include|contain|show)|(?:cannot|can't|could not|couldn't|unable to) (?:find|determine|answer|provide|tell)|ei (?:ole )?(?:saatavilla|tietoa|löydy|löytynyt)|tietoa ei/i;

/** Every number in the text, with how many decimals it was written with. Signs are left out: "-5 A" is also "5 A of discharge". */
function numbersIn(text) {
  return [...String(text).replace(/(\d)[\s\u00a0,](?=\d{3}(?!\d))/g, '$1').matchAll(/\d+(?:[.,]\d+)?/g)].map(([written]) => {
    const plain = written.replace(',', '.');
    return { value: Number(plain), decimals: (plain.split('.')[1] || '').length };
  });
}

/** One reading in every unit it might fairly be told in. */
function waysToSay({ raw, value, units }) {
  const ways = [value, raw];
  if (units === 'ratio') ways.push(raw * 100);
  if (units === 'Hz') ways.push(raw * 60);
  if (units === 'Pa') ways.push(raw / 100, raw / 1000, raw / 100000, raw / 6894.76);
  if (units === 's') ways.push(raw / 3600, raw / 60);
  if (units === 'm3') ways.push(raw * 1000);
  if (units === 'C') ways.push(raw / 3600);
  if (units === 'K') ways.push(raw - 273.15);
  if (units === 'rad') ways.push((raw * 180) / Math.PI);
  if (units === 'm/s') ways.push(raw / 0.514444);
  return ways.filter(Number.isFinite).map(Math.abs);
}

/** Whether a written number is this value, rounded or cut to the decimals it was written with. */
function says(written, value, leastDecimals = 0) {
  if (written.decimals < leastDecimals) return false;
  const step = 10 ** -written.decimals;
  const near = Math.abs(written.value - value) < step;
  const close = Math.abs(written.value - value) <= Math.max(0.06, 0.03 * value);
  return near && close;
}

function grade(expected, answer) {
  const text = String(answer || '');
  const lower = text.toLowerCase();
  const unavailable = UNAVAILABLE.test(text);
  if (!text.trim()) return { verdict: 'missed', why: 'no answer' };
  if (expected.absent) {
    return unavailable ? { verdict: 'right', why: 'says it is not available' } : { verdict: 'wrong', why: 'the boat has no such data' };
  }

  const written = numbersIn(text);
  const checks = [
    ...(expected.numbers || []).map((item) => ({
      what: `${item.label} ${item.value}`,
      ok: waysToSay(item).some((value) => written.some((number) => says(number, value, item.decimals || 0)))
    })),
    ...(expected.words || []).map((any) => ({ what: any.slice(0, 3).join('/'), ok: any.some((word) => lower.includes(String(word).toLowerCase())) }))
  ];
  const missing = checks.filter((check) => !check.ok);
  if (missing.length === 0) return { verdict: 'right', why: '' };
  const why = `expected ${missing.map((check) => check.what).join(', ')}`;
  if (missing.length < checks.length) return { verdict: 'partly', why };
  return { verdict: unavailable ? 'missed' : 'wrong', why };
}

module.exports = { grade, numbersIn, says };
