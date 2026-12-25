/**
 * Per-chat NPC memory store (contract §4: memory is keyed by stable `id`,
 * never by `uid`).
 *
 * State lives in `chat_metadata.npcMemory` so it travels with the chat and is
 * persisted by SillyTavern's chat save. Phase 1 establishes the record shape
 * and lifecycle; event capture and slot population arrive in later phases, so
 * `slots`/`events` are created empty and ready.
 */

import { chat_metadata, saveMetadata } from '../../../script.js';
import { saveMetadataDebounced } from '../../extensions.js';

const STORE_KEY = 'npcMemory';
const STORE_VERSION = 1;

/**
 * @typedef {object} NpcRecord
 * @property {string} id
 * @property {string} displayName
 * @property {boolean} seeded            Reserved for schema 2 seeding.
 * @property {object} slots              { lastWithUser, lastAlone } memory slots.
 * @property {Array<object>} events      Captured events (populated later).
 * @property {number} firstSeen          Timestamp first encountered.
 * @property {number} updatedAt          Timestamp last touched.
 */

/**
 * Get (creating if needed) the store root inside chat_metadata.
 * @returns {{ v: number, npcs: Object<string, NpcRecord> }}
 */
function root() {
    let store = chat_metadata[STORE_KEY];
    if (!store || typeof store !== 'object') {
        store = { v: STORE_VERSION, npcs: {} };
        chat_metadata[STORE_KEY] = store;
    }
    if (!store.npcs || typeof store.npcs !== 'object') store.npcs = {};
    if (typeof store.v !== 'number') store.v = STORE_VERSION;
    return store;
}

/**
 * Get an NPC record by stable id, or undefined if not yet stored.
 * @param {string} id
 * @returns {NpcRecord|undefined}
 */
export function getRecord(id) {
    return root().npcs[id];
}

/** @returns {Object<string, NpcRecord>} all stored records, keyed by id. */
export function allRecords() {
    return root().npcs;
}

/**
 * Ensure a record exists for an NPC, creating an empty one from index metadata.
 * Does not overwrite existing memory; only refreshes the display name.
 *
 * @param {string} id
 * @param {{ displayName?: string }} [meta]
 * @returns {NpcRecord}
 */
export function ensureRecord(id, meta = {}) {
    const store = root();
    let rec = store.npcs[id];
    const now = Date.now();
    if (!rec) {
        rec = {
            id,
            displayName: meta.displayName || id,
            seeded: false,
            slots: { lastWithUser: null, lastAlone: null },
            events: [],
            longTerm: [],
            firstSeen: now,
            updatedAt: now,
        };
        store.npcs[id] = rec;
    } else {
        if (meta.displayName && rec.displayName !== meta.displayName) {
            rec.displayName = meta.displayName;
            rec.updatedAt = now;
        }
        // Backfill long-term array for records created before this tier existed.
        if (!Array.isArray(rec.longTerm)) rec.longTerm = [];
    }
    return rec;
}

/** Persist the store (debounced). Use for high-frequency updates. */
export function save() {
    saveMetadataDebounced();
}

/** Persist the store immediately. Use on lifecycle boundaries. */
export async function saveNow() {
    await saveMetadata();
}

/** Max events retained per NPC (oldest dropped beyond this). */
const MAX_EVENTS = 50;
/** Max characters kept in a slot summary snippet (placeholder display). */
const SUMMARY_LEN = 220;
/** Max characters of cleaned prose retained per event (summarizer input).
 * A full roleplay message often runs well past a thousand characters; keep
 * enough that a beat appearing in the back half of a message (e.g. an NPC
 * noticing {{user}} mid-scene) still reaches the summarizer instead of being
 * truncated away before it can become a durable memory, or an NPC who acts only
 * there being left with a scene they were not in. Cut to SUMMARY_LEN once
 * summarized, so the store stays small. */
const EVENT_TEXT_LEN = 5000;

/**
 * Condense message prose into a single line: drop markdown emphasis and quotes,
 * collapse whitespace, truncate to `len`.
 * @param {string} text
 * @param {number} [len]
 * @returns {string}
 */
