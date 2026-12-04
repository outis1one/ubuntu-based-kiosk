#!/usr/bin/env node
'use strict';
// tests/scan-main.test.js - the main-process half of scanner assist
// (the scanfield-* handlers in kiosk-app/main.js).
//
//   node tests/scan-main.test.js
//
// Electron isn't needed: main.js is loaded from a scratch copy with a stubbed
// `electron` module, and the handlers are called the way the app's IPC would
// call them. The scratch copy means its scan-fields.json / config.json /
// .jitsi-pin land in a temp dir, never in kiosk-app/. Uses only placeholder
// hosts and field names.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const Module = require('module');

const APP = path.join(__dirname, '..', 'kiosk-app');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-main-'));
process.on('exit', () => { try { fs.rmSync(T, { recursive: true, force: true }); } catch (e) { /* ignore */ } });

// Scratch copy of the app's JS, with a hook appended to main.js so the test can
// reach its module-level state.
for (const f of fs.readdirSync(APP)) if (f.endsWith('.js')) fs.copyFileSync(path.join(APP, f), path.join(T, f));
fs.appendFileSync(path.join(T, 'main.js'),
  '\nmodule.exports.__t={views,hiddenViews,loadConfig,setLocked(v){isLockedOut=v;},\n  setProtection(on,pw){enablePasswordProtection=on;lockoutPassword=pw;},showLockTimerWindow,markActivity,\n  get lockoutTimeout(){return lockoutTimeout;},get lockoutActivityTime(){return lockoutActivityTime;},set lockoutActivityTime(v){lockoutActivityTime=v;}};\n');

const handlers = {};
const noop = () => {};
const electron = {
  app: { requestSingleInstanceLock: () => true, on: noop, quit: noop, relaunch: noop },
  BrowserWindow: class {
    static getAllWindows() { return []; }
    constructor() { this.webContents = { id: 99 }; this.gone = false; electron.BrowserWindow.last = this; }
    setMenu() {} loadFile() {} on() {} focus() {} isDestroyed() { return this.gone; } close() { this.gone = true; }
  },
  BrowserView: class {},
  globalShortcut: { register: () => true, unregisterAll: noop },
  ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: noop, once: noop },
  dialog: {}, session: {}
};
const realLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? electron : realLoad.call(this, req, ...rest); };
const main = require(path.join(T, 'main.js'));
Module._load = realLoad;
const t = main.__t;

const FIELDS = path.join(T, 'scan-fields.json');
const site = (id, url) => ({ id, getURL: () => url });
const books = site(7, 'http://books.example.test/add');
const other = site(8, 'http://other.example.test/');
t.views.push({ webContents: books }, { webContents: other });
const call = (ch, wc, arg) => handlers[ch]({ sender: wc }, arg);
const reset = () => { try { fs.unlinkSync(FIELDS); } catch (e) { /* none */ } };

const FP = { kind: 'input', type: 'text', id: 'isbn', name: 'isbn', label: 'isbn', placeholder: 'scan an isbn', formAction: '/add', index: 1 };
const FP2 = { kind: 'input', type: 'text', id: 'card', name: 'card', label: 'card', placeholder: 'scan a card', formAction: '/lend', index: 0 };
const EMPTY = { enabled: true, siteOff: false, fingerprints: [], pickerMinutes: 10 };

let pass = 0, fail = 0;
const tests = [];
const check = (name, fn) => tests.push({ name, fn });

check('only the kiosk\'s own site views may use the handlers', async () => {
  const stranger = site(99, 'http://books.example.test/');
  assert.deepStrictEqual(await call('scanfield-get', stranger), { enabled: false });
  assert.strictEqual((await call('scanfield-auth', stranger, {})).ok, false);
  assert.strictEqual((await call('scanfield-save', stranger, { fingerprints: [FP] })).ok, false);
});

check('nothing saved: enabled, no boxes', async () => {
  reset();
  assert.deepStrictEqual(await call('scanfield-get', books), EMPTY);
});

