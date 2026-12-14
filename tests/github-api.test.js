import { jest } from '@jest/globals';
import { config, GITHUB_ORGS } from '../src/config.js';
import { fetchOrgData } from '../src/github-api.js';

afterEach(() => jest.restoreAllMocks());

function orgPage(nodes, endCursor = null) {
    const pageInfo = { hasNextPage: endCursor !== null, endCursor };
    return Response.json({ data: { organization: { repositories: { nodes, pageInfo } } } });
}

describe('fetchOrgData', () => {
    test('fetches only Mago from mago-assistant and keeps the release review queue scoped to Mage-OS', async () => {
        const org = 'mago-assistant';
        const repository = { name: 'mago', isArchived: false, visibility: 'PUBLIC' };
        const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: { repository } }));

        expect(GITHUB_ORGS).toContain(org);
        const result = await fetchOrgData(org, 'token', config.repositoryAllowlist[org]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fetch.mock.calls[0][1].body).variables).toEqual({ org, name: 'mago' });
        expect(result.data.organization.repositories.nodes).toEqual([repository]);
        expect(config.reviewQueue.organizations).not.toContain(org);
    });

    test('paginates unrestricted organizations and excludes archived repositories', async () => {
        const first = { name: 'first', visibility: 'PUBLIC' };
        const second = { name: 'second', visibility: 'PUBLIC' };
        const fetch = jest.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(orgPage([first, { name: 'old', visibility: 'PUBLIC', isArchived: true }], 'next'))
            .mockResolvedValueOnce(orgPage([second]));

        const result = await fetchOrgData('mage-os', 'token');

        expect(fetch.mock.calls.map(([, options]) => JSON.parse(options.body).variables.cursor)).toEqual([null, 'next']);
        expect(result.data.organization.repositories.nodes).toEqual([first, second]);
    });

    test('an allowlist cannot expose private, internal or archived repositories', async () => {
        const repos = [
            { name: 'private', visibility: 'PRIVATE' },
            { name: 'internal', visibility: 'INTERNAL' },
            { name: 'old', visibility: 'PUBLIC', isArchived: true }
        ];
        jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
            const { name } = JSON.parse(options.body).variables;
            return Response.json({ data: { repository: repos.find(repo => repo.name === name) } });
        });
        const result = await fetchOrgData('org', 'token', repos.map(repo => repo.name));
        expect(result.data.organization.repositories.nodes).toEqual([]);
    });

    test('an empty allowlist never falls back to fetching the entire organization', async () => {
        const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
        const result = await fetchOrgData('org', 'token', []);
        expect(result.data.organization.repositories.nodes).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('reports GraphQL errors for unavailable repositories', async () => {
        jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ errors: [{ message: 'Not found' }] }));
        await expect(fetchOrgData('org', 'token', ['missing'])).rejects.toThrow('Not found');
    });
});
