import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const fetchMock = jest.fn();
jest.unstable_mockModule('node-fetch', () => ({ default: fetchMock }));
jest.unstable_mockModule('../src/endpoints/secrets.js', () => ({
    readSecret: jest.fn(() => 'key'),
    SECRET_KEYS: {},
}));
jest.unstable_mockModule('../src/nanogpt-host.js', () => ({ NANOGPT_HOST: 'https://nano-gpt.com' }));

describe('NanoGPT reference images', () => {
    /** @type {import('node:http').Server} */
    let server;
    let baseUrl;
    const png = Buffer.from('\x89PNG\r\n\x1a\n............', 'latin1').toString('base64');
    const catalog = { data: [{ id: 'flux-pulid', supported_parameters: { max_input_images: 2, max_prompt_characters: 1500, resolutions: ['1k', '2k'], aspect_ratio: ['1:1', '2:3'] } }] };
    const post = (path, body) => fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    beforeAll(async () => {
        const { default: express } = await import('express');
        const { router } = await import('../src/endpoints/stable-diffusion.js');
        const app = express();
        app.use(express.json());
        app.use((request, _response, next) => {
            /** @type {any} */ (request).user = { directories: {} };
            next();
        });
        app.use(router);
        server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        baseUrl = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
    });

    afterAll(async () => {
        await new Promise(resolve => server.close(resolve));
    });

    beforeEach(() => {
        fetchMock.mockReset();
    });

    test('lists which models take references, then sends them', async () => {
        fetchMock
            .mockResolvedValueOnce({ ok: true, json: async () => ({ models: { image: { a: { model: 'wavespeed-ai/flux-pulid', name: 'PuLID' }, b: { model: 'other', name: 'Other' } } } }) })
            .mockResolvedValueOnce({ ok: true, json: async () => catalog })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ url: 'https://cdn.example/x.png' }] }) })
            .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => Buffer.from(png, 'base64') });

        const models = await (await post('/nanogpt/models', {})).json();
        expect(models).toEqual([
            { value: 'wavespeed-ai/flux-pulid', text: 'PuLID', references: { id: 'flux-pulid', max: 2, maxPrompt: 1500 } },
            { value: 'other', text: 'Other' },
        ]);

        const references = ['data:image/jpeg;base64,AA', 'data:image/jpeg;base64,BB'];
        const result = await post('/nanogpt/generate-with-references', { model: 'flux-pulid', prompt: 'hi', width: 832, height: 1216, references });
        expect(await result.json()).toEqual({ image: png, format: 'png' });
        const [url, options] = fetchMock.mock.calls[2];
        expect(url).toBe('https://nano-gpt.com/api/v1/images');
        expect(JSON.parse(options.body)).toEqual({ model: 'flux-pulid', prompt: 'hi', n: 1, resolution: '1k', aspect_ratio: '2:3', input_references: references });
    });

    test('refuses anything but inline images', async () => {
        const result = await post('/nanogpt/generate-with-references', { model: 'flux-pulid', prompt: 'hi', references: ['http://192.168.0.1/a.png'] });
        expect(result.status).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('passes on why NanoGPT refused', async () => {
        fetchMock.mockImplementation(async url => String(url).endsWith('/models')
            ? { ok: true, json: async () => catalog }
            : { ok: false, text: async () => JSON.stringify({ error: { message: 'Insufficient balance' } }) });
        const result = await post('/nanogpt/generate-with-references', { model: 'flux-pulid', prompt: 'hi', references: ['data:image/png;base64,AA'] });
        expect(result.status).toBe(500);
        expect(await result.text()).toBe('Insufficient balance');
    });
});
