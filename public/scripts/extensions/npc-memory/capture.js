/**
 * Event capture for the NPC Memory consumer (contract §6, §7.3), in two steps:
 *
 * 1. `captureFromMessage`, when a reply arrives: parse the turn tag (or
 *    synthesize an `inferred` one), keep the result on the message, and strip
 *    the tag so it never re-enters the model context.
 * 2. `commitCaptured`, once the story has moved past the reply: record an event
 *    per actor into the store. Until then the user may still swipe it away.
 *
 * The result sits in `message.extra`, which SillyTavern keeps per swipe, so the
 * swipe the user continues from brings its own.
 */

import { parseTag, inferTag, resolveActors, stripTags, hasTag } from './turntag.js';
import { stripReasoning, looksLikeReasoning } from './reasoning.js';
import { recordEvent, isErrorNotice, isCommitted, markCommitted, dropInactive } from './store.js';
import { dlog } from './debug.js';

const LOG = '[npc-memory]';
/** How many trailing messages a commit looks at; older ones were settled long ago. */
const COMMIT_WINDOW = 20;

const newKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** The reply as memory stores it: no reasoning, no turn tag. */
const cleanProse = message => stripTags(stripReasoning(String(message.mes ?? '')));

/**
 * Why a reply must not become a memory, or '' when it is fine.
 * @param {string} prose  Reply without reasoning blocks and turn tags.
 * @param {string} [reasoning]  Reasoning the provider sent separately.
 * @returns {string}
 */
function unusableReason(prose, reasoning) {
    if (!prose) return 'it is empty';
    if (isErrorNotice(prose)) return 'it is a provider error notice';
    if (looksLikeReasoning(prose, reasoning)) return 'it looks like leaked model reasoning';
    return '';
}

/**
 * Read a single chat message by index and keep the result on it for
 * `commitCaptured`. Nothing reaches the store yet.
 *
 * @param {number} messageId
 * @param {import('./manifest-reader.js').NpcMemoryIndex} index
 * @param {object} settings
 * @param {object} ctx           getContext() result.
 * @param {boolean} [force]      Re-capture even if already captured (rescan).
 * @param {Set<string>|null} [presentIds]  Authoritative in-scene NPC ids for this
 *   message, when known (e.g. current World-Forge Scene Tracker roster). Scopes
 *   prose-mention actor inference only — a model-emitted tag's `actors` remain
 *   authoritative per contract §7.3 regardless.
 * @returns {{actors: string[], withUser: boolean, scene: string|null, source: string}|null}
 */
