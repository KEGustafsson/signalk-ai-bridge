'use strict';

const { isAnglePath, isSpeedPath, isTemperaturePath } = require('../lib/signalk-units.cjs');

/**
 * The vessel's data as the lookups see it: every leaf of the Signal K tree in
 * one flat list, with its value in the units an operator reads.
 *
 * The tree is what `GET /signalk/v1/api/vessels/self` returns, which is the
 * same shape `app.getSelfPath` hands the plugin, so everything here can run
 * inside the plugin unchanged if the trial says it should.
 */

const STALE_AFTER_MS = 60 * 1000;
const MAX_DEPTH = 14;
const MAX_LEAVES = 5000;
const NOT_DATA = new Set(['meta', '$source', 'timestamp', 'values', 'pgn', 'sentence', 'uuid', 'mmsi']);

/** SI value to operator value, by Signal K unit. `digits` is how many decimals are worth reading. */
const UNITS = {
  K: { unit: '°C', from: (v) => v - 273.15, digits: 1 },
  rad: { unit: '°', from: (v) => (v * 180) / Math.PI, digits: 1 },
  'm/s': { unit: 'knots', from: (v) => v / 0.514444, digits: 2 },
  ratio: { unit: '%', from: (v) => v * 100, digits: 1 },
  Hz: { unit: 'Hz', from: (v) => v, digits: 2 },
  Pa: { unit: 'bar', from: (v) => v / 100000, digits: 2 },
  m3: { unit: 'litres', from: (v) => v * 1000, digits: 0 },
  'm3/s': { unit: 'litres/h', from: (v) => v * 3600000, digits: 1 },
  C: { unit: 'Ah', from: (v) => v / 3600, digits: 1 },
  s: { unit: 's', from: (v) => v, digits: 0 },
  V: { unit: 'V', from: (v) => v, digits: 2 },
  A: { unit: 'A', from: (v) => v, digits: 2 },
  W: { unit: 'W', from: (v) => v, digits: 0 },
  m: { unit: 'm', from: (v) => v, digits: 2 }
};

/** What a path is read in: its declared unit, refined where the unit alone reads badly. */
function readingUnit(path, units) {
  const leaf = path.slice(path.lastIndexOf('.') + 1);
  if (units === 'Hz' && /revolutions/i.test(leaf)) return { unit: 'rpm', from: (v) => v * 60, digits: 0 };
  if (units === 's' && /runTime|engineHours/i.test(leaf)) return { unit: 'hours', from: (v) => v / 3600, digits: 1 };
  if (units === 'Pa' && /environment\./.test(path)) return { unit: 'hPa', from: (v) => v / 100, digits: 1 };
  if (UNITS[units]) return UNITS[units];
  // No declared unit: the bridge's own rule by name, so both sides of the
  // trial agree on what is an angle, a temperature or a speed.
  if (!units && isAnglePath(path)) return UNITS.rad;
  if (!units && isTemperaturePath(path)) return UNITS.K;
  if (!units && isSpeedPath(path)) return UNITS['m/s'];
  return { unit: units || '', from: (v) => v, digits: 3 };
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}

/** `{ value: 52.3, unit: '°C' }`, or the value as it is when it is not a number. */
function read(path, value, units) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return { value, unit: '' };
  const { unit, from, digits } = readingUnit(path, units);
  return { value: round(from(value), digits), unit };
}

function say({ value, unit }) {
  if (value === null || value === undefined) return 'no value';
  if (typeof value === 'object') return JSON.stringify(value).slice(0, 200);
  if (!unit) return String(value);
  return unit === '°' || unit === '%' ? `${value}${unit}` : `${value} ${unit}`;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Every leaf but notifications, which `alarmsOf` reads:
 * `{ path, raw, value, unit, text, units, name, description, stale? }`.
 */
function leavesOf(tree, now = Date.now()) {
  const leaves = [];

  const add = (path, raw, node, units) => {
    if (leaves.length >= MAX_LEAVES) return;
    const meta = isObject(node.meta) ? node.meta : {};
    const reading = read(path, raw, units);
    const at = Date.parse(node.timestamp);
    const old = Number.isFinite(at) && now - at >= STALE_AFTER_MS ? age(now - at) : undefined;
    leaves.push({
      path,
      raw,
      units,
      ...reading,
      text: say(reading) + (old ? ` (stale: last update ${old} ago)` : ''),
      ...(typeof meta.displayName === 'string' ? { name: meta.displayName } : {}),
      ...(typeof meta.description === 'string' ? { description: meta.description } : {}),
      ...(old ? { stale: old } : {})
    });
  };

  const walk = (node, path, depth) => {
    if (depth > MAX_DEPTH || path === 'notifications') return;
    if (!isObject(node)) {
      if (path && (typeof node === 'string' || typeof node === 'number')) add(path, node, {}, undefined);
      return;
    }
    if ('value' in node) {
      const { value } = node;
      if (isObject(value) && typeof value.latitude === 'number' && typeof value.longitude === 'number') {
        add(path, `${round(value.latitude, 5)}, ${round(value.longitude, 5)}`, node, undefined);
      } else if (isObject(value)) {
        for (const [key, item] of Object.entries(value)) {
          const declared = isObject(node.meta) && isObject(node.meta.properties) ? node.meta.properties[key] : undefined;
          add(`${path}.${key}`, item, { timestamp: node.timestamp }, isObject(declared) ? declared.units : undefined);
        }
      } else {
        add(path, value, node, isObject(node.meta) && typeof node.meta.units === 'string' ? node.meta.units : undefined);
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'value' || NOT_DATA.has(key)) continue;
      // Beside a value, only other paths count: plain keys there are plumbing.
      if ('value' in node && !isObject(child)) continue;
      walk(child, path ? `${path}.${key}` : key, depth + 1);
    }
  };

  walk(tree, '', 0);
  return leaves;
}

/** Notifications split into the abnormal ones, whole, and a count of the normal. */
function alarmsOf(tree) {
  const active = [];
  let normal = 0;
  const walk = (node, path, depth) => {
    if (!isObject(node) || depth > MAX_DEPTH) return;
    if (isObject(node.value) && typeof node.value.state === 'string') {
      const { state, message, status } = node.value;
      if (state === 'normal' || state === 'nominal') normal += 1;
      else {
        active.push({
          about: path,
          state,
          message: typeof message === 'string' ? message : '',
          ...(isObject(status) && status.acknowledged === true ? { acknowledged: true } : {})
        });
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key !== 'value' && !NOT_DATA.has(key)) walk(child, path ? `${path}.${key}` : key, depth + 1);
    }
  };
  walk(isObject(tree) ? tree.notifications : undefined, '', 0);
  const rank = { emergency: 0, alarm: 1, alert: 2, warn: 3 };
  active.sort((a, b) => (rank[a.state] ?? 4) - (rank[b.state] ?? 4));
  return { active, normal };
}

/** The tree as the plugin host presents it, for the unchanged bridge code. */
function appFor(tree) {
  return {
    selfId: typeof tree.uuid === 'string' ? tree.uuid : undefined,
    getSelfPath: (path) =>
      String(path)
        .split('.')
        .reduce((node, key) => (isObject(node) && Object.hasOwn(node, key) ? node[key] : undefined), tree)
  };
}

/** `electrical.batteries.houseBank.voltage` -> `electrical batteries house bank voltage`. */
function wordsOf(text) {
  return String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

module.exports = { alarmsOf, appFor, leavesOf, read, readingUnit, round, say, wordsOf };
