import { eventSource, event_types, this_chid, characters, substituteParams, chat, name1, user_avatar, getCurrentChatId, chat_metadata, saveMetadata, getRequestHeaders, animation_duration, extension_prompt_types, extension_prompt_roles } from '../../../script.js';
import { extension_settings, getContext } from '../../extensions.js';
import { ConnectionManagerRequestService } from '../shared.js';
import { getBase64Async, saveBase64AsFile, getFileExtension, isTrueBoolean } from '../../utils.js';
import { isDirectorCharacter } from '../../group-chats.js';
import { enableTouchDrag } from '../../RossAscends-mods.js';
import { isLeakedReply } from '../npc-memory/reasoning.js';
import { mentionText } from '../npc-memory/temp-npcs.js';
import { parseLlmJson, describeUnreadableReply } from '../../llm-json.js';
import { applyScanToRoster, buildCastIds, castPromptLines, forgetScanned, isReply, locationChanged, plausibleDayAdvance, scanDue } from './scene-roster.js';
import { MAX_PHOTOS_PER_PERSON, REFERENCE_SCOPE } from '../stable-diffusion/references.js';
import { MAX_TEMP_NPCS, TEMP_NPC_LIMITS, findTempNpc, hasFieldsToSuggest, mentionedTempNpcBlock, normalizeTempNpcs, parseTempNpcImport, saveTempNpc, savedTempNpc, suggestedFields, tempNpcLines, tempNpcSuggestPrompt } from './temp-npcs.js';
import {
    loadWorldInfo,
    saveWorldInfo,
    createWorldInfoEntry,
    createNewWorldInfo,
    deleteWorldInfo,
    getFreeWorldName,
    reloadEditor,
    world_names,
    world_info_depth,
    world_info_llm_filter_profile,
    world_info_llm_filter_reasoning,
    getSortedEntries,
    METADATA_KEY,
} from '../../world-info.js';

const SETTINGS_KEY = 'world_forge';
const STYLE_CONTRACT_CLOSE = '</style_contract>';
// Dedicated extension-prompt key for the Scene Tracker injection. Separate from
// the native Author's Note ('2_floating_prompt') so the two coexist.
const SCENE_PROMPT_KEY = 'world_forge_scene';
// Profiles of temporary NPCs in the cast who are mentioned but not in the scene.
const MENTIONED_PROMPT_KEY = 'world_forge_scene_mentioned';

// ---------------------------------------------------------------------------
// Key Moments — small-LLM driven recorder that distils recent chat into
// concise entries inside the chat-bound lorebook. Reuses the same secondary
// LLM connection profile as the World Info "LLM Filter" feature.
// ---------------------------------------------------------------------------
// Side-LLM reply budgets are generous on purpose: a reasoning model's thinking
// counts against them, and running out leaves an empty or cut-off answer. A
// non-reasoning model stops at the end of its JSON, so the headroom is free there.
const KM_EXTRACT_MAX_TOKENS = 10000;
const KM_SUMMARIZE_MAX_TOKENS = 10000;
const KM_MAX_CANDIDATES = 8;

const DEFAULT_EXTRACT_PROMPT = [
    'You are analysing a roleplay/story transcript to spot KEY MOMENTS worth recording in a long-term memory lorebook.',
    'Key moments are things like: a newly developed character trait, an important plot development, a relationship change,',
    'a decision, a revelation, a gained/lost ability, or any notable event the story should remember later.',
    '',
    `Read the recent messages and list the distinct key moments you find (at most ${KM_MAX_CANDIDATES}).`,
    'Reply with ONLY a JSON array of short one-line strings, each summarising one candidate key moment.',
    'If nothing significant happened, reply with an empty array: [].',
].join('\n');

const DEFAULT_SUMMARIZE_PROMPT = [
    'You are recording selected key moments into a memory lorebook.',
    'For EACH selected key moment, write a concise, on-point description (1-3 sentences) capturing what happened and why it matters later,',
    'and provide 1-5 short trigger keywords (names, places, objects, concepts) that should make this memory resurface.',
    'ALWAYS include at least one keyword per moment — these are how the entry gets pulled back into context later.',
    'Keep descriptions factual and self-contained — they will be read out of chat context.',
    '',
    'Reply with ONLY a JSON array of objects in this exact shape:',
    '[{"title": "short label", "content": "the description", "keywords": ["kw1", "kw2"]}]',
].join('\n');

const reasoningTagRegex = /<(?:think|thinking|thought|reasoning)>[\s\S]*?<\/(?:think|thinking|thought|reasoning)>/gi;

let $kmOverlay = null;
let $kmStatus = null;
let $kmCandidates = null;
let $kmNotes = null;
let $kmRecord = null;
let kmBusy = false;
// When set, the scan is focused on a single message and its immediate
// neighbours (message N-1, N, N+1) instead of the trailing recent window.
// null means "scan the recent messages" (the default behaviour).
let kmFocusIndex = null;

function getSettings() {
    if (!extension_settings[SETTINGS_KEY] || typeof extension_settings[SETTINGS_KEY] !== 'object') {
        extension_settings[SETTINGS_KEY] = {};
    }
    const s = extension_settings[SETTINGS_KEY];
    if (typeof s.enabled !== 'boolean') s.enabled = true;
    if (typeof s.debug !== 'boolean') s.debug = true;
    if (typeof s.keyMomentsEnabled !== 'boolean') s.keyMomentsEnabled = true;
    if (typeof s.sceneTrackerEnabled !== 'boolean') s.sceneTrackerEnabled = true;
    // Global map of NPC name (normalised) → uploaded picture path, or an array of
    // paths (the main one first) when there are several. NPCs live in a
    // shared lorebook reused across chats, so their portraits persist app-wide.
    if (!s.npcPictures || typeof s.npcPictures !== 'object') s.npcPictures = {};
    if (typeof s.contextMessages !== 'number' || !Number.isFinite(s.contextMessages)) s.contextMessages = 10;
    s.contextMessages = Math.max(1, Math.min(50, Math.round(s.contextMessages)));
    // Scene Tracker auto-scan cadence: re-scan presence every N AI messages.
    // 0 = off (manual Refresh only). Scans run on the WI LLM-filter profile, so
    // they no-op silently when that profile isn't configured.
    if (typeof s.autoScanInterval !== 'number' || !Number.isFinite(s.autoScanInterval)) s.autoScanInterval = 3;
    s.autoScanInterval = Math.max(0, Math.min(50, Math.round(s.autoScanInterval)));
    // Dice oracle injection depth (in-chat, messages from the bottom): lower =
    // closer to the latest message (binds harder), higher = further back
    // (gentler). Default 1 preserves the original behaviour.
    if (typeof s.diceInjectDepth !== 'number' || !Number.isFinite(s.diceInjectDepth)) s.diceInjectDepth = 1;
    s.diceInjectDepth = Math.max(0, Math.min(20, Math.round(s.diceInjectDepth)));
    return s;
}

function log(...args) {
    if (getSettings().debug) console.log('[world-forge]', ...args);
}

function warn(...args) {
    console.warn('[world-forge]', ...args);
}

// ----------------------------- style_override ------------------------------

function buildOverrideBlock(styleOverride) {
    if (!styleOverride || typeof styleOverride !== 'object') {
        return { block: '', applied: [], skipped: [] };
    }

    const directives = Array.isArray(styleOverride.directives)
        ? styleOverride.directives.filter(s => typeof s === 'string' && s.trim().length > 0)
        : [];

    if (directives.length === 0) {
        return { block: '', applied: [], skipped: [] };
    }

    const applied = directives.map(line => {
        const colonIdx = line.indexOf(':');
        return colonIdx > 0 ? line.slice(0, colonIdx).trim() : line;
    });

    return {
        block: `<style_override>\n${directives.join('\n')}\n</style_override>`,
        applied,
        skipped: [],
    };
}

function getActiveCharacter() {
    const idx = this_chid;
    if (idx === undefined || idx === null) return null;
    return characters?.[idx] ?? null;
}

function spliceOverrideIntoChat(chatArr, block) {
    if (!Array.isArray(chatArr)) return false;
    for (const msg of chatArr) {
        if (!msg || msg.role !== 'system' || typeof msg.content !== 'string') continue;
        const anchor = msg.content.indexOf(STYLE_CONTRACT_CLOSE);
        if (anchor === -1) continue;
        const insertAt = anchor + STYLE_CONTRACT_CLOSE.length;
        msg.content = msg.content.slice(0, insertAt) + '\n\n' + block + msg.content.slice(insertAt);
        return true;
    }
    return false;
}

function onChatCompletionPromptReady(eventData) {
    const settings = getSettings();
    if (!settings.enabled) return;
    if (!eventData || eventData.dryRun) return;

    injectStyleOverride(eventData, settings);
}

function injectStyleOverride(eventData, settings) {
    const character = getActiveCharacter();
    if (!character) return;

    const styleOverride = character.data?.extensions?.world_forge?.style_override;
    const { block, applied, skipped } = buildOverrideBlock(styleOverride);
    const tag = `[world-forge] ${character.name || `chid#${this_chid}`}`;

    if (!block) {
        if (settings.debug) {
            if (skipped.length) console.warn(`${tag} → no override emitted; unknown enum values: ${skipped.join(', ')}`);
            else console.log(`${tag} → no override`);
        }
        return;
    }

    const resolvedBlock = substituteParams(block);
    const inserted = spliceOverrideIntoChat(eventData.chat, resolvedBlock);
    if (settings.debug) {
        if (inserted) console.log(`${tag} → injected style_override after </style_contract> (${applied.join(', ')})`);
        else console.warn(`${tag} → override built but no </style_contract> marker found in any system message; nothing injected`);
    }
}

/**
 * Push the per-chat Scene Tracker state into the prompt using the same engine as
 * the native Author's Note — getContext().setExtensionPrompt — under our own key.
 * This gives Author's-Note-style placement (position / depth / role) and an
 * insertion interval, and works for both Chat and Text Completion. Called before
 * each generation (GENERATION_AFTER_COMMANDS) and when the chat/scene changes.
 */
function updateSceneExtensionPrompt() {
    const ctx = getContext();
    const clear = () => ctx.setExtensionPrompt(SCENE_PROMPT_KEY, '', extension_prompt_types.NONE, 0);

    if (!getCurrentChatId()) return clear();
    const scene = getSceneData();
    if (!scene.inject) return clear();

    const block = buildSceneBlock(scene);
    if (!block) return clear();

    // Insertion-interval gate, mirroring Author's Note: count user messages and
    // only inject on the cadence the user picked (1 = always).
    const interval = scene.injectInterval;
    let userMsgs = Array.isArray(chat) ? chat.filter(m => m && m.is_user).length : 0;
    if (interval === 1) userMsgs = 1;
    if (userMsgs <= 0 || interval <= 0) return clear();
    const messagesTillInsertion = userMsgs >= interval ? (userMsgs % interval) : (interval - userMsgs);
    if (messagesTillInsertion !== 0) return clear();

    ctx.setExtensionPrompt(
        SCENE_PROMPT_KEY,
        substituteParams(block),
        scene.injectPosition,
        scene.injectDepth,
        false,
        scene.injectRole,
    );
    if (getSettings().debug) console.log('[world-forge] → scene_state set as extension prompt', { position: scene.injectPosition, depth: scene.injectDepth, role: scene.injectRole });
}

/**
 * Put the profiles of temporary NPCs who are part of the cast into the prompt
 * when they are mentioned without being in the scene. Placed like the scene
 * block, but under a key of its own: a mention counts on the turn it is made, so
 * the insertion interval does not apply.
 * @param {{mes?: string}[]} messages  The messages of the prompt; none clears the block.
 */
function updateMentionedExtensionPrompt(messages = []) {
    const ctx = getContext();
    const scene = messages.length && getCurrentChatId() ? getSceneData() : null;
    let block = '';
    if (scene?.inject && voicesNpcs(scene)) {
        block = mentionedTempNpcBlock(mentionText(messages, world_info_depth), scene.tempNpcs, {
            people: scene.present.filter(p => p.role !== 'user'),
            npcs: worldCast.npcs,
            castIds: worldCastIds,
            userNames: [name1, ...worldCast.userAliases],
        });
    }
    if (!block) return ctx.setExtensionPrompt(MENTIONED_PROMPT_KEY, '', extension_prompt_types.NONE, 0);
    ctx.setExtensionPrompt(MENTIONED_PROMPT_KEY, substituteParams(block), scene.injectPosition, scene.injectDepth, false, scene.injectRole);
}

/**
 * Whether the card about to reply voices the NPCs. Only it gets their profiles:
 * another member's card should not know what a stranger is secretly after.
 * @param {SceneData} scene
 */
function voicesNpcs(scene) {
    if (!getContext().groupId) return true;
    const director = resolveDirectorName(scene);
    const speaker = String(getActiveCharacter()?.name || '').trim();
    return !director || !!(speaker && sameCharacter(director, speaker));
}

/**
 * Runs on the messages of each prompt before it is built (`generate_interceptor`
 * in manifest.json). GENERATION_AFTER_COMMANDS is too early for mentions: in a
 * solo chat the user's message is not in the chat yet, and a reply being swiped
 * away still is.
 */
globalThis.worldForge_interceptGeneration = async function (messages) {
    updateMentionedExtensionPrompt(messages);
};

// ------------------------------- helpers -----------------------------------

function stripReasoning(text) {
    return String(text ?? '').replace(reasoningTagRegex, '').trim();
}

const KM_STOPWORDS = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'as', 'is',
    'are', 'was', 'were', 'be', 'been', 'his', 'her', 'their', 'its', 'our', 'your', 'my', 'he',
    'she', 'they', 'it', 'we', 'you', 'i', 'that', 'this', 'these', 'those', 'from', 'by', 'into',
    'about', 'after', 'before', 'when', 'while', 'then', 'than', 'has', 'have', 'had', 'will',
    'would', 'could', 'should', 'not', 'no', 'so', 'up', 'out', 'who', 'what', 'which', 'now',
]);

/**
 * Derive trigger keywords from a moment's title/content when the model didn't
 * supply any. Recorded moments are Constant (always-on), so keys aren't required
 * for activation, but they're kept as useful metadata and let an entry also be
 * found or matched by keyword if its type is later changed in the WI editor.
 * Prefers proper nouns (capitalised tokens), then any significant words.
 * @param {string} title
 * @param {string} content
 * @returns {string[]}
 */
