'use strict';

/** What the trial has to show before the plugin is changed. Set before any result was seen. */
const BAR = {
  mostLostOnCovered: 1,
  slowestTypicalSeconds: 60,
  mostFailed: 0.1,
  mostLeftOut: 0.2
};

const METHODS = { today: 'Today (ticked paths)', everything: 'Everything ticked', lookup: 'Lookups' };
const VERDICTS = ['right', 'partly', 'missed', 'wrong', 'failed', 'unclear'];

const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const middle = Math.floor(sorted.length / 2);
  return Number((sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2).toFixed(1));
};

function summarize(rows, method) {
  const own = rows.filter((row) => row.method === method);
  const count = (list) => Object.fromEntries(VERDICTS.map((verdict) => [verdict, list.filter((row) => row.verdict === verdict).length]));
  const covered = own.filter((row) => row.covered);
  const beyond = own.filter((row) => !row.covered);
  // How long an answer takes is told by the answers: one that broke down has none.
  const seconds = own.filter((row) => row.verdict !== 'failed').map((row) => row.seconds);
  return {
    asked: own.length,
    ...count(own),
    covered: { asked: covered.length, ...count(covered), rightOn: covered.filter((row) => row.verdict === 'right').map((row) => row.key) },
    beyond: { asked: beyond.length, ...count(beyond) },
    medianSeconds: median(seconds),
    slowestSeconds: seconds.length > 0 ? Math.max(...seconds) : undefined,
    mostLeftOut: own.some((row) => row.leftOut !== undefined) ? Math.max(...own.map((row) => row.leftOut || 0)) : undefined,
    largestPrompt: own.length > 0 ? Math.max(...own.map((row) => row.largestPrompt || 0)) : undefined,
    medianLookups: median(own.filter((row) => row.lookups).map((row) => row.lookups.length))
  };
}

/**
 * Each condition with whether it was met, and all of them together.
 *
 * Ticking everything is the rival that matters: it needs no change to the
 * plugin, so lookups have to beat it too.
 */
function judge(today, lookup, everything) {
  const best = everything && everything.right > today.right ? everything : today;
  const fewestWrong = Math.min(today.wrong, everything ? everything.wrong : Infinity);
  // Question by question: one gained does not make up for one lost.
  const lost = today.covered.rightOn.filter((key) => !lookup.covered.rightOn.includes(key)).length;
  const checks = [
    { text: `Lookups are right more often than ${everything ? 'both other ways' : "today's"} (${lookup.right} against ${best.right})`, ok: lookup.right > best.right },
    {
      text: `Where today's paths hold the data, lookups lose at most ${BAR.mostLostOnCovered} that it gets right (${lost} lost; ${lookup.covered.right} right against ${today.covered.right})`,
      ok: lost <= BAR.mostLostOnCovered
    },
    { text: `Lookups are wrong no more often (${lookup.wrong} against ${fewestWrong})`, ok: lookup.wrong <= fewestWrong },
    { text: `Lookups break down on at most ${BAR.mostFailed * 100}% of the questions (${lookup.failed} of ${lookup.asked})`, ok: lookup.failed <= lookup.asked * BAR.mostFailed },
    { text: `A typical answer takes at most ${BAR.slowestTypicalSeconds} s (${lookup.medianSeconds} s)`, ok: lookup.medianSeconds <= BAR.slowestTypicalSeconds }
  ];
  const passed = checks.every((check) => check.ok);
  const tickAll = !passed && Boolean(everything) && everything.right > today.right && everything.wrong <= today.wrong;
  const advice = passed
    ? 'Passed: lookups are worth building into the plugin.'
    : tickAll
      ? 'Not passed: on this boat, ticking everything is the better change, and the plugin can already do it.'
      : "Not passed: keep today's method for now.";
  return { checks, passed, advice };
}

/**
 * Text from the model or the boat, on one line and as it was written: a
 * picture or a link in an answer must not become one in the report.
 */
