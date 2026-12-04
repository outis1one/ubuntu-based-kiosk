#!/usr/bin/env node
'use strict';
// tests/scan-field.test.js - tests for kiosk-app/scan-field.js
//
//   node tests/scan-field.test.js
//
// The first half is plain logic (no browser). The second half drives the real
// module in headless Chromium (Playwright), typing like a barcode scanner
// (every key a few ms apart) and like a person (slow), against small fixture
// pages served from example.test, with a fake `ipc` standing in for the app.
// It needs no Electron, root or network. Skipped, not failed, if Playwright
// isn't installed.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const SRC = path.join(__dirname, '..', 'kiosk-app', 'scan-field.js');
const sf = require(SRC);

let pass = 0, fail = 0;
const queue = [];
function check(name, fn) { queue.push({ name, fn }); }

// ---- logic ------------------------------------------------------------------

check('norm lowercases and collapses whitespace', () => {
  assert.strictEqual(sf.norm('  Scan   an ISBN '), 'scan an isbn');
  assert.strictEqual(sf.norm(null), '');
});

check('generated-looking ids and names are treated as unstable', () => {
  for (const s of ['', ':r1:', 'ember1234', 'input-8f3a9c21d4', 'f1234'])
    assert.strictEqual(sf.unstable(s), true, s);
  for (const s of ['isbn', 'q', 'scan-input', 'search_box', 'react-select-2-input'])
    assert.strictEqual(sf.unstable(s), false, s);
});

check('text similarity gives partial credit for shared words only', () => {
  assert.strictEqual(sf.similarity('label', 'ISBN', 'isbn'), 1);
  assert.ok(sf.similarity('placeholder', 'Scan an ISBN', 'Scan or type an ISBN') >= 0.5);
  assert.strictEqual(sf.similarity('placeholder', 'Scan an ISBN', 'Find a book'), 0);
  assert.strictEqual(sf.similarity('id', 'isbn', 'ISBN'), 0);   // ids are exact
  assert.strictEqual(sf.similarity('name', '', 'x'), 0);
});

const FP = { v: 1, kind: 'input', type: 'text', id: 'isbn', name: 'isbn', label: 'isbn', placeholder: 'scan an isbn', index: 1 };
const same = Object.assign({}, FP, { index: 1 });

check('an identical box scores 1; another kind of box scores 0', () => {
  assert.strictEqual(sf.scoreFingerprint(FP, same).ratio, 1);
  assert.strictEqual(sf.scoreFingerprint(FP, Object.assign({}, same, { kind: 'textarea' })).ratio, 0);
});

check('a fingerprint with few attributes is not punished for the missing ones', () => {
  const sparse = { kind: 'input', name: 'q' };
  assert.strictEqual(sf.scoreFingerprint(sparse, { kind: 'input', name: 'q', id: 'other' }).ratio, 1);
});

check('bestMatch picks the closest box, and refuses a weak or ambiguous one', () => {
  const a = { desc: { kind: 'input', type: 'text', name: 'site-search', placeholder: 'search the site', index: 0 } };
  const b = { desc: Object.assign({}, same) };
  assert.strictEqual(sf.bestMatch(FP, [a, b]).item, b);
  const weak = { desc: { kind: 'input', type: 'text', name: 'zzz', placeholder: 'something else', index: 0 } };
  assert.strictEqual(sf.bestMatch(FP, [weak]), null);
  assert.strictEqual(sf.bestMatch(FP, []), null);
});

check('addFingerprint: the same box replaces itself, a different one is added, the oldest drop off', () => {
  const a = { v: 1, kind: 'input', type: 'text', id: 'card', name: 'card', label: 'card', index: 0 };
  const b = { v: 1, kind: 'input', type: 'text', id: 'isbn', name: 'isbn', label: 'isbn', index: 1 };
  let list = sf.addFingerprint([], a);
  list = sf.addFingerprint(list, b);
  assert.strictEqual(list.length, 2);
  list = sf.addFingerprint(list, Object.assign({}, b, { index: 2 }));      // same box, moved a little
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[1].index, 2);
  let many = [];
  for (let i = 0; i < 12; i++) many = sf.addFingerprint(many, { v: 1, kind: 'input', id: 'box' + String.fromCharCode(97 + i), name: 'name' + String.fromCharCode(97 + i), label: 'l' + String.fromCharCode(97 + i) });
  assert.strictEqual(many.length, 8);
  assert.strictEqual(many[7].id, 'boxl');
});

