'use strict';
/*
 * Pauper Trades — static trading board.
 *
 * No backend: shared listings live as GitHub Issues in this repo. The board
 * reads every open issue with the public, unauthenticated GitHub API and
 * renders the ones containing a valid listing (a ```json block). No label is
 * required for a listing to appear; submitting still tags the issue `listing`
 * for organization when that label exists. Posting a listing opens a
 * pre-filled "new issue" page on GitHub, so the user submits the issue from
 * GitHub itself. The visitor's own in-progress binder is stored only in
 * localStorage.
 *
 * The board never shows the word "issue" or any issue links: it is organized
 * as what you have, what you want, what others are looking for, and what
 * others have. Only the newest listing per trader is shown, so posting a new
 * listing supersedes the old one. Cards can only be added through the
 * Scryfall picker, so a listing can only contain cards Scryfall recognizes
 * as Pauper-legal. The board also surfaces potential trades: cards you have
 * that someone else wants, and cards you want that someone else has.
 *
 * The binder lives only in this browser, so a post from a fresh browser
 * would silently drop cards posted from another one (the board shows only
 * the newest listing). To make posting cumulative, every posted listing of
 * yours is merged back into the binder once, when the board loads: your
 * binder ends up holding everything you have ever posted, and posting from
 * it keeps all of it. A listing is merged once, so removing a card locally
 * and posting the removal does not bring it back.
 */

var REPO = 'NathanKhuat/mtg-pauper-trades';
var ISSUES_API = 'https://api.github.com/repos/' + REPO +
  '/issues?state=open&per_page=100';
var NEW_ISSUE_BASE = 'https://github.com/' + REPO + '/issues/new';
var LS_KEY = 'pauper-trades-binder-v1';

/* ---------- small helpers ---------- */

function $(id) { return document.getElementById(id); }

// Escape user-supplied text before injecting it into HTML.
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Card images: Scryfall puts image_uris on the card itself, but
// double-faced cards carry them on card_faces[0] instead.
function getImage(card, size) {
  if (!card) return '';
  var uris = card.image_uris ||
    (card.card_faces && card.card_faces[0] && card.card_faces[0].image_uris);
  return (uris && uris[size]) || '';
}

// Fallback image URL when we only have a Scryfall id (e.g. a listing entry
// saved without an image URL).
function imageByScryfallId(id, size) {
  return 'https://api.scryfall.com/cards/' + id +
    '?format=image&version=' + size;
}

function entryImage(entry, size) {
  if (entry.image) return entry.image;
  if (entry.scryfall_id) return imageByScryfallId(entry.scryfall_id, size);
  return '';
}

function debounce(fn, ms) {
  var timer = null;
  return function () {
    var args = arguments;
    clearTimeout(timer);
    timer = setTimeout(function () { fn.apply(null, args); }, ms);
  };
}

function todayISO() { return new Date().toISOString().slice(0, 10); }

// Card-name matching key: case-insensitive, trimmed. Names (not printings)
// decide whether two entries are the same card.
function normName(n) { return String(n == null ? '' : n).trim().toLowerCase(); }

/* ---------- binder state (localStorage) ---------- */

function defaultBinder() { return { trader: '', haves: [], wants: [] }; }

function loadBinder() {
  try {
    var raw = localStorage.getItem(LS_KEY);
    if (!raw) return defaultBinder();
    var b = JSON.parse(raw);
    if (!b || typeof b !== 'object') return defaultBinder();
    b.trader = typeof b.trader === 'string' ? b.trader : '';
    b.haves = Array.isArray(b.haves) ? b.haves : [];
    b.wants = Array.isArray(b.wants) ? b.wants : [];
    return b;
  } catch (e) {
    return defaultBinder();
  }
}

function saveBinder() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(binder)); } catch (e) { /* ignore */ }
}

var LS_MERGED_KEY = 'pauper-trades-merged-v1';

// Created timestamps of posted listings already merged into the binder.
// A listing is merged once, so removing a card locally and posting the
// removal does not bring it back on the next load.
function loadMergedKeys() {
  try {
    var raw = localStorage.getItem(LS_MERGED_KEY);
    var keys = raw ? JSON.parse(raw) : [];
    return Array.isArray(keys) ? keys : [];
  } catch (e) {
    return [];
  }
}

function saveMergedKeys(keys) {
  try { localStorage.setItem(LS_MERGED_KEY, JSON.stringify(keys)); } catch (e) { /* ignore */ }
}

var binder = loadBinder();

/* ---------- add-card form: Scryfall autocomplete + printings ---------- */

var selectedCardName = '';
var selectedPrintings = [];   // Pauper-legal printings of the selected card
var selectedPrinting = null;  // the printing chosen in the picker

