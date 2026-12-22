'use strict';

const http = require('node:http');

/**
 * A made-up boat behind the real URLs, so the trial can be tried, and tested,
 * without one: the vessel tree, the History API, Watchkeeper's status and the
 * plugin's own status.
 */

const C = 273.15;
const KNOT = 0.514444;

// path: [SI value, unit, display name]
const READINGS = {
  'navigation.speedOverGround': [6.2 * KNOT, 'm/s'],
  'navigation.speedThroughWater': [5.8 * KNOT, 'm/s'],
  'navigation.courseOverGroundTrue': [3.752, 'rad'],
  'navigation.headingTrue': [3.691, 'rad'],
  'navigation.headingMagnetic': [3.52, 'rad'],
  'navigation.magneticVariation': [0.171, 'rad'],
  'navigation.rateOfTurn': [0.0021, 'rad/s'],
  'navigation.trip.log': [48152, 'm'],
  'navigation.log': [18530000, 'm'],
  'navigation.gnss.satellites': [14, ''],
  'navigation.gnss.horizontalDilution': [0.8, ''],
  'navigation.gnss.antennaAltitude': [3.4, 'm'],
  'environment.depth.belowKeel': [7.4, 'm'],
  'environment.depth.belowTransducer': [8.6, 'm'],
  'environment.depth.belowSurface': [9.1, 'm'],
  'environment.wind.speedApparent': [8.9, 'm/s'],
  'environment.wind.angleApparent': [0.61, 'rad'],
  'environment.wind.speedTrue': [7.1, 'm/s'],
  'environment.wind.directionTrue': [4.31, 'rad'],
  'environment.outside.temperature': [C + 11.4, 'K'],
  'environment.outside.pressure': [100860, 'Pa'],
  'environment.outside.relativeHumidity': [0.81, 'ratio'],
  'environment.outside.dewPointTemperature': [C + 8.2, 'K'],
  'environment.water.temperature': [C + 9.7, 'K'],
  'environment.inside.saloon.temperature': [C + 19.3, 'K'],
  'environment.inside.saloon.relativeHumidity': [0.52, 'ratio'],
  'environment.inside.engineRoom.temperature': [C + 38.6, 'K'],
  'environment.inside.refrigerator.temperature': [C + 5.1, 'K'],
  'environment.nano.cpuTemperature': [C + 53.4, 'K'],
  'environment.nano.gpuTemperature': [C + 51.8, 'K'],
  'environment.nano.cpuUtilisation': [0.23, 'ratio'],
  'environment.nano.memoryUtilisation': [0.72, 'ratio'],
  'environment.nano.sdUtilisation': [0.3, 'ratio'],
  'environment.rpi.cpuTemperature': [C + 47.2, 'K'],
  'environment.rpi.cpuUtilisation': [0.11, 'ratio'],
  'environment.sun.sunrise': [1.2, ''],
  'electrical.batteries.house.voltage': [12.94, 'V', 'House battery voltage'],
  'electrical.batteries.house.current': [-8.3, 'A', 'House battery current'],
  'electrical.batteries.house.power': [-107, 'W'],
  'electrical.batteries.house.temperature': [C + 17.8, 'K'],
  'electrical.batteries.house.capacity.stateOfCharge': [0.78, 'ratio'],
  'electrical.batteries.house.capacity.timeRemaining': [122400, 's'],
  'electrical.batteries.house.capacity.dischargeSinceFull': [237600, 'C'],
  'electrical.batteries.start.voltage': [12.71, 'V'],
  'electrical.batteries.bowThruster.voltage': [12.48, 'V'],
  'electrical.solar.roof.voltage': [31.2, 'V'],
  'electrical.solar.roof.current': [4.1, 'A'],
  'electrical.solar.roof.panelPower': [128, 'W'],
  'electrical.solar.roof.yieldToday': [1684800, 'J'],
  'electrical.chargers.shore.voltage': [13.1, 'V'],
  'electrical.alternators.main.voltage': [14.21, 'V'],
  'electrical.alternators.main.current': [36.5, 'A'],
  'electrical.victron.dcdc.voltageIn': [13.84, 'V'],
  'electrical.victron.dcdc.voltageOut': [12.96, 'V'],
  'electrical.inverters.galley.ac.voltage': [230.4, 'V'],
  'propulsion.main.revolutions': [31.2, 'Hz'],
  'propulsion.main.coolantTemperature': [C + 81.6, 'K'],
  'propulsion.main.exhaustTemperature': [C + 49.3, 'K'],
  'propulsion.main.oilPressure': [342000, 'Pa'],
  'propulsion.main.runTime': [6735600, 's'],
  'propulsion.main.engineLoad': [0.46, 'ratio'],
  'propulsion.main.fuel.rate': [1.25e-6, 'm3/s'],
  'propulsion.main.transmission.oilPressure': [1210000, 'Pa'],
  'tanks.fuel.main.currentLevel': [0.63, 'ratio'],
  'tanks.fuel.main.capacity': [0.24, 'm3'],
  'tanks.freshWater.forward.currentLevel': [0.41, 'ratio'],
  'tanks.freshWater.forward.capacity': [0.3, 'm3'],
  'tanks.blackWater.aft.currentLevel': [0.22, 'ratio'],
  'steering.rudderAngle': [-0.047, 'rad'],
  'steering.autopilot.target.headingTrue': [3.7, 'rad'],
  'performance.polarSpeed': [6.9 * KNOT, 'm/s'],
  'performance.velocityMadeGood': [4.4 * KNOT, 'm/s'],
  'networking.lte.rsrp': [-97, 'dB'],
  'networking.lte.rsrq': [-10, 'dB'],
  'networking.lte.sinr': [8, 'dB'],
  'networking.lte.bytesReceived': [48211902, ''],
  'networking.wifi.clients': [6, ''],
  'sensors.bilge.level': [0.02, 'm'],
  'sensors.bilge.pumpCycles': [3, ''],
  'sensors.ruuvi.cockpit.temperature': [C + 12.1, 'K'],
  'sensors.ruuvi.cockpit.batteryVoltage': [2.91, 'V'],
  'sensors.ruuvi.forepeak.temperature': [C + 14.6, 'K'],
  'sensors.ruuvi.forepeak.batteryVoltage': [2.87, 'V'],
  'sensors.ruuvi.galley.temperature': [C + 20.2, 'K'],
  'sensors.ruuvi.galley.batteryVoltage': [2.95, 'V'],
  'vision.system.inferenceFps': [12.1, 'Hz'],
  'vision.system.gpuLoad': [0.61, 'ratio'],
  'control.remoteController.linkQuality': [0.97, 'ratio']
};
// Real boats carry hundreds of readings nobody asks about; they are what
// makes finding the right one work.
for (let cell = 1; cell <= 16; cell += 1) READINGS[`electrical.batteries.house.cells.${cell}.cellVoltage`] = [3.23 + cell / 1000, 'V'];
for (let sat = 1; sat <= 14; sat += 1) READINGS[`sensors.gnss.satellites.${sat}.snr`] = [30 + sat, 'dB'];
for (let core = 0; core < 6; core += 1) READINGS[`environment.nano.cores.${core}.frequency`] = [1.2e9 + core * 1e7, 'Hz'];
for (let relay = 1; relay <= 8; relay += 1) READINGS[`electrical.switches.bank.${relay}.current`] = [relay / 7, 'A'];

