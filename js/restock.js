// ════════════════════════════════════════════
//  RESTOCK QUEUE  —  js/restock.js  (extracted from notes.js)
//  All rq* logic: priority queue, assignees, inline timers, Square auto-match,
//  size pickers, session log, production report. Loaded AFTER notes.js.
//  Order + assignees stored in /api/restock-meta; Urgent flags in /api/restock-urgent.
// ════════════════════════════════════════════

var _rqMeta       = { order: [], assignees: {} };
var _rqMetaLoaded = false;
var _rqSizes       = {};    // { [pid]: { [variantId]: qty } } — cross-device size/qty selections, via /api/restock-sizes
var _rqSizesLoaded = false;
var _rqNotes       = {};    // { [pid]: noteText } — free-text notes per item, via /api/restock-notes
var _rqNotesLoaded = false;
var _rqUrgent      = {};    // { [pid]: true } — items flagged Urgent (red bar), via /api/restock-urgent
var _rqNotesSaveDebounce = null;
var _rqNotesPending = {};    // { [pid]: text|null } queued for the debounced per-item notes PATCH
var _rqLastLoadTs = 0;       // when the shared stores were last fetched — drives the staleness re-fetch
var _rqLoadingAll = false;   // in-flight guard so re-entrant renders don't fire duplicate load batches
var _rqPrefetch   = null;    // { meta, sizes, notes, matches } from /api/restock-all — consumed by the individual loaders in place of their own fetch
var _rqTimers     = {};   // { [notionPageId]: { startTime, employee, sessionNotionPageId, itemText, items, notes, pausedAt, pausedMs, tickInterval } }
var _rqSetups     = {};   // { [notionPageId]: { selectedItems, query, debounceTimer, startTimeMs, _lastResults } }
var _rqCastTimers = {};   // { [notionPageId]: { startTime, pausedAt, pausedMs, tickInterval } } — separate melt/pour timer for cast listings, device-local only
var _rqSessions   = [];   // completed sessions (in-memory + loaded from Notion)
var _rqSessionsLoaded = false;
// Session edit/push/add-item state is scoped per "store" so the Session Log
// ('log', backed by _rqSessions) and the Production Report ('report', backed
// by _rqReportSessions) can each be mid-edit independently and reuse the same
// editing functions below.
var _rqEditingSession = { log: null, report: null };
var _rqPushingSession = { log: null, report: null };
var _rqEditAdds       = { log: {}, report: {} };  // [store][sessionIdx] => { query, debounceTimer, _lastResults, variantPicker }

function _rqStoreList(store) { return store === 'report' ? _rqReportSessions : _rqSessions; }
function _rqStoreRender(store) { if (store === 'report') { _rqRenderReportBody(_rqReportSessions); } else { rqRenderSessions(); } }
var _rqAutoMatches   = {};  // { [notionPageId]: item-object | '_loading_' | '_none_' }
var _rqMatchEdits    = {};  // { [notionPageId]: { query, _lastResults, debounceTimer } }
var _rqExpanded      = {};  // { [notionPageId]: true } — bar tapped open to show detail
var _rqEditMode      = {};  // { [notionPageId]: true } — expanded bar is in edit mode
// header ✎ Edit toggle (mobile only) — when on, tapping a bar opens straight into edit
// instead of the non-interactive read-only summary. Persisted in localStorage
// (shared, same-origin) so the phone Queue tab's gear button can flip it from
// outside the iframe and have it stick across that iframe's reloads.
var _rqMobileEditMode = (function() {
  try { return localStorage.getItem('sts-rq-edit-mode') === '1'; } catch (e) { return false; }
})();
var _rqAmLoaded      = false;
var _rqAddPendingMatch = null;  // Square item selected in add panel before save
var _rqAddDebounce   = null;
var _rqAddLastResults = [];
var _rqInvCounts      = {};  // { [variantId]: qty } — Square on-hand counts, fetched once per variant per page session
var _rqInvIdsQueued   = {};  // { [variantId]: true } — ids already requested (or in-flight), so we never re-request the same id twice
var _rqInvIdsDone     = {};  // { [variantId]: true } — ids whose batch has resolved (success or failure), safe to render a final badge for
var _rqInvFetchTimer  = null;

// ── Live Square inventory counts (reference only, shown on expanded bars) ───
// Fetched once per variant per page session — not polled — since the restock
// queue is a short-lived working view and Production Sessions/Inventory Push
// are the actual source of truth for stock changes during the day. Auto-match
// resolves items on a staggered delay (see restockQueueRender), so this is
// debounced and re-run as each item's match comes in, rather than firing once
// immediately and missing every item that hadn't matched yet.

// Collects every real Square variation id referenced by the currently
// matched queue items (skips local items, custom items, and items that
// haven't matched/finished matching yet).
function _rqCollectInvVariantIds() {
  var ids = [];
  _rqSortedItems().forEach(function(item) {
    var pid = item.notionPageId;
    var match = pid ? _rqAutoMatches[pid] : null;
    if (!match || typeof match !== 'object' || match.isCustom) return;
    if (match.isParent) {
      (match.variants || []).forEach(function(v) {
        if (v.id && ids.indexOf(v.id) === -1) ids.push(v.id);
      });
    } else if (match.id && match.id.indexOf('local-') !== 0 && match.id.indexOf('custom-') !== 0) {
      if (ids.indexOf(match.id) === -1) ids.push(match.id);
    }
  });
  // Also collect variants from the add-panel's pending selection so stock
  // counts are fetched and shown in the sizes table before the item is saved.
  var pending = _rqAddPendingMatch;
  if (pending && !pending.isCustom) {
    if (pending.isParent) {
      (pending.variants || []).forEach(function(v) {
        if (v.id && ids.indexOf(v.id) === -1) ids.push(v.id);
      });
    } else if (pending.id && pending.id.indexOf('local-') !== 0 && pending.id.indexOf('custom-') !== 0) {
      if (ids.indexOf(pending.id) === -1) ids.push(pending.id);
    }
  }
  return ids;
}

function _rqFetchInvCounts() {
  clearTimeout(_rqInvFetchTimer);
  _rqInvFetchTimer = setTimeout(_rqFetchInvCountsNow, 250);
}

function _rqFetchInvCountsNow() {
  var ids = _rqCollectInvVariantIds().filter(function(id) { return !_rqInvIdsQueued[id]; });
  if (!ids.length) return;
  ids.forEach(function(id) { _rqInvIdsQueued[id] = true; }); // mark immediately so a slow response can't trigger a duplicate request
  _rqSqCall('/inventory/counts/batch-retrieve', {
    method: 'POST',
    body: { catalog_object_ids: ids, location_ids: [INV_LOCATION_ID] },
  }).then(function(data) {
    (data.counts || []).forEach(function(c) {
      _rqInvCounts[c.catalog_object_id] = parseInt(c.quantity, 10) || 0;
    });
    ids.forEach(function(id) { _rqInvIdsDone[id] = true; });
    restockQueueRender();
    _rqRefreshAddPanel();
  }).catch(function() {
    // Mark these ids done anyway — badges render as "unset" rather than
    // retrying indefinitely on a flaky connection.
    ids.forEach(function(id) { _rqInvIdsDone[id] = true; });
  });
}

// Re-renders the add-panel sizes box after inventory counts arrive, so the
// "Current Stock" row populates without the user having to re-select the item.
function _rqRefreshAddPanel() {
  var item = _rqAddPendingMatch;
  if (!item || !item.isParent) return;
  var sizesBox = document.getElementById('rq-add-sizes');
  if (!sizesBox || sizesBox.style.display === 'none') return;
  var styleFilter = _rqApplyStyleFilter('add', item.variants);
  var filteredVariants = styleFilter.variants;
  var qtyByVariantId = {};
  var stoneByVariantId = {};
  (item.selectedVariants || []).forEach(function(v) {
    qtyByVariantId[v.id] = v.qty || '';
    if (v.stoneIdx !== undefined && v.stoneIdx !== null) stoneByVariantId[v.id] = v.stoneIdx;
  });
  var stoneList = _rqStoneOptionsFor(item);
  sizesBox.innerHTML = styleFilter.filterTabsHtml + _rqVariantFlatHtml('add', filteredVariants, qtyByVariantId, 'rqAddSetVariantQty', stoneList, stoneByVariantId, 'rqAddSetVariantStone');
}

// Renders a small count badge for one variant id, reusing the Inventory
// tab's existing .inv-badge styling/thresholds (see js/inventory.js) so the
// two surfaces read consistently. Returns '' while this id's fetch is still
// in flight (better to show nothing briefly than a wrong number).
function _rqInvBadgeHtml(variantId) {
  if (!variantId || variantId.indexOf('local-') === 0 || variantId.indexOf('custom-') === 0) {
    return '<span class="inv-badge unset">N/A</span>';
  }
  if (!_rqInvIdsDone[variantId]) return '';
  var qty = _rqInvCounts[variantId];
  var cls = (qty === undefined) ? 'unset' : qty === 0 ? 'no-stock' : qty <= 2 ? 'low-stock' : 'in-stock';
  var label = (qty === undefined) ? 'not tracked' : qty === 0 ? 'out of stock' : qty + ' in stock';
  return '<span class="inv-badge ' + cls + '">' + label + '</span>';
}

// Number-only stock badge (full text moves to a hover title) for the
// grouped variant table — with 15-20+ size columns per metal, "not
// tracked"/"out of stock" badges were by far the widest thing in each
// column and the main reason the table needed horizontal scrolling.
function _rqInvBadgeCompactHtml(variantId) {
  if (!variantId || variantId.indexOf('local-') === 0 || variantId.indexOf('custom-') === 0) {
    return '<span class="inv-badge inv-badge-compact unset" title="Not tracked in Square">—</span>';
  }
  if (!_rqInvIdsDone[variantId]) return '';
  var qty = _rqInvCounts[variantId];
  var cls = (qty === undefined) ? 'unset' : qty === 0 ? 'no-stock' : qty <= 2 ? 'low-stock' : 'in-stock';
  var label = (qty === undefined) ? 'not tracked' : qty === 0 ? 'out of stock' : qty + ' in stock';
  var text = (qty === undefined) ? '—' : String(qty);
  return '<span class="inv-badge inv-badge-compact ' + cls + '" title="' + label + '">' + text + '</span>';
}

// Parses the "Sizes 5 (2), 5.5 (1), 6.5 (3)" suffix produced by the
// Inventory Restock size picker (notes.js restockConfirmSizes), so the
// Restock Queue's auto-match can pre-select the same sizes/quantities
// instead of making the user re-pick them from scratch.
function _rqParseSizesFromText(text) {
  var m = /[–-]\s*Sizes?\s+(.+)$/i.exec(text || '');
  if (!m) return null;
  var parts = m[1].split(',').map(function(s) { return s.trim(); }).filter(Boolean);
  if (!parts.length) return null;
  return parts.map(function(p) {
    var pm = /^(.+?)\s*\((\d+)\)$/.exec(p);
    return pm ? { name: pm[1].trim(), qty: parseInt(pm[2], 10) } : { name: p, qty: null };
  });
}

// Renders a selected-variant for display, appending its quantity when known.
function _rqVariantLabel(v) {
  var name = v.name || '';
  return v.qty ? (name + ' (' + v.qty + ')') : name;
}

// Pre-selects the variants (with quantities) that the Inventory Restock size
// picker already recorded in the note text, instead of leaving the Queue's
// variant picker empty and making the user re-pick sizes that were already chosen.
function _rqMatchSizesToVariants(variants, rawText) {
  var sizes = _rqParseSizesFromText(rawText);
  if (!sizes || !sizes.length || !variants || !variants.length) return [];
  var out = [];
  variants.forEach(function(v) {
    var hit = sizes.filter(function(s) { return s.name.toLowerCase() === (v.name || '').toLowerCase().trim(); })[0];
    if (hit) out.push(Object.assign({}, v, { qty: hit.qty }));
  });
  return out;
}

// ── Variant token classification (metal / size / other) ──────────────────────
// Used to build style-filter tabs and to spot combined-metal options below.
function _rqClassifyToken(tok) {
  var t = (tok || '').trim();
  // "Silver & Gold Fill" (a combined-metal option, e.g. on Chevron Stacker's
  // Double style) needs to match too — as does the "GF" abbreviation Square
  // items use in combo variants like "Silver & GF" (e.g. Double Hoop Faux
  // Nose Ring), which used to fall through to 'other' and get silently
  // dropped from every metal-grouped view since it had no group to join.
  if (/^(silver|gold[\s-]?fill|gf|gold|rose[\s-]?gold|brass|bronze|sterling|copper)(\s*&\s*(silver|gold[\s-]?fill|gf|gold|rose[\s-]?gold))?$/i.test(t)) return 'metal';
  if (/^(xs|sm|small|med|medium|lg|large|xl|xxl)$/i.test(t)) return 'size';
  // Ring sizes — plain numbers (incl. half sizes) or "Size 7" / "Sz 7.5".
  if (/^(size|sz)?\s*\d+(\.\d+)?$/i.test(t)) return 'size';
  return 'other';
}

// Detects a leading "Style" token on variant names shaped like
// "{Style}, {Metal}, Size {N}" — e.g. Chevron Stacker's "Regular, Silver,
// Size 11" vs "Double, Silver, Size 11". The first token counts as a style
// only when it's neither a metal nor a size itself, and the remaining
// tokens do resolve to a metal and a size — so plain "Metal, Size" items
// (no style prefix) correctly return null.
function _rqStyleTokenFor(name) {
  var tokens = (name || '').split(/[\/\-,]+/).map(function(s) { return s.trim(); }).filter(Boolean);
  if (tokens.length < 3) return null;
  if (_rqClassifyToken(tokens[0]) !== 'other') return null;
  var rest = tokens.slice(1);
  var hasMetal = rest.some(function(t) { return _rqClassifyToken(t) === 'metal'; });
  var hasSize  = rest.some(function(t) { return _rqClassifyToken(t) === 'size'; });
  return (hasMetal && hasSize) ? tokens[0] : null;
}

// Distinct Style values across a parent item's variants, first-seen order —
// null unless there are 2+ (a single style isn't worth a filter bar).
function _rqStylesFor(variants) {
  var styles = [];
  (variants || []).forEach(function(v) {
    var s = _rqStyleTokenFor(v.name);
    if (s && styles.indexOf(s) === -1) styles.push(s);
  });
  return styles.length >= 2 ? styles : null;
}

// Which Style tab is active per queue row — a view-only filter (not saved
// data: every Style+Metal+Size combo is still its own real Square variant
// id, so quantities entered under a hidden style stay set, just out of
// view, exactly like switching browser tabs). Resets on reload; that's fine
// since it's just decluttering the list, not a choice that needs to stick.
var _rqStyleFilter = {};

function rqSetStyleFilter(pid, style) {
  _rqStyleFilter[pid] = style || '';
  // The add-item panel isn't a queue row (no rq-match-row-* element yet —
  // the item hasn't been saved as a note), so it needs its own refresh path.
  if (pid === 'add') { _rqRefreshAddPanel(); return; }
  _rqUpdateMatchRow(pid);
}