check('saving needs the code first (default hidden-sites PIN)', async () => {
  reset();
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP] })).ok, false);
  assert.strictEqual(fs.existsSync(FIELDS), false);
  const ask = await call('scanfield-auth', books, {});
  assert.strictEqual(ask.ok, false);
  assert.strictEqual(ask.needsCode, true);
  assert.strictEqual(ask.codeType, 'pin');
  const wrong = await call('scanfield-auth', books, { code: '0000' });
  assert.strictEqual(wrong.ok, false);
  assert.ok(wrong.error);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP] })).ok, false);
  assert.strictEqual((await call('scanfield-auth', books, { code: '1234' })).ok, true);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP] })).ok, true);
});

check('the unlock is per page, not shared with other sites', async () => {
  // `books` is unlocked from the test above; `other` is not.
  assert.strictEqual((await call('scanfield-save', other, { fingerprints: [FP] })).ok, false);
});

check('saved boxes come back for that site only', async () => {
  const got = await call('scanfield-get', books);
  assert.strictEqual(got.fingerprints.length, 1);
  assert.strictEqual(got.fingerprints[0].id, 'isbn');
  assert.strictEqual(got.fingerprints[0].index, 1);
  assert.deepStrictEqual(await call('scanfield-get', other), EMPTY);
  const onDisk = JSON.parse(fs.readFileSync(FIELDS, 'utf8'));
  assert.deepStrictEqual(Object.keys(onDisk.sites), ['books.example.test']);
});

check('a site can keep several boxes; saving replaces the whole list', async () => {
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP2, FP] })).ok, true);
  assert.deepStrictEqual((await call('scanfield-get', books)).fingerprints.map(f => f.id), ['card', 'isbn']);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP2] })).ok, true);
  assert.deepStrictEqual((await call('scanfield-get', books)).fingerprints.map(f => f.id), ['card']);
});

check('at most 8 boxes per site', async () => {
  const nine = Array.from({ length: 9 }, (_, i) => Object.assign({}, FP, { id: 'box' + i }));
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: nine })).ok, false);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: nine.slice(0, 8) })).ok, true);
  assert.strictEqual((await call('scanfield-get', books)).fingerprints.length, 8);
});

check('only known, short fields are stored; a bad description is refused (and changes nothing)', async () => {
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP] })).ok, true);
  const evil = Object.assign({}, FP, { name: 'x'.repeat(500), script: '<script>', index: 'abc', extra: { a: 1 } });
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [evil] })).ok, true);
  const fp = (await call('scanfield-get', books)).fingerprints[0];
  assert.strictEqual(fp.name.length, 120);
  assert.strictEqual(fp.script, undefined);
  assert.strictEqual(fp.extra, undefined);
  assert.strictEqual(fp.index, undefined);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP, { kind: 'select' }] })).ok, false);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: 'nope' })).ok, false);
  assert.strictEqual((await call('scanfield-save', books, {})).ok, true);       // nothing asked: nothing changes
  assert.strictEqual((await call('scanfield-save', books, null)).ok, false);
  assert.strictEqual((await call('scanfield-get', books)).fingerprints.length, 1);   // the failed saves left it alone
});

check('"off for this site" keeps the boxes; saving a box turns it back on; {off:false} does too', async () => {
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP2, FP] })).ok, true);
  assert.strictEqual((await call('scanfield-save', books, { off: true })).ok, true);
  let got = await call('scanfield-get', books);
  assert.strictEqual(got.siteOff, true);
  assert.strictEqual(got.fingerprints.length, 2);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP2, FP] })).ok, true);
  assert.strictEqual((await call('scanfield-get', books)).siteOff, false);
  await call('scanfield-save', books, { off: true });
  assert.strictEqual((await call('scanfield-save', books, { off: false })).ok, true);
  assert.strictEqual((await call('scanfield-get', books)).siteOff, false);
});