check('bestAcross: the better-fitting saved box wins; a tie goes to the one saved later', () => {
  const a = { kind: 'input', type: 'text', id: 'card', name: 'card' };
  const b = { kind: 'input', type: 'text', id: 'isbn', name: 'isbn' };
  const onlyIsbn = [{ desc: { kind: 'input', type: 'text', id: 'isbn', name: 'isbn', index: 0 } }];
  assert.strictEqual(sf.bestAcross([a, b], onlyIsbn).index, 1);
  assert.strictEqual(sf.bestAcross([b, a], onlyIsbn).index, 0);
  const same = [{ desc: { kind: 'input', type: 'text', id: 'isbn', name: 'isbn', index: 0 } }];
  assert.strictEqual(sf.bestAcross([b, Object.assign({}, b)], same).index, 1);
  assert.strictEqual(sf.bestAcross([a], onlyIsbn), null);
  assert.strictEqual(sf.bestAcross([], onlyIsbn), null);
});

check('detector: a person typing slowly is never a scan', () => {
  const d = sf.createDetector();
  let t = 1000;
  for (const c of 'hello world') { assert.strictEqual(d.key(c, t).action, 'pass'); t += 150; }
});

check('detector: three fast characters start a scan, the rest append', () => {
  const d = sf.createDetector();
  assert.strictEqual(d.key('9', 1000).action, 'pass');
  assert.strictEqual(d.key('7', 1005).action, 'pass');
  const s = d.key('8', 1010);
  assert.deepStrictEqual(s, { action: 'start', text: '978' });
  assert.deepStrictEqual(d.key('0', 1015), { action: 'append', text: '0' });
  assert.strictEqual(d.terminator(1020), true);
  assert.strictEqual(d.terminator(1025), false);
});

check('detector: a scan that goes quiet ends; a later key starts fresh', () => {
  const d = sf.createDetector();
  d.key('1', 0); d.key('2', 5); d.key('3', 10);
  assert.strictEqual(d.key('4', 10 + sf.GAP_MS * 20).action, 'pass');
});

// ---- real browser -----------------------------------------------------------

const SETUP = `
window.__cfg = { enabled: true, siteOff: false, fingerprints: [], pin: null, authed: false, saved: null };
window.__log = [];
window.__ipc = { invoke(ch, arg) {
  const c = window.__cfg; window.__log.push([ch, arg]);
  if (ch === 'scanfield-get') return Promise.resolve({ enabled: c.enabled, siteOff: c.siteOff, fingerprints: c.fingerprints });
  if (ch === 'scanfield-auth') {
    if (!c.pin || c.authed) return Promise.resolve({ ok: true });
    if (arg && arg.code === c.pin) { c.authed = true; return Promise.resolve({ ok: true }); }
    return Promise.resolve({ ok: false, needsCode: true, codeType: 'pin', error: arg && arg.code ? 'Incorrect PIN' : undefined });
  }
  if (ch === 'scanfield-save') { c.saved = arg; if (arg.fingerprints) c.fingerprints = arg.fingerprints; if (typeof arg.off === 'boolean') c.siteOff = arg.off; return Promise.resolve({ ok: true }); }
  if (ch === 'scanfield-forget') { c.saved = null; return Promise.resolve({ ok: true }); }
  return Promise.resolve({ ok: false });
} };
`;

const CAPTURE = `<script>
document.addEventListener('submit', e => { e.preventDefault();
  (window.__submits = window.__submits || []).push(e.target.querySelector('input,textarea').value); }, true);
</script>`;