function _rqStyleFilterTabsHtml(pid, styles, current) {
  var safePid = pid.replace(/[^a-zA-Z0-9_-]/g, '');
  var tabs = [''].concat(styles); // '' = "All"
  return '<div class="rq-style-filter">'
    + tabs.map(function(s) {
        var active = (current || '') === s ? ' rq-style-tab-active' : '';
        var safeStyle = s.replace(/'/g, '');
        return '<button type="button" class="rq-style-tab' + active + '" onclick="rqSetStyleFilter(\'' + safePid + '\',\'' + safeStyle + '\')">' + _rqEsc(s || 'All') + '</button>';
      }).join('')
    + '</div>';
}

// Narrows a parent item's variants down to the active Style tab (or leaves
// them alone under "All" / when the item has no Style prefix at all).
function _rqApplyStyleFilter(pid, variants) {
  var styles = _rqStylesFor(variants);
  if (!styles) return { variants: variants, filterTabsHtml: '' };
  var current = _rqStyleFilter[pid] || '';
  var filtered = current ? variants.filter(function(v) { return _rqStyleTokenFor(v.name) === current; }) : variants;
  return { variants: filtered, filterTabsHtml: _rqStyleFilterTabsHtml(pid, styles, current) };
}

function _rqEsc(s) {
  return (s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}


// Groups variants by metal (parsed the same way as style tokens) so items
// with 2+ metals (e.g. Stacker: Silver + Gold Fill) render as a labeled
// section per metal instead of one flat wall of "Size N, Metal" chips.
// Returns null when no variant has a recognizable metal token, so the
// caller falls back to a single ungrouped list.
// When a parent item's stocked quantities are all on one metal (e.g. only
// Silver has qty > 0 while Gold Fill and Silver & Gold Fill are untouched),
// the restock listing name should call that out — "Silver Stacker (Double
// Chevron)" instead of the bare item name — so the shop knows at a glance
// which version to pull/make. Returns null when metals are mixed (2+ have
// qty) or the item only has one metal to begin with (nothing to disambiguate).
function _rqSingleSelectedMetal(match) {
  var grouping = _rqGroupVariantsByMetal(match.variants || []);
  if (!grouping || grouping.metals.length < 2) return null;
  var selectedIds = {};
  (match.selectedVariants || []).forEach(function(v) { if (v.qty > 0) selectedIds[v.id] = true; });
  if (!Object.keys(selectedIds).length) return null;
  var selectedMetals = [];
  grouping.rows.forEach(function(r) {
    if (selectedIds[r.variant.id] && r.metal && selectedMetals.indexOf(r.metal) === -1) {
      selectedMetals.push(r.metal);
    }
  });
  return selectedMetals.length === 1 ? selectedMetals[0] : null;
}

// Normalizes a raw metal token (as it appears in Square variant names, e.g.
// "gf", "gold fill", "rose gold") into the display form used in listing names.
function _rqMetalDisplay(metal) {
  var t = (metal || '').trim();
  if (/^gf$/i.test(t)) return 'Gold Fill';
  if (/^gold[\s-]?fill$/i.test(t)) return 'Gold Fill';
  if (/^rose[\s-]?gold$/i.test(t)) return 'Rose Gold';
  return t.replace(/\w\S*/g, function(w) { return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(); });
}

function _rqGroupVariantsByMetal(variants) {
  var rows = variants.map(function(v) {
    var tokens = (v.name || '').split(/[\/\-,]+/).map(function(s) { return s.trim(); }).filter(Boolean);
    var metal = null, rest = [];
    tokens.forEach(function(tok) {
      var cls = _rqClassifyToken(tok);
      if (cls === 'metal' && !metal) metal = tok;
      else rest.push(tok);
    });
    return { variant: v, metal: metal, label: rest.join(' ') || (v.name || '') };
  });
  var metals = [];
  rows.forEach(function(r) { if (r.metal && metals.indexOf(r.metal) === -1) metals.push(r.metal); });
  if (!metals.length) return null;
  return { rows: rows, metals: metals };
}

function _rqVariantChipHtml(pid, v, label, qty, onchangeFn, stoneList, stoneByVariantId, stoneOnchangeFn) {
  var safeVId = (v.id || '').replace(/'/g, '').replace(/\\/g, '\\\\');
  // Stone choice only makes sense once a size has been given a
  // quantity — otherwise there's nothing for the stone to attach to,
  // and the selection would just get dropped on the next render.
  var stoneHtml = '';
  if (stoneList && stoneList.length && qty) {
    var curIdx = stoneByVariantId[v.id];
    var opts = '<option value="">Stone…</option>' + stoneList.map(function(s) {
      var sel = (curIdx === s.idx) ? ' selected' : '';
      return '<option value="' + s.idx + '"' + sel + '>' + (s.name || '').replace(/</g, '&lt;') + '</option>';
    }).join('');
    stoneHtml = '<select class="rq-variant-stone-select" onchange="' + stoneOnchangeFn + '(\'' + pid + '\',\'' + safeVId + '\',this.value)">' + opts + '</select>';
  }
  return '<div class="rq-variant-chip' + (qty ? ' rq-variant-chip-on' : '') + '">'
    + '<div class="rq-variant-chip-row">'
    + '<span>' + (label || '').replace(/</g, '&lt;') + '</span>'
    + '<input type="number" class="rq-variant-qty-inline" min="0" max="99" placeholder="0" value="' + (qty || '') + '"'
    + ' onchange="' + onchangeFn + '(\'' + pid + '\',\'' + safeVId + '\',this.value)">'
    + '</div>'
    + stoneHtml
    + _rqInvBadgeHtml(v.id)
    + '</div>';
}

function _rqVariantFlatHtml(pid, variants, qtyByVariantId, onchangeFn, stoneList, stoneByVariantId, stoneOnchangeFn, listLayout) {
  onchangeFn = onchangeFn || 'rqSetInlineVariantQty';
  stoneOnchangeFn = stoneOnchangeFn || 'rqSetVariantStone';
  stoneByVariantId = stoneByVariantId || {};
  var wrapCls = listLayout ? 'rq-variant-list' : 'rq-variant-grid';
  var grouped = _rqBuildMetalGroups(pid, variants, qtyByVariantId, onchangeFn, stoneList, stoneByVariantId, stoneOnchangeFn, wrapCls);
  if (grouped) return grouped;
  return '<div class="' + wrapCls + '">'
    + variants.map(function(v) {
        var qty = qtyByVariantId[v.id] || '';
        return _rqVariantChipHtml(pid, v, v.name, qty, onchangeFn, stoneList, stoneByVariantId, stoneOnchangeFn);
      }).join('')
    + '</div>';
}

function _rqBuildMetalGroups(pid, variants, qtyByVariantId, onchangeFn, stoneList, stoneByVariantId, stoneOnchangeFn, wrapCls) {
  var grouping = _rqGroupVariantsByMetal(variants);
  if (!grouping) return null;
  return '<div class="rq-variant-group-stack">'
    + grouping.metals.map(function(metal) {
        var rows = grouping.rows.filter(function(r) { return r.metal === metal; });
        return '<div class="rq-variant-group">'
          + '<div class="rq-variant-group-label">' + _rqEsc(metal) + '</div>'
          + '<div class="' + wrapCls + '">'
          + rows.map(function(r) {
              var qty = qtyByVariantId[r.variant.id] || '';
              return _rqVariantChipHtml(pid, r.variant, r.label, qty, onchangeFn, stoneList, stoneByVariantId, stoneOnchangeFn);
            }).join('')
          + '</div></div>';
      }).join('')
    + '</div>';
}


// Persists a quantity directly into the saved match (no transient picker
// state) — used by the flat chip grid (grouped by metal or not), wherever
// _rqMatchRowInner renders them inside the bar's expanded edit panel.
function rqSetInlineVariantQty(pid, variantId, value) {
  // While a timer is running, the bar's _rqAutoMatches entry has been
  // flattened into a display-only placeholder (see rqStartTimerConfirm) —
  // the live, editable data lives on _rqTimers[pid].richMatch instead.
  var timer = _rqTimers[pid];
  var usingRichMatch = !!(timer && timer.richMatch);
  var match = usingRichMatch ? timer.richMatch : _rqAutoMatches[pid];
  if (!match || typeof match !== 'object' || !match.isParent) return;
  var qty = parseInt(value, 10) || 0;
  var byId = {};
  (match.selectedVariants || []).forEach(function(v) { byId[v.id] = v; });
  var variant = (match.variants || []).filter(function(v) { return v.id === variantId; })[0];
  if (!variant) return;
  if (qty > 0) {
    var prevStone = byId[variantId] && byId[variantId].stoneIdx;
    byId[variantId] = Object.assign({}, variant, { qty: qty }, prevStone !== undefined ? { stoneIdx: prevStone } : {});
  } else delete byId[variantId];
  var selectedVariants = (match.variants || [])
    .filter(function(v) { return byId[v.id]; })
    .map(function(v) { return byId[v.id]; });
  if (usingRichMatch) {
    timer.richMatch = Object.assign({}, match, { selectedVariants: selectedVariants });
    _rqPersistTimer(pid);
    _rqUpdateChainLine(pid);
  } else {
    _rqAutoMatches[pid] = Object.assign({}, match, { selectedVariants: selectedVariants });
    _rqAmSave();
  }
  _rqSaveSizesFor(pid, selectedVariants);
}

// Records which stone (from the item's "Stone" modifier list, e.g. Double
// Chevron (Stone Set)) was chosen for one already-quantified size. Only
// meaningful once that size has a qty > 0 — see _rqVariantFlatHtml.
function rqSetVariantStone(pid, variantId, stoneIdxStr) {
  var timer = _rqTimers[pid];
  var usingRichMatch = !!(timer && timer.richMatch);
  var match = usingRichMatch ? timer.richMatch : _rqAutoMatches[pid];
  if (!match || typeof match !== 'object' || !match.isParent) return;
  var stoneIdx = stoneIdxStr === '' ? undefined : parseInt(stoneIdxStr, 10);
  var selectedVariants = (match.selectedVariants || []).map(function(v) {
    if (v.id !== variantId) return v;
    var next = Object.assign({}, v);
    if (stoneIdx === undefined) delete next.stoneIdx; else next.stoneIdx = stoneIdx;
    return next;
  });
  if (usingRichMatch) {
    timer.richMatch = Object.assign({}, match, { selectedVariants: selectedVariants });
    _rqPersistTimer(pid);
  } else {
    _rqAutoMatches[pid] = Object.assign({}, match, { selectedVariants: selectedVariants });
    _rqAmSave();
  }
  _rqSaveSizesFor(pid, selectedVariants);
}

// Local items not in Square catalog
var _RQ_LOCAL_ITEMS = [
  { id: 'local-chevron-single-silver-sm-l', name: 'Chevron Ear Cuff – Single Silver (Sm) – Left',  category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-single-silver-sm-r', name: 'Chevron Ear Cuff – Single Silver (Sm) – Right', category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-single-silver-lg-l', name: 'Chevron Ear Cuff – Single Silver (Lg) – Left',  category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-single-silver-lg-r', name: 'Chevron Ear Cuff – Single Silver (Lg) – Right', category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-single-gf-sm-l',     name: 'Chevron Ear Cuff – Single GF (Sm) – Left',      category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-single-gf-sm-r',     name: 'Chevron Ear Cuff – Single GF (Sm) – Right',     category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-single-gf-lg-l',     name: 'Chevron Ear Cuff – Single GF (Lg) – Left',      category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-single-gf-lg-r',     name: 'Chevron Ear Cuff – Single GF (Lg) – Right',     category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-double-silver-sm-l', name: 'Chevron Ear Cuff – Double Silver (Sm) – Left',  category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-double-silver-sm-r', name: 'Chevron Ear Cuff – Double Silver (Sm) – Right', category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-double-silver-lg-l', name: 'Chevron Ear Cuff – Double Silver (Lg) – Left',  category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-double-silver-lg-r', name: 'Chevron Ear Cuff – Double Silver (Lg) – Right', category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-double-gf-sm-l',     name: 'Chevron Ear Cuff – Double GF (Sm) – Left',      category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-double-gf-sm-r',     name: 'Chevron Ear Cuff – Double GF (Sm) – Right',     category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-double-gf-lg-l',     name: 'Chevron Ear Cuff – Double GF (Lg) – Left',      category: 'Ear Cuffs', isParent: false, sku: '' },
  { id: 'local-chevron-double-gf-lg-r',     name: 'Chevron Ear Cuff – Double GF (Lg) – Right',     category: 'Ear Cuffs', isParent: false, sku: '' },
];

// ── Meta persistence ──────────────────────────────────────────────────────────

function _rqApplyMeta(d) {
  d = d || {};
  _rqMeta = { order: d.order || [], assignees: d.assignees || {} };
  _rqMetaLoaded = true;
  _rqRestoreTimers();
  if (!_rqSessionsLoaded) rqLoadSessions();
}
function _rqLoadMeta(cb) {
  if (_rqPrefetch) { _rqApplyMeta(_rqPrefetch.meta); if (cb) cb(); return; }
  fetch('/api/restock-meta')
    .then(function(r) { return r.json(); })
    .then(function(d) { _rqApplyMeta(d); if (cb) cb(); })
    .catch(function() { _rqMetaLoaded = true; if (cb) cb(); });
}

function _rqSaveMeta() {
  fetch('/api/restock-meta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(_rqMeta),
  }).catch(function() { toast('Failed to save queue state', '⚠'); });
}

// ── Sizes persistence (cross-device variant qty selections) ─────────────────

function _rqApplySizes(d) {
  _rqSizes = (d && typeof d === 'object' && !d.error) ? d : {};
  _rqSizesLoaded = true;
  _rqReconcileSizes();
}
function _rqLoadSizes(cb) {
  if (_rqPrefetch) { _rqApplySizes(_rqPrefetch.sizes); if (cb) cb(); return; }
  fetch('/api/restock-sizes')
    .then(function(r) { return r.json(); })
    .then(function(d) { _rqApplySizes(d); if (cb) cb(); })
    .catch(function() { _rqSizesLoaded = true; if (cb) cb(); });
}

// Patches any already-cached _rqAutoMatches (loaded from this browser's own
// localStorage, possibly long before restock-sizes existed) against the
// just-fetched shared store. Without this, a device whose local cache
// already has an entry for an item — even an empty one — would never
// re-run auto-match for it, so the shared store's real sizes would sit
// there correct on the server forever without ever reaching that device.
function _rqReconcileSizes() {
  var changed = false;
  Object.keys(_rqSizes).forEach(function(pid) {
    var match = _rqAutoMatches[pid];
    if (!match || typeof match !== 'object' || !match.isParent) return;
    var resolved = _rqResolveSelectedVariants(pid, match);
    if (resolved) {
      _rqAutoMatches[pid] = Object.assign({}, match, { selectedVariants: resolved });
      changed = true;
    }
  });
  if (changed) _rqAmSave();
}

// ── Notes persistence (cross-device free-text notes, e.g. for items not in Square) ──

function _rqApplyNotes(d) {
  _rqNotes = (d && typeof d === 'object' && !d.error) ? d : {};
  _rqNotesLoaded = true;
}
function _rqLoadNotes(cb) {
  if (_rqPrefetch) { _rqApplyNotes(_rqPrefetch.notes); if (cb) cb(); return; }
  fetch('/api/restock-notes')
    .then(function(r) { return r.json(); })
    .then(function(d) { _rqApplyNotes(d); if (cb) cb(); })
    .catch(function() { _rqNotesLoaded = true; if (cb) cb(); });
}

// ── Urgent flags (cross-device, red bar on the card) ──────────────────────────

function _rqApplyUrgent(d) {
  _rqUrgent = (d && typeof d === 'object' && !d.error) ? d : {};
}
function _rqLoadUrgent(cb) {
  if (_rqPrefetch) { _rqApplyUrgent(_rqPrefetch.urgent); if (cb) cb(); return; }
  fetch('/api/restock-urgent')
    .then(function(r) { return r.json(); })
    .then(function(d) { _rqApplyUrgent(d); if (cb) cb(); })
    .catch(function() { if (cb) cb(); });
}
function rqToggleUrgent(pid) {
  if (!pid) return;
  var patch = {};
  if (_rqUrgent[pid]) { delete _rqUrgent[pid]; patch[pid] = null; }
  else                { _rqUrgent[pid] = true; patch[pid] = true; }
  restockQueueRender();
  _rqPatchStore('/api/restock-urgent', patch, 'Failed to save urgent flag');
}

// ── Matches persistence (cross-device Square item choice per queue row) ─────

// Merges the shared match store into the local cache. The server copy wins
// whenever it points at a different Square item than this device's cache —
// that's exactly the "picked on desktop, never showed on iPad" case. Local
// wins only while this device is actively working on the row (running timer /
// open setup panel, where _rqAutoMatches holds display placeholders, or an
// auto-match in flight) or when it already caches the same item (which may
// carry resolved selectedVariants).
function _rqApplyServerMatches(d) {
  if (!d || typeof d !== 'object' || d.error) return;
  var changed = false;
  Object.keys(d).forEach(function(pid) {
    var sv = d[pid];
    if (!sv || typeof sv !== 'object' || !sv.id) return;
    if (_rqTimers[pid] || _rqSetups[pid]) return;
    var local = _rqAutoMatches[pid];
    if (local === '_loading_') return;
    if (local && typeof local === 'object' && local.id === sv.id) return;
    _rqAutoMatches[pid] = sv;
    changed = true;
  });
  if (changed) _rqAmSave();
  // One-time backfill: push matches that exist only in this browser's
  // localStorage (picked before the shared store existed) up to the server,
  // so historical desktop selections reach other devices without re-picking.
  // After the first upload the server has them, so this stops firing.
  var upload = {};
  var uploadCount = 0;
  Object.keys(_rqAutoMatches).forEach(function(pid) {
    if (d[pid] !== undefined) return;
    if (_rqTimers[pid] || _rqSetups[pid]) return;
    var v = _rqAutoMatches[pid];
    if (!v || typeof v !== 'object' || !v.id) return;
    upload[pid] = _rqStoreMatch(v);
    uploadCount++;
  });
  if (uploadCount) _rqPatchStore('/api/restock-matches', upload, 'Failed to sync Square matches');
}

// Trims a match down to what the shared store is FOR: which Square item this
// row points at. A parent's variants/modifierLists are Square's own catalog
// data, re-fetched by item id in _rqRehydrateMatches — storing them put ~88%
// of the blob's bytes into a copy of Square, and at ~130 matched items that
// hit the store's 200k ceiling ("Matches data too large — not saved"), after
// which no new match could be saved at all. selectedVariants stay out for the
// older reason: every device re-derives them from /api/restock-sizes, so the
// store never carries another device's stale qty picks.
function _rqStoreMatch(v) {
  var slim = Object.assign({}, v);
  delete slim.selectedVariants;
  if (slim.isParent) { delete slim.variants; delete slim.modifierLists; }
  return slim;
}

// Refills variants + modifierLists on parent matches that came from the
// shared store (which keeps only the item id — see _rqStoreMatch). One
// batch-retrieve covers the whole queue. Without it a device that hasn't
// matched these rows locally would show a matched parent with no sizes to
// pick. Resolves true when anything was filled in, so the caller can
// re-reconcile and re-render.
function _rqRehydrateMatches() {
  var ids = [];
  var pidsById = {};
  Object.keys(_rqAutoMatches).forEach(function(pid) {
    var m = _rqAutoMatches[pid];
    if (!m || typeof m !== 'object' || !m.isParent || m.isCustom) return;
    if (m.variants) return; // already hydrated (local cache or fresh match)
    if (!m.id || m.id.indexOf('local-') === 0 || m.id.indexOf('custom-') === 0) return;
    if (!pidsById[m.id]) { pidsById[m.id] = []; ids.push(m.id); }
    pidsById[m.id].push(pid);
  });
  if (!ids.length) return Promise.resolve(false);

  // Square caps batch-retrieve at 1000 object ids; chunk so a long queue
  // can't silently drop the tail.
  var chunks = [];
  for (var i = 0; i < ids.length; i += 500) chunks.push(ids.slice(i, i + 500));
  var changed = false;

  return chunks.reduce(function(chain, chunk) {
    return chain.then(function() {
      return _rqSqCall('/catalog/batch-retrieve', {
        method: 'POST',
        body: { object_ids: chunk, include_related_objects: true },
      }).then(function(data) {
        var modifierListsById = {};
        (data.related_objects || []).forEach(function(o) {
          if (o.type === 'MODIFIER_LIST') modifierListsById[o.id] = o;
        });
        (data.objects || []).forEach(function(obj) {
          if (obj.type !== 'ITEM' || !pidsById[obj.id]) return;
          var variations = (obj.item_data || {}).variations || [];
          var fill = {
            variantCount:  variations.length,
            modifierLists: _rqBuildModifierLists(obj, modifierListsById),
            variants: variations.map(function(vv) {
              var vd = vv.item_variation_data;
              return { id: vv.id, name: vd ? (vd.name || '') : '', sku: vd ? (vd.sku || '') : '' };
            }),
          };
          pidsById[obj.id].forEach(function(pid) {
            var m = _rqAutoMatches[pid];
            // The row may have been re-matched while this was in flight —
            // don't staple one item's variants onto a different item.
            if (!m || typeof m !== 'object' || m.id !== obj.id) return;
            _rqAutoMatches[pid] = Object.assign({}, m, fill);
            changed = true;
          });
        });
      });
    });
  }, Promise.resolve())
    .then(function() { if (changed) _rqAmSave(); return changed; })
    .catch(function() { if (changed) _rqAmSave(); return changed; });
}

function _rqLoadMatches(cb) {
  // Hydration is a second round-trip to Square — don't hold the first render
  // behind it; refresh the rows it fills in once it lands.
  var hydrate = function() {
    _rqRehydrateMatches().then(function(changed) {
      if (!changed) return;
      if (_rqSizesLoaded) _rqReconcileSizes();
      restockQueueRender();
      _rqFetchInvCounts();
    });
  };
  if (_rqPrefetch) { _rqApplyServerMatches(_rqPrefetch.matches); hydrate(); if (cb) cb(); return; }
  fetch('/api/restock-matches')
    .then(function(r) { return r.json(); })
    .then(function(d) { _rqApplyServerMatches(d); hydrate(); if (cb) cb(); })
    .catch(function() { if (cb) cb(); });
}

// Fire the four independent stores concurrently (meta / sizes / notes /
// matches live on separate Notion pages with no cross-dependency) and render
// once when all settle — replaces the old load→render→load→render waterfall.
// _rqAmLoad() (synchronous localStorage) is already called at the top of
// restockQueueRender before this runs, so _rqReconcileSizes has its data.
function _rqLoadAll(cb) {
  if (_rqLoadingAll) return;
  _rqLoadingAll = true;
  var wrap = function(fn) { return new Promise(function(res) { fn(res); }); };
  var runLoaders = function() {
    // With _rqPrefetch set the loaders consume the cache synchronously (no
    // network); with it null they each fetch their own endpoint in parallel.
    Promise.all([ wrap(_rqLoadMeta), wrap(_rqLoadSizes), wrap(_rqLoadNotes), wrap(_rqLoadMatches), wrap(_rqLoadUrgent) ])
      .then(function() {
        _rqPrefetch = null;
        _rqLoadingAll = false;
        _rqLastLoadTs = Date.now();
        // Loader order is nondeterministic without the prefetch — run the
        // reconcile again now that both sizes AND server matches are in, so
        // a match that arrived after sizes still gets its selectedVariants.
        if (_rqSizesLoaded) _rqReconcileSizes();
        if (cb) cb();
      });
  };
  // Prefer the single-query aggregator; fall back to the individual
  // endpoints if it errors, so a bad deploy can't break loading.
  fetch('/api/restock-all')
    .then(function(r) { return r.ok ? r.json() : Promise.reject(); })
    .then(function(d) {
      if (!d || d.error) return Promise.reject();
      _rqPrefetch = { meta: d.meta || {}, sizes: d.sizes || {}, notes: d.notes || {}, matches: d.matches || {}, urgent: d.urgent || {} };
      runLoaders();
    })
    .catch(function() { _rqPrefetch = null; runLoaders(); });
}

// Sends a per-item partial update ({ [pid]: value|null }, null = delete) to
// one of the shared stores. The server merges it into the stored blob, so a
// device holding a stale snapshot of the whole map can no longer wipe out
// changes other devices saved since it last loaded — the old whole-map PUTs
// were exactly how selections saved on the desktop kept vanishing.
// The merge happens on the SERVER as read-modify-write against one shared
// Notion page, which is only safe while a store has a single write in flight:
// two overlapping PATCHes to the same store both read the same pre-state, so
// whichever lands second silently drops the first one's items. Chaining them
// per store costs a round-trip when several items change at once and is worth
// it — batch-splitting a listing lost two batches' sizes to exactly this race.
// (Prefer sending one PATCH with every changed item where you can; this is the
// backstop for the paths that can't.)
var _rqPatchQueues = {};   // { [url]: Promise } — tail of that store's write chain

function _rqPatchStore(url, patch, failMsg) {
  var send = function() {
    return fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
      .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
      .then(function(res) {
        if (!res.ok) toast(res.data.error || failMsg, '⚠');
      })
      .catch(function() { toast(failMsg, '⚠'); });
  };
  // send() swallows its own failures, so one bad write can never stall the
  // queue behind it.
  var next = (_rqPatchQueues[url] || Promise.resolve()).then(send, send);
  _rqPatchQueues[url] = next;
  return next;
}

function _rqFlushNotes() {
  var patch = _rqNotesPending;
  if (!Object.keys(patch).length) return;
  _rqNotesPending = {};
  _rqPatchStore('/api/restock-notes', patch, 'Failed to save note');
}

// Debounced so typing doesn't fire a request per keystroke. Pending edits
// accumulate per-pid, so quickly editing two items' notes loses neither.
function rqSetNote(pid, value) {
  if (!pid) return;
  var text = (value || '').trim();
  if (text) _rqNotes[pid] = text;
  else delete _rqNotes[pid];
  _rqNotesPending[pid] = text || null;
  if (_rqNotesSaveDebounce) clearTimeout(_rqNotesSaveDebounce);
  _rqNotesSaveDebounce = setTimeout(_rqFlushNotes, 600);
}

// Updates one item's entry in the local sizes cache (dropping zero-qty
// entries) and returns what should be sent for it — the stored map, or null
// to delete. Separate from the save below so a caller changing several items
// at once can collect them into ONE patch instead of racing itself.
function _rqSizesEntryFor(pid, selectedVariants) {
  var map = {};
  (selectedVariants || []).forEach(function(v) {
    if (v.qty > 0) {
      map[v.id] = v.qty;
      // Stone choice is stored under a "@s" sibling key (not nested in the
      // qty value) so plain `saved[v.id] > 0` checks elsewhere keep working
      // unchanged, and items without a Stone modifier cost nothing extra.
      if (v.stoneIdx !== undefined && v.stoneIdx !== null) map[v.id + '@s'] = v.stoneIdx;
    }
  });
  if (Object.keys(map).length) _rqSizes[pid] = map;
  else delete _rqSizes[pid];
  return _rqSizes[pid] || null;
}

// Writes the chosen variant quantities for one item into the shared
// cross-device store and saves.
function _rqSaveSizesFor(pid, selectedVariants) {
  var patch = {};
  patch[pid] = _rqSizesEntryFor(pid, selectedVariants);
  _rqPatchStore('/api/restock-sizes', patch, 'Failed to save sizes');
}

// Resolves a parent item's selectedVariants from the saved cross-device
// quantities (variant names are re-derived from the live Square match,
// not stored, to keep the payload small). Returns null if nothing saved.
function _rqResolveSelectedVariants(pid, match) {
  var saved = _rqSizes[pid];
  if (!saved || !Object.keys(saved).length) return null;
  var resolved = (match.variants || [])
    .filter(function(v) { return saved[v.id] > 0; })
    .map(function(v) {
      var out = Object.assign({}, v, { qty: saved[v.id] });
      var s = saved[v.id + '@s'];
      if (s !== undefined) out.stoneIdx = s;
      return out;
    });
  return resolved.length ? resolved : null;
}

// ── Auto-match localStorage helpers ──────────────────────────────────────────

function _rqAmLoad() {
  try {
    var saved = JSON.parse(localStorage.getItem('sts_rqAutoMatch') || '{}');
    Object.keys(saved).forEach(function(pid) {
      var v = saved[pid];
      if (v && typeof v === 'object') _rqAutoMatches[pid] = v;
    });
  } catch(e) {}
}

function _rqAmSave() {
  var out = {};
  Object.keys(_rqAutoMatches).forEach(function(pid) {
    var v = _rqAutoMatches[pid];
    if (v && typeof v === 'object') out[pid] = v;
  });
  localStorage.setItem('sts_rqAutoMatch', JSON.stringify(out));
}

function _rqAmSet(pid, item, localOnly) {
  _rqAutoMatches[pid] = item;
  _rqAmSave();
  if (!localOnly) _rqAmServerSave(pid);
  _rqUpdateMatchRow(pid);
  _rqFetchInvCounts(); // pick up inventory counts for this item's variant id(s), now that it has matched
}

// Pushes one item's match to the shared cross-device store, so a Square item
// picked on the desktop shows up on the phone/iPad too (localStorage alone
// never leaves this browser). What gets stored is trimmed by _rqStoreMatch.
function _rqAmServerSave(pid) {
  var v = _rqAutoMatches[pid];
  if (!v || typeof v !== 'object') return; // '_none_'/'_loading_' stay device-local
  var patch = {};
  patch[pid] = _rqStoreMatch(v);
  _rqPatchStore('/api/restock-matches', patch, 'Failed to sync Square match');
}

function _rqUpdateMatchRow(pid) {
  var safePid = pid.replace(/[^a-zA-Z0-9_-]/g, '');
  var el = document.getElementById('rq-match-row-' + safePid);
  if (el) el.innerHTML = _rqMatchRowInner(pid);
}

function _rqMatchRowInner(pid) {
  var safePid = pid.replace(/[^a-zA-Z0-9_-]/g, '');
  var timer = _rqTimers[pid];
  var match = (timer && timer.richMatch) ? timer.richMatch : _rqAutoMatches[pid];

  // ── Search panel (change item) ──
  if (_rqMatchEdits[pid]) {
    return '<div class="rq-match-panel">'
      + '<div class="rq-setup-search-wrap" style="margin-bottom:4px;">'
      + '<span class="rq-setup-search-icon">⌕</span>'
      + '<input type="text" class="rq-setup-search-input" id="rq-me-srch-' + safePid + '" placeholder="Search Square catalog…" autocomplete="off"'
      + ' oninput="rqMatchEditInput(\'' + safePid + '\',this.value)">'
      + '<div class="rq-setup-spinner" id="rq-me-spinner-' + safePid + '"></div>'
      + '</div>'
      + '<div class="rq-setup-results" id="rq-me-results-' + safePid + '"></div>'
      + '<button class="rq-setup-cancel-btn" style="margin-top:4px;" onclick="rqCloseMatchEdit(\'' + safePid + '\')">Cancel</button>'
      + '</div>';
  }

  // ── Loading / no match ──
  if (!match || match === '_loading_') {
    return '<div class="rq-match-loading"><span class="rq-match-spinner"></span>finding Square item…</div>';
  }
  if (match === '_none_') {
    return '<div class="rq-match-none" onclick="rqOpenMatchEdit(\'' + safePid + '\')">'
      + '<span class="rq-match-x">✕</span><span class="rq-match-link">No Square match · click to search</span>'
      + '</div>';
  }

  var safeName = _rqEsc(match.name);


  // -- Parent item: sizes/variations are always editable directly here --
  // no extra "Pick sizes" click needed once you're already in edit mode --
  if (match.isParent) {
    // While a timer is running, only show sizes that already have a qty
    // (match.selectedVariants) as a single column, instead of every size
    // in the catalog as a mostly-empty grid -- the running-timer edit
    // panel is for adjusting counts already committed to, not picking
    // new ones (that happens before the timer starts).
    var timerActive = !!timer;
    var sourceVariants = (timerActive && match.selectedVariants && match.selectedVariants.length)
      ? match.selectedVariants
      : (match.variants || []);
    var styleFilter = timerActive ? { variants: sourceVariants, filterTabsHtml: '' } : _rqApplyStyleFilter(pid, sourceVariants);
    var filteredVariants = styleFilter.variants;
    var qtyByVariantId = {};
    var stoneByVariantId = {};
    (match.selectedVariants || []).forEach(function(v) {
      qtyByVariantId[v.id] = v.qty || '';
      if (v.stoneIdx !== undefined && v.stoneIdx !== null) stoneByVariantId[v.id] = v.stoneIdx;
    });
    var stoneList = _rqStoneOptionsFor(match);
    var body = _rqVariantFlatHtml(safePid, filteredVariants, qtyByVariantId, undefined, stoneList, stoneByVariantId, undefined, timerActive);
    var singleMetal = _rqSingleSelectedMetal(match);
    var displayName = singleMetal ? _rqEsc(_rqMetalDisplay(singleMetal)) + ' ' + safeName : safeName;
    return '<div class="rq-match-found" style="margin-bottom:5px;">'
      + '<span class="rq-match-check">✓</span>'
      + '<span class="rq-match-name">' + displayName + '</span>'
      + '<button class="rq-match-change" onclick="rqOpenMatchEdit(\'' + safePid + '\')">✎ change item</button>'
      + '</div>'
      + styleFilter.filterTabsHtml
      + body;
  }


  // ── Single-variation item ──
  return '<div class="rq-match-found">'
    + '<span class="rq-match-check">✓</span>'
    + '<span class="rq-match-name">' + safeName + '</span>'
    + _rqInvBadgeHtml(match.id)
    + '<button class="rq-match-change" onclick="rqOpenMatchEdit(\'' + safePid + '\')">✎ change</button>'
    + '</div>';
}

// ── Tap-to-expand bar ────────────────────────────────────────────────────────
// The whole bar is clickable; clicks on its real controls (timer button,
// assignee dropdown, delete x, or anything inside the expanded panel) must
// not also toggle the expand state, hence the closest() bail-out below.
function rqRowClick(event, pid) {
  if (!pid) return;
  var t = event.target;
  if (t.closest('button, select, input, textarea, a')) return;
  _rqExpanded[pid] = !_rqExpanded[pid];
  if (!_rqExpanded[pid]) {
    delete _rqEditMode[pid];
    delete _rqSplitOpen[pid];
  } else {
    // Opening a card is the user looking at (and vouching for) its sizes, so
    // it's also the moment to push any that only exist in this browser's cache
    // up to the shared store — same migration edit mode does, one step earlier.
    // It's what repairs a card whose sizes never reached the server.
    _rqMigrateSizesIfNeeded(pid);
    if (_rqMobileEditMode && window.innerWidth <= 640) {
      // Header edit toggle is on (mobile) — skip the read view, open straight to edit.
      _rqEditMode[pid] = true;
    }
  }
  restockQueueRender();
}

function rqToggleMobileEditMode() {
  _rqMobileEditMode = !_rqMobileEditMode;
  try { localStorage.setItem('sts-rq-edit-mode', _rqMobileEditMode ? '1' : '0'); } catch (e) {}
  var btn = document.getElementById('rqMobileEditToggle');
  if (btn) btn.classList.toggle('active', _rqMobileEditMode);
}

// Migration: items matched before restock-sizes existed may already have
// selectedVariants sitting only in this browser's localStorage cache.
// Push them into the shared store the moment we know the user is looking
// at (and trusts) this item's current sizes — don't wait for an actual
// edit to happen first.
function _rqMigrateSizesIfNeeded(pid) {
  var match = _rqAutoMatches[pid];
  if (match && typeof match === 'object' && match.isParent
      && match.selectedVariants && match.selectedVariants.length && !_rqSizes[pid]) {
    _rqSaveSizesFor(pid, match.selectedVariants);
  }
}

function rqEnterEditMode(pid) {
  _rqEditMode[pid] = true;
  delete _rqSplitOpen[pid];
  _rqMigrateSizesIfNeeded(pid);
  restockQueueRender();
}

function rqExitEditMode(pid) {
  delete _rqEditMode[pid];
  delete _rqMatchEdits[pid];
  restockQueueRender();
}

// Renaming a listing is a LABEL change, not a change of product.
//
// It used to throw the Square match away and re-run auto-match against the new
// title, which is why renaming appeared to break the item: the whole point of a
// rename here is to tell three listings of the same product apart — "Silver
// Chevron Ear Cuffs" vs "Gold Fill Chevron Ear Cuffs" — and every one of those
// names matches the parent item worse than the name it replaced. The carefully
// picked variants and quantities went with it.
//
// Nothing was gained by dropping it either: the match is keyed by notionPageId,
// which a rename does not touch, and "✎ change item" already exists for the case
// where the product really did change. So the only rename that still re-matches
// is one that cannot lose anything — an item with no match yet, or one whose
// last search came back empty, where a better title is genuinely new information.
function rqSaveTitleInput(el, idx) {
  var newText = el.value.trim();
  var item = _rqSortedItems()[idx];
  if (!item || !item.notionPageId) return;
  if (!newText) { el.value = item.text; return; }
  if (newText === _rqShortName(item.text) || newText === item.text) return;
  var pid = item.notionPageId;
  var match = _rqAutoMatches[pid];
  var worthRematching = !match || match === '_none_';
  item.text = newText;
  // A running timer takes the new label immediately — differentiating the
  // listings is the reason to rename, and a bar still showing the old name
  // would defeat it on the one card being worked from.
  var t = _rqTimers[pid];
  if (t) { t.itemText = newText; _rqPersistTimer(pid); }
  renderNotesList('restock', itemsFor('restock'));
  _rqPatch(pid, { text: newText });
  if (worthRematching) setTimeout(function() { _rqAutoMatchSingle(pid, newText); }, 150);
  else restockQueueRender();
}

// Clean, no-buttons breakdown for the collapsed-but-expanded read view —
// meant to be glanced at quickly (e.g. by an assistant checking counts)
// without accidentally triggering an edit control.
function _rqReadSummaryHtml(match) {
  if (!match || match === '_loading_') {
    return '<div class="rq-read-status"><span class="rq-match-spinner"></span>finding Square item…</div>';
  }
  if (match === '_none_') {
    return '<div class="rq-read-status">No Square match yet</div>';
  }
  if (!match.isParent) {
    var safeName = _rqEsc(match.name);
    return '<div class="rq-read-status">✓ ' + safeName + ' ' + _rqInvBadgeHtml(match.id) + '</div>';
  }
  var sel = match.selectedVariants || [];
  if (!sel.length) {
    return '<div class="rq-read-status">No sizes set yet</div>';
  }
  var stoneList = _rqStoneOptionsFor(match);
  var rows = sel.map(function(v) {
    var name = _rqEsc(v.name);
    var stoneOpt = stoneList && v.stoneIdx !== undefined ? stoneList[v.stoneIdx] : null;
    if (stoneOpt) name += ' · ' + _rqEsc(stoneOpt.name);
    return '<div class="rq-read-row"><span class="rq-read-name">' + name + '</span><span class="rq-read-qty">' + (v.qty || 1) + '</span>' + _rqInvBadgeHtml(v.id) + '</div>';
  }).join('');
  return '<div class="rq-read-list">' + rows + '</div>';
}

// ── Split a big listing into smaller batches ─────────────────────────────────
// One "Stacker (Double Chevron)" card can be 50+ rings across 20 sizes — a
// week of bench work behind a single row, which makes it impossible to hand
// half to someone else or to time a day's worth of it honestly. Splitting
// turns it into N real queue cards, each with its own slice of the sizes, its
// own assignee and its own timer.
//
// Sizes are kept in catalog order and cut into CONTIGUOUS chunks, balanced by
// piece count rather than by number of sizes: a jeweler works up through the
// sizes with one setup, so "sizes 2–5" is a batch someone can actually make;
// "every third size" is not.

var _rqSplitOpen = {};   // { [notionPageId]: batchCount } — split picker open on this card, showing this many batches

// The variants (with quantities) a card is actually set to make. Cards
// re-derive these from the shared sizes store, so fall back to that when the
// cached match object hasn't been reconciled yet.
function _rqSelectedVariantsFor(pid, match) {
  if (!match || typeof match !== 'object' || !match.isParent) return [];
  var sel = match.selectedVariants;
  if (sel && sel.length) return sel;
  return _rqResolveSelectedVariants(pid, match) || [];
}

function _rqUnitTotal(variants) {
  return (variants || []).reduce(function(sum, v) { return sum + (v.qty || 1); }, 0);
}

// Splitting needs one size per batch at minimum, and the picker offers up to 4.
function _rqMaxBatches(sel) {
  return Math.min(4, (sel || []).length);
}

// Worth offering at all? Two sizes and a handful of pieces — below that the
// card is already a single sitting and the button is just clutter.
function _rqCanSplit(pid, match) {
  if (!pid || !match || typeof match !== 'object' || !match.isParent) return false;
  var sel = _rqSelectedVariantsFor(pid, match);
  return sel.length >= 2 && _rqUnitTotal(sel) >= 4;
}

// Greedy contiguous partition: walk the sizes in order, closing a batch when
// the next size would take it further from its target than stopping does.
// The target is recomputed per batch from what's actually left, so rounding
// never piles up on the last batch. Always leaves at least one size for each
// batch still to come.
function _rqSplitVariants(sel, n) {
  var out = [];
  var idx = 0;
  for (var b = 0; b < n; b++) {
    var batchesLeft = n - b;
    var remaining = _rqUnitTotal(sel.slice(idx));
    var target = remaining / batchesLeft;
    var batch = [];
    var acc = 0;
    while (idx < sel.length) {
      if (batch.length && (sel.length - idx) <= (batchesLeft - 1)) break;  // keep a size back for each remaining batch
      var q = sel[idx].qty || 1;
      if (batch.length && acc + q > target && (acc + q - target) > (target - acc)) break;
      batch.push(sel[idx]);
      acc += q;
      idx++;
    }
    out.push(batch);
  }
  while (idx < sel.length) out[out.length - 1].push(sel[idx++]);  // safety net; the loop above should consume everything
  return out;
}

// Pulls the size token out of a variant name like "Size 7.5, Silver & Gold Fill".
function _rqSizeTokenFor(name) {
  var tokens = (name || '').split(/[\/\-,]+/).map(function(s) { return s.trim(); }).filter(Boolean);
  for (var i = 0; i < tokens.length; i++) {
    if (_rqClassifyToken(tokens[i]) === 'size') return tokens[i].replace(/^(size|sz)\s*/i, '');
  }
  return null;
}

// "Sizes 2–5" when the batch really is a size run, otherwise just how many
// variants it covers (plenty of parent items aren't sized at all).
function _rqBatchRangeLabel(batch) {
  if (!batch || !batch.length) return 'empty';
  var first = _rqSizeTokenFor(batch[0].name);
  var last  = _rqSizeTokenFor(batch[batch.length - 1].name);
  if (first && last) return first === last ? ('Size ' + first) : ('Sizes ' + first + '–' + last);
  return batch.length + (batch.length === 1 ? ' variant' : ' variants');
}

function rqOpenSplit(pid) {
  var sel = _rqSelectedVariantsFor(pid, _rqAutoMatches[pid]);
  if (_rqMaxBatches(sel) < 2) { toast('Needs at least 2 sizes to split', '⚠'); return; }
  _rqSplitOpen[pid] = 2;
  delete _rqEditMode[pid];   // the picker replaces the edit panel; two open size tables at once is noise
  restockQueueRender();
}

function rqCancelSplit(pid) {
  delete _rqSplitOpen[pid];
  restockQueueRender();
}

function rqSetSplitCount(pid, n) {
  _rqSplitOpen[pid] = n;
  restockQueueRender();
}

// The "two or three batches?" prompt: pick a count, see exactly which sizes
// and how many pieces land in each batch, then commit.
function _rqSplitPanelHtml(pid, match) {
  var safePid = pid.replace(/'/g, '');
  var sel = _rqSelectedVariantsFor(pid, match);
  var max = _rqMaxBatches(sel);
  var n = Math.min(_rqSplitOpen[pid] || 2, max);
  var choices = [];
  for (var c = 2; c <= max; c++) choices.push(c);

  var buttons = choices.map(function(c) {
    return '<button type="button" class="rq-split-count' + (c === n ? ' rq-split-count-active' : '') + '"'
      + ' onclick="rqSetSplitCount(\'' + safePid + '\',' + c + ')">' + c + '</button>';
  }).join('');

  var preview = _rqSplitVariants(sel, n).map(function(batch, i) {
    return '<div class="rq-split-batch">'
      + '<span class="rq-split-batch-no">Batch ' + (i + 1) + '</span>'
      + '<span class="rq-split-batch-range">' + _rqEsc(_rqBatchRangeLabel(batch)) + '</span>'
      + '<span class="rq-split-batch-qty">' + _rqUnitTotal(batch) + ' pcs</span>'
      + '</div>';
  }).join('');

  return '<div class="rq-split-panel">'
    + '<div class="rq-split-title">' + _rqUnitTotal(sel) + ' pieces across ' + sel.length + ' sizes — how many batches?</div>'
    + '<div class="rq-split-counts">' + buttons + '</div>'
    + '<div class="rq-split-preview">' + preview + '</div>'
    + '<div class="rq-split-actions">'
    + '<button type="button" class="rq-setup-cancel-btn" onclick="rqCancelSplit(\'' + safePid + '\')">Cancel</button>'
    + '<button type="button" class="rq-split-confirm-btn" onclick="rqConfirmSplit(\'' + safePid + '\',' + n + ')">Split into ' + n + '</button>'
    + '</div>'
    + '</div>';
}

// Batch 1 stays on the existing card (keeping its Notion page, its place in
// the queue and any note/assignee); batches 2..N become new cards inserted
// directly below it.
//
// The new Notion pages are all created BEFORE anything is moved off the
// original card, so a half-finished split can never strand a batch's sizes on
// a card that no longer exists: if any create fails, the pages that did get
// made are deleted again and the original is left exactly as it was.
function rqConfirmSplit(pid, n) {
  var item = NOTES_DATA.filter(function(x) { return x.notionPageId === pid; })[0];
  var match = _rqAutoMatches[pid];
  var sel = _rqSelectedVariantsFor(pid, match);
  n = Math.min(n, _rqMaxBatches(sel));
  if (!item || n < 2) return;
  var batches = _rqSplitVariants(sel, n);
  delete _rqSplitOpen[pid];

  // Batch tag goes before any " – …" suffix so it survives _rqShortName and
  // shows on the bar — telling the batches apart at a glance is the point.
  // A card that already carries a tag keeps it ("… (Batch 2/3) (Batch 1/2)"),
  // which is clumsy but never collides with a sibling's name.
  var base = item.text, suffix = '';
  var dash = item.text.indexOf(' – ');
  if (dash !== -1) { base = item.text.slice(0, dash).trim(); suffix = item.text.slice(dash); }
  // A "– Sizes 2, 3, 4" suffix described the whole listing, so copying it
  // onto every batch would have each card advertising sizes it isn't making.
  // Re-derive it per batch; any other suffix is a general note and rides along
  // unchanged.
  var sizeSuffix = /^\s*–\s*Sizes?\s+/i.test(suffix);
  var titleFor = function(i) {
    var tail = sizeSuffix ? ' – ' + _rqBatchRangeLabel(batches[i]) : suffix;
    return base + ' (Batch ' + (i + 1) + '/' + n + ')' + tail;
  };

  // The new cards inherit the assignee and note — a split is a division of
  // the same job, not a re-plan. Reassigning is one dropdown away.
  var assignee = _rqMeta.assignees[pid] || '';
  var note     = _rqNotes[pid] || '';
  // slim keeps variants — the new batch cards render their size rows from it
  // locally. What goes to the shared store is trimmed again by _rqStoreMatch.
  var slim     = Object.assign({}, match);
  delete slim.selectedVariants;
  var stored   = _rqStoreMatch(match);

  var temps = [];
  var chain = Promise.resolve();
  for (var i = 1; i < n; i++) {
    (function(i) {
      var text = titleFor(i);
      var temp = { notionPageId: null, text: text, block: 'Inventory Restock', done: false, _saving: true, _batchIdx: i };
      NOTES_DATA.push(temp);
      temps.push(temp);
      chain = chain.then(function() {
        return fetch('/api/notion-notes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: text, block: 'Inventory Restock' }),
        })
          .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
          .then(function(res) {
            if (!res.ok || !res.data.notionPageId) throw new Error('create failed');
            temp.notionPageId = res.data.notionPageId;
            temp._saving = false;
          });
      });
    })(i);
  }

  restockQueueRender();

  chain
    .then(function() {
      // Every page exists — now hand each batch its sizes and retitle the original.
      //
      // Each shared store is written ONCE, with every card's entry in the same
      // patch. A patch per card would have the server merge them into the same
      // Notion page concurrently, each request reading the state from before
      // its siblings' writes — which is how batches 2 and 3 lost their sizes.
      var sizesPatch = {}, matchPatch = {}, notesPatch = {};

      item.text = titleFor(0);
      _rqAutoMatches[pid] = Object.assign({}, match, { selectedVariants: batches[0] });
      _rqAmSave();
      sizesPatch[pid] = _rqSizesEntryFor(pid, batches[0]);
      matchPatch[pid] = stored;   // unchanged item, but free here and repairs a card whose match never reached the store
      _rqPatch(pid, { text: item.text });

      temps.forEach(function(t) {
        var newPid = t.notionPageId;
        var batch  = batches[t._batchIdx];
        delete t._batchIdx;
        _rqAmSet(newPid, Object.assign({}, slim, { selectedVariants: batch }), true);  // localOnly — the server copy rides in matchPatch
        sizesPatch[newPid] = _rqSizesEntryFor(newPid, batch);
        matchPatch[newPid] = stored;
        if (assignee) _rqMeta.assignees[newPid] = assignee;
        if (note) { _rqNotes[newPid] = note; notesPatch[newPid] = note; }
      });

      _rqPatchStore('/api/restock-matches', matchPatch, 'Failed to sync batch items');
      _rqPatchStore('/api/restock-sizes', sizesPatch, 'Failed to save batch sizes');
      if (Object.keys(notesPatch).length) _rqPatchStore('/api/restock-notes', notesPatch, 'Failed to copy note to batches');

      _rqPlaceBatchesAfter(pid, temps);
      toast('Split into ' + n + ' batches', '✂');
    })
    .catch(function() {
      // Nothing has been taken off the original card yet, so undoing the split
      // is just dropping the cards that were created.
      temps.forEach(function(t) {
        var gi = NOTES_DATA.indexOf(t);
        if (gi !== -1) NOTES_DATA.splice(gi, 1);
        if (t.notionPageId) {
          fetch('/api/notion-notes?pageId=' + encodeURIComponent(t.notionPageId), { method: 'DELETE' }).catch(function() {});
        }
      });
      restockQueueRender();
      toast('Could not split — the item is unchanged', '⚠');
    });
}

// Puts the new batch cards immediately below the one they came from. Rebuilt
// from the rendered order (same as rqMove) so the saved order matches what
// the user is looking at.
function _rqPlaceBatchesAfter(pid, temps) {
  var newPids = temps.map(function(t) { return t.notionPageId; }).filter(Boolean);
  var order = _rqSortedItems()
    .map(function(i) { return i.notionPageId; })
    .filter(function(id) { return id && newPids.indexOf(id) === -1; });
  var at = order.indexOf(pid);
  _rqMeta.order = at === -1 ? order.concat(newPids)
                            : order.slice(0, at + 1).concat(newPids, order.slice(at + 1));
  _rqSaveMeta();
  restockQueueRender();
}

// Runs auto-match jobs with limited concurrency via promise chaining (not
// setTimeout) — see the call site in restockQueueRender for why.
function _rqRunAutoMatchQueue(jobs) {
  var CONCURRENCY = 3;
  var idx = 0;
  function next() {
    if (idx >= jobs.length) return;
    var job = jobs[idx++];
    _rqAutoMatchSingle(job.pid, job.text).then(next);
  }
  for (var i = 0; i < Math.min(CONCURRENCY, jobs.length); i++) next();
}

// ── Shared Square catalog search helper ──────────────────────────────────────
// Calls search → batch-retrieve and parses results into the standard row shape.
// Returns a Promise<rows[]> (empty array on no results or network error).
// Does not know about: spinners, stale checks, local items, or result rendering
// — those stay in each caller.
function _rqSqSearchExpand(query) {
  return _rqSqCall('/catalog/search', {
    method: 'POST',
    body: { object_types: ['ITEM'], query: { text_query: { keywords: [query] } }, limit: 20 },
  }).then(function(searchData) {
    var found = searchData.objects || [];
    if (!found.length) return [];
    return _rqSqCall('/catalog/batch-retrieve', {
      method: 'POST',
      body: { object_ids: found.map(function(o) { return o.id; }), include_related_objects: true },
    }).then(function(fullData) {
      var modifierListsById = {};
      (fullData.related_objects || []).forEach(function(o) {
        if (o.type === 'MODIFIER_LIST') modifierListsById[o.id] = o;
      });
      var rows = [];
      (fullData.objects || []).forEach(function(obj) {
        if (obj.type !== 'ITEM') return;
        var d = obj.item_data || {};
        var variations = d.variations || [];
        var modifierLists = _rqBuildModifierLists(obj, modifierListsById);
        if (variations.length <= 1) {
          var v = variations[0] ? variations[0].item_variation_data : null;
          rows.push({ id: variations[0] ? variations[0].id : obj.id, name: d.name || 'Unnamed', sku: v ? (v.sku || '') : '', category: d.category_name || '', isParent: false, modifierLists: modifierLists });
        } else {
          rows.push({ id: obj.id, name: d.name || 'Unnamed', category: d.category_name || '', isParent: true, variantCount: variations.length, modifierLists: modifierLists,
            variants: variations.map(function(vv) { var vd = vv.item_variation_data; return { id: vv.id, name: vd ? (vd.name || '') : '', sku: vd ? (vd.sku || '') : '' }; }) });
        }
      });
      return rows;
    });
  }).catch(function() { return []; });
}

function _rqAutoMatchSingle(pid, rawText) {
  if (!pid) return Promise.resolve();
  var query = _rqShortName(rawText || '');
  if (!query) { _rqAutoMatches[pid] = '_none_'; _rqAmSave(); _rqUpdateMatchRow(pid); return Promise.resolve(); }
  _rqAutoMatches[pid] = '_loading_';
  _rqUpdateMatchRow(pid);
  var localMatches = _rqLocalSearch(query);
  // Note: _rqSqCall never attaches a client token — the /api/square proxy
  // always falls back to its own server-side SQUARE_TOKEN. So this always
  // runs the live search regardless of device (that used to be conditional
  // on a per-browser token being saved, which made every item on a device
  // without one — e.g. a phone that's never opened Integrations — show
  // "No Square match" even though the server-side credential would have
  // matched it fine).
  return _rqSqSearchExpand(query).then(function(squareRows) {
    if (_rqAutoMatches[pid] !== '_loading_') return;
    var rows = localMatches.concat(squareRows);
    if (!rows.length) {
      _rqAutoMatches[pid] = '_none_'; _rqAmSave(); _rqUpdateMatchRow(pid); return;
    }
    var best = rows[0];
    if (best.isParent) {
      // Cross-device saved sizes (restock-sizes) take priority over
      // anything parsed from the note text — that's only a one-time
      // seed for brand-new notes that haven't been saved anywhere yet.
      var fromStore = _rqResolveSelectedVariants(pid, best);
      // If the shared store HAS sizes for this item but none of them
      // resolve against this match's variants, another device saved them
      // against a different (likely hand-picked) Square item. Seeding from
      // the note text here used to overwrite that device's real selections
      // with guesses — never write in that case.
      var storeHasEntry = _rqSizes[pid] && Object.keys(_rqSizes[pid]).length > 0;
      var selectedVariants = fromStore || (storeHasEntry ? [] : _rqMatchSizesToVariants(best.variants, rawText));
      best = Object.assign({}, best, { selectedVariants: selectedVariants });
      if (!storeHasEntry && selectedVariants.length) _rqSaveSizesFor(pid, selectedVariants);
    }
    _rqAmSet(pid, best);
  }).catch(function() {
    if (_rqAutoMatches[pid] === '_loading_') {
      _rqAutoMatches[pid] = '_none_'; _rqAmSave(); _rqUpdateMatchRow(pid);
    }
  });
}

// ── Match edit panel (click-to-change on the bar) ────────────────────────────

function rqOpenMatchEdit(pid) {
  _rqMatchEdits[pid] = { query: '', _lastResults: null, debounceTimer: null };
  _rqUpdateMatchRow(pid);
  setTimeout(function() {
    var inp = document.getElementById('rq-me-srch-' + pid.replace(/[^a-zA-Z0-9_-]/g, ''));
    if (inp) inp.focus();
  }, 50);
}

function rqCloseMatchEdit(pid) {
  var e = _rqMatchEdits[pid];
  if (e && e.debounceTimer) clearTimeout(e.debounceTimer);
  delete _rqMatchEdits[pid];
  _rqUpdateMatchRow(pid);
}

function rqMatchEditInput(pid, value) {
  var e = _rqMatchEdits[pid]; if (!e) return;
  e.query = value;
  if (e.debounceTimer) clearTimeout(e.debounceTimer);
  if (!value || value.length < 2) {
    var box = document.getElementById('rq-me-results-' + pid.replace(/[^a-zA-Z0-9_-]/g, ''));
    if (box) { box.innerHTML = ''; box.style.display = 'none'; }
    return;
  }
  e.debounceTimer = setTimeout(function() { _rqMatchEditSearch(pid, value); }, 350);
}

function _rqMatchEditSearch(pid, query) {
  var e = _rqMatchEdits[pid]; if (!e) return;
  var safePid = pid.replace(/[^a-zA-Z0-9_-]/g, '');
  var spinner = document.getElementById('rq-me-spinner-' + safePid);
  if (spinner) spinner.style.display = 'block';
  var localMatches = _rqLocalSearch(query);
  _rqSqSearchExpand(query).then(function(squareRows) {
    if (!_rqMatchEdits[pid]) return;
    _rqMatchEditRenderResults(pid, localMatches.concat(squareRows), query);
  }).catch(function() {
    if (_rqMatchEdits[pid]) _rqMatchEditRenderResults(pid, localMatches, query);
  }).then(function() {
    var sp = document.getElementById('rq-me-spinner-' + safePid);
    if (sp) sp.style.display = 'none';
  });
}

function _rqMatchEditRenderResults(pid, items, query) {
  var e = _rqMatchEdits[pid]; if (!e) return;
  e._lastResults = items;
  var safePid = pid.replace(/[^a-zA-Z0-9_-]/g, '');
  var box = document.getElementById('rq-me-results-' + safePid);
  if (!box) return;
  if (!items || !items.length) {
    var safeQ = (query||'').replace(/</g,'&lt;').replace(/"/g,'&quot;');
    var escQ  = (query||'').replace(/\\/g,'\\\\').replace(/'/g,"\\'");
    box.innerHTML = '<div class="rq-result-none">No match for "' + safeQ + '"</div>'
      + '<div class="rq-result-item" onclick="rqMatchEditCustom(\'' + safePid + '\',\'' + escQ + '\')" style="color:var(--accent);font-weight:600;">＋ Use "' + safeQ + '" as custom item</div>';
    box.style.display = 'flex';
    return;
  }
  box.innerHTML = items.map(function(item) {
    var meta = item.isParent
      ? (item.category||'') + ' · ' + (item.variantCount||'') + ' sizes'
      : (item.category||'') + (item.sku ? ' · ' + item.sku : '');
    var safeId = (item.id||'').replace(/'/g,'').replace(/\\/g,'\\\\');
    return '<div class="rq-result-item" onclick="rqMatchEditSelectId(\'' + safePid + '\',\'' + safeId + '\')">'
      + '<div><div class="rq-result-name">' + (item.name||'').replace(/</g,'&lt;') + '</div>'
      + '<div class="rq-result-meta">' + meta.replace(/</g,'&lt;') + '</div></div>'
      + '</div>';
  }).join('');
  box.style.display = 'flex';
}

function rqMatchEditSelectId(pid, itemId) {
  var e = _rqMatchEdits[pid]; if (!e) return;
  var item = (e._lastResults||[]).filter(function(it) { return it.id === itemId; })[0];
  if (!item) return;
  if (e.debounceTimer) clearTimeout(e.debounceTimer);
  delete _rqMatchEdits[pid];
  if (item.isParent) item = Object.assign({}, item, { selectedVariants: [] });
  _rqAmSet(pid, item);
  // No extra "pick sizes" step needed — _rqMatchRowInner now always renders
  // the size/quantity table directly for parent items.
}

function rqMatchEditCustom(pid, name) {
  var e = _rqMatchEdits[pid];
  if (e && e.debounceTimer) clearTimeout(e.debounceTimer);
  delete _rqMatchEdits[pid];
  _rqAmSet(pid, { id: 'custom-' + Date.now(), name: name, category: 'Custom', isParent: false, sku: '', isCustom: true });
}

// ── Sorted items ──────────────────────────────────────────────────────────────

function _rqSortedItems() {
  var items = itemsFor('restock').slice();
  items.sort(function(a, b) {
    var aRunning = !!_rqTimers[a.notionPageId];
    var bRunning = !!_rqTimers[b.notionPageId];
    if (aRunning !== bRunning) return aRunning ? -1 : 1;
    var aAssigned = !!(_rqMeta.assignees[a.notionPageId]);
    var bAssigned = !!(_rqMeta.assignees[b.notionPageId]);
    if (aAssigned !== bAssigned) return aAssigned ? -1 : 1;
    var ai = _rqMeta.order.indexOf(a.notionPageId);
    var bi = _rqMeta.order.indexOf(b.notionPageId);
    if (ai === -1) ai = 9999;
    if (bi === -1) bi = 9999;
    if (ai !== bi) return ai - bi;
    return (a.created || '').localeCompare(b.created || '');
  });
  return items;
}

function _rqPatch(pageId, fields) {
  return fetch('/api/notion-notes?pageId=' + encodeURIComponent(pageId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  }).catch(function() { toast('Failed to save', '⚠'); });
}

// ── Timer helpers ─────────────────────────────────────────────────────────────

function _rqShortName(text) {
  var idx = text.indexOf(' – ');  // ' – '
  return idx === -1 ? text : text.slice(0, idx).trim();
}

// Live stopwatch readout. Seconds matter here: the old minute-only format read
// "0m" for the whole of a session's first minute, which looks like a timer that
// never started. M:SS under an hour, H:MM:SS above — carrying the seconds past
// the hour mark too, so 1:00:00 can't be misread as one minute.
function _rqFmtElapsed(ms) {
  var total = Math.max(0, Math.floor(ms / 1000));
  var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  var pad = function(n) { return n < 10 ? '0' + n : '' + n; };
  return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
}

function _rqFmtTime(ms) {
  return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

// ── Break rule ──────────────────────────────────────────────────────────────
// A job whose actual worked time runs past an hour carries a 15-minute break.
// It is a FLOOR on the deduction, not an addition to it: a bench worker who
// paused for a real 25-minute break loses 25, not 40. Stacking it on top of a
// logged pause is the double-deduction this timer used to have.
//
// The threshold reads worked time (wall clock minus pauses), not the
// clock-to-clock span, so a 75-minute session with a 20-minute pause counts as
// 55 minutes of work and stays under the bar.
//
// Note the cliff this puts at the hour mark: a 61-minute job records 46 minutes
// and a 59-minute job records 59. That is inherent to a threshold rule.
//
// Mirrored in functions/api/square-sync.js (the reconcile Worker) and
// time-tracker.html — all three have to agree or the number moves on its own
// after the nightly sweep.
var _RQ_BREAK_MS       = 15 * 60 * 1000;
var _RQ_BREAK_AFTER_MS = 60 * 60 * 1000;

function _rqApplyBreak(wallMs, offBenchMs) {
  var workedMs = Math.max(0, wallMs - offBenchMs);
  if (workedMs <= _RQ_BREAK_AFTER_MS) return offBenchMs;
  return Math.min(wallMs, Math.max(offBenchMs, _RQ_BREAK_MS));
}

// What a session would record if it were stopped at stopMs. Pulled out of
// rqStopTimer so the implausible-duration guard can read the same figures the
// save will write — a guard computing the duration even slightly differently
// from the save is worse than no guard, because it still looks like protection.
// Needs nothing but the timer's own clock fields, so it can run at entry,
// before rqStopTimer starts mutating anything.
function _rqSessionSpan(t, stopMs) {
  var wallMs = Math.max(0, stopMs - t.startTime);
  // Bank an open pause span. _rqElapsedMs only freezes the readout at pausedAt,
  // so stopping while paused would otherwise lose the pause entirely once the
  // total is reframed as wall clock.
  var pausedMs = (t.pausedMs || 0) + (t.pausedAt ? Math.max(0, stopMs - t.pausedAt) : 0);
  pausedMs = Math.min(pausedMs, wallMs);
  // Off-bench time is everything the segments don't cover — clock-outs and
  // hand-pauses unioned exactly, since segmentsFor cut them against each other
  // rather than totalling them separately. Falls back to the pause aggregate
  // alone when there are no segments (non-punching assignee, or Square
  // unreachable), which is what this recorded before.
  //
  // Written into 'Clocked-Out Deducted (min)', which /api/square-sync treats as
  // a floor on its own recomputation. That is what keeps the union: the sweep
  // sees only Square's clock-outs, never a pause taken while clocked in, so
  // without the floor its next pass would hand those minutes back.
  var offBenchMs = pausedMs;
  if (_rqHasSegs(t)) offBenchMs = Math.max(offBenchMs, Math.max(0, wallMs - _rqSegBenchMsAt(t, stopMs)));
  offBenchMs = Math.min(offBenchMs, wallMs);
  var dedMs = _rqApplyBreak(wallMs, offBenchMs);
  return { wallMs: wallMs, pausedMs: offBenchMs, dedMs: dedMs, netMs: Math.max(0, wallMs - dedMs) };
}

// A timer still running from a previous day — or for more than half a day — is
// far more likely to be one somebody forgot to stop than real bench time. Say
// so on the card instead of quietly folding those hours into the session.
// Computed at render time from startTime, so it covers every way a timer comes
// back: reload, cross-device adopt, or a PWA tab waking after days asleep.
//
// With nothing stopping timers automatically any more, this banner is the only
// thing that flags one somebody forgot — worth keeping loud.
var _RQ_STALE_MS = 12 * 60 * 60 * 1000;

function _rqTimerIsStale(t) {
  if (!t || !t.startTime) return false;
  if (Date.now() - t.startTime > _RQ_STALE_MS) return true;
  return new Date(t.startTime).toDateString() !== new Date().toDateString();
}

function _rqStaleBannerHtml(t) {
  if (!t || !t.startTime) return '';
  var d = new Date(t.startTime);
  var lbl = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
          + ' at ' + _rqFmtTime(t.startTime);
  // Left over from the Square automation that used to refuse implausible
  // auto-saves: nothing sets this flag any more, but a timer held before that
  // was removed can still come back from KV, and it should still explain
  // itself rather than look like a stuck card. "adjust start" below fixes it.
  if (t.autoSaveHeld) {
    return '<div class="rq-timer-stale">⛔ Auto-save held — running since ' + lbl
         + ' would have recorded <strong>' + _rqFmtElapsed(_rqSessionSpan(t, t.pausedAt || Date.now()).netMs)
         + '</strong> of bench time. Fix the start time below, then Stop &amp; Save.</div>';
  }
  if (!_rqTimerIsStale(t)) return '';
  return '<div class="rq-timer-stale">⚠ Running since ' + lbl
       + ' — check the time before saving</div>';
}

// ── Bench segments on the running bar ───────────────────────────────────────
//
// The bar used to read "started 9:14 AM — 27h 12m", which is wall clock: a job
// carried across a lunch and a night showed every off-bench hour in the pill,
// while the save recorded seven. The number on screen and the number in the
// Production Report disagreed by a factor of four and neither was wrong.
//
// It now shows the spans that actually count — clocked in, not hand-paused —
// and totals those. Those spans come from Square's shift HISTORY, re-read on
// each repaint, not from a poll watching for punches as they happen. That
// distinction is the whole reason this can exist: a poll only runs in an open,
// awake tab, so an iPad asleep through lunch misses the clock-out and the
// clock-in both, and the earlier automation built on one had to be removed.
// Re-reading history has no such hole — waking the tab redraws the full span
// correctly however long it was asleep.
//
// Nothing here can end a session. The bar is a readout; only Stop & Save
// finalises, which is what makes a wrong or stale segment list a cosmetic
// problem that the next fetch fixes.

var _RQ_SEG_REFETCH_MS = 60000;   // don't re-hit Square more than once a minute per timer
var _rqSegExpanded = {};          // pid -> true when the operator opened a long history

// Fetch (and cache on the timer) the bench segments for one running timer.
// Failure is deliberately silent and leaves t.segs untouched: with no segments
// the bar falls back to the plain elapsed readout, which is exactly what a
// non-punching assignee gets, so an outage degrades to the old display rather
// than an error state on a card somebody is trying to work from.
function _rqFetchSegments(pid, force) {
  var t = _rqTimers[pid];
  if (!t || !t.employee || !t.employee.name) return;
  var now = Date.now();
  if (t.segsInFlight) return;
  if (!force && t.segsAt && (now - t.segsAt) < _RQ_SEG_REFETCH_MS) return;
  t.segsInFlight = true;
  fetch('/api/square-sync', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'segments',
      employee: t.employee.name,
      startTime: new Date(t.startTime).toISOString(),
      // Send the pause spans rather than letting the server guess: it has no
      // view of a pause somebody took while still clocked in.
      pauses: (t.pauses || []).map(function(p) { return { from: p.from, to: p.to }; })
    })
  })
    .then(function(r) { return r.ok ? r.json() : null; })
    .then(function(d) {
      t.segsInFlight = false;
      // Stamp the attempt, not just the success. The tick calls this every
      // second, so leaving segsAt unset on a failure would turn a Square
      // outage into one request per second per running timer — the rate limit
      // has to cover the failing case or it only works when nothing is wrong.
      t.segsAt = Date.now();
      if (!d || d.error) return;
      var was = JSON.stringify(t.segs || null);
      t.segs = d;
      // Repaint only on a real change. The fetch runs on a poll, and an
      // unconditional render would rebuild the notes textarea underneath
      // anyone typing in it (the same reason _rqPaintPauseState exists).
      if (JSON.stringify(d) !== was) restockQueueRender();
    })
    .catch(function() { t.segsInFlight = false; t.segsAt = Date.now(); });
}

// True when we have a usable segment view for this timer — i.e. the assignee
// punches in Square and the fetch has landed. Kyle and anyone Square doesn't
// know return punches:false, and every caller falls back from here.
function _rqHasSegs(t) {
  return !!(t && t.segs && t.segs.punches && Array.isArray(t.segs.segments));
}

// Bench milliseconds as of atMs, from the cached segments.
//
// The cache was built at segs.asOf, so a still-open tail has to be carried
// forward to atMs by hand — otherwise the total would freeze between the
// once-a-minute fetches and tick backwards relative to the clock. Only the tail
// is extrapolated, and only while Square says the shift is still open and no
// pause is currently running; every closed segment is used exactly as returned.
function _rqSegBenchMsAt(t, atMs) {
  var d = t.segs, total = 0;
  d.segments.forEach(function(s) { total += Math.max(0, s.to - s.from); });
  var last = d.segments[d.segments.length - 1];
  if (d.openEnd && !t.pausedAt && last && last.to >= (d.asOf - 1000) && atMs > last.to) {
    total += (atMs - last.to);
  }
  // A timer already running when spans shipped has pause MINUTES but no
  // timestamps, so the segments above could not be cut around them. Take the
  // aggregate off the total instead: the list can't show those gaps in the
  // right place, but the number stays honest, and it matches what the save
  // records for the same timer. Timers with spans skip this — subtracting
  // there would deduct the same pause twice.
  if (!Array.isArray(t.pauses) && (t.pausedMs || 0) > 0) total -= t.pausedMs;
  return Math.max(0, total);
}

function _rqSegDayLbl(ms) {
  return new Date(ms).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

// Is this segment the one still accruing right now?
function _rqSegIsLive(t, s, i) {
  return t.segs.openEnd && !t.pausedAt && i === t.segs.segments.length - 1
      && s.to >= (t.segs.asOf - 1000);
}

// Long histories collapse to the last few with a toggle — a job carried across
// a week is a dozen rows, which buries the Stop button below the fold on the
// iPad this is mostly used from.
var _RQ_SEG_COLLAPSE_TO = 3;

function _rqSegmentsHtml(pid, t) {
  var segs = t.segs.segments;
  if (!segs.length) {
    // Punches in Square, but wasn't clocked in for any of this timer's span —
    // a timer started before the shift, or one left running while off the clock.
    return '<div class="rq-seg-list"><div class="rq-seg-none">Not clocked in for any of this span — no bench time counted yet</div></div>';
  }

  var expanded = !!_rqSegExpanded[pid];
  var hidden = expanded ? 0 : Math.max(0, segs.length - _RQ_SEG_COLLAPSE_TO);
  var shown = hidden ? segs.slice(hidden) : segs;

  var rows = '', prevDay = null;
  // When rows are hidden the first visible day label can't be inferred from
  // what came before it, so seed the comparison from the last hidden segment.
  if (hidden) prevDay = _rqSegDayLbl(segs[hidden - 1].from);

  shown.forEach(function(s, i) {
    var idx = hidden + i;
    var day = _rqSegDayLbl(s.from);
    var live = _rqSegIsLive(t, s, idx);
    var endLbl = live ? '<span class="rq-seg-live">running</span>' : _rqFmtTime(s.to);
    var dur = _rqFmtElapsed(Math.max(0, (live ? Date.now() : s.to) - s.from));
    rows += '<div class="rq-seg-row' + (live ? ' rq-seg-row-live' : '') + '">'
          + '<span class="rq-seg-day">' + (day === prevDay ? '' : day) + '</span>'
          + '<span class="rq-seg-span">' + _rqFmtTime(s.from) + ' &ndash; ' + endLbl + '</span>'
          + '<span class="rq-seg-dur"' + (live ? ' id="rq-segdur-' + pid + '"' : '') + '>' + dur + '</span>'
          + '</div>';
    prevDay = day;
  });

  var toggle = '';
  if (hidden) {
    toggle = '<button class="rq-seg-more" onclick="rqToggleSegments(&quot;' + pid + '&quot;)">'
           + '+ ' + hidden + ' earlier ' + (hidden === 1 ? 'stretch' : 'stretches') + '</button>';
  } else if (expanded && segs.length > _RQ_SEG_COLLAPSE_TO) {
    toggle = '<button class="rq-seg-more" onclick="rqToggleSegments(&quot;' + pid + '&quot;)">&ndash; show less</button>';
  }

  return '<div class="rq-seg-list">' + toggle + rows + '</div>';
}

function rqToggleSegments(pid) {
  _rqSegExpanded[pid] = !_rqSegExpanded[pid];
  restockQueueRender();
}

// Stable per-browser id, so a device can tell which shared timers are ITS OWN
// (safe to re-assert) versus ones it merely received from another device
// (must never be re-pushed, or a stale zombie gets resurrected).
function _rqDeviceId() {
  var id = '';
  try { id = localStorage.getItem('sts-rq-device') || ''; } catch (e) {}
  if (!id) {
    id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try { localStorage.setItem('sts-rq-device', id); } catch (e) {}
  }
  return id;
}

function _rqTimerPayload(pid) {
  var t = _rqTimers[pid];
  if (!t) return null;
  return {
    startTime: t.startTime, employee: t.employee, sessionNotionPageId: t.sessionNotionPageId,
    itemText: t.itemText, items: t.items || null, richMatch: t.richMatch || null,
    deviceId: t.deviceId || null,
    pausedAt: t.pausedAt || null, pausedMs: t.pausedMs || 0,
    // Exact pause spans, not just the total. The bar draws them as gaps, and
    // the save unions them with the Square clock-outs instead of comparing two
    // aggregates (see segmentsFor in functions/api/square-sync.js). null on
    // timers started before this shipped, which falls back to pausedMs alone.
    pauses: t.pauses || null,
    // Carried, not set: only entries written before the Square automation was
    // removed have it, and they must keep round-tripping so the card explains
    // itself on every device rather than silently resuming.
    autoSaveHeld: !!t.autoSaveHeld,
  };
}

// Persist the full local view to localStorage only (device-local, for instant
// restore on reload). NEVER pushes the whole blob to KV — that was the clobber.
function _rqWriteLocal() {
  var state = {};
  Object.keys(_rqTimers).forEach(function(pid) { state[pid] = _rqTimerPayload(pid); });
  try { localStorage.setItem('sts_rqTimers', JSON.stringify(state)); } catch (e) {}
}

// Add/update ONE timer in the shared KV union (start or mid-run edit).
function _rqPersistTimer(pid) {
  _rqWriteLocal();
  var payload = _rqTimerPayload(pid);
  if (!payload) return;
  var obj = {}; obj[pid] = payload;
  fetch('/api/rq-timer-state', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upsert: obj }),
  }).catch(function() {});
}

// Remove ONE timer from the shared KV union (stop). Call AFTER deleting it
// from _rqTimers so _rqWriteLocal drops it from localStorage too.
function _rqUnpersistTimer(pid) {
  _rqWriteLocal();
  fetch('/api/rq-timer-state', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ remove: pid }),
  }).catch(function() {});
}