function deriveKeywords(title, content) {
    const words = `${title} ${content}`.match(/[A-Za-z][A-Za-z'-]{2,}/g) || [];
    const proper = words.filter(w => /^[A-Z]/.test(w) && !KM_STOPWORDS.has(w.toLowerCase()));
    const pool = (proper.length ? proper : words).filter(w => !KM_STOPWORDS.has(w.toLowerCase()));

    const seen = new Set();
    const result = [];
    for (const w of pool) {
        const lower = w.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        result.push(w);
        if (result.length >= 5) break;
    }
    return result;
}

/**
 * Build the "oldest → newest" transcript of the last N visible messages.
 * @param {number} [from]  Leave out messages before this chat index.
 * @returns {string}
 */
function buildRecentTranscript(from = 0) {
    const settings = getSettings();
    const n = Math.max(1, Math.min(50, Number(settings.contextMessages) || 10));
    if (!Array.isArray(chat) || chat.length === 0) return '';

    const lines = [];
    for (let i = chat.length - 1; i >= from && lines.length < n; i--) {
        const msg = chat[i];
        if (!msg || typeof msg.mes !== 'string') continue;
        // Skip hidden/system filler but keep narrator content.
        if (msg.is_system && msg.extra?.type !== 'narrator') continue;
        if (isLeakedReply(msg)) continue;
        const speaker = msg.is_user ? (msg.name || name1) : (msg.name || 'Character');
        const body = stripReasoning(msg.mes);
        if (!body) continue;
        lines.push(`${speaker}: ${body}`);
    }
    return lines.reverse().join('\n');
}

/**
 * Build a transcript focused on a single message and its immediate neighbours
 * (centerIndex - 1, centerIndex, centerIndex + 1), clamped to the chat bounds.
 * Used when the user asks to scan a specific message number, e.g. "/keymoment 43"
 * gathers key moments from messages 42, 43 and 44.
 * @param {number} centerIndex Zero-based chat index of the focused message.
 * @returns {string}
 */
function buildTranscriptAround(centerIndex) {
    if (!Array.isArray(chat) || chat.length === 0) return '';
    const start = Math.max(0, centerIndex - 1);
    const end = Math.min(chat.length - 1, centerIndex + 1);

    const lines = [];
    for (let i = start; i <= end; i++) {
        const msg = chat[i];
        if (!msg || typeof msg.mes !== 'string') continue;
        // Skip hidden/system filler but keep narrator content.
        if (msg.is_system && msg.extra?.type !== 'narrator') continue;
        if (isLeakedReply(msg)) continue;
        const speaker = msg.is_user ? (msg.name || name1) : (msg.name || 'Character');
        const body = stripReasoning(msg.mes);
        if (!body) continue;
        lines.push(`${speaker}: ${body}`);
    }
    return lines.join('\n');
}

/**
 * Pick the transcript for the current scan: focused around a single message when
 * a message number was supplied, otherwise the trailing recent window.
 * @returns {string}
 */
function buildScanTranscript() {
    return kmFocusIndex === null ? buildRecentTranscript() : buildTranscriptAround(kmFocusIndex);
}

/**
 * Run a single secondary-LLM request via the WI LLM filter connection profile.
 * @param {string} prompt
 * @param {number} maxTokens
 * @param {{deterministic?: boolean}} [options]  `deterministic: false` keeps the profile's own samplers, for creative answers.
 * @returns {Promise<{profileId: string, prompt: string, content: string, reasoning: string}>}
 *   The raw reply: `content` is the answer (reasoning tags still in it, if the
 *   model wrote them inline), `reasoning` is what the API returned separately.
 */
async function callSmallLlm(prompt, maxTokens, { deterministic = true } = {}) {
    const profileId = String(world_info_llm_filter_profile || '');
    if (!profileId) {
        throw new Error('No Connection Profile set. Configure it under World Info → "LLM Filter".');
    }
    const result = await ConnectionManagerRequestService.sendRequest(profileId, prompt, maxTokens, {
        deterministic,
        // A creative answer keeps the profile's own settings.
        reasoningEffort: deterministic ? world_info_llm_filter_reasoning : '',
    });
    const field = key => ((result && typeof result === 'object' && key in result) ? String(result[key] ?? '') : '');
    return { profileId, prompt, content: field('content'), reasoning: field('reasoning') };
}

/**
 * Read the JSON answer out of a side-LLM reply, and record the call — readable or
 * not — in the per-turn Debug Log ("Debug Log to File" in User Settings) the same
 * way the lorebook LLM filter does. A reply that can't be read is always warned to
 * the browser console with its raw text, whatever the extension's debug setting.
 * @param {string} kind Label for the log, e.g. 'scene-tracker'
 * @param {{profileId: string, prompt: string, content: string, reasoning: string}} reply From callSmallLlm
 * @param {'object'|'array'} shape What the prompt asked for
 * @returns {{ value: any, repaired: false | 'syntax' | 'truncated', error: null } | { value: null, repaired: false, error: string }}
 */
function readSmallLlmJson(kind, reply, shape) {
    const parsed = parseLlmJson(reply.content, shape);
    const error = parsed ? null : describeUnreadableReply(reply.content, reply.reasoning);
    eventSource.emit(event_types.LLM_DECISION_CALL, {
        kind,
        profileId: reply.profileId,
        prompt: reply.prompt,
        response: reply.content,
        error,
        parsed: parsed ? { repaired: parsed.repaired } : null,
        meta: { reasoningChars: reply.reasoning.length },
    });
    if (!parsed) {
        warn(`${kind}: could not read the model reply — ${error}`, { content: reply.content, reasoningChars: reply.reasoning.length });
        return { value: null, repaired: false, error };
    }
    if (parsed.repaired) {
        warn(`${kind}: model reply needed repair (${parsed.repaired === 'truncated' ? 'cut off — kept the complete part' : 'malformed JSON'})`, reply.content);
    }
    return { ...parsed, error: null };
}

const KM_OWNER_TAG = 'world_forge_key_moments';

/**
 * Build a flat, chat-named lorebook filename for the current chat. SillyTavern's
 * World Info engine only lists flat files in the worlds directory, so the chat
 * name is encoded in the filename rather than a subfolder.
 * @param {string} chatId
 * @returns {string}
 */
function chatBookBaseName(chatId) {
    const base = `Key Moments - ${chatId}`
        .replace(/[^a-z0-9 _-]/gi, '_')
        .replace(/_{2,}/g, '_')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .substring(0, 100);
    return base || 'Key Moments';
}

/**
 * Resolve the chat-bound lorebook, creating a chat-named one if the chat isn't
 * bound yet. Returns whether we created it (so we know we may take ownership of
 * it for cleanup-on-delete; a pre-existing user-bound book is left unowned).
 * @returns {Promise<{book: string, created: boolean}>}
 */
async function getOrCreateChatBook() {
    const chatId = getCurrentChatId();
    if (!chatId) throw new Error('Open a chat first.');

    const existing = chat_metadata[METADATA_KEY];
    if (existing && world_names.includes(existing)) {
        return { book: existing, created: false };
    }

    const base = chatBookBaseName(chatId);
    const name = world_names.includes(base) ? getFreeWorldName(base) : base;
    if (!name) throw new Error('Could not allocate a lorebook name.');

    await createNewWorldInfo(name);
    chat_metadata[METADATA_KEY] = name;
    await saveMetadata();
    $('.chat_lorebook_button').addClass('world_set');
    return { book: name, created: true };
}

/**
 * Insert the given key-moment objects as keyword-triggered entries into the
 * chat-bound lorebook, with inclusion-group competition disabled for the book.
 * @param {{title: string, content: string, keywords: string[]}[]} moments
 * @returns {Promise<{book: string, added: number}>}
 */
async function insertKeyMoments(moments) {
    const { book, created } = await getOrCreateChatBook();
    const data = await loadWorldInfo(book);
    if (!data || typeof data !== 'object') throw new Error(`Failed to load lorebook "${book}".`);
    if (!data.entries || typeof data.entries !== 'object') data.entries = {};

    // Only mutate book-level settings / take ownership for books our feature
    // created or already owns — never a user's pre-existing manually-bound
    // lorebook (which must keep its own settings and survive chat deletion).
    const alreadyOwned = data.extensions?.[KM_OWNER_TAG]?.owned === true;
    if (created || alreadyOwned) {
        // Per-book flag the user requested: "Disable inclusion group competition".
        data.disable_inclusion_group_competition = true;
        // Stamp ownership so the book can be cleaned up when its chat is deleted.
        if (!data.extensions || typeof data.extensions !== 'object') data.extensions = {};
        data.extensions[KM_OWNER_TAG] = { owned: true, chat_id: String(getCurrentChatId() ?? '') };
    }

    let added = 0;
    for (const moment of moments) {
        const title = String(moment?.title ?? '').trim();
        const content = String(moment?.content ?? '').trim();
        if (!content) continue;
        let keywords = Array.isArray(moment?.keywords)
            ? moment.keywords.map(k => String(k).trim()).filter(Boolean).slice(0, 10)
            : [];
        if (keywords.length === 0) keywords = deriveKeywords(title, content);

        const entry = createWorldInfoEntry(book, data);
        if (!entry) continue;
        entry.comment = title || content.slice(0, 50);
        entry.content = content;
        entry.key = keywords;
        // Constant (always-on): key moments are injected directly and stay OUT of
        // the WI LLM filter's candidate list (getLlmFilterCandidates skips constants).
        // This stops recorded moments from diluting the filter's picks for other
        // lorebooks, while keeping them reliably in context.
        entry.constant = true;
        added++;
    }

    if (added === 0) throw new Error('Nothing to record — the model returned no usable entries.');

    await saveWorldInfo(book, data, true);
    // Refresh the editor if this book happens to be open.
    reloadEditor(book);

    return { book, added };
}

/**
 * When a chat is deleted, remove any key-moments lorebook we created for it.
 * Matches only books we own (tagged) whose recorded chat_id equals the deleted
 * chat — never a user's manually-bound or global lorebook.
 * @param {string} deletedChatId Chat name/id from CHAT_DELETED / GROUP_CHAT_DELETED
 */
async function onChatDeleted(deletedChatId) {
    try {
        const id = String(deletedChatId ?? '').replace(/\.jsonl$/i, '').trim();
        if (!id) return;

        const res = await fetch('/api/worldinfo/list', { method: 'POST', headers: getRequestHeaders() });
        if (!res.ok) return;
        const list = await res.json();
        if (!Array.isArray(list)) return;

        const owned = list.filter((w) => {
            const tag = w?.extensions?.[KM_OWNER_TAG];
            return tag?.owned === true && String(tag.chat_id ?? '') === id;
        });

        for (const w of owned) {
            const name = w.file_id;
            const deleted = await deleteWorldInfo(name);
            log(`chat "${id}" deleted → removed key-moments lorebook "${name}" (${deleted ? 'ok' : 'not found'})`);
        }
    } catch (e) {
        warn('cleanup on chat delete failed', e);
    }
}

/**
 * One-time migration: when a chat opens, flip any older keyword-triggered key
 * moments in OUR owned chat-bound book to Constant. Older recorded moments were
 * keyword-triggered and thus appeared in the WI LLM filter's candidate list;
 * making them Constant removes them from the picker (restoring its original
 * behavior) while keeping them injected. Idempotent and only touches books we
 * own — a user's manually-bound lorebook is never modified.
 */
async function migrateOwnedBookToConstant() {
    try {
        const book = chat_metadata[METADATA_KEY];
        if (!book || !world_names.includes(book)) return;

        const data = await loadWorldInfo(book);
        if (!data?.entries || typeof data.entries !== 'object') return;
        if (data.extensions?.[KM_OWNER_TAG]?.owned !== true) return; // not our book

        let changed = 0;
        for (const uid of Object.keys(data.entries)) {
            const entry = data.entries[uid];
            if (entry && !entry.constant) {
                entry.constant = true;
                changed++;
            }
        }

        if (changed > 0) {
            await saveWorldInfo(book, data, true);
            reloadEditor(book);
            log(`migrated ${changed} key-moment entr${changed === 1 ? 'y' : 'ies'} to Constant in "${book}"`);
        }
    } catch (e) {
        warn('constant migration failed (non-fatal)', e);
    }
}

// ---------------------------------------------------------------------------
// Scene Tracker — a per-chat record of the current scene: where it's happening,
// who is present, and the basic condition of each non-player character. Stored
// in chat_metadata (like the chat-bound lorebook) and optionally injected into
// the prompt so the model keeps track of scene state across turns.
// ---------------------------------------------------------------------------
const SCENE_META_KEY = 'world_forge_scene';
const SCENE_EXTRACT_MAX_TOKENS = 10000;
const TEMP_NPC_SUGGEST_MAX_TOKENS = 10000;

/** @typedef {{name: string, role: 'user'|'character'|'npc', health?: string, condition?: string, clothing?: string, mood?: string, lastLocation?: string, missesScans?: number}} ScenePerson */
/** @typedef {{name: string, days: number, note?: string}} BodyCyclePhase */
/** @typedef {{id: string, name: string, label: string, startDay: number, phases: BodyCyclePhase[], suspended: boolean}} BodyCycle */
/** @typedef {{location: string, time: string, day: number, dayLimit: number, openEnded: boolean, weekdayStart: number, month: string, startMonth: number, startYear: number, endMonth: number, endYear: number, present: ScenePerson[], director: string, inject: boolean, injectPosition: number, injectDepth: number, injectRole: number, injectInterval: number, cycles: BodyCycle[]}} SceneData */

// Weekday names, indexed to match the day-of-week anchor (weekdayStart). The
// weekday shown for a given day is derived purely from the day counter and this
// anchor, so it stays consistent as the story spans days without the model
// having to track it.
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Month names, indexed 0–11, for the anchored-calendar mode (startMonth/endMonth).
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Days in a given month, honouring Gregorian leap years for February. */
function daysInMonth(year, month) {
    if (month === 1) {
        const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
        return leap ? 29 : 28;
    }
    return MONTH_DAYS[((month % 12) + 12) % 12];
}

/** @returns {SceneData} */
function defaultSceneData() {
    return {
        location: '',
        // Free-form time of the current scene: either a clock time ("4PM") or a
        // time-of-day label ("morning", "evening", "night"). '' = unset.
        time: '',
        // Day counter for time-dependent worlds (a story spanning days 1, 2, 3…).
        // 0 = off (no day is tracked / injected).
        day: 0,
        // Day limit for the world — the day the roleplay is meant to conclude on
        // (e.g. "Day 1 of 30"). 0 = off (no limit / horizon shown). Used only when
        // the anchored calendar is off; with a calendar the horizon is the end
        // month/year below. Ignored entirely when openEnded is true.
        dayLimit: 0,
        // Open-ended story: days (and the calendar) keep counting, but no horizon
        // or "of N" / conclusion note is ever shown. For infinite roleplays.
        openEnded: false,
        // The weekday Day 1 falls on, as an index into WEEKDAYS. The weekday of
        // the current day is derived from this anchor + the day counter, so e.g.
        // weekdayStart = 2 (Tuesday) means Day 1 is Tuesday, Day 2 Wednesday, …
        // -1 = off (no weekday is derived / shown).
        weekdayStart: -1,
        // Free-form month of the current scene (e.g. "June", or a fantasy month
        // name). Settable and updated by scans like `time`. '' = unset. Used only
        // when the anchored calendar (startMonth) is off; otherwise the month is
        // derived from the day counter.
        month: '',
        // Anchored calendar: when startMonth is a real month (0–11), Day 1 is the
        // 1st of that month/year and the current month/year are DERIVED from the
        // day counter (months roll over by their real lengths). -1 = off (use the
        // free-form `month` label instead).
        startMonth: -1,
        startYear: 1,
        // Calendar horizon: the month/year the story is set to conclude in (the
        // last day of that month). -1 = off (no horizon from the calendar).
        endMonth: -1,
        endYear: 1,
        present: [],
        // Group chats only: name of the group member card that plays the NPCs
        // (e.g. an "NPC controller" card backed by a lorebook). '' = unset.
        director: '',
        // Author's-Note-style placement (injected under our own extension-prompt key).
        inject: true,
        injectPosition: extension_prompt_types.IN_CHAT, // 1 = in chat @ depth
        injectDepth: 4,
        injectRole: extension_prompt_roles.SYSTEM,       // 0 = system
        injectInterval: 1,                               // every N user messages (1 = always)
        // Recurring body states (menstrual cycle, estrus, a lunar turn), seeded
        // once from the world's [[BODY_CYCLES]] block. Derived from the day
        // counter the same way the weekday and calendar month are — never stored
        // as a current position, and never asked of the model. Empty = none.
        cycles: [],
        // Supporting characters added to this chat only (temp-npcs.js). Apart from
        // `present`, so leaving the scene keeps their profile. Also read by npc-memory.
        tempNpcs: [],
    };
}

/**
 * Read (and lazily normalise) the current chat's scene record. Returns a live
 * reference held in chat_metadata so edits mutate in place; call saveSceneData
 * to persist.
 * @returns {SceneData}
 */
function getSceneData() {
    let s = chat_metadata[SCENE_META_KEY];
    if (!s || typeof s !== 'object') {
        s = defaultSceneData();
        chat_metadata[SCENE_META_KEY] = s;
    }
    if (typeof s.location !== 'string') s.location = '';
    if (typeof s.time !== 'string') s.time = '';
    // The day `time` was set on. A scene from before this was kept has none.
    if (!Number.isFinite(s.timeDay)) s.timeDay = Number(s.day) || 0;
    if (typeof s.day !== 'number' || !Number.isFinite(s.day)) s.day = 0;
    s.day = Math.max(0, Math.round(s.day));
    if (typeof s.dayLimit !== 'number' || !Number.isFinite(s.dayLimit)) s.dayLimit = 0;
    s.dayLimit = Math.max(0, Math.min(100000, Math.round(s.dayLimit)));
    if (typeof s.openEnded !== 'boolean') s.openEnded = false;
    if (typeof s.weekdayStart !== 'number' || !Number.isFinite(s.weekdayStart)) s.weekdayStart = -1;
    s.weekdayStart = Math.round(s.weekdayStart);
    if (s.weekdayStart < 0 || s.weekdayStart > 6) s.weekdayStart = -1;
    if (typeof s.month !== 'string') s.month = '';
    if (typeof s.startMonth !== 'number' || !Number.isFinite(s.startMonth)) s.startMonth = -1;
    s.startMonth = Math.round(s.startMonth);
    if (s.startMonth < 0 || s.startMonth > 11) s.startMonth = -1;
    if (typeof s.startYear !== 'number' || !Number.isFinite(s.startYear)) s.startYear = 1;
    s.startYear = Math.round(s.startYear);
    if (typeof s.endMonth !== 'number' || !Number.isFinite(s.endMonth)) s.endMonth = -1;
    s.endMonth = Math.round(s.endMonth);
    if (s.endMonth < 0 || s.endMonth > 11) s.endMonth = -1;
    if (typeof s.endYear !== 'number' || !Number.isFinite(s.endYear)) s.endYear = 1;
    s.endYear = Math.round(s.endYear);
    // How far the last scan read (a chat length), and what it did to the day
    // counter, so `forgetScanned` can take it back.
    if (!Number.isFinite(s.scannedTo) || s.scannedTo < 0) s.scannedTo = 0;
    if (![s.lastScan?.from, s.lastScan?.day, s.lastScan?.added].every(Number.isFinite)) s.lastScan = null;
    if (!Array.isArray(s.present)) s.present = [];
    if (typeof s.director !== 'string') s.director = '';
    if (typeof s.inject !== 'boolean') s.inject = true;
    if (![extension_prompt_types.IN_PROMPT, extension_prompt_types.IN_CHAT, extension_prompt_types.BEFORE_PROMPT].includes(s.injectPosition)) s.injectPosition = extension_prompt_types.IN_CHAT;
    if (typeof s.injectDepth !== 'number' || !Number.isFinite(s.injectDepth)) s.injectDepth = 4;
    s.injectDepth = Math.max(0, Math.min(100, Math.round(s.injectDepth)));
    if (![extension_prompt_roles.SYSTEM, extension_prompt_roles.USER, extension_prompt_roles.ASSISTANT].includes(s.injectRole)) s.injectRole = extension_prompt_roles.SYSTEM;
    if (typeof s.injectInterval !== 'number' || !Number.isFinite(s.injectInterval)) s.injectInterval = 1;
    s.injectInterval = Math.max(0, Math.min(50, Math.round(s.injectInterval)));
    for (const p of s.present) {
        if (p && p.role !== 'user' && p.role !== 'character' && p.role !== 'npc') p.role = 'npc';
        if (p && (typeof p.missesScans !== 'number' || !Number.isFinite(p.missesScans))) p.missesScans = 0;
    }
    // Body cycles. Deliberately NOT part of `present`: that array is spliced on
    // removal, rebuilt from scan results, and pruned via missesScans/left, so a
    // cycle living there would vanish the moment the character left the scene. A
    // cycle definition outlives presence. Drop unusable entries individually
    // rather than discarding the set (same tolerance as normalizeDiceTables).
    if (!Array.isArray(s.cycles)) s.cycles = [];
    // Coerce in place and splice out unusable entries, rather than rebuilding the
    // array: callers (and the tracker UI) hold references to individual cycle
    // objects, and a fresh object per getSceneData() call would strand them.
    // Same in-place discipline the `present` loop above uses.
    for (let i = s.cycles.length - 1; i >= 0; i--) {
        const c = s.cycles[i];
        if (!c || typeof c !== 'object') { s.cycles.splice(i, 1); continue; }
        if (!Array.isArray(c.phases)) c.phases = [];
        for (let j = c.phases.length - 1; j >= 0; j--) {
            const ph = c.phases[j];
            const days = Math.round(Number(ph?.days));
            if (!ph || typeof ph !== 'object' || !String(ph.name || '').trim()
                || !Number.isFinite(days) || days < 1) { c.phases.splice(j, 1); continue; }
            ph.name = String(ph.name).trim();
            ph.days = days;
            if (String(ph.note || '').trim()) ph.note = String(ph.note).trim();
            else delete ph.note;
        }
        if (!c.phases.length) { s.cycles.splice(i, 1); continue; }
        c.id = String(c.id || '').trim();
        c.name = String(c.name || '').trim();
        c.label = String(c.label || '').trim() || 'cycle';
        const length = c.phases.reduce((n, ph) => n + ph.days, 0);
        let startDay = Math.round(Number(c.startDay));
        if (!Number.isFinite(startDay) || startDay < 1) startDay = 1;
        c.startDay = ((startDay - 1) % length) + 1;
        c.suspended = !!c.suspended;
    }
    if (!Array.isArray(s.tempNpcs)) s.tempNpcs = [];
    normalizeTempNpcs(s.tempNpcs);
    return s;
}

let saveSceneTimer = null;
function saveSceneData() {
    if (saveSceneTimer) clearTimeout(saveSceneTimer);
    saveSceneTimer = setTimeout(() => {
        saveSceneTimer = null;
        try {
            saveMetadata();
        } catch (e) {
            warn('saveMetadata failed', e);
        }
    }, 400);
}

/**
 * The weekday name for the scene's current day, derived from the day counter and
 * the day-of-week anchor (weekdayStart = the weekday Day 1 falls on). Returns ''
 * when no day is tracked or no anchor is set.
 * @param {SceneData} scene
 * @returns {string}
 */
function weekdayForDay(scene) {
    const day = Number(scene.day) || 0;
    const start = Number(scene.weekdayStart);
    if (day < 1 || !Number.isFinite(start) || start < 0 || start > 6) return '';
    return WEEKDAYS[(((start + (day - 1)) % 7) + 7) % 7];
}

/** Total days in one revolution of a cycle — the sum of its phase durations. */
function cycleLength(cycle) {
    return (cycle.phases || []).reduce((n, ph) => n + (Number(ph.days) || 0), 0);
}

/**
 * The cycle day for the scene's current day, derived from the day counter and the
 * cycle's anchor (startDay = the cycle day this character is on at Day 1) — the
 * same anchor-plus-counter shape as weekdayForDay. Stateless by design: nothing
 * is stored or advanced, so it cannot drift, and correcting the day counter
 * corrects the cycle for free.
 *
 * Returns 0 when no day is tracked, the cycle is suspended, or it is unusable.
 * @param {SceneData} scene
 * @param {BodyCycle} cycle
 * @returns {number} 1-based cycle day, or 0
 */
function cycleDayForDay(scene, cycle) {
    const day = Number(scene.day) || 0;
    if (day < 1 || !cycle || cycle.suspended) return 0;
    const length = cycleLength(cycle);
    if (length < 1) return 0;
    const start = Math.max(1, Math.round(Number(cycle.startDay)) || 1);
    return (((day - 1 + start - 1) % length) + length) % length + 1;
}

/**
 * The phase a given cycle day falls in — walk the phase durations until the
 * running total reaches it. Durations (rather than day ranges) are what make this
 * total: gaps and overlaps are unrepresentable, so every day in 1..length lands
 * in exactly one phase. Returns null when the day is out of range.
 * @param {BodyCycle} cycle
 * @param {number} cycleDay
 * @returns {BodyCyclePhase|null}
 */
function cyclePhaseFor(cycle, cycleDay) {
    if (!(cycleDay >= 1)) return null;
    let total = 0;
    for (const ph of cycle.phases || []) {
        total += Number(ph.days) || 0;
        if (cycleDay <= total) return ph;
    }
    return null;
}

// The world's cast as a name → npc id lookup, built from the [[NPC_MANIFEST]]
// carrier(s) on chat load (refreshWorldCast). Cached because the scene block is
// built synchronously. Empty until loaded, or when the world has no manifest.
/** @type {Map<string, string>} lowercased display name / alias → npc id ('' when several npcs share it) */
let worldCastIds = new Map();
/** @type {{npcs: import('./scene-roster.js').CastRecord[], userAliases: string[]}} the cast behind `worldCastIds` */
let worldCast = { npcs: [], userAliases: [] };

/**
 * The stable npc id (MEMORY_CONTRACT §4) a roster name refers to: the id of the
 * manifest npc whose display name, or failing that alias, equals it
 * (case-insensitive), else the slug of the name itself. A name several npcs
 * share (a family surname) identifies nobody. The same resolution npc-memory applies to
 * the scene roster (`resolveNameToId`), so a character's cycle and memory always
 * agree on who they are. A temporary NPC has the id saved with their profile.
 * @param {string} name
 * @param {import('./temp-npcs.js').TempNpc[]} [tempNpcs]
 * @returns {string} '' for an empty or shared name
 */
function npcIdForName(name, tempNpcs = []) {
    const who = String(name || '').trim();
    if (!who) return '';
    return worldCastIds.get(who.toLowerCase()) ?? findTempNpc(who, tempNpcs)?.id ?? slugifyName(who);
}

/**
 * The seeded cycle belonging to a roster person, or null. Matched strictly by
 * id (contracts/BODY_CYCLES.md §3.4): the person's name is resolved to an npc
 * id through the manifest and compared with the cycle's `id`. No fuzzy name
 * matching, so a cycle never attaches to the wrong character; a name the
 * manifest does not list as an alias simply gets no cycle.
 * @param {SceneData} scene
 * @param {string} name
 * @returns {BodyCycle|null}
 */
function findCycleForPerson(scene, name) {
    const id = npcIdForName(name, scene.tempNpcs);
    if (!id) return null;
    return (scene.cycles || []).find(c => c.id === id) || null;
}

/**
 * The cycle line for a person in the scene, or '' when they have none active.
 * @param {SceneData} scene
 * @param {string} name
 * @returns {string}
 */
function cycleNoteForPerson(scene, name) {
    const cycle = findCycleForPerson(scene, name);
    if (!cycle) return '';
    const cycleDay = cycleDayForDay(scene, cycle);
    if (!cycleDay) return '';
    const phase = cyclePhaseFor(cycle, cycleDay);
    if (!phase) return '';
    const head = `${cycle.label || 'cycle'}: ${phase.name} (day ${cycleDay} of ${cycleLength(cycle)})`;
    return phase.note ? `${head} — ${phase.note}` : head;
}

/** True when the anchored calendar is in use (a start month is set and a day is tracked). */
function calendarActive(scene) {
    return Number(scene.startMonth) >= 0 && Number(scene.startMonth) <= 11 && (Number(scene.day) || 0) >= 1;
}

/**
 * The derived calendar date for the scene's current day, anchoring Day 1 to the
 * 1st of the start month/year and walking forward (day − 1) days through real
 * month lengths. Returns {year, month, dom} (month 0–11), or null when the
 * calendar is off. Day-of-month is computed to roll months over correctly even
 * though the injected block only surfaces the month and year.
 * @param {SceneData} scene
 */
function calendarDateForDay(scene) {
    if (!calendarActive(scene)) return null;
    let year = Number(scene.startYear) || 0;
    let month = Number(scene.startMonth);
    let offset = (Number(scene.day) || 0) - 1; // days past the 1st
    // Bounded walk so a runaway day counter can never spin forever.
    for (let guard = 0; guard < 200000 && offset >= daysInMonth(year, month); guard++) {
        offset -= daysInMonth(year, month);
        month++;
        if (month > 11) { month = 0; year++; }
    }
    return { year, month, dom: offset + 1 };
}

/**
 * The day number on which an anchored-calendar story concludes — the last day of
 * the end month/year, counted from Day 1 = the 1st of the start month/year.
 * Returns 0 when there is no calendar horizon, or when the end precedes the start.
 * @param {SceneData} scene
 */
function calendarDayLimit(scene) {
    if (!calendarActive(scene)) return 0;
    if (Number(scene.endMonth) < 0 || Number(scene.endMonth) > 11) return 0;
    let year = Number(scene.startYear) || 0;
    let month = Number(scene.startMonth);
    const endYear = Number(scene.endYear) || 0;
    const endMonth = Number(scene.endMonth);
    if (endYear < year || (endYear === year && endMonth < month)) return 0; // end before start
    let count = 0;
    for (let guard = 0; guard < 200000 && !(year === endYear && month === endMonth); guard++) {
        count += daysInMonth(year, month);
        month++;
        if (month > 11) { month = 0; year++; }
    }
    return count + daysInMonth(endYear, endMonth); // include the full end month
}

/**
 * The horizon day count actually shown as "Day X of N", or 0 when there is none.
 * Open-ended stories have no horizon; otherwise the calendar's end date wins when
 * a calendar is active, falling back to the manual day limit.
 * @param {SceneData} scene
 */
function effectiveDayLimit(scene) {
    if (scene.openEnded) return 0;
    if (calendarActive(scene)) return calendarDayLimit(scene);
    return Number(scene.dayLimit) || 0;
}

/** "Anna", "Anna and Tom", "Anna, Mira and Tom". */
function listNames(people) {
    const names = people.map(p => p.name);
    if (names.length <= 1) return names.join('');
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Tolerant person-name comparison: exact (case-insensitive), or one name is the
 * first word of the other ("Anna" ↔ "Anna Johansson"). Mirrors the group LLM
 * router's first-token matching so the scene block never tells a card not to
 * speak for the very character it is playing under a shorter/longer name.
 */
function sameCharacter(a, b) {
    const x = String(a || '').trim().toLowerCase();
    const y = String(b || '').trim().toLowerCase();
    if (!x || !y) return false;
    if (x === y) return true;
    const [shorter, longer] = x.length <= y.length ? [x, y] : [y, x];
    return longer.startsWith(`${shorter} `) || longer.startsWith(`${shorter}'`);
}

/**
 * Stable id slug of a name — MEMORY_CONTRACT §4: lowercase, non-alphanumerics →
 * `_`, collapsed, trimmed (`Anna Larsson` → `anna_larsson`). Same rule as
 * npc-memory's `slugify`, kept local so this extension works without it.
 */
function slugifyName(name) {
    return String(name ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '');
}

/** Group member characters of the currently selected group (solo chat = []). */
function getGroupMembers() {
    const ctx = getContext();
    const group = ctx.groupId ? (ctx.groups || []).find(g => g.id === ctx.groupId) : null;
    if (!group) return [];
    return (group.members || [])
        .map(avatar => characters.find(c => c.avatar === avatar))
        .filter(Boolean);
}

/**
 * The group member card that plays the NPCs: the explicit per-chat selection
 * when set, otherwise the single Director/NPC-tagged member (same tag
 * classification the group LLM router uses). Ambiguous (several tagged) or
 * none → ''.
 * @param {SceneData} scene
 * @returns {string}
 */
function resolveDirectorName(scene) {
    const explicit = String(scene.director || '').trim();
    if (explicit) return explicit;
    const tagged = getGroupMembers().filter(isDirectorCharacter);
    return tagged.length === 1 ? String(tagged[0].name || '').trim() : '';
}

/**
 * Render the scene record as a narrative, prompt-friendly block that states the
 * location and — crucially — WHO PLAYS WHOM, so the model never speaks for the
 * human player or for characters owned by other group members.
 *
 * In group chats the block is speaker-aware: generateGroupWrapper sets the
 * active character (this_chid) before Generate() fires GENERATION_AFTER_COMMANDS,
 * so by the time updateSceneExtensionPrompt rebuilds this block we know which
 * member is about to reply and can phrase the framing from their perspective
 * ("you are replying as Anna" / "the NPCs are played by you, the World Director").
 *
 * Lines with no data are omitted; returns '' when there's nothing to inject.
 * @param {SceneData} scene
 * @returns {string}
 */
function buildSceneBlock(scene) {
    const lines = [];
    const location = String(scene.location || '').trim();
    if (location) lines.push(`The current scene takes place at: ${location}`);
    const day = Number(scene.day) || 0;
    const cal = calendarDateForDay(scene);
    if (day >= 1) {
        const limit = effectiveDayLimit(scene);
        const weekday = weekdayForDay(scene);
        const dayPart = `Day ${day}${limit >= 1 ? ` of ${limit}` : ''}`;
        lines.push(`Current day: ${weekday ? `${weekday}, ${dayPart}` : dayPart}.`);

        if (cal) {
            lines.push(`Current month: ${MONTHS[cal.month]}, Year ${cal.year}.`);
        } else {
            const month = String(scene.month || '').trim();
            if (month) lines.push(`Current month: ${month}.`);
        }

        if (limit >= 1) {
            if (day >= limit) {
                lines.push('This is the final day — bring the story toward its conclusion.');
            } else if (cal && Number(scene.endMonth) >= 0) {
                lines.push(`The story is set to conclude at the end of ${MONTHS[scene.endMonth]}, Year ${scene.endYear} (Day ${limit}); pace events accordingly.`);
            } else {
                lines.push(`The story is set to conclude on Day ${limit}; pace events accordingly.`);
            }
        }
    } else {
        // No day counter yet: a free-form month label may still apply.
        const month = String(scene.month || '').trim();
        if (month) lines.push(`Current month: ${month}.`);
    }
    const time = String(scene.time || '').trim();
    if (time) lines.push(`Current time: ${time}`);

    const present = (scene.present || []).filter(p => p && String(p.name || '').trim());
    if (present.length) {
        const players = present.filter(p => p.role === 'user');
        const cast = present.filter(p => p.role === 'character');
        const npcs = present.filter(p => p.role === 'npc');

        const isGroup = !!getContext().groupId;
        const speaker = isGroup ? String(getActiveCharacter()?.name || '').trim() : '';
        const director = isGroup ? resolveDirectorName(scene) : '';
        const speakerIsDirector = !!(speaker && director && sameCharacter(director, speaker));

        lines.push(`Present in the scene: ${present.map(p => p.name).join(', ')}.`);

        if (players.length) {
            const them = players.length > 1 ? 'them' : players[0].name;
            lines.push(`${listNames(players)} ${players.length > 1 ? 'are' : 'is'} played by the human player. Never speak, act, or decide for ${them}.`);
        }

        if (isGroup) {
            if (speakerIsDirector) {
                lines.push(`You are ${speaker}, the World Director: you narrate the scene and voice the NPCs.`);
            } else if (speaker) {
                lines.push(`You are currently replying as ${speaker}.`);
            }
            // "Do not write dialogue/decisions" (not "do not mention"): an omniscient
            // Director card may still describe other cast members in its narration.
            for (const c of cast) {
                if (speaker && sameCharacter(c.name, speaker)) continue;
                lines.push(`${c.name} is played by their own character card. Do not write dialogue or make decisions for ${c.name}.`);
            }
            if (npcs.length) {
                const are = npcs.length > 1 ? 'are NPCs' : 'is an NPC';
                if (speakerIsDirector) {
                    if (npcs.length > 1) {
                        lines.push(`${listNames(npcs)} are NPCs for you to voice. All of them are present in the scene — give each of them their own voice and presence in your reply; don't focus on just one and let the others fade out.`);
                    } else {
                        lines.push(`${npcs[0].name} is an NPC for you to voice.`);
                    }
                } else if (director) {
                    lines.push(`${listNames(npcs)} ${are} played by ${director}, the World Director. Do not write dialogue or make decisions for ${npcs.length > 1 ? 'them' : npcs[0].name}.`);
                } else {
                    lines.push(`${listNames(npcs)} ${are} in the scene.`);
                }
            }
        } else {
            if (cast.length) lines.push(`You are playing ${listNames(cast)}.`);
            if (npcs.length) {
                const are = npcs.length > 1 ? 'are NPCs' : 'is an NPC';
                lines.push(`${listNames(npcs)} ${are} ${cast.length ? 'also ' : ''}played by you, acting as the World Director.`);
                if (npcs.length > 1) {
                    lines.push('All of them are present in the scene — give each of them their own voice and presence in your reply; don\'t focus on just one and let the others fade out.');
                }
            }
        }

        const status = [];
        for (const p of present) {
            if (p.role === 'user') continue;
            // Physical status stays on the character's headline; clothing and mood get
            // their own indented lines beneath it so they read as distinct facts.
            const bits = [];
            if (String(p.health || '').trim()) bits.push(`health: ${p.health.trim()}`);
            if (String(p.condition || '').trim()) bits.push(`condition: ${p.condition.trim()}`);
            if (String(p.lastLocation || '').trim()) bits.push(`last seen: ${p.lastLocation.trim()}`);
            const extra = [];
            if (String(p.clothing || '').trim()) extra.push(`  Wearing: ${p.clothing.trim()}`);
            if (String(p.mood || '').trim()) extra.push(`  Mood: ${p.mood.trim()}`);
            // Derived, never scanned — see the cycles note in getSceneData. The
            // `role === 'user'` guard above also keeps a protagonist cycle out of
            // the prompt on its own, which is what contracts/BODY_CYCLES.md §7
            // defers until the {{user}} id rule is settled.
            const cycleNote = cycleNoteForPerson(scene, p.name);
            if (cycleNote) extra.push(`  ${cycleNote.charAt(0).toUpperCase()}${cycleNote.slice(1)}`);
            if (bits.length || extra.length) {
                status.push(`- ${p.name}${bits.length ? ` — ${bits.join('; ')}` : ''}`);
                status.push(...extra);
            }
        }
        if (status.length) {
            lines.push('Character status:');
            lines.push(...status);
        }

        if (voicesNpcs(scene)) {
            lines.push(...tempNpcLines(present.filter(p => p.role !== 'user'), scene.tempNpcs, worldCastIds));
        }
    }

    if (!lines.length) return '';
    return `<scene_state>\n${lines.join('\n')}\n</scene_state>`;
}

const NEW_MESSAGES_MARK = '=== NEW MESSAGES ===';

const SCENE_EXTRACT_PROMPT = [
    'You are tracking the current SCENE of a roleplay/story transcript.',
    'From the recent messages, determine the present state of the scene:',
    '- "location": a short description of where the scene is currently happening.',
    '- "time": the current time of the scene if it can be told from the text — either a clock time (e.g. "4PM")',
    '  or a time of day (e.g. "morning", "noon", "evening", "night"). Use "" if it is unknown.',
    '- "month": the current month if it can be told from the text (e.g. "June", or a fantasy month name). Use "" if it is unknown.',
    '- "dayAdvance": the number of WHOLE days that pass because of an explicit time skip (sleeping through to the',
    '  next morning, "three days later", etc.). Use 0 if the scene stays on the same day. If the transcript has a',
    `  "${NEW_MESSAGES_MARK}" line, count only skips below it: the ones above are already counted.`,
    '- "present": the characters/NPCs (and the user, if they are in the scene) who are at "location" at the END of the transcript.',
    '  If the scene moved during these messages, leave out anyone who stayed behind at an earlier place.',
    '  For each, give: "name"; "role" (one of "user", "character", or "npc" — "character" = a main AI character, "npc" = a minor/side character);',
    '  and for non-user entries the best current "health" (e.g. healthy, wounded, exhausted),',
    '  "condition" (any injury/soreness/status, or "" if none), "clothing" (what they are currently wearing, or "" if unknown),',
    '  "mood" (their current emotional state, e.g. calm, angry, flustered, aroused, or "" if unknown),',
    '  and "lastLocation" (where they were last seen, or "").',
    '- "left": the names of anyone who VISIBLY EXITED the scene in these recent messages — they walked out, fled,',
    '  were taken away, teleported, hung up, died, or otherwise clearly departed. List a name here ONLY when the text',
    '  shows an actual departure. Do NOT list someone merely because they stopped being mentioned — silence is not leaving.',
    'Base everything ONLY on the transcript. Use "" for anything unknown. Do not invent characters.',
    '',
    'Reply with ONLY a JSON object of this exact shape:',
    '{"location": "...", "time": "...", "month": "...", "dayAdvance": 0, "present": [{"name": "...", "role": "npc", "health": "...", "condition": "...", "clothing": "...", "mood": "...", "lastLocation": "..."}], "left": ["..."]}',
].join('\n');

/**
 * Tolerant JSON-object extractor for World-Forge carrier payloads ([[DICE_TABLES]],
 * [[BODY_CYCLES]], …). Deliberately does no repair; side-LLM replies go through
 * readSmallLlmJson instead.
 * @param {string} text
 * @returns {Record<string, any>|null}
 */
function extractJsonObject(text) {
    if (!text) return null;
    const s = String(text).replace(/```(?:json)?/gi, '').trim();
    try {
        const v = JSON.parse(s);
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* fall through */ }
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start !== -1 && end > start) {
        try {
            const v = JSON.parse(s.slice(start, end + 1));
            if (v && typeof v === 'object' && !Array.isArray(v)) return v;
        } catch { /* give up */ }
    }
    return null;
}

// ------------------------- world calendar seed ----------------------------
// Optional producer hand-off: a World-Forge export may carry a world-level
// [[WORLD_CALENDAR]] lorebook entry whose JSON payload declares the world's
// starting date, ending date (or that it is open-ended), and the weekday Day 1
// falls on. When present, a brand-new chat's Scene Tracker seeds its date fields
// from it. This is a graceful enhancement — worlds without the block (and older
// exports) simply keep the manual, per-chat behavior. See the calendar block in
// the World-Forge ⇄ Extension sync contract (contracts/WORLD_FORGE_SYNC.md).
const WORLD_CALENDAR_MARKER = '[[WORLD_CALENDAR]]';

/** Coerce arbitrary input to a 0–11 month index, or -1 when unusable. */
function coerceMonthIndex(v) {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 0 && n <= 11 ? n : -1;
}

/**
 * Read the world's [[WORLD_CALENDAR]] block, if any. Tolerant of absence and
 * malformed payloads: returns the parsed object or null, never throws. Expected
 * shape (all optional, month is 0–11):
 *   {"schema":1,"weekdayOfDay1":2,"start":{"month":5,"year":1},"end":{"month":11,"year":1}}
 * `end` null/absent/"infinite" ⇒ the story is open-ended.
 * @returns {Promise<Record<string, any>|null>}
 */
async function readWorldCalendar() {
    let entries;
    try {
        entries = await getSortedEntries();
    } catch (e) {
        warn('world calendar: could not read world info', e);
        return null;
    }
    const entry = (Array.isArray(entries) ? entries : [])
        .find(e => e && !e.disable && String(e.comment || '').includes(WORLD_CALENDAR_MARKER));
    if (!entry) return null;
    const payload = extractJsonObject(String(entry.content || ''));
    if (!payload) {
        log('world calendar: entry found but payload was unparseable');
        return null;
    }
    return payload;
}

/**
 * Seed a brand-new chat's Scene Tracker date fields from the world's
 * [[WORLD_CALENDAR]] block. Fires only when the user has not set up ANY date
 * tracking yet (a pristine record), so it never clobbers hand-set values; absent
 * or older worlds leave the manual behavior untouched.
 */
async function maybeSeedCalendarFromWorld() {
    if (!getCurrentChatId()) return;
    const scene = getSceneData();
    const pristine = (Number(scene.day) || 0) === 0 && scene.weekdayStart === -1
        && scene.startMonth === -1 && scene.endMonth === -1 && (Number(scene.dayLimit) || 0) === 0
        && !scene.openEnded && !String(scene.month || '').trim();
    if (!pristine) return;

    const cal = await readWorldCalendar();
    if (!cal) return;
    // The chat may have changed (or the user may have started editing) while the
    // world info was loading; only seed if it is still pristine.
    if ((Number(scene.day) || 0) !== 0 || scene.startMonth !== -1 || scene.weekdayStart !== -1) return;

    let touched = false;
    const wd = Math.round(Number(cal.weekdayOfDay1));
    if (Number.isFinite(wd) && wd >= 0 && wd <= 6) { scene.weekdayStart = wd; touched = true; }

    const startMonth = cal.start ? coerceMonthIndex(cal.start.month) : -1;
    if (startMonth >= 0) {
        scene.startMonth = startMonth;
        scene.startYear = Math.round(Number(cal.start.year)) || 1;
        // A world that defines a calendar implies the story opens on its Day 1.
        scene.day = 1;
        touched = true;

        const open = cal.end == null || cal.end === 'infinite';
        if (open) {
            scene.openEnded = true;
        } else {
            const endMonth = coerceMonthIndex(cal.end.month);
            if (endMonth >= 0) {
                scene.endMonth = endMonth;
                scene.endYear = Math.round(Number(cal.end.year)) || scene.startYear;
            }
        }
    }

    if (touched) {
        log('seeded scene calendar from world [[WORLD_CALENDAR]] block');
        saveSceneData();
        if (sceneOpen) renderScene();
        updateSceneExtensionPrompt();
    }
}

// ------------------------------ body cycles ---------------------------------
// Optional producer hand-off: a World-Forge export may carry a world-level
// [[BODY_CYCLES]] lorebook entry declaring recurring body states (a menstrual
// cycle, a species' estrus, a lunar turn) per character — a phase list with
// durations, the cycle day each character is on at Day 1, and a terse behavioral
// note per phase. A brand-new chat seeds its cycle definitions from it; the phase
// itself is then DERIVED from the day counter on every block build, exactly as
// the weekday and anchored month are. Graceful enhancement: worlds without the
// block keep behaving as before. See contracts/BODY_CYCLES.md (schema 1;
// World-Forge emits it since 2026-12-05, Compiler Step 7.10).
const BODY_CYCLES_MARKER = '[[BODY_CYCLES]]';
// Highest carrier schema this consumer implements (contracts/BODY_CYCLES.md).
const BODY_CYCLES_SCHEMA = 1;

/**
 * Validate/normalise a [[BODY_CYCLES]] payload (contracts/BODY_CYCLES.md §3).
 * Tolerant per the contract's §5: an unusable cycle is dropped individually with
 * a warning rather than discarding the set. Returns a (possibly empty) array.
 * @param {Record<string, any>|null} payload
 * @returns {BodyCycle[]}
 */
function normalizeBodyCycles(payload) {
    const out = [];
    const cycles = Array.isArray(payload?.cycles) ? payload.cycles : [];
    for (const c of cycles) {
        if (!c || typeof c !== 'object') continue;
        const id = String(c.id || '').trim();
        if (!id) { log('body cycles: dropping a cycle with no id'); continue; }

        const phases = (Array.isArray(c.phases) ? c.phases : [])
            .filter(ph => ph && typeof ph === 'object' && String(ph.name || '').trim())
            .map(ph => {
                const days = Math.round(Number(ph.days));
                return {
                    name: String(ph.name).trim(),
                    days: Number.isFinite(days) && days >= 1 ? days : 0,
                    ...(String(ph.note || '').trim() ? { note: String(ph.note).trim() } : {}),
                };
            })
            .filter(ph => ph.days >= 1);
        if (!phases.length) { log(`body cycles: dropping "${id}" — no usable phases`); continue; }

        const length = phases.reduce((n, ph) => n + ph.days, 0);
        // Out of range wraps rather than erroring (§5); non-integer falls back to 1.
        let startDay = Math.round(Number(c.startDay));
        if (!Number.isFinite(startDay) || startDay < 1) startDay = 1;
        startDay = ((startDay - 1) % length) + 1;

        out.push({
            id,
            // Display name for roster matching. The carrier is keyed by stable slug
            // (MEMORY_CONTRACT.md §4) while the scene roster is keyed by name, so
            // the slug is de-slugged as a starting point and replaced by the
            // manifest display name at seed time. Display only: the roster is
            // matched to a cycle by id (findCycleForPerson).
            name: String(c.name || '').trim() || id.replace(/_/g, ' ').replace(/\b\w/g, m => m.toUpperCase()),
            label: String(c.label || '').trim() || 'cycle',
            startDay,
            phases,
            suspended: false,
        });
    }
    return out;
}

/**
 * Read the [[BODY_CYCLES]] blocks of every active lorebook and merge their cycles
 * (contracts/BODY_CYCLES.md §2). A character has one cycle: when an id repeats, the
 * first in sorted-entries order wins. Same enabled-but-inert carrier convention as
 * [[WORLD_CALENDAR]] and [[DICE_TABLES]]: entries with `disable: true` are skipped,
 * so the producer must emit the entry enabled and keep it inert with `key: []` +
 * `constant: false`.
 * @returns {Promise<BodyCycle[]>} normalised cycles; empty when absent/unusable
 */
async function readWorldBodyCycles() {
    let entries;
    try {
        entries = await getSortedEntries();
    } catch (e) {
        warn('body cycles: could not read world info', e);
        return [];
    }
    const carriers = (Array.isArray(entries) ? entries : [])
        .filter(e => e && !e.disable && String(e.comment || '').includes(BODY_CYCLES_MARKER));
    /** @type {Map<string, BodyCycle>} */
    const byId = new Map();
    for (const entry of carriers) {
        const book = entry.world || '';
        const payload = extractJsonObject(String(entry.content || ''));
        if (!payload) {
            warn(`body cycles: unparseable payload in "${book}"; skipping that entry`);
            continue;
        }
        const schema = Number(payload.schema) || 1;
        if (schema > BODY_CYCLES_SCHEMA) {
            // Forward-compatible (§5.1): read the schema-1 fields, ignore the rest.
            // §5.2 lists what that costs; producers emit schema 1 until v2 lands here.
            log(`body cycles: payload schema ${schema} > supported ${BODY_CYCLES_SCHEMA} in "${book}"; reading schema-1 fields only`);
        }
        for (const cycle of normalizeBodyCycles(payload)) {
            if (byId.has(cycle.id)) {
                warn(`body cycles: dropping a second cycle for "${cycle.id}" from "${book}"; the first one wins`);
                continue;
            }
            byId.set(cycle.id, cycle);
        }
    }
    return [...byId.values()];
}

/**
 * On chat load: refresh the cached cast lookup (cycles are matched to the roster
 * by npc id through it), then seed a brand-new chat's cycle definitions from the
 * world's [[BODY_CYCLES]] block. Seeding fires only when no cycles are recorded
 * yet (a pristine record), so it never clobbers a user's edits or a suspend they
 * have set.
 *
 * Note this seeds definitions only — never a current position. The phase is
 * always derived from the day counter (cycleDayForDay), so nothing here needs to
 * run again as days pass.
 */
async function maybeSeedBodyCyclesFromWorld() {
    const chatId = getCurrentChatId();
    if (!chatId) return;
    const scene = getSceneData();
    const hadCycles = (scene.cycles || []).length > 0;
    const records = await refreshWorldCast();
    if (getCurrentChatId() !== chatId) return;
    if (hadCycles) {
        // The cast may have changed which roster names resolve to a cycle.
        if (sceneOpen) renderPresent();
        updateSceneExtensionPrompt();
        return;
    }

    const cycles = await readWorldBodyCycles();
    if (!cycles.length) return;
    // The chat may have changed (or the user may have started editing) while the
    // world info was loading; only seed if it is still pristine.
    if (getCurrentChatId() !== chatId || (getSceneData().cycles || []).length) return;

    // Display names from the manifest, for the stored record only — matching
    // goes by id. A cycle whose id matches no npc still seeds (§5.1): the
    // producer guarantees the join (Compiler Step 7.10c), a hand-authored world
    // may not.
    const byId = new Map(records.map(r => [r.id, r]));
    for (const c of cycles) {
        const rec = byId.get(c.id);
        if (rec?.displayName) c.name = rec.displayName;
        else if (records.length) warn(`body cycles: "${c.id}" matches no [[NPC_MANIFEST]] npc; it applies only to a roster name that slugs to that id`);
    }

    scene.cycles = cycles;
    log(`seeded ${cycles.length} body cycle(s) from world [[BODY_CYCLES]] block`);
    saveSceneData();
    if (sceneOpen) renderScene();
    updateSceneExtensionPrompt();
}

/**
 * Reload the cached [[NPC_MANIFEST]] cast: `worldCast` and the name → npc id
 * lookup `worldCastIds`. Never throws.
 * @returns {Promise<{id: string, displayName: string, aliases: string[]}[]>} the records read
 */
async function refreshWorldCast() {
    const chatId = getCurrentChatId();
    const cast = await readWorldCast();
    // A slow read for a chat we have since left must not overwrite the new one's cast.
    if (getCurrentChatId() !== chatId) return cast.npcs;
    worldCast = cast;
    worldCastIds = buildCastIds(cast.npcs);
    return cast.npcs;
}

// ------------------------------- dice oracle --------------------------------
// Manual pre-narration randomizer (Scene Tracker "Dice" tab). The user rolls
// against world-authored tables BEFORE the model writes a recounted story, a
// temporary character, or a random event about to happen, and the resolved
// facts are injected as authoritative context — the dice fix WHAT is true so
// the model doesn't have to invent it. Procedures carry a tense (recount vs.
// event, §3.7) and a duration in replies (§3.6); both are snapshotted per roll.
// Tables come from a world-level [[DICE_TABLES]] lorebook entry (same
// enabled-but-inert carrier convention as [[WORLD_CALENDAR]]); without one the
// built-in demo tables below are offered. Payload schema, step grammar, and
// the one-exchange lifecycle are specified in contracts/DICE_ORACLE.md.
const DICE_TABLES_MARKER = '[[DICE_TABLES]]';
// The NPC Memory Manifest carrier (MEMORY_CONTRACT) — the world's authoritative
// cast registry. Read (not injected) to offer a "pin an existing character into
// this roll" picker in the Dice tab. Unlike the dice carrier it is disable:true,
// so the roster reader must NOT filter disabled entries out.
const NPC_MANIFEST_MARKER = '[[NPC_MANIFEST]]';
const DICE_PROMPT_KEY = 'world_forge_dice';
const DICE_META_KEY = 'world_forge_dice';
// Injection duration (contracts/DICE_ORACLE.md §3.6): how many upcoming model
// replies a roll stays armed for. 1 = the original single-reply behavior.
const DICE_DEFAULT_TURNS = 1;
const DICE_MAX_TURNS = 20;
// Procedure tenses (§3.7). `recount` is the default/fallback for any other value.
const DICE_MODE_RECOUNT = 'recount';
const DICE_MODE_EVENT = 'event';

// Demo fallback so the feature is testable in any world. A world
// [[DICE_TABLES]] entry with at least one valid procedure fully replaces this.
const BUILTIN_DICE_TABLES = {
    schema: 2,
    pools: {
        personality: ['reckless', 'shy and easily flustered', 'boastful', 'gentle', 'hot-tempered', 'deadpan', 'clumsy', 'overconfident'],
        body_type: ['short and wiry', 'tall and lanky', 'broad and heavy-set', 'soft and round', 'compact and athletic', 'gangly, all elbows'],
        event_kind: ['a sudden change in the weather', 'an unexpected arrival', 'a nearby commotion', 'a small accident', 'a piece of surprising news', 'something breaking or going wrong'],
    },
    procedures: [
        {
            id: 'recall_story',
            label: 'Past story (recall)',
            steps: [
                {
                    id: 'valence', label: 'How it turned out', roll: '1d20',
                    outcomes: { '1-7': 'bad', '8-14': 'mixed', '15-20': 'great' },
                    text: { bad: 'it went wrong / ended in embarrassment', mixed: 'a ridiculous mess, but a fond one', great: 'it turned out genuinely great' },
                },
                {
                    id: 'injured', label: 'Anyone hurt', roll: '1d6',
                    outcomes: { '1-2': 'yes', '3-6': 'no' },
                    when: { valence: ['bad', 'mixed'] },
                },
                {
                    id: 'severity', label: 'How bad', roll: '1d10',
                    outcomes: { '1-5': 'minor', '6-8': 'moderate', '9-10': 'serious' },
                    text: { minor: 'minor — walked it off', moderate: 'moderate — needed patching up', serious: 'serious — left a lasting mark' },
                    when: { injured: 'yes' },
                },
                {
                    id: 'goal', label: 'Did they pull it off', roll: '1d20',
                    outcomes: { '1-10': 'no', '11-20': 'yes' },
                },
            ],
        },
        {
            id: 'temp_npc',
            label: 'Temporary NPC',
            steps: [
                { id: 'personality', label: 'Personality', pick: 'personality' },
                { id: 'body', label: 'Build', pick: 'body_type' },
            ],
        },
        {
            id: 'random_event',
            label: 'Random event (happening now)',
            mode: 'event',
            turns: 3, // an unfolding event wants to stay in context for a few replies
            steps: [
                { id: 'what', label: 'What happens', pick: 'event_kind' },
                {
                    id: 'tenor', label: 'How it lands', roll: '1d20',
                    outcomes: { '1-8': 'trouble', '9-14': 'mixed', '15-20': 'welcome' },
                    text: { trouble: 'it makes things harder / raises the stakes', mixed: 'it cuts both ways', welcome: 'it turns out to be a lucky break' },
                },
                {
                    id: 'focus', label: 'Who it centers on', roll: '1d6',
                    outcomes: { '1-3': 'the player', '4-6': 'someone already present' },
                },
            ],
        },
    ],
};

/** Roll an NdM(+/-K) formula (or bare number). Returns null when unparseable. */
function rollDiceFormula(formula) {
    const text = String(formula ?? '').trim();
    const m = /^(\d+)\s*d\s*(\d+)\s*([+-]\s*\d+)?$/i.exec(text);
    if (!m) {
        const n = Number(text);
        return Number.isFinite(n) ? Math.round(n) : null;
    }
    const count = Number(m[1]);
    const sides = Number(m[2]);
    if (count < 1 || count > 100 || sides < 1) return null;
    let total = m[3] ? Number(m[3].replace(/\s+/g, '')) : 0;
    for (let i = 0; i < count; i++) {
        total += 1 + Math.floor(Math.random() * sides);
    }
    return total;
}

/** Map a roll total to its outcome key via "a-b" / "n" range keys, or null. */
function matchDiceOutcome(outcomes, total) {
    for (const [range, key] of Object.entries(outcomes || {})) {
        const m = /^(\d+)\s*-\s*(\d+)$/.exec(String(range).trim());
        if (m) {
            if (total >= Number(m[1]) && total <= Number(m[2])) return String(key);
        } else if (Number(String(range).trim()) === total) {
            return String(key);
        }
    }
    return null;
}

/** Is one step's `when` gate satisfied by the outcome keys resolved so far? */
function diceWhenSatisfied(when, resolvedKeys) {
    for (const [stepId, accepted] of Object.entries(when || {})) {
        const got = resolvedKeys[stepId];
        const list = Array.isArray(accepted) ? accepted : [accepted];
        if (got === undefined || !list.map(String).includes(got)) return false;
    }
    return true;
}

/**
 * Coerce a `turns` value (contracts/DICE_ORACLE.md §3.6) to an integer in
 * [1, DICE_MAX_TURNS], or null when absent/unusable so a caller can fall back.
 */
function normDiceTurns(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 1) return null;
    return Math.min(n, DICE_MAX_TURNS);
}

/** Coerce a procedure `mode` (§3.7) — anything but 'event' is 'recount'. */
function normDiceMode(v) {
    return v === DICE_MODE_EVENT ? DICE_MODE_EVENT : DICE_MODE_RECOUNT;
}

/** A step is a pick (pool name or inline array) XOR a roll with outcomes. */
function isValidDiceStep(step) {
    if (!step || typeof step !== 'object' || typeof step.id !== 'string' || !step.id) return false;
    const isPick = typeof step.pick === 'string' || Array.isArray(step.pick);
    const isRoll = step.roll !== undefined && step.outcomes && typeof step.outcomes === 'object';
    return isPick !== isRoll ? (isPick || isRoll) : false;
}

/**
 * Validate/normalise a [[DICE_TABLES]] payload (contracts/DICE_ORACLE.md §3).
 * Tolerant per the contract: bad pools/steps/procedures are dropped one by one;
 * returns null only when nothing usable remains (⇒ caller falls back).
 * @param {Record<string, any>} payload
 * @returns {{pools: Record<string, string[]>, procedures: any[]}|null}
 */
function normalizeDiceTables(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const pools = {};
    if (payload.pools && typeof payload.pools === 'object') {
        for (const [name, arr] of Object.entries(payload.pools)) {
            if (!Array.isArray(arr)) continue;
            const values = arr.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());
            if (values.length) pools[name] = values;
        }
    }
    // Payload-level defaults; a procedure may override each (§3.5–§3.7).
    const payloadTurns = normDiceTurns(payload.turns) ?? DICE_DEFAULT_TURNS;
    const procedures = [];
    for (const proc of Array.isArray(payload.procedures) ? payload.procedures : []) {
        if (!proc || typeof proc !== 'object' || typeof proc.id !== 'string' || !proc.id) continue;
        const steps = (Array.isArray(proc.steps) ? proc.steps : []).filter(isValidDiceStep);
        if (!steps.length) {
            warn(`dice: procedure '${proc.id}' has no valid steps, dropped`);
            continue;
        }
        procedures.push({
            id: proc.id,
            label: typeof proc.label === 'string' && proc.label.trim() ? proc.label.trim() : proc.id,
            // Recount (past) vs event (about to happen now) — picks the default framing.
            mode: normDiceMode(proc.mode),
            // Optional per-procedure lead-in for the injected block; falls back
            // to the payload-level `framing`, then the built-in default.
            framing: typeof proc.framing === 'string' ? proc.framing.trim() : '',
            // Default duration seeded into the UI; procedure overrides payload.
            turns: normDiceTurns(proc.turns) ?? payloadTurns,
            steps,
        });
    }
    if (!procedures.length) return null;
    const framing = typeof payload.framing === 'string' ? payload.framing.trim() : '';
    return { pools, procedures, framing, turns: payloadTurns };
}

/** Read the world's [[DICE_TABLES]] entry; null when absent/unusable. */
async function readWorldDiceTables() {
    let entries;
    try {
        entries = await getSortedEntries();
    } catch (e) {
        warn('dice: could not read world info', e);
        return null;
    }
    const entry = (Array.isArray(entries) ? entries : [])
        .find(e => e && !e.disable && String(e.comment || '').includes(DICE_TABLES_MARKER));
    if (!entry) return null;
    const payload = extractJsonObject(String(entry.content || ''));
    if (!payload) {
        log('dice: [[DICE_TABLES]] entry found but payload was unparseable');
        return null;
    }
    return normalizeDiceTables(payload);
}

/**
 * The world's cast, for pinning an existing character into a roll (Variant A —
 * the dice fix the situation; the character is authored, not rolled). Sourced
 * from the [[NPC_MANIFEST]] carrier(s) (MEMORY_CONTRACT) — the authoritative
 * registry. Returns a sorted, de-duped list of display names; empty when the
 * world ships no manifest (older worlds — the picker then simply hides).
 *
 * Preferred path reuses the npc-memory consumer's aggregated index. That matters
 * because in a **group chat** `getSortedEntries()` returns only the active card's
 * lorebook, so the per-NPC lorebooks that carry the manifests (the Director-card
 * / per-character setup) are missing — npc-memory's reader explicitly gathers
 * every group member's lorebook to fix exactly this. Reusing it keeps the dice
 * picker's cast identical to what memory tracks. Falls back to a self-contained
 * single-book read when npc-memory isn't installed.
 */
async function readWorldNpcRoster() {
    const names = (await readWorldCast()).npcs
        .map(r => r.displayName)
        .filter(Boolean);
    return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

/**
 * The world's cast as manifest records — `{id, displayName, aliases}` keyed by
 * the stable slug id (MEMORY_CONTRACT §4) — plus the names `personas.user`
 * lists for the player. Shared by the Scene Tracker roster, the dice cast picker
 * (display names) and the body-cycles seed (slug id → roster name join,
 * contracts/BODY_CYCLES.md §3.4). Empty when the world ships no manifest.
 * Never throws.
 * @returns {Promise<{npcs: {id: string, displayName: string, aliases: string[]}[], userAliases: string[]}>}
 */
async function readWorldCast() {
    const personaNames = user => [user?.name, ...(Array.isArray(user?.aliases) ? user.aliases : [])]
        .map(n => String(n || '').trim())
        .filter(Boolean);
    const clean = r => ({
        id: String(r?.id || '').trim(),
        displayName: typeof r?.displayName === 'string' ? r.displayName.trim() : '',
        aliases: (Array.isArray(r?.aliases) ? r.aliases : [])
            .map(a => String(a || '').trim())
            .filter(Boolean),
    });
    // Preferred: the npc-memory index (multi-book + group-member aware).
    try {
        const { loadIndex } = await import('../npc-memory/manifest-reader.js');
        const index = await loadIndex();
        const records = [...(index?.byId?.values?.() ?? [])].map(clean).filter(r => r.id);
        if (records.length) return { npcs: records, userAliases: personaNames(index.personas?.user) };
        // npc-memory present but saw no manifest NPCs — fall through to the local
        // read (covers a world-forge-only install path or an odd load order).
    } catch (e) {
        log('npc-memory manifest reader unavailable; using local roster read', e);
    }
    // Fallback: self-contained read. Handles the common single-card case; a group
    // chat may still miss other members' books (that's what the preferred path is for).
    let entries;
    try {
        entries = await getSortedEntries();
    } catch (e) {
        warn('could not read world info for the NPC roster', e);
        return { npcs: [], userAliases: [] };
    }
    /** @type {Map<string, {id: string, displayName: string, aliases: string[]}>} */
    const byId = new Map();
    /** @type {string[]} */
    const userAliases = [];
    for (const entry of (Array.isArray(entries) ? entries : [])) {
        // No `!disable` filter: the manifest carrier is emitted disable:true.
        if (!entry || !String(entry.comment || '').includes(NPC_MANIFEST_MARKER)) continue;
        const payload = extractJsonObject(String(entry.content || ''));
        const npcs = payload && Array.isArray(payload.npcs) ? payload.npcs : [];
        userAliases.push(...personaNames(payload?.personas?.user));
        for (const npc of npcs) {
            const rec = clean(npc);
            // Same id fallback as npc-memory's reader: slug of the display name.
            if (!rec.id) rec.id = slugifyName(rec.displayName);
            if (!rec.id) continue;
            const prev = byId.get(rec.id);
            if (!prev) { byId.set(rec.id, rec); continue; }
            if (rec.displayName) prev.displayName = rec.displayName;
            for (const a of rec.aliases) if (!prev.aliases.includes(a)) prev.aliases.push(a);
        }
    }
    return { npcs: [...byId.values()], userAliases };
}

/**
 * Walk one procedure's steps in order, rolling/picking each one. Steps whose
 * `when` gate is unmet (or whose pool/range is broken) resolve nothing.
 * @returns {{id: string, label: string, value: string, detail: string}[]}
 */
function resolveDiceProcedure(tables, proc) {
    const facts = [];
    const resolvedKeys = {};
    for (const step of proc.steps) {
        if (step.when && !diceWhenSatisfied(step.when, resolvedKeys)) continue;
        const label = typeof step.label === 'string' && step.label.trim() ? step.label.trim() : step.id;
        if (step.pick !== undefined) {
            const pool = Array.isArray(step.pick) ? step.pick.filter(v => typeof v === 'string' && v.trim()) : tables.pools[step.pick];
            if (!Array.isArray(pool) || !pool.length) {
                warn(`dice: step '${step.id}' references empty/unknown pool, skipped`);
                continue;
            }
            const value = String(pool[Math.floor(Math.random() * pool.length)]).trim();
            resolvedKeys[step.id] = value; // `when` matches the picked string itself
            facts.push({ id: step.id, label, value, detail: `1 of ${pool.length}` });
        } else {
            const total = rollDiceFormula(step.roll);
            if (total === null) {
                warn(`dice: step '${step.id}' has an unparseable roll '${step.roll}', skipped`);
                continue;
            }
            const key = matchDiceOutcome(step.outcomes, total);
            if (key === null) {
                warn(`dice: step '${step.id}' rolled ${total}, matched no outcome range, skipped`);
                continue;
            }
            resolvedKeys[step.id] = key;
            const value = (step.text && typeof step.text[key] === 'string' && step.text[key].trim()) ? step.text[key].trim() : key;
            facts.push({ id: step.id, label, value, detail: `${String(step.roll).trim()} → ${total}` });
        }
    }
    return facts;
}

/**
 * Per-chat oracle state, in chat_metadata (like the scene record). Holds a LIST
 * of kept results (`entries`): rolling ADDS one, so several can be armed at once
 * (e.g. two temp NPCs plus an event). Each entry counts down independently over
 * its own `turnsTotal` replies and drops out when spent; the user can re-roll or
 * remove any entry, and Clear removes them all. All entries are injected together
 * as one <dice_oracle> block. Entries are ephemeral by design: never canon, never
 * written to memory (contracts/DICE_ORACLE.md §1).
 */
function newDiceEntryId() {
    return `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * One rolled procedure's contribution to an entry — its facts plus the
 * provenance (procedureId, tense, framing) needed to re-roll or un-merge it.
 * A plain (unmerged) entry has exactly one part; merging concatenates parts.
 */
function normalizeDicePart(p) {
    if (!p || typeof p !== 'object') return null;
    const facts = (Array.isArray(p.facts) ? p.facts : [])
        .filter(f => f && typeof f === 'object' && typeof f.value === 'string');
    if (!facts.length) return null;
    return {
        procedureId: typeof p.procedureId === 'string' ? p.procedureId : '',
        label: typeof p.label === 'string' ? p.label : '',
        mode: normDiceMode(p.mode),
        framing: typeof p.framing === 'string' ? p.framing : '',
        facts,
    };
}

/** Coerce one stored entry to a valid shape, or null to drop it. */
function normalizeDiceEntry(e) {
    if (!e || typeof e !== 'object') return null;
    // Accept the multi-part shape, or migrate a legacy single-part entry (flat
    // procedureId/label/mode/framing/facts) into one part so older chats load.
    const rawParts = Array.isArray(e.parts)
        ? e.parts
        : [{ procedureId: e.procedureId, label: e.label, mode: e.mode, framing: e.framing, facts: e.facts }];
    const parts = rawParts.map(normalizeDicePart).filter(Boolean);
    if (!parts.length) return null;
    const total = normDiceTurns(e.turnsTotal) ?? DICE_DEFAULT_TURNS;
    const remaining = normDiceTurns(e.turnsRemaining) ?? total;
    // Existing cast members pinned into this scene (Variant A). Display names only,
    // de-duped; ephemeral like every dice fact — never written to memory.
    const castNames = [...new Set((Array.isArray(e.castNames) ? e.castNames : [])
        .filter(n => typeof n === 'string' && n.trim())
        .map(n => n.trim()))];
    return {
        id: typeof e.id === 'string' && e.id ? e.id : newDiceEntryId(),
        parts,
        turnsTotal: total,
        turnsRemaining: Math.min(remaining, total),
        consumed: e.consumed === true,
        castNames,
    };
}

/** An entry's effective tense: any 'event' part makes the whole group present-tense. */
function diceEntryMode(e) {
    return e.parts.some(p => p.mode === DICE_MODE_EVENT) ? DICE_MODE_EVENT : DICE_MODE_RECOUNT;
}

/** All facts across an entry's parts, in part-then-step order. */
function diceEntryFacts(e) {
    return e.parts.flatMap(p => p.facts);
}

/** Header label: parts joined so a merged entry reads e.g. "Past fling + Recall". */
function diceEntryLabel(e) {
    return e.parts.map(p => p.label || p.procedureId || 'Result').join(' + ') || 'Result';
}

function getDiceData() {
    let d = chat_metadata[DICE_META_KEY];
    if (!d || typeof d !== 'object') {
        d = {};
        chat_metadata[DICE_META_KEY] = d;
    }
    if (!Array.isArray(d.entries)) {
        // Migrate a legacy single-slot record (pre-accumulation) into one entry.
        const legacy = (d.armed && Array.isArray(d.facts) && d.facts.length)
            ? normalizeDiceEntry({
                procedureId: '', label: d.procedureLabel, mode: d.mode, framing: d.framing,
                facts: d.facts, turnsTotal: d.turnsTotal, turnsRemaining: d.turnsRemaining, consumed: d.consumed,
            })
            : null;
        d.entries = legacy ? [legacy] : [];
        for (const k of ['armed', 'consumed', 'facts', 'procedureLabel', 'framing', 'mode', 'turnsTotal', 'turnsRemaining']) delete d[k];
    }
    d.entries = d.entries.map(normalizeDiceEntry).filter(Boolean);
    return d;
}

// Default lead-ins when neither the procedure nor the payload supplies a
// `framing`, keyed by mode (contracts/DICE_ORACLE.md §3.5/§3.7). Deliberately
// light: they establish the facts as true and hand interpretation to the
// world's own instructions, rather than dictating tone. The recount default
// frames a past memory; the event default frames something happening NOW,
// based on the roll.
const DEFAULT_DICE_FRAMING = 'Here are the established facts for the memory, encounter, or character being recounted. Treat them as true, and follow this world\'s guidance on how to interpret and narrate them:';
const DEFAULT_DICE_FRAMING_EVENT = 'The following is happening right now in the scene — not a memory. These dice results establish what unfolds; treat them as true, narrate the event playing out in the present, and follow this world\'s guidance on how to interpret it:';

function defaultDiceFraming(mode) {
    return mode === DICE_MODE_EVENT ? DEFAULT_DICE_FRAMING_EVENT : DEFAULT_DICE_FRAMING;
}

/**
 * The lead-in for an entry's combined block: the first part that carries an
 * explicit framing wins, otherwise the built-in default keyed by the entry's
 * (merged) tense. Merged parts share one lead-in — that's the point of merging.
 */
function diceEntryFraming(e) {
    const explicit = e.parts.find(p => p.framing && p.framing.trim());
    return explicit ? explicit.framing.trim() : defaultDiceFraming(diceEntryMode(e));
}

/** One entry's block: its framing lead-in, its `- label: value` facts, and any pinned cast. */
function buildDiceEntryText(e) {
    const framing = diceEntryFraming(e);
    const lines = diceEntryFacts(e).map(f => `- ${f.label || f.id}: ${f.value}`);
    // Pinned existing cast (Variant A): the dice fix the situation, not these
    // characters — instruct the model to render them from their own profile.
    const cast = Array.isArray(e.castNames) ? e.castNames : [];
    if (cast.length) {
        const plural = cast.length > 1;
        lines.push(`- Also present and participating: ${cast.join(', ')} — established character${plural ? 's' : ''} from this world. Portray ${plural ? 'each' : 'them'} from their own established profile (voice, body, manner, psychology), never from the rolled facts above; the dice fix the situation, not ${plural ? 'these characters' : 'this character'}.`);
    }
    return [framing, ...lines].join('\n');
}

/** Assemble all kept entries into one model-facing <dice_oracle> block (no dice math). */
function buildDiceBlock(dice) {
    const entries = dice.entries.filter(e => diceEntryFacts(e).length);
    if (!entries.length) return '';
    return [
        '<dice_oracle>',
        entries.map(buildDiceEntryText).join('\n\n'),
        '</dice_oracle>',
    ].join('\n');
}

/** The exact text injected into the prompt (after macro substitution), or ''. */
function diceInjectedText() {
    const block = buildDiceBlock(getDiceData());
    return block ? substituteParams(block) : '';
}

/** Set/clear the oracle injection while any entry is armed (same engine as the scene block). */
function updateDiceExtensionPrompt() {
    const ctx = getContext();
    const clear = () => ctx.setExtensionPrompt(DICE_PROMPT_KEY, '', extension_prompt_types.NONE, 0);
    if (!getCurrentChatId()) return clear();
    const text = diceInjectedText();
    if (!text) return clear();
    // System role, in-chat at a user-set depth (messages from the bottom). Lower
    // binds harder (depth 1 sits right above the latest message); higher is
    // gentler. Configurable via the Dice tab; default 1 (§ getSettings).
    const depth = getSettings().diceInjectDepth;
    ctx.setExtensionPrompt(DICE_PROMPT_KEY, text, extension_prompt_types.IN_CHAT, depth, false, extension_prompt_roles.SYSTEM);
    log('→ dice_oracle set as extension prompt', { entries: getDiceData().entries.length, depth });
}

/** Remove one kept entry by id; with no id, clear them all. */
function clearDiceEntries(id) {
    const dice = getDiceData();
    dice.entries = id ? dice.entries.filter(e => e.id !== id) : [];
    if (id) diceMergeSelection.delete(id); else diceMergeSelection.clear();
    saveSceneData(); // debounced chat_metadata save (shared with the scene record)
    updateDiceExtensionPrompt();
    if (sceneOpen) renderDicePane();
}

/** Remove one pinned cast member from a kept entry (Variant A). */
function detachDiceCast(id, name) {
    const dice = getDiceData();
    const entry = dice.entries.find(e => e.id === id);
    if (!entry || !Array.isArray(entry.castNames)) return;
    entry.castNames = entry.castNames.filter(n => n !== name);
    saveSceneData();
    updateDiceExtensionPrompt();
    renderDicePane();
}

/**
 * The valid alternatives for one rolled fact, resolved from the world's live
 * tables so the user can swap a single value without re-rolling the rest:
 * a pick step's pool values, or a roll step's distinct outcome phrases. Returns
 * null when there's no real choice or the source step is no longer in the loaded
 * tables (edited/removed) — then the value stays static, non-editable.
 */
function diceFactOptions(part, fact) {
    if (!diceTables || !part) return null;
    const proc = diceTables.procedures.find(p => p.id === part.procedureId);
    const step = proc && (proc.steps || []).find(s => s.id === fact.id);
    if (!step) return null;
    let opts = [];
    if (step.pick !== undefined) {
        const pool = Array.isArray(step.pick) ? step.pick : diceTables.pools[step.pick];
        opts = Array.isArray(pool) ? pool.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : [];
    } else if (step.outcomes && typeof step.outcomes === 'object') {
        // Distinct display values across the outcome keys (text[key], else the key).
        for (const key of Object.values(step.outcomes)) {
            const v = (step.text && typeof step.text[key] === 'string' && step.text[key].trim())
                ? step.text[key].trim() : String(key);
            if (!opts.includes(v)) opts.push(v);
        }
    }
    opts = [...new Set(opts)];
    return opts.length > 1 ? opts : null;
}

/**
 * Manually override one fact's value (targeted by entry id + part index + step
 * id). Changes only that fact — it does NOT re-evaluate `when` gates, so it's a
 * surface override of the surfaced value, not a re-roll. Re-injects immediately.
 */
function setDiceFactValue(entryId, partIndex, factId, value) {
    const dice = getDiceData();
    const entry = dice.entries.find(e => e.id === entryId);
    const part = entry && entry.parts && entry.parts[partIndex];
    const fact = part && Array.isArray(part.facts) ? part.facts.find(f => f.id === factId) : null;
    if (!fact || fact.value === value) return;
    fact.value = value;
    fact.detail = 'edited'; // the original roll/pick detail no longer describes this value
    saveSceneData();
    updateDiceExtensionPrompt();
    renderDicePane();
}

/** GENERATION_ENDED: every armed entry has now shaped a reply — mark them spent. */
function onDiceGenerationEnded() {
    if (!getCurrentChatId()) return;
    const dice = getDiceData();
    let changed = false;
    for (const e of dice.entries) {
        if (!e.consumed) { e.consumed = true; changed = true; }
    }
    if (changed) {
        saveSceneData();
        if (sceneOpen) renderDicePane();
    }
}

/**
 * MESSAGE_SENT: the user is advancing past a reply the armed entries shaped, so
 * each spent entry burns one of its remaining replies; entries that reach zero
 * drop out and the rest re-arm for the next reply. Decrementing here (not on
 * GENERATION_ENDED) keeps swipes free — a swipe retells the same beat. Entries
 * added since the last generation aren't consumed yet, so they wait untouched.
 */
function onDiceMessageSent() {
    if (!getCurrentChatId()) return;
    const dice = getDiceData();
    if (!dice.entries.length) return;
    const before = dice.entries.length;
    let changed = false;
    const kept = [];
    for (const e of dice.entries) {
        if (!e.consumed) { kept.push(e); continue; }
        e.turnsRemaining = Math.max(0, (Number(e.turnsRemaining) || 1) - 1);
        e.consumed = false;
        changed = true;
        if (e.turnsRemaining > 0) kept.push(e);
    }
    if (!changed && kept.length === before) return;
    dice.entries = kept;
    log(`dice: reply spent, ${kept.length} entr${kept.length === 1 ? 'y' : 'ies'} still armed`);
    saveSceneData();
    updateDiceExtensionPrompt();
    if (sceneOpen) renderDicePane();
}

// ------------------------- dice oracle: UI ---------------------------------
// Lazily-loaded tables for the Dice tab: the world's [[DICE_TABLES]] payload
// when present, otherwise the built-in demo set. Reset on chat change.
let diceTables = null;
let diceUsingBuiltin = false;
let diceLoaded = false;
let diceLoading = false;
let diceSelectedProcedureId = '';
let dicePreviewOpen = true; // remember the "Sent to the model" preview's open/closed state
// Ids of kept results ticked for merging (survives re-render; pruned to live entries).
const diceMergeSelection = new Set();
// The world's cast (display names from [[NPC_MANIFEST]]) and the names currently
// ticked to attach to the NEXT roll. Attached names are snapshot onto the entry
// at roll time, so editing the manifest later never disturbs a kept result.
let diceRoster = [];
let diceRosterLoaded = false;
const diceSelectedCast = new Set();

async function loadDiceTables() {
    if (diceLoading) return;
    diceLoading = true;
    try {
        const world = await readWorldDiceTables();
        if (world) {
            diceTables = world;
            diceUsingBuiltin = false;
        } else {
            diceTables = normalizeDiceTables(BUILTIN_DICE_TABLES);
            diceUsingBuiltin = true;
        }
        diceLoaded = true;
        // Load the cast roster for the "pin an existing character" picker (Variant
        // A). Independent of the tables — a world with no dice tables can still
        // have a manifest, and vice versa; a failure here never blocks rolling.
        try {
            diceRoster = await readWorldNpcRoster();
        } catch (e) {
            warn('dice: NPC roster load failed', e);
            diceRoster = [];
        }
        diceRosterLoaded = true;
        // Drop any ticked cast names no longer in the roster.
        for (const n of [...diceSelectedCast]) if (!diceRoster.includes(n)) diceSelectedCast.delete(n);
        // Keep the current selection if it still exists, else default to first.
        const ids = diceTables.procedures.map(p => p.id);
        if (!ids.includes(diceSelectedProcedureId)) diceSelectedProcedureId = ids[0] || '';
    } catch (e) {
        warn('dice: table load failed', e);
        diceTables = normalizeDiceTables(BUILTIN_DICE_TABLES);
        diceUsingBuiltin = true;
        diceLoaded = true;
    } finally {
        diceLoading = false;
        if (sceneOpen) { renderDicePane(); seedDiceTurnsInput(); seedDiceDepthInput(); }
    }
}

function renderDicePane() {
    const $source = $('#wf_dice_source');
    const $select = $('#wf_dice_procedure');
    const $result = $('#wf_dice_result');
    if (!$select.length) return;

    if (!diceLoaded) {
        $source.text('Loading tables…').removeClass('wf_dice_builtin');
        $select.empty();
        $result.empty();
        if (!diceLoading) void loadDiceTables();
        return;
    }

    const procedures = (diceTables && diceTables.procedures) || [];
    $source
        .text(diceUsingBuiltin
            ? 'Using built-in demo tables (no [[DICE_TABLES]] in this world).'
            : `Using this world's [[DICE_TABLES]] — ${procedures.length} procedure${procedures.length === 1 ? '' : 's'}.`)
        .toggleClass('wf_dice_builtin', diceUsingBuiltin);

    $select.empty();
    for (const proc of procedures) {
        $('<option></option>').val(proc.id).text(proc.label).appendTo($select);
    }
    if (!procedures.some(p => p.id === diceSelectedProcedureId)) diceSelectedProcedureId = procedures[0]?.id || '';
    $select.val(diceSelectedProcedureId);
    $('#wf_dice_roll').toggleClass('wf_dice_disabled', procedures.length === 0);

    // Cast picker: chips of the world's roster ([[NPC_MANIFEST]]); ticking a name
    // pins that existing character into the NEXT roll. While the roster is still
    // loading the row stays hidden (don't flash the empty hint); once loaded it
    // shows either the chips or, when the world has no cast manifest, a short hint
    // so the feature's absence is legible instead of silently missing.
    const $castRow = $('#wf_dice_cast_row');
    const $cast = $('#wf_dice_cast');
    const $castLabel = $castRow.find('.wf_dice_cast_label');
    $cast.empty();
    if (!diceRosterLoaded) {
        $castRow.hide();
    } else if (diceRoster.length) {
        $castRow.show();
        $castLabel.show();
        for (const name of diceRoster) {
            const on = diceSelectedCast.has(name);
            $('<div></div>').addClass('menu_button wf_dice_cast_chip').toggleClass('wf_dice_cast_on', on)
                .attr('title', on ? `${name} will be pinned into the next roll — click to unpin` : `Pin ${name} into the next roll`)
                .text(name)
                .on('click', function () {
                    if (diceSelectedCast.has(name)) diceSelectedCast.delete(name); else diceSelectedCast.add(name);
                    renderDicePane();
                }).appendTo($cast);
        }
    } else {
        // Loaded, but no cast: make the absence explicit (a group/Director world
        // whose manifests failed to load reads the same as one with none — the
        // hint tells the user which, instead of a silently missing control).
        $castRow.show();
        $castLabel.hide();
        $('<div></div>').addClass('wf_dice_cast_empty')
            .text('No cast manifest in this world — pinning an existing character is unavailable.')
            .appendTo($cast);
    }

    // Render the kept results (each survives tab/chat re-open until spent or
    // removed), then a preview of the exact text this injects into the prompt.
    const dice = getDiceData();
    // Drop selections whose entries no longer exist (spent/removed since last render).
    const liveIds = new Set(dice.entries.map(e => e.id));
    for (const sel of [...diceMergeSelection]) if (!liveIds.has(sel)) diceMergeSelection.delete(sel);

    $result.empty();
    if (!dice.entries.length) return;

    // Selection + merge are only meaningful once more than one result is kept.
    const selectable = dice.entries.length > 1;
    if (!selectable) diceMergeSelection.clear();

    // "Merge selected" control — appears once two or more kept results are ticked.
    if (diceMergeSelection.size >= 2) {
        const $bar = $('<div></div>').addClass('wf_dice_merge_bar');
        $('<div></div>').addClass('menu_button menu_button_primary wf_dice_merge_btn')
            .attr('title', 'Combine the ticked results into a single prompt block under one lead-in.')
            .html(`<i class="fa-solid fa-object-group"></i> <span>Merge selected (${diceMergeSelection.size})</span>`)
            .on('click', () => mergeDiceEntries(new Set(diceMergeSelection))).appendTo($bar);
        $bar.appendTo($result);
    }

    for (const e of dice.entries) {
        const merged = e.parts.length > 1;
        const $card = $('<div></div>').addClass('wf_dice_entry')
            .toggleClass('wf_dice_spent', e.consumed).toggleClass('wf_dice_merged', merged);
        const $head = $('<div></div>').addClass('wf_dice_entry_head');
        if (selectable) {
            $('<input>').attr('type', 'checkbox').addClass('wf_dice_entry_check')
                .attr('title', 'Select for merging').prop('checked', diceMergeSelection.has(e.id))
                .on('change', function () {
                    if (this.checked) diceMergeSelection.add(e.id); else diceMergeSelection.delete(e.id);
                    renderDicePane();
                }).appendTo($head);
        }
        $('<span></span>').addClass('wf_dice_entry_label').text(diceEntryLabel(e)).appendTo($head);
        const isEvent = diceEntryMode(e) === DICE_MODE_EVENT;
        $('<span></span>').addClass('wf_dice_mode_chip').toggleClass('wf_dice_mode_event', isEvent)
            .text(isEvent ? 'happening now' : 'recount').appendTo($head);
        $('<span></span>').addClass('wf_dice_entry_turns').text(diceEntryTurnsNote(e)).appendTo($head);
        const $btns = $('<span></span>').addClass('wf_dice_entry_btns');
        $('<div></div>').addClass('wf_dice_entry_btn menu_button menu_button_icon').attr('title', 'Re-roll this result')
            .html('<i class="fa-solid fa-rotate"></i>').on('click', () => rerollDiceEntry(e.id)).appendTo($btns);
        if (merged) {
            $('<div></div>').addClass('wf_dice_entry_btn menu_button menu_button_icon').attr('title', 'Split back into separate results')
                .html('<i class="fa-solid fa-object-ungroup"></i>').on('click', () => splitDiceEntry(e.id)).appendTo($btns);
        }
        $('<div></div>').addClass('wf_dice_entry_btn menu_button menu_button_icon').attr('title', 'Remove this result')
            .html('<i class="fa-solid fa-xmark"></i>').on('click', () => clearDiceEntries(e.id)).appendTo($btns);
        $btns.appendTo($head);
        $head.appendTo($card);
        // Facts grouped by part; a merged entry labels each part so provenance stays legible.
        for (const [pi, part] of e.parts.entries()) {
            if (merged) {
                $('<div></div>').addClass('wf_dice_part_label').text(part.label || part.procedureId || 'Result').appendTo($card);
            }
            for (const f of part.facts) {
                const $fact = $('<div></div>').addClass('wf_dice_fact');
                $('<div></div>').addClass('wf_dice_fact_label').text(f.label || f.id).appendTo($fact);
                // Editable when its source step still offers alternatives: a dropdown
                // of the pool / outcome options so the user can swap one value without
                // re-rolling. Otherwise a plain, non-editable value.
                const opts = diceFactOptions(part, f);
                if (opts) {
                    const values = opts.includes(f.value) ? opts : [f.value, ...opts];
                    const $sel = $('<select></select>').addClass('wf_dice_fact_value wf_dice_fact_select text_pole')
                        .attr('title', 'Swap this rolled value for another option from its pool (no re-roll)');
                    for (const v of values) {
                        $('<option></option>').val(v).text(v).prop('selected', v === f.value).appendTo($sel);
                    }
                    $sel.on('change', function () { setDiceFactValue(e.id, pi, f.id, String($(this).val())); });
                    $sel.appendTo($fact);
                } else {
                    $('<div></div>').addClass('wf_dice_fact_value').text(f.value).appendTo($fact);
                }
                if (f.detail) $('<div></div>').addClass('wf_dice_fact_detail').text(f.detail).appendTo($fact);
                $fact.appendTo($card);
            }
        }
        // Pinned existing cast on this kept result — removable chips.
        if (Array.isArray(e.castNames) && e.castNames.length) {
            const $castLine = $('<div></div>').addClass('wf_dice_entry_cast');
            $('<span></span>').addClass('wf_dice_entry_cast_label').text('Also here:').appendTo($castLine);
            for (const name of e.castNames) {
                const $chip = $('<span></span>').addClass('wf_dice_cast_chip wf_dice_cast_on wf_dice_entry_cast_chip')
                    .attr('title', `Remove ${name} from this result`)
                    .on('click', () => detachDiceCast(e.id, name));
                $('<span></span>').text(name).appendTo($chip);
                $('<i></i>').addClass('fa-solid fa-xmark').appendTo($chip);
                $chip.appendTo($castLine);
            }
            $castLine.appendTo($card);
        }
        $card.appendTo($result);
    }

    // Exact text sent to the model (after macro substitution), so the user can
    // see what the roll actually injects into the prompt.
    const injected = diceInjectedText();
    if (injected) {
        const $pv = $('<details></details>').addClass('wf_dice_preview').prop('open', dicePreviewOpen);
        $pv.on('toggle', function () { dicePreviewOpen = this.open; });
        $('<summary></summary>').addClass('wf_dice_preview_head').text('Sent to the model').appendTo($pv);
        $('<pre></pre>').addClass('wf_dice_preview_body').text(injected).appendTo($pv);
        $pv.appendTo($result);
    }
}

/** Compact per-entry status: how many of the model's replies it will still shape. */
function diceEntryTurnsNote(e) {
    if (!e.consumed) {
        const rem = e.turnsRemaining || e.turnsTotal || 1;
        return rem > 1 ? `armed · ${rem} replies` : 'armed · next reply';
    }
    const left = Math.max(0, (e.turnsRemaining || 1) - 1);
    return left > 0 ? `shaped · ${left} more` : 'shaped · clears next message';
}

/** Read the Dice tab's duration field, clamped to [1, DICE_MAX_TURNS]. */
function readDiceTurnsInput() {
    return normDiceTurns($('#wf_dice_turns').val()) ?? DICE_DEFAULT_TURNS;
}

/** Reflect the saved injection depth into the Dice tab's depth field. */
function seedDiceDepthInput() {
    const $d = $('#wf_dice_depth');
    if ($d.length) $d.val(getSettings().diceInjectDepth);
}

/** Seed the duration field from the selected procedure's default (§3.6). */
function seedDiceTurnsInput() {
    const $t = $('#wf_dice_turns');
    if (!$t.length || !diceTables) return;
    const proc = diceTables.procedures.find(p => p.id === diceSelectedProcedureId);
    $t.val(proc && Number.isFinite(proc.turns) ? proc.turns : DICE_DEFAULT_TURNS);
}

function onDiceRoll() {
    if (!getCurrentChatId()) { setSceneStatus('Open a chat before rolling.', true); return; }
    if (!diceLoaded || !diceTables) { void loadDiceTables(); return; }
    const proc = diceTables.procedures.find(p => p.id === diceSelectedProcedureId);
    if (!proc) { setSceneStatus('No procedure selected.', true); return; }

    const facts = resolveDiceProcedure(diceTables, proc);
    if (!facts.length) { setSceneStatus('That procedure produced no facts (check its tables).', true); return; }

    const turns = readDiceTurnsInput();
    const dice = getDiceData();
    // ADD a result to the kept list (rolls stack; they don't replace each other).
    // Snapshot the lead-in and tense now (per-procedure overrides payload-level),
    // so a kept result keeps its framing even if the tables are edited afterward.
    dice.entries.push({
        id: newDiceEntryId(),
        parts: [{
            procedureId: proc.id,
            label: proc.label,
            mode: proc.mode || DICE_MODE_RECOUNT,
            framing: proc.framing || diceTables.framing || '',
            facts,
        }],
        turnsTotal: turns,
        turnsRemaining: turns,
        consumed: false,
        // Snapshot the pinned cast now so a later manifest edit never disturbs it.
        castNames: [...diceSelectedCast].filter(n => diceRoster.includes(n)),
    });
    saveSceneData();
    updateDiceExtensionPrompt();
    renderDicePane();
    const n = dice.entries.length;
    setSceneStatus(`Added "${proc.label}" — ${n} result${n === 1 ? '' : 's'} kept.`);
}

/**
 * Re-roll one kept entry in place so the user can try alternatives until happy.
 * A merged entry re-rolls every part it holds; a part whose procedure has since
 * left this world's tables keeps its existing facts rather than vanishing.
 */
function rerollDiceEntry(id) {
    if (!getCurrentChatId()) { setSceneStatus('Open a chat before rolling.', true); return; }
    if (!diceLoaded || !diceTables) { void loadDiceTables(); return; }
    const dice = getDiceData();
    const entry = dice.entries.find(e => e.id === id);
    if (!entry) return;
    let rolled = 0;
    for (const part of entry.parts) {
        const proc = diceTables.procedures.find(p => p.id === part.procedureId);
        if (!proc) continue; // procedure gone from this world's tables — keep its old facts
        const facts = resolveDiceProcedure(diceTables, proc);
        if (!facts.length) continue;
        part.facts = facts;
        part.label = proc.label;
        part.mode = proc.mode || DICE_MODE_RECOUNT;
        part.framing = proc.framing || diceTables.framing || '';
        rolled++;
    }
    if (!rolled) { setSceneStatus('Re-roll produced no facts (procedure missing or empty tables).', true); return; }
    // Restart the countdown — it's a fresh roll.
    entry.turnsRemaining = entry.turnsTotal;
    entry.consumed = false;
    saveSceneData();
    updateDiceExtensionPrompt();
    renderDicePane();
    setSceneStatus(`Re-rolled "${diceEntryLabel(entry)}".`);
}

/**
 * Merge two or more kept results into a single entry, so their facts inject as
 * one <dice_oracle> group under one lead-in (e.g. a temp NPC + the recount that
 * conjured him). The merged entry keeps every part's provenance so it can still
 * be re-rolled or split back apart; its tense is present if any part is an event,
 * and it re-arms for the longest of the merged durations.
 */
function mergeDiceEntries(ids) {
    const dice = getDiceData();
    const chosen = dice.entries.filter(e => ids.has(e.id));
    if (chosen.length < 2) return;
    const merged = {
        id: newDiceEntryId(),
        parts: chosen.flatMap(e => e.parts),
        turnsTotal: Math.max(...chosen.map(e => e.turnsTotal || DICE_DEFAULT_TURNS)),
        turnsRemaining: 0,
        consumed: false,
        // Union the pinned cast — a merged scene holds everyone who was in its parts.
        castNames: [...new Set(chosen.flatMap(e => Array.isArray(e.castNames) ? e.castNames : []))],
    };
    merged.turnsRemaining = merged.turnsTotal;
    // Drop the chosen entries and drop the merged one in at the first's position.
    const firstIdx = dice.entries.findIndex(e => ids.has(e.id));
    dice.entries = dice.entries.filter(e => !ids.has(e.id));
    dice.entries.splice(firstIdx, 0, merged);
    diceMergeSelection.clear();
    saveSceneData();
    updateDiceExtensionPrompt();
    renderDicePane();
    setSceneStatus(`Merged ${chosen.length} results into one prompt.`);
}

/** Split a merged entry back into one separate kept result per part. */
function splitDiceEntry(id) {
    const dice = getDiceData();
    const idx = dice.entries.findIndex(e => e.id === id);
    if (idx < 0) return;
    const entry = dice.entries[idx];
    if (entry.parts.length < 2) return;
    const pieces = entry.parts.map(part => ({
        id: newDiceEntryId(),
        parts: [part],
        turnsTotal: entry.turnsTotal,
        turnsRemaining: entry.turnsRemaining,
        consumed: entry.consumed,
        // Cast was pinned to the whole encounter; carry it to each split piece.
        castNames: [...(Array.isArray(entry.castNames) ? entry.castNames : [])],
    }));
    dice.entries.splice(idx, 1, ...pieces);
    saveSceneData();
    updateDiceExtensionPrompt();
    renderDicePane();
    setSceneStatus(`Split into ${pieces.length} separate results.`);
}

/**
 * What the current chat knows about its people, for the roster rules.
 * @returns {import('./scene-roster.js').RosterContext}
 */
function getRosterContext() {
    const temps = getSceneData().tempNpcs;
    // Group members play themselves. A solo Director card plays everyone, so
    // nobody has a card of their own; another solo card may voice several main
    // characters, which only the scan can tell.
    let ownCards = null;
    if (getContext().groupId) ownCards = getGroupMembers().map(c => String(c.name || ''));
    else if (isDirectorCharacter(getActiveCharacter())) ownCards = [];
    return { npcs: worldCast.npcs, ids: worldCastIds, temps, userName: name1, userAliases: worldCast.userAliases, ownCards };
}

/**
 * Run the secondary LLM over recent messages and merge the result into the
 * current scene record. Location is replaced; the present cast follows the rules
 * in scene-roster.js (`applyScanToRoster`), so hand-edited stats survive unless
 * the model has fresher detail.
 * @returns {Promise<{location: string, present: number, removed: number}>}
 */
async function refreshSceneFromChat() {
    if (!getCurrentChatId()) throw new Error('Open a chat first.');
    const transcript = buildRecentTranscript();
    if (!transcript) throw new Error('No messages to scan in this chat.');
    // Scans overlap, so the day counter must only see what the last one did not:
    // otherwise the same night is counted by every scan that still reads it.
    const scannedTo = chat.length;
    const scannedFrom = Math.min(getSceneData().scannedTo, scannedTo);
    const newText = buildRecentTranscript(scannedFrom);
    const rewinds = scanRewinds;
    const earlier = transcript.slice(0, transcript.length - newText.length);
    const chatId = getCurrentChatId();
    await refreshWorldCast();
    if (getCurrentChatId() !== chatId) throw new Error('The chat changed during the scan; nothing was updated.');
    const roster = getRosterContext();

    const prompt = [
        SCENE_EXTRACT_PROMPT,
        '',
        ...castPromptLines(roster),
        '',
        'RECENT MESSAGES (oldest → newest):',
        earlier && newText ? `${earlier}${NEW_MESSAGES_MARK}\n${newText}` : transcript,
        '',
        'Reply with only the JSON object describing the current scene.',
    ].join('\n');

    const reply = await callSmallLlm(prompt, SCENE_EXTRACT_MAX_TOKENS);
    // Otherwise this chat's people would land in the one opened meanwhile.
    if (getCurrentChatId() !== chatId) throw new Error('The chat changed during the scan; nothing was updated.');
    if (rewinds !== scanRewinds) throw new Error('Messages were removed or swiped during the scan; nothing was updated.');
    const read = readSmallLlmJson('scene-tracker', reply, 'object');
    if (read.error) {
        throw new Error(`Could not parse the model reply. ${read.error}`);
    }
    const parsed = read.value;
    const scene = getSceneData();
    const moved = locationChanged(scene.location, parsed.location, roster);
    if (typeof parsed.location === 'string' && parsed.location.trim()) {
        scene.location = parsed.location.trim();
    }
    const before = { time: scene.time, timeDay: scene.timeDay };
    const timed = typeof parsed.time === 'string' && !!parsed.time.trim();
    if (timed) scene.time = parsed.time.trim();
    // The anchored calendar derives the month from the day counter, so a scanned
    // month label only applies in free-form (no-calendar) mode.
    if (!calendarActive(scene) && typeof parsed.month === 'string' && parsed.month.trim()) {
        scene.month = parsed.month.trim();
    }
    // Day only auto-advances once the user has opted in by setting a day (>= 1),
    // and only on explicit in-text time skips — never reset or started from a scan.
    // A time left over from a day the user has changed since says nothing about a night.
    const timeBefore = before.timeDay === scene.day ? before.time : '';
    const weekday = WEEKDAYS.indexOf(weekdayForDay(scene));
    // Whoever wakes up in the opening message does so on the first day.
    const dayText = scannedFrom > 0 ? newText : buildRecentTranscript(1);
    const added = scene.day >= 1 ? plausibleDayAdvance(parsed.dayAdvance, dayText, timeBefore, parsed.time, weekday) : 0;
    scene.day += added;
    if (timed) scene.timeDay = scene.day;
    scene.scannedTo = scannedTo;
    scannedMessages = chat.slice(0, scannedTo);
    // A re-scan with nothing new must not hide what the scan before it added.
    if (newText) scene.lastScan = { from: scannedFrom, day: scene.day, added, time: scene.time, before };

    const { removed, renamed } = applyScanToRoster(scene, parsed, roster, {
        transcript,
        moved,
        // Also when the model left the list out: that says nothing about who is there.
        partial: read.repaired === 'truncated' || !Array.isArray(parsed.present),
    });
    // Portraits are stored by name, so one saved under the old name comes along.
    for (const [from, to] of renamed) {
        copyNpcPictures(from, to);
    }

    saveSceneData();
    return { location: scene.location, present: scene.present.length, removed };
}

// --------------------------- auto-scan (presence) --------------------------
// Event-driven, not a wall-clock timer: a re-scan is considered after each AI
// reply and only fires once the configured number of AI messages have arrived
// since the last scan, or sooner when the scene looks out of date (`scanDue`). This never burns secondary-LLM calls while the chat is
// idle, and the scan runs on the separate WI-filter connection so it doesn't
// touch the main chat context — only its resulting <scene_state> block does.

let autoScanInFlight = false;
let lastAutoScanMsgCount = 0;
/** Counts deletions and swipes, so a scan can tell that the text it read is gone. */
let scanRewinds = 0;
/** The messages scans have read. MESSAGE_DELETED does not say which one went, so they are compared with the chat. */
let scannedMessages = [];

/** Save and show a scan position that `forgetScanned` changed. */
function onScanRewound() {
    scannedMessages = chat.slice(0, getSceneData().scannedTo);
    saveSceneData();
    updateSceneExtensionPrompt();
    if (sceneOpen) renderScene();
}

/** MESSAGE_DELETED handler: whatever takes the place of the deleted messages has not been scanned. */
function onScannedMessagesDeleted() {
    scanRewinds++;
    const left = new Set(chat);
    const gone = scannedMessages.flatMap((m, i) => left.has(m) ? [] : [i]);
    const goneReplies = gone.filter(i => isReply(scannedMessages[i])).length;
    lastAutoScanMsgCount = Math.min(Math.max(0, lastAutoScanMsgCount - goneReplies), aiMessageCount());
    if (forgetScanned(getSceneData(), gone, true)) onScanRewound();
}

/**
 * MESSAGE_SWIPED handler: the swipe shown now has not been scanned.
 * @param {any} messageId
 */
function onScannedMessageSwiped(messageId) {
    const index = Number(messageId);
    if (!Number.isInteger(index) || index < 0) return;
    scanRewinds++;
    if (!forgetScanned(getSceneData(), [index], false)) return;
    lastAutoScanMsgCount = Math.min(lastAutoScanMsgCount, aiMessageCount(index));
    onScanRewound();
}

/** CHAT_CHANGED handler. A branch keeps the scene record of the longer chat it was made from. */
function onScannedChatChanged() {
    scannedMessages = [];
    if (getCurrentChatId()) {
        const scene = getSceneData();
        const missing = Array.from({ length: Math.max(0, scene.scannedTo - chat.length) }, (_, i) => chat.length + i);
        if (forgetScanned(scene, missing, true)) onScanRewound();
        scannedMessages = chat.slice(0, scene.scannedTo);
    }
    lastAutoScanMsgCount = aiMessageCount();
}

/** Count of AI messages in the chat, hidden ones included, or in its first `end` messages. */
function aiMessageCount(end = undefined) {
    return Array.isArray(chat) ? chat.slice(0, end).filter(isReply).length : 0;
}

/**
 * Consider an automatic presence re-scan. No-ops unless auto-scan is enabled,
 * a connection profile is configured, the scene state is actually being used
 * (injected or the panel is open), and `scanDue` says it is time.
 */
async function maybeAutoScan() {
    const interval = getSettings().autoScanInterval;
    if (!interval || interval <= 0) return;
    if (autoScanInFlight) return;
    if (!getCurrentChatId()) return;
    // No profile → manual Refresh would also fail; stay silent rather than spam.
    if (!String(world_info_llm_filter_profile || '')) return;
    // Scanning is only worth its cost when the result will be seen or injected.
    const scene = getSceneData();
    if (!scene.inject && !sceneOpen) return;

    const transcript = buildRecentTranscript();
    const newText = buildRecentTranscript(Math.min(scene.scannedTo, chat.length));
    const due = scanDue({
        replies: aiMessageCount() - lastAutoScanMsgCount,
        interval,
        present: scene.present,
        newText,
        readText: transcript.slice(0, transcript.length - newText.length),
    }, getRosterContext());
    if (!due) return;

    autoScanInFlight = true;
    let scanned = false;
    try {
        const { removed } = await refreshSceneFromChat();
        scanned = true;
        // Replies that came in during the scan have not been read.
        lastAutoScanMsgCount = aiMessageCount(getSceneData().scannedTo);
        updateSceneExtensionPrompt();
        if (sceneOpen) renderScene();
        if (scanErrorShown) setSceneStatus('');
        if (removed) log(`auto-scan dropped ${removed} from the scene`);
    } catch (e) {
        // Non-fatal: a flaky scan must never interrupt the chat.
        warn('auto-scan failed (non-fatal)', e);
    } finally {
        autoScanInFlight = false;
    }
    if (scanned) await maybeAutoScan();
}

// --------------------------------- UI --------------------------------------

const WINDOW_HTML = `
<div id="wf_km_overlay" class="wf_km_overlay wf_km_hidden">
    <div class="wf_km_modal">
        <div class="wf_km_header">
            <h3 class="margin0">
                <i class="fa-solid fa-star"></i>
                <span id="wf_km_title" data-i18n="Add Key Moment">Add Key Moment</span>
            </h3>
            <div id="wf_km_close" class="menu_button menu_button_icon" title="Close">
                <i class="fa-solid fa-xmark"></i>
            </div>
        </div>
        <div class="wf_km_body">
            <div id="wf_km_status" class="wf_km_status"></div>
            <div id="wf_km_candidates" class="wf_km_candidates"></div>
            <label for="wf_km_notes" data-i18n="Which ones to record / extra guidance">Which ones to record / extra guidance</label>
            <textarea id="wf_km_notes" class="text_pole wf_km_notes" rows="3"
                placeholder="Tick the moments above, and/or describe what to record (e.g. 'record the betrayal and the new fire ability; merge the first two')."></textarea>
        </div>
        <div class="wf_km_footer">
            <div id="wf_km_rescan" class="menu_button" title="Re-scan recent messages">
                <i class="fa-solid fa-rotate"></i> <span data-i18n="Re-scan">Re-scan</span>
            </div>
            <div id="wf_km_record" class="menu_button menu_button_primary">
                <i class="fa-solid fa-floppy-disk"></i> <span data-i18n="Record">Record</span>
            </div>
        </div>
    </div>
</div>`;

const BUTTON_HTML = `
<div id="wf_km_menu_button" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
    <div class="fa-solid fa-star extensionsMenuExtensionButton" title="Add Key Moment"></div>
    <span data-i18n="Add Key Moment">Add Key Moment</span>
</div>`;

const SETTINGS_HTML = `
<div class="world_forge_settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b data-i18n="World Forge — Key Moments">World Forge — Key Moments</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <label class="checkbox_label" for="wf_km_enabled">
                <input id="wf_km_enabled" type="checkbox" />
                <span data-i18n="Show the &quot;Add Key Moment&quot; button">Show the "Add Key Moment" button</span>
            </label>
            <label class="checkbox_label" for="wf_scene_enabled">
                <input id="wf_scene_enabled" type="checkbox" />
                <span data-i18n="Show the &quot;Scene Tracker&quot; button">Show the "Scene Tracker" button</span>
            </label>
            <label for="wf_km_context_messages" data-i18n="Messages to scan">Messages to scan</label>
            <div class="flex-container alignItemsCenter flexGap10">
                <input id="wf_km_context_messages" class="neo-range-slider" type="range" min="1" max="50" step="1" />
                <input id="wf_km_context_messages_counter" class="neo-range-input" type="number" min="1" max="50" step="1" />
            </div>
            <label for="wf_scene_autoscan" data-i18n="Auto-scan scene presence every N AI messages (0 = off)">Auto-scan scene presence every N AI messages (0 = off)</label>
            <div class="flex-container alignItemsCenter flexGap10">
                <input id="wf_scene_autoscan" class="neo-range-slider" type="range" min="0" max="50" step="1" />
                <input id="wf_scene_autoscan_counter" class="neo-range-input" type="number" min="0" max="50" step="1" />
            </div>
            <small class="notes">
                Uses the same Connection Profile as World Info → LLM Filter. Recorded moments are saved as always-on (Constant) entries in the chat-bound lorebook, so they're injected directly and are not picked over by the LLM filter. Auto-scan re-reads recent messages to keep the Scene Tracker's "who's present" list current, dropping characters who visibly left. It runs early, after the next reply, when the scene has just moved or the story names a known character who isn't listed. It only runs while the scene is being injected or its panel is open, and stays off if no Connection Profile is set.
            </small>
        </div>
    </div>
</div>`;

const STYLE_CSS = `
.wf_km_overlay {
    position: fixed; inset: 0; z-index: 10010;
    /* Explicit size: inset-0 stretching collapses to 0 height on mobile, where
       ST's transformed <html> (the fixed-position containing block) has 0 height. */
    width: 100vw; height: 100vh; height: 100dvh;
    display: flex; align-items: center; justify-content: center;
    background: rgba(0, 0, 0, 0.5);
    backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px);
}
.wf_km_overlay.wf_km_hidden { display: none !important; }
.wf_km_modal {
    width: 560px; max-width: 92vw; max-height: 85vh; max-height: 85dvh;
    display: flex; flex-direction: column;
    background-color: var(--SmartThemeBlurTintColor, #1f1f1f);
    color: var(--SmartThemeBodyColor, #e0e0e0);
    border: 1px solid var(--SmartThemeBorderColor, #444);
    border-radius: 10px;
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5);
    overflow: hidden;
}
.wf_km_header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 14px; border-bottom: 1px solid var(--SmartThemeBorderColor, #444);
    flex: 0 0 auto;
}
.wf_km_body { padding: 12px 14px; overflow-y: auto; flex: 1 1 auto; }
.wf_km_status { opacity: 0.8; font-style: italic; margin-bottom: 8px; min-height: 1.2em; }
.wf_km_status.wf_km_error { color: var(--fullred, #e06666); font-style: normal; }
.wf_km_candidates { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
.wf_km_candidate {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 6px 8px; border-radius: 6px;
    background: rgba(255, 255, 255, 0.04);
}
.wf_km_candidate input[type="checkbox"] { margin-top: 3px; flex: 0 0 auto; }
.wf_km_candidate span { line-height: 1.4; }
.wf_km_notes { width: 100%; box-sizing: border-box; resize: vertical; }
.wf_km_footer {
    display: flex; justify-content: flex-end; gap: 8px;
    padding: 10px 14px; border-top: 1px solid var(--SmartThemeBorderColor, #444);
    flex: 0 0 auto;
}
.wf_km_busy { opacity: 0.6; pointer-events: none; }
@media (max-width: 600px) { .wf_km_modal { width: 96vw; } }`;

function injectStyles() {
    if (document.getElementById('wf_km_inline_styles')) return;
    const style = document.createElement('style');
    style.id = 'wf_km_inline_styles';
    style.textContent = STYLE_CSS;
    document.head.appendChild(style);
}

function setStatus(text, isError = false) {
    if (!$kmStatus) return;
    $kmStatus.text(text || '');
    $kmStatus.toggleClass('wf_km_error', !!isError);
}

function setBusy(busy) {
    kmBusy = busy;
    $kmOverlay?.find('.wf_km_modal').toggleClass('wf_km_busy', busy);
}

function renderCandidates(items) {
    if (!$kmCandidates) return;
    $kmCandidates.empty();
    if (!items.length) {
        $kmCandidates.append('<small class="notes">No key moments were detected. You can still describe one in the box below and Record it.</small>');
        return;
    }
    for (const text of items) {
        const id = `wf_km_cand_${Math.random().toString(36).slice(2)}`;
        const $row = $('<label class="wf_km_candidate"></label>').attr('for', id);
        $('<input type="checkbox" checked>').attr('id', id).appendTo($row);
        $('<span></span>').text(text).appendTo($row);
        $kmCandidates.append($row);
    }
}

function getSelectedCandidates() {
    const selected = [];
    $kmCandidates?.find('.wf_km_candidate').each(function () {
        const checked = $(this).find('input[type="checkbox"]').prop('checked');
        if (checked) selected.push($(this).find('span').text());
    });
    return selected;
}

async function runExtract() {
    if (kmBusy) return;
    if (!getCurrentChatId()) {
        setStatus('Open a chat first.', true);
        return;
    }
    const transcript = buildScanTranscript();
    if (!transcript) {
        setStatus(kmFocusIndex === null ? 'No messages to scan in this chat.' : `No messages to scan around #${kmFocusIndex}.`, true);
        renderCandidates([]);
        return;
    }

    setBusy(true);
    setStatus(kmFocusIndex === null ? 'Scanning recent messages…' : `Scanning messages around #${kmFocusIndex}…`);
    renderCandidates([]);
    try {
        const prompt = [
            DEFAULT_EXTRACT_PROMPT,
            '',
            'RECENT MESSAGES (oldest → newest):',
            transcript,
            '',
            'Reply with only the JSON array of candidate key moments.',
        ].join('\n');

        const reply = await callSmallLlm(prompt, KM_EXTRACT_MAX_TOKENS);
        const read = readSmallLlmJson('key-moments-extract', reply, 'array');
        const parsed = read.value;
        if (!parsed) {
            setStatus(`Could not parse the model reply. ${read.error} You can still type a moment below and Record it.`, true);
            renderCandidates([]);
            return;
        }
        const items = parsed
            .map(x => (typeof x === 'string' ? x : (x?.title || x?.text || JSON.stringify(x))))
            .map(s => String(s).trim())
            .filter(Boolean)
            .slice(0, KM_MAX_CANDIDATES);
        renderCandidates(items);
        setStatus(items.length ? 'Tick the moments to keep, then Record.' : 'No key moments detected.');
    } catch (error) {
        warn('extract failed', error);
        setStatus(error?.message || String(error), true);
    } finally {
        setBusy(false);
    }
}

async function runRecord() {
    if (kmBusy) return;
    const selected = getSelectedCandidates();
    const notes = String($kmNotes?.val() ?? '').trim();
    if (selected.length === 0 && !notes) {
        setStatus('Tick at least one moment, or describe one in the box.', true);
        return;
    }

    setBusy(true);
    setStatus('Writing key moment(s)…');
    try {
        const transcript = buildScanTranscript();
        const promptParts = [DEFAULT_SUMMARIZE_PROMPT, ''];
        if (selected.length) {
            promptParts.push('SELECTED KEY MOMENTS:', selected.map((s, i) => `${i + 1}. ${s}`).join('\n'), '');
        }
        if (notes) {
            promptParts.push('USER GUIDANCE (weigh this heavily):', notes, '');
        }
        promptParts.push(
            'RECENT MESSAGES (for context, oldest → newest):',
            transcript || '(none)',
            '',
            'Reply with only the JSON array of entry objects.',
        );

        const reply = await callSmallLlm(promptParts.join('\n'), KM_SUMMARIZE_MAX_TOKENS);
        const read = readSmallLlmJson('key-moments-record', reply, 'array');
        const parsed = read.value;
        if (!parsed || parsed.length === 0) {
            setStatus(read.error ? `Could not parse the model reply. ${read.error}` : 'The model did not return usable entries. Try rephrasing your guidance.', true);
            return;
        }

        const { book, added } = await insertKeyMoments(parsed);
        log(`recorded ${added} key moment(s) into "${book}"`);
        if (typeof toastr !== 'undefined') {
            toastr.success(`Recorded ${added} key moment${added === 1 ? '' : 's'} into "${book}".`, 'World Forge');
        }
        closeWindow();
    } catch (error) {
        warn('record failed', error);
        setStatus(error?.message || String(error), true);
    } finally {
        setBusy(false);
    }
}

/**
 * Open the Key Moments recorder.
 * @param {number|null} focusIndex When a number, scan that message and its
 *   immediate neighbours (N-1, N, N+1); when null, scan the recent window.
 */
function openWindow(focusIndex = null) {
    if (!$kmOverlay) return;
    kmFocusIndex = (typeof focusIndex === 'number' && Number.isFinite(focusIndex)) ? focusIndex : null;
    $kmOverlay.removeClass('wf_km_hidden');
    $kmOverlay.find('#wf_km_title').text(kmFocusIndex === null ? 'Add Key Moment' : `Add Key Moment — around #${kmFocusIndex}`);
    if ($kmNotes) $kmNotes.val('');
    renderCandidates([]);
    runExtract();
}

function closeWindow() {
    if (!$kmOverlay) return;
    $kmOverlay.addClass('wf_km_hidden');
}

function applySettingsToUI() {
    const s = getSettings();
    $('#wf_km_enabled').prop('checked', s.keyMomentsEnabled);
    $('#wf_scene_enabled').prop('checked', s.sceneTrackerEnabled);
    $('#wf_km_context_messages').val(s.contextMessages);
    $('#wf_km_context_messages_counter').val(s.contextMessages);
    $('#wf_scene_autoscan').val(s.autoScanInterval);
    $('#wf_scene_autoscan_counter').val(s.autoScanInterval);
    $('#wf_km_menu_button').toggle(!!s.keyMomentsEnabled);
    $('#wf_scene_menu_button').toggle(!!s.sceneTrackerEnabled);
}

function wireSettings() {
    const ctx = getContext();
    const save = () => ctx.saveSettingsDebounced();

    $('#wf_km_enabled').on('input', function () {
        getSettings().keyMomentsEnabled = !!$(this).prop('checked');
        $('#wf_km_menu_button').toggle(getSettings().keyMomentsEnabled);
        save();
    });

    $('#wf_scene_enabled').on('input', function () {
        getSettings().sceneTrackerEnabled = !!$(this).prop('checked');
        $('#wf_scene_menu_button').toggle(getSettings().sceneTrackerEnabled);
        save();
    });

    const onContextMessages = function () {
        const value = Math.max(1, Math.min(50, Number($(this).val()) || 10));
        getSettings().contextMessages = value;
        $('#wf_km_context_messages').val(value);
        $('#wf_km_context_messages_counter').val(value);
        save();
    };
    $('#wf_km_context_messages').on('input', onContextMessages);
    $('#wf_km_context_messages_counter').on('input', onContextMessages);

    const onAutoScan = function () {
        const value = Math.max(0, Math.min(50, Number($(this).val()) || 0));
        getSettings().autoScanInterval = value;
        $('#wf_scene_autoscan').val(value);
        $('#wf_scene_autoscan_counter').val(value);
        save();
    };
    $('#wf_scene_autoscan').on('input', onAutoScan);
    $('#wf_scene_autoscan_counter').on('input', onAutoScan);
}

function initKeyMomentsUI() {
    try {
        injectStyles();
    } catch (e) {
        warn('style injection failed (non-fatal)', e);
    }

    try {
        $(document.body).append(WINDOW_HTML);
        const $menu = $('#extensionsMenu');
        if ($menu.length) $menu.append(BUTTON_HTML);
        else $(document.body).append(BUTTON_HTML);

        const $settingsAnchor = $('#extensions_settings');
        if ($settingsAnchor.length) $settingsAnchor.append(SETTINGS_HTML);

        $kmOverlay = $('#wf_km_overlay');
        $kmStatus = $('#wf_km_status');
        $kmCandidates = $('#wf_km_candidates');
        $kmNotes = $('#wf_km_notes');
        $kmRecord = $('#wf_km_record');

        if ($kmOverlay.length === 0) {
            warn('Key Moments overlay not found after append (sanitizer may have stripped it)');
            return;
        }

        $('#wf_km_menu_button').on('click', () => openWindow());
        $('#wf_km_close').on('click', closeWindow);
        $('#wf_km_rescan').on('click', runExtract);
        $kmRecord.on('click', runRecord);
        // Click on the dimmed backdrop closes the modal.
        $kmOverlay.on('click', (e) => { if (e.target === $kmOverlay[0]) closeWindow(); });

        wireSettings();
        applySettingsToUI();
    } catch (e) {
        warn('Key Moments UI wiring failed', e);
        return;
    }

    try {
        registerSlashCommands();
    } catch (e) {
        warn('slash command registration failed (non-fatal)', e);
    }
}

function registerSlashCommands() {
    const ctx = getContext();
    if (!ctx?.SlashCommandParser || !ctx?.SlashCommand) return;
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = ctx;

    // Resolve a message-number argument (e.g. "43") to a chat index, accepting an
    // optional leading "#". Returns null when nothing usable was supplied.
    const resolveFocusIndex = (raw) => {
        const value = String(raw ?? '').trim().replace(/^#/, '');
        if (value === '') return null;
        const n = Number(value);
        if (!Number.isInteger(n)) return null;
        if (!Array.isArray(chat) || n < 0 || n >= chat.length) {
            toastr?.warning(`Message #${value} is out of range for this chat.`, 'World Forge');
            return null;
        }
        return n;
    };

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'keymoment',
        callback: (_args, value) => { openWindow(resolveFocusIndex(value)); return ''; },
        unnamedArgumentList: SlashCommandArgument ? [
            SlashCommandArgument.fromProps({
                description: 'message number to focus the scan on (scans that message and its neighbours, e.g. "43" → 42, 43, 44)',
                typeList: ARGUMENT_TYPE ? [ARGUMENT_TYPE.NUMBER] : undefined,
                isRequired: false,
            }),
        ] : undefined,
        helpString: 'Opens the World Forge "Add Key Moment" recorder. Pass a message number (e.g. <code>/keymoment 43</code>) to scan that message and its neighbours; with no argument it scans the recent messages.',
    }));
}

// ----------------------------- Scene Tracker UI ----------------------------

const SCENE_WINDOW_HTML = `
<div id="wf_scene_window" class="wf_scene_window wf_scene_hidden">
    <div class="wf_scene_header flex-container alignItemsCenter spaceBetween">
        <h3 class="margin0">
            <i class="fa-solid fa-masks-theater"></i>
            <span data-i18n="Scene Tracker">Scene Tracker</span>
        </h3>
        <div class="flex-container flexGap5 alignItemsCenter">
            <label class="wf_scene_inject" title="Inject scene state into the prompt">
                <input id="wf_scene_inject" type="checkbox" />
                <span data-i18n="Inject">Inject</span>
            </label>
            <div id="wf_scene_refresh" class="menu_button menu_button_icon" title="Refresh from recent messages">
                <i class="fa-solid fa-wand-magic-sparkles"></i>
            </div>
            <div id="wf_scene_close" class="menu_button menu_button_icon" title="Close">
                <i class="fa-solid fa-xmark"></i>
            </div>
        </div>
    </div>
    <div class="wf_scene_tabs">
        <div class="wf_scene_tab wf_scene_tab_active" data-tab="location" data-i18n="Location">Location</div>
        <div class="wf_scene_tab" data-tab="present" data-i18n="In the Scene">In the Scene</div>
        <div class="wf_scene_tab" data-tab="roster" data-i18n="NPC Roster">NPC Roster</div>
        <div class="wf_scene_tab" data-tab="dice" data-i18n="Dice">Dice</div>
    </div>
    <div id="wf_scene_status" class="wf_scene_status"></div>
    <div class="wf_scene_body">
        <div id="wf_scene_pane_location" class="wf_scene_pane wf_scene_pane_active">
            <label data-i18n="Where is the current scene happening?">Where is the current scene happening?</label>
            <textarea id="wf_scene_location" class="text_pole wf_scene_location" rows="4"
                placeholder="e.g. The rain-soaked back alley behind the Copper Lantern tavern, near midnight."></textarea>

            <label for="wf_scene_time" data-i18n="What time is it?">What time is it?</label>
            <input id="wf_scene_time" class="text_pole" type="text"
                placeholder="e.g. 4PM, or morning / noon / evening / night" />
            <div id="wf_scene_time_presets" class="wf_scene_time_presets">
                <span class="wf_scene_time_chip" data-time="Dawn" data-i18n="Dawn">Dawn</span>
                <span class="wf_scene_time_chip" data-time="Morning" data-i18n="Morning">Morning</span>
                <span class="wf_scene_time_chip" data-time="Noon" data-i18n="Noon">Noon</span>
                <span class="wf_scene_time_chip" data-time="Afternoon" data-i18n="Afternoon">Afternoon</span>
                <span class="wf_scene_time_chip" data-time="Evening" data-i18n="Evening">Evening</span>
                <span class="wf_scene_time_chip" data-time="Night" data-i18n="Night">Night</span>
                <span class="wf_scene_time_chip" data-time="Midnight" data-i18n="Midnight">Midnight</span>
            </div>

            <label for="wf_scene_day" data-i18n="Day (for stories spanning multiple days; 0 = off)">Day (for stories spanning multiple days; 0 = off)</label>
            <div class="wf_scene_day_row">
                <div id="wf_scene_day_dec" class="menu_button menu_button_icon" title="Previous day"><i class="fa-solid fa-minus"></i></div>
                <input id="wf_scene_day" class="text_pole" type="number" min="0" max="100000" step="1" />
                <div id="wf_scene_day_inc" class="menu_button menu_button_icon" title="Next day"><i class="fa-solid fa-plus"></i></div>
            </div>
            <small class="notes" data-i18n="Set the starting day to begin tracking. Refresh/auto-scan then advances it when the story explicitly skips days.">Set the starting day to begin tracking. Refresh/auto-scan then advances it when the story explicitly skips days.</small>
            <small id="wf_scene_date_preview" class="notes wf_scene_date_preview"></small>

            <label for="wf_scene_weekday" data-i18n="Day 1 is a…">Day 1 is a…</label>
            <select id="wf_scene_weekday" class="text_pole">
                <option value="-1" data-i18n="Off">Off</option>
                <option value="0" data-i18n="Sunday">Sunday</option>
                <option value="1" data-i18n="Monday">Monday</option>
                <option value="2" data-i18n="Tuesday">Tuesday</option>
                <option value="3" data-i18n="Wednesday">Wednesday</option>
                <option value="4" data-i18n="Thursday">Thursday</option>
                <option value="5" data-i18n="Friday">Friday</option>
                <option value="6" data-i18n="Saturday">Saturday</option>
            </select>

            <label class="wf_scene_open_ended" title="Keep counting days/months forever — never show an end or a 'Day X of N' countdown.">
                <input id="wf_scene_open_ended" type="checkbox" />
                <span data-i18n="Open-ended story (no end — just keep counting)">Open-ended story (no end — just keep counting)</span>
            </label>

            <label for="wf_scene_start_month" data-i18n="Calendar — Day 1 starts in">Calendar — Day 1 starts in</label>
            <div class="wf_scene_date_grid">
                <div class="wf_scene_date_field">
                    <select id="wf_scene_start_month" class="text_pole">
                        <option value="-1" data-i18n="Off (no calendar)">Off (no calendar)</option>
                        <option value="0" data-i18n="January">January</option>
                        <option value="1" data-i18n="February">February</option>
                        <option value="2" data-i18n="March">March</option>
                        <option value="3" data-i18n="April">April</option>
                        <option value="4" data-i18n="May">May</option>
                        <option value="5" data-i18n="June">June</option>
                        <option value="6" data-i18n="July">July</option>
                        <option value="7" data-i18n="August">August</option>
                        <option value="8" data-i18n="September">September</option>
                        <option value="9" data-i18n="October">October</option>
                        <option value="10" data-i18n="November">November</option>
                        <option value="11" data-i18n="December">December</option>
                    </select>
                </div>
                <div class="wf_scene_date_field">
                    <input id="wf_scene_start_year" class="text_pole" type="number" step="1" title="Starting year" placeholder="Year" />
                </div>
            </div>
            <small class="notes" data-i18n="With a calendar on, the month and year are derived from the day counter and roll over automatically.">With a calendar on, the month and year are derived from the day counter and roll over automatically.</small>

            <div id="wf_scene_calendar_end">
                <label for="wf_scene_end_month" data-i18n="Story concludes in">Story concludes in</label>
                <div class="wf_scene_date_grid">
                    <div class="wf_scene_date_field">
                        <select id="wf_scene_end_month" class="text_pole">
                            <option value="-1" data-i18n="Off (no end)">Off (no end)</option>
                            <option value="0" data-i18n="January">January</option>
                            <option value="1" data-i18n="February">February</option>
                            <option value="2" data-i18n="March">March</option>
                            <option value="3" data-i18n="April">April</option>
                            <option value="4" data-i18n="May">May</option>
                            <option value="5" data-i18n="June">June</option>
                            <option value="6" data-i18n="July">July</option>
                            <option value="7" data-i18n="August">August</option>
                            <option value="8" data-i18n="September">September</option>
                            <option value="9" data-i18n="October">October</option>
                            <option value="10" data-i18n="November">November</option>
                            <option value="11" data-i18n="December">December</option>
                        </select>
                    </div>
                    <div class="wf_scene_date_field">
                        <input id="wf_scene_end_year" class="text_pole" type="number" step="1" title="Ending year" placeholder="Year" />
                    </div>
                </div>
            </div>

            <div id="wf_scene_freeform_month">
                <label for="wf_scene_month" data-i18n="What month is it?">What month is it?</label>
                <input id="wf_scene_month" class="text_pole" type="text"
                    placeholder="e.g. June, or a custom month name" />
                <div id="wf_scene_month_presets" class="wf_scene_month_presets">
                    <span class="wf_scene_month_chip" data-month="January" data-i18n="January">January</span>
                    <span class="wf_scene_month_chip" data-month="February" data-i18n="February">February</span>
                    <span class="wf_scene_month_chip" data-month="March" data-i18n="March">March</span>
                    <span class="wf_scene_month_chip" data-month="April" data-i18n="April">April</span>
                    <span class="wf_scene_month_chip" data-month="May" data-i18n="May">May</span>
                    <span class="wf_scene_month_chip" data-month="June" data-i18n="June">June</span>
                    <span class="wf_scene_month_chip" data-month="July" data-i18n="July">July</span>
                    <span class="wf_scene_month_chip" data-month="August" data-i18n="August">August</span>
                    <span class="wf_scene_month_chip" data-month="September" data-i18n="September">September</span>
                    <span class="wf_scene_month_chip" data-month="October" data-i18n="October">October</span>
                    <span class="wf_scene_month_chip" data-month="November" data-i18n="November">November</span>
                    <span class="wf_scene_month_chip" data-month="December" data-i18n="December">December</span>
                </div>
            </div>

            <div id="wf_scene_manual_limit">
                <label for="wf_scene_day_limit" data-i18n="Day limit (end of story; 0 = off)">Day limit (end of story; 0 = off)</label>
                <input id="wf_scene_day_limit" class="text_pole" type="number" min="0" max="100000" step="1" />
            </div>

            <div id="wf_scene_director_row" style="display:none;">
                <label for="wf_scene_director" data-i18n="World Director (group member who plays the NPCs)">World Director (group member who plays the NPCs)</label>
                <select id="wf_scene_director" class="text_pole"></select>
                <small class="notes" data-i18n="The scene block will tell this card it plays the NPCs, and tell every other card not to speak for them.">The scene block will tell this card it plays the NPCs, and tell every other card not to speak for them.</small>
            </div>

            <div class="wf_scene_inject_cfg">
                <div class="wf_scene_inject_cfg_head" id="wf_scene_inject_cfg_toggle">
                    <i class="fa-solid fa-syringe"></i>
                    <span data-i18n="Injection (Author's Note style)">Injection (Author's Note style)</span>
                    <i class="fa-solid fa-chevron-down wf_scene_cfg_chevron"></i>
                </div>
                <div class="wf_scene_inject_cfg_body" style="display:none;">
                    <small class="notes" data-i18n="Places the scene block into the prompt like an Author's Note, under its own key (your Author's Note is untouched).">Places the scene block into the prompt like an Author's Note, under its own key (your Author's Note is untouched).</small>
                    <label data-i18n="Position">Position</label>
                    <select id="wf_scene_inject_position" class="text_pole">
                        <option value="1" data-i18n="In chat @ depth">In chat @ depth</option>
                        <option value="0" data-i18n="After main prompt">After main prompt</option>
                        <option value="2" data-i18n="Before main prompt">Before main prompt</option>
                    </select>
                    <div id="wf_scene_inject_depth_row" class="wf_scene_cfg_row">
                        <label for="wf_scene_inject_depth" data-i18n="Depth">Depth</label>
                        <input id="wf_scene_inject_depth" class="text_pole" type="number" min="0" max="100" step="1" />
                    </div>
                    <div class="wf_scene_cfg_row">
                        <label for="wf_scene_inject_role" data-i18n="Role">Role</label>
                        <select id="wf_scene_inject_role" class="text_pole">
                            <option value="0" data-i18n="System">System</option>
                            <option value="1" data-i18n="User">User</option>
                            <option value="2" data-i18n="Assistant">Assistant</option>
                        </select>
                    </div>
                    <div class="wf_scene_cfg_row">
                        <label for="wf_scene_inject_interval" data-i18n="Every N messages (1 = always)">Every N messages (1 = always)</label>
                        <input id="wf_scene_inject_interval" class="text_pole" type="number" min="0" max="50" step="1" />
                    </div>
                </div>
            </div>
        </div>
        <div id="wf_scene_pane_present" class="wf_scene_pane">
            <div id="wf_scene_present_list" class="wf_scene_list"></div>
            <div class="wf_scene_add_row">
                <input id="wf_scene_present_name" class="text_pole" type="text" placeholder="Add someone to the scene…" />
                <div id="wf_scene_present_add" class="menu_button" title="Add to scene"><i class="fa-solid fa-plus"></i></div>
            </div>
            <details id="wf_temp_npcs" class="wf_temp_npcs">
                <summary><span data-i18n="Temporary NPCs">Temporary NPCs</span> <small id="wf_temp_count"></small></summary>
                <small class="notes" data-i18n="Supporting characters for this chat only. The model sees a profile while that person is in the scene. With the star on, they are part of the cast: also when a recent message names them. Add short names, such as a first name, under other names.">Supporting characters for this chat only. The model sees a profile while that person is in the scene. With the star on, they are part of the cast: also when a recent message names them. Add short names, such as a first name, under other names.</small>
                <div id="wf_temp_list" class="wf_scene_list"></div>
                <input id="wf_temp_name" class="text_pole" type="text" maxlength="${TEMP_NPC_LIMITS.name}" placeholder="Name" />
                <input id="wf_temp_aliases" class="text_pole" type="text" placeholder="Other names, with commas (optional)" />
                <input id="wf_temp_age" class="text_pole" type="text" maxlength="${TEMP_NPC_LIMITS.age}" placeholder="Age (optional)" />
                <input id="wf_temp_role" class="text_pole" type="text" maxlength="${TEMP_NPC_LIMITS.roleHint}" placeholder="Role, e.g. building inspector (optional)" />
                <textarea id="wf_temp_personality" class="text_pole" rows="2" maxlength="${TEMP_NPC_LIMITS.personality}" placeholder="Personality"></textarea>
                <textarea id="wf_temp_voice" class="text_pole" rows="2" maxlength="${TEMP_NPC_LIMITS.voice}" placeholder="Voice: how they talk"></textarea>
                <textarea id="wf_temp_ideas" class="text_pole" rows="2" maxlength="${TEMP_NPC_LIMITS.ideas}" placeholder="Ideas: what they want or may do"></textarea>
                <div class="wf_temp_actions">
                    <div id="wf_temp_save" class="menu_button">Add to chat and scene</div>
                    <div id="wf_temp_suggest" class="menu_button" title="Fill empty fields from recent messages, using the LLM Filter Connection Profile" data-i18n="[title]Fill empty fields from recent messages, using the LLM Filter Connection Profile;Suggest profile">Suggest profile</div>
                    <div id="wf_temp_cancel" class="menu_button" style="display:none;" data-i18n="Cancel">Cancel</div>
                </div>
                <details>
                    <summary data-i18n="Import">Import</summary>
                    <textarea id="wf_temp_import" class="text_pole" rows="4" placeholder="JSON, or lines:&#10;Name: Marta Kowalski&#10;Age: 54&#10;Role: building inspector&#10;Personality: …&#10;Voice: …&#10;Ideas: …"></textarea>
                    <div class="wf_temp_actions"><div id="wf_temp_import_run" class="menu_button" data-i18n="Import">Import</div></div>
                </details>
            </details>
        </div>
        <div id="wf_scene_pane_roster" class="wf_scene_pane">
            <small class="notes" data-i18n="NPCs available in this roleplay's active lorebooks. Click + to add one to the scene.">NPCs available in this roleplay's active lorebooks. Click + to add one to the scene.</small>
            <div class="wf_scene_roster_controls">
                <select id="wf_scene_roster_book" class="text_pole"></select>
                <div id="wf_scene_roster_reload" class="menu_button menu_button_icon" title="Reload from lorebooks"><i class="fa-solid fa-rotate"></i></div>
            </div>
            <input id="wf_scene_roster_search" class="text_pole" type="text" placeholder="Filter by name or content…" />
            <label class="wf_scene_names_only" title="Show only entries whose title looks like a personal name">
                <input id="wf_scene_roster_names_only" type="checkbox" checked />
                <span data-i18n="Names only (NPCs)">Names only (NPCs)</span>
            </label>
            <div id="wf_scene_roster_count" class="wf_scene_roster_count"></div>
            <div id="wf_scene_roster_list" class="wf_scene_list"></div>
        </div>
        <div id="wf_scene_pane_dice" class="wf_scene_pane">
            <small class="notes" data-i18n="Roll world-authored tables BEFORE the model narrates a recalled story, a temporary character, or a random event about to happen. The rolled facts are injected as authoritative context for the next reply (or several, if you raise the duration) — the dice fix WHAT is true, the model invents the texture.">Roll world-authored tables BEFORE the model narrates a recalled story, a temporary character, or a random event about to happen. The rolled facts are injected as authoritative context for the next reply (or several, if you raise the duration) — the dice fix WHAT is true, the model invents the texture.</small>
            <div id="wf_dice_source" class="wf_dice_source"></div>
            <div class="wf_dice_pick_row">
                <select id="wf_dice_procedure" class="text_pole"></select>
                <div id="wf_dice_reload" class="menu_button menu_button_icon" title="Reload tables from lorebooks"><i class="fa-solid fa-rotate"></i></div>
            </div>
            <label class="wf_dice_turns_row" title="How many of the model's upcoming replies these rolled facts stay in context for. 1 = the next reply only.">
                <span data-i18n="Keep armed for">Keep armed for</span>
                <input id="wf_dice_turns" type="number" class="text_pole wf_dice_turns_input" min="1" max="20" step="1" value="1" />
                <span data-i18n="reply(ies)">reply(ies)</span>
            </label>
            <label class="wf_dice_turns_row" title="How deep in the chat the rolled facts are injected, counted in messages from the bottom. Lower binds harder (1 = right above the latest message); higher is gentler. Applies to armed and future rolls. Default 1.">
                <span data-i18n="Inject at depth">Inject at depth</span>
                <input id="wf_dice_depth" type="number" class="text_pole wf_dice_turns_input" min="0" max="20" step="1" value="1" />
                <span data-i18n="messages from the end">msgs from the end</span>
            </label>
            <div id="wf_dice_cast_row" class="wf_dice_cast_row" style="display:none;">
                <div class="wf_dice_cast_label" title="Pin existing characters into the next roll. The dice fix the situation; each pinned character is played from their own profile, not the rolled facts."><span data-i18n="Also here (existing cast)">Also here (existing cast)</span></div>
                <div id="wf_dice_cast" class="wf_dice_cast"></div>
            </div>
            <div class="wf_dice_actions">
                <div id="wf_dice_roll" class="menu_button menu_button_primary" title="Roll the selected procedure and add the result to the list below. Rolls stack — re-roll (↻) or remove (✕) any of them, or tick two and Merge them into one prompt."><i class="fa-solid fa-dice"></i> <span data-i18n="Roll">Roll</span></div>
                <div id="wf_dice_clear" class="menu_button" title="Remove all kept results"><i class="fa-solid fa-xmark"></i> <span data-i18n="Clear">Clear</span></div>
            </div>
            <div id="wf_dice_result" class="wf_dice_result"></div>
        </div>
    </div>
</div>`;

const SCENE_BUTTON_HTML = `
<div id="wf_scene_menu_button" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
    <div class="fa-solid fa-masks-theater extensionsMenuExtensionButton" title="Toggle Scene Tracker"></div>
    <span data-i18n="Scene Tracker">Scene Tracker</span>
</div>`;

const SCENE_CSS = `
#wf_scene_window {
    position: fixed !important;
    top: var(--topBarBlockSize, 40px) !important;
    right: 0 !important; left: auto !important; bottom: auto !important;
    /* Explicit viewport-unit height instead of top+bottom stretching: ST core sets
       -webkit-transform/-webkit-perspective on <html>, making it the containing
       block for fixed elements, and on mobile body{position:fixed} collapses
       <html> to 0 height — so a top+bottom-stretched panel computes to 0px tall.
       100vh is the fallback for browsers without dvh support. */
    height: calc(100vh - var(--topBarBlockSize, 40px)) !important;
    height: calc(100dvh - var(--topBarBlockSize, 40px)) !important;
    width: 420px !important; max-width: 90vw !important;
    margin: 0 !important; z-index: 3000;
    background-color: var(--SmartThemeBlurTintColor, #1f1f1f);
    color: var(--SmartThemeBodyColor, #e0e0e0);
    border-left: 1px solid var(--SmartThemeBorderColor, #444);
    box-shadow: -4px 0 12px rgba(0, 0, 0, 0.35);
    display: flex; flex-direction: column;
    backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
    padding: 0 !important; border-radius: 0 !important; overflow: hidden;
}
#wf_scene_window.wf_scene_hidden { display: none !important; }
.wf_scene_header {
    padding: 8px 12px; border-bottom: 1px solid var(--SmartThemeBorderColor, #444);
    flex: 0 0 auto; user-select: none;
}
.wf_scene_inject { display: flex; align-items: center; gap: 4px; font-size: 0.85em; opacity: 0.85; cursor: pointer; }
.wf_scene_inject input { margin: 0; }
.wf_scene_tabs { display: flex; flex: 0 0 auto; border-bottom: 1px solid var(--SmartThemeBorderColor, #444); }
.wf_scene_tab {
    flex: 1 1 0; text-align: center; padding: 8px 4px; cursor: pointer;
    opacity: 0.6; border-bottom: 2px solid transparent; user-select: none; font-size: 0.9em;
}
.wf_scene_tab:hover { opacity: 0.85; }
.wf_scene_tab_active { opacity: 1; border-bottom-color: var(--SmartThemeQuoteColor, #6bb1ff); }
.wf_scene_status { flex: 0 0 auto; padding: 4px 12px 0; min-height: 0; font-size: 0.8em; opacity: 0.7; font-style: italic; }
.wf_scene_status.wf_scene_error { color: var(--fullred, #e06666); font-style: normal; opacity: 1; }
.wf_scene_body { flex: 1 1 auto; overflow-y: auto; overflow-x: hidden; padding: 12px; }
.wf_scene_pane { display: none; flex-direction: column; gap: 8px; }
.wf_scene_pane_active { display: flex; }
.wf_scene_location { width: 100%; box-sizing: border-box; resize: vertical; }
#wf_scene_time, #wf_scene_month { width: 100%; box-sizing: border-box; }
.wf_scene_time_presets, .wf_scene_month_presets { display: flex; flex-wrap: wrap; gap: 6px; }
.wf_scene_time_chip, .wf_scene_month_chip {
    font-size: 0.78em; padding: 3px 9px; border-radius: 12px; cursor: pointer; user-select: none;
    border: 1px solid var(--SmartThemeBorderColor, #555); opacity: 0.8; white-space: nowrap;
}
.wf_scene_time_chip:hover, .wf_scene_month_chip:hover { opacity: 1; border-color: var(--SmartThemeQuoteColor, #6bb1ff); }
.wf_scene_time_chip.wf_scene_time_active, .wf_scene_month_chip.wf_scene_month_active { opacity: 1; border-color: var(--SmartThemeQuoteColor, #6bb1ff); background: var(--SmartThemeQuoteColor, #6bb1ff); color: var(--SmartThemeBlurTintColor, #1f1f1f); }
.wf_scene_day_row { display: flex; align-items: center; gap: 6px; }
.wf_scene_day_row .text_pole { flex: 1 1 auto; min-width: 0; text-align: center; }
.wf_scene_date_grid { display: flex; gap: 10px; flex-wrap: wrap; }
.wf_scene_date_field { flex: 1 1 120px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.wf_scene_date_preview { font-style: italic; opacity: 0.9; }
.wf_scene_date_preview:empty { display: none; }
.wf_scene_open_ended { display: flex; align-items: center; gap: 6px; cursor: pointer; margin: 4px 0; }
.wf_scene_open_ended input { margin: 0; }
#wf_scene_director_row { display: flex; flex-direction: column; gap: 4px; }
.wf_scene_inject_cfg { margin-top: 10px; border: 1px solid var(--SmartThemeBorderColor, #444); border-radius: 8px; }
.wf_scene_inject_cfg_head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; cursor: pointer; user-select: none; opacity: 0.9; }
.wf_scene_inject_cfg_head:hover { opacity: 1; }
.wf_scene_cfg_chevron { margin-left: auto; transition: transform 0.15s ease; }
.wf_scene_inject_cfg.open .wf_scene_cfg_chevron { transform: rotate(180deg); }
.wf_scene_inject_cfg_body { display: flex; flex-direction: column; gap: 6px; padding: 0 10px 10px; }
.wf_scene_inject_cfg_body label { font-size: 0.85em; opacity: 0.85; }
.wf_scene_cfg_row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.wf_scene_cfg_row label { flex: 1 1 auto; }
.wf_scene_cfg_row input, .wf_scene_cfg_row select { flex: 0 0 auto; width: 110px; }
.wf_scene_list { display: flex; flex-direction: column; gap: 8px; }
.wf_scene_person {
    border: 1px solid var(--SmartThemeBorderColor, #444); border-radius: 8px;
    padding: 8px; background: rgba(255, 255, 255, 0.03);
}
.wf_scene_person_head { display: flex; align-items: center; gap: 6px; }
.wf_scene_person_head .text_pole { flex: 1 1 auto; min-width: 0; }
.wf_scene_role {
    flex: 0 0 auto; font-size: 0.72em; text-transform: uppercase; letter-spacing: 0.04em;
    padding: 2px 6px; border-radius: 10px; cursor: pointer; user-select: none;
    border: 1px solid var(--SmartThemeBorderColor, #555); opacity: 0.85; white-space: nowrap;
}
.wf_scene_stats { display: grid; grid-template-columns: auto 1fr; gap: 6px 8px; margin-top: 8px; align-items: center; }
.wf_scene_stats label { font-size: 0.82em; opacity: 0.8; }
.wf_scene_stats .text_pole { width: 100%; box-sizing: border-box; }
.wf_scene_cycle { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.82em; }
.wf_scene_cycle_state { flex: 1 1 auto; min-width: 0; opacity: 0.85; }
.wf_scene_cycle_state.wf_suspended { opacity: 0.5; font-style: italic; }
.wf_scene_cycle_anchor { flex: 0 0 auto; display: flex; align-items: center; gap: 4px; opacity: 0.8; }
.wf_scene_cycle_anchor input { width: 3.6em; }
.wf_scene_cycle_toggle { flex: 0 0 auto; display: flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; }
.wf_scene_cycle_toggle input { margin: 0; }
.wf_scene_remove, .wf_scene_keep { flex: 0 0 auto; cursor: pointer; opacity: 0.6; }
.wf_scene_keep:hover { opacity: 1; }
.wf_scene_remove:hover { opacity: 1; color: var(--fullred, #e06666); }
.wf_scene_add_row { display: flex; gap: 6px; align-items: center; }
.wf_scene_add_row .text_pole { flex: 1 1 auto; min-width: 0; }
.wf_scene_person_temp { border-style: dashed; }
.wf_scene_temp_badge {
    flex: 0 0 auto; font-size: 0.68em; text-transform: uppercase; letter-spacing: 0.04em;
    padding: 1px 6px; border-radius: 10px; border: 1px dashed var(--SmartThemeQuoteColor, #6bb1ff); opacity: 0.85;
}
.wf_temp_npcs { border: 1px solid var(--SmartThemeBorderColor, #444); border-radius: 8px; padding: 8px 10px; }
.wf_temp_npcs summary { cursor: pointer; user-select: none; }
.wf_temp_npcs .wf_scene_list { margin: 6px 0; }
.wf_temp_npcs .text_pole { width: 100%; box-sizing: border-box; }
.wf_temp_cast:not(.wf_temp_in_cast) { opacity: 0.45; }
.wf_temp_cast.wf_temp_in_cast { color: var(--SmartThemeQuoteColor, #6bb1ff); }
.wf_temp_actions { display: flex; flex-wrap: wrap; gap: 6px; }
.wf_temp_actions .menu_button { white-space: nowrap; }
#wf_temp_suggest.wf_scene_busy { opacity: 0.5; pointer-events: none; }
.wf_scene_roster_controls { display: flex; gap: 6px; align-items: center; }
.wf_scene_roster_controls .text_pole { flex: 1 1 auto; min-width: 0; }
.wf_scene_names_only { display: flex; align-items: center; gap: 6px; font-size: 0.82em; opacity: 0.85; cursor: pointer; }
.wf_scene_names_only input { margin: 0; }
.wf_scene_roster_count { font-size: 0.78em; opacity: 0.6; }
.wf_scene_npc {
    border: 1px solid var(--SmartThemeBorderColor, #444); border-radius: 8px;
    padding: 6px 8px; background: rgba(255, 255, 255, 0.03);
}
.wf_scene_npc_head { display: flex; align-items: center; gap: 6px; }
.wf_scene_npc_title { flex: 1 1 auto; min-width: 0; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf_scene_npc_title b { font-weight: 600; }
.wf_scene_npc_book { font-size: 0.72em; opacity: 0.55; }
.wf_scene_npc_content { margin-top: 6px; font-size: 0.85em; opacity: 0.85; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow-y: auto; }
.wf_scene_npc_in { opacity: 0.45; }
.wf_scene_empty { opacity: 0.55; font-style: italic; padding: 8px 2px; }
.wf_npc_portrait_wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; flex: 0 0 auto; }
.wf_npc_portrait {
    width: 34px; height: 34px; flex: 0 0 auto; border-radius: 50%;
    background-size: cover; background-position: center top; cursor: pointer;
    border: 1px solid var(--SmartThemeBorderColor, #555);
    display: flex; align-items: center; justify-content: center; opacity: 0.9;
}
.wf_npc_portrait_extra { width: 26px; height: 26px; }
.wf_npc_portrait.no_pic { opacity: 0.45; font-size: 0.9em; }
.wf_npc_portrait:hover { opacity: 1; border-color: var(--SmartThemeQuoteColor, #6bb1ff); }
.wf_npc_pic_btn { cursor: pointer; opacity: 0.5; font-size: 0.82em; padding: 2px; }
.wf_npc_pic_btn:hover { opacity: 1; }
.wf_scene_person .wf_npc_portrait_wrap { margin-top: 8px; }
.wf_dice_source { font-size: 0.78em; opacity: 0.7; }
.wf_dice_source.wf_dice_builtin { color: var(--SmartThemeQuoteColor, #6bb1ff); opacity: 0.9; }
.wf_dice_pick_row { display: flex; gap: 6px; align-items: center; }
.wf_dice_pick_row .text_pole { flex: 1 1 auto; min-width: 0; }
.wf_dice_turns_row { display: flex; gap: 6px; align-items: center; font-size: 0.85em; opacity: 0.9; margin: 2px 0; }
.wf_dice_turns_input { width: 4.5em; flex: 0 0 auto; text-align: center; }
.wf_dice_mode_chip {
    display: inline-block; font-size: 0.68em; text-transform: uppercase; letter-spacing: 0.04em;
    padding: 1px 6px; border-radius: 999px; border: 1px solid var(--SmartThemeBorderColor, #444);
    opacity: 0.85; margin-left: 6px; vertical-align: middle;
}
.wf_dice_mode_chip.wf_dice_mode_event { color: var(--SmartThemeQuoteColor, #6bb1ff); border-color: currentColor; }
.wf_dice_actions { display: flex; gap: 6px; }
.wf_dice_actions .menu_button { gap: 6px; }
.wf_dice_actions .menu_button { flex: 1 1 0; justify-content: center; }
.wf_dice_cast_row { display: flex; flex-direction: column; gap: 3px; margin: 2px 0; }
.wf_dice_cast_label { font-size: 0.85em; opacity: 0.9; }
.wf_dice_cast { display: flex; flex-wrap: wrap; gap: 4px; }
.wf_dice_cast_empty { font-size: 0.78em; opacity: 0.6; font-style: italic; }
.wf_dice_cast_chip { width: auto; white-space: nowrap; font-size: 0.78em; padding: 1px 8px; cursor: pointer; opacity: 0.75; }
.wf_dice_cast_chip.wf_dice_cast_on { opacity: 1; background-color: var(--SmartThemeQuoteColor, #6bb1ff); color: var(--SmartThemeBlurTintColor, #000); }
.wf_dice_entry_cast { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 4px; }
.wf_dice_entry_cast_label { font-size: 0.72em; opacity: 0.7; }
.wf_dice_entry_cast_chip { display: inline-flex; align-items: center; gap: 4px; }
.wf_dice_entry_cast_chip i { font-size: 0.85em; opacity: 0.8; }
.wf_dice_result { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; }
.wf_dice_result:empty { display: none; }
/* Each kept roll is a stacked card: header (label · tense · countdown · buttons)
   over its facts. Rolls accumulate here instead of replacing one another. */
.wf_dice_entry {
    border: 1px solid var(--SmartThemeBorderColor, #444); border-radius: 8px;
    padding: 7px 9px; background: rgba(255, 255, 255, 0.03);
    display: flex; flex-direction: column; gap: 4px;
}
.wf_dice_entry.wf_dice_spent { opacity: 0.7; }
/* A merged entry (several rolls under one lead-in) gets an accent edge. */
.wf_dice_entry.wf_dice_merged { border-left: 2px solid var(--SmartThemeQuoteColor, #6bb1ff); }
.wf_dice_entry_head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.wf_dice_entry_check { margin: 0; flex: 0 0 auto; cursor: pointer; }
.wf_dice_entry_label { font-weight: 600; font-size: 0.9em; }
.wf_dice_entry_turns { font-size: 0.7em; opacity: 0.6; }
.wf_dice_entry_btns { margin-left: auto; display: flex; gap: 4px; }
.wf_dice_entry_btn { padding: 2px 7px; font-size: 0.82em; }
/* Bar with the "Merge selected" action; shows once two results are ticked. */
.wf_dice_merge_bar { display: flex; justify-content: flex-end; }
.wf_dice_merge_btn { font-size: 0.82em; padding: 4px 10px; }
/* Sub-heading naming each part inside a merged entry, for provenance. */
.wf_dice_part_label {
    font-size: 0.72em; text-transform: uppercase; letter-spacing: 0.04em;
    opacity: 0.75; font-weight: 600; margin-top: 2px;
    color: var(--SmartThemeQuoteColor, #6bb1ff);
}
.wf_dice_fact { display: flex; flex-direction: column; gap: 2px; }
.wf_dice_fact_label { font-size: 0.74em; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.6; }
.wf_dice_fact_value { font-size: 0.95em; }
select.wf_dice_fact_select { font-size: 0.9em; height: auto; padding: 1px 4px; max-width: 100%; cursor: pointer; }
.wf_dice_fact_detail { font-size: 0.72em; opacity: 0.5; margin-left: auto; }
/* Preview of the exact text the kept rolls inject into the prompt. */
.wf_dice_preview { border: 1px dashed var(--SmartThemeBorderColor, #444); border-radius: 8px; padding: 6px 9px; }
.wf_dice_preview_head { cursor: pointer; font-size: 0.74em; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.7; }
.wf_dice_preview_body {
    margin: 6px 0 0; white-space: pre-wrap; word-break: break-word;
    font-family: var(--monoFontFamily, monospace); font-size: 0.75em; line-height: 1.4;
    max-height: 240px; overflow-y: auto; opacity: 0.9;
}
.wf_dice_disabled { opacity: 0.4; pointer-events: none; }
/* ST's mobile breakpoint (see mobile-styles.css). Declarations need !important to
   beat the base rule above. Keep the panel docked to the right edge with a sliver
   of chat visible, and pad for the home indicator on notched phones. */
@media screen and (max-width: 1000px) {
    #wf_scene_window {
        width: min(420px, 92vw) !important;
        max-width: 92vw !important;
        padding-bottom: env(safe-area-inset-bottom, 0px) !important;
    }
    /* Finger-sized targets for the small icon controls */
    .wf_scene_remove, .wf_scene_keep, .wf_npc_pic_btn { padding: 8px; }
    .wf_dice_entry_btn { padding: 6px 11px; }
    .wf_dice_cast_chip { padding: 6px 10px; }
}`;

function injectSceneStyles() {
    if (document.getElementById('wf_scene_inline_styles')) return;
    const style = document.createElement('style');
    style.id = 'wf_scene_inline_styles';
    style.textContent = SCENE_CSS;
    document.head.appendChild(style);
}

let $sceneWindow = null;
let $sceneStatus = null;
let sceneOpen = false;

/** Whether the status line shows a failed scan, which the next good one settles. */
let scanErrorShown = false;

function setSceneStatus(text, isError = false) {
    scanErrorShown = false;
    if (!$sceneStatus) return;
    $sceneStatus.text(text || '');
    $sceneStatus.toggleClass('wf_scene_error', !!isError);
}

const ROLE_CYCLE = { npc: 'character', character: 'user', user: 'npc' };

// ----------------------------- NPC pictures --------------------------------
// Each NPC can have a few photos the user uploads; the first is their portrait.
// The mapping is keyed by the NPC's (normalised) name and stored globally in
// extension settings, so the same photos follow that NPC across every chat that
// uses its lorebook. The image extension sends them along as reference images.

function npcKey(name) {
    return String(name || '').trim().toLowerCase();
}

/**
 * @param {string} name
 * @returns {string[]} paths, the main photo first
 */
function getNpcPictures(name) {
    return [getSettings().npcPictures[npcKey(name)] ?? []].flat().filter(path => path && typeof path === 'string');
}

/** One photo is stored as a plain string, as before there could be several. */
function setNpcPictures(name, paths) {
    const key = npcKey(name);
    if (!key) return;
    const { npcPictures } = getSettings();
    if (paths.length) npcPictures[key] = paths.length > 1 ? paths : paths[0];
    else delete npcPictures[key];
    getContext().saveSettingsDebounced();
}

/** After a rename, the photos come along unless the new name has its own. */
function copyNpcPictures(from, to) {
    const pictures = getNpcPictures(from);
    if (pictures.length && !getNpcPictures(to).length) setNpcPictures(to, pictures);
}

/**
 * Photos saved for a person, also when they were saved under another of their names
 * (the lorebook entry's title, an alias).
 * @param {string} name
 * @param {SceneData} scene
 * @returns {string[]}
 */
function findPhotos(name, scene) {
    const own = getNpcPictures(name);
    if (own.length) return own;
    const id = npcIdForName(name, scene.tempNpcs);
    const key = id && Object.keys(getSettings().npcPictures).find(k => npcIdForName(k, scene.tempNpcs) === id);
    return key ? getNpcPictures(key) : [];
}

/**
 * Answer the image extension's question who to show: their photos and what the scene
 * says about them. Characters with a card and the persona fall back to their avatar.
 * @param {{scope: string, people: import('../stable-diffusion/references.js').ReferencePerson[], location: string, time: string}} request filled in place
 */
async function onReferencesRequested(request) {
    if (!getSettings().sceneTrackerEnabled) return;
    await refreshWorldCast();
    const scene = getSceneData();
    const active = getActiveCharacter();
    const cards = (getContext().groupId ? getGroupMembers() : [active]).filter(c => c && !isDirectorCharacter(c));
    const avatarOf = card => card?.avatar && card.avatar !== 'none' ? [`characters/${encodeURIComponent(card.avatar)}`] : [];

    const personFor = (name, entry = null, isPresent = !!entry) => {
        const id = npcIdForName(name, scene.tempNpcs);
        const aliases = (worldCast.npcs.find(npc => npc.id === id) ?? findTempNpc(name, scene.tempNpcs, worldCastIds))?.aliases ?? [];
        let photos = findPhotos(name, scene);
        if (!photos.length) photos = avatarOf(cards.find(c => sameCharacter(c.name, name)));
        return { name, aliases, photos, clothing: entry?.clothing || '', present: isPresent };
    };
    const persona = (entry, isPresent = true) => ({
        name: entry?.name || name1,
        photos: user_avatar && user_avatar !== 'user-default.png' ? [`User Avatars/${encodeURIComponent(user_avatar)}`] : [],
        clothing: entry?.clothing || '',
        present: isPresent,
    });
    const present = scene.present.filter(p => String(p?.name || '').trim());
    const player = present.find(p => p.role === 'user');

    if (request.scope === REFERENCE_SCOPE.USER) {
        request.people.push(persona(player));
        return;
    }
    if (request.scope === REFERENCE_SCOPE.CHARACTER) {
        // In a group, whoever spoke last, as the image extension does for avatars.
        const lastAvatar = getContext().groupId && getContext().chat.findLast(m => !m.is_system && !m.is_user)?.original_avatar;
        const character = getContext().groupId ? cards.find(c => c.avatar === lastAvatar) : active;
        // A Director card is a narrator: its avatar shows nobody in particular.
        if (character && !isDirectorCharacter(character)) {
            request.people.push(personFor(character.name, present.find(p => p.role !== 'user' && sameCharacter(p.name, character.name))));
        }
        return;
    }

    request.people.push(...present.filter(p => p.role !== 'user').map(p => personFor(p.name, p)));
    if (player) request.people.push(persona(player));
    if (request.scope === REFERENCE_SCOPE.SCENE) {
        request.location = scene.location;
        request.time = scene.time;
        return;
    }

    // The chat's own cards and the persona can be named before the first scan too;
    // until then they count as being in the scene.
    const inScene = new Set(present.map(p => npcIdForName(p.name, scene.tempNpcs)));
    for (const card of cards) {
        const id = npcIdForName(card.name, scene.tempNpcs);
        if (!id || inScene.has(id)) continue;
        inScene.add(id);
        request.people.push(personFor(card.name, null, !present.length));
    }
    if (!player) request.people.push(persona(null, !present.length));

    // The prompt may also name someone who is elsewhere. Photos are kept for every
    // world, so where this one's cast is known, only its own people count.
    for (const key of Object.keys(getSettings().npcPictures)) {
        const id = npcIdForName(key, scene.tempNpcs);
        const known = worldCast.npcs.find(npc => npc.id === id) ?? findTempNpc(key, scene.tempNpcs, worldCastIds);
        if (!id || inScene.has(id) || (worldCast.npcs.length && !known)) continue;
        inScene.add(id);
        request.people.push(personFor(known?.displayName || known?.name || key));
    }
}

/** Safe-for-selector token derived from an NPC name. */
function npcSlug(name) {
    return (npcKey(name).replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'npc');
}

/**
 * Show an NPC's picture in the same draggable, zoomable popup used when you
 * click a character's avatar in chat (reuses #zoomed_avatar_template). Clicking
 * the same NPC again toggles the popup closed.
 * @param {string} name
 * @param {string} src
 * @param {number} [index] Which of their photos it is
 */
function showNpcPicture(name, src, index = 0) {
    if (!src) return;
    const forChar = `wf_npc_${npcSlug(name)}${index ? `_${index}` : ''}`;
    const existing = $(`.zoomed_avatar[forChar="${forChar}"]`);
    if (existing.length) {
        existing.fadeOut(animation_duration, function () { $(this).remove(); });
        return;
    }

    const template = $('#zoomed_avatar_template').html();
    if (!template) { window.open(src, '_blank'); return; } // graceful fallback

    const $el = $(template);
    $el.attr('forChar', forChar).attr('id', `zoomFor_${forChar}`).addClass('draggable');
    $el.find('.drag-grabber').attr('id', `zoomFor_${forChar}header`);
    // NPC portraits are static images — drop the unused video/toggle controls.
    $el.find('.zoomed_avatar_video, .zoomed_avatar_toggle').remove();

    $('body').append($el);
    const $img = $el.find('.zoomed_avatar_img');
    $img.attr('src', src).attr('data-izoomify-url', src).attr('alt', name);
    $el.css('display', 'flex').hide().fadeIn(animation_duration);

    try { if ($.fn?.draggable) $el.draggable({ handle: '.drag-grabber' }); } catch { /* drag is optional */ }
    enableTouchDrag($el);

    $el.on('click touchend', (e) => {
        if (e.target.closest('.dragClose')) {
            $(`.zoomed_avatar[forChar="${forChar}"]`).fadeOut(animation_duration, function () { $(this).remove(); });
        }
    });
}

/**
 * Open a file picker and upload the chosen image as one of this NPC's photos. Mirrors
 * the background-upload flow: data URL → strip prefix → /api/images/upload.
 * @param {string} name
 * @param {Function} [onChange] Called after a successful upload to re-render.
 * @param {string} [replaced] Path of the photo it replaces; otherwise it is added
 */
function uploadNpcPicture(name, onChange, replaced = '') {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
            setSceneStatus(`Uploading picture for "${name}"…`);
            const dataUrl = await getBase64Async(file);
            const base64 = String(dataUrl).split(',')[1];
            const ext = getFileExtension(file) || (file.type.split('/')[1] || 'png');
            const fileName = `${npcSlug(name)}_${Date.now()}`;
            const path = await saveBase64AsFile(base64, 'world_forge_npcs', fileName, ext);
            const pictures = getNpcPictures(name);
            const index = pictures.indexOf(replaced);
            if (index >= 0) pictures[index] = path;
            else pictures.push(path);
            setNpcPictures(name, pictures.slice(0, MAX_PHOTOS_PER_PERSON));
            setSceneStatus(`Saved picture for "${name}".`);
            if (typeof onChange === 'function') onChange();
        } catch (error) {
            warn('npc picture upload failed', error);
            setSceneStatus(error?.message || 'Picture upload failed.', true);
        }
    });
    input.click();
}