// With the position, the attitude's three, the name and the stopped sensor.
const leafCount = Object.keys(READINGS).length + 4 + 6;

const STATES = { 'navigation.state': 'motoring', 'electrical.chargers.shore.chargingMode': 'off', 'steering.autopilot.state': 'auto', 'propulsion.main.state': 'started' };

const NOTIFICATIONS = {
  'navigation.anchor': ['normal', 'Value is within normal range'],
  'environment.depth.belowKeel': ['normal', 'Value is within normal range'],
  'propulsion.main.coolantTemperature': ['normal', 'Value is within normal range'],
  'electrical.batteries.house.voltage': ['normal', 'Value is within normal range'],
  'tanks.blackWater.aft.currentLevel': ['normal', 'Value is within normal range'],
  'sensors.bilge.level': ['alarm', 'Bilge water level is high'],
  'electrical.batteries.bowThruster.voltage': ['warn', 'Bow thruster battery voltage is low']
};

const FINDINGS = [
  { severity: 'warn', title: 'Main exhaust temperature higher than usual', message: '49.3 °C, usually 43.0 °C – clearly outside its normal range', path: 'propulsion.main.exhaustTemperature' },
  { severity: 'warn', title: 'LTE rsrp lower than usual', message: '-97, usually -84 – a little outside its normal range', path: 'networking.lte.rsrp' }
];

// A selection an owner might plausibly have saved: the instruments, the
// batteries and the engine, but not the corners of the boat.
const SELECTION = [
  'notifications.*', 'navigation.position', 'navigation.speedOverGround', 'navigation.courseOverGroundTrue', 'navigation.headingTrue',
  'environment.depth.belowKeel', 'environment.wind.speedApparent', 'environment.wind.angleApparent',
  'electrical.batteries.house.voltage', 'electrical.batteries.house.current', 'electrical.batteries.house.capacity.stateOfCharge',
  'electrical.batteries.start.voltage', 'propulsion.main.revolutions', 'propulsion.main.coolantTemperature', 'propulsion.main.oilPressure',
  'tanks.fuel.main.currentLevel'
];

function put(tree, path, node) {
  const parts = path.split('.');
  let at = tree;
  for (const part of parts.slice(0, -1)) at = at[part] ??= {};
  at[parts.at(-1)] = { ...(at[parts.at(-1)] || {}), ...node };
}

