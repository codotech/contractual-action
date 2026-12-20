import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { extractNativeCli, selectNativeAsset, verifyChecksum } from '../src/runtime/installer.js';
import { NativeRuntime } from '../src/runtime/native.js';
import { runPRCheck } from '../src/modes/pr-check.js';
import { runRelease } from '../src/modes/release.js';
import type { ActionInputs } from '../src/types.js';

const candidate = process.env.CONTRACTUAL_TEST_NATIVE_CLI;

// The candidate executes the real native governance and versioning engine.
// Stub only GitHub and git mutation boundaries, so this suite cannot publish.
const github = vi.hoisted(() => ({
  context: {
    eventName: 'pull_request', ref: 'refs/pull/1/merge', sha: 'version-merge',
    repo: { owner: 'owner', repo: 'repo' },
    payload: {
      repository: { full_name: 'owner/repo', default_branch: 'next' },
      pull_request: { number: 1, head: { repo: { full_name: 'owner/repo' } } },
    },
  },
  paginate: vi.fn(), listFiles: vi.fn(), getCommit: vi.fn(), getContent: vi.fn(),
  comment: vi.fn(), commit: vi.fn(), versionPR: vi.fn(), setOutput: vi.fn(), setFailed: vi.fn(),
  tagExists: vi.fn(), createGitTag: vi.fn(), createRelease: vi.fn(), uploadReleaseAsset: vi.fn(),
}));
vi.mock('@actions/core', () => ({ info: vi.fn(), debug: vi.fn(), warning: vi.fn(), setOutput: github.setOutput, setFailed: github.setFailed }));
vi.mock('@actions/github', () => ({
  context: github.context,
  getOctokit: () => ({ paginate: github.paginate, rest: { pulls: { listFiles: github.listFiles }, repos: { getCommit: github.getCommit, getContent: github.getContent } } }),
}));
vi.mock('../src/github/comments.js', () => ({ postOrUpdateComment: github.comment }));
vi.mock('../src/github/commits.js', () => ({ commitChangeset: github.commit }));
vi.mock('../src/github/pull-requests.js', () => ({ createOrUpdateVersionPR: github.versionPR }));
vi.mock('../src/github/releases.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/github/releases.js')>(),
  tagExists: github.tagExists, createGitTag: github.createGitTag,
  createRelease: github.createRelease, uploadReleaseAsset: github.uploadReleaseAsset,
}));
beforeEach(() => {
  vi.clearAllMocks();
  github.context.eventName = 'pull_request';
  github.context.ref = 'refs/pull/1/merge';
});

