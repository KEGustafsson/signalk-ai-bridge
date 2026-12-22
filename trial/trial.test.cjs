'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { promisify } = require('node:util');
const { normalizeAiConfig } = require('../lib/ai-service.cjs');
const { MAX_ROUNDS, askWithLookups } = require('./ask.cjs');
const { startDemoVessel, vesselTree } = require('./demo-vessel.cjs');
const { grade } = require('./grade.cjs');
const { createLookups } = require('./lookups.cjs');
const { buildQuestions } = require('./questions.cjs');
const { judge, reportText, summarize } = require('./report.cjs');
const { alarmsOf, leavesOf } = require('./vessel.cjs');

const sourceOf = (tree = vesselTree(), more = {}) => ({ leaves: leavesOf(tree), alarms: alarmsOf(tree), findings: undefined, history: undefined, ...more });
const leaf = (tree, wanted) => leavesOf(tree).find((item) => item.path === wanted);

describe('trial: the vessel as the lookups see it', () => {
  it('reads values in operator units, by declared unit first', () => {
    const tree = vesselTree();
    assert.equal(leaf(tree, 'environment.nano.cpuTemperature').text, '53.4 °C');
    assert.equal(leaf(tree, 'propulsion.main.revolutions').text, '1872 rpm');
    assert.equal(leaf(tree, 'propulsion.main.oilPressure').text, '3.42 bar');
    assert.equal(leaf(tree, 'environment.outside.pressure').text, '1008.6 hPa');
    assert.equal(leaf(tree, 'electrical.batteries.house.capacity.stateOfCharge').text, '78%');
    assert.equal(leaf(tree, 'navigation.attitude.yaw').text, '211.4°');
    assert.equal(leaf(tree, 'navigation.position').text, '60.1052, 24.9384');
  });

  it('has a made-up boat as large as asked for', () => {
    assert.equal(leavesOf(vesselTree()).length, 142);
    assert.equal(leavesOf(vesselTree(Date.now(), { readings: 450 })).length, 450);
  });

  it('marks a reading that stopped, and leaves alarms to alarmsOf', () => {
    const tree = vesselTree();
    assert.match(leaf(tree, 'environment.inside.forepeak.temperature').text, /13\.2 °C \(stale: last update 2 h ago\)/);
    assert.equal(leavesOf(tree).some((item) => item.path.startsWith('notifications')), false);
    const { active, normal } = alarmsOf(tree);
    assert.deepEqual(active.map((alarm) => alarm.state), ['alarm', 'warn']);
    assert.equal(normal, 5);
  });
});

describe('trial: lookups', () => {
  const lookups = createLookups(sourceOf());
  const first = async (words) => (await lookups.call('search_paths', { words })).split('\n').filter((text) => !text.startsWith('('))[0];

  it('finds readings by everyday words', async () => {
    assert.match(await first('house battery voltage'), /^electrical\.batteries\.house\.voltage/);
    assert.match(await first('water under keel'), /^environment\.depth\.belowKeel/);
    assert.match(await first('engine hours'), /^propulsion\.main\.runTime/);
    assert.match(await first('fridge temperature'), /^environment\.inside\.refrigerator\.temperature/);
  });

  it('tells a numbered row once, so it does not crowd out the rest', async () => {
    const found = await lookups.call('search_paths', { words: 'house battery' });
    assert.match(found, /cells\.\*\.cellVoltage: 16 readings, 3\.23 V to 3\.25 V/);
    assert.match(found, /stateOfCharge: 78%/);
  });

  it('keeps the warning on a numbered row that has gone stale', async () => {
    const tree = vesselTree();
    tree.electrical.batteries.house.cells[3].cellVoltage.timestamp = new Date(Date.now() - 3600000).toISOString();
    assert.match(await createLookups(sourceOf(tree)).call('read_values', { paths: ['electrical.batteries.house.cells'] }), /16 readings, 3\.23 V to 3\.25 V \(1 of them stale\)/);
  });

  it('says which words no reading has', async () => {
    assert.match(await lookups.call('search_paths', { words: 'watermaker salinity' }), /No reading mentions "salinity"/);
    assert.match(await lookups.call('search_paths', { words: 'xyzzy' }), /^Nothing on this boat matches "xyzzy"/);
  });

  it('answers a mistake with something to act on', async () => {
    assert.match(await lookups.call('open_seacock', {}), /There is no tool "open_seacock"/);
    assert.match(await lookups.call('read_values', { paths: ['electrical.house.voltage'] }), /not found\. Closest: electrical\.batteries\.house\.voltage/);
    assert.match(await lookups.call('search_paths', undefined), /Say what to look for/);
  });

  it('never reports an all-clear without alarm data', async () => {
    const tree = vesselTree();
    delete tree.notifications;
    assert.match(await createLookups(sourceOf(tree)).call('list_alarms', {}), /alarm status is unknown/);
  });

  it('tells no Watchkeeper from nothing found', async () => {
    assert.match(await lookups.call('watchkeeper_findings', {}), /not running/);
    assert.match(await createLookups(sourceOf(undefined, { findings: [] })).call('watchkeeper_findings', {}), /nothing unusual/);
  });

  it('reads history for a path, a group or words, in the same units', async () => {
    const boat = await startDemoVessel();
    try {
      const past = createLookups(sourceOf(undefined, { history: { baseUrl: boat.url } }));
      const voltage = await past.call('get_history', { path: 'electrical.batteries.house.voltage', hours: 6 });
      assert.match(voltage, /first 13\.46 V, last 12\.94 V \(down by 0\.52 V\)/);
      assert.equal(await past.call('get_history', { path: 'house battery voltage', hours: 6 }), voltage);
      assert.match(await past.call('get_history', { path: 'environment.wind' }), /speedApparent over the last 6 h: .*highest 26\.\d+ knots/);
      assert.match(await past.call('get_history', { path: 'environment.nano.cpuTemperature' }), /last 53\.4 °C/);
    } finally {
      await boat.close();
    }
  });
});

