/**
 * Keeps a model's reasoning out of NPC memory. SillyTavern moves reasoning out
 * of the reply when the provider sends it separately; some providers leave it in
 * the text, tagged or bare. Pure (no SillyTavern imports) so it stays
 * unit-testable.
 */

import { stripTags } from './turntag.js';

/**
 * Remove tagged reasoning: whole blocks, a block that was cut off before its
 * closing tag, and one whose opening tag the provider swallowed.
 * @param {string} text
 * @returns {string}
 */
export function stripReasoning(text) {
    return String(text ?? '')
        .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
        .replace(/^[\s\S]*<\/think(?:ing)?>/i, '')
        .replace(/<think(?:ing)?>[\s\S]*$/i, '')
        .trim();
}

/** Text only our own turn-tag instruction contains; quoting it is planning. */
const PROMPT_ECHO_RE = /valid npc ids\b|"actors" = the npc ids/i;

/** Signs of planning a reply. Each can occur in a story, so one is not enough. */
const PLANNING_RES = [
    /\blet me (?:draft|write|craft|compose|plan|outline)\b/i,
    /\bsystem (?:note|prompt|message|instructions?)\b/i,
    /\bthe user(?:'s|’s)? (?:message|input|turn|wants|asks|is asking|says|said|wrote)\b/i,
    /\b(?:I|we) (?:need to|should|must|have to|will|'ll) (?:write|respond|reply|continue the (?:scene|story)|end (?:my|the|with))\b/i,
    /\b(?:npcmem|withUser)\b/,
    /\b(?:roleplay|role-play|stay in character|word count|lorebook|style contract)\b/i,
];

/**
 * True when a reply is the model planning its answer instead of the answer.
 * @param {string} text  Reply without turn tags.
 * @param {string} [reasoning]  Reasoning the provider sent separately. The same
 *   text in both places is a further sign, but no proof: a provider may also
 *   copy a story that the model wrote in the wrong place.
 * @returns {boolean}
 */
export function looksLikeReasoning(text, reasoning = '') {
    const s = String(text ?? '');
    if (PROMPT_ECHO_RE.test(s)) return true;
    const signs = PLANNING_RES.filter(re => re.test(s)).length;
    return signs >= 2 || (signs === 1 && squash(s) === squash(stripTags(String(reasoning ?? ''))));
}

const squash = text => text.replace(/\s+/g, ' ').trim();

/**
 * True when a chat message is a generated reply that is only leaked planning.
 * Greetings and imported or hand-written messages never are: nothing generated them.
 * Hidden replies count, as chat compression hides messages that are still read.
 * @param {object} message  Chat message.
 * @param {string} [mes]  Its text, when `message.mes` was changed for the prompt.
 * @returns {boolean}
 */
export function isLeakedReply(message, mes = message?.mes) {
    if (!message?.extra?.api || message.is_user || message.extra.tool_invocations) return false;
    return looksLikeReasoning(stripTags(stripReasoning(mes)), message.extra.reasoning);
}

/**
 * True when a generated reply has nothing to show: no text besides reasoning
 * and turn tags, no media, and no tool call it made way for.
 * @param {object} message  Chat message.
 * @returns {boolean}
 */
export function isEmptyReply(message) {
    if (!message?.extra?.api || message.is_user || message.is_system) return false;
    const { media, swipe_tool_calls } = message.extra;
    return !media?.length && !swipe_tool_calls?.length && !stripTags(stripReasoning(message.mes)).trim();
}

/**
 * Take leaked planning out of the messages of a prompt, so the model does not
 * read it as story. The chat itself keeps it.
 * @param {object[]} messages  Prompt copies of chat messages. Mutated in place.
 * @param {string} [type]  Generation type. A continued message has to stay.
 * @returns {number} how many were removed.
 */
export function dropLeakedReplies(messages, type) {
    let removed = 0;
    for (let i = messages.length - (type === 'continue' ? 2 : 1); i >= 0; i--) {
        if (!isLeakedReply(messages[i], messages[i].original_mes)) continue;
        messages.splice(i, 1);
        removed++;
    }
    return removed;
}
