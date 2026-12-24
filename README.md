# Contractual GitHub Action

Automate contract linting, breaking-change detection, changesets, versioning, and releases in GitHub Actions.

## Usage

Use the [published Action](https://github.com/contractual-dev/action/releases/tag/v0.2.0-beta.0) with the [native Contractual CLI 0.2.0-beta.0](https://github.com/contractual-dev/contractual/releases/tag/v0.2.0-beta.0). Initialize Contractual in your repository and commit its configuration and snapshots before adding the workflow.

```yaml
- uses: contractual-dev/action@v0
  with:
    mode: pr-check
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

## Modes

### `pr-check`

Runs on pull requests, lints contracts, detects breaking changes, posts a PR comment with a diff table, and can automatically commit a missing changeset on same-repository PRs.

```yaml
name: Contract Check

on:
  pull_request:
    paths:
      - 'specs/**'
      - 'schemas/**'

permissions:
  contents: write
  pull-requests: write

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          ref: ${{ github.head_ref }}

      - uses: contractual-dev/action@v0
        with:
          mode: pr-check
          native-cli-version: '0.2.0-beta.0'
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

### `release`

Runs on a push to the configured base branch. It consumes changesets and opens or updates a Version Contracts PR. After that PR merges, the next run creates contract tags and, by default, GitHub Releases with snapshot assets.

```yaml
name: Version Contracts

on:
  push:
    branches: [main]
    paths:
      - '.contractual/changesets/**'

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
| `fail-on-breaking` | No | `true` | Fail if breaking changes detected |
| `auto-changeset` | No | `true` | Auto-generate changeset if missing |
| `version-pr-title` | No | `chore: version contracts` | Title of the Version PR |
| `version-pr-branch` | No | `contractual/version-contracts` | Branch for the Version PR |
| `base-branch` | No | Repository default branch | Target branch for the Version PR |
| `pre-release-tag` | No | — | Prerelease identifier such as `beta` or `rc` |
| `create-releases` | No | `true` | Create GitHub Releases when the Version PR merges |
| `tag-prefix` | No | `contract` | Contract tags such as `orders@1.0.0`, or `v` / `none` for single-contract repositories |
| `attach-specs` | No | `true` | Attach snapshot specs to GitHub Releases |
| `sync-version` | No | `true` | Update supported version fields inside specs |
| `anthropic-api-key` | No | — | Reserved; AI features are not implemented |

## Outputs

| Output | Mode | Description |
|--------|------|-------------|
| `has-breaking` | `pr-check` | `'true'` if breaking changes detected |
| `has-changes` | `pr-check` | `'true'` if any spec changes detected |
| `changeset-created` | `pr-check` | `'true'` if a changeset was committed |
| `version-pr-url` | `release` | URL of the Version Contracts PR |
| `bumped-versions` | `release` | JSON object of contract names and new versions |
| `release-urls` | `release` | JSON array of GitHub Release URLs created after merge |
| `created-tags` | `release` | JSON array of Git tags created after merge |

## Permissions

```yaml
permissions:
  contents: write       # Commit changesets and version bumps
  pull-requests: write  # Post PR comments and create Version PR
```

Allow GitHub Actions to create pull requests in the consumer repository when using
release mode. Repository and organization policies must grant the workflow
these permissions.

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