// ── Stopped-timer tombstones ────────────────────────────────────────────────
// A stopped timer used to be able to come straight back to life: rqStopTimer
// deletes it locally and fires a remove PUT, but that PUT swallows failures,
// and _rqReconcileTimers adopts ANY pid present on the server and not tracked
// locally. So an orphaned server copy — from a failed PUT, or merely from a
// reconcile GET that was already in flight when the stop landed — was re-adopted
// within 25s, carrying our own deviceId. The shift poll then owned it again,
// found the assignee still clocked out, and stopped it a second time: another
// session in the log, another "add to inventory?" prompt. Every 3 minutes,
// forever, and invisibly, because the stop had already deleted the queue card.
//
// The tombstone records the START TIME as well as the pid, so it suppresses one
// specific timer instance rather than the item. A genuinely new timer for the
// same item — restarted later, or started on the other device — has a different
// startTime and is adopted normally. A pid-only tombstone would make a
// two-device bench go blind to restarts of anything it had stopped.
var _RQ_STOPPED_KEY    = 'sts_rqStopped';
var _RQ_STOPPED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
var _rqStopped = {};

function _rqLoadStopped() {
  try { _rqStopped = JSON.parse(localStorage.getItem(_RQ_STOPPED_KEY) || '{}') || {}; }
  catch (e) { _rqStopped = {}; }
}

