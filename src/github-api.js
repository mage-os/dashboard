// GitHub aborts GraphQL queries after about 10 seconds with a 502. Each
// repository pulls up to 100 issues and 100 PRs, so keep pages small and leave
// fields that are slow to compute per PR to PR_DETAILS_QUERY.
const REPOSITORIES_PER_PAGE = 10;
const PR_DETAILS_PER_REQUEST = 25;

const REPOSITORY_FRAGMENT = `
    fragment RepositoryFields on Repository {
      name
      url
      updatedAt
      visibility
      isArchived
      defaultBranchRef {
        target {
          ... on Commit {
            committedDate
          }
        }
      }
      issues(states: OPEN, first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) {
        totalCount
        nodes {
          title
          url
          createdAt
          updatedAt
          labels(first: 5) {
            nodes {
              name
              color
            }
          }
        }
      }
      pullRequests(states: OPEN, first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) {
        totalCount
        nodes {
          id
          title
          url
          createdAt
          updatedAt
          author {
            login
          }
          reviews(last: 1) {
            nodes {
              state
            }
          }
          reviewRequests(first: 1) {
            totalCount
          }
        }
      }
    }
`;

const REPOSITORY_QUERY = `
    ${REPOSITORY_FRAGMENT}
    query ($org: String!, $name: String!) {
      repository(owner: $org, name: $name) {
        ...RepositoryFields
      }
    }
`;

const ORG_QUERY = `
    ${REPOSITORY_FRAGMENT}
    query ($org: String!, $cursor: String) {
      organization(login: $org) {
        repositories(privacy: PUBLIC, first: ${REPOSITORIES_PER_PAGE}, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ...RepositoryFields
          }
        }
      }
    }
`;

const PR_DETAILS_QUERY = `
    query ($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on PullRequest {
          id
          isDraft
          additions
          deletions
          changedFiles
          reviewDecision
          comments {
            totalCount
          }
          reviewThreads {
            totalCount
          }
        }
      }
    }
`;

function createGitHubHeaders(token) {
    return {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/vnd.github+json'
    };
}

async function fetchJsonOnce(url, options) {
    let response;
    let body;
    try {
        response = await fetch(url, options);
        body = await response.text();
    } catch (error) {
        return { error: new Error(`GitHub API request failed: ${error.message}`, { cause: error }), retryable: true };
    }

    if (!response.ok) {
        return {
            error: new Error(`GitHub API error: ${response.statusText} (Status: ${response.status})`),
            retryable: response.status >= 500
        };
    }

    try {
        return { data: JSON.parse(body) };
    } catch (error) {
        // Timed-out queries can also arrive as a 200 with an empty or cut-off body.
        return { error: new Error('GitHub API returned invalid JSON', { cause: error }), retryable: true };
    }
}

async function fetchJson(url, options, maxRetries = 3) {
    for (let attempt = 0; ; attempt++) {
        const { data, error, retryable } = await fetchJsonOnce(url, options);
        if (!error) return data;
        if (!retryable || attempt >= maxRetries) throw error;

        const delay = Math.pow(2, attempt + 1) * 1000;
        console.warn(`${error.message}, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${maxRetries})...`);
        await new Promise(r => setTimeout(r, delay));
    }
}

async function fetchGraphQL(query, variables, token) {
    const result = await fetchJson('https://api.github.com/graphql', {
        method: 'POST',
        headers: createGitHubHeaders(token),
        body: JSON.stringify({ query, variables })
    });

    if (result.errors) {
        throw new Error(`GitHub GraphQL error: ${result.errors.map(error => error.message).join('; ')}`);
    }

    return result.data;
}

async function addPullRequestDetails(repos, token) {
    const pullRequests = repos.flatMap(repo => repo.pullRequests.nodes);

    for (let i = 0; i < pullRequests.length; i += PR_DETAILS_PER_REQUEST) {
        const batch = pullRequests.slice(i, i + PR_DETAILS_PER_REQUEST);
        const { nodes } = await fetchGraphQL(PR_DETAILS_QUERY, { ids: batch.map(pr => pr.id) }, token);
        // GitHub returns the nodes in the order of the requested ids.
        batch.forEach((pr, index) => Object.assign(pr, nodes[index]));
    }
}

async function fetchAllRepositories(org, token) {
    const repos = [];
    let cursor = null;
    do {
        const { organization } = await fetchGraphQL(ORG_QUERY, { org, cursor }, token);
        const { nodes, pageInfo } = organization.repositories;
        repos.push(...nodes);
        cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (cursor);
    return repos;
}

export async function fetchOrgData(org, token, repositoryNames) {
    const repos = repositoryNames
        ? await Promise.all(repositoryNames.map(async name => {
            const { repository } = await fetchGraphQL(REPOSITORY_QUERY, { org, name }, token);
            return repository;
        }))
        : await fetchAllRepositories(org, token);

    const publicRepos = repos.filter(repo => repo.visibility === 'PUBLIC' && !repo.isArchived);
    await addPullRequestDetails(publicRepos, token);

    return {
        data: {
            organization: {
                repositories: {
                    nodes: publicRepos
                }
            }
        }
    };
}

/**
 * Fetches every organization and rejects if any of them fails: a failed build
 * keeps the last good deployment, a partial one would replace it.
 */
export async function fetchAllOrgs(orgNames, fetchOrgFn) {
    const entries = await Promise.all(orgNames.map(async (orgName) => {
        try {
            return [orgName, await fetchOrgFn(orgName)];
        } catch (error) {
            throw new Error(`Could not fetch data for ${orgName}: ${error.message}`, { cause: error });
        }
    }));
    return Object.fromEntries(entries);
}

export async function fetchWorkflowRunsForRepo(owner, repo, token) {
    return fetchJson(`https://api.github.com/repos/${owner}/${repo}/actions/runs?per_page=1`, {
        method: 'GET',
        headers: createGitHubHeaders(token)
    });
}

export async function fetchMagentoRepos(token) {
    let page = 1;
    let allRepos = [];
    let hasMoreRepos = true;

    while (hasMoreRepos) {
        const repos = await fetchJson(`https://api.github.com/orgs/magento/repos?type=public&per_page=100&page=${page}`, {
            method: 'GET',
            headers: createGitHubHeaders(token)
        });

        if (repos.length < 100) {
            hasMoreRepos = false;
        }

        allRepos = [...allRepos, ...repos];
        page++;
    }

    return allRepos.filter(repo => !repo.archived);
}
