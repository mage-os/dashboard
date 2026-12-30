# Mage-OS Dashboard

A dashboard showing an overview of all Mage-OS repositories, open issues, and pull requests. Generates a static HTML page deployed to Cloudflare Pages, plus structured JSON and markdown reports archived to the `data` branch.

## Features

- **PR review queue** (`/reviews/`): every open PR in the mage-os organization with age, comments, size and approval status, filterable by status and searchable; the overview links to it with counts per status
- **Organization overview** — open issues and PRs for Mage-OS, Mage-OS Lab, and [Mago](https://github.com/mago-assistant/mago)
- **Repository health** — CI status, last workflow run, and last commit date for each repo
- **Missing mirrors** — Magento repositories not yet mirrored in Mage-OS
- **Priority scoring** — action items ranked by age, review status, labels, and repo activity
- **Staleness tracking** — visual indicators for stale issues (>90d) and PRs (>30d)
- **Client-side search** — filter across all sections by repository, issue, PR, author, or label
- **Structured data output** — JSON snapshot and markdown report for downstream consumption
- **Agent-friendly copies** — full Markdown version (`/index.md`), `/llms.txt`, `Link` headers, and `Accept: text/markdown` negotiation on `/`

## Project Structure

```
generate-dashboard.js    # Entry point — orchestrates fetching, processing, and HTML generation
generate-report.js       # Reads JSON output and generates a markdown report
generate-dashboard-from-snapshot.js # Builds the site from an archived snapshot, no token needed
config.json              # Organizations, repository allowlists, thresholds, priority weights, ignore lists
src/
  config.js              # Loads and exports config
  utils.js               # Pure utility functions (date formatting, staleness, review status)
  github-api.js          # GitHub GraphQL and REST API fetchers
  data-processing.js     # Stats computation, priority scoring, data collection
  html-generators.js     # HTML section generators (org cards, health table, summary) and the page shell
  review-queue.js        # PR review queue: approval status, size buckets, ordering
  review-queue-html.js   # PR review queue page, overview card, styles and filter script
  snapshot-adapter.js    # Converts an archived JSON snapshot back into generator input
  snapshot-build.js      # Loads a snapshot and builds the site from it
  site-output.js         # The set of files every build publishes, and writing them to dist/
  build-mode.js          # Detects Cloudflare preview builds
  report.js              # Condensed markdown report
  agent-docs.js          # Markdown dashboard, llms.txt, Cloudflare _headers
  agent-resources.js     # URLs of agent-facing resources and the data branch archive
  content-negotiation.js # Accept-header parsing for the Pages Function
  markdown-utils.js      # Markdown escaping helpers
functions/
  index.js               # Cloudflare Pages Function: serves index.md on / for Accept: text/markdown
tests/
  utils.test.js          # Tests for utility functions
  data-processing.test.js # Tests for stats, priority scoring, workflow/mirror collection
  github-api.test.js     # Tests for repository selection and pagination
  html-generators.test.js # Tests for badge and icon helpers
  review-queue.test.js   # Tests for the PR review queue, its pages and navigation
  build-mode.test.js     # Tests for preview detection, site output and snapshot builds
```

## Setup

The generator requires Node.js 18 or newer. For development, use Node.js 20 as in CI or a newer LTS release.

```sh
npm ci
```

## Usage

Generate the dashboard (requires a GitHub personal access token):

```sh
GITHUB_TOKEN=ghp_... node generate-dashboard.js
```

This produces:
- `dist/index.html` — the static HTML dashboard
- `dist/reviews/index.html`: the PR review queue page
- `dist/dashboard-data.json` — structured JSON snapshot
- `dist/index.md` — the full dashboard as Markdown, for agents
- `dist/report.md` — condensed markdown report
- `dist/llms.txt` — index of agent-friendly resources
- `dist/_headers` — Cloudflare Pages response headers

To preview the site locally without a token, build it from the latest snapshot on the `data` branch and serve it:

```sh
npm run build:snapshot   # or: node generate-dashboard-from-snapshot.js path/to/snapshot.json
npm run serve            # http://localhost:3000
```

Snapshots taken before a field was added show `-` or `Unknown` for it.

To regenerate just the markdown report from an existing JSON file:

```sh
node generate-report.js
```

This produces:
- `dist/report.md` — markdown summary with action items, stale PRs/issues, and missing mirrors

## Testing

```sh
npm test
```

Jest runs with ESM support. The npm overrides keep `glob` and `minimatch` on patched versions until Jest and `test-exclude` support them directly.

After the `Test` workflow finishes for a pull request, Sansec scans GitHub’s source archive for that PR’s head commit. The scan runs even when tests fail. The license key is available only to the scanner, and the workflow never runs code from the archive.

## Configuration

Edit `config.json`:

- **`organizations`** — GitHub org names to track
- **`repositoryAllowlist`** — optional repository names per organization. The dashboard fetches only `mago` for `mago-assistant`. Organizations without an entry include all public, non-archived repositories. The same visibility and archive rules apply to listed repositories.
- **`reviewQueue.organizations`**: organizations shown in the PR review queue (defaults to all)
- **`staleThresholds`** — days before issues/PRs are flagged as warning (30) or critical (90)
- **`priorityWeights`** — weights for priority scoring factors (age, reviewStatus, labels, repoActivity)
- **`missingMirrorsIgnoreList`** — Magento repo names to exclude from the missing mirrors report

## Deployment

Two GitHub Actions workflows keep the dashboard up to date:

- `.github/workflows/refresh.yml` is scheduled every 15 minutes and triggers a Cloudflare Pages build of `main`, which fetches live GitHub data.
- `.github/workflows/deploy.yml` is scheduled every 6 hours. It generates the dashboard and report, archives a JSON snapshot to the `data` branch and then triggers the same Cloudflare Pages build.

If any configured organization cannot be fetched after retries, the build fails instead of publishing partial data, and the last good deployment stays live.

GitHub can start scheduled runs hours late or drop them. For a punctual refresh, call the Cloudflare deploy hook from an external scheduler instead of `refresh.yml`.

Every refresh uses one Cloudflare Pages build, about 2,980 a month at 15 minutes. The Free plan includes 500 and Pro 5,000 ([limits](https://developers.cloudflare.com/pages/platform/limits/#builds)). It also uses about 600 of the 5,000 GraphQL points GitHub allows per user and hour.

Snapshot commits use the [`[CF-Pages-Skip]` prefix](https://developers.cloudflare.com/pages/configuration/git-integration/github-integration/#skipping-a-build-via-a-commit-message) so the data-only branch does not trigger a second Pages build.

Cloudflare Pages builds feature branches as previews. Those builds have no GitHub token, so `generate-dashboard.js` detects them (`CF_PAGES=1` and a `CF_PAGES_BRANCH` other than `main`) and builds from the latest `data` branch snapshot. New repositories and fields appear in previews after the first successful scheduled build that includes them.

The `data` branch maintains historical snapshots under `snapshots/YYYY/MM/` along with `latest.json` and `latest-report.md`.