export function snippet(text, len = SUMMARY_LEN) {
    let s = String(text ?? '')
        .replace(/[*_`>#~]/g, ' ')
        .replace(/["'""'']/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (s.length > len) s = s.slice(0, len - 1).trimEnd() + '…';
    return s;
}

/** Records with at least one event not yet folded into an LLM summary. */
export function pendingCount() {
    return root().pending || 0;
}

/** Add recorded messages to the counter; returns the new value. */
export function bumpPending(count = 1) {
    const s = root();
    s.pending = Math.max(0, (s.pending || 0) + count);
    return s.pending;
}

/** Max message keys remembered as recorded; must exceed capture.js's COMMIT_WINDOW. */
const MAX_COMMITTED = 100;

/** Whether this captured reply (`message.extra.npcmem.key`) is already recorded. */
export function isCommitted(key) {
    return (root().committed ?? []).includes(key);
}

/** Remember a captured reply as recorded. */
export function markCommitted(key) {
    const s = root();
    s.committed = [...(s.committed ?? []), key].slice(-MAX_COMMITTED);
}

/**
 * Take back events of replies that are no longer part of the chat (swiped away
 * or deleted). Events already folded into a summary stay: that cannot be undone.
 * @param {Set<string>} activeKeys  Keys of the replies the chat shows now.
 */
export function dropInactive(activeKeys) {
    const s = root();
    const gone = e => e.key && !e.summarized && !activeKeys.has(e.key);
    const dropped = new Set();
    for (const rec of Object.values(s.npcs)) {
        const stale = (rec.events ?? []).filter(gone);
        if (!stale.length) continue;
        rec.events = rec.events.filter(e => !gone(e));
        for (const e of stale) dropped.add(e.key);
        for (const [slotKey, withUser] of [['lastWithUser', true], ['lastAlone', false]]) {
            if (rec.slots[slotKey]?.kind !== 'snippet') continue;
            const last = rec.events.filter(e => e.withUser === withUser).pop();
            rec.slots[slotKey] = last ? snippetSlot(last) : null;
        }
    }
    // Forgotten here too, so that swiping back to one of them records it again,
    // unless its event is still here because it was summarized.
    const kept = new Set(Object.values(s.npcs).flatMap(rec => (rec.events ?? []).map(e => e.key)));
    s.committed = (s.committed ?? []).filter(key => activeKeys.has(key) || kept.has(key));
    if (dropped.size) bumpPending(-dropped.size);
}

/** Placeholder slot made from an event, used until a summary replaces it. */
function snippetSlot(event) {
    return { ts: event.ts, summary: snippet(event.text), scene: event.scene, location: event.location, source: event.source, kind: 'snippet' };
}

/** Reset the captured-message counter (after a summary batch runs). */
export function resetPending() {
    root().pending = 0;
}

/** Wipe all stored NPC memory for the current chat (used by rescan). */
export function clearAll() {
    const s = root();
    s.npcs = {};
    s.pending = 0;
    s.committed = [];
}

/** Get the chat-compression marker, or null. */
export function getCompress() {
    return root().compress ?? null;
}

/** Set the chat-compression marker. */
export function setCompress(c) {
    root().compress = c;
}

/** Clear the chat-compression marker. */
export function clearCompress() {
    delete root().compress;
}

/** Max long-term memories retained per NPC (oldest dropped beyond this). Leaves
 * summarize.js several tries at merging the older ones before any is lost. */
const MAX_LONGTERM = 40;

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Detect a provider/proxy error notice returned in place of real content — e.g.
 * a "thinking" model whose internal reasoning was truncated by too small a token
 * budget. Such text must never be stored as a memory. Conservative on purpose:
 * matches distinctive failure phrasings, not anything merely bracketed.
 * @param {string} text
 * @returns {boolean}
 */
export function isErrorNotice(text) {
    const s = String(text ?? '');
    if (!s) return false;
    return /response was truncated|increase max_?tokens|enable_thinking|internal reasoning|finished its internal|max_?tokens, or disable/i.test(s);
}

/**
 * Append durable long-term memories to an NPC, deduped against existing ones.
 * @param {string} id
 * @param {string[]} texts   One-line key facts/moments.
 * @param {{ source?: string, displayName?: string }} [meta]
 * @returns {number} how many were added.
 */
export function addLongTerm(id, texts, meta = {}) {
    const rec = ensureRecord(id, meta);
    const seen = new Set(rec.longTerm.map(e => norm(e.text)));
    let added = 0;
    for (const t of texts) {
        const text = String(t ?? '').trim();
        if (!text || isErrorNotice(text) || seen.has(norm(text))) continue;
        seen.add(norm(text));
        rec.longTerm.push({ ts: Date.now(), text, source: meta.source || 'summary' });
        added++;
    }
    if (rec.longTerm.length > MAX_LONGTERM) rec.longTerm.splice(0, rec.longTerm.length - MAX_LONGTERM);
    if (added) rec.updatedAt = Date.now();
    return added;
}

/**
 * Remove a single long-term memory from an NPC, matched by timestamp (and exact
 * text when supplied, to disambiguate the rare case of colliding timestamps).
 * Used by the memory manager when the user prunes a durable memory that no
 * longer fits the story (e.g. after editing, undoing, or branching the chat).
 * @param {string} id
 * @param {number} ts        Entry timestamp (`longTerm[].ts`).
 * @param {string} [text]    Entry text; when given, must also match.
 * @returns {boolean} true if an entry was removed.
 */
export function removeLongTerm(id, ts, text) {
    const rec = getRecord(id);
    if (!rec || !Array.isArray(rec.longTerm)) return false;
    const wantText = text === undefined ? undefined : String(text);
    const i = rec.longTerm.findIndex(e =>
        e?.ts === ts && (wantText === undefined || String(e?.text ?? '') === wantText));
    if (i === -1) return false;
    rec.longTerm.splice(i, 1);
    rec.updatedAt = Date.now();
    return true;
}

/**
 * Remove every long-term memory for an NPC (working-memory slots are left
 * intact — they roll over on their own each turn).
 * @param {string} id
 * @returns {number} how many were removed.
 */
export function clearLongTerm(id) {
    const rec = getRecord(id);
    if (!rec || !Array.isArray(rec.longTerm) || rec.longTerm.length === 0) return 0;
    const n = rec.longTerm.length;
    rec.longTerm = [];
    rec.updatedAt = Date.now();
    return n;
}

/**
 * Record a captured event against an NPC and update its memory slot
 * (contract §6: withUser -> lastWithUser, else lastAlone).
 *
 * @param {string} id            NPC stable id.
 * @param {object} ev            { key, withUser, scene, location, text, source, ts }; `key`
 *   names the reply it came from (see dropInactive).
 * @param {{ displayName?: string }} [meta]
 * @returns {NpcRecord}
 */
export function recordEvent(id, ev, meta = {}) {
    const rec = ensureRecord(id, meta);
    const ts = ev.ts ?? Date.now();

    const event = {
        ts,
        withUser: !!ev.withUser,
        scene: ev.scene ?? null,
        location: ev.location ?? '',
        source: ev.source ?? 'model',
        text: snippet(ev.text, EVENT_TEXT_LEN),
        summarized: false,
    };
    if (ev.key) event.key = ev.key;
    rec.events.push(event);
    if (rec.events.length > MAX_EVENTS) rec.events.splice(0, rec.events.length - MAX_EVENTS);

    // Placeholder slot from the raw snippet; an LLM batch summary (summarize.js)
    // overwrites this with a real recap and sets kind: 'llm'.
    if (rec.slots[event.withUser ? 'lastWithUser' : 'lastAlone']?.kind !== 'llm') {
        rec.slots[event.withUser ? 'lastWithUser' : 'lastAlone'] = snippetSlot(event);
    } else {
        // Keep the LLM summary; just refresh the timestamp until next batch.
        rec.slots[event.withUser ? 'lastWithUser' : 'lastAlone'].ts = ts;
    }

    rec.updatedAt = ts;
    return rec;
}
