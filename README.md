# Contractual GitHub Action

Automate contract linting, breaking-change detection, changesets, versioning, and releases in GitHub Actions.

## Usage

Use the [published Action](https://github.com/contractual-dev/action/releases/tag/v0.2.0-beta.0) with the [native Contractual CLI 0.2.0-beta.0](https://github.com/contractual-dev/contractual/releases/tag/v0.2.0-beta.0). Initialize Contractual in your repository and commit its configuration and snapshots before adding the workflow.

```yaml
- uses: contractual-dev/action@v0
  with:
    mode: pr-check
    auto-changeset: 'false'
    native-cli-version: '0.2.0-beta.0'
    github-token: ${{ secrets.GITHUB_TOKEN }}
```

The Action has moved to `contractual-dev/action`. Update older workflow references to
`contractual-dev/action@v0`. To pin the Action itself, use
`contractual-dev/action@v0.2.0-beta.0`. The Action and CLI have independent versions.

## Native CLI

To install `contractual` on the runner and run your own commands, use
[the setup Action](setup/README.md). Its `version` input selects the CLI for
subsequent workflow steps.

For the governance Action (`contractual-dev/action@v0`), set `native-cli-version`
to an exact published CLI version without the leading `v`.
The Action downloads the prebuilt standalone executable for Linux, macOS, or
Windows (amd64 or arm64), verifies its SHA-256 checksum, signed release tag, and
GitHub artifact provenance, then extracts and runs it. No CLI installation step
or package manager is needed in the workflow.

The Action uses GitHub's Node 24 runtime. GitHub-hosted runners provide the
required GitHub CLI (`gh`, with artifact attestation support) and `tar`.
Self-hosted runners need the same tools and runtime support.

Omitting `native-cli-version` uses the existing bundled engine for compatibility
with earlier workflows.

## Development branch and engine compatibility

The reports and approval handling described below are changes on this branch.
The examples still reference published versions. A workflow using those tags
needs an Action release containing these changes to get the new outputs.

| Check engine | `fail-on-breaking` and `has-pr-breaking` | `has-breaking` |
|---|---|---|
| Bundled engine or native CLI `0.2.0-beta.0` | Gate on the snapshot diff. Leave `has-pr-breaking` unset. | Snapshot diff |
| Extended native CLI (pending release) | Gate and report on the PR merge base to head comparison. | Last approval to proposed merge |

The extended CLI must accept `baseSha`, `headSha` and `proposedMergeSha` on
`action check` and return independent results. Cumulative version coverage
remains required even with `fail-on-breaking: 'false'`. A failed comparison
fails the check and leaves its output unset. An unset verdict means unknown.

Location links, packaging diagnostics and history requests also depend on the
CLI supplying that evidence. Use a full checkout. If a compatible checker reports
missing commits and permits retrieval, `fetch-history: 'true'` allows one fetch
from the workflow repository and another check using the same event revisions.

### Publication decisions in development

The internal Publish logic selects verified approvals, separates registry access
from GitHub permissions, and prepares reports and GitHub updates. It relies on
the introducing Git commit, the reviewed package list and independent checks
of the exact archive bytes. A report alone cannot authorize a delivery.

There is no runnable `publish` mode yet. Delivery requires a CLI release that
can verify approved inputs and publish packages, plus separate registry and
GitHub finalization jobs in a trusted workflow.

## Modes

### `pr-check`

Runs on pull requests, checks contracts and posts findings when permitted.
On this branch, use built-in linters and differs for all PRs, including those
from the same repository. Custom shell commands in `lint` or `breaking` fail
the check before execution.

```yaml
name: Contract Check

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}

      - uses: contractual-dev/action@v0
        with:
          mode: pr-check
          auto-changeset: 'false'
          native-cli-version: '0.2.0-beta.0'
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

Running on every PR update also lets a check clear stale findings after a
contract change is reverted. The example requests comments and leaves changeset
edits to the developer. Omitting `auto-changeset` keeps automatic commits enabled.
A generated commit needs a fresh check at its new head.

### `release`

Runs on `push` or `workflow_dispatch` on the configured base branch. It consumes
changesets and opens or updates a Version Contracts PR. In legacy projects,
a merged version change in `.contractual/versions.json` creates contract tags
and, by default, GitHub Releases with snapshot assets.

On this branch, a reviewed `.contractual/release.json` introduces a group
approval. The Action examines the file at the triggering commit and its first
parent on the authorized branch. It creates or verifies the group tag at the
full approval revision when enabled. This path does not upload packages or
create a GitHub Release. A proposal, a report or a tag alone cannot establish
approval. For a tagless group, set `create-releases: 'false'`.

At a verified approval commit, `release-created` is `true` for a push (including
a rerun) and `false` for a manual dispatch. It describes the event, regardless of
whether the tag already existed. Proposals and legacy releases leave both
`release-created` and `release-id` unset.

Preparing these records requires a compatible native CLI. When `action inspect`
supplies source associations, the Action passes only verified PR numbers and
full landed commit SHAs to `action version`, including amendments. Contracts with
no verified PR still participate in review. CLI `0.2.0-beta.0` does not generate
group approvals or supply these associations.

```yaml
name: Version Contracts

on:
  push:
    branches: [main]

permissions:
  contents: write
  pull-requests: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: contractual-dev/action@v0
        with:
          mode: release
          native-cli-version: '0.2.0-beta.0'
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `mode` | Yes | — | `pr-check` or `release` |
| `github-token` | No | `${{ github.token }}` | Token for PR comments and commits |
| `native-cli-version` | No | Bundled engine | Exact native release version |
| `fetch-history` | No | `false` | Allow a compatible native checker to retrieve missing comparison history using the checkout credentials |
| `fail-on-breaking` | No | `true` | Fail on a PR break, or a snapshot break with a legacy engine |
| `auto-changeset` | No | `true` | Auto-generate changeset if missing |
| `version-pr-title` | No | `chore: version contracts` | Title of the Version PR |
| `version-pr-branch` | No | `contractual/version-contracts` | Branch for the Version PR |
| `base-branch` | No | Repository default branch | Target branch for the Version PR |
| `pre-release-tag` | No | — | Prerelease identifier such as `beta` or `rc` |
| `create-releases` | No | `true` | Create GitHub Releases for legacy version merges |
| `tag-prefix` | No | `contract` | Legacy contract tags such as `orders@1.0.0`, or `v` / `none` for single-contract repositories |
| `attach-specs` | No | `true` | Attach snapshot specs to legacy GitHub Releases |
| `sync-version` | No | `true` | Update supported version fields inside specs |
| `anthropic-api-key` | No | — | Reserved; AI features are not implemented |

## Outputs

| Output | Mode | Description |
|--------|------|-------------|
| `report-version` | Both | JSON report schema version (currently `1`) |
| `report-path` | Both | Absolute path to the JSON report on the current runner |
| `source-sha` | Both | Full source commit examined by the mode |
| `has-breaking` | `pr-check` | Cumulative breaking verdict, or the snapshot verdict on legacy engines |
| `has-pr-breaking` | `pr-check` | Breaking verdict for this PR when independently known |
| `has-changes` | `pr-check` | PR contract or packaging changes, or snapshot changes on legacy engines |
| `changeset-created` | `pr-check` | `'true'` if a changeset was committed |
| `version-pr-url` | `release` | URL of the Version Contracts PR |
| `release-id` | `release` | Group identifier derived from the approval commit and reviewed release words |
| `release-created` | `release` | Whether a push introduced a new group approval |
| `bumped-versions` | `release` | JSON object of contract names and new versions |
| `release-urls` | `release` | JSON array of GitHub Release URLs created after merge |
| `created-tags` | `release` | JSON array of Git tags created after merge |

Each report identifies the mode, repository, workflow run and attempt, event
and source SHA. It includes applicable findings, errors and release evidence.
Use a later step with `if: always()` to retain the file from a failing check.
The runner removes temporary files after the job. Treat reports as potentially
sensitive project data and keep their audience restricted.

## Permissions

- For PR feedback, use `contents: read` and `pull-requests: read`. Grant
  `pull-requests: write` to allow comments. Forks with a read-only token can
  still fail checks and receive a job summary and report on this branch.
- Automatic changeset commits require `contents: write` on a trusted PR in
  the same repository. Keep credentials and write authority away from fork
  code. Use the `pull_request` event for checks.
- Run Release only on the trusted base branch. Grant `contents: write` for
  version branch and tag pushes, and `pull-requests: write` to open or update
  the proposal. Git pushes use the checkout credentials. Repository and
  organization policies must allow workflow-created PRs and the intended ref
  writes. Neither mode needs package write permission.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup. To test the Action against a
locally built or installed native executable, run:

```sh
CONTRACTUAL_TEST_NATIVE_CLI=/absolute/path/to/contractual pnpm test
```

## Documentation

Full documentation at [contractual.dev](https://contractual.dev). See the [setup Action](setup/README.md) to install the native CLI for individual commands in a workflow.

## License

MIT