// Scryfall autocomplete: https://api.scryfall.com/cards/autocomplete?q=...
var fetchSuggestions = debounce(function () {
  var q = $('card-name').value.trim();
  var list = $('autocomplete-list');
  if (q.length < 2) { list.classList.add('hidden'); list.innerHTML = ''; return; }
  fetch('https://api.scryfall.com/cards/autocomplete?q=' + encodeURIComponent(q))
    .then(function (res) { return res.json(); })
    .then(function (data) {
      var names = (data && data.data) || [];
      if (!names.length) { list.classList.add('hidden'); list.innerHTML = ''; return; }
      list.innerHTML = names.map(function (n) {
        return '<div class="autocomplete-item" data-name="' + esc(n) + '">' + esc(n) + '</div>';
      }).join('');
      list.classList.remove('hidden');
    })
    .catch(function () { list.classList.add('hidden'); });
}, 250);

function hideAutocomplete() {
  $('autocomplete-list').classList.add('hidden');
}

// Fetch every printing of a card (unique=prints), following pagination.
// q=!"Name" is Scryfall's exact-name search.
async function fetchAllPrintings(name) {
  var url = 'https://api.scryfall.com/cards/search?q=' +
    encodeURIComponent('!"' + name + '"') + '&unique=prints';
  var out = [];
  for (var page = 0; page < 3; page++) {
    var res = await fetch(url);
    if (!res.ok) throw new Error('Scryfall search failed');
    var data = await res.json();
    out = out.concat(data.data || []);
    if (!data.has_more || !data.next_page) break;
    url = data.next_page;
  }
  return out;
}

async function selectCard(name) {
  selectedCardName = name;
  $('card-name').value = name;
  hideAutocomplete();
  var picker = $('card-picker');
  var status = $('card-status');
  picker.classList.remove('hidden');
  status.textContent = 'Loading printings…';
  $('card-preview').hidden = true;
  $('printing-select').innerHTML = '';
  $('finish-select').innerHTML = '';
  selectedPrintings = [];
  selectedPrinting = null;

  try {
    var printings = await fetchAllPrintings(name);
    // Pauper legality lives on the card object itself (same card, every
    // printing), so filter the printings to the legal ones. If none are
    // legal, the card cannot be traded here.
    var legal = printings.filter(function (c) {
      return c.legalities && c.legalities.pauper === 'legal';
    });
    if (!legal.length) {
      status.textContent = '"' + name + '" is not legal in Pauper, so it cannot be listed here.';
      status.classList.add('error');
      return;
    }
    status.classList.remove('error');
    status.textContent = '';
    // Newest printing first.
    legal.sort(function (a, b) {
      return (b.released_at || '').localeCompare(a.released_at || '');
    });
    selectedPrintings = legal;
    var sel = $('printing-select');
    sel.innerHTML = legal.map(function (c, i) {
      var label = c.set_name + ' (' + c.set.toUpperCase() + ') #' + c.collector_number;
      return '<option value="' + i + '">' + esc(label) + '</option>';
    }).join('');
    updatePrintingSelection();
  } catch (e) {
    status.textContent = 'Could not load printings from Scryfall. Check your connection and try again.';
    status.classList.add('error');
  }
}

function updatePrintingSelection() {
  var sel = $('printing-select');
  var idx = parseInt(sel.value, 10);
  selectedPrinting = selectedPrintings[idx] || null;
  if (!selectedPrinting) return;
  var preview = $('card-preview');
  var img = getImage(selectedPrinting, 'normal');
  if (img) { preview.src = img; preview.hidden = false; }
  else { preview.hidden = true; }
  // Finish options come from the printing's finishes list.
  updateFinishOptions();
}

// Finish options for the selected card. A have is tied to one printing, so
// its finishes come from that printing. A want is not tied to a printing —
// the trader wants the card in that finish from any printing — so its
// options are the union across all legal printings. Without the union, a
// card whose newest printing is non-foil-only (e.g. Tireless Tribe, whose
// newest printing is The List) could never be wanted in foil.
function updateFinishOptions() {
  if (!selectedPrinting) return;
  var sel = $('finish-select');
  var previous = sel.value;
  var finishes;
  if ($('entry-type').value === 'want') {
    var order = { nonfoil: 0, foil: 1, etched: 2 };
    var seen = {};
    finishes = [];
    selectedPrintings.forEach(function (p) {
      (p.finishes || []).forEach(function (f) {
        if (!seen[f]) { seen[f] = true; finishes.push(f); }
      });
    });
    finishes.sort(function (a, b) {
      var oa = order[a] === undefined ? 3 : order[a];
      var ob = order[b] === undefined ? 3 : order[b];
      return oa - ob;
    });
    if (!finishes.length) finishes = ['nonfoil'];
    // "Any" is only meaningful for a want: the trader will take the card
    // in any finish. A have is one physical card with one finish.
    finishes.push('any');
  } else {
    finishes = selectedPrinting.finishes || ['nonfoil'];
  }
  sel.innerHTML = finishes.map(function (f) {
    var label = f === 'any' ? 'Any finish' : (f === 'foil' ? 'Foil' : (f === 'etched' ? 'Etched' : 'Non-foil'));
    return '<option value="' + esc(f) + '">' + esc(label) + '</option>';
  }).join('');
  // Keep the previous choice when it is still offered.
  if (finishes.indexOf(previous) !== -1) sel.value = previous;
}

