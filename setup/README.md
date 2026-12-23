# Setup Contractual

Install the native Contractual CLI in a GitHub Actions job to run individual
commands such as `contractual lint` and `contractual diff`.

This entry point requires an Action release containing the setup sub-action.

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: contractual-dev/action/setup@v0
    with:
      version: '0.2.0-beta.0'
  - run: contractual lint
  - run: contractual diff
```

| Input | Required | Default | Description |
|---|---|---|---|
| `version` | Yes | | Exact published native CLI version, without the leading `v` |
| `github-token` | No | `${{ github.token }}` | Token used to verify the official release and artifact provenance |

The setup Action uses the same verified installer as the governance Action,
including platform selection, a signed release tag, SHA-256 and build provenance.
It adds the executable directory to PATH for subsequent steps in the job.

The outputs `version` and `path` report the installed version and absolute
executable path. GitHub-hosted Linux, macOS and Windows runners provide the
required Node 24 runtime, GitHub CLI with attestation support and `tar`.

See [Contractual releases](https://github.com/contractual-dev/contractual/releases)
for available native CLI versions.