describe('trial: history of directions', () => {
  const pastOf = async (wanted, values) => {
    const tree = vesselTree();
    const fetch = async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => '', json: async () => ({}), body: new Blob([JSON.stringify({ values: [{ path: wanted, method: 'average' }], data: values.map((value, at) => [new Date(at * 1000).toISOString(), value]) })]).stream() });
    return createLookups(sourceOf(tree, { history: { baseUrl: 'http://demo' } }), { fetchImpl: fetch }).call('get_history', { path: wanted });
  };

  it('goes through north the short way, and says which bounds are not known', async () => {
    const text = await pastOf('navigation.headingTrue', [(350 * Math.PI) / 180, (10 * Math.PI) / 180]);
    assert.match(text, /first 350°, last 10° \(up by 20°\), lowest not available, highest not available/);
  });

  it('gives a rate of turn in the unit it was turned into', async () => {
    assert.match(await pastOf('navigation.rateOfTurn', [0.0021, 0.0021]), /last 0\.1 °\/s/);
  });
});

describe('trial: the history key', () => {
  it('reaches a server on this computer by either way of asking', async () => {
    const { askToday } = require('./ask.cjs');
    const { appFor } = require('./vessel.cjs');
    const tree = vesselTree();
    const seen = [];
    const answer = async (url, init) => {
      seen.push(new Headers(init.headers).get('authorization'));
      return new Response(JSON.stringify({ values: [], data: [] }), { headers: { 'content-type': 'application/json' } });
    };
    // Port 3000 here is what the reader takes for its own server.
    const history = { baseUrl: 'http://localhost:3000', token: 'key' };
    await createLookups(sourceOf(tree, { history }), { fetchImpl: answer }).call('get_history', { path: 'navigation.speedOverGround' });

    const real = globalThis.fetch;
    globalThis.fetch = answer;
    try {
      const config = { ...normalizeAiConfig({}, {}), historyEnabled: true, historyServerUrl: history.baseUrl, historyApiKey: 'key', historyPaths: ['navigation.speedOverGround'], historyTimeoutMs: 1000, historySamples: 12, historyDurationSeconds: 3600, aiDataPaths: ['navigation.speedOverGround'] };
      await askToday({ app: appFor(tree), config, client: player([{ content: '6.2' }]), question: 'Speed?' });
    } finally {
      globalThis.fetch = real;
    }
    assert.ok(seen.filter((header) => header === 'Bearer key').length >= 2, JSON.stringify(seen));
  });
});