/**
 * Build the portrait + photo controls for an NPC/character. Each photo shows a
 * thumbnail that opens the zoom popup, and buttons to replace, promote or remove it.
 * Without any: a placeholder whose click uploads one.
 * @param {string} name
 * @param {Function} onChange Re-render callback for the owning list.
 * @returns {JQuery<HTMLElement>}
 */
function buildNpcPortrait(name, onChange) {
    const pictures = getNpcPictures(name);
    const $wrap = $('<div class="wf_npc_portrait_wrap"></div>');
    const button = (icon, title, onClick) => $('<div class="wf_npc_pic_btn interactable" role="button"></div>')
        .attr('aria-label', title)
        .attr('title', title)
        .append($('<i class="fa-solid"></i>').addClass(icon))
        .on('click', (e) => { e.stopPropagation(); onClick(); });
    const change = (paths) => { setNpcPictures(name, paths); if (typeof onChange === 'function') onChange(); };

    if (!pictures.length) {
        return $wrap.append($('<div class="wf_npc_portrait no_pic"></div>')
            .attr('title', 'Add picture')
            .html('<i class="fa-solid fa-user"></i>')
            .on('click', () => uploadNpcPicture(name, onChange)));
    }

    pictures.forEach((src, index) => {
        const others = pictures.filter((_, i) => i !== index);
        $wrap.append($('<div class="wf_npc_portrait has_pic"></div>')
            .toggleClass('wf_npc_portrait_extra', index > 0)
            .css('background-image', `url("${String(src).replace(/"/g, '%22')}")`)
            .attr('title', index ? 'Show photo' : 'Show picture')
            .on('click', () => showNpcPicture(name, src, index)));
        $wrap.append(index
            ? button('fa-star', 'Make this the main picture', () => change([src, ...others]))
            : button('fa-camera', 'Replace picture', () => uploadNpcPicture(name, onChange, src)));
        $wrap.append(button('fa-trash-can', index ? 'Remove photo' : 'Remove picture', () => change(others)));
    });
    if (pictures.length < MAX_PHOTOS_PER_PERSON) {
        $wrap.append(button('fa-plus', 'Add another photo (used as a reference when generating images)', () => uploadNpcPicture(name, onChange)));
    }
    return $wrap;
}

