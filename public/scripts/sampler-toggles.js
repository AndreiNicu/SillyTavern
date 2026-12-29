/**
 * Chat Completion samplers that can be left out of the request.
 * The names are the same in presets and in requests.
 * @type {Record<string, string[]>}
 */
export const CHAT_COMPLETION_SAMPLERS = Object.fromEntries([
    'temperature', 'frequency_penalty', 'presence_penalty', 'top_k', 'top_p', 'repetition_penalty', 'min_p', 'top_a',
].map(name => [name, [name]]));

/**
 * Text Completion samplers that can be left out of the request: setting name -> every request field that carries it.
 * Backends know the same sampler under different names, so a request holds several of them.
 * @type {Record<string, string[]>}
 */
export const TEXT_COMPLETION_SAMPLERS = {
    temp: ['temperature'],
    top_k: ['top_k'],
    top_p: ['top_p'],
    typical_p: ['typical_p', 'typical'],
    min_p: ['min_p'],
    top_a: ['top_a'],
    tfs: ['tfs'],
    epsilon_cutoff: ['epsilon_cutoff'],
    nsigma: ['nsigma', 'top_n_sigma'],
    min_keep: ['min_keep'],
    eta_cutoff: ['eta_cutoff'],
    rep_pen: ['rep_pen', 'repetition_penalty', 'repeat_penalty'],
    rep_pen_range: ['rep_pen_range', 'repetition_penalty_range', 'repeat_last_n'],
    rep_pen_slope: ['rep_pen_slope'],
    rep_pen_decay: ['repetition_decay'],
    encoder_rep_pen: ['encoder_repetition_penalty'],
    freq_pen: ['frequency_penalty'],
    presence_pen: ['presence_penalty'],
    no_repeat_ngram_size: ['no_repeat_ngram_size'],
    skew: ['skew'],
    min_length: ['min_length', 'min_tokens', 'minimum_message_content_tokens'],
    adaptive_target: ['adaptive_target'],
    adaptive_decay: ['adaptive_decay'],
    smoothing_factor: ['smoothing_factor'],
    smoothing_curve: ['smoothing_curve'],
    xtc_threshold: ['xtc_threshold'],
    xtc_probability: ['xtc_probability'],
    dry_multiplier: ['dry_multiplier'],
    dry_base: ['dry_base'],
    dry_allowed_length: ['dry_allowed_length'],
    dry_penalty_last_n: ['dry_penalty_last_n'],
    mirostat_mode: ['mirostat_mode', 'mirostat'],
    mirostat_tau: ['mirostat_tau'],
    mirostat_eta: ['mirostat_eta'],
    num_beams: ['num_beams'],
    length_penalty: ['length_penalty'],
    penalty_alpha: ['penalty_alpha'],
    guidance_scale: ['guidance_scale'],
};

/**
 * Reads a saved list of disabled samplers. Names that are not samplers are dropped,
 * so a preset cannot remove a field the request needs.
 * @param {unknown} value Saved value
 * @param {Record<string, string[]>} samplers Samplers of the API
 * @returns {string[]} A new array of known names
 */
export function normalizeDisabledSamplers(value, samplers) {
    return Array.isArray(value) ? Object.keys(samplers).filter(name => value.includes(name)) : [];
}

/**
 * Gets the disabled samplers for a request built from a preset on top of the current settings.
 * A preset with sampler values but no list predates the list, and has everything enabled.
 * @param {object} preset Preset body
 * @param {unknown} current Disabled samplers in the current settings
 * @param {Record<string, string[]>} samplers Samplers of the API
 * @returns {string[]} Disabled samplers
 */
export function getPresetDisabledSamplers(preset, current, samplers) {
    const ownsSamplers = Object.keys(samplers).some(name => preset[name] !== undefined);
    return normalizeDisabledSamplers(preset.disabled_samplers ?? (ownsSamplers ? [] : current), samplers);
}

/**
 * Removes the disabled samplers from a request.
 * @param {object} payload Request body, changed in place
 * @param {unknown} disabled Names of disabled samplers
 * @param {Record<string, string[]>} samplers Samplers of the API
 */
export function removeDisabledSamplers(payload, disabled, samplers) {
    for (const name of normalizeDisabledSamplers(disabled, samplers)) {
        for (const field of samplers[name]) {
            delete payload[field];
        }
    }
}

/**
 * Adds an on/off toggle to the title of each sampler.
 * @param {Record<string, {input: HTMLElement, title: HTMLElement, block: HTMLElement}>} controls Elements per sampler name
 * @param {object} options Options
 * @param {string} options.tooltip Tooltip of a toggle
 * @param {(name: string) => void} options.onToggle Called with the sampler name when its toggle is clicked
 * @returns {(disabled: string[]) => void} Function that shows which samplers are disabled
 */
export function createSamplerToggles(controls, { tooltip, onToggle }) {
    const toggles = Object.entries(controls).map(([name, { input, title, block }]) => {
        const toggle = document.createElement('div');
        toggle.className = 'sampler_toggle interactable fa-solid fa-toggle-on';
        toggle.title = tooltip;
        toggle.dataset.sampler = name;
        toggle.setAttribute('role', 'switch');
        toggle.addEventListener('click', () => onToggle(name));

        // Translation replaces the text of the title element, so the toggle cannot go inside it
        const row = document.createElement('div');
        row.className = 'sampler_toggle_title';
        title.replaceWith(row);
        row.append(toggle, title);
        return { name, toggle, block, inputs: [input, ...block.querySelectorAll(`[data-for="${input.id}"]`)] };
    });

    return (disabled) => {
        for (const { name, toggle, block, inputs } of toggles) {
            const enabled = !disabled.includes(name);
            toggle.classList.toggle('fa-toggle-on', enabled);
            toggle.classList.toggle('fa-toggle-off', !enabled);
            toggle.setAttribute('aria-checked', String(enabled));
            block.classList.toggle('sampler_disabled', !enabled);
            inputs.forEach(element => element.toggleAttribute('disabled', !enabled));
        }
    };
}