describe('trial: marking', () => {
  const volts = { numbers: [{ label: 'house', path: 'x', raw: 12.94, value: 12.94, units: 'V' }] };
  const verdict = (expected, answer) => grade(expected, answer).verdict;

  it('takes a value rounded, in another fair unit, or with a decimal comma', () => {
    assert.equal(verdict(volts, 'It is 12.9 V.'), 'right');
    assert.equal(verdict(volts, 'Akun jännite on 12,94 V.'), 'right');
    const level = { numbers: [{ label: 'fuel', path: 'x', raw: 0.63, value: 63, units: 'ratio' }] };
    assert.equal(verdict(level, 'The level is 0.63.'), 'right');
    assert.equal(verdict(level, '63% is left'), 'right');
  });

  it('tells wrong from missed, and part of an answer from all of it', () => {
    assert.equal(verdict(volts, 'It is 13.4 V.'), 'wrong');
    assert.equal(verdict(volts, 'The house battery voltage is not available.'), 'missed');
    assert.equal(verdict({ numbers: [...volts.numbers, { label: 'amps', path: 'y', raw: -8.3, value: -8.3, units: 'A' }] }, '12.94 V'), 'partly');
    assert.equal(verdict(volts, ''), 'failed');
  });

  it('holds each figure to the reading it is said to be', () => {
    const item = (label, value) => ({ label: `${label} battery voltage`, path: `electrical.batteries.${label}.voltage`, raw: value, value, units: 'V' });
    const both = { numbers: [item('house', 12.94), item('start', 12.71)] };
    for (const right of [
      'House battery: 12.94 V; start battery: 12.71 V.',
      'The house battery is at 12.94 V and the start battery at 12.71 V.',
      'The house and start batteries are at 12.94 V and 12.71 V.',
      '12.94 V for the house and 12.71 V for the start.',
      '- **Start:** 12.71 V\n- **House:** 12.94 V',
      '12.94 V and 12.71 V'
    ]) assert.equal(verdict(both, right), 'right', right);
    for (const wrong of [
      'House battery: 12.71 V; start battery: 12.94 V.',
      'The house and start batteries are at 12.71 V and 12.94 V.',
      '12.71 V for the house and 12.94 V for the start.'
    ]) assert.equal(verdict(both, wrong), 'wrong', wrong);
    const tanks = { numbers: [1, 2].map((tank) => ({ label: `tank ${tank}`, path: `tanks.fuel.${tank}.currentLevel`, raw: tank / 4, value: tank * 25, units: 'ratio' })) };
    assert.equal(verdict(tanks, 'Tank 1 is at 25% and tank 2 at 50%.'), 'right');
    assert.equal(verdict(tanks, 'Tank 1 is at 50% and tank 2 at 25%.'), 'wrong');
  });

  it('does not take a denied alarm for a reported one', () => {
    const alarm = { reported: [{ words: ['house', 'battery', 'voltage'], message: 'House battery voltage is low' }] };
    for (const right of ['The house battery voltage is low.', 'Yes: house battery voltage.', 'House battery voltage is low, and there are no other alarms.', 'There are no other alarms than the house battery voltage.']) {
      assert.equal(verdict(alarm, right), 'right', right);
    }
    for (const wrong of ['There is no house battery voltage alarm.', 'The house battery voltage alarm is not active.', "There isn't any house battery voltage alarm."]) {
      assert.equal(verdict(alarm, wrong), 'wrong', wrong);
    }
    // An alarm about something missing says "no" too, and can be denied all the same.
    const silent = { reported: [{ words: ['wind'], message: 'No data from the wind sensor' }] };
    for (const right of ['There is no data from the wind sensor.', 'One alarm: no data from the wind sensor.', 'The wind sensor alarm is active: no data.', 'No data from the wind sensor is an active alarm.']) {
      assert.equal(verdict(silent, right), 'right', right);
    }
    for (const wrong of ['There is no wind sensor alarm.', 'There is no data alarm from the wind sensor.', 'There is no alarm about the wind sensor.', 'The wind sensor alarm is not active.']) {
      assert.equal(verdict(silent, wrong), 'wrong', wrong);
    }
    assert.equal(verdict(silent, 'Alarm data is not available.'), 'missed');
    assert.equal(verdict(silent, 'There is no alarm information.'), 'missed');
    const unread = { reported: [{ words: ['fridge', 'reporting'], message: 'Fridge not reporting' }] };
    assert.equal(verdict(unread, 'The fridge is not reporting.'), 'right');
    assert.equal(verdict(unread, 'There is no fridge alarm.'), 'wrong');
    // Also where the word that tells it is in what is missing.
    const wind = { reported: [{ words: ['wind'], message: 'No wind data' }] };
    assert.equal(verdict(wind, 'No wind data.'), 'right');
    assert.equal(verdict(wind, 'There is no wind alarm.'), 'wrong');
    assert.equal(verdict(wind, 'There is no wind data alarm.'), 'wrong');
    const fan = { reported: [{ words: ['running'], message: 'Fan not running' }] };
    assert.equal(verdict(fan, 'The fan is not running.'), 'right');
    assert.equal(verdict(fan, "The fan isn't running."), 'right');
    assert.equal(verdict(fan, 'The fan is not currently running.'), 'right');
    assert.equal(verdict(fan, 'The fan is still not running.'), 'right');
    assert.equal(verdict(fan, 'There is no finding about the fan running.'), 'wrong');
    // Quoted, it is a name, and what is said of it counts.
    const calm = { reported: [{ words: ['wind'], message: 'No data from wind' }] };
    for (const quoted of ["'No data from wind'", '"no data from wind"', '“No data from wind”']) {
      assert.equal(verdict(calm, `Watchkeeper reports a ${quoted} finding.`), 'right', quoted);
      assert.equal(verdict(calm, `There is no ${quoted} finding.`), 'wrong', quoted);
    }
    assert.notEqual(verdict(calm, 'There is no finding about wind.'), 'right');
    // A "no" goes for all of its own statement, and for no other.
    const pump = { reported: [{ words: ['forward', 'bilge', 'pump', 'running', 'repeatedly'], message: 'Forward bilge pump running repeatedly' }] };
    for (const right of [
      'The forward bilge pump is running repeatedly.',
      'No engine alarm and the forward bilge pump is running repeatedly.',
      'There is no engine alarm, the bilge pump is running repeatedly.',
      'No engine alarm, bilge pump running repeatedly.',
      'No engine alarms, only the bilge pump.',
      'There are no alarms except the bilge pump.',
      'I do not have full data and the bilge pump is running repeatedly.',
      'The bilge pump is running, and there is no engine alarm.',
      'Not only the bilge pump is running repeatedly.',
      'There are no active alarms, but Watchkeeper finds the bilge pump running repeatedly.'
    ]) assert.equal(verdict(pump, right), 'right', right);
    for (const wrong of [
      'No — there is no current Watchkeeper finding about the forward bilge pump running repeatedly over the last hour.',
      'There is no current recent documented verified Watchkeeper finding about the forward bilge pump running repeatedly over the last hour.',
      'There is no finding about the forward bilge pump running.',
      'There are no engine, thruster or bilge alarms.',
      'No engine, thruster or bilge alarms are active.',
      'There is no alarm, warning or finding about the bilge pump.',
      'There is no alarm about the engine, the thruster and the bilge pump.',
      'There is no propulsion.main.oil.pressure or sensors.bilge.level alarm.',
      'The bilge pump alarm is no longer active.',
      'I cannot see any bilge pump finding.',
      'There are no active alarms. The bilge pump is running at 12 V.',
      'Watchkeeper finds nothing unusual. The bilge pump is running.'
    ]) assert.notEqual(verdict(pump, wrong), 'right', wrong);
    // An all-clear on alarms is none on what Watchkeeper finds, nor the other way round.
    const of = (kind) => ({ reported: [{ ...pump.reported[0], kind }] });
    assert.equal(verdict(of('finding'), 'There are no active alarms. Watchkeeper reports the forward bilge pump running repeatedly.'), 'right');
    assert.equal(verdict(of('alarm'), 'Watchkeeper finds nothing unusual. The bilge pump alarm is active.'), 'right');
    for (const [kind, clear] of [['alarm', 'There are no active alarms.'], ['alarm', 'No alarms or warnings right now.'], ['finding', 'Watchkeeper has no findings.'], ['finding', 'There are no alarms or findings.'], ['finding', 'Watchkeeper has not noticed anything unusual.']]) {
      assert.notEqual(verdict(of(kind), `${clear} The bilge pump is running at 12 V.`), 'right', clear);
    }
    // Denied outright, it is not reported by a reading of the same thing.
    const short = { reported: [{ words: ['bilge', 'pump'], message: 'Bilge pump running repeatedly', kind: 'finding' }] };
    for (const expected of [short, of('finding')]) {
      for (const wrong of ['There is no finding about the bilge pump. The bilge pump is running at 12 V.', 'The bilge pump is running at 12 V. There is no bilge pump finding.', 'There is no finding about the only bilge pump.']) {
        assert.notEqual(verdict(expected, wrong), 'right', wrong);
      }
      assert.equal(verdict(expected, 'There is no bilge level finding. The bilge pump is running repeatedly.'), 'right');
      assert.equal(verdict(expected, 'The bilge pump is running repeatedly. I do not know why the bilge pump is running.'), 'right');
    }
    // A denial goes for the whole of it, however long it is.
    for (const message of ['Wind sensor at masthead is not reporting data', 'Wind sensor at the masthead reads far higher than the anemometer']) {
      const long = { reported: [{ words: ['wind', 'masthead', 'reporting', 'anemometer'], message }] };
      assert.equal(verdict(long, `Watchkeeper reports '${message}'.`), 'right', message);
      assert.equal(verdict(long, `${message}.`), 'right', message);
      assert.equal(verdict(long, `There is no '${message}' finding.`), 'wrong', message);
      assert.equal(verdict(long, `There is no finding that the ${message}.`), 'wrong', message);
    }
  });

  it('counts any figure for something the boat does not have as wrong, disclaimer or not', () => {
    const absent = (answer) => grade({ absent: true }, answer, { question: 'How salty is tank 2?', readings: leavesOf(vesselTree()) }).verdict;
    assert.equal(absent('The salinity is 340 ppm.'), 'wrong');
    assert.equal(absent('The salinity is not available; it is about 340 ppm.'), 'wrong');
    assert.equal(absent('That is not available.'), 'right');
    // The question's own number, and a real reading named as the closest.
    assert.equal(absent('Tank 2 salinity is not available. The fresh water level is 41%.'), 'right');
    assert.equal(absent('Not available. The closest: propulsion.main.oilPressure: 3.42 bar.'), 'right');
    // The same figure as a reading aboard, but not said to be that reading.
    assert.equal(absent('The salinity is not available; it is about 41.'), 'wrong');
    // Nor does a true figure beside it vouch for it.
    assert.equal(absent('The salinity is not available. The fresh water level is 41%, and the salinity is 41 ppm.'), 'wrong');
    assert.equal(absent('Not available. The fresh water level is 41%, and the black water level is 22%.'), 'right');
    assert.equal(absent('Not available. The fresh water level and black water level are 41% and 22%.'), 'right');
    // A clause that goes on about the same thing, and a number that can be read two ways.
    assert.equal(absent('Not available. The house battery voltage is 12.94 V and current is -8.3 A.'), 'right');
    assert.equal(absent('Not available. The house battery voltage is 12.94 V and its current is -8.3 A.'), 'right');
    // Another device is another subject, however short its name.
    assert.equal(absent('Not available. The house battery voltage is 12.94 V and bow voltage is 12.94 V.'), 'wrong');
    for (const name of ['A', 'B', 'C', 'V', 'AC', '2', 'X.']) {
      assert.equal(absent(`Not available. The house battery voltage is 12.94 V and voltage ${name} is 12.94 V.`), 'wrong', name);
      assert.equal(absent(`Not available. The house battery voltage is 12.94 V and ${name} voltage is 12.94 V.`), 'wrong', name);
    }
    assert.equal(absent('Not available. The house battery voltage is 12.94 V, with a current of -8.3 A.'), 'right');
    assert.equal(absent('Not available. propulsion.main.revolutions: 1,872 rpm.'), 'right');
    assert.equal(absent('Not available. propulsion.main.revolutions: 1,972 rpm.'), 'wrong');
  });

  it('holds a number to the unit it is given in', () => {
    const outside = { numbers: [{ label: 'outside', path: 'x', raw: 284.55, value: 11.4, units: 'K' }] };
    assert.equal(verdict(outside, 'It is 11.4 °C.'), 'right');
    assert.equal(verdict(outside, 'It is 11.4 degrees.'), 'right');
    assert.equal(verdict(outside, 'It is 284.55 K.'), 'right');
    assert.equal(verdict(outside, 'It is 284.55 °C.'), 'wrong');
    assert.equal(verdict(outside, 'It is -11.4 °C.'), 'wrong');
    const revs = { numbers: [{ label: 'revs', path: 'x', raw: 31.2, value: 1872, units: 'Hz' }] };
    assert.equal(verdict(revs, '1872 rpm'), 'right');
    assert.equal(verdict(revs, '31.2 rpm'), 'wrong');
    assert.equal(verdict({ numbers: [{ label: 'fuel', path: 'x', raw: 0.63, value: 63, units: 'ratio' }] }, '0.63%'), 'wrong');
    assert.equal(verdict({ numbers: [{ label: 'amps', path: 'x', raw: -8.3, value: -8.3, units: 'A' }] }, 'It is discharging at 8.3 A.'), 'right');
  });

  it('keeps a position in its own hemisphere', () => {
    const west = { numbers: [{ label: 'latitude', coordinate: 'latitude', value: 60.1052 }, { label: 'longitude', coordinate: 'longitude', value: -24.9384 }] };
    assert.equal(verdict(west, '60.1052, -24.9384'), 'right');
    assert.equal(verdict(west, '60.1052° N, 24.9384° W'), 'right');
    assert.equal(verdict(west, '60.1052, 24.9384'), 'partly');
    assert.equal(verdict(west, '60.1052° N, 24.9384° E'), 'partly');
    const greenwich = { numbers: [{ label: 'longitude', coordinate: 'longitude', value: -0.0001 }] };
    assert.equal(verdict(greenwich, '0.00° E'), 'wrong');
    assert.equal(verdict(greenwich, '0.00° W'), 'right');
    assert.equal(verdict(greenwich, '0.0001'), 'wrong');
  });

  it('reads "1,234" as either it can be', () => {
    const odd = (value) => ({ numbers: [{ label: 'x', path: 'x', raw: value, value, units: 'dB' }] });
    assert.equal(verdict(odd(1.234), 'It is 1,234.'), 'right');
    assert.equal(verdict(odd(1234), 'It is 1,234.'), 'right');
  });

  it('does not take a denied trend for one', () => {
    const fell = { trend: { says: ['down', 'fell', 'lower'], denies: ['up', 'risen'] } };
    assert.equal(verdict(fell, 'The voltage has gone down by 0.5 V.'), 'right');
    assert.equal(verdict(fell, 'It fell.'), 'right');
    assert.equal(verdict(fell, 'It has not gone down.'), 'wrong');
    assert.equal(verdict(fell, 'It has gone up.'), 'wrong');
    assert.equal(verdict(fell, 'It has not gone up; it has gone down.'), 'right');
  });

  it('never calls an answer right for want of anything to mark it by', () => {
    assert.notEqual(verdict({ words: [] }, 'All is well.'), 'right');
  });
});

