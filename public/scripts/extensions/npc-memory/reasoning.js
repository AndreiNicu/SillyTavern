/**
 * Keeps a model's reasoning out of NPC memory. SillyTavern moves reasoning out
 * of the reply when the provider sends it separately; some providers leave it in
 * the text, tagged or bare. Pure (no SillyTavern imports) so it stays
 * unit-testable.
 */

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
 * @returns {boolean}
 */
export function looksLikeReasoning(text) {
    const s = String(text ?? '');
    return PROMPT_ECHO_RE.test(s) || PLANNING_RES.filter(re => re.test(s)).length >= 2;
}