const PLACES = ['cockpit', 'forepeak', 'galley', 'aftCabin', 'guestCabin', 'heads', 'engineRoom', 'lazarette', 'chartTable', 'locker', 'wetLocker', 'bilgeAft', 'mast', 'flybridge', 'garage', 'pilothouse'];

/** More of what fills a real boat's tree, a device at a time, until there are `count` in all. */
function* more() {
  for (let unit = 1; ; unit += 1) {
    const place = `${PLACES[(unit - 1) % PLACES.length]}${unit > PLACES.length ? Math.ceil(unit / PLACES.length) : ''}`;
    const drift = (unit % 7) / 10;
    yield [`environment.inside.${place}Tag.temperature`, [C + 14 + drift, 'K']];
    yield [`environment.inside.${place}Tag.relativeHumidity`, [0.5 + drift / 10, 'ratio']];
    yield [`environment.inside.${place}Tag.batteryVoltage`, [2.8 + drift / 10, 'V']];
    yield [`environment.inside.${place}Tag.rssi`, [-60 - unit, 'dB']];
    yield [`electrical.switches.${place}.lights.current`, [0.4 + drift, 'A']];
    yield [`electrical.switches.${place}.lights.power`, [5 + drift * 12, 'W']];
    yield [`electrical.fuses.${place}.voltage`, [12.8 + drift / 10, 'V']];
    yield [`networking.clients.${place}.signalStrength`, [-50 - unit, 'dB']];
    yield [`networking.clients.${place}.bytesReceived`, [10000 * unit, '']];
    yield [`navigation.ais.receivers.${place}.messages`, [120 + unit, '']];
  }
}

function vesselTree(now = Date.now(), { readings = 0 } = {}) {
  const tree = { uuid: 'urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000000', name: 'Demo' };
  const envelope = { timestamp: new Date(now).toISOString(), $source: 'demo.1' };
  for (const [path, [value, units, displayName]] of Object.entries(READINGS)) {
    put(tree, path, { value, ...envelope, meta: { ...(units ? { units } : {}), ...(displayName ? { displayName } : {}) } });
  }
  for (const [path, value] of Object.entries(STATES)) put(tree, path, { value, ...envelope });
  const extra = more();
  for (let count = leafCount; count < readings; count += 1) {
    const [path, [value, units]] = extra.next().value;
    put(tree, path, { value, ...envelope, meta: units ? { units } : {} });
  }
  put(tree, 'navigation.position', { value: { latitude: 60.1052, longitude: 24.9384 }, ...envelope });
  put(tree, 'navigation.attitude', { value: { roll: 0.08, pitch: -0.01, yaw: 3.69 }, ...envelope });
  // A sensor that stopped two hours ago.
  put(tree, 'environment.inside.forepeak.temperature', { value: C + 13.2, $source: 'demo.1', timestamp: new Date(now - 7200000).toISOString(), meta: { units: 'K' } });
  for (const [path, [state, message]] of Object.entries(NOTIFICATIONS)) {
    put(tree, `notifications.${path}`, { value: { state, message, method: ['visual'] }, ...envelope });
  }
  return tree;
}

/** A steady climb or fall to today's value, with a peak a third of the way in. */
function pastValue(path, at, from, to) {
  const reading = READINGS[path];
  if (!reading) return null;
  const share = (at - from) / Math.max(1, to - from);
  if (/wind\.speed/.test(path)) return reading[0] * (1 + 0.55 * Math.exp(-(((share - 0.33) / 0.08) ** 2)));
  return reading[0] * (1 + 0.04 * (1 - share));
}

function startDemoVessel({ readings = 0 } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://demo');
    const send = (body, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/signalk/v1/api/vessels/self') return send(vesselTree(Date.now(), { readings }));
    if (url.pathname === '/signalk/v2/api/history/values') {
      const paths = (url.searchParams.get('paths') || '').split(',').map((spec) => spec.split(':')[0]);
      const from = Date.parse(url.searchParams.get('from'));
      const to = Date.parse(url.searchParams.get('to'));
      const step = Math.max(1, Number(url.searchParams.get('resolution')) || 60) * 1000;
      const data = [];
      for (let at = from; at <= to; at += step) data.push([new Date(at).toISOString(), ...paths.map((path) => pastValue(path, at, from, to))]);
      return send({ context: 'vessels.self', range: { from: new Date(from).toISOString(), to: new Date(to).toISOString() }, values: paths.map((path) => ({ path, method: 'average' })), data });
    }
    if (url.pathname === '/plugins/signalk-watchkeeper/watch/status') return send({ running: true, activeFindings: FINDINGS });
    if (url.pathname === '/plugins/signalk-ai-bridge/ai/status') {
      return send({ backend: 'ollama', aiDataPaths: SELECTION, history: { enabled: true, derived: true, durationSeconds: 21600, samples: 12, paths: [] } });
    }
    return send({ message: 'not found' }, 404);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) }));
  });
}

module.exports = { SELECTION, startDemoVessel, vesselTree };
