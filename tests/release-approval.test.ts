import { beforeEach, expect, it, vi } from 'vitest';
import { runRelease } from '../src/modes/release.js';
import type { ContractualRuntime } from '../src/runtime/contractual.js';
import type { ActionInputs } from '../src/types.js';

const api = vi.hoisted(() => ({
  context: {
    eventName: 'push', ref: 'refs/heads/main', sha: 'a'.repeat(40),
    repo: { owner: 'demo', repo: 'producer' },
    payload: {
      ref: 'refs/heads/main', after: 'a'.repeat(40),
      repository: { full_name: 'demo/producer', default_branch: 'main' },
    },
  },
  repos: { compareCommitsWithBasehead: vi.fn(), getCommit: vi.fn(), getContent: vi.fn(), createRelease: vi.fn(), uploadReleaseAsset: vi.fn() },
  git: { getRef: vi.fn(), getTag: vi.fn() },
  execFileSync: vi.fn(), exec: vi.fn(), setOutput: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFileSync: api.execFileSync }));
vi.mock('@actions/github', () => ({
  context: api.context, getOctokit: () => ({ rest: { repos: api.repos, git: api.git } }),
}));
vi.mock('@actions/core', () => ({ info: vi.fn(), setOutput: api.setOutput }));
vi.mock('@actions/exec', () => ({ exec: api.exec }));
vi.mock('../src/runtime/bundled.js', () => ({ bundledRuntime: undefined }));

const { context, repos, git } = api;
const sha = context.sha;
const parent = 'b'.repeat(40);
const record = {
  producer: 'demo/producer', words: 'early-green-tree', contracts: [{ name: 'catalog', version: '1.0.0' }],
};
const releaseId = 'aaaaaaa-early-green-tree';
const inspection = {
  config: { configDir: process.cwd(), contracts: [{ name: 'catalog' }] }, changesets: [],
};
const inspect = vi.fn();
const runtime: ContractualRuntime = {
  inspect, version: vi.fn(), check: vi.fn(), createChangeset: vi.fn(), snapshotPaths: vi.fn(),
};
const release = (createReleases = true) => runRelease(
  { mode: 'release', githubToken: 'fixture', createReleases } as ActionInputs,
  runtime,
);
const file = (data: unknown) => ({
  data: {
    path: '.contractual/release.json', type: 'file', encoding: 'base64',
    content: Buffer.from(JSON.stringify(data)).toString('base64'),
  },
});

beforeEach(() => {
  vi.resetAllMocks();
  context.eventName = 'push';
  context.payload.after = sha;
  inspect.mockResolvedValue(inspection);
  repos.getCommit.mockResolvedValue({ data: { sha, parents: [{ sha: parent }, { sha: 'c'.repeat(40) }] } });
  repos.getContent.mockImplementation(async ({ ref }) => {
    if (ref === parent) throw { status: 404 };
    return file(record);
  });
  git.getRef.mockResolvedValue({ data: { object: { type: 'commit', sha } } });
});

it('checks the authorized first parent and peels the existing annotated group tag', async () => {
  const tagObject = 'd'.repeat(40);
  git.getRef.mockResolvedValue({ data: { object: { type: 'tag', sha: tagObject } } });
  git.getTag.mockResolvedValue({ data: { object: { type: 'commit', sha } } });
  await release();
  expect(repos.getContent.mock.calls.map(([query]) => query.ref)).toEqual([sha, parent]);
  expect(git.getTag).toHaveBeenCalledWith({ ...context.repo, tag_sha: tagObject });
  expect(api.setOutput).toHaveBeenCalledWith('release-id', releaseId);
  expect(api.exec).not.toHaveBeenCalled();
  expect(repos.createRelease).not.toHaveBeenCalled();
  expect(repos.uploadReleaseAsset).not.toHaveBeenCalled();
});

it('does not move an existing tag or emit a release ID on a target conflict', async () => {
  git.getRef.mockResolvedValue({ data: { object: { type: 'commit', sha: parent } } });
  await expect(release()).rejects.toThrow(/tag conflict/i);
  expect(api.exec).not.toHaveBeenCalled();
  expect(api.setOutput).not.toHaveBeenCalledWith('release-id', expect.anything());
});

it('does not mistake an unreadable annotated tag for an absent ref', async () => {
  git.getRef.mockResolvedValue({ data: { object: { type: 'tag', sha: parent } } });
  git.getTag.mockRejectedValue({ status: 404 });
  await expect(release()).rejects.toMatchObject({ status: 404 });
  expect(api.exec).not.toHaveBeenCalled();
});

it('requires an authorized event before invoking the engine', async () => {
  context.eventName = 'pull_request_target';
  await expect(release()).rejects.toThrow(/push or manual/);
  context.eventName = 'push';
  context.payload.after = parent;
  await expect(release()).rejects.toThrow(/push or manual/);
  expect(inspect).not.toHaveBeenCalled();
  expect(api.exec).not.toHaveBeenCalled();
});