check('emptying the list (not off) removes the site from the file', async () => {
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [] })).ok, true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(FIELDS, 'utf8')).sites, {});
  assert.deepStrictEqual(await call('scanfield-get', books), EMPTY);
});

check('the picker idle time comes from config.json (default 10, kept within 1-120)', async () => {
  const set = v => fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify(v === undefined ? {} : { scanPickerMinutes: v }));
  const mins = async () => (await call('scanfield-get', books)).pickerMinutes;
  set(25); assert.strictEqual(await mins(), 25);
  set(0); assert.strictEqual(await mins(), 10);
  set('abc'); assert.strictEqual(await mins(), 10);
  set(9999); assert.strictEqual(await mins(), 120);
  set(); assert.strictEqual(await mins(), 10);
});

// ---- the screen lock timeout (Ctrl+Alt+Super+O) ----
check('typing, touching and scanning count as activity for the screen lock', async () => {
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ tabs: [], enablePasswordProtection: true, lockoutPassword: 'x', lockoutTimeout: 5 }));
  t.loadConfig();
  assert.strictEqual(t.lockoutTimeout, 5 * 60000);
  t.lockoutActivityTime = 1;
  t.markActivity();
  assert.ok(t.lockoutActivityTime > 1000, 'activity resets the lock timer');
});

check('the lock timeout is 10 minutes when never set, and 0 means never', async () => {
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ tabs: [] }));
  t.loadConfig(); assert.strictEqual(t.lockoutTimeout, 10 * 60000);
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ tabs: [], lockoutTimeout: 0 }));
  t.loadConfig(); assert.strictEqual(t.lockoutTimeout, 0);
});

check('the lock timeout screen: gated by the code, saves minutes (0 = never), keeps other settings', async () => {
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ tabs: [], keep: 'me', enablePasswordProtection: true, lockoutPassword: 'x', lockoutTimeout: 5 }));
  t.loadConfig();
  t.setProtection(true, require('crypto').createHash('sha256').update('4321').digest('hex'));
  const req = (action, extra) => handlers['locktimer-request']({ sender: electron.BrowserWindow.last ? electron.BrowserWindow.last.webContents : {} }, Object.assign({ action }, extra));
  assert.strictEqual((await req('get')).ok, false);                      // no window open yet
  t.showLockTimerWindow();
  assert.strictEqual((await req('needs-pin')).needsPin, true);
  assert.strictEqual((await req('get')).ok, false);                      // still locked
  assert.strictEqual((await req('set', { minutes: 1 })).ok, false);
  assert.strictEqual((await req('unlock', { pin: '0000' })).ok, false);
  assert.strictEqual((await req('unlock', { pin: '4321' })).ok, true);
  assert.deepStrictEqual(await req('get'), { ok: true, enabled: true, minutes: 5 });
  assert.strictEqual((await req('set', { minutes: 30 })).ok, true);
  assert.strictEqual(t.lockoutTimeout, 30 * 60000);
  assert.strictEqual((await req('set', { minutes: 0 })).minutes, 0);
  const saved = JSON.parse(fs.readFileSync(path.join(T, 'config.json'), 'utf8'));
  assert.strictEqual(saved.lockoutTimeout, 0);
  assert.strictEqual(saved.keep, 'me');
  for (const bad of [-1, 1.5, 'x', 99999, null]) assert.strictEqual((await req('set', { minutes: bad })).ok, false);
  await req('close');
  assert.strictEqual((await req('get')).ok, false);                      // closed: refused again
});

check('with the lock screen off the timeout screen says so and saves nothing', async () => {
  t.setProtection(false, '');
  t.showLockTimerWindow();
  const req = (action, extra) => handlers['locktimer-request']({ sender: electron.BrowserWindow.last ? electron.BrowserWindow.last.webContents : {} }, Object.assign({ action }, extra));
  if ((await req('needs-pin')).needsPin) assert.strictEqual((await req('unlock', { pin: '1234' })).ok, true);   // the hidden-sites PIN guards it
  const g = await req('get');
  assert.strictEqual(g.enabled, false);
  assert.strictEqual((await req('set', { minutes: 5 })).ok, false);
  await req('close');
});