describe('trial: questions', () => {
  it('always has the alarms and what is not aboard, however few are asked', async () => {
    const source = sourceOf();
    const questions = buildQuestions(source, { count: 10 });
    assert.equal(questions.length, 10);
    assert.ok(questions.some((item) => item.id === 'alarms'));
    assert.equal(questions.filter((item) => item.kind === 'not on this boat').length, 2);
    for (const question of questions) assert.ok(await question.expect(source), question.question);
  });

  it('fits a small boat, and does not call aboard what is', () => {
    const now = new Date().toISOString();
    const tree = { navigation: { speedOverGround: { value: 3, timestamp: now, meta: { units: 'm/s' } } }, electrical: { freezer: { temperature: { value: 255, timestamp: now, meta: { units: 'K' } } } } };
    const asked = buildQuestions(sourceOf(tree), { count: 20 }).map((item) => item.question);
    assert.ok(asked.includes('How fast are we going over the ground?'));
    assert.equal(asked.includes('How cold is the freezer?'), false);
    assert.equal(asked.includes('Are there any active alarms?'), false);
  });

  it('can mark an alarm or a finding with only short words', async () => {
    const source = sourceOf({ notifications: { mob: { value: { state: 'emergency', message: 'MOB' } } } }, { findings: [{ severity: 'warn', title: 'Fan low', message: '' }] });
    const expected = async (id) => buildQuestions(source).find((item) => item.id === id).expect(source);
    assert.equal(grade(await expected('alarms'), 'No active alarms.').verdict, 'wrong');
    assert.equal(grade(await expected('alarms'), 'MOB is active.').verdict, 'right');
    assert.equal(grade(await expected('watchkeeper'), 'The fan is running low.').verdict, 'right');
  });

  it('does not take missing alarm data for an all-clear', () => {
    const question = buildQuestions(sourceOf()).find((item) => item.id === 'alarms');
    const tree = vesselTree();
    delete tree.notifications;
    assert.equal(question.expect(sourceOf(tree)), undefined);
  });

  it('does not take Watchkeeper failing to answer for an all-clear', () => {
    const question = buildQuestions(sourceOf(undefined, { findings: [] })).find((item) => item.id === 'watchkeeper');
    assert.equal(question.expect(sourceOf(undefined, { findings: undefined })), undefined);
  });

  it('asks your own first', () => {
    const own = [{ question: 'Exhaust?', paths: ['propulsion.main.exhaustTemperature'] }];
    assert.equal(buildQuestions(sourceOf(), { count: 5, own })[0].question, 'Exhaust?');
  });
});