// A want needs a name, a quantity, a finish, and a printing: the printing
// picker stays visible, so the trader can say which printing they want —
// its set is shown on the board. The card itself still has to come from
// the Scryfall suggestions (see addToBinder).
function updateFormVisibility() {
  // The finish options depend on the entry type (union for wants, single
  // printing for haves), so rebuild them when the type changes.
  updateFinishOptions();
}

function addToBinder() {
  var status = $('add-status');
  status.classList.remove('error');
  // A card only counts if it came from the Scryfall suggestions: picking a
  // suggestion loads its printings and confirms it is Pauper-legal.
  // Free-typed text is never accepted, for haves or wants — that is how
  // non-cards (like a person's name) used to end up in listings.
  if (!selectedPrinting) {
    status.textContent = 'Pick a card from the suggestions above — only cards Scryfall recognizes as Pauper-legal can be listed.';
    status.classList.add('error');
    return;
  }
  var name = selectedPrinting.name;
  var qty = parseInt($('qty-input').value, 10);
  if (isNaN(qty) || qty < 1) qty = 1;
  if (qty > 8) qty = 8;

  if ($('entry-type').value === 'want') {
    var wantFinish = $('finish-select').value || 'nonfoil';
    // The stored finish is true (foil), false (non-foil), or 'any' (the
    // trader will take the card in any finish).
    var wantFoil = wantFinish === 'any' ? 'any' : wantFinish === 'foil';
    // Merge with an existing want for the same card, finish, and printing.
    // A want with no finish or printing recorded (posted before wants had
    // them) takes the ones being added, so re-adding a card fills them in
    // instead of duplicating the want. 'any' is its own finish: it does
    // not merge with a foil or non-foil want.
    var existing = binder.wants.filter(function (w) {
      return normName(w.name) === normName(name) &&
        (w.foil === undefined || w.foil === wantFoil) &&
        (!w.scryfall_id || w.scryfall_id === selectedPrinting.id);
    })[0];
    if (existing) {
      existing.quantity = Math.min(8, existing.quantity + qty);
      if (!existing.scryfall_id) existing.scryfall_id = selectedPrinting.id;
      if (!existing.image) existing.image = getImage(selectedPrinting, 'small');
      if (!existing.set) {
        existing.set = selectedPrinting.set.toUpperCase();
        existing.set_name = selectedPrinting.set_name;
        existing.collector_number = selectedPrinting.collector_number;
      }
      existing.foil = wantFoil;
    } else {
      binder.wants.push({
        name: name,
        quantity: qty,
        foil: wantFoil,
        set: selectedPrinting.set.toUpperCase(),
        set_name: selectedPrinting.set_name,
        collector_number: selectedPrinting.collector_number,
        scryfall_id: selectedPrinting.id,
        image: getImage(selectedPrinting, 'small')
      });
    }
    status.textContent = 'Added "' + name + '" to your wants.';
  } else {
    var finish = $('finish-select').value || 'nonfoil';
    var isFoil = finish === 'foil';
    // Merge with an identical have (same printing + finish).
    var dup = binder.haves.filter(function (h) {
      return h.scryfall_id === selectedPrinting.id && !!h.foil === isFoil;
    })[0];
    if (dup) {
      dup.quantity = Math.min(8, dup.quantity + qty);
    } else {
      binder.haves.push({
        name: selectedPrinting.name,
        set: selectedPrinting.set.toUpperCase(),
        set_name: selectedPrinting.set_name,
        collector_number: selectedPrinting.collector_number,
        foil: isFoil,
        quantity: qty,
        scryfall_id: selectedPrinting.id,
        image: getImage(selectedPrinting, 'small')
      });
    }
    status.textContent = 'Added "' + selectedPrinting.name + '" to your haves.';
  }

  saveBinder();
  renderBinder();
  // Reset the form for the next card, but keep the trader name.
  $('card-name').value = '';
  selectedCardName = '';
  selectedPrintings = [];
  selectedPrinting = null;
  $('card-picker').classList.add('hidden');
  $('qty-input').value = 1;
}

/* ---------- binder rendering ---------- */

function haveRowHTML(h, i) {
  var img = entryImage(h, 'small');
  var imgTag = img ? '<img class="thumb" src="' + esc(img) + '" alt="">' : '';
  var foil = finishBadgeHTML(h);
  var meta = setMetaHTML(h);
  return '<div class="have-item">' + imgTag +
    '<div class="have-info"><div class="name">' + esc(h.name) + foil + '</div>' +
    (meta ? '<div class="meta">' + meta + '</div>' : '') + '</div>' +
    '<div class="qty-controls">' +
    '<button type="button" class="qty-btn" data-list="haves" data-index="' + i + '" data-action="dec">−</button>' +
    '<span class="qty">×' + h.quantity + '</span>' +
    '<button type="button" class="qty-btn" data-list="haves" data-index="' + i + '" data-action="inc">+</button>' +
    '</div>' +
    '<button type="button" class="remove-btn" data-list="haves" data-index="' + i + '" data-action="remove">✕</button>' +
    '</div>';
}

