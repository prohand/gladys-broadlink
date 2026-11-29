// -----------------------------------------------------------------------------
// Consistency checks between `gladys-assistant-integration.json` and the code.
// The manifest is validated by the store indexer, but nothing there can know
// which handlers the code actually registers — these tests keep both in sync.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ACTIONS,
  BroadlinkIntegration,
  SCENE_ACTIONS,
  SCENE_TRIGGERS,
  WIDGET_HANDLERS,
} from '../src/integration.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { BROADLINK_PORT } from '../src/broadlink/protocol.js';

const manifest = JSON.parse(
  await readFile(new URL('../gladys-assistant-integration.json', import.meta.url), 'utf8'),
);
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

// Gladys shows the reader's language (en, fr, de, es) and falls back on `en`:
// every text of the manifest carries all four, within the store's limits.
const LANGUAGES = ['en', 'fr', 'de', 'es'];

test('every manifest action has a registered handler', () => {
  for (const action of manifest.actions ?? []) {
    const method = ACTIONS[action.key];
    assert.ok(method, `manifest action "${action.key}" has no handler`);
    assert.equal(typeof BroadlinkIntegration.prototype[method], 'function');
  }
  assert.equal(Object.keys(ACTIONS).length, manifest.actions.length, 'no orphan handler');
});

test('every scene action has a registered handler', () => {
  assert.ok(manifest.scene_actions.length > 0);
  for (const action of manifest.scene_actions) {
    const method = SCENE_ACTIONS[action.key];
    assert.ok(method, `scene action "${action.key}" has no handler`);
    assert.equal(typeof BroadlinkIntegration.prototype[method], 'function');
  }
});

test('scene actions require Gladys >= 5.1.0', () => {
  const [, major, minor] = manifest.gladys_version.match(/>=\s*(\d+)\.(\d+)\.\d+/).map(Number);
  assert.ok(major > 5 || (major === 5 && minor >= 1), manifest.gladys_version);
});

test('the scene triggers are the ones the code fires', () => {
  assert.deepEqual(
    manifest.scene_triggers.map((t) => t.key).sort(),
    Object.values(SCENE_TRIGGERS).sort(),
  );
  for (const trigger of manifest.scene_triggers) {
    // A required filter without default would orphan the scenes of an update.
    for (const field of trigger.fields ?? []) {
      assert.notEqual(field.required, true, `${trigger.key}.${field.key} must stay optional`);
    }
    for (const variable of trigger.variables ?? []) {
      assert.ok(['string', 'number', 'boolean'].includes(variable.type), variable.key);
    }
  }
});

/** Minimum of the `gladys_version` range, as [major, minor, patch] numbers. */
function gladysFloor() {
  const match = manifest.gladys_version.match(/>=\s*(\d+)\.(\d+)\.(\d+)/);
  assert.ok(match, 'gladys_version must declare a minimum version');
  return match.slice(1).map(Number);
}

function floorAtLeast(major, minor) {
  const [floorMajor, floorMinor] = gladysFloor();
  return floorMajor > major || (floorMajor === major && floorMinor >= minor);
}

test('every widget has its content and action handlers', () => {
  assert.ok(manifest.widgets.length > 0);
  assert.deepEqual(manifest.widgets.map((w) => w.key).sort(), Object.keys(WIDGET_HANDLERS).sort());
  for (const widget of manifest.widgets) {
    for (const method of WIDGET_HANDLERS[widget.key]) {
      assert.equal(typeof BroadlinkIntegration.prototype[method], 'function', method);
    }
    for (const lang of LANGUAGES) {
      const { length } = widget.label[lang];
      assert.ok(length >= 3 && length <= 30, `${widget.key}.label.${lang}: ${length}`);
      assert.ok(widget.description[lang].length <= 100, `${widget.key}.description.${lang}`);
    }
    const remote = widget.settings.find((f) => f.key === 'remote');
    assert.equal(remote.source, 'devices');
  }
  assert.ok(floorAtLeast(5, 1), 'widgets require Gladys >= 5.1.0');
});

test('keywords follow the store rules and require Gladys >= 5.3.0', () => {
  const { keywords } = manifest;
  assert.ok(Array.isArray(keywords) && keywords.length >= 1 && keywords.length <= 10);
  const normalized = keywords.map((k) => k.trim().toLowerCase());
  assert.equal(new Set(normalized).size, keywords.length, 'keywords must be unique');
  for (const keyword of normalized) {
    assert.ok(keyword.length >= 2 && keyword.length <= 30, `keyword "${keyword}"`);
  }
  assert.ok(floorAtLeast(5, 3), 'keywords require Gladys >= 5.3.0');
});

test('Broadlink is sold worldwide: no countries restriction', () => {
  assert.equal(manifest.countries, undefined);
});

test('the 5.3 fields (keywords, countries, music) require Gladys >= 5.3.0', () => {
  if (['keywords', 'countries', 'music'].some((field) => field in manifest)) {
    assert.ok(floorAtLeast(5, 3), manifest.gladys_version);
  }
});