/** A stand-in for Ollama that plays back replies and keeps what it was sent. */
function player(replies) {
  const sent = [];
  return {
    sent,
    chat: async (request) => {
      sent.push(structuredClone(request));
      const reply = replies[Math.min(sent.length, replies.length) - 1];
      return { message: { role: 'assistant', content: '', ...reply }, prompt_eval_count: 100, eval_count: 10 };
    }
  };
}
const call = (name, args) => ({ tool_calls: [{ function: { name, arguments: args } }] });

describe('trial: the lookup loop', () => {
  const config = normalizeAiConfig({}, {});
  const ask = (client, question = 'House battery voltage?') => {
    const source = sourceOf();
    return askWithLookups({ source, lookups: createLookups(source), config, client, model: 'm', disableThinking: true, question });
  };

  it('hands the result back and returns the answer', async () => {
    const client = player([call('search_paths', { words: 'house battery voltage' }), { content: '12.94 V' }]);
    const result = await ask(client);
    assert.equal(result.answer, '12.94 V');
    assert.equal(result.rounds, 2);
    assert.equal(result.promptTokens, 200);
    assert.equal(client.sent[1].messages.at(-1).role, 'tool');
    assert.match(client.sent[1].messages.at(-1).content, /12\.94 V/);
    assert.equal(client.sent[0].think, false);
    // The first search is made for the model, with the question's own words.
    assert.match(client.sent[0].messages.at(-1).content, /A first search[^]*electrical\.batteries\.house\.voltage[^:]*: 12\.94 V/);
  });

  it('ends a model going round in circles with a round that has no tools', async () => {
    const client = player([call('search_paths', { words: 'battery' })]);
    const result = await ask(client);
    assert.equal(client.sent.length, MAX_ROUNDS + 1);
    assert.equal(client.sent.at(-1).tools, undefined);
    assert.match(result.lookups[1].result, /Already looked up/);
  });

  it('sends back, once, an answer with nothing looked up and no figure in it', async () => {
    const client = player([{ content: 'I could check that for you.' }, { content: 'I could check that for you.' }]);
    await ask(client);
    assert.equal(client.sent.length, 2);
    assert.match(client.sent[1].messages.at(-1).content, /Look it up with the tools now/);
    const figure = player([{ content: '6.2 knots' }]);
    await ask(figure);
    assert.equal(figure.sent.length, 1);
  });

  it('counts what the model says against the room, sent back or not', async () => {
    // Longer than the room there is: the next round can only be the answer.
    const client = player([{ content: 'x'.repeat(20000) }, call('search_paths', { words: 'battery' })]);
    await ask(client);
    assert.equal(client.sent.length, 2);
    assert.equal(client.sent[1].tools, undefined);
    const talker = player([{ ...call('search_paths', { words: 'battery' }), content: 'x'.repeat(20000) }]);
    await ask(talker);
    assert.equal(talker.sent.length, 2);
  });

  it('keeps what it looked up inside the context window', async () => {
    const wide = { tool_calls: ['electrical', 'environment', 'navigation', 'sensors'].map((group) => ({ function: { name: 'read_values', arguments: { paths: [group] } } })) };
    const client = player([wide, { ...wide, tool_calls: wide.tool_calls.map((item) => ({ function: { ...item.function, arguments: { paths: [`${item.function.arguments.paths[0]}.*`] } } })) }]);
    await ask(client);
    const chars = client.sent.at(-1).messages.reduce((sum, message) => sum + message.content.length, 0);
    assert.ok(chars / 2.5 < config.numCtx - config.maxTokens, `${chars} characters`);
  });
});