it.each([
  { producer: 'fork/producer' },
  { words: 'two-words' },
  { contracts: [...record.contracts, ...record.contracts] },
  { contracts: [{ ...record.contracts[0], sources: [{ number: 1, landedSha: '1234567' }] }] },
])('rejects invalid Git approval data %j', async invalid => {
  repos.getContent.mockResolvedValueOnce(file({ ...record, ...invalid }));
  await expect(release()).rejects.toThrow(/invalid git approval/i);
  expect(git.getRef).not.toHaveBeenCalled();
  expect(api.exec).not.toHaveBeenCalled();
});

it('fails closed if Git cannot establish the parent or the commit named by the event', async () => {
  repos.getCommit.mockResolvedValueOnce({ data: { sha, parents: [{ sha: 'short' }] } });
  await expect(release()).rejects.toThrow(/approval history/);
  repos.getCommit.mockResolvedValueOnce({ data: { sha: parent, parents: [] } });
  await expect(release()).rejects.toThrow(/approval history/);
  repos.getContent.mockResolvedValueOnce(file(record)).mockRejectedValueOnce({ status: 403 });
  await expect(release()).rejects.toMatchObject({ status: 403 });
  expect(git.getRef).not.toHaveBeenCalled();
  expect(api.exec).not.toHaveBeenCalled();
});

it('does not revive legacy release behavior after record deletion or carry-forward', async () => {
  repos.getContent.mockRejectedValueOnce({ status: 404 }).mockResolvedValueOnce(file(record));
  await expect(release()).rejects.toThrow(/missing git approval/i);
  repos.getContent.mockResolvedValue(file(record));
  await release();
  expect(git.getRef).not.toHaveBeenCalled();
  expect(api.exec).not.toHaveBeenCalled();
  expect(repos.createRelease).not.toHaveBeenCalled();
  expect(api.setOutput).not.toHaveBeenCalledWith('release-id', expect.anything());
});

it('honors explicit tag opt-out only when GitHub Releases are off', async () => {
  const tagless = file({ ...record, tag: false });
  repos.getContent.mockResolvedValueOnce(tagless);
  await expect(release()).rejects.toThrow(/disabling GitHub Releases/i);
  repos.getContent.mockResolvedValueOnce(tagless);
  await release(false);
  expect(api.setOutput).toHaveBeenCalledWith('release-id', releaseId);
  expect(git.getRef).not.toHaveBeenCalled();
  expect(api.exec).not.toHaveBeenCalled();
});

it('rejects a readable Git commit from a PR outside the authorized branch', async () => {
  repos.getCommit.mockImplementation(async ({ ref }) => ({
    data: { sha: ref === context.ref ? parent : sha, parents: [{ sha: parent }] },
  }));
  repos.compareCommitsWithBasehead.mockResolvedValue({ data: { status: 'behind' } });
  await expect(release()).rejects.toThrow(/authorized branch/);
  expect(git.getRef).not.toHaveBeenCalled();
  expect(api.exec).not.toHaveBeenCalled();
});


it('does not approve the same release again after metadata-only edits', async () => {
  const contracts = [...record.contracts, { name: 'orders', version: '1.1.0' }];
  inspect.mockResolvedValue({ ...inspection, config: { ...inspection.config, contracts } });
  repos.getContent.mockResolvedValueOnce(file({ ...record, contracts, note: 'Updated wording' }))
    .mockResolvedValueOnce(file({ ...record, contracts: contracts.slice().reverse() }));
  await release();
  expect(git.getRef).not.toHaveBeenCalled();
  expect(api.exec).not.toHaveBeenCalled();
  expect(api.setOutput).not.toHaveBeenCalledWith('release-id', expect.anything());
});

it.each([
  { local: sha, live: parent, reason: /stale proposal/i },
  { local: parent, live: sha, reason: /local proposal base/i },
])('stops delayed proposals before versioning with local $local and live $live', async ({ local, live, reason }) => {
  inspect.mockResolvedValue({ ...inspection, changesets: [{ bumps: { catalog: 'patch' } }] });
  repos.getContent.mockRejectedValue({ status: 404 });
  api.execFileSync.mockReturnValue(local);
  git.getRef.mockResolvedValue({ data: { ref: context.ref, object: { type: 'commit', sha: live } } });
  await expect(release()).rejects.toThrow(reason);
  expect(runtime.version).not.toHaveBeenCalled();
  expect(api.execFileSync.mock.calls.map(([, args]) => args)).toEqual([['rev-parse', 'HEAD']]);
});

it('allows a retry for an approved ancestor after the branch advances', async () => {
  const tip = 'd'.repeat(40);
  repos.getCommit.mockImplementation(async ({ ref }) => ({
    data: { sha: ref === context.ref ? tip : sha, parents: [{ sha: parent }] },
  }));
  repos.compareCommitsWithBasehead.mockResolvedValue({ data: { status: 'ahead', merge_base_commit: { sha } } });
  await release();
  expect(api.setOutput).toHaveBeenCalledWith('release-id', releaseId);
  expect(runtime.version).not.toHaveBeenCalled();
});
