import { describe, expect, jest, test } from '@jest/globals';
import { REFERENCE_SCOPE, allotPhotos, buildReferencePrompt, choosePeople, isMentioned, namingInstruction } from '../public/scripts/extensions/stable-diffusion/references.js';

jest.unstable_mockModule('../src/nanogpt-host.js', () => ({ NANOGPT_HOST: 'https://nano-gpt.com' }));
const { findCatalogModel, getImageFormat, getReferenceSupport, pickImageSize } = await import('../src/nanogpt-images.js');

const anna = { name: 'Anna Larsson', aliases: ['Annie'], photos: ['a1', 'a2', 'a3'], clothing: 'red cloak', present: true };
const black = { name: 'Mr. Black', aliases: ['Black'], photos: ['b1'], present: true };
const tom = { name: 'Tom', photos: ['t1', 't2'], present: true };
const rose = { name: 'rose', photos: ['r1'], present: false };

describe('who is in the picture', () => {
    test('finds people in the scene by full name, alias or part of the name', () => {
        expect(isMentioned('anna larsson by the fire', anna)).toBe(true);
        expect(isMentioned('anna by the fire', anna)).toBe(true);
        expect(isMentioned('Annie, smiling', anna)).toBe(true);
        expect(isMentioned('Larsson reading', anna)).toBe(true);
        expect(isMentioned('Annabel reading', anna)).toBe(false);
    });

    test('does not take ordinary words for names', () => {
        expect(isMentioned('a black dress', black)).toBe(false);
        expect(isMentioned('Mr. Smith', black)).toBe(false);
        expect(isMentioned('Black lights a cigar', black)).toBe(true);
        expect(isMentioned('a rose in a vase', rose)).toBe(false);
        expect(isMentioned('Rose in a garden', rose)).toBe(true);
    });

    test('finds people elsewhere whose name has small words in it', () => {
        const away = name => ({ name, photos: ['p'], present: false });
        for (const name of ['Anna von Berg', 'Elena de la Cruz', 'Jan van der Waals', 'the Fox']) {
            expect(isMentioned(`${name} at the library`, away(name))).toBe(true);
            expect(isMentioned(`${name.toLowerCase()} at the library`, away(name))).toBe(false);
        }
        expect(isMentioned('Anna Von Berg smiles', away('Anna von Berg'))).toBe(true);
        // Photos are stored under the lowercase name
        expect(isMentioned('Elena de la Cruz smiles', away('elena de la cruz'))).toBe(true);
    });

    test('a scene shows everyone, those named first; free text only those named', () => {
        const people = [anna, black, tom, { name: 'Nobody', photos: [] }];
        expect(choosePeople(people, REFERENCE_SCOPE.SCENE, 'Tom waves').map(x => x.name)).toEqual(['Tom', 'Anna Larsson', 'Mr. Black']);
        expect(choosePeople(people, REFERENCE_SCOPE.MENTIONED, 'Tom waves').map(x => x.name)).toEqual(['Tom']);
        expect(choosePeople(people, REFERENCE_SCOPE.MENTIONED, 'a red apple')).toEqual([]);
    });
});

describe('allotPhotos', () => {
    test('gives everyone a photo before anyone gets a second', () => {
        expect(allotPhotos([anna, black, tom], 4).map(x => x.photos)).toEqual([['a1', 'a2'], ['b1'], ['t1']]);
        expect(allotPhotos([anna, black, tom], 2).map(x => x.name)).toEqual(['Anna Larsson', 'Mr. Black']);
        expect(allotPhotos([anna], 0)).toEqual([]);
    });
});