function _rqSaveStopped() {
  var cutoff = Date.now() - _RQ_STOPPED_TTL_MS;
  Object.keys(_rqStopped).forEach(function(pid) {
    if (!_rqStopped[pid] || _rqStopped[pid].at < cutoff) delete _rqStopped[pid];
  });
  try { localStorage.setItem(_RQ_STOPPED_KEY, JSON.stringify(_rqStopped)); } catch (e) {}
}

// Persisted, because the resurrection also happens across a reload: localStorage
// is clean by then (_rqWriteLocal dropped the pid), but the first reconcile
// after boot pulls the orphan back out of KV.
function _rqMarkStopped(pid, startTime) {
  _rqStopped[pid] = { at: Date.now(), startTime: startTime };
  _rqSaveStopped();
}

function _rqClearStopped(pid) {
  if (!_rqStopped[pid]) return;
  delete _rqStopped[pid];
  _rqSaveStopped();
}

// True when this exact timer instance was already stopped here.
function _rqWasStopped(pid, startTime) {
  var tomb = _rqStopped[pid];
  return !!(tomb && tomb.startTime === startTime);
}

function _rqRestoreTimers() {
  _rqLoadStopped();
  try {
    var saved = JSON.parse(localStorage.getItem('sts_rqTimers') || '{}');
    Object.keys(saved).forEach(function(pid) {
      var s = saved[pid];
      if (_rqTimers[pid]) return;
      _rqTimers[pid] = { startTime: s.startTime, employee: s.employee, sessionNotionPageId: s.sessionNotionPageId, itemText: s.itemText, items: s.items || null, richMatch: s.richMatch || null, deviceId: s.deviceId || null, pausedAt: s.pausedAt || null, pausedMs: s.pausedMs || 0, pauses: Array.isArray(s.pauses) ? s.pauses : null, autoSaveHeld: !!s.autoSaveHeld, notes: '', tickInterval: null };
      _rqStartTick(pid);
    });
  } catch (e) {}
  _rqReconcileTimers();
  _rqStartReconcilePoll();
  _rqCastLoad();
  Object.keys(_rqCastTimers).forEach(function(pid) { _rqCastStartTick(pid); });
}

