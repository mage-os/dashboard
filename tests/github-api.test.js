import { jest } from '@jest/globals';
import { config, GITHUB_ORGS } from '../src/config.js';
import { fetchAllOrgs, fetchOrgData } from '../src/github-api.js';

const realFetch = globalThis.fetch;
let calls;

function reply(body, status = 200) {
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

function repoPage(prIds, { hasNextPage = false, endCursor = null, name = 'repo' } = {}) {
    return {
        data: {
            organization: {
                repositories: {
                    pageInfo: { hasNextPage, endCursor },
                    nodes: [{
                        name,
                        isArchived: false,
                        visibility: 'PUBLIC',
                        issues: { totalCount: 0, nodes: [] },
                        pullRequests: { totalCount: prIds.length, nodes: prIds.map(id => ({ id, title: id })) }
                    }]
                }
            }
        }
    };
}

function details(ids) {
    return { data: { nodes: ids.map(id => ({ id, additions: 5, reviewDecision: 'APPROVED' })) } };
}

// Answers PR detail requests automatically and everything else from `responses`.
function mockGitHub(responses) {
    globalThis.fetch = async (url, options) => {
        const { query, variables } = JSON.parse(options.body);
        calls.push({ query, variables });
        if (variables.ids) return reply(details(variables.ids));
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next;
    };
}

beforeEach(() => {
    calls = [];
    jest.spyOn(globalThis, 'setTimeout').mockImplementation(fn => { fn(); });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    jest.restoreAllMocks();
    globalThis.fetch = realFetch;
});

function reposOf(result) {
    return result.data.organization.repositories.nodes;
}

describe('fetchOrgData', () => {
    test('fetches only Mago from mago-assistant and keeps the release review queue scoped to Mage-OS', async () => {
        const org = 'mago-assistant';
        const repository = { name: 'mago', isArchived: false, visibility: 'PUBLIC', pullRequests: { nodes: [{ id: 'm1' }] } };
        mockGitHub([reply({ data: { repository } })]);

        expect(GITHUB_ORGS).toContain(org);
        const result = await fetchOrgData(org, 'token', config.repositoryAllowlist[org]);

        expect(calls.map(call => call.variables)).toEqual([{ org, name: 'mago' }, { ids: ['m1'] }]);
        expect(calls[0].query).not.toMatch(/additions|reviewDecision|reviewThreads/);
        expect(reposOf(result)[0].pullRequests.nodes[0]).toMatchObject({ id: 'm1', reviewDecision: 'APPROVED' });
        expect(config.reviewQueue.organizations).not.toContain(org);
    });

    test('skips archived and non-public repositories before loading PR details', async () => {
        const page = repoPage(['public']);
        const repos = page.data.organization.repositories.nodes;
        repos.push(
            { ...repos[0], name: 'archived', isArchived: true },
            { ...repos[0], name: 'private', visibility: 'PRIVATE' }
        );
        mockGitHub([reply(page)]);

        expect(reposOf(await fetchOrgData('mage-os', 't')).map(repo => repo.name)).toEqual(['repo']);
        expect(calls[0].query).toContain('privacy: PUBLIC');
        expect(calls[1].variables.ids).toEqual(['public']);
    });

    test('an allowlist cannot expose private, internal or archived repositories', async () => {
        const repos = [
            { name: 'private', visibility: 'PRIVATE' },
            { name: 'internal', visibility: 'INTERNAL' },
            { name: 'old', visibility: 'PUBLIC', isArchived: true }
        ];
        mockGitHub(repos.map(repository => reply({ data: { repository } })));
        const result = await fetchOrgData('org', 'token', repos.map(repo => repo.name));
        expect(result.data.organization.repositories.nodes).toEqual([]);
    });

    test('an empty allowlist never falls back to fetching the entire organization', async () => {
        mockGitHub([]);
        const result = await fetchOrgData('org', 'token', []);
        expect(result.data.organization.repositories.nodes).toEqual([]);
        expect(calls).toHaveLength(0);
    });

    test('reports GraphQL errors for unavailable repositories', async () => {
        mockGitHub([reply({ errors: [{ message: 'Not found' }] })]);
        await expect(fetchOrgData('org', 'token', ['missing'])).rejects.toThrow('Not found');
    });

    test('loads PR review fields separately, in small batches, and merges them', async () => {
        const ids = Array.from({ length: 60 }, (_, i) => `PR_${i}`);
        mockGitHub([reply(repoPage(ids))]);

        const prs = reposOf(await fetchOrgData('mage-os', 't'))[0].pullRequests.nodes;

        expect(prs).toHaveLength(60);
        expect(prs[59]).toEqual({ id: 'PR_59', title: 'PR_59', additions: 5, reviewDecision: 'APPROVED' });
        expect(calls[0].query).not.toMatch(/additions|reviewDecision|reviewThreads/);
        const batches = calls.slice(1).map(call => call.variables.ids);
        expect(batches.flat()).toEqual(ids);
        expect(Math.max(...batches.map(batch => batch.length))).toBeLessThanOrEqual(25);
    });

    test('follows repository pagination', async () => {
        mockGitHub([
            reply(repoPage([], { name: 'a', hasNextPage: true, endCursor: 'c1' })),
            reply(repoPage([], { name: 'b' }))
        ]);
        expect(reposOf(await fetchOrgData('mage-os', 't')).map(repo => repo.name)).toEqual(['a', 'b']);
        expect(calls[1].variables.cursor).toBe('c1');
    });

    test.each([
        ['a 502', () => reply('Bad Gateway', 502)],
        ['an empty body', () => reply('')],
        ['truncated JSON', () => reply('{"data": {"organ')],
        ['a network error', () => new TypeError('fetch failed')]
    ])('retries after %s', async (_, failure) => {
        mockGitHub([failure(), reply(repoPage([]))]);
        expect(reposOf(await fetchOrgData('mage-os', 't'))).toHaveLength(1);
        expect(calls).toHaveLength(2);
    });

    test('gives up after three retries', async () => {
        mockGitHub(Array.from({ length: 4 }, () => reply('', 200)));
        await expect(fetchOrgData('mage-os', 't')).rejects.toThrow('invalid JSON');
        expect(calls).toHaveLength(4);
    });

    test('does not retry client errors', async () => {
        mockGitHub([reply('{}', 401)]);
        await expect(fetchOrgData('mage-os', 't')).rejects.toThrow('401');
        expect(calls).toHaveLength(1);
    });

    test('throws on GraphQL errors', async () => {
        mockGitHub([reply({ data: null, errors: [{ message: 'Something went wrong' }] })]);
        await expect(fetchOrgData('mage-os', 't')).rejects.toThrow('Something went wrong');
    });
});

describe('fetchAllOrgs', () => {
    test('returns the data keyed by organization', async () => {
        await expect(fetchAllOrgs(['a', 'b'], async org => ({ org })))
            .resolves.toEqual({ a: { org: 'a' }, b: { org: 'b' } });
    });

    test('fails when a single organization fails, naming it', async () => {
        const fetchOrg = async org => {
            if (org === 'mage-os') throw new Error('Bad Gateway');
            return { org };
        };
        await expect(fetchAllOrgs(['mage-os', 'mage-os-lab'], fetchOrg)).rejects.toThrow(/mage-os: Bad Gateway/);
    });
});