check('a file from the one-box version is read as a list of one', async () => {
  fs.writeFileSync(FIELDS, JSON.stringify({ version: 1, sites: {
    'books.example.test': { fingerprint: FP, savedAt: 1 },
    'other.example.test': { off: true, savedAt: 1 }
  } }));
  const got = await call('scanfield-get', books);
  assert.deepStrictEqual(got.fingerprints.map(f => f.id), ['isbn']);
  assert.strictEqual(got.siteOff, false);
  assert.deepStrictEqual(await call('scanfield-get', other), { enabled: true, siteOff: true, fingerprints: [], pickerMinutes: 10 });
  // adding a second box upgrades the record
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP, FP2] })).ok, true);
  const rec = JSON.parse(fs.readFileSync(FIELDS, 'utf8')).sites['books.example.test'];
  assert.strictEqual(rec.fingerprints.length, 2);
  assert.strictEqual(rec.fingerprint, undefined);
});

check('forget removes the site', async () => {
  assert.strictEqual((await call('scanfield-forget', books)).ok, true);
  assert.deepStrictEqual(await call('scanfield-get', books), EMPTY);
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(FIELDS, 'utf8')).sites), ['other.example.test']);
});

check('a corrupt scan-fields.json is treated as empty, and saving repairs it', async () => {
  fs.writeFileSync(FIELDS, '{not json');
  assert.deepStrictEqual(await call('scanfield-get', books), EMPTY);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP] })).ok, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(FIELDS, 'utf8')).sites['books.example.test'].fingerprints[0].id, 'isbn');
});

check('the screen being locked refuses everything', async () => {
  t.setLocked(true);
  assert.strictEqual((await call('scanfield-auth', books, { code: '1234' })).ok, false);
  assert.strictEqual((await call('scanfield-save', books, { fingerprints: [FP] })).ok, false);
  t.setLocked(false);
});

check('with no code set at all (hidden-sites PIN off) no code is asked', async () => {
  reset();
  fs.writeFileSync(path.join(T, '.jitsi-pin'), 'NOPIN\n');
  assert.strictEqual((await call('scanfield-auth', other, {})).ok, true);
  assert.strictEqual((await call('scanfield-save', other, { fingerprints: [FP] })).ok, true);
  fs.unlinkSync(path.join(T, '.jitsi-pin'));
});

check('repeated wrong codes are slowed down (same limiter as the WiFi screen)', async () => {
  const s = site(21, 'http://slow.example.test/');
  t.views.push({ webContents: s });
  let last;
  for (let i = 0; i < 5; i++) last = await call('scanfield-auth', s, { code: '9999' });
  assert.ok(last.waitSeconds > 0, 'expected a wait after 5 wrong codes');
  const right = await call('scanfield-auth', s, { code: '1234' });
  assert.strictEqual(right.ok, false);            // even the right code waits
  assert.ok(right.waitSeconds > 0);
});

check('config.json switches scanner assist off and on with no restart', async () => {
  // No loadConfig() between the writes: the setting is re-read on every request.
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ tabs: [], enableScanAssist: false }));
  assert.strictEqual((await call('scanfield-get', books)).enabled, false);
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ tabs: [] }));
  assert.strictEqual((await call('scanfield-get', books)).enabled, true);   // on unless turned off
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ tabs: [], enableScanAssist: true }));
  assert.strictEqual((await call('scanfield-get', books)).enabled, true);
  fs.writeFileSync(path.join(T, 'config.json'), '{not json');
  assert.strictEqual((await call('scanfield-get', books)).enabled, true);   // unreadable: keeps the startup value
});

(async () => {
  for (const { name, fn } of tests) {
    try { await fn(); pass++; console.log('  ok   - ' + name); }
    catch (e) { fail++; console.log('  FAIL - ' + name + '\n         ' + String(e.message).split('\n').slice(0, 4).join('\n         ')); }
  }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