describe.skipIf(!candidate)('native CLI candidate', () => {
  it('installs the candidate archive and executes the Action version lifecycle', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'contractual-action-candidate-')));
    try {
      const binary = resolve(candidate!);
      const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
      // An ordinary Go build can report a commit-derived pseudo-version.
      // Use a local candidate archive name and verify the embedded version
      // independently, while production selection still requires a release.
      const asset = selectNativeAsset('0.0.0');
      const archiveName = asset.archive.replace('0.0.0', 'candidate');
      const archive = join(dir, archiveName);
      const archiveDir = join(dir, 'archive');
      mkdirSync(archiveDir);
      copyFileSync(binary, join(archiveDir, asset.executable));
      execFileSync('tar', [process.platform === 'win32' ? '-acf' : '-czf', archive, '-C', archiveDir, asset.executable]);
      const hash = createHash('sha256').update(readFileSync(archive)).digest('hex');
      verifyChecksum(archive, archiveName, `${hash}  ${archiveName}`);
      const installed = extractNativeCli(archive, asset.executable, join(dir, 'bin'), version);

      const project = join(dir, 'project');
      const contractualDir = join(project, '.contractual');
      const snapshot = join(contractualDir, 'snapshots', 'orders.json');
      const changesetDir = join(contractualDir, 'changesets');
      mkdirSync(join(contractualDir, 'snapshots'), { recursive: true });
      mkdirSync(changesetDir);
      writeFileSync(join(project, 'contractual.yaml'), `contracts:\n  - name: orders\n    type: json-schema\n    path: orders.json\n    lint: false\n`);
      const oldSpec = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
      const newSpec = { type: 'object', properties: {} };
      writeFileSync(snapshot, JSON.stringify(oldSpec));
      writeFileSync(join(project, 'orders.json'), JSON.stringify(newSpec));
      writeFileSync(join(contractualDir, 'versions.json'), JSON.stringify({ orders: { version: '1.0.0', released: '2026-01-01T00:00:00Z' } }));

      const runtime = new NativeRuntime(installed, project);
      const inspection = await runtime.inspect();
      expect(inspection.config.contracts.map(c => c.name)).toEqual(['orders']);
      expect(inspection.changesets).toEqual([]);
      expect(await runtime.snapshotPaths()).toEqual({ orders: snapshot });
      const check = await runtime.check();
      expect(check.lintResults).toEqual([]);
      expect(check.diffResults).toHaveLength(1);
      expect(check.diffResults[0].suggestedBump).toBe('major');
      const changeset = await runtime.createChangeset(check.diffResults);
      expect(changeset.content).toContain('"orders": major');
      const changesetPath = join(changesetDir, changeset.filename);
      writeFileSync(changesetPath, changeset.content);
      const result = await runtime.version(await runtime.inspect(), { preReleaseTag: 'rc', syncVersion: false } as ActionInputs);
      expect(result.bumps).toEqual([expect.objectContaining({ contract: 'orders', oldVersion: '1.0.0', newVersion: '2.0.0-rc.0', bumpType: 'major' })]);
      expect(result.consumedChangesets).toEqual([changeset.filename]);
      expect(result.contractualDir).toBe(contractualDir);
      expect(existsSync(changesetPath)).toBe(false);
      expect(JSON.parse(readFileSync(snapshot, 'utf8'))).toEqual(newSpec);
      expect(readFileSync(join(project, 'CHANGELOG.md'), 'utf8')).toContain('2.0.0-rc.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs both Action modes and snapshot releases for OpenAPI and JSON Schema', async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'contractual-action-modes-')));
    try {
      const contractualDir = join(project, '.contractual');
      const snapshots = join(contractualDir, 'snapshots');
      const changesets = join(contractualDir, 'changesets');
      const registry = join(contractualDir, 'versions.json');
      mkdirSync(snapshots, { recursive: true });
      mkdirSync(changesets);
      writeFileSync(join(project, 'contractual.yaml'), `contracts:
  - name: api
    type: openapi
    path: api.json
  - name: orders
    type: json-schema
    path: orders.json
    syncVersion: false
`);
      const operation = {
        summary: 'Get order', operationId: 'getOrder',
        responses: { '200': { description: 'Success' } },
      };
      const openapi = {
        openapi: '3.0.3', info: { title: 'Orders API', version: '1.0.0' },
        servers: [{ url: 'https://example.test' }], security: [],
        paths: { '/health': { get: { ...operation, operationId: 'getHealth' } }, '/orders': { get: operation } },
      };
      const updatedOpenapi = { ...openapi, paths: { '/health': openapi.paths['/health'] } };
      const schema = {
        $schema: 'http://json-schema.org/draft-07/schema#', title: 'Order',
        type: 'object', properties: { id: { type: 'string' } }, required: ['id'],
      };
      const updatedSchema = { ...schema, properties: {}, required: [] };
      const json = (name: string, value: unknown) => writeFileSync(name, JSON.stringify(value));
      json(join(snapshots, 'api.json'), openapi);
      json(join(project, 'api.json'), updatedOpenapi);
      json(join(snapshots, 'orders.json'), schema);
      json(join(project, 'orders.json'), updatedSchema);
      const previous = {
        api: { version: '1.0.0', released: '2026-01-01T00:00:00Z' },
        orders: { version: '1.0.0', released: '2026-01-01T00:00:00Z' },
      };
      json(registry, previous);

      const inputs = {
        mode: 'pr-check', githubToken: 'test', autoChangeset: true, failOnBreaking: false,
        versionPrTitle: 'chore: version contracts', versionPrBranch: 'contractual/version-contracts',
        baseBranch: 'next', preReleaseTag: 'rc', syncVersion: true,
        tagPrefix: 'contract', createReleases: true, attachSpecs: true,
      } satisfies ActionInputs;
      const runtime = new NativeRuntime(resolve(candidate!), project);
      const check = await runtime.check();
      expect(check.lintResults.map(result => result.contract)).toEqual(['api', 'orders']);
      expect(check.lintResults.flatMap(result => result.errors)).toEqual([]);
      expect(check.diffResults.map(result => [result.contract, result.suggestedBump])).toEqual([['api', 'major'], ['orders', 'major']]);

      github.paginate.mockResolvedValue([]);
      github.commit.mockImplementation(async ({ filename, content }) => writeFileSync(join(changesets, filename), content));
      await runPRCheck(inputs, runtime);
      expect(github.setFailed).not.toHaveBeenCalled();
      expect(github.setOutput).toHaveBeenCalledWith('has-breaking', 'true');
      expect(github.setOutput).toHaveBeenCalledWith('has-changes', 'true');
      expect(github.setOutput).toHaveBeenCalledWith('changeset-created', 'true');
      expect(github.commit).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('"api": major') }));
      expect(github.commit).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('"orders": major') }));
      expect(github.comment).toHaveBeenCalledWith(expect.anything(), github.context, 1, expect.stringContaining('orders'));

      github.context.eventName = 'push';
      github.context.ref = 'refs/heads/next';
      github.versionPR.mockResolvedValue('https://example.test/version-pr');
      await runRelease({ ...inputs, mode: 'release' }, runtime);
      expect(github.setOutput).toHaveBeenCalledWith('bumped-versions', JSON.stringify({ api: '2.0.0-rc.0', orders: '2.0.0-rc.0' }));
      expect(github.setOutput).toHaveBeenCalledWith('version-pr-url', 'https://example.test/version-pr');
      expect(github.versionPR).toHaveBeenCalledWith(expect.anything(), github.context, expect.objectContaining({ body: expect.stringContaining('2.0.0-rc.0') }));
      expect(github.versionPR.mock.calls[0][2].files.map((file: string) => resolve(file))).toEqual([
        contractualDir, join(project, 'CHANGELOG.md'), join(project, 'api.json'), join(project, 'orders.json'),
      ]);
      expect(JSON.parse(readFileSync(join(project, 'api.json'), 'utf8')).info.version).toBe('2.0.0-rc.0');
      expect(JSON.parse(readFileSync(join(snapshots, 'api.json'), 'utf8')).info.version).toBe('2.0.0-rc.0');
      expect(JSON.parse(readFileSync(join(snapshots, 'orders.json'), 'utf8'))).toEqual(updatedSchema);

      // Simulate the version PR merging; the real native snapshot paths are
      // used to construct release attachment requests for both contract formats.
      github.getCommit.mockResolvedValue({ data: { parents: [{ sha: 'parent' }] } });
      github.getContent.mockImplementation(async ({ ref }) => ({
        data: { content: (ref === 'parent' ? Buffer.from(JSON.stringify(previous)) : readFileSync(registry)).toString('base64') },
      }));
      github.tagExists.mockResolvedValue(false);
      github.createRelease.mockImplementation(async (_octokit, _context, { tagName }) => ({ id: 1, url: `https://example.test/${tagName}` }));
      await runRelease({ ...inputs, mode: 'release' }, runtime);
      expect(github.createGitTag).toHaveBeenCalledTimes(2);
      expect(github.createRelease).toHaveBeenCalledTimes(2);
      expect(github.uploadReleaseAsset).toHaveBeenCalledWith(expect.anything(), github.context, 1, { name: 'api-2.0.0-rc.0.json', path: join(snapshots, 'api.json') });
      expect(github.uploadReleaseAsset).toHaveBeenCalledWith(expect.anything(), github.context, 1, { name: 'orders-2.0.0-rc.0.json', path: join(snapshots, 'orders.json') });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