function wantRowHTML(w, i) {
  var img = entryImage(w, 'small');
  var imgTag = img ? '<img class="thumb" src="' + esc(img) + '" alt="">' : '';
  var meta = setMetaHTML(w);
  return '<div class="want-item">' + imgTag +
    '<div class="want-info"><div class="name">' + esc(w.name) + finishBadgeHTML(w) + '</div>' +
    (meta ? '<div class="meta">' + meta + '</div>' : '') + '</div>' +
    '<div class="qty-controls">' +
    '<button type="button" class="qty-btn" data-list="wants" data-index="' + i + '" data-action="dec">−</button>' +
    '<span class="qty">×' + w.quantity + '</span>' +
    '<button type="button" class="qty-btn" data-list="wants" data-index="' + i + '" data-action="inc">+</button>' +
    '</div>' +
    '<button type="button" class="remove-btn" data-list="wants" data-index="' + i + '" data-action="remove">✕</button>' +
    '</div>';
}

function renderBinder() {
  $('trader-name').value = binder.trader;
  $('binder-haves').innerHTML = binder.haves.length
    ? binder.haves.map(haveRowHTML).join('')
    : '<p class="empty-note">No haves yet — add a card above.</p>';
  $('binder-wants').innerHTML = binder.wants.length
    ? binder.wants.map(wantRowHTML).join('')
    : '<p class="empty-note">No wants yet — add a card above.</p>';
  hydrateWantImages();
}

// One delegated handler for every qty/remove button in both binder lists.
function onBinderClick(e) {
  var btn = e.target.closest('button[data-action]');
  if (!btn) return;
  var list = binder[btn.getAttribute('data-list')];
  var idx = parseInt(btn.getAttribute('data-index'), 10);
  var item = list[idx];
  if (!item) return;
  var action = btn.getAttribute('data-action');
  if (action === 'inc') item.quantity = Math.min(8, item.quantity + 1);
  else if (action === 'dec') item.quantity = Math.max(1, item.quantity - 1);
  else if (action === 'remove') list.splice(idx, 1);
  saveBinder();
  renderBinder();
}

/* ---------- submit: build the listing ---------- */

function buildListing() {
  return {
    trader: binder.trader.trim(),
    updated: todayISO(),
    haves: binder.haves.map(function (h) {
      return {
        name: h.name,
        set: h.set || '',
        collector_number: h.collector_number || '',
        foil: !!h.foil,
        quantity: h.quantity,
        scryfall_id: h.scryfall_id || ''
      };
    }),
    wants: binder.wants.map(function (w) {
      // foil is omitted when unknown (listings posted before wants had a
      // finish), so the board shows no finish instead of guessing. When
      // present it is true (foil), false (non-foil), or 'any'. The set is
      // omitted the same way when no printing was recorded.
      var entry = { name: w.name, quantity: w.quantity, scryfall_id: w.scryfall_id || '' };
      if (w.foil !== undefined) entry.foil = w.foil;
      if (w.set) {
        entry.set = w.set;
        if (w.set_name) entry.set_name = w.set_name;
        if (w.collector_number) entry.collector_number = w.collector_number;
      }
      return entry;
    })
  };
}

// The finish of a have or want, as a badge next to the card name. Entries
// posted before wants had a finish carry no foil field and show nothing.
function finishBadgeHTML(entry) {
  if (entry.foil === true) return '<span class="foil-badge">FOIL</span>';
  if (entry.foil === false) return '<span class="finish-badge">NON-FOIL</span>';
  if (entry.foil === 'any') return '<span class="finish-badge">ANY FINISH</span>';
  return '';
}

// Same, as plain text for the human-readable listing summary.
function finishText(entry) {
  if (entry.foil === true) return ' (foil)';
  if (entry.foil === false) return ' (non-foil)';
  if (entry.foil === 'any') return ' (any finish)';
  return '';
}

// The set of an entry, as shown on the board: "Odyssey (ODY) #56" when the
// set name is known, "ODY #56" when only the code is stored. Empty when no
// printing was recorded, so older wants show nothing instead of a guess.
function setMetaHTML(e) {
  if (!e.set) return '';
  if (e.set_name) return esc(e.set_name) + ' (' + esc(e.set) + ')' + (e.collector_number ? ' #' + esc(e.collector_number) : '');
  return esc(e.set) + (e.collector_number ? ' #' + esc(e.collector_number) : '');
}

// The set as a bracket suffix for match rows: " [ODY #56]".
function setSuffix(e) {
  if (!e || !e.set) return '';
  return ' [' + esc(e.set) + (e.collector_number ? ' #' + esc(e.collector_number) : '') + ']';
}