const PAGES = {
  // A typical "scan an ISBN" page.
  books: `<h1>Add books</h1><form action="/add"><label for="isbn">ISBN</label>
    <input id="isbn" name="isbn" placeholder="Scan or type an ISBN"><button>Add</button></form>${CAPTURE}`,
  // A site search box first, the scan box second.
  two: `<h1>Library</h1><form action="/find"><input name="site-search" placeholder="Search the site"><button>Go</button></form>
    <form action="/add"><label for="isbn">ISBN</label><input id="isbn" name="isbn" placeholder="Scan or type an ISBN"><button>Add</button></form>${CAPTURE}`,
  // The same scan box after a redesign: new id and name, same label/placeholder/form.
  renamed: `<h1>Library</h1><form action="/find"><input name="site-search" placeholder="Search the site"><button>Go</button></form>
    <form action="/add"><label for="x91">ISBN</label><input id="x91" name="field" placeholder="Scan or type an ISBN"><button>Add</button></form>${CAPTURE}`,
  // Redesigned beyond recognition.
  gone: `<h1>Shelf</h1><form action="/elsewhere"><input id="foo" name="bar" placeholder="Type here"><button>Go</button></form>${CAPTURE}`,
  // A page that drops focus part-way through a scan (re-renders its box).
  blur: `<h1>Add books</h1><form action="/add"><input id="isbn" name="isbn" placeholder="Scan an ISBN"><button>Add</button></form>${CAPTURE}
    <script>const i=document.getElementById('isbn');i.addEventListener('input',()=>{if(i.value.length===5)i.blur();});</script>`,
  // A box that refuses the browser's own editing path.
  stubborn: `<form><input id="isbn" name="isbn" placeholder="Scan an ISBN"><button>Add</button></form>
    <script>document.getElementById('isbn').addEventListener('beforeinput',e=>e.preventDefault());</script>`,
  none: `<h1>Nothing to type into</h1><p>Hello</p>`,
  // Two pages of one site, each with its own scan box (the test opens them one at a time).
  pageA: `<h1>Check out</h1><form action="/lend"><label for="card">Card</label>
    <input id="card" name="card" placeholder="Scan a library card"><button>Go</button></form>${CAPTURE}`,
  pageB: `<h1>Add books</h1><form action="/find"><input name="site-search" placeholder="Search the site"><button>Go</button></form>
    <form action="/add"><label for="isbn">ISBN</label><input id="isbn" name="isbn" placeholder="Scan an ISBN"><button>Add</button></form>${CAPTURE}`,
  // Boxes the old recogniser refused or could not reach.
  oddtype: `<form action="/add"><input id="q" type="textfield" name="q" placeholder="Scan"><button>Go</button></form>${CAPTURE}`,
  plaintext: `<div id="ce" contenteditable="plaintext-only" style="border:1px solid #888;min-height:40px;margin:20px;width:300px"></div>`,
  wrapper: `<div style="padding:30px;background:#eee;width:340px"><input id="q" name="q" style="pointer-events:none;width:300px;height:30px"></div>`,
  // A frame from another website (its page is served by the test's second route).
  frame: `<iframe src="http://other.example.test/inner/page?secret=1" style="width:300px;height:100px;margin:20px"></iframe>`,
  // A frame from the same site, holding the scan form.
  sameframe: `<h1>Wrapper</h1><iframe id="f" style="width:500px;height:200px;margin:20px" srcdoc="${
    ('<form action="/add"><label for="isbn">ISBN</label><input id="isbn" name="isbn" placeholder="Scan an ISBN"><button>Add</button></form>' + CAPTURE)
      .replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`,
  notboxes: `<input id="ro" readonly value="x" style="margin:10px;display:block"><input id="dis" disabled style="margin:10px;display:block">
    <input id="pw" type="password" style="margin:10px;display:block"><input id="cb" type="checkbox" style="margin:10px;display:block">
    <div id="plain" style="margin:10px;width:200px;height:30px;background:#ddd">just text</div>`
};