// Pulls the shared KV union and reconciles it against our in-memory view.
// Runs once at boot (from _rqRestoreTimers) AND periodically thereafter (see
// _rqStartReconcilePoll below) so a stop or edit made on another device shows
// up here within one poll interval instead of only at next page load/reload.
//
//   - pid on server, not tracked locally             → adopt (another device
//                                                       started it since we
//                                                       last checked)
//   - pid tracked locally as OURS, missing on server → self-heal (re-push).
//                                                       Should be rare — we
//                                                       unpersist before
//                                                       deleting our own copy
//                                                       on a real stop — but
//                                                       covers a dropped PUT.
//   - pid tracked locally as FOREIGN, missing on server → the owning device
//                                                       stopped it — drop our
//                                                       copy too. We're a
//                                                       read-only relay for
//                                                       timers we didn't
//                                                       start, never the
//                                                       authority on them.
//   - pid tracked locally as FOREIGN, present but changed → refresh our copy
//                                                       (owner mid-run edit,
//                                                       e.g. size/qty or
//                                                       notion page linkup).
//                                                       Never done for OUR
//                                                       OWN timers — that
//                                                       would race our own
//                                                       in-flight edits
//                                                       against a poll that
//                                                       read a stale server
//                                                       copy moments before
//                                                       our own PUT landed.
function _rqReconcileTimers() {
  fetch('/api/rq-timer-state')
    .then(function(r) { return r.ok ? r.json() : null; })
    .then(function(serverState) {
      if (!serverState) return;
      var myId = _rqDeviceId();
      var changed = false;

      // Foreign timer removed remotely (owner stopped it) → drop locally.
      Object.keys(_rqTimers).forEach(function(pid) {
        var t = _rqTimers[pid];
        if (t.deviceId !== myId && !serverState[pid]) {
          clearInterval(t.tickInterval);
          delete _rqTimers[pid];
          changed = true;
        }
      });

      // Closed by the server sweep (/api/square-sync finalized a timer nobody
      // stopped — see its open-timer section). The sweep can't simply delete
      // the KV key: the self-heal below reads a missing key as "re-push mine",
      // which would resurrect the timer from the other side. So it leaves a
      // marker, and we finish the job locally — the Notion write is already
      // done, and there's no push prompt because nobody was at the bench to
      // enter piece counts.
      // Deliberately does NOT delete the marker. If the first device to see it
      // cleared the key, a device that hadn't polled yet would find its own
      // timer missing from KV and self-heal by re-pushing it — resurrecting the
      // session the sweep just closed. The marker expires on its own TTL
      // instead; the tombstone and the adopt guard below keep it inert until
      // then.
      Object.keys(serverState).forEach(function(pid) {
        if (!serverState[pid] || !serverState[pid].closed) return;
        var t = _rqTimers[pid];
        _rqMarkStopped(pid, t ? t.startTime : serverState[pid].startTime);
        if (!t) return;
        clearInterval(t.tickInterval);
        delete _rqTimers[pid];
        _rqDeleteItemByPid(pid);
        changed = true;
      });

      // Our own timer missing remotely → self-heal (re-assert), never resurrect
      // a timer we merely received from another device (handled above instead).
      Object.keys(_rqTimers).forEach(function(pid) {
        if (_rqTimers[pid].deviceId === myId && !serverState[pid]) _rqPersistTimer(pid);
      });

      // New timer from another device → adopt. But never re-adopt a timer this
      // device already stopped: that resurrects a session the queue has already
      // finished and re-fires the inventory prompt on a loop (see the tombstone
      // block above). Re-issuing the removal is the load-bearing half — a
      // remove PUT that failed leaves an orphan that would otherwise sit in KV
      // for its full 30-day TTL, re-adopted and re-suppressed on every poll.
      Object.keys(serverState).forEach(function(pid) {
        if (_rqTimers[pid]) return; // already tracked (ours or already-adopted)
        var s = serverState[pid];
        if (s.closed) return;       // finished by the server sweep, handled above
        if (_rqWasStopped(pid, s.startTime)) { _rqUnpersistTimer(pid); return; }
        _rqTimers[pid] = { startTime: s.startTime, employee: s.employee, sessionNotionPageId: s.sessionNotionPageId, itemText: s.itemText, items: s.items || null, richMatch: s.richMatch || null, deviceId: s.deviceId || null, pausedAt: s.pausedAt || null, pausedMs: s.pausedMs || 0, pauses: Array.isArray(s.pauses) ? s.pauses : null, autoSaveHeld: !!s.autoSaveHeld, notes: '', tickInterval: null };
        _rqStartTick(pid);
        changed = true;
      });

      // Foreign timer's fields changed remotely (owner mid-run edit) → refresh.
      Object.keys(_rqTimers).forEach(function(pid) {
        var t = _rqTimers[pid];
        if (t.deviceId === myId) return; // never clobber our own in-flight edits
        var s = serverState[pid];
        if (!s) return;
        var nextItems = JSON.stringify(s.items || null);
        var nextRich  = JSON.stringify(s.richMatch || null);
        if (nextItems !== JSON.stringify(t.items || null) || nextRich !== JSON.stringify(t.richMatch || null)
            || s.sessionNotionPageId !== t.sessionNotionPageId || s.itemText !== t.itemText
            || s.startTime !== t.startTime
            || (s.pausedAt || null) !== (t.pausedAt || null) || (s.pausedMs || 0) !== (t.pausedMs || 0)
            || JSON.stringify(s.pauses || null) !== JSON.stringify(t.pauses || null)
            || !!s.autoSaveHeld !== !!t.autoSaveHeld) {
          t.items = s.items || null;
          t.richMatch = s.richMatch || null;
          t.sessionNotionPageId = s.sessionNotionPageId;
          t.itemText = s.itemText;
          t.employee = s.employee;
          t.startTime = s.startTime;
          t.segs = null; t.segsAt = 0;
          t.pausedAt = s.pausedAt || null;
          t.pausedMs = s.pausedMs || 0;
          t.pauses = Array.isArray(s.pauses) ? s.pauses : null;
          t.autoSaveHeld = !!s.autoSaveHeld;
          changed = true;
        }
      });

      if (changed) restockQueueRender();
    })
    .catch(function() {});
}

// Started once (guarded) at first boot-time restore. 25s keeps the "another
// device stopped/edited this" gap tight without hammering KV — the restock
// queue is a short-lived working view someone is actively watching while a
// timer runs, not a background tab, so this cadence is cheap in practice.
var _rqReconcilePoll = null;
function _rqStartReconcilePoll() {
  if (_rqReconcilePoll) return;
  _rqReconcilePoll = setInterval(_rqReconcileTimers, 25000);
  // A tab coming back from sleep is exactly when the cached punch history is
  // most likely to be stale — and a whole shift may have been missed, not a
  // beat. Force past the rate limit, since the wake is the signal.
  document.addEventListener('visibilitychange', function() {
    if (document.visibilityState !== 'visible') return;
    _rqReconcileTimers();
    Object.keys(_rqTimers).forEach(function(pid) { _rqFetchSegments(pid, true); });
  });

}

// Working time for a timer: wall clock minus every completed pause span, and
// frozen at pausedAt while a pause is open. Clamped ≥ 0 so an adjust-start
// pushed past the pause moment can't render a negative elapsed.
function _rqElapsedMs(t) {
  return Math.max(0, (t.pausedAt || Date.now()) - t.startTime - (t.pausedMs || 0));
}

// The number in the pill. Bench time once Square can tell us which stretches
// the assignee was actually clocked in for, and plain elapsed otherwise — a
// non-punching assignee, a fetch that hasn't landed, or Square being down.
// Those fall back to exactly what the bar showed before segments existed.
function _rqTimerShownMs(t) {
  if (_rqHasSegs(t)) return _rqSegBenchMsAt(t, t.pausedAt || Date.now());
  return _rqElapsedMs(t);
}

// One tick per running timer, repainting the elapsed pill every second. The
// immediate paint matters after a render: restockQueueRender rebuilds the card,
// so the pill would otherwise sit blank until the first interval fired.
// (Was two near-identical functions differing only in that immediate paint.)
function _rqStartTick(pid) {
  var t = _rqTimers[pid];
  if (!t) return;
  clearInterval(t.tickInterval);
  var paint = function() {
    var el = document.getElementById('rq-elapsed-' + pid);
    if (el) el.textContent = _rqFmtElapsed(_rqTimerShownMs(t));
    // The open stretch's own duration, repainted in place for the same reason
    // the pill is: a full render would rebuild the notes textarea under anyone
    // typing in it.
    var sd = document.getElementById('rq-segdur-' + pid);
    if (sd && _rqHasSegs(t)) {
      var lastSeg = t.segs.segments[t.segs.segments.length - 1];
      if (lastSeg) sd.textContent = _rqFmtElapsed(Math.max(0, Date.now() - lastSeg.from));
    }
    // Re-read the punch history on the same beat. Rate-limited inside to one
    // Square call a minute per timer, and it is what makes an iPad that slept
    // through lunch redraw correctly the moment it wakes.
    _rqFetchSegments(pid);
  };
  paint();
  t.tickInterval = setInterval(paint, 1000);
}

function _rqRestartTicks() {
  Object.keys(_rqTimers).forEach(function(pid) { _rqStartTick(pid); });
}

// ── Queue render ──────────────────────────────────────────────────────────────

// True while the user is mid-interaction in the queue UI — a background
// refresh re-render would rebuild the DOM under their cursor (losing an open
// search dropdown, input focus, or half-typed note), so refresh waits.
function _rqRefreshBlocked() {
  if (Object.keys(_rqSetups).length || Object.keys(_rqMatchEdits).length) return true;
  if (_rqAddPendingMatch) return true;
  for (var pid in _rqEditMode) { if (_rqEditMode[pid]) return true; }
  var ae = document.activeElement;
  if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')
      && ae.closest && ae.closest('#rq-add-bar, #restock-queue-list')) return true;
  return false;
}

// An installed-PWA tab on a phone/iPad can sit suspended for days without
// ever reloading the page — without this, it would show whatever the shared
// stores held when it was first opened, forever. Re-render on wake; the
// staleness check inside restockQueueRender does the actual re-fetch.
document.addEventListener('visibilitychange', function() {
  if (document.visibilityState !== 'visible') return;
  var list = document.getElementById('restock-queue-list');
  if (!list || !list.offsetParent) return; // Restock Queue tab not currently shown
  restockQueueRender();
});