// Human-readable summary + the machine-readable JSON block. The board
// parses the ```json block out of the listing body.
function buildIssueBody(listing) {
  var lines = [];
  lines.push('Trade listing for ' + listing.trader + ' (updated ' + listing.updated + ').');
  lines.push('');
  lines.push('Haves (' + listing.haves.length + '):');
  listing.haves.forEach(function (h) {
    lines.push('- ' + h.quantity + 'x ' + h.name +
      (h.set ? ' [' + h.set + ' #' + h.collector_number + ']' : '') +
      finishText(h));
  });
  lines.push('');
  lines.push('Wants (' + listing.wants.length + '):');
  listing.wants.forEach(function (w) {
    lines.push('- ' + w.quantity + 'x ' + w.name +
      (w.set ? ' [' + w.set + (w.collector_number ? ' #' + w.collector_number : '') + ']' : '') +
      finishText(w));
  });
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(listing, null, 2));
  lines.push('```');
  return lines.join('\n');
}

function submitBinder() {
  var status = $('submit-status');
  status.classList.remove('error');
  if (!binder.trader.trim()) {
    status.textContent = 'Enter your name at the top of the My Binder section first.';
    status.classList.add('error');
    return;
  }
  if (!binder.haves.length && !binder.wants.length) {
    status.textContent = 'Your binder is empty — add at least one have or want first.';
    status.classList.add('error');
    return;
  }
  var listing = buildListing();
  var params = new URLSearchParams({
    labels: 'listing',
    title: 'Trade listing: ' + listing.trader,
    body: buildIssueBody(listing)
  });
  window.open(NEW_ISSUE_BASE + '?' + params.toString(), '_blank');
  status.textContent = 'Opened a posting form — confirm it there and your listing will appear on the board.';
}

function copyListingJSON() {
  var status = $('submit-status');
  status.classList.remove('error');
  if (!binder.trader.trim()) {
    status.textContent = 'Enter your name at the top of the My Binder section first.';
    status.classList.add('error');
    return;
  }
  var text = JSON.stringify(buildListing(), null, 2);
  function done() { status.textContent = 'Listing JSON copied to the clipboard.'; }
  function fallback() {
    var ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); }
    catch (e) {
      status.textContent = 'Copy failed — your browser blocked clipboard access.';
      status.classList.add('error');
    }
    document.body.removeChild(ta);
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(fallback);
  } else {
    fallback();
  }
}

/* ---------- community board: read listings ---------- */

var boardListings = [];  // parsed listings: {trader, updated, haves, wants, createdAt}
var allListings = [];  // every parsed listing, before per-trader dedup
var viewMode = 'list';

// Parse a listing out of a listing body. The JSON lives in a ```json code
// block; anything else in the body is ignored. Returns null if the body
// does not contain a valid listing.
function parseListingFromIssue(issue) {
  var body = issue.body || '';
  var m = body.match(/```json\s*([\s\S]*?)\s*```/);
  if (!m) return null;
  var data;
  try { data = JSON.parse(m[1]); } catch (e) { return null; }
  if (!data || typeof data.trader !== 'string' || !data.trader.trim()) return null;
  if (!Array.isArray(data.haves)) data.haves = [];
  if (!Array.isArray(data.wants)) data.wants = [];
  data.createdAt = issue.created_at || '';
  return data;
}

async function loadBoard() {
  var status = $('board-status');
  var board = $('board');
  status.classList.remove('error');
  status.textContent = 'Loading listings…';
  board.innerHTML = '';
  try {
    var res = await fetch(ISSUES_API);
    if (!res.ok) throw new Error('GitHub API returned ' + res.status);
    var issues = await res.json();
    var all = [];
    issues.forEach(function (issue) {
      var listing = parseListingFromIssue(issue);
      if (listing) all.push(listing);
    });
    allListings = all;
    // One listing per trader: keep only the newest, so posting a new
    // listing supersedes the old one.
    var byTrader = {};
    all.forEach(function (l) {
      var key = normName(l.trader);
      var prev = byTrader[key];
      var stamp = l.createdAt || l.updated || '';
      var prevStamp = prev ? (prev.createdAt || prev.updated || '') : '';
      if (!prev || stamp > prevStamp) byTrader[key] = l;
    });
    boardListings = Object.keys(byTrader).map(function (k) { return byTrader[k]; });
    boardListings.sort(function (a, b) {
      return (b.createdAt || b.updated || '').localeCompare(a.createdAt || a.updated || '');
    });
    renderBoard();
    if (!boardListings.length) {
      status.textContent = 'No listings yet — be the first to share your binder above!';
    } else {
      status.textContent = boardListings.length + ' trader' +
        (boardListings.length === 1 ? '' : 's') + ' on the board.';
    }
    noteMergedCards(mergeMyListingsIntoBinder());
  } catch (e) {
    boardListings = [];
    renderBoard();
    status.textContent = 'Could not load listings right now. ' +
      'Wait a bit and press Refresh.';
    status.classList.add('error');
  }
}

/* ---------- merge posted listings back into the binder ---------- */

