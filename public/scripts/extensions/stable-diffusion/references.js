// Reference photos for image generation: who goes into the picture, which of their
// photos are sent, and the text that tells the model who is who. Pure (no DOM, no
// SillyTavern imports), so it can be unit-tested. The photos themselves come from
// whoever answers the SD_REFERENCES_REQUESTED event (the world-forge Scene Tracker).

/**
 * @typedef {object} ReferencePerson
 * @property {string} name
 * @property {string[]} [aliases] Other names they go by
 * @property {string[]} photos Photo URLs, the main one first
 * @property {string} [clothing] What they are wearing now
 * @property {boolean} [present] Whether they are in the current scene
 */

/**
 * @typedef {object} ReferenceSet
 * @property {ReferencePerson[]} people
 * @property {string} [location]
 * @property {string} [time]
 */

/** Who a picture is about. */
export const REFERENCE_SCOPE = Object.freeze({
    /** Everyone in the current scene */
    SCENE: 'scene',
    /** The character whose card is active */
    CHARACTER: 'character',
    /** The player's persona */
    USER: 'user',
    /** Only people the prompt names */
    MENTIONED: 'mentioned',
});

/** More photos of one person add cost, not likeness. */
export const MAX_PHOTOS_PER_PERSON = 4;

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'sir', 'lady', 'lord', 'the', 'von', 'van', 'de', 'of']);
/** Words inside a name that are often written small: "Elena de la Cruz". */
const PARTICLES = new Set(['von', 'van', 'de', 'der', 'den', 'del', 'della', 'di', 'da', 'do', 'dos', 'du', 'la', 'le', 'el', 'al', 'bin', 'ibn', 'ter', 'zu', 'of', 'the', 'and']);
const clean = text => String(text ?? '').replace(/\s+/g, ' ').trim();

/** True when `name` stands in `text` as whole words. */
function hasWords(text, name, flags) {
    const pattern = clean(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
    return !!pattern && new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, `u${flags}`).test(text);
}

const capitalized = word => word.charAt(0).toUpperCase() + word.slice(1);

/** True when `text` has the name written as a name; particles inside it may be small. */
function hasName(text, name) {
    const words = clean(name).split(' ');
    const full = words.map(capitalized);
    const small = full.map((word, i) => i && PARTICLES.has(word.toLowerCase()) ? word.toLowerCase() : word);
    const spellings = [full.join(' '), small.join(' ')];
    // As stored too ("the Fox"), unless that is all lowercase and could be ordinary words.
    if (/\p{Lu}/u.test(name)) spellings.push(name);
    return spellings.some(spelling => hasWords(text, spelling, ''));
}

/**
 * Whether a prompt names a person. Someone in the scene is found by their full name,
 * their first name or a longer alias in any case; by a one-word alias or another part of
 * the name only when written as a name ("Black", not "a black table"). Someone elsewhere
 * needs their full name or an alias, written as a name.
 * @param {string} text
 * @param {ReferencePerson} person
 * @returns {boolean}
 */
export function isMentioned(text, person) {
    const prompt = String(text ?? '');
    const names = [person.name, ...(person.aliases ?? [])].map(clean).filter(Boolean);
    if (!person.present) {
        return names.some(name => hasName(prompt, name));
    }
    const isTitle = word => TITLES.has(word.toLowerCase().replace(/\.$/, ''));
    const words = clean(person.name).split(' ');
    const anyCase = [clean(person.name), ...names.filter(name => name.includes(' ')), ...(isTitle(words[0]) ? [] : [words[0]])];
    const asName = [...names, ...words.filter(word => word.length > 2 && !isTitle(word) && !PARTICLES.has(word.toLowerCase()))];
    return anyCase.some(name => hasWords(prompt, name, 'i')) || asName.some(name => hasWords(prompt, capitalized(name), ''));
}

/**
 * The people a picture should show, those the prompt names first.
 * @param {ReferencePerson[]} people
 * @param {string} scope One of REFERENCE_SCOPE
 * @param {string} prompt
 * @returns {ReferencePerson[]}
 */
export function choosePeople(people, scope, prompt) {
    const known = (people ?? []).filter(person => clean(person?.name) && person.photos?.length);
    const named = known.filter(person => isMentioned(prompt, person));
    return scope === REFERENCE_SCOPE.MENTIONED ? named : [...named, ...known.filter(person => !named.includes(person))];
}

/**
 * Share out the photos a model accepts: everyone gets one before anyone gets a second.
 * @param {ReferencePerson[]} people In order of importance
 * @param {number} max Most photos the model takes
 * @returns {ReferencePerson[]} Only the people who got a photo, with the photos they got
 */
export function allotPhotos(people, max) {
    const counts = people.map(() => 0);
    let left = Math.max(0, Math.floor(Number(max) || 0));
    for (let round = 1; round <= MAX_PHOTOS_PER_PERSON; round++) {
        for (let i = 0; i < people.length && left > 0; i++) {
            if (people[i].photos.length < round) continue;
            counts[i]++;
            left--;
        }
    }
    return people.map((person, i) => ({ ...person, photos: person.photos.slice(0, counts[i]) })).filter(person => person.photos.length);
}

/** "image 1", "images 2 and 3", "images 1, 2 and 3" */
function imageNumbers(from, count) {
    const numbers = Array.from({ length: count }, (_, i) => from + i);
    return count === 1 ? `image ${from}` : `images ${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}`;
}

/**
 * The prompt that goes out with the photos. Images are numbered in the order the
 * people and their photos are listed.
 * @param {string} prompt
 * @param {ReferenceSet} references What is really being sent
 * @param {object} [options]
 * @param {string} [options.negative] What to avoid; the endpoint has no field for it
 * @param {number} [options.maxLength] Longest prompt the model takes, 0 for no limit
 * @returns {string}
 */
export function buildReferencePrompt(prompt, { people, location, time }, { negative = '', maxLength = 0 } = {}) {
    let next = 1;
    const shown = people.map(person => {
        const first = next;
        next += person.photos.length;
        return `${imageNumbers(first, person.photos.length)} ${person.photos.length === 1 ? 'shows' : 'show'} ${clean(person.name)}`;
    });
    const wearing = people.filter(person => clean(person.clothing)).map(person => `${clean(person.name)}: ${clean(person.clothing)}`);

    const lines = [
        `Reference images: ${shown.join('; ')}.`,
        'Keep each person\'s face, hair and build as in their reference images. Draw each person only once and do not mix their features. Take pose, setting and framing from the description, not from the reference images.',
    ];
    if (wearing.length) lines.push(`Clothing now, instead of what the reference images show: ${wearing.join('; ')}.`);
    if (clean(location)) lines.push(`Place: ${clean(location)}.`);
    if (clean(time)) lines.push(`Time: ${clean(time)}.`);
    lines.push(`Description: ${clean(prompt)}`);
    if (clean(negative)) lines.push(`Avoid: ${clean(negative)}`);

    const text = lines.join('\n');
    return maxLength > 0 ? [...text].slice(0, maxLength).join('') : text;
}

/**
 * Asks the LLM that writes the image prompt to use names, so the prompt can be matched
 * to the photos. The default "last message" template asks for the opposite.
 * @param {ReferencePerson[]} people
 * @returns {string} '' when there is nobody to name
 */
export function namingInstruction(people) {
    if (!people.length) return '';
    return `\n\nException to the above: reference pictures of ${people.map(person => clean(person.name)).join(', ')} go with this description. Always refer to them by these names, never only by a pronoun or a noun.`;
}