function renderPresent() {
    const scene = getSceneData();
    const $list = $('#wf_scene_present_list');
    if (!$list.length) return;
    renderTempNpcs();
    $list.empty();

    if (!scene.present.length) {
        $list.append('<div class="wf_scene_empty">No one is in the scene yet. Add someone below, or hit Refresh.</div>');
        return;
    }

    scene.present.forEach((person, idx) => {
        const $card = $('<div class="wf_scene_person"></div>');
        const $head = $('<div class="wf_scene_person_head"></div>');

        const $role = $('<span class="wf_scene_role"></span>')
            .text(person.role)
            .attr('title', 'Click to change role (npc → character → user)')
            .on('click', () => {
                person.role = ROLE_CYCLE[person.role] || 'npc';
                saveSceneData();
                renderPresent();
            });

        // The cycle this card shows (set below). A rename can change which npc
        // id, and so which cycle or temporary NPC, the name resolves to, or whether
        // they can be saved as one: re-render only then, so a blur from the name
        // field doesn't swallow a click elsewhere.
        let shownCycle = null;
        const temp = tempNpcOf(person, scene);
        const savable = isUnsavedExtra(person, scene);
        const $name = $('<input class="text_pole" type="text">').val(person.name)
            .on('input', function () { person.name = $(this).val(); saveSceneData(); })
            .on('change', () => {
                const now = person.role !== 'user' ? findCycleForPerson(scene, person.name) : null;
                const nowTemp = tempNpcOf(person, scene);
                if (now !== shownCycle || nowTemp !== temp || isUnsavedExtra(person, scene) !== savable) renderPresent();
                updateSceneExtensionPrompt();
            });

        const $remove = $('<div class="wf_scene_remove" title="Remove from scene"><i class="fa-solid fa-trash-can"></i></div>')
            .on('click', () => { scene.present.splice(idx, 1); saveSceneData(); renderPresent(); });

        $head.append($role, $name, $remove);
        if (savable) {
            $remove.before($('<div class="wf_scene_keep" title="Save as temporary NPC: kept in this chat after they leave, and remembered from now on"><i class="fa-solid fa-user-plus"></i></div>')
                .on('click', () => onSaveExtra(person)));
        }
        if (temp) {
            $card.addClass('wf_scene_person_temp');
            $role.after($('<span class="wf_scene_temp_badge" title="Temporary NPC: exists in this chat only"></span>').text('temp'));
        }
        $card.append($head);

        // Portrait + picture controls for AI characters & NPCs (not the user).
        if (person.role !== 'user') {
            $card.append(buildNpcPortrait(person.name, renderPresent));
        }

        // Stats only for non-player (AI) characters & NPCs.
        if (person.role !== 'user') {
            const $stats = $('<div class="wf_scene_stats"></div>');
            const field = (key, labelText, placeholder) => {
                const $label = $('<label></label>').text(labelText);
                const $input = $('<input class="text_pole" type="text">')
                    .attr('placeholder', placeholder)
                    .val(person[key] || '')
                    .on('input', function () { person[key] = $(this).val(); saveSceneData(); });
                $stats.append($label, $input);
            };
            field('health', 'Health', 'e.g. healthy, wounded');
            field('condition', 'Injury / soreness', 'e.g. sprained ankle');
            field('clothing', 'Clothing', 'e.g. red dress, leather armor');
            field('mood', 'Mood', 'e.g. calm, angry, flustered');
            field('lastLocation', 'Last known location', 'optional');

            // Body cycle (contracts/BODY_CYCLES.md) — a status row like Mood, shown
            // only when this person's name resolves to the npc id of a seeded
            // cycle (findCycleForPerson). The phase itself is DERIVED and therefore
            // read-only here — what is editable is the anchor (which cycle day
            // they were on at Day 1) and the suspend flag.
            //
            // Suspend is the contract's §7 suppression case: pregnancy,
            // contraception, illness, magic. It is per-chat state because it
            // begins from something that happened in *this* playthrough, which a
            // world file cannot know. Note that suspending only stops the cycle —
            // if the model should also KNOW she is pregnant, that belongs in the
            // "Injury / soreness" condition field above, which is already
            // injected. The contract deliberately does not model pregnancy as a
            // state of its own yet.
            const cycle = findCycleForPerson(scene, person.name);
            shownCycle = cycle;
            if (cycle) {
                const $row = $('<div class="wf_scene_cycle"></div>');
                const $state = $('<div class="wf_scene_cycle_state"></div>');
                const paintState = () => {
                    const day = Number(scene.day) || 0;
                    if (cycle.suspended) {
                        $state.addClass('wf_suspended')
                            .text('suspended — not tracked or sent to the model');
                        return;
                    }
                    $state.removeClass('wf_suspended');
                    if (day < 1) {
                        $state.text('needs a day counter (set Day above)');
                        return;
                    }
                    const cycleDay = cycleDayForDay(scene, cycle);
                    const phase = cyclePhaseFor(cycle, cycleDay);
                    $state.text(phase
                        ? `${phase.name} — day ${cycleDay} of ${cycleLength(cycle)}`
                        : `day ${cycleDay} of ${cycleLength(cycle)}`)
                        .attr('title', phase?.note || '');
                };
                paintState();

                const $anchor = $('<div class="wf_scene_cycle_anchor"></div>')
                    .attr('title', `Which cycle day ${person.name || 'this character'} was on at Day 1 (1–${cycleLength(cycle)})`);
                const $anchorInput = $('<input class="text_pole" type="number" min="1">')
                    .attr('max', String(cycleLength(cycle)))
                    .val(cycle.startDay)
                    .on('change', function () {
                        const length = cycleLength(cycle);
                        let v = Math.round(Number($(this).val()));
                        if (!Number.isFinite(v) || v < 1) v = 1;
                        cycle.startDay = ((v - 1) % length) + 1;
                        $(this).val(cycle.startDay);
                        saveSceneData();
                        paintState();
                        updateSceneExtensionPrompt();
                    });
                $anchor.append($('<label></label>').text('day 1 ='), $anchorInput);

                const $toggle = $('<label class="wf_scene_cycle_toggle" title="Suspend this cycle (pregnancy, contraception, illness, magic). Set the condition field above if the model should know why."></label>');
                const $box = $('<input type="checkbox">')
                    .prop('checked', !!cycle.suspended)
                    .on('change', function () {
                        cycle.suspended = $(this).prop('checked');
                        saveSceneData();
                        paintState();
                        updateSceneExtensionPrompt();
                    });
                $toggle.append($box, $('<span></span>').text('suspend'));

                // The phase is derived from the day counter, so editing the Day
                // field has to repaint this line. Stash the painter on the row and
                // let refreshCycleStates() (called from renderSceneDatePreview,
                // the seam every date handler already goes through) find it —
                // cheaper and less disruptive than re-rendering every person card
                // on each keystroke.
                $row.data('wfPaintCycle', paintState);
                $row.append($state, $anchor, $toggle);
                const label = cycle.label || 'cycle';
                $stats.append($('<label></label>').text(label.charAt(0).toUpperCase() + label.slice(1)), $row);
            }

            $card.append($stats);
        }

        $list.append($card);
    });
}