test('categories come from the store vocabulary', () => {
  const vocabulary = [
    'climate',
    'lighting',
    'energy',
    'security',
    'multimedia',
    'appliances',
    'environment',
    'protocols',
    'network',
    'notifications',
    'assistants',
    'services',
    'transport',
    'vehicles',
    'servers',
    'leisure',
  ];
  assert.equal(new Set(manifest.categories).size, manifest.categories.length);
  for (const category of manifest.categories) assert.ok(vocabulary.includes(category), category);
});

test('the mediated scan is declared on the Broadlink port', () => {
  const scan = manifest.network_discovery.find((d) => d.type === 'udp-active-broadcast');
  assert.ok(scan, 'udp-active-broadcast must be declared');
  assert.ok(scan.ports.includes(BROADLINK_PORT));
});

test('versions stay in lockstep', () => {
  assert.equal(manifest.version, pkg.version);
  assert.ok(manifest.docker_image.endsWith(`:${manifest.version}`));
});

test('declaring catalog categories requires Gladys >= 4.86.0', () => {
  assert.ok(manifest.categories.length >= 1 && manifest.categories.length <= 3);
  const minVersion = manifest.gladys_version.match(/>=\s*(\d+)\.(\d+)\.\d+/);
  assert.ok(minVersion, 'gladys_version must declare a minimum version');
  const [, major, minor] = minVersion.map(Number);
  assert.ok(
    major > 4 || (major === 4 && minor >= 86),
    `categories requires gladys_version >= 4.86.0, got "${manifest.gladys_version}"`,
  );
});

test('config_schema defaults stay consistent with DEFAULT_CONFIG', () => {
  for (const field of manifest.config_schema) {
    if (field.default !== undefined) {
      assert.equal(
        DEFAULT_CONFIG[field.key],
        field.default,
        `DEFAULT_CONFIG.${field.key} must match the manifest default`,
      );
    }
  }
});

test('section fields are purely presentational', () => {
  const sections = [
    ...manifest.config_schema,
    ...(manifest.actions ?? []).flatMap((a) => a.fields ?? []),
  ].filter((f) => f.type === 'section');
  for (const section of sections) {
    assert.equal(section.required, undefined, `section "${section.key}" must not be required`);
    assert.equal(section.default, undefined, `section "${section.key}" must not have a default`);
    assert.equal(section.placeholder, undefined);
    assert.ok(section.label?.en, `section "${section.key}" needs an English label`);
    assert.ok(!(section.key in DEFAULT_CONFIG), `section "${section.key}" stores no value`);
    for (const link of section.links ?? []) {
      assert.match(link.url, /^https:\/\//, 'section links must be https');
    }
  }
});

test('dynamic selects declare a source and no static options', () => {
  const allFields = [
    ...manifest.config_schema,
    ...(manifest.actions ?? []).flatMap((a) => a.fields ?? []),
    ...(manifest.scene_actions ?? []).flatMap((a) => a.fields ?? []),
    ...(manifest.scene_triggers ?? []).flatMap((t) => t.fields ?? []),
  ];
  for (const field of allFields.filter((f) => f.source !== undefined)) {
    assert.equal(field.source, 'devices', 'the only core-defined source in V1 is "devices"');
    assert.equal(field.options, undefined, `field "${field.key}": source and options together`);
  }
});

test('Broadlink is declared local-only', () => {
  assert.deepEqual(manifest.transports, ['local']);
});

function multiLanguageTexts(node, path = '$', found = []) {
  if (Array.isArray(node)) {
    node.forEach((item, i) => multiLanguageTexts(item, `${path}[${i}]`, found));
  } else if (node && typeof node === 'object') {
    if (typeof node.en === 'string') {
      found.push({ path, text: node });
    } else {
      for (const [key, value] of Object.entries(node)) {
        multiLanguageTexts(value, `${path}.${key}`, found);
      }
    }
  }
  return found;
}

test('every manifest text is translated in en, fr, de and es', () => {
  const texts = multiLanguageTexts(manifest);
  assert.ok(texts.length > 20);
  for (const { path, text } of texts) {
    assert.deepEqual(Object.keys(text), LANGUAGES, `${path} must be { en, fr, de, es }`);
    for (const lang of LANGUAGES) {
      assert.ok(text[lang].trim().length > 0, `${path}.${lang} is empty`);
    }
  }
});

test('the catalog description holds 10 to 100 characters per language', () => {
  for (const lang of LANGUAGES) {
    const { length } = manifest.description[lang];
    assert.ok(length >= 10 && length <= 100, `description.${lang}: ${length} characters`);
  }
});

test('section texts stay within 1000 characters per language', () => {
  const sections = [
    ...manifest.config_schema,
    ...(manifest.actions ?? []).flatMap((a) => a.fields ?? []),
  ].filter((f) => f.type === 'section');
  for (const section of sections) {
    for (const lang of LANGUAGES) {
      assert.ok((section.description?.[lang] ?? '').length <= 1000, `${section.key}.${lang}`);
    }
  }
});
