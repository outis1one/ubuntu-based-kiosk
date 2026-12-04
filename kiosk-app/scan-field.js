'use strict';
// scan-field.js - barcode-scanner assist, loaded by preload.js into every site.
//
// A USB/2.4GHz scanner is just a keyboard: it "types" the code in a few
// milliseconds and presses Enter. If no text box has focus when that happens
// the code goes nowhere. This module notices a scan by its speed (a person
// never types 3 characters less than 50 ms apart), finds the right text box,
// focuses it and lets the rest of the scan - including the final Enter - type
// into it natively, so the page sees ordinary trusted key events.
//
// Which box? In order:
//   1. a box saved for this site (see "fingerprint" below). A site can have
//      several - e.g. a different box on each page - and the one that fits the
//      page on screen wins,
//   2. otherwise a guess: autofocus, the last box the user touched, a box
//      that looks like a scan/barcode/ISBN/search box, else the first box.
// If boxes were saved but none can be found on this page (the site changed, or
// it is a page you haven't picked a box for), the scan still goes into the
// guess - without pressing Enter - and a "pick the box again" prompt is shown.
//
// Picking a box is done on screen (startPick): tap the box, scan once to test
// it, save. It is gated by the kiosk's unlock code in main.js.
//
// A fingerprint is not one CSS selector (those break whenever a site renames a
// class). It is a handful of attributes - id, name, label, placeholder,
// aria-label, form action, nearest heading, position - and each page's boxes
// are scored against it, so a site can change several of them and the box is
// still found. Generated-looking ids (react ids, long digit runs) are left out.
//
// Everything here is plain DOM so it can also be tested in a normal browser;
// the only link to the app is the `ipc` object passed to init():
//   ipc.invoke('scanfield-get' | 'scanfield-auth' | 'scanfield-save' |
//              'scanfield-forget', arg)  ->  Promise
//
// Limits: boxes inside iframes (the preload only runs in the top page) and
// canvas-drawn inputs can't be filled.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KioskScanField = factory();
})(typeof self !== 'undefined' ? self : this, function () {

  // ---- tuning --------------------------------------------------------------
  const GAP_MS = 50;          // longest pause between characters of one scan
  const MIN_CHARS = 3;        // characters in a row that count as a scan
  const END_MS = 300;         // quiet this long = the scan is over
  const MATCH_MIN = 0.5;      // lowest fingerprint score that can match...
  const MATCH_CLEAR = 0.85;   // ...unless this high, it must also beat the runner-up
  const MATCH_MARGIN = 0.1;   // by this much
  const BLOCK_ENTER_MS = 1500;
  const MAX_BOXES = 8;        // saved boxes per site
  const UI_IDLE_MS = 600000;  // default: the picker closes itself after 10 idle minutes

  const WEIGHTS = {
    id: 30, name: 25, label: 20, aria: 15, placeholder: 15,
    formAction: 8, heading: 6, type: 5, autocomplete: 3, index: 3
  };
  const TEXT_KEYS = ['label', 'aria', 'placeholder', 'heading'];
  const KEYWORDS = /scan|barcode|bar code|isbn|upc|sku|code|search/i;

  // Elements worth a closer look as a box a scan can fill (isFieldKind decides).
  // Not a list of `input[type=...]`: an input's type PROPERTY reads an unknown
  // or custom type="..." as plain text, which is how the browser treats it too.
  const FIELD_CANDIDATES = 'input,textarea,[contenteditable],[role="textbox"],[role="searchbox"]';
  const TEXT_INPUT_TYPES = ['text', 'search', 'number', 'tel', 'url', 'email'];   // never password
  // Anything the user could be typing into already: a scan must not steal these.
  const TYPING_TYPES = ['text', 'search', 'number', 'tel', 'url', 'email', 'password',
    'date', 'datetime-local', 'month', 'time', 'week'];

  // ---- pure helpers (no DOM; unit-tested) ------------------------------------
  function norm(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  // Ids/names that look generated change between visits, so they say nothing.
  function unstable(s) {
    return !s || /^:/.test(s) || /\d{3,}/.test(s) || /[0-9a-f]{8,}/i.test(s);
  }

  function tokens(s) {
    return norm(s).split(/[^a-z0-9]+/).filter(Boolean);
  }

  // How alike two attribute values are, 0..1. Free text (label, placeholder,
  // ...) gets partial credit for shared words; everything else must be equal.
  function similarity(key, want, have) {
    if (want === undefined || want === null || want === '') return 0;
    if (TEXT_KEYS.indexOf(key) >= 0) {
      const a = norm(want), b = norm(have);
      if (!b) return 0;
      if (a === b) return 1;
      const ta = new Set(tokens(a)), tb = new Set(tokens(b));
      let shared = 0;
      ta.forEach(function (t) { if (tb.has(t)) shared++; });
      const union = ta.size + tb.size - shared;
      const j = union ? shared / union : 0;
      return j >= 0.5 ? j : 0;
    }
    return String(want) === String(have) ? 1 : 0;
  }

  // Score a saved fingerprint against one box's description. Only attributes
  // the fingerprint actually has count, so a sparse fingerprint isn't punished.
  function scoreFingerprint(fp, desc) {
    if (!fp || !desc || fp.kind !== desc.kind) return { earned: 0, possible: 0, ratio: 0 };
    let earned = 0, possible = 0;
    Object.keys(WEIGHTS).forEach(function (key) {
      const w = WEIGHTS[key];
      if (key === 'index') {
        if (typeof fp.index !== 'number') return;
        possible += w;
        if (desc.index === fp.index) earned += w;
        return;
      }
      if (fp[key] === undefined || fp[key] === null || fp[key] === '') return;
      possible += w;
      earned += w * similarity(key, fp[key], desc[key]);
    });
    return { earned: earned, possible: possible, ratio: possible ? earned / possible : 0 };
  }

  // Best box for a fingerprint among descriptions, or null if none is good
  // enough. descs: [{desc, ...whatever the caller wants back}]
  function bestMatch(fp, items) {
    let best = null, second = 0;
    items.forEach(function (item) {
      const s = scoreFingerprint(fp, item.desc);
      if (!best || s.ratio > best.ratio) {
        if (best) second = Math.max(second, best.ratio);
        best = { item: item, ratio: s.ratio };
      } else {
        second = Math.max(second, s.ratio);
      }
    });
    if (!best) return null;
    const ok = best.ratio >= MATCH_CLEAR ||
      (best.ratio >= MATCH_MIN && best.ratio - second >= MATCH_MARGIN);
    return ok ? { item: best.item, ratio: best.ratio } : null;
  }

  // The saved boxes with one more: a box that is the same as one already saved
  // replaces it (re-picking updates it), anything else is added. Oldest dropped
  // past MAX_BOXES.
  function addFingerprint(list, fp) {
    const kept = (list || []).filter(function (e) { return scoreFingerprint(e, fp).ratio < MATCH_CLEAR; });
    kept.push(fp);
    return kept.slice(-MAX_BOXES);
  }

  // The best match among several saved fingerprints. When two fit about equally
  // the one saved later wins.
  function bestAcross(fps, items) {
    let best = null;
    (fps || []).forEach(function (fp, i) {
      const m = bestMatch(fp, items);
      if (!m) return;
      if (!best || m.ratio > best.ratio + 0.05 || (Math.abs(m.ratio - best.ratio) <= 0.05 && i > best.index)) {
        best = { item: m.item, ratio: m.ratio, index: i };
      }
    });
    return best;
  }

  // Tells a scanner from a person by timing alone. Feed it every printable key
  // that arrives while no text box has focus.
  //   'pass'   - not (yet) a scan: let the key through untouched
  //   'start'  - a scan has begun; `text` is everything typed so far
  //   'append' - a scan is already running (its box lost focus): one more char
  function createDetector(opts) {
    const o = opts || {};
    const gap = o.gapMs || GAP_MS, min = o.minChars || MIN_CHARS, end = o.endMs || END_MS;
    let buf = [], last = 0, scanning = false;
    return {
      key: function (ch, t) {
        if (scanning && t - last <= end) { last = t; return { action: 'append', text: ch }; }
        scanning = false;
        if (buf.length && t - last <= gap) buf.push(ch); else buf = [ch];
        last = t;
        if (buf.length >= min) {
          scanning = true;
          const text = buf.join('');
          buf = [];
          return { action: 'start', text: text };
        }
        return { action: 'pass' };
      },
      // The running scan is typing natively into its box: keep it alive.
      touch: function (t) { if (scanning) last = t; },
      // Enter/Tab: true if it ends a scan that is still running.
      terminator: function (t) {
        const was = scanning && t - last <= end;
        scanning = false;
        buf = [];
        return was;
      },
      reset: function () { buf = []; scanning = false; last = 0; }
    };
  }

  // ---- page helpers ----------------------------------------------------------
  // The page inside a frame, when it is from the same site (otherwise the
  // browser keeps it out of reach and this is null).
  function frameDoc(f) {
    try { return (f && /^(IFRAME|FRAME)$/.test(f.tagName) && f.contentDocument) || null; } catch (e) { return null; }
  }

  // The page and the same-site frames inside it (frames within frames too).
  function docsOf(doc, depth) {
    let out = [doc];
    if ((depth || 0) >= 3) return out;
    Array.prototype.forEach.call(doc.querySelectorAll('iframe,frame'), function (f) {
      const d = frameDoc(f);
      if (d && d.documentElement) out = out.concat(docsOf(d, (depth || 0) + 1));
    });
    return out;
  }

  // The element that really has the keyboard, looking through shadow roots and
  // same-site frames.
  function deepActive(doc) {
    let a = doc.activeElement;
    for (let i = 0; a && i < 20; i++) {
      if (a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
      else if (frameDoc(a) && frameDoc(a).activeElement) a = frameDoc(a).activeElement;
      else break;
    }
    return a;
  }

  // A box's rectangle in the top page's coordinates (frames add their offset).
  function absRect(el) {
    const r = el.getBoundingClientRect();
    let left = r.left, top = r.top;
    try {
      let w = el.ownerDocument.defaultView;
      for (let i = 0; w && w.frameElement && i < 5; i++) {
        const f = w.frameElement, fr = f.getBoundingClientRect();
        left += fr.left + f.clientLeft;
        top += fr.top + f.clientTop;
        w = f.ownerDocument.defaultView;
      }
    } catch (e) { /* cross-site: stay as is */ }
    return { left: left, top: top, width: r.width, height: r.height };
  }

  function inOurUi(el) {
    return !!(el && el.closest && el.closest('[data-kiosk-scan-ui]'));
  }

  function isTyping(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') return TYPING_TYPES.indexOf(el.type || 'text') >= 0;
    return !!el.isContentEditable;
  }

  function visible(el) {
    if (!el.isConnected || !el.getClientRects().length) return false;
    const cs = el.ownerDocument.defaultView.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    const b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0;
  }

  function usable(el) {
    return !el.disabled && !el.readOnly && !(el.closest && el.closest('[inert]')) &&
      !inOurUi(el) && visible(el);
  }

  // Is this a text box a scan could be typed into (ignoring whether it is
  // visible/enabled)? Password boxes and non-text inputs are not.
  function isFieldKind(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea') return true;
    if (tag === 'input') return TEXT_INPUT_TYPES.indexOf(el.type) >= 0;
    // A div etc. is only a box if the page made it editable (plaintext-only too).
    return !!(el.isContentEditable && el.hasAttribute('contenteditable'));
  }

  function isCandidate(el) {
    return !!(el && el.matches && el.matches(FIELD_CANDIDATES) && isFieldKind(el) && usable(el));
  }

  // The boxes on the page, in document order. A modal dialog hides the rest of
  // the page from the keyboard, so only its boxes count. Boxes in open shadow
  // roots are looked for only when the plain page has none.
  function collect(doc) {
    let all = [];
    docsOf(doc).forEach(function (d) { all = all.concat(collectOne(d)); });
    return all;
  }

  function collectOne(doc) {
    let scope = doc;
    try { scope = doc.querySelector('dialog:modal') || doc; } catch (e) { scope = doc; }
    let list = Array.prototype.filter.call(scope.querySelectorAll(FIELD_CANDIDATES), isCandidate);
    if (!list.length) {
      const walk = function (r) {
        r.querySelectorAll('*').forEach(function (n) {
          if (!n.shadowRoot) return;
          n.shadowRoot.querySelectorAll(FIELD_CANDIDATES).forEach(function (f) { if (isCandidate(f)) list.push(f); });
          walk(n.shadowRoot);
        });
      };
      walk(scope);
    }
    return list;
  }

  function labelText(el) {
    let t = '';
    try { if (el.labels && el.labels.length) t = Array.prototype.map.call(el.labels, function (l) { return l.textContent; }).join(' '); } catch (e) { /* none */ }
    if (!t) {
      const ids = el.getAttribute('aria-labelledby');
      if (ids) {
        t = ids.split(/\s+/).map(function (id) {
          const n = el.ownerDocument.getElementById(id);
          return n ? n.textContent : '';
        }).join(' ');
      }
    }
    return norm(t).slice(0, 80);
  }

  function nearHeading(el) {
    let best = null;
    const hs = el.ownerDocument.querySelectorAll('h1,h2,h3,h4,h5,h6');
    for (let i = 0; i < hs.length; i++) {
      if (hs[i].compareDocumentPosition(el) & 4 /* el follows it */) best = hs[i]; else break;
    }
    return best ? norm(best.textContent).slice(0, 60) : '';
  }

  // Describe one box in the same terms a fingerprint is stored in.
  function describe(el, index) {
    const tag = el.tagName.toLowerCase();
    const kind = tag === 'textarea' ? 'textarea' : tag === 'input' ? 'input' : 'editable';
    const form = el.form || (el.closest && el.closest('form'));
    let action = '';
    try { if (form) action = new URL(form.getAttribute('action') || '', el.ownerDocument.location.href).pathname; } catch (e) { /* none */ }
    const name = el.getAttribute('name') || '';
    return {
      kind: kind,
      type: kind === 'input' ? el.type : '',
      id: unstable(el.id) ? '' : el.id,
      name: unstable(name) ? '' : name,
      placeholder: norm(el.getAttribute('placeholder')),
      aria: norm(el.getAttribute('aria-label')),
      label: labelText(el),
      autocomplete: el.getAttribute('autocomplete') || '',
      formAction: action,
      heading: nearHeading(el),
      index: index
    };
  }

  function fingerprintOf(doc, el) {
    const idx = collect(doc).indexOf(el);
    const d = describe(el, idx >= 0 ? idx : undefined);
    const fp = { v: 1 };
    Object.keys(d).forEach(function (k) {
      if (d[k] !== '' && d[k] !== undefined) fp[k] = d[k];
    });
    return fp;
  }

  function guess(cands, lastFocused) {
    const auto = cands.filter(function (c) { return c.hasAttribute('autofocus'); })[0];
    if (auto) return auto;
    if (lastFocused && cands.indexOf(lastFocused) >= 0) return lastFocused;
    const kw = cands.filter(function (c) {
      return KEYWORDS.test([c.id, c.getAttribute('name'), c.getAttribute('placeholder'),
        c.getAttribute('aria-label'), labelText(c)].join(' '));
    })[0];
    return kw || cands[0];
  }

  // Which box should this scan go into? `fps` is the list of boxes saved for
  // this site (may be empty).
  //   how: 'saved'   - matched one of them (fpIndex says which)
  //        'guess'   - nothing saved; best guess
  //        'missed'  - boxes were saved but none is on this page; fallback guess
  //        'none'    - no usable text box at all
  function resolveField(doc, fps, lastFocused) {
    const list = Array.isArray(fps) ? fps : (fps ? [fps] : []);
    const cands = collect(doc);
    if (!cands.length) return { el: null, how: 'none' };
    if (list.length) {
      const items = cands.map(function (el, i) { return { el: el, desc: describe(el, i) }; });
      const m = bestAcross(list, items);
      if (m) return { el: m.item.el, how: 'saved', ratio: m.ratio, fpIndex: m.index };
      return { el: guess(cands, lastFocused), how: 'missed' };
    }
    return { el: guess(cands, lastFocused), how: 'guess' };
  }

  function readValue(el) {
    return 'value' in el ? el.value : el.textContent;
  }

  function setValue(el, v) {
    const win = el.ownerDocument.defaultView;
    if ('value' in el) {
      const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      // The native setter, so a framework that wraps el.value still sees a change.
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
      try { el.setSelectionRange(v.length, v.length); } catch (e) { /* number boxes */ }
    } else {
      el.textContent = v;
    }
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
  }

  function selectAll(el) {
    if (typeof el.select === 'function') { el.select(); return; }
    const doc = el.ownerDocument, r = doc.createRange();
    r.selectNodeContents(el);
    const s = doc.defaultView.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  }

  // Focus `el` and put `text` in it (replacing what was there when `replace`).
  // execCommand goes through the browser's editing path, so the page gets real
  // beforeinput/input events; if that doesn't take, set the value directly.
  function putText(doc, el, text, replace) {
    try { el.focus(); } catch (e) { /* ignore */ }
    if (deepActive(doc) !== el) return false;
    if (replace) selectAll(el);
    const before = readValue(el);
    let ok = false;
    try { ok = el.ownerDocument.execCommand('insertText', false, text); } catch (e) { ok = false; }
    if (!ok || readValue(el) === before) setValue(el, replace ? text : before + text);
    return true;
  }

  // ---- the engine --------------------------------------------------------------
  function init(opts) {
    const o = opts || {};
    const ipc = o.ipc;
    const doc = o.doc || document;
    const win = doc.defaultView || window;
    const now = o.now || Date.now;
    if (!ipc || !doc.documentElement) return null;
    if (doc.documentElement.__kioskScanField) return doc.documentElement.__kioskScanField;

    const detector = createDetector();
    const st = {
      global: false,      // scan assist is on in the kiosk settings
      siteOff: false,     // ...and not switched off for this site
      fps: [],            // fingerprints of the boxes saved for this site
      lastFocused: null,
      current: null,      // box the running scan is filling
      lastScanEl: null,
      blockEnterUntil: 0,
      pickerOpen: false,
      testEl: null,
      busy: false,
      nodes: [],          // our on-screen pieces (picker, toast)
      bar: null,          // the picker's instruction bar
      toastNode: null,
      toastTimer: null,
      idleTimer: null,
      idleMs: UI_IDLE_MS  // the app can change this (config "scanPickerMinutes")
    };

    // -- small DOM kit for our own overlays --
    function mk(tag, style, text) {
      const n = doc.createElement(tag);
      n.setAttribute('data-kiosk-scan-ui', '');
      // all:initial resets pointer-events to auto on every piece, so each piece
      // ignores taps unless it says otherwise (buttons, the password box and the
      // tap layer do): the overlay must not swallow taps meant for the page.
      const base = 'all:initial;box-sizing:border-box;font:16px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;color:#fff;pointer-events:none;';
      n.style.cssText = base + (style || '');
      if (text !== undefined) n.textContent = text;
      return n;
    }
    function button(label, bg, onTrusted) {
      const b = mk('button', 'display:inline-block;padding:12px 20px;border-radius:10px;border:0;cursor:pointer;pointer-events:auto;' +
        'background:' + bg + ';font-weight:600;', label);
      b.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        if (e.isTrusted) onTrusted();     // a page script can't press our buttons
      });
      return b;
    }
    function mount(n) {
      doc.documentElement.appendChild(n);
      st.nodes.push(n);
      return n;
    }
    function removeToast() {
      if (st.toastTimer) { win.clearTimeout(st.toastTimer); st.toastTimer = null; }
      if (st.toastNode) { st.toastNode.remove(); st.toastNode = null; }
    }
    function toast(msg, actions, ms) {
      removeToast();
      const box = mk('div', 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);max-width:92vw;' +
        'display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:center;' +
        'background:rgba(30,30,30,.96);padding:12px 16px;border-radius:14px;z-index:2147483000;' +
        'box-shadow:0 6px 24px rgba(0,0,0,.5);');
      box.setAttribute('role', 'status');
      box.appendChild(mk('span', '', msg));
      (actions || []).forEach(function (a) {
        box.appendChild(button(a.label, a.bg || '#2980b9', function () { removeToast(); a.run(); }));
      });
      const x = button('Dismiss', '#7f8c8d', removeToast);
      if (actions && actions.length) box.appendChild(x);
      doc.documentElement.appendChild(box);
      st.toastNode = box;
      if (ms) st.toastTimer = win.setTimeout(removeToast, ms);
    }

    function closeUi() {
      st.nodes.forEach(function (n) { n.remove(); });
      st.nodes = [];
      st.pickerOpen = false;
      st.testEl = null;
      if (st.idleTimer) { win.clearTimeout(st.idleTimer); st.idleTimer = null; }
      detector.reset();
    }
    function armIdle() {
      if (st.idleTimer) win.clearTimeout(st.idleTimer);
      st.idleTimer = win.setTimeout(closeUi, st.idleMs);
    }
    // The instruction bar. Its background lets taps through to the page (only
    // its buttons catch them), so a box underneath it can still be picked; it
    // can be moved to the bottom (and flips by itself when the mouse goes near).
    function flipBar(bar) {
      const toTop = bar.getAttribute('data-pos') === 'bottom';
      bar.style.top = toTop ? '0' : 'auto';
      bar.style.bottom = toTop ? 'auto' : '0';
      bar.setAttribute('data-pos', toTop ? 'top' : 'bottom');
    }
    function panel(title) {
      closeUi();
      armIdle();
      const bar = mk('div', 'position:fixed;top:0;left:0;right:0;z-index:2147483002;display:flex;flex-wrap:wrap;' +
        'gap:12px;align-items:center;justify-content:center;padding:14px 16px;background:rgba(22,60,38,.97);' +
        'box-shadow:0 4px 18px rgba(0,0,0,.5);pointer-events:none;');
      bar.setAttribute('data-pos', 'top');
      bar.appendChild(mk('span', 'font-weight:700;', title));
      mount(bar);
      st.bar = bar;
      return bar;
    }

    // -- the scan itself --
    function showRepick() {
      toast('No box saved for this site was found on this page. The scan went into another box and was not submitted.',
        [{ label: 'Pick the box again', bg: '#27ae60', run: startPick }], 20000);
    }

    function startScan(text) {
      const res = st.testEl ? { el: st.testEl, how: 'test' } : resolveField(doc, st.fps, st.lastFocused);
      if (!res.el) {
        toast('No text box on this page for the scan.', [], 4000);
        return;
      }
      if (!putText(doc, res.el, text, true)) {
        toast('The page would not let the scan into its text box.', [], 4000);
        return;
      }
      st.current = res.el;
      st.lastScanEl = res.el;
      // Not sure it is the right box (or testing): stop the scan's Enter from submitting.
      st.blockEnterUntil = (res.how === 'missed' || res.how === 'test') ? now() + BLOCK_ENTER_MS : 0;
      if (res.how === 'missed') showRepick();
    }

    function appendScan(ch) {
      let el = st.current;
      if (!el || !usable(el)) {
        const res = st.testEl ? { el: st.testEl } : resolveField(doc, st.fps, st.lastFocused);
        el = st.current = res.el;
      }
      if (el) putText(doc, el, ch, false);
    }

    // Enter/Tab arrived mid-scan but the box lost focus (the page rebuilt it).
    function finishScan(e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key !== 'Enter') return;
      const el = st.current;
      if (!el || !usable(el) || st.blockEnterUntil > now()) return;
      try { el.focus(); } catch (x) { /* ignore */ }
      const mkEv = function (type) {
        return new win.KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
      };
      const proceed = el.dispatchEvent(mkEv('keydown'));
      el.dispatchEvent(mkEv('keyup'));
      if (proceed && el.tagName === 'INPUT' && el.form && typeof el.form.requestSubmit === 'function') {
        try { el.form.requestSubmit(); } catch (x) { /* ignore */ }
      }
    }

    function onKey(e) {
      if (st.idleTimer && e.isTrusted) armIdle();   // typing inside a frame counts too
      if (!st.global || (st.siteOff && !st.testEl) || !e.isTrusted || typeof e.key !== 'string') return;
      // Testing a box in the picker: a scan must never submit anything.
      if (st.testEl && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); return; }
      if (st.pickerOpen && !st.testEl) return;
      if (e.isComposing || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
      const t = now();
      const active = deepActive(doc);
      // A scan whose box we could not be sure of: swallow its Enter.
      if (e.key === 'Enter' && st.blockEnterUntil > t && active === st.lastScanEl) {
        e.preventDefault();
        e.stopPropagation();
        st.blockEnterUntil = 0;
        return;
      }
      if (inOurUi(active)) return;
      // Something is already being typed into: ordinary typing, hands off.
      // (Unless it is the box our own scan is filling: the rest of the scan
      // arrives there natively, so keep the scan alive until its Enter.)
      if (isTyping(active)) {
        if (active === st.current && e.key !== 'Enter' && e.key !== 'Tab') detector.touch(t);
        else detector.reset();
        return;
      }
      if (e.key.length !== 1) {
        if ((e.key === 'Enter' || e.key === 'Tab') && detector.terminator(t)) finishScan(e);
        return;
      }
      const r = detector.key(e.key, t);
      if (r.action === 'pass') return;
      e.preventDefault();
      e.stopPropagation();
      if (r.action === 'start') startScan(r.text); else appendScan(r.text);
    }

    // -- picking the box on screen --
    function openCode(info, next) {
      const bar = panel(info.codeType === 'pin' ? 'Enter the PIN to change scan assist' : 'Enter the password to change scan assist');
      const msg = mk('span', 'color:#ffd2d2;', info.error || '');
      let digits = '';
      const submit = function (code) {
        armIdle();
        ipc.invoke('scanfield-auth', { code: code }).then(function (r) {
          if (r && r.ok) { closeUi(); next(); return; }
          digits = '';
          show();
          msg.textContent = (r && r.error) || 'Not allowed';
        }).catch(function () { msg.textContent = 'Could not check the code'; });
      };
      let shown = null;
      function show() { if (shown) shown.textContent = digits.replace(/./g, '•') || '–'; }
      if (info.codeType === 'pin') {
        shown = mk('span', 'min-width:5em;text-align:center;font-size:24px;letter-spacing:4px;');
        bar.appendChild(shown);
        const pad = mk('div', 'display:grid;grid-template-columns:repeat(3,64px);gap:8px;');
        ['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', 'OK'].forEach(function (k) {
          pad.appendChild(button(k, k === 'OK' ? '#27ae60' : '#34495e', function () {
            armIdle();
            if (k === 'OK') { if (digits) submit(digits); }
            else if (k === '⌫') digits = digits.slice(0, -1);
            else if (digits.length < 12) digits += k;
            show();
          }));
        });
        bar.appendChild(pad);
        show();
      } else {
        const input = mk('input', 'padding:10px 12px;border-radius:8px;background:#fff;color:#000;min-width:12em;pointer-events:auto;');
        input.type = 'password';
        input.autocomplete = 'off';
        input.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' && e.isTrusted) { e.preventDefault(); if (input.value) submit(input.value); }
        });
        bar.appendChild(input);
        bar.appendChild(button('OK', '#27ae60', function () { if (input.value) submit(input.value); }));
        win.setTimeout(function () { try { input.focus(); } catch (e) { /* ignore */ } }, 50);
      }
      bar.appendChild(msg);
      bar.appendChild(button('Cancel', '#7f8c8d', closeUi));
    }

    // Why a tap did not land on a text box, in words for the person tapping.
    function explain(stack) {
      const frame = stack.filter(function (n) { return /^(IFRAME|FRAME|EMBED|OBJECT)$/.test(n.tagName) && !frameDoc(n); })[0];
      if (frame) {
        let where = '';
        try { const u = new URL(frame.src || frame.data || ''); where = ' (' + u.origin + u.pathname + ')'; } catch (e) { /* no address */ }
        if (/^(IFRAME|FRAME)$/.test(frame.tagName)) {
          return 'That box is inside a frame from another website' + where + ', which the kiosk cannot reach. ' +
            'Add that address as its own site in the kiosk settings and set the box there.';
        }
        return 'That is embedded content, which scanner assist cannot fill.';
      }
      const n = stack[0], tag = n.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea') {
        if (n.disabled) return 'That box is disabled.';
        if (n.readOnly) return 'That box is read-only.';
        if (tag === 'input' && n.type === 'password') return 'Password boxes are never filled by a scan.';
        if (tag === 'input' && TEXT_INPUT_TYPES.indexOf(n.type) < 0) return 'That is a "' + n.type + '" input, not a text box.';
        if (!visible(n)) return 'That box is hidden.';
      }
      return 'That is a <' + tag + '>, not a text box - tap inside the box where you type.';
    }

    // The text box at a point of page `d` (the top page, or a same-site frame
    // inside it, with the point in that page's own coordinates).
    function fieldIn(d, x, y, depth) {
      const stack = d.elementsFromPoint(x, y).filter(function (n) { return !inOurUi(n); });
      if (!stack.length) return { el: null, reason: 'There is nothing there.' };
      const fd = frameDoc(stack[0]);
      if (fd && depth < 3) {
        const fr = stack[0].getBoundingClientRect();
        return fieldIn(fd, x - fr.left - stack[0].clientLeft, y - fr.top - stack[0].clientTop, depth + 1);
      }
      for (let i = 0; i < stack.length; i++) {
        const n = stack[i];
        if (isCandidate(n)) return { el: n };
        if (n.tagName === 'LABEL' && n.control && isCandidate(n.control)) return { el: n.control };
        if (n.shadowRoot && n.shadowRoot.elementFromPoint) {
          const inner = n.shadowRoot.elementFromPoint(x, y);
          if (isCandidate(inner)) return { el: inner };
        }
      }
      // A wrapper on top of the box (or a box that ignores clicks itself): look
      // inside the topmost thing tapped for a box under the finger.
      const area = function (e) { const r = e.getBoundingClientRect(); return r.width * r.height; };
      const inside = Array.prototype.filter.call(stack[0].querySelectorAll(FIELD_CANDIDATES), isCandidate)
        .filter(function (c) {
          const r = c.getBoundingClientRect();
          return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        })
        .sort(function (p, q) { return area(p) - area(q); });
      if (inside.length) return { el: inside[0] };
      return { el: null, reason: explain(stack) };
    }

    function fieldAt(x, y) { return fieldIn(doc, x, y, 0); }

    // Saving the list of boxes for this site (the app checks the unlock code).
    function saveBoxes(list, done) {
      ipc.invoke('scanfield-save', { fingerprints: list }).then(function (r) {
        if (r && r.ok) { st.fps = list; st.siteOff = false; closeUi(); toast(done, [], 4000); }
        else toast((r && r.error) || 'Could not save', [], 5000);
      }).catch(function () { toast('Could not save', [], 5000); });
    }

    function openPicker() {
      const bar = panel('Tap the box the scanner should fill in');
      st.pickerOpen = true;
      const box = mount(mk('div', 'position:fixed;pointer-events:none;border:4px solid #2ecc71;border-radius:6px;' +
        'z-index:2147483001;display:none;box-shadow:0 0 0 9999px rgba(0,0,0,.25);'));
      const place = function (el) {
        if (!el) { box.style.display = 'none'; return; }
        const r = absRect(el);
        box.style.cssText += 'display:block;left:' + (r.left - 4) + 'px;top:' + (r.top - 4) + 'px;width:' +
          (r.width + 8) + 'px;height:' + (r.height + 8) + 'px;';
      };
      const layer = mount(mk('div', 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483000;cursor:crosshair;pointer-events:auto;'));
      layer.addEventListener('pointermove', function (e) {
        place(fieldAt(e.clientX, e.clientY).el);
      });
      layer.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        if (!e.isTrusted) return;
        armIdle();
        const r = fieldAt(e.clientX, e.clientY);
        if (!r.el) { toast(r.reason, [], 6000); return; }
        chosen(r.el);
      });
      bar.appendChild(button('Cancel', '#7f8c8d', closeUi));
      bar.appendChild(button('\u21C5 Move bar', '#34495e', function () { flipBar(bar); }));

      // Forgetting: this page's box (when the site has several), or all of them.
      const here = st.fps.length > 1 ? resolveField(doc, st.fps, null) : null;
      if (here && here.how === 'saved') {
        bar.appendChild(button('Forget this page\'s box', '#c0392b', function () {
          saveBoxes(st.fps.filter(function (_, i) { return i !== here.fpIndex; }), 'Forgotten. The other boxes for this site are kept.');
        }));
      }
      if (st.fps.length) {
        bar.appendChild(button(st.fps.length > 1 ? 'Forget all ' + st.fps.length + ' boxes for this site' : 'Forget the saved box', '#c0392b', function () {
          ipc.invoke('scanfield-forget').then(function (r) {
            if (r && r.ok) { st.fps = []; st.siteOff = false; closeUi(); toast('Forgotten. Scans on this site use a guess again.', [], 4000); }
            else toast((r && r.error) || 'Could not forget it', [], 4000);
          });
        }));
      }
      bar.appendChild(button(st.siteOff ? 'Turn scanning back on for this site' : 'Turn scanning off for this site', '#8e44ad', function () {
        const off = !st.siteOff;
        ipc.invoke('scanfield-save', { off: off }).then(function (r) {
          if (r && r.ok) { st.siteOff = off; closeUi(); toast(off ? 'Scan assist is off for this site.' : 'Scan assist is on again for this site.', [], 4000); }
          else toast((r && r.error) || 'Could not save', [], 4000);
        });
      }));
    }

    function chosen(el) {
      const bar = panel('Scan something now to test it (nothing is submitted), then Save');
      st.pickerOpen = true;
      st.testEl = el;
      const box = mount(mk('div', 'position:fixed;pointer-events:none;border:4px solid #2ecc71;border-radius:6px;z-index:2147483001;'));
      const r = absRect(el);
      box.style.cssText += 'left:' + (r.left - 4) + 'px;top:' + (r.top - 4) + 'px;width:' + (r.width + 8) + 'px;height:' + (r.height + 8) + 'px;';
      bar.appendChild(button('Save', '#27ae60', function () {
        const list = addFingerprint(st.fps, fingerprintOf(doc, el));
        saveBoxes(list, list.length > 1
          ? 'Saved. This site has ' + list.length + ' boxes; each page uses the one that fits.'
          : 'Saved. Scans on this site now go into that box.');
      }));
      bar.appendChild(button('Pick again', '#2980b9', function () { closeUi(); openPicker(); }));
      bar.appendChild(button('Cancel', '#7f8c8d', closeUi));
      bar.appendChild(button('\u21C5 Move bar', '#34495e', function () { flipBar(bar); }));
    }

    // Run `next` once the unlock code (if one is set) has been accepted.
    function withCode(next) {
      if (st.busy || st.pickerOpen) return;
      if (!st.global) {
        toast('Scan assist is turned off in the kiosk settings (Display & Interaction).', [], 5000);
        return;
      }
      st.busy = true;
      ipc.invoke('scanfield-auth', {}).then(function (a) {
        if (a && a.ok) next();
        else if (a && a.needsCode) openCode(a, next);
        else toast((a && a.error) || 'Not allowed', [], 4000);
      }).catch(function () {
        toast('Could not start scan assist settings', [], 4000);
      }).then(function () { st.busy = false; });
    }

    function startPick() { withCode(openPicker); }

    // Ctrl+Alt+Super+O: switch scan assist off (or back on) for this site.
    function toggleSite() {
      withCode(function () {
        const off = !st.siteOff;
        ipc.invoke('scanfield-save', { off: off }).then(function (r) {
          if (r && r.ok) { st.siteOff = off; closeUi(); toast(off ? 'Scan assist is off for this site.' : 'Scan assist is on again for this site.', [], 4000); }
          else toast((r && r.error) || 'Could not save', [], 4000);
        }).catch(function () { toast('Could not save', [], 4000); });
      });
    }

    // -- wire up --
    // On the window, not the document: its capture phase runs before any page
    // listener on the document, so the page sees as little of a scan as possible.
    // Same-site frames get the same listeners (a key typed in a frame is
    // delivered to the frame's own window, not the top page's).
    const watched = new WeakSet();
    function watch(d) {
      if (watched.has(d)) return;
      watched.add(d);
      const w = d.defaultView;
      if (!w) return;
      w.addEventListener('keydown', onKey, true);
      d.addEventListener('focusin', function () {
        const a = deepActive(doc);
        if (isCandidate(a)) st.lastFocused = a;
      }, true);
      d.addEventListener('load', watchAll, true);   // a frame finished loading
    }
    function watchAll() {
      docsOf(doc).forEach(watch);
    }
    let watchTimer = null;
    function watchSoon() {
      if (watchTimer) return;
      watchTimer = win.setTimeout(function () { watchTimer = null; watchAll(); }, 200);
    }
    // Typing or tapping while the picker is open counts as activity, so it only
    // closes after a real idle spell (same idea as the kiosk's own idle timer).
    ['keydown', 'pointerdown', 'pointermove'].forEach(function (t) {
      doc.addEventListener(t, function (e) { if (e.isTrusted && st.idleTimer) armIdle(); }, true);
    });
    watchAll();
    try {
      new win.MutationObserver(watchSoon).observe(doc.documentElement, { childList: true, subtree: true });
    } catch (e) { /* no observer: load events still cover frames */ }

    ipc.invoke('scanfield-get').then(function (r) {
      if (!r) return;
      st.global = !!r.enabled;
      st.siteOff = !!r.siteOff;
      st.fps = Array.isArray(r.fingerprints) ? r.fingerprints : [];
      if (r.pickerMinutes >= 1 && r.pickerMinutes <= 120) st.idleMs = r.pickerMinutes * 60000;
    }).catch(function () { /* stays off */ });

    const api = {
      startPick: startPick,
      toggleSite: toggleSite,
      isEnabled: function () { return st.global; },
      // for tests
      _state: st
    };
    doc.documentElement.__kioskScanField = api;
    return api;
  }

  let instance = null;
  return {
    init: function (opts) { instance = init(opts); return instance; },
    startPick: function () { if (instance) instance.startPick(); },
    toggleSite: function () { if (instance) instance.toggleSite(); },
    isEnabled: function () { return !!(instance && instance.isEnabled()); },
    // exported for tests
    norm: norm, unstable: unstable, similarity: similarity, scoreFingerprint: scoreFingerprint,
    bestMatch: bestMatch, bestAcross: bestAcross, addFingerprint: addFingerprint,
    createDetector: createDetector, resolveField: resolveField,
    fingerprintOf: fingerprintOf, collect: collect, GAP_MS: GAP_MS
  };
});