// Merge posted listings into the local binder, once per listing. The binder
// lives only in this browser, so without this a post from a fresh browser
// would silently drop cards posted from another one: the board shows only
// the newest listing per trader, so a partial post replaces the whole
// listing. Union-merging every posted listing back into the binder makes
// posting cumulative. Removals still work: a listing is merged once, so
// after you remove a card and post the removal, the old listing is not
// merged again and the card stays out. Returns the number of cards added.
function mergeListingsIntoBinder(listings) {
  var merged = loadMergedKeys();
  var added = 0;
  var changed = false;
  listings.forEach(function (l) {
    var key = l.createdAt || ('updated:' + (l.updated || ''));
    if (merged.indexOf(key) !== -1) return;
    l.haves.forEach(function (h) {
      var exists = binder.haves.some(function (b) {
        if (b.scryfall_id && h.scryfall_id) {
          return b.scryfall_id === h.scryfall_id && !!b.foil === !!h.foil;
        }
        return normName(b.name) === normName(h.name);
      });
      if (!exists) {
        binder.haves.push({
          name: h.name,
          set: h.set || '',
          set_name: h.set_name || '',
          collector_number: h.collector_number || '',
          foil: !!h.foil,
          quantity: h.quantity || 1,
          scryfall_id: h.scryfall_id || '',
          image: entryImage(h, 'small')
        });
        added++;
      }
    });
    l.wants.forEach(function (w) {
      // A foil want and a non-foil want of the same card are different
      // entries, as are wants for different printings; a want with no
      // finish or printing recorded matches either side, and fills in the
      // finish and set when the other side has them.
      var match = binder.wants.filter(function (b) {
        return normName(b.name) === normName(w.name) &&
          (b.foil === undefined || w.foil === undefined || b.foil === w.foil) &&
          (!b.scryfall_id || !w.scryfall_id || b.scryfall_id === w.scryfall_id);
      })[0];
      if (!match) {
        var entry = {
          name: w.name,
          quantity: w.quantity || 1,
          scryfall_id: w.scryfall_id || '',
          image: entryImage(w, 'small')
        };
        if (w.foil !== undefined) entry.foil = w.foil;
        if (w.set) {
          entry.set = w.set;
          if (w.set_name) entry.set_name = w.set_name;
          if (w.collector_number) entry.collector_number = w.collector_number;
        }
        binder.wants.push(entry);
        added++;
      } else {
        if (match.foil === undefined && w.foil !== undefined) match.foil = w.foil;
        if (!match.scryfall_id && w.scryfall_id) match.scryfall_id = w.scryfall_id;
        if (!match.image) match.image = entryImage(w, 'small');
        if (!match.set && w.set) {
          match.set = w.set;
          if (w.set_name) match.set_name = w.set_name;
          if (w.collector_number) match.collector_number = w.collector_number;
        }
      }
    });
    merged.push(key);
    changed = true;
  });
  if (changed) {
    saveMergedKeys(merged);
    saveBinder();
    renderBinder();
  }
  return added;
}

function mergeMyListingsIntoBinder() {
  var me = normName(myTraderName());
  if (!me) return 0;
  var mine = allListings.filter(function (l) {
    return normName(l.trader) === me;
  });
  return mergeListingsIntoBinder(mine);
}

function noteMergedCards(added) {
  if (!added) return;
  $('submit-status').textContent = 'Loaded ' + added + ' card' +
    (added === 1 ? '' : 's') +
    ' from your posted listing into your binder — post again to update the board.';
}

/* ---------- board sections: you, others, potential trades ---------- */

// "You" is whoever typed their name in the binder above. The board matches
// that name (case-insensitive) against posted listings.
function myTraderName() { return binder.trader.trim(); }

function myListing() {
  var me = normName(myTraderName());
  if (!me) return null;
  return boardListings.filter(function (l) {
    return normName(l.trader) === me;
  })[0] || null;
}

function otherListings() {
  var me = normName(myTraderName());
  return boardListings.filter(function (l) {
    return normName(l.trader) !== me;
  });
}

function haveItemHTML(h) {
  var img = entryImage(h, 'small');
  var imgTag = img ? '<img class="thumb" src="' + esc(img) + '" alt="">' : '';
  var foil = finishBadgeHTML(h);
  var meta = setMetaHTML(h);
  return '<div class="have-item">' + imgTag +
    '<div class="have-info"><div class="name">' + esc(h.name) + foil + '</div>' +
    (meta ? '<div class="meta">' + meta + '</div>' : '') + '</div>' +
    '<span class="qty">×' + h.quantity + '</span></div>';
}

function havesListHTML(haves) {
  return haves.length
    ? '<div class="haves-list">' + haves.map(haveItemHTML).join('') + '</div>'
    : '<p class="empty-note">No haves listed.</p>';
}

// Wants render like haves: a card image row. Entries saved by the current
// version carry a Scryfall id, so the image URL is built directly. Older
// entries without one get a data-card-name hook; hydrateWantImages fills
// those in from Scryfall after rendering (and drops the image when the
// name is not a real card).
function wantItemHTML(w) {
  var img = entryImage(w, 'small');
  var imgTag;
  if (img) {
    imgTag = '<img class="thumb" src="' + esc(img) + '" alt="">';
  } else if (w.name) {
    imgTag = '<img class="thumb" data-card-name="' + esc(w.name) + '" alt="" hidden>';
  } else {
    imgTag = '';
  }
  var meta = setMetaHTML(w);
  return '<div class="want-item">' + imgTag +
    '<div class="want-info"><div class="name">' + esc(w.name) + finishBadgeHTML(w) + '</div>' +
    (meta ? '<div class="meta">' + meta + '</div>' : '') + '</div>' +
    '<span class="qty">×' + w.quantity + '</span></div>';
}