const plain = (text) => String(text ?? '').replace(/\s*\n\s*/g, ' ').replace(/[\\`*_[\]<>!|~&]/g, '\\$&');

/**
 * The rows of questions that can be set side by side: every method was asked,
 * and the two that lookups have to beat gave an answer. One that broke down is
 * no weaker for it, only not measured. Lookups breaking down stays in: it
 * counts against them. An answer a person has to read first counts for no way,
 * so its question is left out until then.
 */
function matchedRows(rows, methods) {
  const answered = new Map();
  for (const row of rows) {
    if (row.verdict === 'unclear' || (row.verdict === 'failed' && row.method !== 'lookup')) continue;
    answered.set(row.key, new Set([...(answered.get(row.key) || []), row.method]));
  }
  return rows.filter((row) => methods.every((method) => (answered.get(row.key) || new Set()).has(method)));
}

/**
 * `questions` are all those chosen, as `{ key, question }`: one whose data went
 * away before it could be asked has no row, but was part of the plan.
 */
function reportText({ rows: all, facts, methods = Object.keys(METHODS), finished = true, questions = [] }) {
  const rows = matchedRows(all, methods);
  const answered = new Set(all.map((row) => row.key));
  const unasked = finished ? questions.filter(({ key }) => !answered.has(key)) : [];
  const asked = answered.size + unasked.length;
  const dropped = asked - new Set(rows.map((row) => row.key)).size;
  const unclear = all.filter((row) => row.verdict === 'unclear').length;
  const sums = Object.fromEntries(methods.map((method) => [method, summarize(rows, method)]));
  const out = ['# Lookup trial', '', ...facts.map((fact) => `- ${plain(fact)}`), ''];

  if (!finished) {
    out.push(`**No verdict: still running, or stopped after ${all.length} answers.**`, '');
  } else if (methods.length === Object.keys(METHODS).length && dropped > asked * BAR.mostLeftOut) {
    out.push(`**No verdict: ${dropped} of ${asked} questions were not answered every way, or are still to be read.${unclear > 0 ? '' : ' Run it again.'}**`, '');
  } else if (methods.length === Object.keys(METHODS).length && rows.length > 0) {
    const { checks, advice } = judge(sums.today, sums.lookup, sums.everything);
    out.push(`**${advice}**`, '');
    out.push(...checks.map((check) => `- ${check.ok ? '✅' : '❌'} ${check.text}`), '');
  }

  if (dropped > 0) out.push(`${dropped} question${dropped === 1 ? '' : 's'} not answered every way, or still to be read, ${dropped === 1 ? 'is' : 'are'} left out of this table.`, '');
  if (unclear > 0) out.push(`**${unclear} answer${unclear === 1 ? '' : 's'} to read:** marked "unclear" below. In results.json, change ${unclear === 1 ? 'its' : 'each'} \`verdict\` to right, partly or wrong, then make this report again with \`--report\`.`, '');
  out.push(`| | ${methods.map((method) => METHODS[method]).join(' | ')} |`, `|---|${methods.map(() => '---:|').join('')}`);
  const row = (label, pick) => out.push(`| ${label} | ${methods.map((method) => pick(sums[method]) ?? '–').join(' | ')} |`);
  row('Questions', (sum) => sum.asked);
  row('Right', (sum) => sum.right);
  row('Partly right', (sum) => sum.partly);
  row('Said "not available" though the boat has it', (sum) => sum.missed);
  row('**Wrong**', (sum) => sum.wrong);
  row('Failed (error or time-out)', (sum) => sum.failed);
  row('Right, of those the ticked paths cover', (sum) => `${sum.covered.right} of ${sum.covered.asked}`);
  row('Right, of the rest', (sum) => `${sum.beyond.right} of ${sum.beyond.asked}`);
  row('Typical answer, seconds', (sum) => sum.medianSeconds);
  row('Slowest answer, seconds', (sum) => sum.slowestSeconds);
  row('Readings left out for want of room, at most', (sum) => sum.mostLeftOut);
  row('Typical number of lookups', (sum) => sum.medianLookups);
  row('Largest prompt, tokens', (sum) => sum.largestPrompt);

  out.push('', '## Every question', '', 'The marking is automatic and can misread an answer: read the ones not marked right.', '');
  out.push(`| Question | Ticked? | ${methods.map((method) => METHODS[method]).join(' | ')} |`, `|---|---|${methods.map(() => '---|').join('')}`);
  const keys = [...new Set(all.map((item) => item.key))];
  for (const key of keys) {
    const of = (method) => all.find((item) => item.key === key && item.method === method);
    const any = all.find((item) => item.key === key);
    out.push(
      `| ${plain(any.question)} | ${any.covered ? 'yes' : 'no'} | ${methods
        .map((method) => {
          const item = of(method);
          return item ? `**${item.verdict}**${item.why ? ` (${plain(item.why)})` : ''}, ${item.seconds ?? '–'} s: ${plain(String(item.answer ?? '').slice(0, 400))}` : '–';
        })
        .join(' | ')} |`
    );
  }
  for (const { question } of unasked) out.push(`| ${plain(question)} | – | ${methods.map(() => 'not asked: its data was gone').join(' | ')} |`);

  const looked = all.filter((item) => item.method === 'lookup' && item.lookups);
  if (looked.length > 0) {
    out.push('', '## What was looked up', '');
    for (const item of looked) {
      // Nothing looked up is fine for what the model was told to start with,
      // and worth seeing for anything else, whatever the answer claims.
      const calls = item.lookups.map((call) => plain(`${call.name}(${JSON.stringify(call.args)})`)).join(', ') || '*nothing looked up*';
      out.push(`- ${plain(item.question)} → ${calls}`);
    }
  }
  return `${out.join('\n')}\n`;
}

module.exports = { judge, reportText, summarize };