describe('buildReferencePrompt', () => {
    test('numbers the images in sending order', () => {
        const text = buildReferencePrompt('by the fire', { people: [{ ...anna, photos: ['a1', 'a2'] }, black], location: 'the inn', time: 'night' }, { negative: 'blurry' });
        expect(text).toContain('images 1 and 2 show Anna Larsson; image 3 shows Mr. Black.');
        expect(text).toContain('Anna Larsson: red cloak.');
        expect(text).toContain('Place: the inn.\nTime: night.\nDescription: by the fire\nAvoid: blurry');
    });

    test('keeps who is who when the prompt is too long', () => {
        const text = buildReferencePrompt('x'.repeat(5000), { people: [black] }, { maxLength: 1500 });
        expect(text).toHaveLength(1500);
        expect(text).toContain('image 1 shows Mr. Black');
    });

    test('asks for names only when there are people', () => {
        expect(namingInstruction([])).toBe('');
        expect(namingInstruction([anna, tom])).toContain('Anna Larsson, Tom');
    });
});

describe('NanoGPT catalog', () => {
    const catalog = [
        { id: 'flux-pulid', name: 'PuLID', supported_parameters: { max_input_images: 1 } },
        { id: 'nano-banana-3', name: 'Nano Banana 3', supported_parameters: { max_input_images: 14, max_prompt_characters: 1500 } },
        { id: 'flux-kontext', name: 'Flux Kontext', capabilities: { image_to_image: true }, supported_parameters: {} },
        { id: 'text-only', name: 'Text', capabilities: { image_to_image: false }, supported_parameters: {} },
    ];

    test('finds models whose id differs between the two lists', () => {
        expect(findCatalogModel({ model: 'nano-banana-3' }, catalog).id).toBe('nano-banana-3');
        expect(findCatalogModel({ model: 'wavespeed-ai/flux-pulid' }, catalog).id).toBe('flux-pulid');
        expect(findCatalogModel({ model: 'google/gemini-nano-banana-3', name: 'Nano Banana 3' }, catalog).id).toBe('nano-banana-3');
        expect(findCatalogModel({ model: 'unknown', name: 'Unknown' }, catalog)).toBeUndefined();
    });

    test('reads how many images a model takes', () => {
        expect(catalog.map(x => getReferenceSupport(x).max)).toEqual([1, 14, 1, 0]);
        expect(getReferenceSupport(catalog[1]).maxPrompt).toBe(1500);
        expect(getReferenceSupport(undefined)).toEqual({ max: 0, maxPrompt: 0 });
    });

    test('leaves out tools that take an image but no prompt', () => {
        const model = input_modalities => ({ architecture: { input_modalities }, capabilities: { image_to_image: true }, supported_parameters: { max_input_images: 1 } });
        expect(getReferenceSupport(model(['image'])).max).toBe(0);
        expect(getReferenceSupport(model(['text', 'image'])).max).toBe(1);
    });

    const sizes = [
        [{ resolutions: ['1k', '2k', '4k'], aspect_ratio: ['auto', '1:1', '2:3', '16:9'] }, { resolution: '1k', aspect_ratio: '2:3' }],
        [{ resolutions: ['auto', '1024*1024', '1024*1536', '1536*1024'] }, { resolution: '1024*1536' }],
        [{ resolutions: ['square_hd', 'portrait_4_3', 'landscape_4_3'] }, { resolution: 'portrait_4_3' }],
        [{ resolutions: ['1:1', '2:3', '1k', '2k'] }, { resolution: '2:3' }],
        [{ resolutions: ['auto'] }, {}],
        // meta/muse-image-2 gives a range instead of a list
        [{ resolutions: ['auto', '1:1', '2:3'], aspect_ratio: { min: '1:4', max: '4:1' } }, { resolution: '2:3' }],
        [{ resolutions: { min: '1k', max: '4k' } }, {}],
    ];

    test('fits a size in pixels to what the model offers', () => {
        for (const [supported_parameters, expected] of sizes) {
            expect(pickImageSize({ supported_parameters }, 832, 1216)).toEqual(expected);
        }
    });

    test('tells image formats apart', () => {
        expect(getImageFormat(Buffer.from('\x89PNG\r\n\x1a\n........', 'latin1').toString('base64'))).toBe('png');
        expect(getImageFormat(Buffer.from('RIFF....WEBPVP8 ', 'latin1').toString('base64'))).toBe('webp');
        expect(getImageFormat(Buffer.from('\xff\xd8\xff\xe0............', 'latin1').toString('base64'))).toBe('jpg');
    });
});