// ----------------------------- temporary NPCs ------------------------------
// Rules and storage format: temp-npcs.js.

/** Fields of the add/edit form, by input id. */
const TEMP_NPC_INPUTS = { name: '#wf_temp_name', age: '#wf_temp_age', roleHint: '#wf_temp_role', personality: '#wf_temp_personality', voice: '#wf_temp_voice', ideas: '#wf_temp_ideas', aliases: '#wf_temp_aliases' };

/** Id of the temporary NPC the form edits, '' while it adds a new one. */
let editedTempNpc = '';
/** Counts how often the form was filled anew, so a late suggestion is not put into somebody else's. */
let tempNpcFormCount = 0;
/** What the last suggestion put into the form. Unchanged, it may be replaced by the next one. */
let suggestedTempNpc = {};

/** The temporary NPC a person in the scene is, or null. The player never is one, whatever their persona is called. */
function tempNpcOf(person, scene) {
    return person && person.role !== 'user' ? findTempNpc(person.name, scene.tempNpcs, worldCastIds) : null;
}

/** Whether a person in the scene is an extra who could be saved as a temporary NPC. */
function isUnsavedExtra(person, scene) {
    const name = String(person.name || '').trim();
    return !!name && person.role === 'npc' && !worldCastIds.has(name.toLowerCase()) && !tempNpcOf(person, scene);
}