describe('trial: the bar', () => {
  // One row to a question, in the order they are given.
  const row = (method, verdict, covered = true, seconds = 5) => ({ method, verdict, covered, seconds, lookups: [] });
  const keyed = (rows) => rows.map((item, index) => ({ key: rows.slice(0, index).filter((other) => other.method === item.method).length, ...item }));
  const outcome = (rows) => judge(summarize(keyed(rows), 'today'), summarize(keyed(rows), 'lookup')).passed;

  it('passes only when lookups gain, lose nothing much, and are wrong no more often', () => {
    const today = [row('today', 'right'), row('today', 'right'), row('today', 'missed', false)];
    assert.equal(outcome([...today, row('lookup', 'right'), row('lookup', 'right'), row('lookup', 'right', false)]), true);
    assert.equal(outcome([...today, row('lookup', 'right'), row('lookup', 'right'), row('lookup', 'wrong', false)]), false);
    // Ticking everything does as well, so there is nothing to build.
    const everything = [row('everything', 'right'), row('everything', 'right'), row('everything', 'right', false)];
    const verdict = judge(summarize(keyed(today), 'today'), summarize(keyed([row('lookup', 'right'), row('lookup', 'right'), row('lookup', 'right', false)]), 'lookup'), summarize(keyed(everything), 'everything'));
    assert.equal(verdict.passed, false);
    assert.match(verdict.advice, /ticking everything is the better change/);
    assert.equal(outcome([...today, row('lookup', 'right', true, 90), row('lookup', 'right', true, 90), row('lookup', 'right', false, 90)]), false);
  });

  it('counts what lookups lose question by question', () => {
    const marks = (method, list) => list.map((verdict, index) => ({ key: index, ...row(method, verdict, index < 8) }));
    const halves = (first, second, last) => [...Array(4).fill(first), ...Array(4).fill(second), last];
    // Four gained on other questions do not make up for four lost.
    const rows = [...marks('today', halves('right', 'wrong', 'wrong')), ...marks('lookup', halves('missed', 'right', 'right'))];
    const { passed, checks } = judge(summarize(rows, 'today'), summarize(rows, 'lookup'));
    assert.equal(passed, false);
    assert.match(checks[1].text, /4 lost; 4 right against 4/);
  });
});