function restockQueueRender() {
  var list  = document.getElementById('restock-queue-list');
  var empty = document.getElementById('restock-queue-empty');
  if (!list) return;

  if (!_rqAmLoaded) { _rqAmLoad(); _rqAmLoaded = true; }

  if (!_rqMetaLoaded || !_rqSizesLoaded || !_rqNotesLoaded) {
    if (!_rqLoadingAll) {
      list.innerHTML = '<div style="padding:24px;text-align:center;color:var(--text3);font-size:13px;">Loading…</div>';
      list.style.display = 'flex';
      if (empty) empty.style.display = 'none';
      _rqLoadAll(restockQueueRender);
    }
    return;
  }

  // Data is loaded but may be stale — this render fires on every tab switch
  // and on visibilitychange, so quietly re-pull the shared stores when
  // they're over a minute old (keep showing the current data meanwhile; the
  // _rqLoadAll callback re-renders with whatever changed).
  if (_rqLastLoadTs && (Date.now() - _rqLastLoadTs > 60000) && !_rqLoadingAll && !_rqRefreshBlocked()) {
    _rqLoadAll(restockQueueRender);
  }

  // Queue items live in NOTES_DATA (loaded by loadNotes via /api/notion-notes,
  // a separate fetch from _rqLoadAll). Until it settles an empty list just
  // means "not loaded yet" — keep showing Loading… instead of the empty
  // message; loadNotes re-renders when it finishes.
  if (typeof _notesLoaded !== 'undefined' && !_notesLoaded) {
    list.innerHTML = '<div style="padding:24px;text-align:center;color:var(--text3);font-size:13px;">Loading…</div>';
    list.style.display = 'flex';
    if (empty) empty.style.display = 'none';
    return;
  }

  var items = _rqSortedItems();
  if (items.length === 0) {
    list.style.display = 'none';
    if (empty) empty.style.display = '';
    return;
  }
  if (empty) empty.style.display = 'none';
  list.style.display = 'flex';

  var PEOPLE = ['', 'Vanessa', 'Stevie', 'Kyle'];

  var firstUnassignedIdx = -1;
  for (var fi = 0; fi < items.length; fi++) {
    var fPid = items[fi].notionPageId || '';
    if (!(_rqMeta.assignees[fPid])) { firstUnassignedIdx = fi; break; }
  }

  list.innerHTML = items.map(function(item, idx) {
    var pid      = item.notionPageId || '';
    var assignee = (pid && _rqMeta.assignees[pid]) || '';
    var timer    = pid ? _rqTimers[pid] : null;
    var isRunning = !!timer;
    var isSetup  = pid ? !!_rqSetups[pid] : false;
    var cls      = assignee ? ' rq-' + assignee.toLowerCase() : '';
    var isUrgent = !!(pid && _rqUrgent[pid]);
    var itemCls  = ((isRunning || isSetup) ? ' rq-active' : '') + (isUrgent ? ' rq-urgent' : '');
    var textCls  = item.done ? ' rq-done' : '';
    var shortText = _rqShortName(item.text);
    var safeText  = shortText.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/'/g,'&#39;');
    var safePid  = pid.replace(/'/g, '');
    var isFirst  = idx === 0;
    var isLast   = idx === items.length - 1;
    var isFirstUnassigned = !assignee && idx === firstUnassignedIdx;

    var startDisabled = !pid || !assignee || isRunning || isSetup;
    var startTitle    = !pid ? 'Saving…' : !assignee ? 'Assign first' : isRunning ? 'Running' : 'Start timer';
    var startOnclick  = startDisabled ? '' : 'onclick="rqStartTimer(\'' + safePid + '\',\'' + safeText.replace(/'/g, "\\'") + '\',\'' + assignee + '\')"';

    var castTimer   = pid ? _rqCastTimers[pid] : null;
    var castRunning = !!castTimer;
    var showCastBtn = pid && _rqIsCastingItem(item);
    var castLogOpen = pid ? !!_rqCastLogOpen[pid] : false;
    var castPending = pid ? _rqCastPendingSave[pid] : null;
    var castHtml = '';
    if (showCastBtn && !castRunning && !castPending) {
      castHtml = '<button class="rq-cast-btn" onclick="rqStartCastTimer(\'' + safePid + '\')" title="Time a casting session for this piece">🔥 Cast</button>'
        + '<button class="rq-adjust-link" onclick="rq' + (castLogOpen ? 'CancelCastLog' : 'OpenCastLog') + '(\'' + safePid + '\')" title="Log a casting session that already happened">' + (castLogOpen ? 'cancel' : '+ past time') + '</button>';
    } else if (castRunning) {
      castHtml = '<button class="rq-cast-btn rq-cast-running" id="rq-cast-btn-' + safePid + '" onclick="rqToggleCastPause(\'' + safePid + '\')" title="' + (castTimer.pausedAt ? 'Paused — click to resume' : 'Casting… click to pause') + '">' + _rqCastBtnLabel(castTimer) + '</button>'
        + '<button class="rq-cast-stop-btn" onclick="rqStopCastTimer(\'' + safePid + '\')" title="Stop casting timer and save to notes">Stop</button>';
    }

    var castLogPanel = '';
    if (castLogOpen) {
      castLogPanel = '<div class="rq-cast-log-panel">'
        + '<span class="rq-cast-log-title">🔥 Log past casting time</span>'
        + '<input type="number" min="1" step="1" class="rq-adjust-input rq-cast-log-min" id="rq-cast-log-min-' + safePid + '" placeholder="minutes" onkeydown="if(event.key===\'Enter\')rqSaveCastLog(\'' + safePid + '\')">'
        + '<input type="date" class="rq-adjust-input" id="rq-cast-log-date-' + safePid + '" value="' + new Date().toISOString().slice(0, 10) + '">'
        + _rqCastYieldInputsHtml('rq-cast-log-' + safePid + '-')
        + '<button class="rq-save-note-btn" onclick="rqSaveCastLog(\'' + safePid + '\')">Save</button>'
        + '<button class="rq-setup-cancel-btn" onclick="rqCancelCastLog(\'' + safePid + '\')">Cancel</button>'
        + '</div>';
    }

    var castFinishPanel = '';
    if (castPending) {
      castFinishPanel = '<div class="rq-cast-log-panel">'
        + '<span class="rq-cast-log-title">🔥 Casting stopped — ' + castPending.mins + ' min. Log yield (optional):</span>'
        + _rqCastYieldInputsHtml('rq-cast-finish-' + safePid + '-')
        + '<button class="rq-save-note-btn" onclick="rqFinishCastSave(\'' + safePid + '\')">Save</button>'
        + '</div>';
    }

    var match = pid ? _rqAutoMatches[pid] : null;
    var canExpand = pid && !isRunning && !isSetup;
    var expanded  = canExpand && !!_rqExpanded[pid];
    var editing   = expanded && !!_rqEditMode[pid];
    var safeTextAttr = shortText.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    var note = pid ? (_rqNotes[pid] || '') : '';

    var mainRow = '<div class="rq-item-row' + (canExpand ? ' rq-item-row-clickable' : '') + '"'
      + (canExpand ? ' onclick="rqRowClick(event,\'' + safePid + '\')"' : '') + '>'
      + (isRunning || isSetup ? '' :
          '<span class="rq-arrows">'
          + (!assignee ? '<button class="rq-arrow" onclick="rqMoveToTop(' + idx + ')" ' + (isFirstUnassigned ? 'disabled' : '') + ' title="Move to top">⇈</button>' : '')
          + '<button class="rq-arrow" onclick="rqMove(' + idx + ',-1)" ' + (isFirst ? 'disabled' : '') + ' title="Move up">▲</button>'
          + '<button class="rq-arrow" onclick="rqMove(' + idx + ',1)"  ' + (isLast  ? 'disabled' : '') + ' title="Move down">▼</button>'
          + '</span>'
        )
      + '<span class="rq-rank">' + (idx + 1) + '</span>'
      + (canExpand ? '<span class="rq-expand-caret">' + (expanded ? '▾' : '▸') + '</span>' : '')
      + '<span class="rq-text' + textCls + '">' + safeText + (note ? ' <span class="rq-note-flag" title="Has a note">📝</span>' : '') + '</span>'
      + '<div class="rq-item-controls">'
      + (pid ? '<button class="rq-urgent-btn' + (isUrgent ? ' rq-urgent-on' : '') + '" onclick="rqToggleUrgent(\'' + safePid + '\')" title="' + (isUrgent ? 'Urgent — click to clear' : 'Mark as urgent') + '" aria-pressed="' + isUrgent + '">!</button>' : '')
      + '<button class="rq-start-btn" ' + startOnclick + (startDisabled ? ' disabled' : '') + ' title="' + startTitle + '">⏱</button>'
      + castHtml
      + '<select class="rq-assignee' + cls + '" onchange="rqSetAssignee(this,' + idx + ')">'
      + PEOPLE.map(function(p) {
          return '<option value="' + p + '"' + (assignee === p ? ' selected' : '') + '>' + (p || '— unassigned —') + '</option>';
        }).join('')
      + '</select>'
      + '<span class="rq-del" onclick="rqDeleteItem(' + idx + ',this)" title="Remove">×</span>'
      + '</div>'
      + '</div>';

    var safeNoteAttr = note.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    var safeNoteHtml = _rqEsc(note);

    var canSplit  = expanded && _rqCanSplit(pid, match);
    var splitOpen = expanded && !!_rqSplitOpen[pid];
    var splitBtn  = canSplit
      ? '<button class="rq-split-btn" onclick="rqOpenSplit(\'' + safePid + '\')" title="Break this into smaller batches">✂ Split into batches</button>'
      : '';

    var printBtn = pid
      ? '<button class="rq-print-btn" onclick="rqPrintItem(\'' + safePid + '\')" title="Print what needs to be made">🖨 Print</button>'
      : '';

    var matchRow = '';
    if (expanded) {
      if (editing) {
        matchRow = '<div class="rq-expand-panel">'
          + '<div class="rq-edit-title-row">'
          + '<input type="text" class="rq-edit-title-input" value="' + safeTextAttr + '"'
          + ' onchange="rqSaveTitleInput(this,' + idx + ')" onkeydown="if(event.key===\'Enter\')this.blur()">'
          + '</div>'
          + '<div class="rq-match-row" id="rq-match-row-' + safePid + '">' + _rqMatchRowInner(pid) + '</div>'
          + '<textarea class="rq-note-textarea" placeholder="Add a note… (handy for items not in Square)"'
          + ' onchange="rqSetNote(\'' + safePid + '\',this.value)">' + safeNoteAttr + '</textarea>'
          + '<div class="rq-panel-actions">'
          + '<button class="rq-edit-done-btn" onclick="rqExitEditMode(\'' + safePid + '\')">✓ Done editing</button>'
          + splitBtn
          + printBtn
          + '</div>'
          + (splitOpen ? _rqSplitPanelHtml(pid, match) : '')
          + '</div>';
      } else {
        matchRow = '<div class="rq-expand-panel">'
          + _rqReadSummaryHtml(match)
          + (note ? '<div class="rq-note-display">📝 ' + safeNoteHtml + '</div>' : '')
          + '<div class="rq-panel-actions">'
          + '<button class="rq-edit-btn" onclick="rqEnterEditMode(\'' + safePid + '\')">✎ Edit</button>'
          + splitBtn
          + printBtn
          + '</div>'
          + (splitOpen ? _rqSplitPanelHtml(pid, match) : '')
          + '</div>';
      }
    }

    var timerPanel = '';
    if (isRunning) {
      var isPaused = !!timer.pausedAt;
      var hasSegs = _rqHasSegs(timer);
      // Keep the cached segments warm while the card is on screen. Cheap: the
      // fetch rate-limits itself to once a minute per timer.
      _rqFetchSegments(safePid);
      var elapsed = _rqFmtElapsed(_rqTimerShownMs(timer));
      var startLbl = _rqFmtTime(timer.startTime);
      // The listing's own title, not the Square item's name. Three listings can
      // share one Square parent — Silver, Gold Fill, and both — and the whole
      // point of naming them apart is to tell their timers apart. The Square
      // item is still named on the ✓ match line just below.
      var itemLbl = shortText || (timer.items && timer.items[0] ? timer.items[0].name : (timer.itemText || ''));
      timerPanel = '<div class="rq-timer-panel">'
        + _rqStaleBannerHtml(timer)
        + '<div class="rq-timer-running-row">'
        + '<span class="rq-timer-dot' + (isPaused ? ' rq-dot-paused' : '') + '" id="rq-dot-' + safePid + '"></span>'
        + '<span class="rq-timer-emp">' + (timer.employee.name || '') + '</span>'
        + (itemLbl ? '<span class="rq-timer-meta" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + itemLbl.replace(/</g,'&lt;') + '</span>' : '')
        + (hasSegs ? '<span class="rq-timer-meta">bench</span>'
                   : '<span class="rq-timer-meta">started <span id="rq-startlbl-' + safePid + '">' + startLbl + '</span></span>')
        + '<span class="rq-timer-elapsed" id="rq-elapsed-' + safePid + '">' + elapsed + '</span>'
        + '<button class="rq-pause-btn" onclick="rqTogglePauseTimer(\'' + safePid + '\')" id="rq-pause-' + safePid + '">' + (isPaused ? 'Resume' : 'Pause') + '</button>'
        + '<button class="rq-stop-btn" onclick="rqStopTimer(\'' + safePid + '\')" id="rq-stop-' + safePid + '">Stop &amp; Save</button>'
        + '</div>'
        + (hasSegs ? _rqSegmentsHtml(safePid, timer) : '')
        + _rqTimerSizesHtml(safePid, timer.richMatch || match)
        + _rqTimerPiecesInputsHtml(safePid, timer)
        + _rqChainLineHtml(safePid, timer)
        + '<div style="display:flex;align-items:center;gap:14px;margin-top:2px;">'
        + '<button class="rq-timer-notes-toggle" onclick="rqToggleTimerNotes(\'' + safePid + '\')">▾ notes</button>'
        + '<button class="rq-adjust-link" onclick="rqToggleAdjustStart(\'' + safePid + '\')">✎ adjust start</button>'
        + printBtn
        + '</div>'
        + '<div class="rq-adjust-panel" id="rq-adjust-' + safePid + '">'
        + '<input type="datetime-local" class="rq-adjust-input" id="rq-adjust-input-' + safePid + '">'
        + '<button class="rq-save-note-btn" onclick="rqApplyAdjustStart(\'' + safePid + '\')">Update</button>'
        + '</div>'
        + '<div class="rq-timer-notes-wrap" id="rq-notesarea-' + safePid + '">'
        + '<textarea class="rq-timer-notes-area" id="rq-notes-' + safePid + '" placeholder="Optional notes…"></textarea>'
        + '<button class="rq-save-note-btn" onclick="rqSaveTimerNote(\'' + safePid + '\')">Save note</button>'
        + '</div>'
        + '</div>';
    }

    var setupPanel = '';
    if (isSetup && !isRunning) {
      var setup = _rqSetups[pid];
      var startVal = _rqToDateTimeLocal(setup.startTimeMs || Date.now());
      var canStart = setup.selectedItems.length > 0;
      setupPanel = '<div class="rq-setup-panel">'
        + '<div class="rq-setup-search-wrap">'
        + '<span class="rq-setup-search-icon">⌕</span>'
        + '<input type="text" class="rq-setup-search-input" id="rq-srch-' + safePid + '" placeholder="Search Square catalog…" autocomplete="off"'
        + ' oninput="rqSearchInput(\'' + safePid + '\',this.value)">'
        + '<div class="rq-setup-spinner" id="rq-spinner-' + safePid + '"></div>'
        + '</div>'
        + '<div class="rq-setup-results" id="rq-results-' + safePid + '"></div>'
        + '<div id="rq-selected-' + safePid + '">' + _rqSelectedHTML(pid) + '</div>'
        + '<div class="rq-setup-footer">'
        + '<input type="datetime-local" class="rq-adjust-input" id="rq-sstart-' + safePid + '" value="' + startVal + '" onchange="rqSetupStartChange(\'' + safePid + '\',this.value)">'
        + printBtn
        + '<button class="rq-setup-cancel-btn" onclick="rqCancelSetup(\'' + safePid + '\')">Cancel</button>'
        + '<button class="rq-start-confirm-btn" id="rq-confirm-' + safePid + '" onclick="rqStartTimerConfirm(\'' + safePid + '\')"' + (canStart ? '' : ' disabled') + '>▶ Start Timer</button>'
        + '</div>'
        + '</div>';
    }

    return '<div class="rq-item' + itemCls + '" id="rq-item-' + idx + '">' + mainRow + matchRow + timerPanel + castLogPanel + castFinishPanel + setupPanel + '</div>';
  }).join('');

  // Trigger auto-match for items not yet cached. This used to stagger each
  // item with setTimeout(fn, i*200) — but mobile browsers throttle timers
  // hard once a tab is backgrounded/screen-locked, so an item far enough
  // down the queue could simply never get its turn if the user glanced away.
  // A small-concurrency promise queue isn't timer-based, so once a job has
  // actually started its fetch is not subject to that throttling.
  var _rqAmPending = [];
  items.forEach(function(item) {
    var pid = item.notionPageId;
    if (!pid || _rqTimers[pid] || _rqSetups[pid]) return;
    if (_rqAutoMatches[pid] !== undefined) return;
    _rqAutoMatches[pid] = '_loading_'; // claim immediately so a later render doesn't enqueue it twice
    _rqUpdateMatchRow(pid);
    _rqAmPending.push({ pid: pid, text: item.text });
  });
  _rqRunAutoMatchQueue(_rqAmPending);

  _rqFetchInvCounts(); // debounced; re-collects ids for any newly-matched items each time it's called

  _rqRestartTicks();
  Object.keys(_rqSetups).forEach(function(pid) {
    var s = _rqSetups[pid];
    var inp = document.getElementById('rq-srch-' + pid);
    if (inp && s.query) { inp.value = s.query; }
    if (s._lastResults && s._lastResults.length) _rqRenderResults(pid, s._lastResults, s.query);
  });
}

// ── Print make-list ───────────────────────────────────────────────────────────
// A paper copy of what a card (or everything assigned to one person) needs
// made: every size with its quantity and a box to tick off at the bench.

// The Square item(s) a card currently stands for. Mid-setup and mid-run the
// live quantities sit on the setup/timer, not in _rqAutoMatches (which holds a
// flattened placeholder then) — same precedence the on-screen panels use.
function _rqPrintMatches(pid) {
  var setup = _rqSetups[pid];
  if (setup && setup.selectedItems.length) return setup.selectedItems;
  var timer = _rqTimers[pid];
  if (timer && timer.richMatch) return [timer.richMatch];
  if (timer && timer.items && timer.items.length) return timer.items;
  var match = _rqAutoMatches[pid];
  return match && typeof match === 'object' ? [match] : [];
}

// [{ heading, rows: [{ label, qty }] }] for one card, one group per metal.
// Sizes with no recognizable metal still get a group — dropping them would
// print a list that is silently short.
function _rqPrintGroups(item) {
  var pid = item.notionPageId;
  var matches = _rqPrintMatches(pid);
  var groups = [];
  matches.forEach(function(match) {
    var sel = _rqSelectedVariantsFor(pid, match);
    if (!sel.length) return;
    var prefix = matches.length > 1 ? (match.name || '') : '';
    var stoneList = _rqStoneOptionsFor(match);
    var grouping = _rqGroupVariantsByMetal(sel);
    // One size per metal: a heading over every single row just says it twice.
    if (grouping && grouping.rows.every(function(r) {
      return grouping.rows.filter(function(o) { return o.metal === r.metal; }).length === 1;
    })) grouping = null;
    var rows = grouping ? grouping.rows : sel.map(function(v) { return { variant: v, metal: null, label: v.name || '' }; });
    var byMetal = {};
    rows.forEach(function(r) {
      var metal = r.metal ? _rqMetalDisplay(r.metal) : '';
      var key = 'm:' + metal;
      if (!byMetal[key]) {
        byMetal[key] = { heading: [prefix, metal || (grouping ? 'Other' : '')].filter(Boolean).join(' – '), rows: [] };
        groups.push(byMetal[key]);
      }
      var idx = r.variant.stoneIdx;
      var stone = stoneList && idx !== undefined && idx !== null ? stoneList[idx] : null;
      byMetal[key].rows.push({ label: r.label + (stone ? ' · ' + stone.name : ''), qty: r.variant.qty || 1 });
    });
  });
  if (!groups.length && !matches.length) {
    // Not matched to Square: the sizes may still be written in the title.
    var parsed = _rqParseSizesFromText(item.text);
    if (parsed) groups.push({ heading: '', rows: parsed.map(function(s) { return { label: s.name, qty: s.qty || 1 }; }) });
  }
  return groups;
}

function _rqPrintItemHtml(item) {
  var pid = item.notionPageId;
  var groups = _rqPrintGroups(item);
  var note = _rqNotes[pid] || '';
  var total = 0;
  var body = groups.map(function(g) {
    var sub = _rqUnitTotal(g.rows);
    total += sub;
    return '<div class="group">'
      + (g.heading ? '<h3>' + _rqEsc(g.heading) + (groups.length > 1 ? ' <span>' + sub + ' pcs</span>' : '') + '</h3>' : '')
      + '<div class="rows' + (g.rows.length > 8 ? ' two' : '') + '">'
      + g.rows.map(function(r) {
          return '<div class="row"><i class="box"></i><span class="size">' + _rqEsc(r.label) + '</span><b>' + r.qty + '</b></div>';
        }).join('')
      + '</div></div>';
  }).join('');
  if (!groups.length) body = '<div class="row"><i class="box"></i><span class="size">Quantity not set in the queue</span><b class="blank"></b></div>';
  return '<section>'
    + '<h2><span>' + _rqEsc(_rqShortName(item.text || '')) + (_rqUrgent[pid] ? ' <em>URGENT</em>' : '') + '</span>'
    + (total ? '<span class="total">' + total + ' pcs</span>' : '') + '</h2>'
    + body
    + (note ? '<p class="note">Note: ' + _rqEsc(note) + '</p>' : '')
    + '</section>';
}

function _rqPrintItems(items, who) {
  // A card still being matched has no sizes yet and would print as "not set".
  if (items.some(function(i) { return _rqAutoMatches[i.notionPageId] === '_loading_' && !_rqPrintMatches(i.notionPageId).length; })) {
    toast('Sizes are still loading — try again in a moment', '⚠');
    return;
  }
  var w = window.open('', '_blank');
  if (!w) { toast('Allow pop-ups for this site to print', '⚠'); return; }
  var date = new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  w.document.write('<!DOCTYPE html><html><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Restock – ' + _rqEsc(who) + '</title><style>'
    + '@page{margin:0.5in}*{box-sizing:border-box}'
    + 'body{font:14px/1.35 Arial,Helvetica,sans-serif;color:#000;background:#fff;margin:0 auto;padding:16px;max-width:7.5in}'
    + 'header{display:flex;justify-content:space-between;align-items:baseline;gap:16px;border-bottom:2px solid #000;padding-bottom:6px}'
    + 'h1{font-size:20px;margin:0}section{margin-top:18px}'
    + 'h2{display:flex;justify-content:space-between;gap:12px;font-size:17px;margin:0 0 4px;break-after:avoid}'
    + 'h2 em{font-size:11px;font-style:normal;border:1.5px solid #000;padding:1px 5px;vertical-align:middle}'
    + '.total{white-space:nowrap}h3{font-size:13px;margin:8px 0 2px;break-after:avoid}h3 span{font-weight:400}'
    + '.rows.two{columns:2;column-gap:32px}'
    + '.row{display:flex;align-items:center;gap:10px;padding:5px 0;border-bottom:1px solid #bbb;break-inside:avoid}'
    + '.box{width:14px;height:14px;border:1.5px solid #000;flex:none}.size{flex:1}.row b{font-size:16px}'
    + '.blank{width:48px;height:18px;border-bottom:1.5px solid #000}.note{margin:6px 0 0;white-space:pre-wrap}'
    + 'button{font:inherit;padding:8px 16px;margin-bottom:14px}@media print{button{display:none}body{padding:0}}'
    + '</style></head><body><button onclick="window.print()">Print</button>'
    + '<header><h1>Restock – ' + _rqEsc(who) + '</h1><span>' + date + '</span></header>'
    + items.map(_rqPrintItemHtml).join('')
    + '</body></html>');
  w.document.close();
  w.focus();
  setTimeout(function() { if (!w.closed) w.print(); }, 250);
}

function rqPrintItem(pid) {
  var item = _rqSortedItems().filter(function(i) { return i.notionPageId === pid; })[0];
  if (item) _rqPrintItems([item], _rqMeta.assignees[pid] || 'Unassigned');
}

// Header button: everything assigned to the person picked beside it.
function rqPrintPerson() {
  var sel = document.getElementById('rq-print-person');
  var who = sel ? sel.value : '';
  if (!who) { toast('Choose whose list to print', '⚠'); return; }
  var items = _rqSortedItems().filter(function(i) {
    return i.notionPageId && !i.done && _rqMeta.assignees[i.notionPageId] === who;
  });
  if (!items.length) { toast('Nothing is assigned to ' + who, '⚠'); return; }
  _rqPrintItems(items, who);
}

// ── Timer start / stop ────────────────────────────────────────────────────────

function rqStartTimer(pid, itemText, assigneeName) {
  if (!pid || !assigneeName) { toast('Assign first', '⚠'); return; }
  if (_rqTimers[pid] || _rqSetups[pid]) return;
  var cached = _rqAutoMatches[pid];
  var preSelected = [];
  if (cached && typeof cached === 'object') {
    // Total pieces is already known from the sizes table — no need to ask
    // the employee to retype it when the timer stops. Keep the item's
    // real shape (isParent/selectedVariants) intact rather than flattening
    // sizes into a comma-joined name string, so the setup panel and timer
    // panel can render the same vertical sizes list the regular bars use.
    var totalQty = (cached.isParent && cached.selectedVariants)
      ? cached.selectedVariants.reduce(function(sum, v) { return sum + (v.qty || 0); }, 0) : 0;
    preSelected = [Object.assign({}, cached, { pieces: totalQty || null })];
  }
  // Keep a dedicated reference to the rich match for the duration of the
  // run (read/written by _rqMatchRowInner and rqSetInlineVariantQty while
  // a timer is active, then reconciled back into _rqAutoMatches on stop).
  var richMatch = (cached && typeof cached === 'object' && cached.isParent) ? cached : null;
  _rqSetups[pid] = { selectedItems: preSelected, query: preSelected.length ? '' : (itemText || ''), debounceTimer: null, startTimeMs: Date.now(), _lastResults: null, richMatch: richMatch };
  restockQueueRender();
  // Auto-search only if no pre-match
  if (!preSelected.length) {
    setTimeout(function() { if (_rqSetups[pid]) _rqSearchCatalog(pid, itemText || '', true); }, 80);
  }
}

// ── Casting Time (melt/pour timer for listings with a cast element) ─────────
// Casting is done in its own batch/session at the bench, separate from the
// regular restock work timer above. Kyle maintains this list of Square item
// names (or unique substrings of the queue row's text) that need a cast-time
// button — edit here to add/remove eligible listings.
var _RQ_CASTING_ITEMS = [
  'Owl Ring',
  'Crow Ring',
  'Crow Necklace',
  'Luna Moth Necklace',
  'Luna Moth Ring',
];

function _rqIsCastingItem(item) {
  var text = ((item && item.text) || '').toLowerCase();
  return !!text && _RQ_CASTING_ITEMS.some(function(name) {
    return text.indexOf(String(name).toLowerCase()) !== -1;
  });
}

function _rqCastLoad() {
  try { _rqCastTimers = JSON.parse(localStorage.getItem('sts-rq-cast-timers') || '{}'); }
  catch (e) { _rqCastTimers = {}; }
}
function _rqCastSave() {
  // tickInterval is a live handle, not serializable — strip it before persisting
  var out = {};
  Object.keys(_rqCastTimers).forEach(function(pid) {
    var t = _rqCastTimers[pid];
    out[pid] = { startTime: t.startTime, pausedAt: t.pausedAt, pausedMs: t.pausedMs || 0 };
  });
  try { localStorage.setItem('sts-rq-cast-timers', JSON.stringify(out)); } catch (e) {}
}

function _rqCastBtnLabel(t) {
  return (t.pausedAt ? '⏸ ' : '🔥 ') + _rqFmtElapsed(_rqElapsedMs(t));
}

function _rqCastStartTick(pid) {
  var t = _rqCastTimers[pid];
  if (!t) return;
  clearInterval(t.tickInterval);
  t.tickInterval = setInterval(function() {
    var btn = document.getElementById('rq-cast-btn-' + pid);
    if (btn) btn.textContent = _rqCastBtnLabel(t);
  }, 1000);
}

function rqStartCastTimer(pid) {
  if (!pid || _rqCastTimers[pid] || _rqCastPendingSave[pid]) return;
  _rqCastTimers[pid] = { startTime: Date.now(), pausedAt: null, pausedMs: 0 };
  _rqCastSave();
  restockQueueRender();
  _rqCastStartTick(pid);
}

function rqToggleCastPause(pid) {
  var t = _rqCastTimers[pid];
  if (!t) return;
  if (t.pausedAt) { t.pausedMs = (t.pausedMs || 0) + (Date.now() - t.pausedAt); t.pausedAt = null; }
  else { t.pausedAt = Date.now(); }
  _rqCastSave();
  var btn = document.getElementById('rq-cast-btn-' + pid);
  if (btn) btn.textContent = _rqCastBtnLabel(t);
}

// yieldInfo = { run, failed, usable } — any field may be omitted (left blank by the employee)
function _rqAppendCastNote(pid, mins, suffix, yieldInfo) {
  var line = '🔥 Casting: ' + mins + ' min';
  if (yieldInfo) {
    var parts = [];
    if (yieldInfo.run    != null) parts.push(yieldInfo.run + ' run');
    if (yieldInfo.failed != null) parts.push(yieldInfo.failed + ' failed');
    if (yieldInfo.usable != null) parts.push(yieldInfo.usable + ' usable');
    if (parts.length) line += ' — ' + parts.join(', ');
  }
  line += ' (' + suffix + ')';
  var existing = _rqNotes[pid] || '';
  rqSetNote(pid, existing ? existing + '\n' + line : line);
}

// Reads the three optional yield number inputs sharing a common id prefix
// (e.g. 'rq-cast-log-' + pid + 'run'/'fail'/'usable'); blank inputs stay null.
function _rqReadCastYield(prefix) {
  var runEl = document.getElementById(prefix + 'run');
  var failEl = document.getElementById(prefix + 'fail');
  var usableEl = document.getElementById(prefix + 'usable');
  var run    = runEl    && runEl.value    !== '' ? Math.max(0, Math.round(parseFloat(runEl.value)))    : null;
  var failed = failEl   && failEl.value   !== '' ? Math.max(0, Math.round(parseFloat(failEl.value)))   : null;
  var usable = usableEl && usableEl.value !== '' ? Math.max(0, Math.round(parseFloat(usableEl.value))) : null;
  if (run == null && failed == null && usable == null) return null;
  return { run: run, failed: failed, usable: usable };
}

// Auto-fills "usable" from run − failed once both are entered, without
// clobbering a value the employee already typed into usable themselves.
function _rqCastAutoUsable(prefix) {
  var usableEl = document.getElementById(prefix + 'usable');
  if (!usableEl || usableEl.value !== '') return;
  var runEl = document.getElementById(prefix + 'run');
  var failEl = document.getElementById(prefix + 'fail');
  var run = runEl ? parseFloat(runEl.value) : NaN;
  var fail = failEl ? parseFloat(failEl.value) : NaN;
  if (!isNaN(run) && !isNaN(fail)) usableEl.value = Math.max(0, Math.round(run - fail));
}

function _rqCastYieldInputsHtml(prefix) {
  return '<input type="number" min="0" step="1" class="rq-adjust-input rq-cast-log-min" id="' + prefix + 'run" placeholder="run" oninput="_rqCastAutoUsable(\'' + prefix + '\')">'
    + '<input type="number" min="0" step="1" class="rq-adjust-input rq-cast-log-min" id="' + prefix + 'fail" placeholder="failed" oninput="_rqCastAutoUsable(\'' + prefix + '\')">'
    + '<input type="number" min="0" step="1" class="rq-adjust-input rq-cast-log-min" id="' + prefix + 'usable" placeholder="usable">';
}

// Timer stop is now a two-step flow: stop freezes the elapsed minutes, then
// the employee gets a moment to log run/failed/usable counts before the
// note is actually written (see rqFinishCastSave).
var _rqCastPendingSave = {}; // { [pid]: { mins } }

function rqStopCastTimer(pid) {
  var t = _rqCastTimers[pid];
  if (!t) return;
  clearInterval(t.tickInterval);
  var mins = Math.max(1, Math.round(_rqElapsedMs(t) / 60000));
  delete _rqCastTimers[pid];
  _rqCastSave();
  _rqCastPendingSave[pid] = { mins: mins };
  restockQueueRender();
  var input = document.getElementById('rq-cast-finish-' + pid + '-run');
  if (input) input.focus();
}

function rqFinishCastSave(pid) {
  var pending = _rqCastPendingSave[pid];
  if (!pending) return;
  var yieldInfo = _rqReadCastYield('rq-cast-finish-' + pid + '-');
  var now = new Date();
  _rqAppendCastNote(pid, pending.mins, now.toLocaleDateString() + ' ' + now.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), yieldInfo);
  delete _rqCastPendingSave[pid];
  restockQueueRender();
  toast('Casting time saved — ' + pending.mins + ' min', '✓');
}

// ── Log a past casting session (no live timer was running for it) ───────────
var _rqCastLogOpen = {};

function rqOpenCastLog(pid) {
  if (!pid || _rqCastTimers[pid] || _rqCastPendingSave[pid]) return;
  _rqCastLogOpen[pid] = true;
  restockQueueRender();
  var input = document.getElementById('rq-cast-log-min-' + pid);
  if (input) input.focus();
}

function rqCancelCastLog(pid) {
  delete _rqCastLogOpen[pid];
  restockQueueRender();
}

function rqSaveCastLog(pid) {
  var minInput  = document.getElementById('rq-cast-log-min-' + pid);
  var dateInput = document.getElementById('rq-cast-log-date-' + pid);
  var mins = minInput ? Math.round(parseFloat(minInput.value)) : NaN;
  if (!mins || mins <= 0) { toast('Enter minutes', '⚠'); if (minInput) minInput.focus(); return; }
  var dateStr = (dateInput && dateInput.value) || new Date().toISOString().slice(0, 10);
  var dateLbl = new Date(dateStr + 'T12:00:00').toLocaleDateString();
  var yieldInfo = _rqReadCastYield('rq-cast-log-' + pid + '-');
  _rqAppendCastNote(pid, mins, dateLbl + ', logged manually', yieldInfo);
  delete _rqCastLogOpen[pid];
  restockQueueRender();
  toast('Casting time saved — ' + mins + ' min', '✓');
}

// ── Chain time for pendants ──────────────────────────────────────────────────
// Every pendant needs a chain, made ahead of time in batches by a different
// employee. The per-piece minutes live in the shared prod settings
// (_rqChainMinPerPc, restock-sessions.js — editable next to labor rates).
// The computed chain time is shown live in the running-timer panel and logged
// into the session's notes at stop; it is deliberately NOT added to the
// timer's net minutes, because the chain batch is timed as its own session
// and counting it here too would double-count labor.

function _rqIsPendantItem(it) {
  if (!it || typeof it !== 'object') return false;
  return /pendant/i.test((it.category || '') + ' ' + (it.name || ''));
}

function _rqTimerHasPendant(t) {
  if (!t) return false;
  if (t.richMatch && _rqIsPendantItem(t.richMatch)) return true;
  return (t.items || []).some(_rqIsPendantItem);
}

// Live pendant piece count — reads the same sources rqStopTimer's rows do
// (richMatch.selectedVariants while running, else the items' pieces), so the
// note written at stop always matches the counts that get saved.
function _rqChainPendantPcs(t) {
  if (!t) return 0;
  var total = 0;
  if (t.richMatch && t.richMatch.isParent) {
    if (!_rqIsPendantItem(t.richMatch)) return 0;
    (t.richMatch.selectedVariants || []).forEach(function(v) { if (v.qty > 0) total += v.qty; });
    return total;
  }
  (t.items || []).forEach(function(it) {
    if (!_rqIsPendantItem(it)) return;
    if (it.isParent && it.selectedVariants && it.selectedVariants.length) {
      it.selectedVariants.forEach(function(v) { if (v.qty > 0) total += v.qty; });
    } else if (it.pieces > 0) {
      total += it.pieces;
    }
  });
  return total;
}

function _rqChainInfoFor(t) {
  var rate = (typeof _rqChainMinPerPc === 'function') ? _rqChainMinPerPc() : 0;
  var pcs  = _rqChainPendantPcs(t);
  if (!(rate > 0) || !(pcs > 0)) return null;
  return { pcs: pcs, rate: rate, min: Math.round(pcs * rate * 10) / 10 };
}

function _rqChainNoteText(info) {
  return '⛓ Chain: ' + info.min + ' min (' + info.pcs + ' pc × ' + info.rate + ' min/pc, batch-made separately)';
}

function _rqChainLineHtml(pid, t) {
  if (!_rqTimerHasPendant(t)) return '';
  var info = _rqChainInfoFor(t);
  var txt = info ? _rqChainNoteText(info)
                 : '⛓ Chain time logs at stop (' + ((typeof _rqChainMinPerPc === 'function') ? _rqChainMinPerPc() : 0) + ' min/pendant)';
  return '<div class="rq-timer-chain" id="rq-chain-' + pid + '">' + txt + '</div>';
}

// Refresh the running-timer chain line after a mid-run qty/pieces edit.
function _rqUpdateChainLine(pid) {
  var el = document.getElementById('rq-chain-' + pid);
  if (!el) return;
  var t = _rqTimers[pid];
  if (!t) return;
  var info = _rqChainInfoFor(t);
  el.textContent = info ? _rqChainNoteText(info)
                        : '⛓ Chain time logs at stop (' + ((typeof _rqChainMinPerPc === 'function') ? _rqChainMinPerPc() : 0) + ' min/pendant)';
}

// Strip transient/private keys (_priceIsEstimate etc.) so the Notion
// "Items JSON" snapshot stays small and canonical.
function _rqItemsForJson(items) {
  return (items || []).map(function(it) {
    var out = { name: it.name || '', squareId: it.squareId || '', pieces: it.pieces != null ? it.pieces : null,
                isCustom: !!it.isCustom, unitPrice: it.unitPrice != null ? it.unitPrice : null };
    // Only written when there is one. Items JSON is a free-form blob in a Notion
    // rich_text property, so an absent key costs nothing and every session saved
    // before labels existed keeps parsing exactly as it did.
    if (it.label) out.label = it.label;
    return out;
  });
}

// Repaint one card's pause state in place. Deliberately NOT a render: a full
// render rebuilds the notes textarea and loses anything typed but not yet saved
// (render never restores its value). Shared by the manual toggle and the shift
// poll, which both change pause state without touching anything else.
function _rqPaintPauseState(pid) {
  var t = _rqTimers[pid];
  if (!t) return;
  var btn = document.getElementById('rq-pause-' + pid);
  if (btn) btn.textContent = t.pausedAt ? 'Resume' : 'Pause';
  var dot = document.getElementById('rq-dot-' + pid);
  if (dot) dot.classList.toggle('rq-dot-paused', !!t.pausedAt);
  var el = document.getElementById('rq-elapsed-' + pid);
  if (el) el.textContent = _rqFmtElapsed(_rqTimerShownMs(t));
  // A pause boundary re-cuts the stretches, and the server owns that split (it
  // holds the shift history they are cut against), so re-ask rather than trying
  // to patch the cached list here.
  _rqFetchSegments(pid, true);
}

// Pause freezes the elapsed clock (open span recorded in pausedAt); resume
// folds that span into pausedMs.
//
// The span is ALSO appended to t.pauses with both endpoints. pausedMs is an
// aggregate and can only ever be compared against the clocked-out total, which
// double-billed a lunch that was both paused and punched out and missed a pause
// taken while still clocked in. Keeping the endpoints lets the save union the
// two exactly, and lets the bar draw the pause as a gap where it actually fell.
// pausedMs stays maintained alongside: it is what _rqElapsedMs reads, what
// crosses to devices running the old code, and the fallback for timers whose
// spans predate this.
function rqTogglePauseTimer(pid) {
  var t = _rqTimers[pid];
  if (!t) return;
  var now = Date.now();
  if (t.pausedAt) {
    t.pausedMs = (t.pausedMs || 0) + (now - t.pausedAt);
    // Close the open span. Guarded rather than assumed: a timer adopted from a
    // device on the old code arrives with pausedAt set and no span to close,
    // and inventing one backdated to the adopt would deduct time twice.
    var open = (t.pauses || []).filter(function(p) { return p.to == null; }).pop();
    if (open) open.to = now;
    t.pausedAt = null;
  } else {
    t.pausedAt = now;
    t.pauses = (t.pauses || []).concat([{ from: now, to: null }]);
  }
  _rqPersistTimer(pid);
  _rqPaintPauseState(pid);
}

function rqStopTimer(pid) {
  var t = _rqTimers[pid];
  if (!t) return;
  // Stopping the same timer instance twice is never correct — it duplicates the
  // session and re-opens the inventory prompt. The tombstone guard above stops
  // a resurrected timer reaching here at all; this is the backstop for any route
  // that isn't anticipated, since the cost of getting it wrong is silent.
  if (_rqWasStopped(pid, t.startTime)) {
    delete _rqTimers[pid];
    _rqUnpersistTimer(pid);
    return;
  }
  // Require every item/variant to have a piece count before the session can
  // be saved — otherwise "Pieces Made" silently stays blank in Notion forever.
  var missingRow = _rqLiveTimerRows(t).some(function(r) { return r.pieces == null; });
  if (missingRow) {
    toast('Enter pieces made before stopping the timer', '⚠');
    var firstInput = document.querySelector('#rq-match-row-' + pid + ' .rq-variant-qty-inline, #rq-match-row-' + pid + ' .rq-variant-qty, .rq-timer-pieces.rq-pieces-missing .rq-piece-input');
    if (firstInput) { firstInput.scrollIntoView({ behavior: 'smooth', block: 'center' }); firstInput.focus(); }
    return;
  }
  var stopBtn = document.getElementById('rq-stop-' + pid);
  if (stopBtn) { stopBtn.disabled = true; stopBtn.textContent = 'Saving…'; }
  clearInterval(t.tickInterval);
  // Carry any mid-run size/qty edits (made against t.richMatch) back into
  // the bar's permanent match cache, so they survive after the timer ends
  // instead of reverting to whatever was set when the timer started.
  if (t.richMatch) { _rqAmSet(pid, t.richMatch); _rqSaveSizesFor(pid, t.richMatch.selectedVariants || []); }
  // totalMin is WALL CLOCK — the same thing it means in time-tracker.html and
  // /api/square-sync. The off-bench time rides separately in dedMin rather than
  // being silently baked into the total: baking it in is what let the reconcile
  // Worker (which recomputes total from the Notion start/stop stamps) re-add
  // every pause on its next sweep. The deduction is real pause time, floored at
  // a 15-minute break once the job runs past an hour (see _rqApplyBreak) — the
  // old flat 15 came off every session regardless of length, so a 20-minute
  // restock recorded 5 minutes and anything shorter recorded zero.
  var stopMs   = Date.now();
  var stopTime = new Date(stopMs).toISOString();
  var span     = _rqSessionSpan(t, stopMs);
  var wallMs   = span.wallMs;
  var dedMs    = span.dedMs;
  var netMs    = span.netMs;
  var totalMin = parseFloat((wallMs / 60000).toFixed(2));
  var dedMin   = parseFloat((dedMs  / 60000).toFixed(2));
  var netMin   = parseFloat((netMs  / 60000).toFixed(2));
  // Capture notes from the live DOM before clearing state; piece counts
  // come from the matched sizes table (_rqLiveTimerRows), reading whatever
  // was last edited — not a snapshot taken when the timer started.
  var notesEl  = document.getElementById('rq-notes-' + pid);
  var notes    = notesEl ? notesEl.value.trim() : (t.notes || '');
  // Pendants: auto-log the chain-making time for the pieces made. Info-only —
  // the chain batch is its own timed session (see _rqChainInfoFor).
  var chainInfo = _rqChainInfoFor(t);
  if (chainInfo) notes = notes ? notes + '\n' + _rqChainNoteText(chainInfo) : _rqChainNoteText(chainInfo);
  var rows     = _rqLiveTimerRows(t);
  var listingLabel = _rqListingLabel(t);
  var expandedItems = rows.map(function(row) {
    // row.label is the expanded variant name; listingLabel is what the human
    // called the listing. Different things, unfortunate collision of words.
    return { name: row.label, squareId: row.squareId, pieces: row.pieces, isCustom: row.isCustom,
             label: listingLabel };
  });
  var totalPcs = null;
  expandedItems.forEach(function(it) { if (it.pieces != null) totalPcs = (totalPcs || 0) + it.pieces; });
  var laborRate = _rqRateFor((t.employee && t.employee.name) || '');
  var session  = {
    notionPageId: t.sessionNotionPageId,
    items: expandedItems,
    employee: t.employee,
    laborRate: laborRate,
    startTime: new Date(t.startTime).toISOString(),
    stopTime: stopTime,
    totalMs: wallMs,
    // dedMs carried explicitly so the session log and the edit form's
    // prevDedMs (restock-sessions.js) read a recorded deduction instead of
    // reconstructing one from total - net.
    dedMs: dedMs,
    netMs: netMs,
    notes: notes,
    saved: false,
    error: null,
  };
  _rqMarkStopped(pid, t.startTime);
  delete _rqTimers[pid];
  _rqUnpersistTimer(pid);
  _rqSessions.unshift(session);
  rqRenderSessions();
  // Stopping the timer means the work is done — clear the card from the
  // queue instead of leaving it for a manual × removal.
  _rqDeleteItemByPid(pid);
  // Stopping the timer means the pieces exist — add them to Square inventory
  // straight away rather than waiting on a confirmation the user could miss.
  // No-op when nothing in the session is Square-linked; a failed push leaves
  // the Session Log's ↑ Square button as the retry.
  rqAutoPushInventory(session);
  if (!session.notionPageId) {
    // The Notion page create at timer start failed (offline, Notion hiccup) —
    // create the page now instead of silently marking the session "Saved"
    // and losing the hours/pieces on reload.
    _rqAttachItemPrices(expandedItems).then(function(pricedItems) {
      session.items = pricedItems;
      var postBody = {
        itemName:     (pricedItems[0] && pricedItems[0].name) || '',
        employeeName: (session.employee && session.employee.name) || '',
        squareItemId: (pricedItems[0] && !pricedItems[0].isCustom && pricedItems[0].squareId) || '',
        date:         session.startTime.slice(0, 10),
        startTime:    session.startTime,
        stopTime:     stopTime,
        totalMin:     totalMin,
        dedMin:       dedMin,
        netMin:       netMin,
        notes:        notes,
        itemsJson:    JSON.stringify(_rqItemsForJson(pricedItems)),
      };
      if (totalPcs  != null) postBody.pieces    = totalPcs;
      if (laborRate != null) postBody.laborRate = laborRate;
      return fetch('/api/notion-timesession', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(postBody),
      }).then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
      .then(function(res) {
        session.notionPageId = (res.data && res.data.notionPageId) || null;
        session.saved = !!session.notionPageId;
        // The automatic inventory push runs before this page exists, so its
        // own pushedToSquare PATCH had no page to write to — record it now,
        // or a reload would offer ↑ Square on an already-pushed session.
        if (session.pushed) _rqMarkPushedInNotion(session);
        session.error = session.saved ? null : 'Notion error';
        rqRenderSessions();
        toast(session.saved ? 'Session saved ✓' : 'Notion save failed', session.saved ? '✓' : '⚠');
      });
    }).catch(function() { session.error = 'Network error'; rqRenderSessions(); });
    return;
  }
  _rqAttachItemPrices(expandedItems).then(function(pricedItems) {
    session.items = pricedItems;
    var patchBody = { pageId: session.notionPageId, stopTime: stopTime, totalMin: totalMin, dedMin: dedMin, netMin: netMin, notes: notes, itemsJson: JSON.stringify(_rqItemsForJson(pricedItems)) };
    if (totalPcs  != null) patchBody.pieces    = totalPcs;
    // Only snapshot a real configured rate — writing the 0 that _rqRateFor
    // used to return for "no rate set" locked sessions at $0/hr forever.
    if (laborRate != null) patchBody.laborRate = laborRate;
    return fetch('/api/notion-timesession', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patchBody),
    }).then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
    .then(function(res) {
      session.saved = res.ok;
      session.error = res.ok ? null : 'Notion error';
      rqRenderSessions();
      if (!res.ok) { toast('Notion save failed', '⚠'); return; }
      if (res.data && res.data.warning) { toast(res.data.warning, '⚠'); return; }
      toast('Session saved ✓', '✓');
    });
  }).catch(function() { session.error = 'Network error'; rqRenderSessions(); });
}