/** Put somebody in the scene, unless they are there already. */
function addToScene(scene, npc) {
    if (scene.present.some(p => tempNpcOf(p, scene) === npc)) return;
    scene.present.push({ name: npc.name, role: 'npc' });
}

/** Save and show a change to the temporary NPCs. */
function onTempNpcsChanged() {
    saveSceneData();
    updateSceneExtensionPrompt();
    if (sceneOpen) renderPresent();
}

/**
 * Add temporary NPCs to the current chat, or change one.
 * @param {object[]} items  Their fields.
 * @param {{id?: string, enter?: boolean, person?: ScenePerson}} [options]  `id` = whom to change; `enter` = also
 *   put them in the scene; `person` = who in the scene they are, when they are new.
 * @returns {Promise<{saved: import('./temp-npcs.js').TempNpc[], problems: string[]}>}
 */
async function storeTempNpcs(items, { id = '', enter = false, person: extra } = {}) {
    const chatId = getCurrentChatId();
    if (!chatId) return { saved: [], problems: ['Open a chat first.'] };
    // Names are checked against the cast as it is now.
    await refreshWorldCast();
    if (getCurrentChatId() !== chatId) return { saved: [], problems: ['The chat changed; nothing was saved.'] };
    const scene = getSceneData();
    const { npcs, userName, userAliases, ownCards } = getRosterContext();
    const soloCard = ownCards ? [] : [String(getActiveCharacter()?.name || '')];
    const taken = { npcs, userNames: [userName, ...userAliases], cardNames: ownCards ?? soloCard };
    const inScene = scene.present.filter(p => (id ? tempNpcOf(p, scene)?.id === id : p === extra));
    const saved = [];
    const problems = [];
    for (const item of items) {
        const { npc, error, notes } = saveTempNpc(scene.tempNpcs, item, taken, id);
        problems.push(...(error ? [error] : notes));
        if (!npc) continue;
        saved.push(npc);
        // A rename keeps their place in the scene and their portrait.
        for (const person of inScene) {
            copyNpcPictures(person.name, npc.name);
            person.name = npc.name;
        }
        if (enter) addToScene(scene, npc);
    }
    if (saved.length) onTempNpcsChanged();
    return { saved, problems };
}