export function captureFromMessage(messageId, index, settings, ctx, force = false, presentIds = null) {
    const chat = ctx?.chat;
    const message = chat?.[messageId];
    if (!message || message.is_user || message.is_system) return null;

    // Guard against re-capturing the same swipe (CHARACTER_MESSAGE_RENDERED can
    // fire on re-render/scroll), unless continuing it brought a new tag. A new
    // swipe has a different id and re-captures. `force` (rescan) bypasses the guard.
    message.extra = message.extra || {};
    const swipeKey = typeof message.swipe_id === 'number' ? message.swipe_id : 0;
    const sameSwipe = message.extra.npcmem_cap === swipeKey;
    if (!force && sameSwipe && !hasTag(String(message.mes ?? ''))) return null;
    message.extra.npcmem_cap = swipeKey;

    const text = String(message.mes ?? '');
    const reply = stripReasoning(text);
    const prose = stripTags(reply); // memory stores clean prose, never the tag

    const problem = unusableReason(prose, message.extra.reasoning);
    if (problem) {
        console.warn(`${LOG} message ${messageId} not stored in memory: ${problem}.`);
        // Continuing the message may still turn it into a real reply.
        forgetCapture(message);
        stripStoredTags(message, text, settings, ctx);
        return null;
    }

    // Tag (authoritative) or inferred fallback (contract §7.3 step 4).
    const personaAliases = [
        ...(index.personas?.user?.aliases ?? []),
        index.personas?.user?.name,
        ctx?.name1,
    ].filter(Boolean);

    const source = { name: message.name, mes: reply };
    let tag = parseTag(reply);
    if (!tag) {
        tag = inferTag(source, index, personaAliases, presentIds);
    } else if (tag.withUser === undefined) {
        // Model omitted withUser: fall back to alias inference for that field.
        tag.withUser = inferTag(source, index, personaAliases, presentIds).withUser;
    }

    // The tag's own answer stands, even when it is "nobody" or only unknown ids:
    // guessing from the prose instead would credit NPCs who are merely mentioned.
    let actors;
    if (tag.hasActors) {
        const resolved = resolveActors(tag.actors, index);
        actors = resolved.ids;
        if (resolved.unknown.length) {
            console.warn(`${LOG} turn tag names NPC(s) not in the manifest; ignored: ${resolved.unknown.join(', ')}`);
        }
    } else {
        actors = inferTag(source, index, personaAliases, presentIds).actors;
    }
    if (actors.length === 0) {
        dlog('capture: no resolvable actor for message', messageId);
    }

    message.extra.npcmem = {
        key: (sameSwipe && message.extra.npcmem?.key) || newKey(),
        actors, withUser: !!tag.withUser, scene: tag.scene, location: tag.location, source: tag.src,
    };

    stripStoredTags(message, text, settings, ctx);

    dlog('capture', { messageId, actors, withUser: !!tag.withUser, scene: tag.scene, src: tag.src });
    return { actors, withUser: !!tag.withUser, scene: tag.scene, source: tag.src };
}

/** Drop what was read from a message, before its text is replaced by a new swipe. */
export function forgetCapture(message) {
    delete message?.extra?.npcmem;
    delete message?.extra?.npcmem_cap;
}

/**
 * Record the captured replies before `end` that are not in the store yet, and
 * take back pending events of replies that were swiped away or deleted since.
 *
 * @param {object[]} chat
 * @param {import('./manifest-reader.js').NpcMemoryIndex} index
 * @param {number} end      Index of the first message the story has not moved past.
 * @param {number} [start]  First message to look at.
 * @returns {number} how many messages were recorded for at least one NPC.
 */
export function commitCaptured(chat, index, end, start = end - COMMIT_WINDOW) {
    dropInactive(new Set(chat.map(m => m?.extra?.npcmem?.key).filter(Boolean)));

    let recorded = 0;
    for (let i = Math.max(0, start); i < Math.min(end, chat.length); i++) {
        const message = chat[i];
        const captured = message?.extra?.npcmem;
        if (!captured?.key || message.is_user || isCommitted(captured.key)) continue;
        // Read now rather than at capture: the user may have edited the reply.
        const text = cleanProse(message);
        if (unusableReason(text, message.extra.reasoning)) continue;
        for (const id of captured.actors) {
            recordEvent(id, {
                key: captured.key,
                ts: Date.parse(message.send_date) || Date.now(),
                withUser: captured.withUser,
                scene: captured.scene,
                location: captured.location,
                text,
                source: captured.source,
            }, { displayName: index.byId.get(id)?.displayName });
        }
        markCommitted(captured.key);
        if (captured.actors.length) recorded++;
    }
    return recorded;
}

/**
 * Strip the tag from storage so it never enters future prompts (§7.4).
 * @param {object} message
 * @param {string} text      The message text as received.
 * @param {object} settings
 * @param {object} ctx       getContext() result.
 */
function stripStoredTags(message, text, settings, ctx) {
    if (settings.stripTags !== false && hasTag(text)) {
        const cleaned = stripTags(text);
        message.mes = cleaned;
        if (Array.isArray(message.swipes) && typeof message.swipe_id === 'number') {
            const sw = message.swipes[message.swipe_id];
            if (typeof sw === 'string') message.swipes[message.swipe_id] = stripTags(sw);
        }
        try {
            ctx.saveChat?.();
        } catch (err) {
            console.warn(`${LOG} failed to persist stripped message.`, err);
        }
    }
}