function rqToggleTimerNotes(pid) {
  var el = document.getElementById('rq-notesarea-' + pid);
  if (!el) return;
  el.style.display = el.style.display === 'none' || el.style.display === '' ? 'block' : 'none';
}

function rqSaveTimerNote(pid) {
  var t = _rqTimers[pid]; if (!t) return;
  var notesEl = document.getElementById('rq-notes-' + pid);
  var notes = notesEl ? notesEl.value.trim() : '';
  t.notes = notes;
  if (t.sessionNotionPageId) {
    fetch('/api/notion-timesession', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: t.sessionNotionPageId, notes: notes }),
    }).then(function(r) { if (r.ok) toast('Note saved ✓', '✓'); }).catch(function() {});
  }
}

// Formats a timestamp — ms epoch OR ISO string, since Date accepts both — as a
// <input type="datetime-local"> value. Returns '' for a null/empty input so a
// session with no stop time yet renders a blank field instead of "Invalid Date".
// Single definition shared by the inline timer adjust-start (passes ms) and the
// session edit form in restock-sessions.js (passes a session start/stop time):
// these were formerly two identically-named functions, one per section, where
// the guarded session version silently shadowed the timer one.
function _rqToDateTimeLocal(value) {
  if (!value) return '';
  var d = new Date(value);
  var p = function(n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function rqToggleAdjustStart(pid) {
  var panel = document.getElementById('rq-adjust-' + pid);
  if (!panel) return;
  var opening = panel.style.display !== 'flex';
  if (opening) {
    var input = document.getElementById('rq-adjust-input-' + pid);
    var t = _rqTimers[pid];
    if (input && t) input.value = _rqToDateTimeLocal(t.startTime);
    panel.style.display = 'flex';
  } else {
    panel.style.display = 'none';
  }
}

function rqApplyAdjustStart(pid) {
  var input = document.getElementById('rq-adjust-input-' + pid);
  if (!input || !input.value) return;
  var d = new Date(input.value);
  if (isNaN(d.getTime()) || d.getTime() > Date.now()) {
    toast('Invalid time — cannot be in the future', '⚠');
    return;
  }
  var t = _rqTimers[pid];
  if (!t) return;
  t.startTime = d.getTime();
  t.segs = null; t.segsAt = 0;
  _rqFetchSegments(pid, true);
  _rqPersistTimer(pid);
  if (t.sessionNotionPageId) {
    fetch('/api/notion-timesession', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: t.sessionNotionPageId, startTime: new Date(t.startTime).toISOString() }),
    }).catch(function() {});
  }
  var panel = document.getElementById('rq-adjust-' + pid);
  if (panel) panel.style.display = 'none';
  var startEl = document.getElementById('rq-startlbl-' + pid);
  if (startEl) startEl.textContent = _rqFmtTime(t.startTime);
  var elapsedEl = document.getElementById('rq-elapsed-' + pid);
  if (elapsedEl) elapsedEl.textContent = _rqFmtElapsed(_rqElapsedMs(t));
  toast('Start time updated', '✓');
}

// ── Setup panel functions (Square search before timer starts) ─────────────────

function rqCancelSetup(pid) {
  var s = _rqSetups[pid];
  if (s && s.debounceTimer) clearTimeout(s.debounceTimer);
  delete _rqSetups[pid];
  restockQueueRender();
}

function rqSetupStartChange(pid, value) {
  var s = _rqSetups[pid]; if (!s) return;
  var d = new Date(value);
  if (!isNaN(d.getTime())) s.startTimeMs = d.getTime();
}

function rqSearchInput(pid, value) {
  var s = _rqSetups[pid]; if (!s) return;
  s.query = value;
  if (s.debounceTimer) clearTimeout(s.debounceTimer);
  if (!value || value.length < 2) {
    var box = document.getElementById('rq-results-' + pid);
    if (box) { box.innerHTML = ''; box.style.display = 'none'; }
    return;
  }
  s.debounceTimer = setTimeout(function() { _rqSearchCatalog(pid, value, false); }, 350);
}

// Never attaches a client token — /api/square always falls back to the
// server's own SQUARE_TOKEN env var when none is sent. There is no
// per-browser override: a stale/invalid token saved in one browser's
// localStorage used to silently break Square calls on just that device
// while every other device (and the server itself) worked fine.
function _rqSqCall(path, opts) {
  opts = opts || {};
  var payload = { path: '/v2' + path, method: opts.method || 'GET' };
  if (opts.body) payload.body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
  return fetch('/api/square', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).then(function(r) { return r.json(); });
}

function _rqLocalSearch(query) {
  var q = (query || '').toLowerCase();
  return _RQ_LOCAL_ITEMS.filter(function(it) {
    return it.name.toLowerCase().indexOf(q) !== -1 || it.category.toLowerCase().indexOf(q) !== -1;
  });
}

// Builds the { id, name, options:[{id,name,price,onByDefault}] } list for each Square
// modifier list attached to an item (e.g. metal/style choices for Chevron Stackers) —
// these come back in the batch-retrieve response's related_objects, not on the item itself.
function _rqBuildModifierLists(obj, modifierListsById) {
  var info = (obj.item_data && obj.item_data.modifier_list_info) || [];
  var lists = [];
  info.forEach(function(entry) {
    if (entry.enabled === false) return;
    var list = modifierListsById[entry.modifier_list_id];
    if (!list || !list.modifier_list_data) return;
    var overridesById = {};
    (entry.modifier_overrides || []).forEach(function(ov) { overridesById[ov.modifier_id] = ov; });
    var options = (list.modifier_list_data.modifiers || []).map(function(m) {
      var md = m.modifier_data || {};
      var pm = md.price_money;
      var override = overridesById[m.id];
      return {
        id: m.id,
        name: md.name || 'Option',
        price: pm && pm.amount ? pm.amount / 100 : 0,
        onByDefault: override ? !!override.on_by_default : !!md.on_by_default,
      };
    });
    if (!options.length) return;
    lists.push({ id: list.id, name: list.modifier_list_data.name || 'Options', options: options });
  });
  return lists;
}

// Finds the "Stone" modifier list on a matched item (e.g. Double Chevron
// (Stone Set)) and returns its options as { idx, name } — idx is the
// option's position in the list, used (instead of the long Square modifier
// id) to keep the per-size stone choice compact in the shared sizes store.
function _rqStoneOptionsFor(match) {
  var lists = (match && match.modifierLists) || [];
  var stoneList = lists.filter(function(l) { return (l.name || '').toLowerCase() === 'stone'; })[0];
  if (!stoneList) return null;
  return stoneList.options.map(function(o, i) { return { idx: i, name: o.name }; });
}

function _rqDefaultModifierSelections(modifierLists) {
  var selected = {};
  (modifierLists || []).forEach(function(list) {
    var def = list.options.filter(function(o) { return o.onByDefault; })[0] || list.options[0];
    if (def) selected[list.id] = def.id;
  });
  return selected;
}

// Setup-panel catalog search. Delegates the Square search→batch-retrieve→parse
// to the shared _rqSqSearchExpand helper (whose row shape — id/name/sku/category/
// isParent/variantCount/variants/modifierLists — matches what this panel needs
// 1:1, modifier lists included) and keeps only the setup-specific concerns here:
// the spinner, the stale-setup guard, local-item fallback, and the autoSelect vs
// render branch. _rqSqSearchExpand resolves to [] on both no-results and network
// error, so a failed lookup simply falls back to whatever local matches exist.
function _rqSearchCatalog(pid, query, autoSelect) {
  var s = _rqSetups[pid]; if (!s) return;
  var spinner = document.getElementById('rq-spinner-' + pid);
  if (spinner) { spinner.style.display = 'block'; spinner.classList.add('active'); }
  var localMatches = _rqLocalSearch(query);
  _rqSqSearchExpand(query).then(function(squareRows) {
    if (!_rqSetups[pid]) return;
    var rows = localMatches.concat(squareRows);
    if (autoSelect) {
      if (rows.length) { _rqSelectSetupItem(pid, rows[0]); }
      else             { _rqShowNoMatch(pid, query); }
    } else {
      _rqRenderResults(pid, rows, query);
    }
  }).then(function() {
    var sp = document.getElementById('rq-spinner-' + pid);
    if (sp) { sp.style.display = 'none'; sp.classList.remove('active'); }
  });
}