/** Fill the form to edit somebody, or empty it to add a new one. */
function fillTempNpcForm(npc = null) {
    editedTempNpc = npc?.id ?? '';
    tempNpcFormCount++;
    suggestedTempNpc = {};
    for (const [field, selector] of Object.entries(TEMP_NPC_INPUTS)) {
        const value = npc?.[field] ?? '';
        $(selector).val(Array.isArray(value) ? value.join(', ') : value);
    }
    $('#wf_temp_save').text(npc ? 'Save changes' : 'Add to chat and scene');
    $('#wf_temp_cancel').toggle(!!npc);
}

/** The add/edit form as it stands. */
function readTempNpcForm() {
    return Object.fromEntries(Object.entries(TEMP_NPC_INPUTS).map(([field, selector]) => [field, String($(selector).val() ?? '')]));
}

/** The form without what the last suggestion put there: only what the user decided. */
function typedTempNpcFields() {
    return Object.fromEntries(Object.entries(readTempNpcForm())
        .map(([field, value]) => [field, value === suggestedTempNpc[field] ? '' : value]));
}

/** Let the side LLM fill the empty fields of the form. Nothing is saved. */
async function onTempNpcSuggest() {
    const $button = $('#wf_temp_suggest');
    if ($button.hasClass('wf_scene_busy')) return;
    const formCount = tempNpcFormCount;
    const isSameForm = () => formCount === tempNpcFormCount;
    const busyText = 'Writing a profile…';
    // Keeps a message that saving the form has shown meanwhile.
    const abandon = () => { if ($sceneStatus?.text() === busyText) setSceneStatus(''); };
    $button.addClass('wf_scene_busy');
    setSceneStatus(busyText);
    try {
        if (!getCurrentChatId()) throw new Error('Open a chat first.');
        const transcript = buildRecentTranscript();
        if (!transcript) throw new Error('No messages to read in this chat.');
        await refreshWorldCast();
        if (!isSameForm()) return abandon();
        const scene = getSceneData();
        const { npcs, userName, ownCards } = getRosterContext();
        const known = typedTempNpcFields();
        if (!hasFieldsToSuggest(known)) return setSceneStatus('No empty fields to fill.');
        const prompt = tempNpcSuggestPrompt({
            known,
            others: scene.tempNpcs.filter(t => t.id !== editedTempNpc),
            castNames: [...npcs.map(r => r.displayName), ...(ownCards ?? [String(getActiveCharacter()?.name || '')])],
            userName,
            location: scene.location,
            transcript,
        });
        const reply = await callSmallLlm(prompt, TEMP_NPC_SUGGEST_MAX_TOKENS, { deterministic: false });
        const read = readSmallLlmJson('temp-npc-suggest', reply, 'object');
        if (!isSameForm()) return abandon();
        if (read.error) throw new Error(`Could not parse the model reply. ${read.error}`);
        // The user may have typed on while the model was writing.
        const now = typedTempNpcFields();
        if (now.name !== known.name) throw new Error('The name changed; no fields were filled.');
        const fields = suggestedFields(now, read.value);
        for (const [field, value] of Object.entries(fields)) $(TEMP_NPC_INPUTS[field]).val(value);
        Object.assign(suggestedTempNpc, fields);
        setSceneStatus(Object.keys(fields).length ? 'Profile suggested. Review it, then save.' : 'No empty fields to fill.');
    } catch (error) {
        warn('temporary NPC suggestion failed', error);
        setSceneStatus(error?.message || String(error), true);
    } finally {
        $button.removeClass('wf_scene_busy');
    }
}

async function onTempNpcSave() {
    const fields = readTempNpcForm();
    const editing = !!editedTempNpc;
    const { saved, problems } = await storeTempNpcs([fields], { id: editedTempNpc, enter: !editing });
    if (saved.length) fillTempNpcForm();
    const done = saved.length ? `${editing ? 'Saved' : 'Added'} "${saved[0].name}".` : '';
    setSceneStatus([done, ...problems].filter(Boolean).join(' '), !saved.length);
}

/** Save an extra from the scene as a temporary NPC, by name only. */
async function onSaveExtra(person) {
    const { saved, problems } = await storeTempNpcs([{ name: person.name }], { person });
    const done = saved.length ? `Saved "${saved[0].name}". To describe them, edit them under Temporary NPCs.` : '';
    setSceneStatus([done, ...problems].filter(Boolean).join(' '), !saved.length);
}

async function onTempNpcImport() {
    const { items, error } = parseTempNpcImport(String($('#wf_temp_import').val() || ''));
    if (error) return setSceneStatus(error, true);
    const { saved, problems } = await storeTempNpcs(items);
    if (saved.length) $('#wf_temp_import').val('');
    setSceneStatus([`Imported ${saved.length} of ${items.length}.`, ...problems].join(' '), !saved.length);
}

async function onTempNpcRemove(npc) {
    const chatId = getCurrentChatId();
    const { Popup, POPUP_RESULT } = getContext();
    const answer = await Popup.show.confirm('Remove temporary NPC', 'Delete this profile from the chat? What NPC Memory remembers about them is kept.');
    if (answer !== POPUP_RESULT.AFFIRMATIVE || getCurrentChatId() !== chatId) return;
    const scene = getSceneData();
    const isThem = p => tempNpcOf(p, scene) === npc;
    scene.present = scene.present.filter(p => !isThem(p));
    scene.tempNpcs = scene.tempNpcs.filter(t => t !== npc);
    if (editedTempNpc === npc.id) fillTempNpcForm();
    onTempNpcsChanged();
    setSceneStatus(`Removed "${npc.name}".`);
}

function renderTempNpcs() {
    const $list = $('#wf_temp_list');
    if (!$list.length) return;
    const scene = getSceneData();
    $('#wf_temp_count').text(scene.tempNpcs.length ? `${scene.tempNpcs.length}/${MAX_TEMP_NPCS}` : '');
    $list.empty();
    const here = new Set(scene.present.map(p => tempNpcOf(p, scene)));
    for (const npc of scene.tempNpcs) {
        const about = [npc.age, npc.roleHint, npc.personality, npc.voice, npc.ideas].filter(Boolean).join(' · ');
        const inScene = here.has(npc);
        const button = (action, icon, title, onClick) => $('<div class="menu_button menu_button_icon"></div>')
            .addClass(`wf_temp_${action}`).attr('title', title).append($('<i class="fa-solid"></i>').addClass(icon)).on('click', onClick);
        const $add = button('enter', 'fa-user-plus', inScene ? 'Already in scene' : 'Add to scene', () => {
            addToScene(getSceneData(), npc);
            onTempNpcsChanged();
        }).toggleClass('wf_scene_npc_in', inScene);
        const $cast = button('cast', 'fa-star', npc.inCast ? 'Part of the cast: the model also sees this profile when they are mentioned. Click to turn off.' : 'Make part of the cast: the model also sees this profile when they are mentioned', () => {
            if (npc.inCast) delete npc.inCast;
            else npc.inCast = true;
            onTempNpcsChanged();
        }).toggleClass('wf_temp_in_cast', !!npc.inCast);
        const $edit = button('edit', 'fa-pencil', 'Edit', () => {
            fillTempNpcForm(npc);
            $('#wf_temp_name').trigger('focus');
        });
        const $remove = button('remove', 'fa-trash-can', 'Remove temporary NPC', () => onTempNpcRemove(npc));
        const $title = $('<div class="wf_scene_npc_title"></div>').attr('title', about).append($('<b></b>').text(npc.name));
        if (npc.roleHint) $title.append($('<span class="wf_scene_npc_book"></span>').text(` · ${npc.roleHint}`));
        $('<div class="wf_scene_npc"></div>').append($('<div class="wf_scene_npc_head"></div>').append($title, $cast, $add, $edit, $remove)).appendTo($list);
    }
}

/** `/temp-npc`: add a temporary NPC, or change the given fields of a saved one. */
async function onTempNpcCommand(args) {
    const given = { name: args.name, age: args.age, roleHint: args.role, personality: args.personality, voice: args.voice, ideas: args.ideas, aliases: args.aliases, inCast: args.cast === undefined ? undefined : isTrueBoolean(String(args.cast)) };
    const fields = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
    const existing = getCurrentChatId() ? savedTempNpc(fields.name, getSceneData().tempNpcs) : null;
    const enter = args.scene === undefined ? !existing : isTrueBoolean(String(args.scene));
    const { saved, problems } = await storeTempNpcs([{ ...existing, ...fields }], { id: existing?.id, enter });
    if (problems.length) toastr?.warning(problems.join(' '), 'Temporary NPC');
    return saved[0]?.name ?? '';
}

