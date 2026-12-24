# Action acceptance tests

Use Node 24 and pnpm 10.26.2 in the Action repository.

- Run `pnpm exec vitest run tests/acceptance --reporter=verbose` for all scenarios. Filter by W number with `-t W3`. The `[control]` case checks the existing GitHub Release helper independently of Publish.
- Run `pnpm exec tsc --noEmit --target ES2023 --module ESNext --moduleResolution Bundler --types node,vite/client --strict --skipLibCheck tests/acceptance/*.ts` to check the test files. The repository typecheck covers source only.

`action.test.ts` exercises the real check and release modes and GitHub helpers. It supplies CLI results and replaces GitHub, Git, filesystem and runner effects with observations in memory. Vite imports the Action metadata at collection for the omitted input default. New CLI fields, report shapes and history requests are provisional bindings. No check establishes actual hosted permissions, event delivery, runner isolation or registry access.

`publish.test.ts` specifies the remaining calls for the proposed Publish mode. An **Unbound acceptance case** failure identifies a missing production module or export. Such a failure supplies no behavioral evidence. Align the typed bindings with the reviewed production interfaces before claiming coverage. The examples use supplied approval, permission, archive and registry observations. They do not run a registry, build archives or verify real Git refs.