function _rqShowNoMatch(pid, query) {
  var box = document.getElementById('rq-results-' + pid);
  if (!box) return;
  var safeQ = (query || '').replace(/</g,'&lt;').replace(/"/g,'&quot;');
  var escQ  = (query || '').replace(/\\/g,'\\\\').replace(/'/g,"\\'");
  box.innerHTML = '<div class="rq-result-none rq-result-nomatch">No Square match for "' + safeQ + '" — search manually or use as custom item below</div>'
    + '<div class="rq-result-item" onclick="rqSelectCustomItem(\'' + pid + '\',\'' + escQ + '\')" style="color:var(--accent);font-weight:600;">＋ Use "' + safeQ + '" as custom item</div>';
  box.style.display = 'flex';
}

function _rqRenderResults(pid, items, query) {
  var box = document.getElementById('rq-results-' + pid);
  if (!box) return;
  var s = _rqSetups[pid];
  if (s) s._lastResults = items;
  if (!items || !items.length) {
    var safeQ = (query || '').replace(/</g,'&lt;').replace(/"/g,'&quot;');
    var escQ  = (query || '').replace(/\\/g,'\\\\').replace(/'/g,"\\'");
    box.innerHTML = '<div class="rq-result-none">No match for "' + safeQ + '"</div>'
      + '<div class="rq-result-item" onclick="rqSelectCustomItem(\'' + pid + '\',\'' + escQ + '\')" style="color:var(--accent);font-weight:600;">＋ Use "' + safeQ + '" as custom item</div>';
    box.style.display = 'flex';
    return;
  }
  box.innerHTML = items.map(function(item) {
    var meta = item.isParent
      ? (item.category || '') + ' · ' + (item.variantCount || '') + ' sizes'
      : (item.category || '') + (item.sku ? ' · ' + item.sku : '');
    var price = item.isParent ? 'sizes at stop →' : '—';
    var safeId = (item.id || '').replace(/'/g,'').replace(/\\/g,'\\\\');
    return '<div class="rq-result-item" onclick="rqSelectItemById(\'' + pid + '\',\'' + safeId + '\')">'
      + '<div><div class="rq-result-name">' + (item.name || '').replace(/</g,'&lt;') + '</div>'
      + '<div class="rq-result-meta">' + meta.replace(/</g,'&lt;') + '</div></div>'
      + '<div class="rq-result-price">' + price + '</div>'
      + '</div>';
  }).join('');
  box.style.display = 'flex';
}

function rqSelectItemById(pid, itemId) {
  var s = _rqSetups[pid]; if (!s) return;
  var item = (s._lastResults || []).filter(function(it) { return it.id === itemId; })[0];
  if (!item) return;
  _rqSelectSetupItem(pid, item);
}

function rqSelectCustomItem(pid, name) {
  _rqSelectSetupItem(pid, { id: 'custom-' + Date.now(), name: name, category: 'Custom', isParent: false, sku: '', isCustom: true });
}

function _rqSelectSetupItem(pid, item) {
  var s = _rqSetups[pid]; if (!s) return;
  var already = s.selectedItems.filter(function(i) { return i.id === item.id; }).length > 0;
  if (!already) {
    var selectedModifierIds = _rqDefaultModifierSelections(item.modifierLists);
    s.selectedItems.push(Object.assign({}, item, { pieces: null, selectedModifierIds: selectedModifierIds }));
  }
  var box = document.getElementById('rq-results-' + pid);
  if (box) { box.innerHTML = ''; box.style.display = 'none'; }
  var inp = document.getElementById('rq-srch-' + pid);
  if (inp) inp.value = '';
  s.query = '';
  s._lastResults = null;
  _rqUpdateSelectedEl(pid);
  _rqUpdateConfirmBtn(pid);
}

function rqRemoveSetupItem(pid, itemId) {
  var s = _rqSetups[pid]; if (!s) return;
  s.selectedItems = s.selectedItems.filter(function(i) { return i.id !== itemId; });
  _rqUpdateSelectedEl(pid);
  _rqUpdateConfirmBtn(pid);
}

function rqSetSetupModifier(pid, itemId, listId, modifierId) {
  var s = _rqSetups[pid]; if (!s) return;
  var item = s.selectedItems.filter(function(i) { return i.id === itemId; })[0];
  if (!item) return;
  item.selectedModifierIds = item.selectedModifierIds || {};
  item.selectedModifierIds[listId] = modifierId;
  _rqUpdateSelectedEl(pid);
}

function _rqUpdateSelectedEl(pid) {
  var el = document.getElementById('rq-selected-' + pid);
  if (el) el.innerHTML = _rqSelectedHTML(pid);
}

function _rqUpdateConfirmBtn(pid) {
  var btn = document.getElementById('rq-confirm-' + pid);
  if (!btn) return;
  var s = _rqSetups[pid];
  btn.disabled = !s || s.selectedItems.length === 0;
}

function _rqSelectedHTML(pid) {
  var s = _rqSetups[pid]; if (!s || !s.selectedItems.length) return '';
  return '<div class="rq-selected-list">'
    + s.selectedItems.map(function(item) {
      var safeId = (item.id || '').replace(/'/g,'').replace(/\\/g,'\\\\');
      var modifierLists = item.modifierLists || [];
      var modifierRows = modifierLists.map(function(list) {
        var safeListId = (list.id || '').replace(/'/g,'').replace(/\\/g,'\\\\');
        var opts = list.options.map(function(o) {
          var sel = item.selectedModifierIds && item.selectedModifierIds[list.id] === o.id ? ' selected' : '';
          return '<option value="' + o.id + '"' + sel + '>' + (o.name || '').replace(/</g,'&lt;') + (o.price ? ' (+$' + o.price.toFixed(2) + ')' : '') + '</option>';
        }).join('');
        return '<div style="display:flex;align-items:center;gap:6px;margin-top:4px;">'
          + '<label style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;color:var(--text3);flex-shrink:0;">' + (list.name || '').replace(/</g,'&lt;') + '</label>'
          + '<select onchange="rqSetSetupModifier(\'' + pid + '\',\'' + safeId + '\',\'' + safeListId + '\', this.value)" style="font-size:11px;padding:3px 6px;border:1px solid var(--bdr);border-radius:5px;background:var(--card-bg);flex:1;max-width:200px;">'
          + opts
          + '</select>'
          + '</div>';
      }).join('');
      // Same vertical sizes list the regular bars use, instead of a
      // comma-joined string crammed into the item name.
      var sizesHtml = (item.isParent && item.selectedVariants && item.selectedVariants.length)
        ? _rqReadSummaryHtml(item) : '';
      return '<div class="rq-selected-item" style="flex-direction:column;align-items:stretch;">'
        + '<div style="display:flex;align-items:center;gap:8px;">'
        + '<div style="flex:1;min-width:0;">'
        + '<div class="rq-result-name">' + (item.name || '').replace(/</g,'&lt;') + '</div>'
        + '<div class="rq-result-meta">' + (item.category || '') + (item.sku ? ' · ' + item.sku : '') + '</div>'
        + '</div>'
        + '<button class="rq-item-remove" onclick="rqRemoveSetupItem(\'' + pid + '\',\'' + safeId + '\')">✕</button>'
        + '</div>'
        + sizesHtml
        + modifierRows
        + '</div>';
    }).join('')
    + '</div>';
}

// ── Piece-count helpers ───────────────────────────────────────────────────────

// Appends the chosen modifier option name(s) (e.g. "Double Mixed (Silver+GF)") onto a
// timer row label so production logs reflect exactly which metal/style was made.
function _rqModifierSuffix(item) {
  var lists = item.modifierLists || [];
  var selected = item.selectedModifierIds || {};
  var names = [];
  lists.forEach(function(list) {
    var opt = list.options.filter(function(o) { return o.id === selected[list.id]; })[0];
    if (opt) names.push(opt.name);
  });
  return names.join(', ');
}

// The listing's own name, but ONLY when somebody renamed it to something the
// Square item is not already called. Three listings can share one Square parent
// - Silver, Gold Fill, and both - and the label is the only thing that tells
// their sessions apart afterwards, since the variants overlap.
//
// Empty when the two agree, which is the case for every listing nobody has
// renamed. That is deliberate: an empty label groups exactly the way the report
// grouped before labels existed, so this cannot quietly re-shape anyone's
// history - only listings that were deliberately named apart split apart.
// The Restock Queue listing's current title, by page id.
function _rqListingTitleFor(pid) {
  var item = NOTES_DATA.filter(function(n) { return n.notionPageId === pid; })[0];
  return item ? _rqShortName(item.text || '') : '';
}

function _rqListingLabel(t) {
  if (!t) return '';
  var label = (t.itemText || '').trim();
  if (!label) return '';
  var squareName = (t.richMatch && t.richMatch.name)
    || (t.items && t.items[0] && t.items[0].name)
    || '';
  return label === (squareName || '').trim() ? '' : label;
}

function _rqTimerRows(items) {
  var rows = [];
  (items || []).forEach(function(item) {
    var modSuffix = _rqModifierSuffix(item);
    if (item.isParent && item.selectedVariants && item.selectedVariants.length) {
      var stoneList = _rqStoneOptionsFor(item);
      item.selectedVariants.forEach(function(v) {
        var stoneOpt = stoneList && v.stoneIdx !== undefined ? stoneList[v.stoneIdx] : null;
        var label = (item.name || '') + ' – ' + (v.name || '')
          + (stoneOpt ? ' – ' + stoneOpt.name : '')
          + (modSuffix ? ' – ' + modSuffix : '');
        rows.push({ label: label, squareId: v.id || '', isCustom: false, pieces: v.qty != null ? v.qty : null });
      });
    } else {
      var label = (item.name || '') + (modSuffix ? ' – ' + modSuffix : '');
      rows.push({ label: label, squareId: item.isCustom ? '' : (item.id || ''), isCustom: !!item.isCustom, pieces: item.pieces != null ? item.pieces : null });
    }
  });
  return rows;
}

// Like _rqTimerRows, but reads live sizes/quantities from the timer's
// richMatch (editable on desktop while running) instead of the snapshot
// taken when the timer started — so an edit made mid-run actually changes
// what gets logged when the timer stops, not just what's displayed.
function _rqLiveTimerRows(t) {
  if (t.richMatch && t.richMatch.isParent && t.richMatch.selectedVariants && t.richMatch.selectedVariants.length) {
    var baseName = t.richMatch.name || '';
    var stoneList = _rqStoneOptionsFor(t.richMatch);
    return t.richMatch.selectedVariants.map(function(v) {
      var stoneOpt = stoneList && v.stoneIdx !== undefined ? stoneList[v.stoneIdx] : null;
      return { label: baseName + ' – ' + (v.name || '') + (stoneOpt ? ' – ' + stoneOpt.name : ''), squareId: v.id || '', isCustom: false, pieces: v.qty != null ? v.qty : null };
    });
  }
  return _rqTimerRows(t.items || [{ name: t.itemText }]);
}

// Read-only (mobile) / editable (desktop) sizes breakdown shown in the
// running-timer panel, in the slot the manual piece-count entry used to
// occupy — the counts are already known from the matched sizes table, so
// there's nothing left to ask the employee to type.
function _rqTimerSizesHtml(pid, match) {
  if (!match || typeof match !== 'object') return '';
  return '<div class="rq-timer-sizes">'
    + '<div class="rq-timer-sizes-readonly">' + _rqReadSummaryHtml(match) + '</div>'
    + '<div class="rq-timer-sizes-edit"><div class="rq-match-row" id="rq-match-row-' + pid + '">' + _rqMatchRowInner(pid) + '</div></div>'
    + '</div>';
}

// Inline "pieces made" input shown while a timer runs, for items that don't
// already get a live qty field from the parent/variant sizes table — this is
// the only place those items can have a piece count before Stop & Save, so
// rqStopTimer blocks on it being filled in.
function _rqTimerPiecesInputsHtml(pid, timer) {
  if (timer.richMatch && timer.richMatch.isParent) return '';
  var items = timer.items || [];
  if (!items.length) return '';
  var rows = items.map(function(item, idx) {
    if (item.isParent && item.selectedVariants && item.selectedVariants.length) return '';
    var val = item.pieces != null ? item.pieces : '';
    var label = _rqEsc(item.name || ('Item ' + (idx + 1)));
    return '<div class="rq-timer-pieces' + (val === '' ? ' rq-pieces-missing' : '') + '">'
      + '<label>' + label + ' — pcs made</label>'
      + '<input type="number" class="rq-piece-input" id="rq-pieces-' + pid + '-' + idx + '" min="0" step="1" placeholder="0" value="' + val + '"'
      + ' onchange="_rqSetTimerItemPieces(\'' + pid + '\',' + idx + ',this.value)">'
      + '</div>';
  }).join('');
  return rows ? '<div class="rq-timer-pieces-wrap">' + rows + '</div>' : '';
}

function _rqSetTimerItemPieces(pid, idx, raw) {
  var t = _rqTimers[pid]; if (!t || !t.items || !t.items[idx]) return;
  var v = (raw || '').trim() === '' ? null : parseInt(raw, 10);
  t.items[idx].pieces = isNaN(v) ? null : v;
  _rqPersistTimer(pid);
  _rqUpdateChainLine(pid);
  var input = document.getElementById('rq-pieces-' + pid + '-' + idx);
  var wrap  = input && input.closest('.rq-timer-pieces');
  if (wrap) wrap.classList.toggle('rq-pieces-missing', t.items[idx].pieces == null);
}

function rqStartTimerConfirm(pid) {
  var s = _rqSetups[pid]; if (!s || !s.selectedItems.length) return;
  if (s.debounceTimer) clearTimeout(s.debounceTimer);
  var items = s.selectedItems.map(function(item) {
    return Object.assign({}, item, { pieces: item.pieces != null ? item.pieces : null });
  });
  var startTimeMs  = s.startTimeMs || Date.now();
  var assigneeName = (_rqMeta.assignees[pid]) || '';
  var primaryItem  = items[0] || {};
  var richMatch    = s.richMatch || null;
  delete _rqSetups[pid];
  // Write confirmed item back to bar match cache (strip pieces).
  // localOnly: this is a flattened display placeholder for the running
  // timer, not the real match — don't push it to the shared store where
  // other devices would pick it up (rqStopTimer restores/syncs the rich one).
  if (items.length && primaryItem.id) {
    var matchItem = Object.assign({}, primaryItem);
    delete matchItem.pieces;
    _rqAmSet(pid, matchItem, true);
  }
  // Deliberately starting this item again retires any tombstone for it, so a
  // stop-then-restart behaves normally on every device.
  _rqClearStopped(pid);
  _rqTimers[pid] = {
    startTime: startTimeMs,
    employee: { name: assigneeName, id: '' },
    sessionNotionPageId: null,
    // The LISTING's title, not the Square item's name. Stamping the Square name
    // here meant a rename only ever reached a session if the timer was already
    // running when it happened - rename first, then start, which is the order
    // anyone would actually use, produced a label identical to the Square name
    // and therefore no label at all. Falls back to the Square name for a listing
    // whose title cannot be read, which is what this always used.
    itemText: _rqListingTitleFor(pid) || primaryItem.name || '',
    items: items,
    richMatch: richMatch,
    deviceId: _rqDeviceId(),
    pausedAt: null,
    pausedMs: 0,
    autoSaveHeld: false,
    notes: '',
    tickInterval: null,
  };
  _rqPersistTimer(pid);
  _rqStartTick(pid);
  // Create Notion session
  fetch('/api/notion-timesession', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      itemName:     primaryItem.name     || '',
      sku:          primaryItem.sku      || '',
      category:     primaryItem.category || '',
      employeeName: assigneeName,
      squareItemId: primaryItem.isCustom ? '' : (primaryItem.id || ''),
      date:         new Date(startTimeMs).toISOString().slice(0, 10),
      startTime:    new Date(startTimeMs).toISOString(),
      notes:        '',
    }),
  }).then(function(r) { return r.json(); }).then(function(d) {
    if (d.notionPageId && _rqTimers[pid]) {
      _rqTimers[pid].sessionNotionPageId = d.notionPageId;
      _rqPersistTimer(pid);
    }
  }).catch(function() {});
  restockQueueRender();
}

// ── Queue mutations ───────────────────────────────────────────────────────────

function rqMove(idx, dir) {
  var items = _rqSortedItems();
  var toIdx = idx + dir;
  if (toIdx < 0 || toIdx >= items.length) return;
  var tmp = items[idx];
  items[idx] = items[toIdx];
  items[toIdx] = tmp;
  _rqMeta.order = items.map(function(i) { return i.notionPageId; });
  _rqSaveMeta();
  restockQueueRender();
}

function rqMoveToTop(idx) {
  var items = _rqSortedItems();
  var item = items[idx];
  if (!item || !item.notionPageId) return;
  var pid = item.notionPageId;
  var order = _rqMeta.order.filter(function(id) { return id !== pid; });
  order.unshift(pid);
  _rqMeta.order = order;
  _rqSaveMeta();
  restockQueueRender();
}

function rqSetAssignee(selectEl, idx) {
  var item = _rqSortedItems()[idx];
  if (!item || !item.notionPageId) return;
  var person = selectEl.value;
  if (person) {
    _rqMeta.assignees[item.notionPageId] = person;
  } else {
    delete _rqMeta.assignees[item.notionPageId];
  }
  _rqSaveMeta();
  setTimeout(function() { restockQueueRender(); }, 0);
}

function rqAddItem() {
  var input = document.getElementById('rq-add-input');
  if (!input) return;
  var rawText = input.value.trim();
  if (!rawText) return;
  input.value = '';

  var pendingMatch = _rqAddPendingMatch;
  _rqAddPendingMatch = null;
  _rqAddLastResults = [];
  // Use the actual matched item's name (not the raw search-box text) so the
  // saved title is never the user's in-progress search string.
  var text = (pendingMatch && pendingMatch.name) ? pendingMatch.name : rawText;
  if (_rqAddDebounce) { clearTimeout(_rqAddDebounce); _rqAddDebounce = null; }
  _rqAddHideDropdown();
  var chip = document.getElementById('rq-add-chip');
  if (chip) chip.style.display = 'none';
  var sizesBox = document.getElementById('rq-add-sizes');
  if (sizesBox) { sizesBox.style.display = 'none'; sizesBox.innerHTML = ''; }

  var temp = { notionPageId: null, text: text, block: 'Inventory Restock', done: false, _saving: true };
  NOTES_DATA.push(temp);
  restockQueueRender();

  fetch('/api/notion-notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text, block: 'Inventory Restock' }),
  })
    .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
    .then(function(res) {
      if (!res.ok) {
        NOTES_DATA.splice(NOTES_DATA.indexOf(temp), 1);
        restockQueueRender();
        toast('Failed to add item', '⚠');
        return;
      }
      temp.notionPageId = res.data.notionPageId;
      temp._saving = false;
      if (pendingMatch) {
        _rqAmSet(res.data.notionPageId, pendingMatch);
        if (pendingMatch.isParent) {
          if (pendingMatch.selectedVariants && pendingMatch.selectedVariants.length) {
            // Sizes were already picked inline in the add bar.
            _rqSaveSizesFor(res.data.notionPageId, pendingMatch.selectedVariants);
          } else {
            // No sizes picked yet — expand straight into edit mode so the
            // size table is immediately visible and ready to fill in.
            _rqExpanded[res.data.notionPageId] = true;
            _rqEditMode[res.data.notionPageId] = true;
          }
        }
        restockQueueRender();
      } else {
        restockQueueRender();
      }
    })
    .catch(function() {
      NOTES_DATA.splice(NOTES_DATA.indexOf(temp), 1);
      restockQueueRender();
      toast('Failed to add item', '⚠');
    });
}

function rqAddInputChange(value) {
  var v = (value || '').trim();
  if (!v) { _rqAddClearPending(); _rqAddHideDropdown(); return; }
  if (_rqAddDebounce) clearTimeout(_rqAddDebounce);
  _rqAddDebounce = setTimeout(function() { _rqAddSearch(v); }, 350);
}

function _rqAddSearch(query) {
  var box = document.getElementById('rq-add-results');
  if (!box) return;
  box.innerHTML = '<div class="rq-match-loading"><span class="rq-match-spinner"></span>Searching…</div>';
  box.style.display = 'flex';
  var localMatches = _rqLocalSearch(query);
  _rqSqSearchExpand(query).then(function(squareRows) {
    // Add bar shows Square results when available, local items only as fallback
    _rqAddRenderResults(squareRows.length ? squareRows : localMatches, query);
  }).catch(function() {
    _rqAddRenderResults(localMatches, query);
  });
}

function _rqAddRenderResults(items, query) {
  _rqAddLastResults = items || [];
  var box = document.getElementById('rq-add-results');
  if (!box) return;
  if (!items || !items.length) {
    var safeQ = (query || '').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    var escQ  = (query || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    box.innerHTML = '<div class="rq-result-none">No match for "' + safeQ + '"</div>'
      + '<div class="rq-result-item" onclick="rqAddSelectCustom(\'' + escQ + '\')" style="color:var(--accent);font-weight:600;">＋ Use "' + safeQ + '" as custom item</div>';
    box.style.display = 'flex';
    return;
  }
  box.innerHTML = items.map(function(item) {
    var meta = item.isParent
      ? (item.category || '') + ' · ' + (item.variantCount || '') + ' sizes'
      : (item.category || '') + (item.sku ? ' · ' + item.sku : '');
    var safeId = (item.id || '').replace(/'/g, '').replace(/\\/g, '\\\\');
    return '<div class="rq-result-item" onclick="rqAddSelectItem(\'' + safeId + '\')">'
      + '<div><div class="rq-result-name">' + (item.name || '').replace(/</g, '&lt;') + '</div>'
      + '<div class="rq-result-meta">' + meta.replace(/</g, '&lt;') + '</div></div>'
      + '</div>';
  }).join('');
  box.style.display = 'flex';
}

function rqAddSelectItem(itemId) {
  var item = _rqAddLastResults.filter(function(it) { return it.id === itemId; })[0];
  if (!item) return;
  if (item.isParent) item = Object.assign({}, item, { selectedVariants: [] });
  _rqAddPendingMatch = item;
  _rqAddHideDropdown();
  _rqAddShowChip(item);
}

function rqAddSelectCustom(name) {
  _rqAddPendingMatch = { id: 'custom-' + Date.now(), name: name, category: 'Custom', isParent: false, sku: '', isCustom: true };
  _rqAddHideDropdown();
  _rqAddShowChip(_rqAddPendingMatch);
}

function rqAddClearItem() {
  _rqAddClearPending();
  _rqAddHideDropdown();
}

function _rqAddClearPending() {
  _rqAddPendingMatch = null;
  _rqAddLastResults = [];
  var chip = document.getElementById('rq-add-chip');
  if (chip) chip.style.display = 'none';
  var sizesBox = document.getElementById('rq-add-sizes');
  if (sizesBox) { sizesBox.style.display = 'none'; sizesBox.innerHTML = ''; }
}

function _rqAddHideDropdown() {
  var box = document.getElementById('rq-add-results');
  if (box) { box.style.display = 'none'; box.innerHTML = ''; }
}

function _rqAddShowChip(item) {
  var chip = document.getElementById('rq-add-chip');
  if (!chip) return;
  var label = (item.name || '');
  chip.innerHTML = '<span>✓ ' + label.replace(/</g, '&lt;') + '</span>'
    + '<span class="rq-add-chip-x" onclick="rqAddClearItem()">×</span>';
  chip.style.display = 'flex';

  var sizesBox = document.getElementById('rq-add-sizes');
  if (!sizesBox) return;
  if (item.isParent) {
    var styleFilter = _rqApplyStyleFilter('add', item.variants);
    var filteredVariants = styleFilter.variants;
    var qtyByVariantId = {};
    var stoneByVariantId = {};
    (item.selectedVariants || []).forEach(function(v) {
      qtyByVariantId[v.id] = v.qty || '';
      if (v.stoneIdx !== undefined && v.stoneIdx !== null) stoneByVariantId[v.id] = v.stoneIdx;
    });
    var stoneList = _rqStoneOptionsFor(item);
    sizesBox.innerHTML = styleFilter.filterTabsHtml + _rqVariantFlatHtml('add', filteredVariants, qtyByVariantId, 'rqAddSetVariantQty', stoneList, stoneByVariantId, 'rqAddSetVariantStone');
    sizesBox.style.display = 'block';
    _rqFetchInvCounts(); // fetch stock counts for this item's variants so the "Current Stock" row populates
  } else {
    sizesBox.style.display = 'none';
    sizesBox.innerHTML = '';
  }
}

// Mutates the pending (not-yet-saved) add-bar selection directly — the new
// item has no notionPageId yet, so this can't go through rqSetInlineVariantQty
// (which is keyed by pid into _rqAutoMatches/timers). Once the item is
// actually created, rqAddItem() persists whatever's selected here via
// _rqSaveSizesFor.
function rqAddSetVariantQty(_pid, variantId, value) {
  var item = _rqAddPendingMatch;
  if (!item || !item.isParent) return;
  var qty = parseInt(value, 10) || 0;
  var byId = {};
  (item.selectedVariants || []).forEach(function(v) { byId[v.id] = v; });
  var variant = (item.variants || []).filter(function(v) { return v.id === variantId; })[0];
  if (!variant) return;
  if (qty > 0) {
    var prevStone = byId[variantId] && byId[variantId].stoneIdx;
    byId[variantId] = Object.assign({}, variant, { qty: qty }, prevStone !== undefined ? { stoneIdx: prevStone } : {});
  } else delete byId[variantId];
  item.selectedVariants = (item.variants || [])
    .filter(function(v) { return byId[v.id]; })
    .map(function(v) { return byId[v.id]; });
  // Re-render so the stone dropdown appears/disappears immediately as a
  // size crosses the qty>0 threshold, instead of only showing up after
  // some unrelated re-render (e.g. on the next keystroke elsewhere).
  if (_rqStoneOptionsFor(item)) _rqAddShowChip(item);
}

// Same not-yet-saved-pid pattern as rqAddSetVariantQty — mutates
// _rqAddPendingMatch directly since this item has no notionPageId yet.
function rqAddSetVariantStone(_pid, variantId, stoneIdxStr) {
  var item = _rqAddPendingMatch;
  if (!item || !item.isParent) return;
  var stoneIdx = stoneIdxStr === '' ? undefined : parseInt(stoneIdxStr, 10);
  item.selectedVariants = (item.selectedVariants || []).map(function(v) {
    if (v.id !== variantId) return v;
    var next = Object.assign({}, v);
    if (stoneIdx === undefined) delete next.stoneIdx; else next.stoneIdx = stoneIdx;
    return next;
  });
}

function rqDeleteItem(idx, elEl) {
  var items = _rqSortedItems();
  var item = items[idx];
  if (!item) return;
  var pid = item.notionPageId;
  // A running (or setting-up) timer holds work in progress — deleting the
  // card would silently discard it, so require confirmation there too.
  var name = (_rqShortName(item.text) || item.text || 'this item').replace(/</g, '&lt;');
  _rqShowDeleteConfirm(elEl, 'Remove "' + name + '" from the queue?', function() {
    _rqDeleteItemObj(item);
  });
}

function _rqDeleteItemByPid(pid) {
  var item = NOTES_DATA.filter(function(n) { return n.notionPageId === pid; })[0];
  if (!item) return;
  _rqDeleteItemObj(item);
}

function _rqDeleteItemObj(item) {
  var pid = item.notionPageId;
  // Clean up match state
  if (pid) {
    var me = _rqMatchEdits[pid];
    if (me && me.debounceTimer) clearTimeout(me.debounceTimer);
    delete _rqMatchEdits[pid];
    delete _rqExpanded[pid];
    delete _rqEditMode[pid];
    delete _rqSplitOpen[pid];
    var hadMatch = _rqAutoMatches[pid] && typeof _rqAutoMatches[pid] === 'object';
    delete _rqAutoMatches[pid];
    _rqAmSave();
    var removal = {};
    removal[pid] = null;
    if (hadMatch)       _rqPatchStore('/api/restock-matches', removal, 'Failed to sync removal');
    if (_rqSizes[pid])  { delete _rqSizes[pid]; _rqPatchStore('/api/restock-sizes', removal, 'Failed to sync removal'); }
    if (_rqNotes[pid])  { delete _rqNotes[pid]; _rqPatchStore('/api/restock-notes', removal, 'Failed to sync removal'); }
    if (_rqUrgent[pid]) { delete _rqUrgent[pid]; _rqPatchStore('/api/restock-urgent', removal, 'Failed to sync removal'); }
  }
  // Remove from NOTES_DATA by object identity
  var gi = NOTES_DATA.indexOf(item);
  if (gi !== -1) NOTES_DATA.splice(gi, 1);
  restockQueueRender();
  if (!pid) return;
  fetch('/api/notion-notes?pageId=' + encodeURIComponent(pid), { method: 'DELETE' })
    .catch(function() {
      // On network failure restore locally and notify
      NOTES_DATA.splice(gi !== -1 ? gi : NOTES_DATA.length, 0, item);
      restockQueueRender();
      toast('Failed to delete item', '⚠');
    });
}


