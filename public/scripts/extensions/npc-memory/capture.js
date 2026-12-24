/**
 * Event capture for the NPC Memory consumer (contract §6, §7.3).
 *
 * On each finalized character message: parse the turn tag (or synthesize an
 * `inferred` one), record an event per actor into the store, then strip the tag
 * from the stored message so it never re-enters the model context.
 */

import { parseTag, inferTag, resolveActors, stripTags, hasTag } from './turntag.js';
import { stripReasoning, looksLikeReasoning } from './reasoning.js';
import { recordEvent, isErrorNotice } from './store.js';
import { dlog } from './debug.js';

const LOG = '[npc-memory]';

/**
 * Why a reply must not become a memory, or '' when it is fine.
 * @param {string} prose  Reply without reasoning blocks and turn tags.
 * @returns {string}
 */
function unusableReason(prose) {
    if (!prose) return 'it is empty';
    if (isErrorNotice(prose)) return 'it is a provider error notice';
    if (looksLikeReasoning(prose)) return 'it looks like leaked model reasoning';
    return '';
}

/**
 * Capture from a single chat message by index.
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
    // fire on re-render/scroll). A new swipe has a different id and re-captures.
    // `force` (rescan) bypasses the guard.
    message.extra = message.extra || {};
    const swipeKey = typeof message.swipe_id === 'number' ? message.swipe_id : 0;
    if (!force && message.extra.npcmem_cap === swipeKey) return null;
    message.extra.npcmem_cap = swipeKey;

    const text = String(message.mes ?? '');
    const reply = stripReasoning(text);
    const prose = stripTags(reply); // memory stores clean prose, never the tag

    const problem = unusableReason(prose);
    if (problem) {
        console.warn(`${LOG} message ${messageId} not stored in memory: ${problem}.`);
        // Continuing the message may still turn it into a real reply.
        delete message.extra.npcmem_cap;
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

    const ts = Date.parse(message.send_date) || Date.now();
    for (const id of actors) {
        recordEvent(id, {
            ts,
            withUser: !!tag.withUser,
            scene: tag.scene,
            location: tag.location,
            text: prose,
            source: tag.src,
        }, { displayName: index.byId.get(id)?.displayName });
    }

    stripStoredTags(message, text, settings, ctx);

    dlog('capture', { messageId, actors, withUser: !!tag.withUser, scene: tag.scene, src: tag.src });
    return { actors, withUser: !!tag.withUser, scene: tag.scene, source: tag.src };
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