function wantsListHTML(wants) {
  return wants.length
    ? '<div class="wants-list">' + wants.map(wantItemHTML).join('') + '</div>'
    : '<p class="empty-note">No wants listed.</p>';
}

var wantImageCache = {};  // normalized card name -> small image url, or false

async function hydrateWantImages() {
  if (!document.querySelectorAll) return;
  var imgs = document.querySelectorAll('img[data-card-name]');
  if (!imgs.length) return;
  var names = {};
  imgs.forEach(function (img) {
    var raw = img.getAttribute('data-card-name') || '';
    var key = normName(raw);
    if (!(key in wantImageCache) && !(key in names)) names[key] = raw;
  });
  await Promise.all(Object.keys(names).map(async function (key) {
    try {
      var res = await fetch('https://api.scryfall.com/cards/named?exact=' +
        encodeURIComponent(names[key]));
      if (!res.ok) { wantImageCache[key] = false; return; }
      var card = await res.json();
      wantImageCache[key] = getImage(card, 'small') || false;
    } catch (e) {
      wantImageCache[key] = false;
    }
  }));
  imgs.forEach(function (img) {
    var key = normName(img.getAttribute('data-card-name') || '');
    var url = wantImageCache[key];
    if (url) {
      img.src = url;
      img.hidden = false;
      img.removeAttribute('data-card-name');
    } else {
      img.remove();
    }
  });
}

function traderCardHTML(l, inner) {
  return '<div class="trader-card"><h3>' + esc(l.trader) + '</h3>' +
    '<div class="trader-meta">Updated ' + esc(l.updated || 'unknown') + '</div>' +
    inner + '</div>';
}

// What you have: your posted listing if there is one, otherwise your
// in-progress binder in this browser (marked as not posted yet).
function myHavesHTML() {
  var me = myListing();
  if (me) return havesListHTML(me.haves);
  if (binder.haves.length) {
    return '<p class="hint">In this browser only — post your binder above to share it.</p>' +
      havesListHTML(binder.haves);
  }
  return '<p class="empty-note">Nothing yet — add cards to your binder above.</p>';
}

function myWantsHTML() {
  var me = myListing();
  if (me) return wantsListHTML(me.wants);
  if (binder.wants.length) {
    return '<p class="hint">In this browser only — post your binder above to share them.</p>' +
      wantsListHTML(binder.wants);
  }
  return '<p class="empty-note">Nothing yet — add cards to your binder above.</p>';
}

// Potential trades: cards you have that someone else wants, and cards you
// want that someone else has. Matched on card name. Uses your posted
// listing when there is one, otherwise your binder in this browser.
function potentialTradesHTML() {
  var me = myListing();
  var source = null;
  var sourceNote = '';
  // The binder is the working copy of what you have and want: it includes
  // cards merged back from your posted listings, so it is the fullest
  // picture. Only fall back to the posted listing when the binder here is
  // empty.
  if (binder.haves.length || binder.wants.length) {
    source = { haves: binder.haves, wants: binder.wants };
  } else if (me) {
    source = { haves: me.haves, wants: me.wants };
    sourceNote = '<p class="hint">Based on your posted listing — your binder in this browser is empty.</p>';
  } else {
    return '<p class="empty-note">Add your name and some cards to your binder above to see trades that match what you have and want.</p>';
  }

  var myHavesByName = {};
  source.haves.forEach(function (h) { myHavesByName[normName(h.name)] = h; });
  var myWantsByName = {};
  source.wants.forEach(function (w) { myWantsByName[normName(w.name)] = w; });

  var rows = [];
  otherListings().forEach(function (l) {
    l.wants.forEach(function (w) {
      var mine = myHavesByName[normName(w.name)];
      if (mine) {
        rows.push({ dir: 'have', card: mine, myQty: mine.quantity, theirQty: w.quantity, trader: l.trader, theirWant: w });
      }
    });
    l.haves.forEach(function (h) {
      var want = myWantsByName[normName(h.name)];
      if (want) {
        rows.push({ dir: 'want', card: h, myQty: want.quantity, theirQty: h.quantity, trader: l.trader, myWant: want });
      }
    });
  });

  if (!rows.length) {
    return sourceNote + '<p class="empty-note">No matches yet — when someone wants a card you have, or has a card you want, it will show up here.</p>';
  }
  return sourceNote + '<div class="match-list">' + rows.map(function (r) {
    var cardLabel = esc(r.card.name) + setSuffix(r.card) + finishBadgeHTML(r.card);
    if (r.dir === 'have') {
      return '<div class="match-row"><span class="match-side">You have <strong>×' + r.myQty + '</strong> ' + cardLabel + '</span>' +
        '<span class="match-arrow">→</span>' +
        '<span class="match-side"><span class="match-trader">' + esc(r.trader) + '</span> wants <strong>×' + r.theirQty + '</strong>' + setSuffix(r.theirWant) + finishBadgeHTML(r.theirWant) + '</span></div>';
    }
    return '<div class="match-row"><span class="match-side">You want <strong>×' + r.myQty + '</strong> ' + esc(r.card.name) + setSuffix(r.myWant) + finishBadgeHTML(r.myWant) + '</span>' +
      '<span class="match-arrow">→</span>' +
      '<span class="match-side"><span class="match-trader">' + esc(r.trader) + '</span> has <strong>×' + r.theirQty + '</strong> ' + cardLabel + '</span></div>';
  }).join('') + '</div>';
}

