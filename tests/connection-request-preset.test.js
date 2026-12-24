import { beforeEach, describe, expect, jest, test } from '@jest/globals';

const getCompletionPresetByName = jest.fn(name => (name === 'Default' ? { custom_url: 'http://preset' } : undefined));
const resolveLegacyCustomConnection = jest.fn(() => ({ provider: {} }));
const processRequest = jest.fn(async () => 'reply');
const profile = { id: 'side', api: 'custom', mode: 'cc' };

jest.unstable_mockModule('../public/script.js', () => ({
    CONNECT_API_MAP: { custom: { selected: 'openai', source: 'custom' } }, createModelIcon: jest.fn(), getRequestHeaders: jest.fn(), substituteParams: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/extensions.js', () => ({ extension_settings: {}, openThirdPartyExtensionMenu: jest.fn() }));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({ t: strings => strings[0] }));
jest.unstable_mockModule('../public/scripts/openai.js', () => ({
    oai_settings: {}, proxies: [], ZAI_ENDPOINT: {}, POLLINATIONS_ENDPOINT: {}, isCustomConnectionTransition: () => false,
}));
jest.unstable_mockModule('../public/scripts/custom-providers.js', () => ({
    getCustomAuth: jest.fn(), getProfileCustomConnection: () => undefined, resolveLegacyCustomConnection,
}));
jest.unstable_mockModule('../public/scripts/preset-manager.js', () => ({ getPresetManager: () => ({ getCompletionPresetByName }) }));
jest.unstable_mockModule('../public/scripts/secrets.js', () => ({ SECRET_KEYS: {}, secret_state: {} }));
jest.unstable_mockModule('../public/scripts/textgen-settings.js', () => ({ textgen_types: {}, textgenerationwebui_settings: {} }));
jest.unstable_mockModule('../public/scripts/tokenizers.js', () => ({ getTokenCountAsync: jest.fn() }));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({ createThumbnail: jest.fn(), isValidUrl: jest.fn() }));

const { ConnectionManagerRequestService } = await import('../public/scripts/extensions/shared.js');

describe('preset lookup for a Custom connection profile', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        delete profile.preset;
        global.SillyTavern = {
            getContext: () => ({
                CONNECT_API_MAP: { custom: { selected: 'openai', source: 'custom' } },
                extensionSettings: { disabledExtensions: [], connectionManager: { profiles: [profile] } },
                ChatCompletionService: { processRequest },
            }),
        };
    });

    test.each([undefined, ''])('a profile without a preset (%p) looks none up', async preset => {
        if (preset !== undefined) profile.preset = preset;
        await expect(ConnectionManagerRequestService.sendRequest('side', 'hi', 20)).resolves.toBe('reply');
        expect(getCompletionPresetByName).not.toHaveBeenCalled();
        expect(resolveLegacyCustomConnection.mock.calls[0][2]).toEqual({});
    });

    test('a named preset is still looked up and used', async () => {
        profile.preset = 'Default';
        await ConnectionManagerRequestService.sendRequest('side', 'hi', 20);
        expect(getCompletionPresetByName).toHaveBeenCalledWith('Default');
        expect(resolveLegacyCustomConnection.mock.calls[0][2]).toEqual({ custom_url: 'http://preset' });
    });

    test('a deleted preset is still looked up, so its error is reported', async () => {
        profile.preset = 'Deleted';
        await ConnectionManagerRequestService.sendRequest('side', 'hi', 20);
        expect(getCompletionPresetByName).toHaveBeenCalledWith('Deleted');
        expect(resolveLegacyCustomConnection.mock.calls[0][2]).toEqual({});
    });
});