// The NPC Roster reads the roleplay's active lorebooks (character book, chat
// book, global, persona) and presents their entries as a browsable directory of
// available NPCs — each can be dropped into the scene with one click.
const ALL_BOOKS = '__all__';
let rosterEntries = [];
let rosterLoaded = false;
let rosterLoading = false;

/** Title for a lorebook entry: its memo/comment, else its first keyword. */
function entryTitle(entry) {
    const comment = String(entry?.comment || '').trim();
    if (comment) return comment;
    const firstKey = Array.isArray(entry?.key) ? String(entry.key[0] || '').trim() : '';
    return firstKey || '(untitled entry)';
}

// Lowercase tokens that are part of a name but not themselves capitalised name
// words — name particles ("von Trapp", "de la Cruz") and honorifics ("Dr.",
// "Sir"). They don't count toward, nor disqualify, a title looking like a name.
const NAME_PARTICLES = new Set(['von', 'van', 'de', 'del', 'della', 'di', 'da', 'la', 'le', 'du', 'of', 'the', 'bin', 'al', 'mac', 'mc', 'san', 'st', 'dos', 'das', 'ten', 'ter']);
const NAME_HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'sir', 'lady', 'lord', 'capt', 'captain', 'prof', 'professor', 'father', 'sister', 'brother', 'king', 'queen', 'prince', 'princess', 'master', 'mistress', 'madam', 'madame', 'count', 'countess', 'baron', 'baroness', 'duke', 'duchess', 'general', 'sgt', 'sergeant', 'col', 'colonel', 'major', 'lt', 'lieutenant']);

// Abstract nouns that mark a title as non-NPC lore even when capitalised like a
// name ("World Rules", "Magic System Overview"). Deliberately limited to words
// that are very unlikely to be a person's name.
const NON_NAME_WORDS = new Set(['rules', 'system', 'systems', 'overview', 'lore', 'timeline', 'history', 'map', 'faction', 'factions', 'guide', 'summary', 'glossary', 'index', 'mechanics', 'setting', 'settings', 'location', 'locations', 'inventory', 'quest', 'quests', 'background', 'intro', 'introduction', 'notes', 'readme', 'template', 'prompt', 'instructions', 'worldbuilding', 'world', 'rule', 'info', 'information', 'list']);

/**
 * First-release heuristic for "this title looks like a personal name". Structural
 * (not dictionary-based) so it works for invented/fantasy names too: 1–4 words,
 * letters plus name punctuation only, each significant word Capitalised and not a
 * SHOUTED heading. Rejects entries with digits, symbols, or colons (typically
 * non-NPC lore like "World Rules", "Faction: The Order", "Chapter 2").
 * @param {string} title
 * @returns {boolean}
 */
function looksLikeName(title) {
    const t = String(title || '').trim();
    if (!t) return false;
    // Letters (any script) plus spaces, periods, hyphens and apostrophes only.
    if (!/^[\p{L}][\p{L} .'’-]*$/u.test(t)) return false;
    const words = t.split(/\s+/).filter(Boolean);
    if (words.length < 1 || words.length > 4) return false;

    let nameWords = 0;
    for (const raw of words) {
        const word = raw.replace(/\.$/, ''); // tolerate a trailing period ("Dr.")
        const bare = word.toLowerCase().replace(/[.'’-]/g, '');
        if (NON_NAME_WORDS.has(bare)) return false; // a lore-heading word, not a name
        if (NAME_PARTICLES.has(bare) || NAME_HONORIFICS.has(bare)) continue;
        // A name word starts with an uppercase letter and isn't a SHOUTED heading.
        if (!/^\p{Lu}[\p{L}'’-]*$/u.test(word)) return false;
        if (word.length > 1 && word === word.toUpperCase()) return false;
        nameWords++;
    }
    return nameWords >= 1;
}

async function loadRoster() {
    if (rosterLoading) return;
    rosterLoading = true;
    try {
        const entries = await getSortedEntries();
        // Drop disabled entries; keep a stable, readable order by book then title.
        rosterEntries = (Array.isArray(entries) ? entries : [])
            .filter(e => e && !e.disable)
            .sort((a, b) => String(a.world).localeCompare(String(b.world)) || entryTitle(a).localeCompare(entryTitle(b)));
        rosterLoaded = true;
        populateRosterBooks();
        renderRoster();
    } catch (e) {
        warn('roster load failed', e);
        setSceneStatus('Could not read lorebooks for the roster.', true);
    } finally {
        rosterLoading = false;
    }
}

function populateRosterBooks() {
    const $select = $('#wf_scene_roster_book');
    if (!$select.length) return;
    const previous = $select.val() || ALL_BOOKS;
    const books = [...new Set(rosterEntries.map(e => String(e.world)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    $select.empty();
    $('<option></option>').val(ALL_BOOKS).text(`All active lorebooks (${rosterEntries.length})`).appendTo($select);
    for (const book of books) {
        const count = rosterEntries.filter(e => e.world === book).length;
        $('<option></option>').val(book).text(`${book} (${count})`).appendTo($select);
    }
    // Restore the previous selection if it still exists.
    $select.val(books.includes(previous) || previous === ALL_BOOKS ? previous : ALL_BOOKS);
}

function renderRoster() {
    const $list = $('#wf_scene_roster_list');
    const $count = $('#wf_scene_roster_count');
    if (!$list.length) return;
    $list.empty();

    if (!rosterLoaded) {
        $list.append('<div class="wf_scene_empty">Loading lorebooks…</div>');
        $count.text('');
        return;
    }

    const book = $('#wf_scene_roster_book').val() || ALL_BOOKS;
    const query = String($('#wf_scene_roster_search').val() || '').trim().toLowerCase();
    const namesOnly = $('#wf_scene_roster_names_only').prop('checked');
    const present = new Set(getSceneData().present.map(p => String(p.name || '').toLowerCase()));

    let items = book === ALL_BOOKS ? rosterEntries : rosterEntries.filter(e => e.world === book);
    if (namesOnly) items = items.filter(e => looksLikeName(entryTitle(e)));
    if (query) {
        items = items.filter(e =>
            entryTitle(e).toLowerCase().includes(query) ||
            String(e.content || '').toLowerCase().includes(query) ||
            (Array.isArray(e.key) && e.key.some(k => String(k).toLowerCase().includes(query))));
    }

    const noun = namesOnly ? (items.length === 1 ? 'NPC' : 'NPCs') : `entr${items.length === 1 ? 'y' : 'ies'}`;
    $count.text(`${items.length} ${noun}`);

    if (!items.length) {
        let msg;
        if (!rosterEntries.length) msg = 'No active lorebooks found for this chat/character.';
        else if (namesOnly) msg = 'No name-like entries found. Untick "Names only" to see all entries.';
        else msg = 'No entries match your filter.';
        $list.append(`<div class="wf_scene_empty">${msg}</div>`);
        return;
    }

    for (const entry of items) {
        const title = entryTitle(entry);
        const inScene = present.has(title.toLowerCase());
        const $card = $('<div class="wf_scene_npc"></div>');
        const $head = $('<div class="wf_scene_npc_head"></div>');

        const $title = $('<div class="wf_scene_npc_title"></div>')
            .attr('title', 'Click to show entry content')
            .append($('<b></b>').text(title));
        if (book === ALL_BOOKS) $title.append($('<span class="wf_scene_npc_book"></span>').text(` · ${entry.world}`));

        const $content = $('<div class="wf_scene_npc_content" style="display:none;"></div>')
            .text(String(entry.content || '').trim() || '(no content)');
        $title.on('click', () => $content.toggle());

        const $add = $(`<div class="menu_button menu_button_icon ${inScene ? 'wf_scene_npc_in' : ''}" title="${inScene ? 'Already in scene' : 'Add to scene'}"><i class="fa-solid fa-user-plus"></i></div>`)
            .on('click', () => {
                const scn = getSceneData();
                if (scn.present.some(p => p.name.toLowerCase() === title.toLowerCase())) {
                    setSceneStatus(`"${title}" is already in the scene.`);
                    return;
                }
                scn.present.push({ name: title, role: 'npc' });
                saveSceneData();
                setSceneStatus(`Added "${title}" to the scene.`);
                renderRoster();
            });

        $head.append(buildNpcPortrait(title, renderRoster), $title, $add);
        $card.append($head, $content);
        $list.append($card);
    }
}

/**
 * Populate the World Director dropdown with the current group's member names.
 * Only meaningful (and only shown) in group chats; in solo chats the active
 * character implicitly plays everything, so the row stays hidden.
 */
function renderSceneDirector() {
    const $row = $('#wf_scene_director_row');
    const $select = $('#wf_scene_director');
    if (!$row.length || !$select.length) return;

    if (!getContext().groupId) {
        $row.hide();
        return;
    }

    const members = getGroupMembers();
    const memberNames = members.map(m => m.name).filter(Boolean);
    const scene = getSceneData();

    // Auto mode: with no explicit pick, the single Director/NPC-tagged member
    // (the same tag classification the group reply router uses) is assumed.
    const autoDetected = scene.director ? '' : resolveDirectorName(scene);
    $select.empty();
    $('<option></option>').val('').text(autoDetected ? `— auto: ${autoDetected} —` : '— not set —').appendTo($select);
    for (const member of members) {
        const label = isDirectorCharacter(member) ? `${member.name} (Director tag)` : member.name;
        $('<option></option>').val(member.name).text(label).appendTo($select);
    }
    // Keep a stale value visible (e.g. the card was removed from the group)
    // instead of silently snapping the selection back to "not set".
    if (scene.director && !memberNames.includes(scene.director)) {
        $('<option></option>').val(scene.director).text(`${scene.director} (not in group)`).appendTo($select);
    }
    $select.val(scene.director || '');
    $row.show();
}

/** Highlight the time-of-day chip matching the current free-text time, if any. */
function renderSceneTimeChips() {
    const current = String(getSceneData().time || '').trim().toLowerCase();
    $('.wf_scene_time_chip').each(function () {
        const chip = String($(this).data('time') || '').toLowerCase();
        $(this).toggleClass('wf_scene_time_active', !!chip && chip === current);
    });
}

/** Highlight the month chip matching the current free-text month, if any. */
function renderSceneMonthChips() {
    const current = String(getSceneData().month || '').trim().toLowerCase();
    $('.wf_scene_month_chip').each(function () {
        const chip = String($(this).data('month') || '').toLowerCase();
        $(this).toggleClass('wf_scene_month_active', !!chip && chip === current);
    });
}

/** Live "→ Tuesday, Day 1 of 30 — June, Year 1" preview under the date controls. */
function renderSceneDatePreview() {
    const scene = getSceneData();
    const day = Number(scene.day) || 0;
    let text = '';
    if (day >= 1) {
        const limit = effectiveDayLimit(scene);
        const weekday = weekdayForDay(scene);
        const dayPart = `Day ${day}${limit >= 1 ? ` of ${limit}` : ''}`;
        text = `→ ${weekday ? `${weekday}, ${dayPart}` : dayPart}`;
        const cal = calendarDateForDay(scene);
        if (cal) text += ` — ${MONTHS[cal.month]}, Year ${cal.year}`;
        if (scene.openEnded) text += ' (open-ended)';
    }
    $('#wf_scene_date_preview').text(text);
    refreshCycleStates();
}

/**
 * Repaint the per-person body-cycle state lines in place. Cycle phases are
 * derived from the day counter, so every date edit changes them; this is called
 * from renderSceneDatePreview() because that is the one seam all the date
 * handlers already pass through.
 */
function refreshCycleStates() {
    $('#wf_scene_present_list .wf_scene_cycle').each(function () {
        const paint = $(this).data('wfPaintCycle');
        if (typeof paint === 'function') paint();
    });
}

/** Show the calendar controls vs the free-form month/manual-limit fallback. */
function renderSceneCalendarVisibility() {
    const scene = getSceneData();
    const hasCalendar = Number(scene.startMonth) >= 0;
    // Free-form month and the manual day limit only apply without a calendar.
    $('#wf_scene_freeform_month').toggle(!hasCalendar);
    $('#wf_scene_manual_limit').toggle(!hasCalendar && !scene.openEnded);
    // An open-ended story has no horizon, so the end-date pickers are moot.
    $('#wf_scene_calendar_end').toggle(hasCalendar && !scene.openEnded);
}

function renderScene() {
    const scene = getSceneData();
    $('#wf_scene_location').val(scene.location);
    $('#wf_scene_time').val(scene.time);
    renderSceneTimeChips();
    $('#wf_scene_month').val(scene.month);
    renderSceneMonthChips();
    $('#wf_scene_day').val(scene.day);
    $('#wf_scene_day_limit').val(scene.dayLimit);
    $('#wf_scene_weekday').val(String(scene.weekdayStart));
    $('#wf_scene_open_ended').prop('checked', scene.openEnded);
    $('#wf_scene_start_month').val(String(scene.startMonth));
    $('#wf_scene_start_year').val(scene.startYear);
    $('#wf_scene_end_month').val(String(scene.endMonth));
    $('#wf_scene_end_year').val(scene.endYear);
    renderSceneCalendarVisibility();
    renderSceneDatePreview();
    $('#wf_scene_inject').prop('checked', scene.inject);
    $('#wf_scene_inject_position').val(String(scene.injectPosition));
    $('#wf_scene_inject_depth').val(scene.injectDepth);
    $('#wf_scene_inject_role').val(String(scene.injectRole));
    $('#wf_scene_inject_interval').val(scene.injectInterval);
    // Depth only matters for the "in chat @ depth" position.
    $('#wf_scene_inject_depth_row').toggle(scene.injectPosition === extension_prompt_types.IN_CHAT);
    renderSceneDirector();
    renderPresent();
    renderRoster();
    // Only refresh the Dice pane if its tables are already loaded — opening the
    // window on another tab shouldn't force a world-info read.
    if (diceLoaded) renderDicePane();
}

function switchSceneTab(tab) {
    $('.wf_scene_tab').removeClass('wf_scene_tab_active');
    $(`.wf_scene_tab[data-tab="${tab}"]`).addClass('wf_scene_tab_active');
    $('.wf_scene_pane').removeClass('wf_scene_pane_active');
    $(`#wf_scene_pane_${tab}`).addClass('wf_scene_pane_active');
    // Lazily read the lorebooks the first time the roster tab is opened.
    if (tab === 'roster' && !rosterLoaded && !rosterLoading) loadRoster();
    // Lazily read the world's dice tables the first time the Dice tab is opened.
    if (tab === 'dice') {
        if (!diceLoaded && !diceLoading) void loadDiceTables();
        else { renderDicePane(); seedDiceDepthInput(); }
    }
}

function openSceneWindow() {
    if (!$sceneWindow) return;
    $sceneWindow.removeClass('wf_scene_hidden');
    sceneOpen = true;
    setSceneStatus('');
    renderScene();
}

function closeSceneWindow() {
    if (!$sceneWindow) return;
    $sceneWindow.addClass('wf_scene_hidden');
    sceneOpen = false;
}

function toggleSceneWindow() {
    sceneOpen ? closeSceneWindow() : openSceneWindow();
}

async function onSceneRefresh() {
    setSceneStatus('Scanning recent messages…');
    $('#wf_scene_refresh').addClass('wf_scene_busy');
    try {
        const { present, removed } = await refreshSceneFromChat();
        // Keep the auto-scan cadence in step so it doesn't immediately re-fire.
        lastAutoScanMsgCount = aiMessageCount(getSceneData().scannedTo);
        renderScene();
        updateSceneExtensionPrompt();
        setSceneStatus(`Updated from chat — ${present} in scene${removed ? `, ${removed} left` : ''}.`);
    } catch (error) {
        warn('scene refresh failed', error);
        setSceneStatus(error?.message || String(error), true);
        scanErrorShown = true;
    } finally {
        $('#wf_scene_refresh').removeClass('wf_scene_busy');
    }
}

function initSceneTrackerUI() {
    try {
        injectSceneStyles();
    } catch (e) {
        warn('scene style injection failed (non-fatal)', e);
    }

    try {
        $(document.body).append(SCENE_WINDOW_HTML);
        const $menu = $('#extensionsMenu');
        if ($menu.length) $menu.append(SCENE_BUTTON_HTML);
        else $(document.body).append(SCENE_BUTTON_HTML);

        $sceneWindow = $('#wf_scene_window');
        $sceneStatus = $('#wf_scene_status');
        if ($sceneWindow.length === 0) {
            warn('Scene Tracker window not found after append (sanitizer may have stripped it)');
            return;
        }

        $('#wf_scene_menu_button').on('click', toggleSceneWindow);
        $('#wf_scene_close').on('click', closeSceneWindow);
        $('#wf_scene_refresh').on('click', onSceneRefresh);
        $('.wf_scene_tab').on('click', function () { switchSceneTab($(this).data('tab')); });

        $('#wf_scene_location').on('input', function () {
            getSceneData().location = $(this).val();
            saveSceneData();
        });
        $('#wf_scene_time').on('input', function () {
            const scene = getSceneData();
            scene.time = String($(this).val());
            scene.timeDay = scene.day;
            renderSceneTimeChips();
            saveSceneData();
        });
        $('#wf_scene_time_presets').on('click', '.wf_scene_time_chip', function () {
            const value = String($(this).data('time') || '');
            const scene = getSceneData();
            scene.time = value;
            scene.timeDay = scene.day;
            $('#wf_scene_time').val(value);
            renderSceneTimeChips();
            saveSceneData();
            updateSceneExtensionPrompt();
        });
        $('#wf_scene_month').on('input', function () {
            getSceneData().month = $(this).val();
            renderSceneMonthChips();
            saveSceneData();
        });
        $('#wf_scene_month_presets').on('click', '.wf_scene_month_chip', function () {
            const value = String($(this).data('month') || '');
            getSceneData().month = value;
            $('#wf_scene_month').val(value);
            renderSceneMonthChips();
            saveSceneData();
            updateSceneExtensionPrompt();
        });
        $('#wf_scene_day').on('input', function () {
            getSceneData().day = Math.max(0, Math.round(Number($(this).val()) || 0));
            renderSceneDatePreview();
            saveSceneData();
        });
        $('#wf_scene_day_limit').on('input', function () {
            getSceneData().dayLimit = Math.max(0, Math.min(100000, Math.round(Number($(this).val()) || 0)));
            renderSceneDatePreview();
            saveSceneData();
        });
        $('#wf_scene_weekday').on('change', function () {
            let v = Math.round(Number($(this).val()));
            if (!Number.isFinite(v) || v < 0 || v > 6) v = -1;
            getSceneData().weekdayStart = v;
            renderSceneDatePreview();
            saveSceneData();
            updateSceneExtensionPrompt();
        });
        $('#wf_scene_open_ended').on('change', function () {
            getSceneData().openEnded = $(this).prop('checked');
            renderSceneCalendarVisibility();
            renderSceneDatePreview();
            saveSceneData();
            updateSceneExtensionPrompt();
        });
        const onCalendarMonthChange = (key) => function () {
            let v = Math.round(Number($(this).val()));
            if (!Number.isFinite(v) || v < 0 || v > 11) v = -1;
            getSceneData()[key] = v;
            renderSceneCalendarVisibility();
            renderSceneDatePreview();
            saveSceneData();
            updateSceneExtensionPrompt();
        };
        const onCalendarYearChange = (key) => function () {
            getSceneData()[key] = Math.round(Number($(this).val()) || 0);
            renderSceneDatePreview();
            saveSceneData();
            updateSceneExtensionPrompt();
        };
        $('#wf_scene_start_month').on('change', onCalendarMonthChange('startMonth'));
        $('#wf_scene_end_month').on('change', onCalendarMonthChange('endMonth'));
        $('#wf_scene_start_year').on('input', onCalendarYearChange('startYear'));
        $('#wf_scene_end_year').on('input', onCalendarYearChange('endYear'));
        const stepDay = (delta) => {
            const scene = getSceneData();
            scene.day = Math.max(0, scene.day + delta);
            $('#wf_scene_day').val(scene.day);
            renderSceneDatePreview();
            saveSceneData();
            updateSceneExtensionPrompt();
        };
        $('#wf_scene_day_dec').on('click', () => stepDay(-1));
        $('#wf_scene_day_inc').on('click', () => stepDay(1));
        $('#wf_scene_inject').on('change', function () {
            getSceneData().inject = $(this).prop('checked');
            saveSceneData();
            updateSceneExtensionPrompt();
        });
        $('#wf_scene_director').on('change', function () {
            getSceneData().director = String($(this).val() || '');
            saveSceneData();
            updateSceneExtensionPrompt();
        });

        // Author's-Note-style placement controls.
        $('#wf_scene_inject_cfg_toggle').on('click', function () {
            const $cfg = $(this).closest('.wf_scene_inject_cfg');
            const $body = $cfg.find('.wf_scene_inject_cfg_body');
            const show = $body.is(':hidden');
            $body.toggle(show);
            $cfg.toggleClass('open', show);
        });
        $('#wf_scene_inject_position').on('change', function () {
            const scene = getSceneData();
            scene.injectPosition = Number($(this).val());
            $('#wf_scene_inject_depth_row').toggle(scene.injectPosition === extension_prompt_types.IN_CHAT);
            saveSceneData();
            updateSceneExtensionPrompt();
        });
        $('#wf_scene_inject_depth').on('input', function () {
            getSceneData().injectDepth = Math.max(0, Math.min(100, Number($(this).val()) || 0));
            saveSceneData();
            updateSceneExtensionPrompt();
        });
        $('#wf_scene_inject_role').on('change', function () {
            getSceneData().injectRole = Number($(this).val());
            saveSceneData();
            updateSceneExtensionPrompt();
        });
        $('#wf_scene_inject_interval').on('input', function () {
            getSceneData().injectInterval = Math.max(0, Math.min(50, Number($(this).val()) || 0));
            saveSceneData();
            updateSceneExtensionPrompt();
        });

        const addPresent = () => {
            const $input = $('#wf_scene_present_name');
            const name = String($input.val() || '').trim();
            if (!name) return;
            const scene = getSceneData();
            if (!scene.present.some(p => p.name.toLowerCase() === name.toLowerCase())) {
                scene.present.push({ name, role: 'npc' });
                saveSceneData();
                renderPresent();
            }
            $input.val('');
        };
        $('#wf_scene_present_add').on('click', addPresent);
        $('#wf_scene_present_name').on('keydown', (e) => { if (e.key === 'Enter') addPresent(); });

        $('#wf_temp_save').on('click', onTempNpcSave);
        $('#wf_temp_suggest').on('click', onTempNpcSuggest);
        $('#wf_temp_cancel').on('click', () => fillTempNpcForm());
        $('#wf_temp_import_run').on('click', onTempNpcImport);

        $('#wf_scene_roster_reload').on('click', () => { rosterLoaded = false; loadRoster(); });
        $('#wf_scene_roster_book').on('change', renderRoster);
        $('#wf_scene_roster_search').on('input', renderRoster);
        $('#wf_scene_roster_names_only').on('change', renderRoster);

        // Dice oracle tab.
        $('#wf_dice_procedure').on('change', function () { diceSelectedProcedureId = String($(this).val() || ''); seedDiceTurnsInput(); });
        $('#wf_dice_reload').on('click', () => { diceLoaded = false; loadDiceTables(); });
        $('#wf_dice_depth').on('change', function () {
            const s = getSettings();
            s.diceInjectDepth = Math.max(0, Math.min(20, Math.round(Number($(this).val()) || 0)));
            getContext().saveSettingsDebounced();
            seedDiceDepthInput();            // reflect clamping back into the field
            updateDiceExtensionPrompt();     // move any armed injection to the new depth now
        });
        $('#wf_dice_roll').on('click', onDiceRoll);
        $('#wf_dice_clear').on('click', () => {
            clearDiceEntries();
            setSceneStatus('Dice oracle cleared.');
        });

        // Re-render when the chat changes so the panel reflects the new chat's
        // record, and invalidate the roster so it re-reads the new lorebook set.
        eventSource.on(event_types.CHAT_CHANGED, () => {
            rosterLoaded = false;
            rosterEntries = [];
            // A new chat may bind a different world (different [[DICE_TABLES]]);
            // invalidate so the Dice tab re-reads on next open.
            diceLoaded = false;
            diceTables = null;
            diceRosterLoaded = false;
            diceRoster = [];
            diceSelectedCast.clear();
            diceMergeSelection.clear();
            fillTempNpcForm();
            if (sceneOpen) {
                renderScene();
                if ($('.wf_scene_tab[data-tab="roster"]').hasClass('wf_scene_tab_active')) loadRoster();
                if ($('.wf_scene_tab[data-tab="dice"]').hasClass('wf_scene_tab_active')) loadDiceTables();
            }
        });

        const s = getSettings();
        $('#wf_scene_menu_button').toggle(!!s.sceneTrackerEnabled);
    } catch (e) {
        warn('Scene Tracker UI wiring failed', e);
        return;
    }

    try {
        const ctx = getContext();
        if (ctx?.SlashCommandParser && ctx?.SlashCommand) {
            const { SlashCommandParser, SlashCommand, SlashCommandNamedArgument, ARGUMENT_TYPE } = ctx;
            const argument = (name, description, more = {}) => SlashCommandNamedArgument.fromProps({ name, description, typeList: [ARGUMENT_TYPE.STRING], ...more });
            SlashCommandParser.addCommandObject(SlashCommand.fromProps({
                name: 'temp-npc',
                callback: onTempNpcCommand,
                returns: 'the name of the NPC, or nothing when it was not saved',
                namedArgumentList: [
                    argument('name', 'their name', { isRequired: true }),
                    argument('age', 'their age, e.g. "54" or "late forties"'),
                    argument('role', 'what they are, e.g. "building inspector"'),
                    argument('personality', 'how they are'),
                    argument('voice', 'how they talk'),
                    argument('ideas', 'what they want or may do'),
                    argument('aliases', 'other names, separated by commas'),
                    argument('cast', 'whether they are part of the cast: their profile is then also used when they are mentioned outside the scene', { typeList: [ARGUMENT_TYPE.BOOLEAN] }),
                    argument('scene', 'whether to put them in the scene; by default only when they are new', { typeList: [ARGUMENT_TYPE.BOOLEAN] }),
                ],
                helpString: 'Adds a temporary NPC to this chat, or changes the given fields of a saved one. Example: <pre><code>/temp-npc name="Marta Kowalski" role="building inspector" personality="blunt, superstitious" ideas="wants to see the boiler"</code></pre>',
            }));
            SlashCommandParser.addCommandObject(SlashCommand.fromProps({
                name: 'scene',
                callback: () => { toggleSceneWindow(); return ''; },
                helpString: 'Toggles the World Forge Scene Tracker pane.',
            }));
        }
    } catch (e) {
        warn('scene slash command registration failed (non-fatal)', e);
    }
}

export function init() {
    getSettings();
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, onChatCompletionPromptReady);
    eventSource.on(event_types.SD_REFERENCES_REQUESTED, onReferencesRequested);
    eventSource.on(event_types.CHAT_DELETED, onChatDeleted);
    eventSource.on(event_types.GROUP_CHAT_DELETED, onChatDeleted);
    eventSource.on(event_types.CHAT_CHANGED, migrateOwnedBookToConstant);
    // Scene Tracker injection (Author's-Note-style placement under our own key):
    // recompute before each generation, and clear/refresh when the chat changes.
    eventSource.on(event_types.GENERATION_AFTER_COMMANDS, updateSceneExtensionPrompt);
    eventSource.on(event_types.CHAT_CHANGED, updateSceneExtensionPrompt);
    eventSource.on(event_types.CHAT_CHANGED, () => updateMentionedExtensionPrompt());
    // Dice oracle (manual, N-reply lifecycle — see contracts/DICE_ORACLE.md):
    // keep the injection current before each gen, mark facts spent once a reply
    // lands, and count down one armed reply on each user message until the whole
    // duration is spent. Refresh on chat change so a stale armed roll from
    // another chat never leaks in.
    eventSource.on(event_types.GENERATION_AFTER_COMMANDS, updateDiceExtensionPrompt);
    eventSource.on(event_types.GENERATION_ENDED, onDiceGenerationEnded);
    eventSource.on(event_types.MESSAGE_SENT, onDiceMessageSent);
    eventSource.on(event_types.CHAT_CHANGED, updateDiceExtensionPrompt);
    // Seed the Scene Tracker's calendar from the world's [[WORLD_CALENDAR]] block
    // on a fresh chat (no-op when absent or when the user has set dates already).
    eventSource.on(event_types.CHAT_CHANGED, maybeSeedCalendarFromWorld);
    // Same for the world's [[BODY_CYCLES]] block (no-op when absent, or when this
    // chat already has cycle definitions).
    eventSource.on(event_types.CHAT_CHANGED, maybeSeedBodyCyclesFromWorld);
    // Periodic presence re-scan, paced by AI messages (see maybeAutoScan). Reset
    // the per-chat cadence baseline whenever the chat changes.
    eventSource.on(event_types.MESSAGE_RECEIVED, maybeAutoScan);
    eventSource.on(event_types.CHAT_CHANGED, onScannedChatChanged);
    eventSource.on(event_types.MESSAGE_DELETED, onScannedMessagesDeleted);
    eventSource.on(event_types.MESSAGE_SWIPED, onScannedMessageSwiped);
    // Defer DOM wiring until the document is ready so #extensionsMenu exists.
    const initUI = () => { initKeyMomentsUI(); initSceneTrackerUI(); };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initUI, { once: true });
    } else {
        initUI();
    }
    console.log('[world-forge] runtime extension loaded');
}