async function run() {
  let playwright;
  try { playwright = require('playwright'); } catch (e) { console.log('  skip - browser tests (playwright not installed)'); return; }
  const browser = await playwright.chromium.launch();
  const src = fs.readFileSync(SRC, 'utf8');

  async function open(pageKey, cfg) {
    const ctx = await browser.newContext({ viewport: { width: 900, height: 700 } });
    await ctx.route('http://example.test/**', r => r.fulfill({ contentType: 'text/html', body: PAGES[pageKey] }));
    await ctx.route('http://other.example.test/**', r => r.fulfill({ contentType: 'text/html', body: '<input id="x" name="x">' }));
    const page = await ctx.newPage();
    await page.addInitScript(src);
    await page.addInitScript(SETUP);
    if (cfg) await page.addInitScript('Object.assign(window.__cfg,' + JSON.stringify(cfg) + ')');
    await page.goto('http://example.test/');
    await page.evaluate(() => window.KioskScanField.init({ ipc: window.__ipc }));
    await page.waitForFunction(() => document.documentElement.__kioskScanField._state.global || !window.__cfg.enabled);
    page.close_ = () => ctx.close();
    return page;
  }
  const scan = async (page, text, enter) => {
    await page.keyboard.type(text, { delay: 0 });
    if (enter !== false) await page.keyboard.press('Enter');
  };
  const val = (page, sel) => page.locator(sel).inputValue();
  const submits = page => page.evaluate(() => window.__submits || []);

  const T = [];
  const browserCheck = (name, fn) => T.push({ name, fn });

  browserCheck('a scan with nothing focused fills the box and submits', async () => {
    const p = await open('books');
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#isbn'), '9780306406157');
    assert.deepStrictEqual(await submits(p), ['9780306406157']);
    await p.close_();
  });

  browserCheck('the scan replaces what an earlier scan left behind', async () => {
    const p = await open('books');
    await scan(p, '9780306406157');
    await p.locator('#isbn').blur();
    await scan(p, '9780140328721');
    assert.strictEqual(await val(p, '#isbn'), '9780140328721');
    assert.deepStrictEqual(await submits(p), ['9780306406157', '9780140328721']);
    await p.close_();
  });

  browserCheck('a person typing slowly is left alone', async () => {
    const p = await open('books');
    await p.keyboard.type('abcdef', { delay: 120 });
    assert.strictEqual(await val(p, '#isbn'), '');
    await p.close_();
  });

  browserCheck('a held-down key (auto-repeat) is not a scan', async () => {
    const p = await open('books');
    for (let i = 0; i < 8; i++) await p.keyboard.down('a');
    await p.keyboard.up('a');
    assert.strictEqual(await val(p, '#isbn'), '');
    await p.close_();
  });

  browserCheck('keys pressed by the page itself (not trusted) are ignored', async () => {
    const p = await open('books');
    await p.evaluate(() => { for (const c of '9780306') document.dispatchEvent(new KeyboardEvent('keydown', { key: c, bubbles: true })); });
    assert.strictEqual(await val(p, '#isbn'), '');
    await p.close_();
  });

  browserCheck('when a box already has focus, typing is left to the page (no double typing)', async () => {
    const p = await open('two');
    await p.locator('input[name="site-search"]').focus();
    await scan(p, '9780306406157', false);
    assert.strictEqual(await val(p, 'input[name="site-search"]'), '9780306406157');
    assert.strictEqual(await val(p, '#isbn'), '');
    await p.close_();
  });

  browserCheck('with nothing saved, a scan goes to the box that looks like a scan box', async () => {
    const p = await open('books');
    const r = await p.evaluate(() => KioskScanField.resolveField(document, [], null).how);
    assert.strictEqual(r, 'guess');
    await p.close_();
  });

  browserCheck('a saved box beats the guess (site search box comes first on the page)', async () => {
    const fp = { v: 1, kind: 'input', type: 'text', id: 'isbn', name: 'isbn', label: 'isbn', placeholder: 'scan or type an isbn', formAction: '/add', index: 1 };
    const p = await open('two', { fingerprints: [fp] });
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#isbn'), '9780306406157');
    assert.strictEqual(await val(p, 'input[name="site-search"]'), '');
    assert.deepStrictEqual(await submits(p), ['9780306406157']);
    await p.close_();
  });

  browserCheck('the saved box is still found after the site renames its id and name', async () => {
    const fp = { v: 1, kind: 'input', type: 'text', id: 'isbn', name: 'isbn', label: 'isbn', placeholder: 'scan or type an isbn', formAction: '/add', heading: 'library', index: 1 };
    const p = await open('renamed', { fingerprints: [fp] });
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#x91'), '9780306406157');
    assert.deepStrictEqual(await submits(p), ['9780306406157']);
    await p.close_();
  });

  browserCheck('a saved box that is gone: scan goes to a guess, is NOT submitted, and re-pick is offered', async () => {
    const fp = { v: 1, kind: 'input', type: 'text', id: 'isbn', name: 'isbn', label: 'isbn', placeholder: 'scan or type an isbn', formAction: '/add', index: 1 };
    const p = await open('gone', { fingerprints: [fp] });
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#foo'), '9780306406157');
    assert.deepStrictEqual(await submits(p), []);
    await p.getByText('was found on this page').waitFor();
    await p.getByRole('button', { name: 'Pick the box again' }).click();
    await p.getByText('Tap the box the scanner should fill in').waitFor();
    await p.close_();
  });

  browserCheck('a page that drops focus mid-scan still gets the whole code and the Enter', async () => {
    const p = await open('blur');
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#isbn'), '9780306406157');
    assert.deepStrictEqual(await submits(p), ['9780306406157']);
    await p.close_();
  });

  browserCheck('a box that refuses normal editing still gets the first characters', async () => {
    const p = await open('stubborn');
    await p.keyboard.type('978', { delay: 0 });
    assert.strictEqual(await val(p, '#isbn'), '978');
    await p.close_();
  });

  browserCheck('no text box on the page: say so, do not crash', async () => {
    const p = await open('none');
    await scan(p, '9780306406157');
    await p.getByText('No text box on this page').waitFor();
    await p.close_();
  });

  browserCheck('switched off for this site, or in the settings: nothing happens', async () => {
    for (const cfg of [{ siteOff: true }, { enabled: false }]) {
      const p = await open('books', cfg);
      await scan(p, '9780306406157');
      assert.strictEqual(await val(p, '#isbn'), '');
      await p.close_();
    }
  });

  browserCheck('picker: tap a box, test-scan (not submitted), Save stores a fingerprint', async () => {
    const p = await open('two');
    await p.evaluate(() => KioskScanField.startPick());
    await p.getByText('Tap the box the scanner should fill in').waitFor();
    const b = await p.locator('#isbn').boundingBox();
    await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    await p.getByText('Scan something now to test it').waitFor();
    await scan(p, '9780306406157');                       // the test scan
    assert.strictEqual(await val(p, '#isbn'), '9780306406157');
    assert.deepStrictEqual(await submits(p), []);          // Enter was swallowed
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    await p.getByText('Saved.').waitFor();
    const saved = await p.evaluate(() => window.__cfg.saved);
    assert.strictEqual(saved.fingerprints[0].kind, 'input');
    assert.strictEqual(saved.fingerprints[0].id, 'isbn');
    assert.strictEqual(saved.fingerprints[0].name, 'isbn');
    assert.strictEqual(saved.fingerprints[0].label, 'isbn');
    assert.strictEqual(saved.fingerprints[0].formAction, '/add');
    assert.strictEqual(saved.fingerprints[0].index, 1);
    // ...and afterwards a real scan submits
    await p.locator('#isbn').blur();
    await scan(p, '9780140328721');
    assert.deepStrictEqual(await submits(p), ['9780140328721']);
    await p.close_();
  });

  browserCheck('picker: tapping something that is not a text box says so', async () => {
    const p = await open('books');
    await p.evaluate(() => KioskScanField.startPick());
    await p.getByText('Tap the box the scanner should fill in').waitFor();
    await p.mouse.click(600, 600);
    await p.getByText('not a text box').waitFor();
    await p.close_();
  });

  browserCheck('picker needs the code first: wrong code refused, right code opens it', async () => {
    const p = await open('books', { pin: '4321' });
    await p.evaluate(() => KioskScanField.startPick());
    await p.getByText('Enter the PIN').waitFor();
    for (const k of ['1', '1', '1', '1', 'OK']) await p.getByRole('button', { name: k, exact: true }).click();
    await p.getByText('Incorrect PIN').waitFor();
    for (const k of ['4', '3', '2', '1', 'OK']) await p.getByRole('button', { name: k, exact: true }).click();
    await p.getByText('Tap the box the scanner should fill in').waitFor();
    await p.close_();
  });

  browserCheck('picker: forget and "off for this site" call the app', async () => {
    const fp = { v: 1, kind: 'input', id: 'isbn' };
    const p = await open('books', { fingerprints: [fp] });
    await p.evaluate(() => KioskScanField.startPick());
    await p.getByRole('button', { name: 'Turn scanning off for this site' }).click();
    await p.getByText('Scan assist is off for this site').waitFor();
    assert.deepStrictEqual(await p.evaluate(() => window.__cfg.saved), { off: true });
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#isbn'), '');
    await p.evaluate(() => KioskScanField.startPick());
    await p.getByRole('button', { name: 'Forget the saved box' }).click();
    await p.getByText('Forgotten.').waitFor();
    await p.close_();
  });

  browserCheck('a page script cannot press the picker\'s buttons', async () => {
    const p = await open('two');
    await p.evaluate(() => KioskScanField.startPick());
    await p.getByText('Tap the box the scanner should fill in').waitFor();
    await p.evaluate(() => { document.querySelectorAll('[data-kiosk-scan-ui]').forEach(n => n.click()); });
    await p.getByText('Tap the box the scanner should fill in').waitFor();   // still open
    assert.strictEqual(await p.evaluate(() => window.__cfg.saved), null);
    await p.close_();
  });


  const FP_A = { v: 1, kind: 'input', type: 'text', id: 'card', name: 'card', label: 'card', placeholder: 'scan a library card', formAction: '/lend', heading: 'check out', index: 0 };
  const FP_B = { v: 1, kind: 'input', type: 'text', id: 'isbn', name: 'isbn', label: 'isbn', placeholder: 'scan an isbn', formAction: '/add', heading: 'add books', index: 1 };
  const center = async (p, sel) => { const b = await p.locator(sel).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
  const tap = async (p, sel) => { const [x, y] = await center(p, sel); await p.mouse.click(x, y); };
  const beginPick = async p => { await p.evaluate(() => KioskScanField.startPick()); await p.getByText('Tap the box the scanner should fill in').waitFor(); };

  browserCheck('two pages of one site, each with its own saved box: the one that fits the page is used', async () => {
    const a = await open('pageA', { fingerprints: [FP_A, FP_B] });
    await scan(a, '9780306406157');
    assert.strictEqual(await val(a, '#card'), '9780306406157');
    assert.deepStrictEqual(await submits(a), ['9780306406157']);
    await a.close_();
    const b = await open('pageB', { fingerprints: [FP_A, FP_B] });
    await scan(b, '9780140328721');
    assert.strictEqual(await val(b, '#isbn'), '9780140328721');
    assert.strictEqual(await val(b, 'input[name="site-search"]'), '');
    assert.deepStrictEqual(await submits(b), ['9780140328721']);
    await b.close_();
  });

  browserCheck('picking on a second page ADDS a box; the first page\'s box is kept', async () => {
    const p = await open('pageB', { fingerprints: [FP_A] });
    await beginPick(p);
    await tap(p, '#isbn');
    await p.getByText('Scan something now to test it').waitFor();
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    await p.getByText('This site has 2 boxes').waitFor();
    const list = await p.evaluate(() => window.__cfg.saved.fingerprints);
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0].id, 'card');
    assert.strictEqual(list[1].id, 'isbn');
    await p.close_();
  });

  browserCheck('picking the same box again updates its entry instead of piling up', async () => {
    const p = await open('pageB', { fingerprints: [FP_B] });
    await beginPick(p);
    await tap(p, '#isbn');
    await p.getByText('Scan something now to test it').waitFor();
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    await p.getByText('Saved.').waitFor();
    assert.strictEqual(await p.evaluate(() => window.__cfg.saved.fingerprints.length), 1);
    await p.close_();
  });

  browserCheck('"Forget this page\'s box" keeps the site\'s other boxes', async () => {
    const p = await open('pageB', { fingerprints: [FP_A, FP_B] });
    await beginPick(p);
    await p.getByRole('button', { name: 'Forget this page\'s box' }).click();
    await p.getByText('The other boxes for this site are kept').waitFor();
    const list = await p.evaluate(() => window.__cfg.saved.fingerprints);
    assert.deepStrictEqual(list.map(f => f.id), ['card']);
    await p.close_();
  });

  browserCheck('"Forget all N boxes" clears the site', async () => {
    const p = await open('pageB', { fingerprints: [FP_A, FP_B] });
    await beginPick(p);
    await p.getByRole('button', { name: 'Forget all 2 boxes for this site' }).click();
    await p.getByText('Forgotten.').waitFor();
    assert.ok((await p.evaluate(() => window.__log.map(l => l[0]))).includes('scanfield-forget'));
    await p.close_();
  });

  browserCheck('a page with none of the saved boxes: guess, no Enter, and the prompt', async () => {
    const p = await open('gone', { fingerprints: [FP_A, FP_B] });
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#foo'), '9780306406157');
    assert.deepStrictEqual(await submits(p), []);
    await p.getByText('No box saved for this site was found on this page').waitFor();
    await p.close_();
  });

  browserCheck('the off shortcut switches this site off and on, after the code', async () => {
    const p = await open('books', { pin: '4321' });
    await p.evaluate(() => KioskScanField.toggleSite());
    await p.getByText('Enter the PIN to change scan assist').waitFor();
    for (const k of '4321') await p.getByRole('button', { name: k, exact: true }).click();
    await p.getByRole('button', { name: 'OK', exact: true }).click();
    await p.getByText('Scan assist is off for this site.').waitFor();
    assert.strictEqual(await p.evaluate(() => window.__cfg.saved.off), true);
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#isbn'), '');          // off: the scan is left alone
    await p.evaluate(() => KioskScanField.toggleSite());     // still unlocked for a while
    await p.getByText('Scan assist is on again for this site.').waitFor();
    await p.close_();
  });

  browserCheck('turned off for a site: the picker offers to turn it back on', async () => {
    const p = await open('books', { siteOff: true });
    await beginPick(p);
    await p.getByRole('button', { name: 'Turn scanning back on for this site' }).click();
    await p.getByText('on again for this site').waitFor();
    assert.deepStrictEqual(await p.evaluate(() => window.__cfg.saved), { off: false });
    await scan(p, '9780306406157');
    assert.strictEqual(await val(p, '#isbn'), '9780306406157');
    await p.close_();
  });

  browserCheck('a box with an unusual type="..." is recognised (browsers treat it as text)', async () => {
    const p = await open('oddtype');
    await beginPick(p);
    await tap(p, '#q');
    await p.getByText('Scan something now to test it').waitFor();
    await p.close_();
    const q = await open('oddtype');
    await scan(q, '9780306406157');
    assert.strictEqual(await val(q, '#q'), '9780306406157');
    await q.close_();
  });

  browserCheck('a contenteditable="plaintext-only" box is recognised and filled', async () => {
    const p = await open('plaintext');
    await beginPick(p);
    await tap(p, '#ce');
    await p.getByText('Scan something now to test it').waitFor();
    await p.keyboard.type('9780306406157', { delay: 0 });
    assert.strictEqual((await p.locator('#ce').textContent()).trim(), '9780306406157');
    await p.close_();
  });

  browserCheck('a wrapper sitting over the real box does not stop it being picked', async () => {
    const p = await open('wrapper');
    await beginPick(p);
    await tap(p, '#q');                       // lands on the wrapper: the input ignores clicks
    await p.getByText('Scan something now to test it').waitFor();
    await p.close_();
  });

  const inFrame = p => p.frameLocator('#f');
  const frameSubmits = p => p.frames()[1].evaluate(() => window.__submits || []);

  browserCheck('a scan fills a box inside a same-site frame and submits it', async () => {
    const p = await open('sameframe');
    await p.waitForFunction(() => document.querySelector('#f').contentDocument.getElementById('isbn'));
    await scan(p, '9780306406157');
    assert.strictEqual(await inFrame(p).locator('#isbn').inputValue(), '9780306406157');
    assert.deepStrictEqual(await frameSubmits(p), ['9780306406157']);
    await p.close_();
  });

  browserCheck('a box inside a same-site frame can be picked, tested and saved', async () => {
    const p = await open('sameframe');
    await p.waitForFunction(() => document.querySelector('#f').contentDocument.getElementById('isbn'));
    await beginPick(p);
    const b = await inFrame(p).locator('#isbn').boundingBox();
    await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    await p.getByText('Scan something now to test it').waitFor();
    await scan(p, '9780140328721');
    assert.strictEqual(await inFrame(p).locator('#isbn').inputValue(), '9780140328721');
    assert.deepStrictEqual(await frameSubmits(p), []);     // testing never submits
    await p.getByRole('button', { name: 'Save' }).click();
    await p.getByText('Saved.').waitFor();
    assert.strictEqual(await p.evaluate(() => window.__cfg.saved.fingerprints[0].id), 'isbn');
    await p.close_();
  });

  browserCheck('with focus inside a same-site frame (but no box), a scan still reaches the box', async () => {
    const p = await open('sameframe');
    await p.waitForFunction(() => document.querySelector('#f').contentDocument.getElementById('isbn'));
    await p.evaluate(() => { const d = document.querySelector('#f').contentDocument; d.body.tabIndex = -1; d.body.focus(); });
    await scan(p, '9780306406157');
    assert.strictEqual(await inFrame(p).locator('#isbn').inputValue(), '9780306406157');
    await p.close_();
  });

  browserCheck('tapping something that is not a box says WHAT it was', async () => {
    const f = await open('frame');
    await beginPick(f);
    await tap(f, 'iframe');
    await f.getByText('frame from another website').waitFor();
    // It names the address (without the query) so it can be added as its own site.
    await f.getByText('http://other.example.test/inner/page').waitFor();
    assert.strictEqual(await f.getByText('secret=1').count(), 0);
    await f.close_();
    const n = await open('notboxes');
    await beginPick(n);
    const cases = [['#ro', 'read-only'], ['#dis', 'disabled'], ['#pw', 'never filled'], ['#cb', '"checkbox" input'], ['#plain', '<div>']];
    for (const [sel, words] of cases) {
      await tap(n, sel);
      await n.getByText(words, { exact: false }).first().waitFor({ timeout: 3000 });
    }
    await n.close_();
  });

  for (const t of T) queue.push(t);
  return browser;
}

(async () => {
  let browser = null;
  try { browser = await run(); } catch (e) { console.error('  setup error:', e.message); fail++; }
  for (const { name, fn } of queue) {
    try { await fn(); pass++; console.log('  ok   - ' + name); }
    catch (e) { fail++; console.log('  FAIL - ' + name + '\n         ' + String(e.message).split('\n').slice(0, 4).join('\n         ')); }
  }
  if (browser) await browser.close();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