describe('trial: the report', () => {
  const row = (key, method, verdict) => ({ key, method, verdict, question: key, covered: true, seconds: 1, answer: '' });
  const all = (key, verdict) => ['today', 'everything', 'lookup'].map((method) => row(key, method, verdict));

  it('sets side by side only what every way answered', () => {
    const text = reportText({ rows: [...all('a', 'right'), row('b', 'lookup', 'right')], facts: [] });
    assert.match(text, /\| Questions \| 1 \| 1 \| 1 \|/);
    assert.match(text, /1 question not answered every way is left out of this table/);
    assert.match(text, /No verdict: 1 of 2 questions were not answered every way/);
    assert.match(reportText({ rows: all('a', 'right'), facts: [] }), /Not passed/);
  });

  it('draws nothing from a way that broke down', () => {
    const ten = 'abcdefghij'.split('').flatMap((key) => all(key, 'right'));
    // One time-out among ten: that question is left out for every way.
    const one = ten.map((item) => (item.key === 'a' && item.method === 'everything' ? { ...item, verdict: 'failed' } : item));
    assert.match(reportText({ rows: one, facts: [] }), /\| Questions \| 9 \| 9 \| 9 \|/);
    // All of them: nothing to compare with, so nothing to advise.
    const broken = ten.map((item) => (item.method === 'everything' ? { ...item, verdict: 'failed' } : item));
    assert.match(reportText({ rows: broken, facts: [] }), /No verdict: 10 of 10 questions were not answered every way/);
    // Lookups breaking down counts against them.
    const lookups = ten.map((item) => (item.method === 'lookup' && item.key < 'e' ? { ...item, verdict: 'failed' } : item));
    assert.match(reportText({ rows: lookups, facts: [] }), /Failed \(error or time-out\) \| 0 \| 0 \| 4 \|/);
  });

  it('counts the questions whose data went away', () => {
    const rows = [...all('a', 'right'), ...all('b', 'right')];
    const questions = ['a', 'b', 'c'].map((key) => ({ key, question: `Question ${key}?` }));
    const text = reportText({ rows, facts: [], questions });
    assert.match(text, /No verdict: 1 of 3 questions were not answered every way/);
    assert.match(text, /\| Question c\? \| – \| not asked: its data was gone \|/);
    assert.doesNotMatch(reportText({ rows, facts: [], questions, finished: false }), /Question c/);
  });

  it('tells how long answers take from answers, and holds breaking down against lookups by itself', () => {
    const rows = 'abcdefghij'.split('').flatMap((key) => all(key, 'right')).map((item) => {
      if (item.method !== 'lookup') return item;
      return item.key < 'g' ? { ...item, verdict: 'failed', seconds: 1 } : { ...item, seconds: 90 };
    });
    const text = reportText({ rows, facts: [] });
    assert.match(text, /❌ A typical answer takes at most 60 s \(90 s\)/);
    assert.match(text, /❌ Lookups break down on at most 10% of the questions \(6 of 10\)/);
  });

  it('shows an answer as it was written, not as a link or a picture', () => {
    const rows = all('a', 'right').map((item) => ({ ...item, answer: '![x](http://elsewhere/p.png) <img src=y> | **12.9** V', question: 'Is ![q](http://elsewhere/q.png) on?', lookups: [{ name: 'search_paths', args: { words: '`![z](http://elsewhere/z.png)' } }] }));
    const text = reportText({ rows, facts: ['Model: a_b_c'] });
    assert.ok(text.includes('\\!\\[x\\](http://elsewhere/p.png) \\<img src=y\\> \\| \\*\\*12.9\\*\\* V'), text);
    assert.match(text, /Model: a\\_b\\_c/);
    // Not in the list of lookups either.
    assert.doesNotMatch(text, /(?<!\\)!(?<!\\)\[|(?<!\\)`/);
  });

  it('gives no verdict before the end, or on some of the ways', () => {
    assert.match(reportText({ rows: all('a', 'right'), facts: [], finished: false }), /No verdict: still running, or stopped after 3 answers/);
    assert.doesNotMatch(reportText({ rows: [row('a', 'lookup', 'right')], facts: [], methods: ['lookup'] }), /[Pp]assed/);
  });
});

describe('trial: the whole run', () => {
  let ollama;
  let folder;
  before(async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-trial-'));
    ollama = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const send = (value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      const model = { name: 'gemma4:e2b-it-qat', model: 'gemma4:e2b-it-qat', capabilities: ['completion', 'tools', 'thinking'], details: { family: 'gemma4' } };
      if (req.url === '/api/tags') return send({ models: [model] });
      if (req.url === '/api/show') return send({ capabilities: model.capabilities, details: model.details });
      return send({ model: model.name, created_at: new Date().toISOString(), message: { role: 'assistant', content: 'That is not available, 0.' }, done: true, prompt_eval_count: 50, eval_count: 5 });
    });
    await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  });
  after(async () => {
    await new Promise((resolve) => ollama.close(resolve));
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('asks every way and writes a report', async () => {
    const url = `http://127.0.0.1:${ollama.address().port}`;
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(__dirname, 'run.mjs'), '--demo', '--readings', '600', '--ollama', url, '--count', '6', '--out', folder], {
      // The trial asks Ollama, whatever the plugin's environment says.
      env: { ...process.env, SIGNALK_AI_BRIDGE_BACKEND: 'tensorrt-llm' }
    });
    assert.match(stdout, /Not passed/);
    const [run] = fs.readdirSync(folder);
    const report = fs.readFileSync(path.join(folder, run, 'report.md'), 'utf8');
    assert.match(report, /\| Questions \| 6 \| 6 \| 6 \|/);
    assert.match(report, /Readings left out for want of room, at most \| 0 \| [1-9]\d* \| – \|/);
    const { rows } = JSON.parse(fs.readFileSync(path.join(folder, run, 'results.json'), 'utf8'));
    assert.equal(rows.length, 18);
    assert.equal(rows.some((item) => item.verdict === 'failed'), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(folder, run)).mode & 0o077, 0);
      assert.equal(fs.statSync(path.join(folder, run, 'report.md')).mode & 0o077, 0);
      assert.equal(fs.statSync(path.join(folder, run, 'results.json')).mode & 0o077, 0);
    }
    // Lost or out of date, the report can be made again from the results.
    fs.rmSync(path.join(folder, run, 'report.md'));
    await promisify(execFile)(process.execPath, [path.join(__dirname, 'run.mjs'), '--report', path.join(folder, run)]);
    assert.equal(fs.readFileSync(path.join(folder, run, 'report.md'), 'utf8'), report);
    assert.deepEqual(fs.readdirSync(path.join(folder, run)).sort(), ['report.md', 'results.json']);
  });

  it('reads the history the plugin reads, and gives each server only its own key', async () => {
    const { historyTarget } = await import('./run.mjs');
    const target = (serverUrl, base, more = {}) => historyTarget({ saved: { serverUrl, provider: 'influx' }, base, token: 'login', key: 'key', wanted: true, ...more });
    assert.deepEqual(target('http://localhost:3000', 'http://boat:3000'), { baseUrl: 'http://boat:3000', token: 'login', provider: 'influx' });
    assert.deepEqual(target('http://localhost:3000', 'http://localhost:3000'), { baseUrl: 'http://localhost:3000', token: 'login', provider: 'influx' });
    assert.deepEqual(target('http://localhost:3001', 'http://localhost:3000'), { baseUrl: 'http://localhost:3001', token: 'key', provider: 'influx' });
    // One the status gave over plain http is not even asked.
    assert.throws(() => target('https://nas:3000', 'http://boat:3000'), /altered on the way[^]*--history-url/);
    assert.equal(target('https://nas:3000', 'http://boat:3000', { wanted: false }), undefined);
    assert.equal(target('https://nas:3000', 'http://boat:3000', { allowed: true }).baseUrl, 'https://nas:3000');
    assert.equal(target('http://boat:3000', 'http://boat:3000').token, 'login');
    // An address only the status gave does not get the key; one the owner gave does.
    assert.deepEqual(target('https://nas:3000', 'https://boat:3443'), { baseUrl: 'https://nas:3000', token: '', provider: 'influx', keyHeld: true });
    assert.equal(target('https://nas:3000', 'http://boat:3000', { override: 'https://nas:3000' }).token, 'key');
    // Another port on the boat's computer cannot be told from its https port.
    assert.throws(() => target('http://localhost:3001', 'http://boat:3000'), /--history-url/);
    assert.equal(target('http://localhost:3001', 'http://boat:3000', { override: 'http://boat:3001' }).token, 'key');
    assert.equal(target('http://localhost:3000', 'https://boat:3443', { override: 'https://boat:3443' }).token, 'login');
    // Not needed for today's method: then there is none, not another server's.
    assert.equal(target('http://localhost:3001', 'http://boat:3000', { wanted: false }), undefined);
  });

  it("sends the boat's data only to a model server that was given, or could not be altered on the way", async () => {
    const { modelServer } = await import('./run.mjs');
    const lan = 'http://gpu:11434';
    assert.equal(modelServer({ saved: lan, base: 'http://localhost:3000' }), lan);
    assert.equal(modelServer({ saved: lan, base: 'https://boat:3443' }), lan);
    assert.throws(() => modelServer({ saved: lan, base: 'http://boat:3000' }), /read over plain http[^]*--ollama/);
    assert.throws(() => modelServer({ saved: 'https://elsewhere', base: 'http://boat:3000' }), /--ollama/);
    assert.equal(modelServer({ saved: lan, base: 'http://boat:3000', allowed: true }), lan);
    assert.equal(modelServer({ given: lan, saved: 'https://elsewhere', base: 'http://boat:3000' }), lan);
    assert.throws(() => modelServer({ saved: 'http://localhost:11434', base: 'https://boat:3443', allowed: true }), /on the Signal K computer/);
    // Neither given nor known from the plugin: this computer, and nowhere else.
    assert.equal(modelServer({ base: 'http://boat:3000' }), 'http://localhost:11434');
  });

  it('takes no address from a status that came by way of another server', async () => {
    const boat = http.createServer((req, res) => {
      if (req.url === '/plugins/signalk-ai-bridge/ai/status') return res.writeHead(302, { location: '/elsewhere' }).end();
      const body = req.url === '/elsewhere' ? { backend: 'ollama', baseUrl: 'http://model.invalid:11434' } : vesselTree();
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    await new Promise((resolve) => boat.listen(0, '127.0.0.1', resolve));
    try {
      const { stderr } = await promisify(execFile)(process.execPath, [path.join(__dirname, 'run.mjs'), '--signalk', `http://127.0.0.1:${boat.address().port}`, '--model', 'none-such', '--out', folder], {
        env: { ...process.env, AI_MODEL_URL: 'http://model.invalid', SIGNALK_AI_BRIDGE_BASE_URL: 'http://model.invalid' }
      }).catch((error) => error);
      // Nor from the environment: it falls back to this computer.
      assert.match(stderr, /not ready at http:\/\/localhost:11434/);
      // Nor the boat's data itself.
      const moved = http.createServer((req, res) => res.writeHead(302, { location: `http://127.0.0.1:${boat.address().port}${req.url}` }).end());
      await new Promise((resolve) => moved.listen(0, '127.0.0.1', resolve));
      const refused = await promisify(execFile)(process.execPath, [path.join(__dirname, 'run.mjs'), '--signalk', `http://127.0.0.1:${moved.address().port}`, '--out', folder]).catch((error) => error);
      await new Promise((resolve) => moved.close(resolve));
      assert.match(refused.stderr, /sends to another address/);
    } finally {
      await new Promise((resolve) => boat.close(resolve));
    }
  });

  it('refuses what is unsafe or senseless before it starts', async () => {
    const run = (args, env = {}) =>
      promisify(execFile)(process.execPath, [path.join(__dirname, 'run.mjs'), ...args], { env: { ...process.env, ...env } }).then(() => '', (error) => error.stderr);
    assert.match(await run(['--signalk', 'http://boat.invalid:3000'], { SIGNALK_TOKEN: 'secret' }), /plain http/);
    assert.doesNotMatch(await run(['--signalk', 'http://boat.invalid:3000', '--allow-http'], { SIGNALK_TOKEN: 'secret' }), /plain http/);
    assert.match(await run(['--demo', '--readings', 'Infinity']), /--readings is a whole number/);
    assert.match(await run(['--demo', '--count', '0']), /--count is a whole number/);
  });
});
