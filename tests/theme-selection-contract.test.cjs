const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const controllerStart = html.indexOf('<script id="sst-theme-controller">');
const controllerBodyStart = html.indexOf('>', controllerStart) + 1;
const controllerBodyEnd = html.indexOf('</script>', controllerBodyStart);
const controller = controllerStart >= 0 && controllerBodyEnd > controllerBodyStart
  ? [null, html.slice(controllerBodyStart, controllerBodyEnd)] : null;
assert.ok(controller, 'theme controller is present');
const source = controller[1];

function harness({ saved = null, dark = false } = {}) {
  const listeners = {};
  const mediaListeners = [];
  const storage = new Map(saved === null ? [] : [['sst_theme_preference', saved]]);
  const select = { value: '', addEventListener(type, fn) { listeners['select:' + type] = fn; } };
  const status = { textContent: '' };
  const meta = { content: '', setAttribute(_name, value) { this.content = value; } };
  const media = { matches: dark, addEventListener(_type, fn) { mediaListeners.push(fn); } };
  const documentListeners = {};
  const windowListeners = {};
  const document = {
    documentElement: { dataset: {} },
    querySelector: () => meta,
    getElementById: id => id === 'themeSelect' ? select : id === 'themeStatus' ? status : null,
    addEventListener: (type, fn) => { documentListeners[type] = fn; }
  };
  const window = {
    matchMedia: () => media,
    addEventListener: (type, fn) => { windowListeners[type] = fn; }
  };
  const context = {
    document, window, localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, value)
    }
  };
  vm.runInNewContext(source, context);
  return { document, window, select, status, meta, storage, listeners, media, mediaListeners, documentListeners, windowListeners };
}

test('appearance control offers System follow, Dark and Lite', () => {
  assert.match(html, /<select id="themeSelect"/);
  assert.ok(html.includes('<option value="system">System follow</option>'));
  assert.ok(html.includes('<option value="dark">Dark</option>'));
  assert.ok(html.includes('<option value="light">Lite</option>'));
});

test('System follow is the first-visit default and follows OS preference', () => {
  const h = harness({ dark: false });
  assert.equal(h.document.documentElement.dataset.themeChoice, 'system');
  assert.equal(h.document.documentElement.dataset.theme, 'light');
  h.media.matches = true;
  h.mediaListeners.forEach(fn => fn());
  assert.equal(h.document.documentElement.dataset.theme, 'dark');
  assert.equal(h.document.documentElement.dataset.themeChoice, 'system');
});

test('Dark and Lite choices persist locally and update the document theme', () => {
  const h = harness();
  h.documentListeners.DOMContentLoaded();
  h.select.value = 'dark';
  h.listeners['select:change']();
  assert.equal(h.storage.get('sst_theme_preference'), 'dark');
  assert.equal(h.document.documentElement.dataset.theme, 'dark');
  h.select.value = 'light';
  h.listeners['select:change']();
  assert.equal(h.storage.get('sst_theme_preference'), 'light');
  assert.equal(h.document.documentElement.dataset.theme, 'light');
  assert.equal(h.meta.content, '#f5f7f5');
});

test('theme preference synchronizes across tabs', () => {
  const h = harness();
  h.windowListeners.storage({ key: 'sst_theme_preference', newValue: 'dark' });
  assert.equal(h.document.documentElement.dataset.themeChoice, 'dark');
  assert.equal(h.document.documentElement.dataset.theme, 'dark');
});

test('Lite theme forces strong black primary text and dark secondary text', () => {
  assert.match(html, /--text:#000/);
  assert.match(html, /--muted:#202820/);
  assert.match(html, /color:#202820!important/);
  assert.match(html, /background:#fff!important;color:#000!important/);
});

test('appearance controller does not add or alter Spotify connection controls', () => {
  assert.equal((html.match(/id="connectBtn"/g) || []).length, 1);
  assert.equal((html.match(/id="themeSelect"/g) || []).length, 1);
  assert.match(html, /id="sst-theme-controller"/);
});

test('Appearance is inside the Stats & Technical diagnostics settings, not the Dashboard', () => {
  const appearance = html.indexOf('id="appearanceSettings"');
  const localData = html.indexOf('id="localDataPanel"');
  const history = html.indexOf('id="historyPanel"');
  const dashboard = html.indexOf('id="sectionDashboard"');
  const advancedConnection = html.indexOf('id="spotifyConnectionSettingsPanel"');
  assert.ok(dashboard >= 0 && localData > dashboard && history > localData);
  assert.ok(appearance > history && appearance < advancedConnection);
});
