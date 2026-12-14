// Each repository pulls up to 100 issues and 100 PRs with counts, so keep
// pages small: larger pages make GitHub time out with 502s.
const REPOSITORIES_PER_PAGE = 10;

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
          title
          url
          createdAt
          updatedAt
          author {
            login
          }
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

function createGitHubHeaders(token) {
    return {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/vnd.github+json'
    };
}

async function fetchWithRetry(url, options, maxRetries = 3) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const response = await fetch(url, options);
        if (response.ok || response.status < 500) {
            return response;
        }
        if (attempt < maxRetries) {
            const delay = Math.pow(2, attempt + 1) * 1000;
            console.warn(`GitHub API returned ${response.status}, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${maxRetries})...`);
            await new Promise(r => setTimeout(r, delay));
        } else {
            return response;
        }
    }
}

async function fetchGraphQL(query, variables, token) {
    const response = await fetchWithRetry('https://api.github.com/graphql', {
        method: 'POST',
        headers: createGitHubHeaders(token),
        body: JSON.stringify({ query, variables })
    });

    if (!response.ok) {
        throw new Error(`GitHub API error: ${response.statusText}`);
    }

    const result = await response.json();
    if (result.errors?.length) {
        throw new Error(result.errors.map(error => error.message).join(', '));
    }
    return result.data;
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

    return {
        data: {
            organization: {
                repositories: {
                    nodes: repos.filter(repo => repo.visibility === 'PUBLIC' && !repo.isArchived)
                }
            }
        }
    };
}

export async function fetchWorkflowRunsForRepo(owner, repo, token) {
    const response = await fetchWithRetry(`https://api.github.com/repos/${owner}/${repo}/actions/runs?per_page=1`, {
        method: 'GET',
        headers: createGitHubHeaders(token)
    });

    if (!response.ok) {
        throw new Error(`GitHub API error: ${response.statusText}`);
    }

    return response.json();
}

export async function fetchMagentoRepos(token) {
    let page = 1;
    let allRepos = [];
    let hasMoreRepos = true;

    while (hasMoreRepos) {
        const response = await fetchWithRetry(`https://api.github.com/orgs/magento/repos?type=public&per_page=100&page=${page}`, {
            method: 'GET',
            headers: createGitHubHeaders(token)
        });

        if (!response.ok) {
            throw new Error(`GitHub API error: ${response.statusText} (Status: ${response.status})`);
        }

        const repos = await response.json();

        if (repos.length < 100) {
            hasMoreRepos = false;
        }

        allRepos = [...allRepos, ...repos];
        page++;
    }

    return allRepos.filter(repo => !repo.archived);
}