function othersWantsHTML() {
  var others = otherListings().filter(function (l) { return l.wants.length; });
  if (!others.length) return '<p class="empty-note">Nobody else is looking for anything right now.</p>';
  return others.map(function (l) {
    return traderCardHTML(l, '<h4>Looking for</h4>' + wantsListHTML(l.wants));
  }).join('');
}

function othersHavesHTML() {
  var others = otherListings().filter(function (l) { return l.haves.length; });
  if (!others.length) return '<p class="empty-note">Nobody else has anything listed right now.</p>';
  return others.map(function (l) {
    return traderCardHTML(l, '<h4>Has</h4>' + havesListHTML(l.haves));
  }).join('');
}

function renderBoard() {
  var board = $('board');
  var query = $('find-card').value.trim().toLowerCase();

  if (query) {
    // Card search: show every trader who has (or wants) the card.
    var rows = [];
    boardListings.forEach(function (l) {
      var has = l.haves.filter(function (h) {
        return normName(h.name).indexOf(query) !== -1;
      });
      var wants = l.wants.filter(function (w) {
        return normName(w.name).indexOf(query) !== -1;
      });
      if (has.length || wants.length) {
        rows.push('<div class="trader-card search-result"><h3>' + esc(l.trader) + '</h3>' +
          (has.length ? '<h4>Has</h4><div class="haves-list">' +
            has.map(haveItemHTML).join('') + '</div>' : '') +
          (wants.length ? '<h4>Wants</h4>' + wantsListHTML(wants) : '') + '</div>');
      }
    });
    board.innerHTML = rows.length
      ? rows.join('')
      : '<p class="empty-note">Nobody on the board has or wants a card matching "' + esc($('find-card').value.trim()) + '".</p>';
    hydrateWantImages();
    return;
  }

  board.innerHTML =
    '<section class="board-subsection"><h3>Potential trades for you</h3>' + potentialTradesHTML() + '</section>' +
    '<section class="board-subsection"><h3>What you have</h3>' + myHavesHTML() + '</section>' +
    '<section class="board-subsection"><h3>What you want</h3>' + myWantsHTML() + '</section>' +
    '<section class="board-subsection"><h3>What others are looking for</h3>' + othersWantsHTML() + '</section>' +
    '<section class="board-subsection"><h3>What others have</h3>' + othersHavesHTML() + '</section>';
  hydrateWantImages();
}

function setView(mode) {
  viewMode = mode;
  $('board').className = 'board board-' + mode;
  $('view-list-btn').classList.toggle('active', mode === 'list');
  $('view-grid-btn').classList.toggle('active', mode === 'grid');
}

/* ---------- wire up ---------- */

$('card-name').addEventListener('input', fetchSuggestions);
$('autocomplete-list').addEventListener('click', function (e) {
  var item = e.target.closest('.autocomplete-item');
  if (item) selectCard(item.getAttribute('data-name'));
});
$('card-name').addEventListener('keydown', function (e) {
  if (e.key === 'Escape') hideAutocomplete();
});
document.addEventListener('click', function (e) {
  if (!e.target.closest('.autocomplete-wrap')) hideAutocomplete();
});
$('printing-select').addEventListener('change', updatePrintingSelection);
$('entry-type').addEventListener('change', updateFormVisibility);
$('add-card-btn').addEventListener('click', addToBinder);
$('trader-name').addEventListener('input', function () {
  binder.trader = $('trader-name').value;
  saveBinder();
  noteMergedCards(mergeMyListingsIntoBinder());
  renderBoard();
});
$('binder-haves').addEventListener('click', onBinderClick);
$('binder-wants').addEventListener('click', onBinderClick);
$('submit-binder-btn').addEventListener('click', submitBinder);
$('copy-json-btn').addEventListener('click', copyListingJSON);
$('view-list-btn').addEventListener('click', function () { setView('list'); });
$('view-grid-btn').addEventListener('click', function () { setView('grid'); });
$('refresh-board-btn').addEventListener('click', loadBoard);
$('find-card').addEventListener('input', renderBoard);

/* ---------- init ---------- */
updateFormVisibility();
renderBinder();
loadBoard();
