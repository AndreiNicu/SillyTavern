import { NANOGPT_HOST } from './nanogpt-host.js';

/**
 * NanoGPT's Image API takes reference images, and its catalog says how many each model
 * accepts. The model list SillyTavern shows is the older one, whose ids can differ.
 * Docs: https://docs.nano-gpt.com/api-reference/image-generation
 */
export const NANOGPT_IMAGE_API = `${NANOGPT_HOST}/api/v1/images`;

const NAMED_SHAPES = {
    square: [1, 1],
    square_hd: [1, 1],
    portrait_4_3: [3, 4],
    landscape_4_3: [4, 3],
    portrait_16_9: [9, 16],
    landscape_16_9: [16, 9],
};

/**
 * Finds a model of the older list in the Image API catalog.
 * @param {{model: string, name?: string}} model Entry of the older list
 * @param {any[]} catalog
 * @returns {any|undefined}
 */
export function findCatalogModel(model, catalog) {
    const id = String(model?.model ?? '');
    const exact = catalog.find(x => x?.id === id);
    if (exact) return exact;
    // "wavespeed-ai/flux-pulid" is just "flux-pulid" in the catalog
    const bare = id.slice(id.indexOf('/') + 1);
    const byId = catalog.find(x => x?.id === bare);
    if (byId) return byId;
    const sameName = model?.name ? catalog.filter(x => x?.name === model.name) : [];
    return sameName.length === 1 ? sameName[0] : undefined;
}

/** The catalog gives most options as a list, but some models have a range or nothing. */
const listOf = value => Array.isArray(value) ? value : [];

/**
 * What a catalog model accepts beside the prompt.
 * @param {any} entry
 * @returns {{max: number, maxPrompt: number}} `max` 0: no reference images; `maxPrompt` 0: no known limit
 */
export function getReferenceSupport(entry) {
    // Upscalers, background removers and the like take an image but no prompt.
    const inputs = listOf(entry?.architecture?.input_modalities);
    if (inputs.length && !inputs.includes('text')) return { max: 0, maxPrompt: 0 };
    const limit = Number(entry?.supported_parameters?.max_input_images);
    // Some image-to-image models (Flux Kontext) don't list a limit; one is always safe.
    const max = limit > 0 ? limit : (entry?.capabilities?.image_to_image ? 1 : 0);
    return { max, maxPrompt: Number(entry?.supported_parameters?.max_prompt_characters) || 0 };
}

/** How far apart two shapes are; 0 = same aspect ratio. */
const shapeDistance = (w1, h1, w2, h2) => Math.abs(Math.log((w1 / h1) / (w2 / h2)));

/** The item with the lowest score, or undefined. */
function best(items, score) {
    return items.reduce((a, b) => (a === undefined || score(b) < score(a) ? b : a), undefined);
}

/**
 * Translates a size in pixels to what a model offers: pixel sizes ("1024x1536"), shapes
 * ("16:9", "portrait_4_3") or tiers ("2k") that may come with a separate aspect ratio.
 * @param {any} entry Catalog model
 * @param {number} width
 * @param {number} height
 * @returns {{resolution?: string, aspect_ratio?: string}} Empty: leave it to the model
 */
export function pickImageSize(entry, width, height) {
    if (!(width > 0 && height > 0)) return {};
    const sizes = [];
    const shapes = [];
    const tiers = [];
    for (const value of listOf(entry?.supported_parameters?.resolutions)) {
        const text = String(value);
        const pixels = text.match(/^(\d{3,})[x*](\d{3,})$/);
        const ratio = text.match(/^([\d.]+):([\d.]+)$/);
        const tier = text.match(/^([\d.]+)k$/i);
        if (pixels) sizes.push({ value: text, w: Number(pixels[1]), h: Number(pixels[2]) });
        else if (ratio) shapes.push({ value: text, w: Number(ratio[1]), h: Number(ratio[2]) });
        else if (NAMED_SHAPES[text]) shapes.push({ value: text, w: NAMED_SHAPES[text][0], h: NAMED_SHAPES[text][1] });
        else if (tier) tiers.push({ value: text, side: Number(tier[1]) * 1024 });
    }

    const result = {};
    const byShape = x => shapeDistance(x.w, x.h, width, height);
    const side = Math.sqrt(width * height);
    const resolution = best(sizes, x => 2 * byShape(x) + Math.abs(Math.log(Math.sqrt(x.w * x.h) / side)))
        ?? best(shapes, byShape)
        ?? best(tiers, x => Math.abs(Math.log(x.side / side)));
    if (resolution) result.resolution = resolution.value;

    const ratios = listOf(entry?.supported_parameters?.aspect_ratio)
        .map(value => ({ value: String(value), parts: String(value).split(':').map(Number) }))
        .filter(x => x.parts.length === 2 && x.parts.every(n => n > 0))
        .map(x => ({ value: x.value, w: x.parts[0], h: x.parts[1] }));
    const ratio = best(ratios, byShape);
    if (ratio) result.aspect_ratio = ratio.value;
    return result;
}

/**
 * File format of a base64 image, from its first bytes.
 * @param {string} base64
 * @returns {string}
 */
export function getImageFormat(base64) {
    const head = Buffer.from(String(base64).slice(0, 24), 'base64');
    if (head.subarray(1, 4).toString('latin1') === 'PNG') return 'png';
    if (head.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
    return 'jpg';
}
