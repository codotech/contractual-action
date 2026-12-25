import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as github from '@actions/github';
import metadata from '../../action.yml?raw';
import { createRelease } from '../../src/github/releases.js';
import { runPRCheck } from '../../src/modes/pr-check.js';
import { runRelease } from '../../src/modes/release.js';
import type { ContractualRuntime, Inspection } from '../../src/runtime/contractual.js';
import type { ActionInputs, BumpType, ChangesetFile, DiffResult } from '../../src/types.js';
import {
  amended, approvalSha, head, lastApproval, mergeBase, proposedMerge, releaseId,
  repository, repoUrl, run, sources, versionPR,
} from './acme.js';

// Only external boundaries are replaced. Keep the production comment, PR, tag,
// release and rendering helpers in the call path, including their retry decisions.
const io = vi.hoisted(() => ({
  context: {
    repo: { owner: 'acme', repo: 'platform' }, sha: '', ref: '', eventName: '',
    runId: 0, runAttempt: 0, serverUrl: 'https://github.com',
    payload: {
      repository: { full_name: '', default_branch: 'main' },
      pull_request: {
        number: 482, base: { ref: 'main', sha: '3'.repeat(40) },
        head: { sha: '', ref: '', repo: { full_name: '' } },
      },
    },
  },
  core: {
    info: vi.fn(), warning: vi.fn(), error: vi.fn(), debug: vi.fn(),
    setOutput: vi.fn(), setFailed: vi.fn(),
    summary: { addRaw: vi.fn(), addHeading: vi.fn(), addTable: vi.fn(), write: vi.fn() },
  },
  rest: {
    users: { getAuthenticated: vi.fn() },
    issues: { listComments: vi.fn(), createComment: vi.fn(), updateComment: vi.fn() },
    pulls: { listFiles: vi.fn(), get: vi.fn(), create: vi.fn(), list: vi.fn(), update: vi.fn(), merge: vi.fn() },
    git: { getRef: vi.fn(), createRef: vi.fn(), updateRef: vi.fn() },
    repos: {
      getCommit: vi.fn(), getContent: vi.fn(), getReleaseByTag: vi.fn(),
      createRelease: vi.fn(), uploadReleaseAsset: vi.fn(), updateRelease: vi.fn(),
    },
  },
  paginate: vi.fn(), exec: vi.fn(), execFileSync: vi.fn(), execSync: vi.fn(),
  writeFile: vi.fn(), writeFileSync: vi.fn(), existsSync: vi.fn(), readFileSync: vi.fn(),
}));
vi.mock('@actions/core', () => io.core);
vi.mock('@actions/github', () => ({
  context: io.context, getOctokit: () => ({ rest: io.rest, paginate: io.paginate }),
}));
vi.mock('@actions/exec', () => ({ exec: io.exec }));
vi.mock('node:child_process', () => ({ execFileSync: io.execFileSync, execSync: io.execSync }));
vi.mock('node:fs', () => ({
  lstatSync: () => ({ isSymbolicLink: () => false }),
  existsSync: io.existsSync, readFileSync: io.readFileSync, mkdirSync: vi.fn(),
  writeFileSync: io.writeFileSync, promises: { writeFile: io.writeFile },
}));
vi.mock('node:fs/promises', () => ({ writeFile: io.writeFile, mkdir: vi.fn() }));
vi.mock('../../src/runtime/bundled.js', () => ({ bundledRuntime: undefined }));

const { context, core, rest: { issues, pulls, git, repos } } = io;
const prPayload = context.payload;
const { pull_request: pr } = prPayload;
const bot = { login: 'github-actions[bot]', type: 'Bot' };
const configDir = process.cwd();
const contract = 'payments-api';
const amendedMerge = '4edc852'.padEnd(40, '7');
const removal = {
  severity: 'breaking', category: 'operation-removed', path: '/paths/~1legacy-payments/get',
  message: 'Removed GET /legacy-payments', before: { file: 'openapi.yaml', line: 21 },
} as const;
const addition = {
  severity: 'non-breaking', category: 'operation-added', path: '/paths/~1refunds/get',
  message: 'Added GET /refunds', after: { file: 'openapi.yaml', line: 42 },
} as const;
const compatible: DiffResult = {
  contract, changes: [addition], suggestedBump: 'minor',
  summary: { breaking: 0, nonBreaking: 1, patch: 0, unknown: 0 },
};
const breaking: DiffResult = {
  contract, changes: [removal], suggestedBump: 'major',
  summary: { breaking: 1, nonBreaking: 0, patch: 0, unknown: 0 },
};
const combined = {
  ...breaking, changes: [removal, addition],
  summary: { breaking: 1, nonBreaking: 1, patch: 0, unknown: 0 },
};

function intent(bump: BumpType, filename = 'refunds.md', body = 'Add GET /refunds'): ChangesetFile {
  return { filename, path: configDir + '/.contractual/changesets/' + filename, bumps: { [contract]: bump }, body };
}
const previous = intent('major', 'legacy.md', 'Remove GET /legacy-payments');

function inspection(...changesets: ChangesetFile[]): Inspection {
  return {
    config: {
      configDir, configPath: configDir + '/contractual.json',
      contracts: [contract, 'orders-api'].map(name => ({
        name, type: 'openapi', path: name + '/openapi.yaml', absolutePath: configDir + '/' + name + '/openapi.yaml',
      })),
      changeset: { requireOnPR: true },
    },
    changesets,
  };
}

// diffResults is the existing cumulative result. Supply the additional comparison,
// locations and diagnostics at the same CLI boundary, never infer one from the other.
function result(prDiff: DiffResult[], cumulative: DiffResult[], sha = head) {
  return {
    lintResults: [], diffResults: cumulative,
    pr: { from: mergeBase, to: sha, results: prDiff },
    cumulative: { from: lastApproval, to: context.sha, results: cumulative },
  };
}
const runtime = {
  inspect: vi.fn<ContractualRuntime['inspect']>(), check: vi.fn<ContractualRuntime['check']>(),
  version: vi.fn<ContractualRuntime['version']>(), createChangeset: vi.fn<ContractualRuntime['createChangeset']>(),
  snapshotPaths: vi.fn<ContractualRuntime['snapshotPaths']>(),
  fetchHistory: vi.fn(), publish: vi.fn(),
};
const inputs: ActionInputs = {
  mode: 'pr-check', githubToken: 'fixture', autoChangeset: false, failOnBreaking: true,
  versionPrBranch: 'contractual/version-contracts', versionPrTitle: 'Version Contracts',
  createReleases: true, tagPrefix: 'contract', attachSpecs: true, syncVersion: true,
};
function check(options: Partial<ActionInputs> = {}) {
  return runPRCheck({ ...inputs, ...options }, runtime);
}
function output(key: string) {
  return core.setOutput.mock.calls.findLast(([name]) => name === key)?.[1];
}
function report() {
  const path = output('report-path');
  expect(path, 'report-path on this run').toEqual(expect.stringMatching(/\S/));
  const writes = [...io.writeFile.mock.calls, ...io.writeFileSync.mock.calls];
  const file = writes.findLast(([name]) => name === path);
  expect(file, 'report-path must refer to the report actually written').toBeDefined();
  return JSON.parse(String(file![1]));
}
function expectEvidence(mode: string, revision: string) {
  expect.soft(output('source-sha'), mode + ' source-sha').toBe(revision);
  expect.soft(output('report-version'), mode + ' report-version').toEqual(expect.stringMatching(/\S/));
  expect.soft(core.summary.write, mode + ' job summary').toHaveBeenCalled();
  const data = report();
  expect(data).toMatchObject({ ...run, mode, sourceSha: revision, version: output('report-version') });
  return data;
}
function noPublication() {
  expect(runtime.publish).not.toHaveBeenCalled();
  expect(repos.uploadReleaseAsset).not.toHaveBeenCalled();
  expect(repos.createRelease).not.toHaveBeenCalled();
  expect(repos.updateRelease).not.toHaveBeenCalled();
}
function pushes() {
  return [
    ...io.execSync.mock.calls.map(([command]) => command),
    ...[...io.execFileSync.mock.calls, ...io.exec.mock.calls].map(([exe, args]) => [exe, ...args].join(' ')),
  ].filter(command => /^git\s+push\b/.test(command));
}
function noPush() {
  expect.soft(pushes()).toEqual([]);
  expect.soft(git.createRef).not.toHaveBeenCalled();
  expect.soft(git.updateRef).not.toHaveBeenCalled();
}
function noBranchWrite() {
  expect(runtime.createChangeset).not.toHaveBeenCalled();
  noPush();
}
function liveHead(sha: string) {
  pulls.get.mockResolvedValue({ data: { base: { ...pr.base }, head: { ...pr.head, sha } } });
}
function currentHead(sha: string) {
  pr.head.sha = sha;
  liveHead(sha);
}
function checkoutRevision() {
  return context.eventName === 'pull_request' ? pr.head.sha : context.sha;
}
function changedIntent(bump: BumpType, body = 'Add GET /refunds') {
  runtime.inspect.mockResolvedValue(inspection(intent(bump, 'refunds.md', body)));
  io.paginate.mockResolvedValue([{ filename: '.contractual/changesets/refunds.md', status: 'added' }]);
}
beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(context, {
    eventName: 'pull_request', sha: proposedMerge, ref: 'refs/pull/482/merge', payload: prPayload,
    runId: run.runId, runAttempt: run.attempt,
  });
  context.payload.repository.full_name = repository;
  pr.number = 482;
  Object.assign(pr.head, { ref: 'refunds', repo: { full_name: repository } });
  currentHead(head);
  for (const method of [core.summary.addRaw, core.summary.addHeading, core.summary.addTable]) {
    method.mockReturnThis();
  }
  issues.listComments.mockResolvedValue({ data: [] });
  io.paginate.mockResolvedValue([]);
  runtime.inspect.mockResolvedValue(inspection());
  runtime.check.mockResolvedValue(result([compatible], [compatible]));
  runtime.createChangeset.mockResolvedValue({ filename: 'new.md', content: 'Add GET /refunds' });
  runtime.snapshotPaths.mockResolvedValue({});
  io.execSync.mockReturnValue('');
  io.execFileSync.mockImplementation((exe, [command, ref]) =>
    exe === 'git' && command === 'rev-parse' && ref === 'HEAD' ? checkoutRevision() : '');
  io.existsSync.mockReturnValue(true);
  io.readFileSync.mockReturnValue('');
});

describe('W1 • current PR feedback', () => {
  it('requires intent for refunds, retains the earlier break after repair and ignores a delayed run', async () => {
    runtime.inspect.mockResolvedValue(inspection(previous));
    runtime.check.mockResolvedValue(result([compatible], [combined]));
    await check();
    expect(core.setFailed).toHaveBeenCalled();
    expect(output('changeset-created')).toBe('false');
    noBranchWrite();
    expect(issues.createComment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ issue_number: 482 }));
    const original = issues.createComment.mock.calls[0][0].body;
    expect.soft(original).toContain('GET /refunds');
    expect.soft(original).toMatch(/changeset add|add (?:a )?changeset|amend/i);
    expect.soft(original).not.toMatch(/will be auto-generated/i);

    core.setFailed.mockClear();
    core.setOutput.mockClear();
    context.sha = amendedMerge;
    currentHead(amended);
    issues.listComments.mockResolvedValue({ data: [{ id: 73, user: bot, body: original }] });
    runtime.inspect.mockResolvedValue(inspection(previous, intent('minor')));
    io.paginate.mockResolvedValue([{ filename: '.contractual/changesets/refunds.md', status: 'added' }]);
    runtime.check.mockResolvedValue(result([compatible], [combined], amended));
    await check();
    expect.soft(core.setFailed).not.toHaveBeenCalled();
    expect(output('has-breaking')).toBe('true');
    expect(issues.updateComment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ comment_id: 73 }));
    const repaired = issues.updateComment.mock.calls[0][0].body;
    expect.soft(repaired).toMatch(/checks? passed|✅.*covered/i);
    expect.soft(repaired).toContain('GET /legacy-payments');

    issues.listComments.mockResolvedValue({ data: [{ id: 73, user: bot, body: repaired }] });
    context.sha = proposedMerge;
    pr.head.sha = head; // queued event remains old, pulls.get still points at amended
    runtime.inspect.mockResolvedValue(inspection(previous));
    io.paginate.mockResolvedValue([]);
    runtime.check.mockResolvedValue(result([compatible], [combined]));
    await check();
    expect.soft(issues.updateComment).toHaveBeenCalledTimes(1);
    expect(issues.createComment).toHaveBeenCalledTimes(1);
    noBranchWrite();
  });

  it('requests one commit at the checked head when auto-changeset is omitted and requires fresh checks', async () => {
    // GitHub supplies the metadata default when a caller omits the input.
    const inherited = metadata.match(/^  auto-changeset:\n(?:    .*\n)*?    default: ['"]?(true|false)/m)?.[1];
    expect(inherited).toBe('true');
    // The checkout starts at the checked feature head. Only a requested
    // commit followed by a push advances the live PR. The webhook stays fixed.
    const commit = vi.fn();
    const push = vi.fn();
    io.execFileSync.mockImplementation((exe, args) => {
      const command = [exe, ...args].join(' ');
      if (command === 'git rev-parse HEAD') return commit.mock.calls.length ? amended : head;
      if (command === 'git rev-list --parents -n 1 HEAD' && commit.mock.calls.length === 1) return amended + ' ' + head;
      if (/^git\s+commit\b/.test(command)) commit(command);
      if (/^git\s+push\b/.test(command)) {
        push(command);
        if (commit.mock.calls.length === 1) {
          liveHead(amended);
        }
      }
      return '';
    });
    await check({ autoChangeset: inherited === 'true' });
    expect(runtime.createChangeset).toHaveBeenCalledExactlyOnceWith([compatible]);
    expect(io.writeFileSync).toHaveBeenCalledWith('.contractual/changesets/new.md', 'Add GET /refunds',
      expect.objectContaining({ encoding: 'utf-8', flag: 'wx' }));
    expect(io.execFileSync).toHaveBeenCalledWith('git', ['add', '--', '.contractual/changesets/new.md'], expect.anything());
    expect(commit).toHaveBeenCalledOnce();
    expect(io.writeFileSync).toHaveBeenCalledBefore(commit);
    expect(commit).toHaveBeenCalledBefore(push);
    expect(pushes()).toHaveLength(1);
    expect(output('changeset-created')).toBe('true');
    expect.soft(pulls.get).toHaveBeenCalledWith(expect.objectContaining({ ...context.repo, pull_number: 482 }));
    expect.soft(pulls.get).toHaveBeenCalledBefore(commit);
    // A live read alone cannot prove that the remote write targets the checked SHA.
    const command = push.mock.calls[0][0] as string;
    const branch = 'refs/heads/' + pr.head.ref;
    const args = command.split(/\s+/);
    expect.soft(args, 'push the new commit to the feature branch').toContain('HEAD:' + branch);
    const lease = args.includes('--force-with-lease=' + branch + ':' + head);
    const checkedParent = io.execFileSync.mock.calls.some(([exe, argv], index) =>
      [exe, ...argv].join(' ') === 'git rev-parse HEAD' && io.execFileSync.mock.invocationCallOrder[index] < commit.mock.invocationCallOrder[0]
    );
    const fastForward = checkedParent && !args.some(arg => /^(-f|--force|\+)/.test(arg));
    expect.soft(lease || fastForward, 'protect the checked feature head ' + head).toBe(true);
    expect.soft(output('source-sha')).toBe(head);
    const feedback = [issues.createComment.mock.calls[0]?.[0].body, ...core.summary.addRaw.mock.calls.flat()];
    expect.soft(feedback.join('\n')).toMatch(/fresh check|re-?run|await.*check/i);
  });

  it('checks the live head again before writing a prepared changeset', async () => {
    runtime.createChangeset.mockImplementation(async () => {
      liveHead(amended);
      return { filename: 'new.md', content: 'Add GET /refunds' };
    });
    await check({ autoChangeset: true });
    expect(runtime.createChangeset).toHaveBeenCalledOnce();
    noPush();
    expect.soft(output('changeset-created')).toBe('false');
  });

  it('leaves a copied comment marker owned by someone else untouched', async () => {
    issues.listComments.mockResolvedValue({ data: [
      { id: 52, user: { login: 'contributor', id: 5, type: 'User' }, body: '<!-- contractual-bot -->\nForged check' },
    ] });
    io.rest.users.getAuthenticated.mockResolvedValue({ data: { id: 9, login: 'maintainer' } });
    await check();
    expect(issues.updateComment).not.toHaveBeenCalled();
    expect(issues.createComment).toHaveBeenCalledOnce();
  });

  it('clears stale findings on an existing comment but leaves an unrelated PR quiet', async () => {
    runtime.check.mockResolvedValue(result([], []));
    issues.listComments.mockResolvedValueOnce({ data: [{ id: 73, user: bot, body: '<!-- contractual-bot -->\nStale break' }] });
    await check();
    expect(output('has-changes')).toBe('false');
    expect(issues.updateComment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      comment_id: 73, body: expect.not.stringContaining('Stale break'),
    }));
    await check();
    expect(issues.createComment).not.toHaveBeenCalled();
  });

  it.each([
    ['Checkout consumes the unknown local orders-api', 'resolve the local declaration'],
    ['Payments package version differs from its authority', 'explicitly synchronize Payments'],
  ])('blocks project error "%s" and preserves the remedy', async (message, remedy) => {
    const failed = { ...result([], []), errors: [{ message, remedy }] };
    runtime.check.mockResolvedValue(failed);
    await check({ autoChangeset: true });
    noBranchWrite();
    noPublication();
    expect.soft(core.setFailed).toHaveBeenCalled();
    expect(report().errors).toContainEqual(expect.objectContaining({ message, remedy }));
  });

  it('requires a developer patch for packaging-only changes even with automatic commits enabled', async () => {
    const packaging = {
      ...result([], []), packaging: [{ contract, file: 'payments-api/package.json', minimum: 'patch' }],
    };
    io.paginate.mockResolvedValue([{ filename: 'payments-api/package.json', status: 'modified' }]);
    runtime.check.mockResolvedValue(packaging);
    await check({ autoChangeset: true });
    noBranchWrite();
    expect.soft(core.setFailed, 'packaging-only changes still require intent').toHaveBeenCalled();
    expect(issues.createComment.mock.calls[0]?.[0].body).toEqual(expect.stringMatching(
      /(?:add|amend|supply|create|provide|require)\w*.*(?:patch.*changeset|changeset.*patch)|patch changeset.*required/i
    ));
  });
});

describe('W2 • permissions and source evidence', () => {
  it('fails a read-only fork with summary and report, without any protected writes', async () => {
    pr.head.repo.full_name = 'contributor/platform';
    currentHead(head);
    runtime.check.mockResolvedValue(result([breaking], [breaking]));
    await check({ autoChangeset: true });
    expect(core.setFailed).toHaveBeenCalled();
    noBranchWrite();
    noPublication();
    expect.soft(issues.createComment).not.toHaveBeenCalled();
    expect.soft(issues.updateComment).not.toHaveBeenCalled();
    expect.soft(core.summary.write).toHaveBeenCalled();
    expect(JSON.stringify(report())).toContain('GET /legacy-payments');
  });

  it('groups one new blocking line, reports both operations, and links deletions at the old revision', async () => {
    const file = 'components/Money.yaml';
    const operations = ['GET /payments', 'GET /refunds'];
    const amount = operations.map(operation => ({
      path: '/properties/amount/type', message: 'amount changed from integer to string',
      severity: 'breaking' as const, category: 'type-changed', operation,
      before: { file, line: 17 }, after: { file, line: 18 },
    }));
    const earlier = {
      ...removal, path: '/paths/~1earlier/get', message: 'Removed GET /earlier',
      before: { file: 'openapi.yaml', line: 11 },
    };
    // Neither affected operation should appear in an unrelated finding.
    const receipts = { ...addition, path: '/paths/~1receipts/get', message: 'Added GET /receipts' };
    const changes = [...amount, removal, receipts];
    const current = { ...combined, changes, summary: { ...combined.summary, breaking: 3 } };
    const total = { ...current, changes: [...changes, earlier], summary: { ...current.summary, breaking: 4 } };
    runtime.check.mockResolvedValue(result([current], [total]));
    io.paginate.mockResolvedValue([
      { filename: file, status: 'modified', patch: '@@ -17 +18 @@\n-type: integer\n+type: string' },
      { filename: 'openapi.yaml', status: 'modified', patch: '@@ -21 +20,0 @@\n-/legacy-payments:\n@@ -41,0 +42 @@\n+/receipts:' },
    ]);
    await check();
    expect.soft(core.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
      file, startLine: 18,
    }));
    expect(issues.createComment).toHaveBeenCalledOnce();
    const body = issues.createComment.mock.calls[0][0].body;
    expect.soft(body).toMatch(/this PR|merge base/i);
    expect.soft(body).toMatch(/since approval|last approval/i);
    const links = Array.from(String(body).matchAll(/\[([^\]]+)\]\(([^)]+)\)/g));
    for (const revision of [mergeBase, head, lastApproval, proposedMerge]) {
      const destination = repoUrl + '/blob/' + revision + '/';
      expect.soft(links.some(([, label, url]) =>
        label.includes(revision.slice(0, 7)) && !label.includes(revision) &&
        url.startsWith(destination) && /#L\d+$/.test(url)
      ), 'short revision label and full line link for ' + revision).toBe(true);
    }
    expect.soft(body).toContain(repoUrl + '/blob/' + head + '/' + file + '#L18');
    expect.soft(body).toContain(repoUrl + '/blob/' + mergeBase + '/openapi.yaml#L21');
    const evidence = JSON.stringify(report());
    expect(evidence).toContain('amount');
    expect(evidence).toContain(file);
    for (const operation of operations) expect(evidence).toContain(operation);
  });
});

describe('W3 • independent comparison results', () => {
  it.each([
    { pr: false, cumulative: true, fails: false },
    { pr: true, cumulative: false, fails: true },
  ])('applies the breaking gate to PR=$pr when cumulative=$cumulative', async (example) => {
    changedIntent('major', example.pr ? removal.message : addition.message);
    runtime.check.mockResolvedValue(result(
      [example.pr ? breaking : compatible], [example.cumulative ? combined : compatible],
    ));
    await check();
    expect(output('has-changes')).toBe('true');
    expect(output('has-breaking')).toBe(String(example.cumulative));
    expect.soft(output('has-pr-breaking')).toBe(String(example.pr));
    expect.soft(core.setFailed).toHaveBeenCalledTimes(example.fails ? 1 : 0);
  });

  it.each([
    { bump: 'major' as const, fails: false },
    { bump: 'minor' as const, fails: true },
  ])('disabling fail-on-breaking preserves cumulative coverage with $bump intent', async ({ bump, fails }) => {
    changedIntent(bump, removal.message);
    runtime.check.mockResolvedValue(result([breaking], [breaking]));
    await check({ failOnBreaking: false });
    expect.soft(output('has-pr-breaking')).toBe('true');
    expect(output('has-breaking')).toBe('true');
    expect(core.setFailed).toHaveBeenCalledTimes(fails ? 1 : 0);
    if (fails) expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/sufficient|major/i));
  });

  it.each([
    ['pr', 'has-pr-breaking', 'has-breaking'],
    ['cumulative', 'has-breaking', 'has-pr-breaking'],
  ])('leaves %s unset when Currency cannot be resolved', async (scope, unknown, known) => {
    const chain = ['openapi.yaml', 'components/Money.yaml', '../common/Currency.yaml'];
    const failed = {
      ...result(scope === 'pr' ? [] : [breaking], scope === 'pr' ? [breaking] : []),
      errors: [{ scope, message: 'Missing Currency', file: chain[1], line: 18, chain }],
    };
    changedIntent('major', removal.message);
    runtime.check.mockResolvedValue(failed);
    await check({ failOnBreaking: false });
    expect.soft(core.setFailed).toHaveBeenCalled();
    expect.soft(output(unknown)).toBeUndefined();
    expect.soft(output(known)).toBe('true');
    expect(report().errors).toContainEqual(expect.objectContaining({ scope, file: chain[1], line: 18, chain }));
  });

  it.each([true, false])('obtains missing history only when authorized (allowed=$0)', async allowed => {
    const incomplete = {
      ...result([], []), history: { missing: [lastApproval], canFetch: allowed },
    };
    runtime.check.mockResolvedValue(incomplete);
    if (allowed) {
      runtime.fetchHistory.mockImplementation(async () => {
        runtime.check.mockResolvedValue(result([compatible], [combined]));
      });
    }
    changedIntent('major');
    await check();
    if (allowed) {
      expect(runtime.fetchHistory).toHaveBeenCalledExactlyOnceWith([lastApproval]);
      expect(runtime.check).toHaveBeenCalledTimes(2);
      expect(runtime.check.mock.invocationCallOrder[0]).toBeLessThan(runtime.fetchHistory.mock.invocationCallOrder[0]);
      expect(runtime.fetchHistory.mock.invocationCallOrder[0]).toBeLessThan(runtime.check.mock.invocationCallOrder[1]);
      expect(output('has-breaking')).toBe('true');
      expect(core.setFailed).not.toHaveBeenCalled();
    } else {
      expect(runtime.fetchHistory).not.toHaveBeenCalled();
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/history|fetch|shallow/i));
      expect(output('has-breaking')).toBeUndefined();
    }
  });
});

const ordersIntent = { ...intent('patch', 'guide.md', 'Fix guide'), bumps: { 'orders-api': 'patch' as const } };
function proposal() {
  runtime.inspect.mockResolvedValue(inspection(intent('major'), ordersIntent));
  runtime.version.mockResolvedValue({
    bumps: [
      { contract, oldVersion: '2.4.0', newVersion: '3.0.0', bumpType: 'major', changes: 'Add GET /refunds' },
      { contract: 'orders-api', oldVersion: '1.8.2', newVersion: '1.8.3', bumpType: 'patch', changes: 'Fix guide' },
    ],
    consumedChangesets: ['refunds.md', 'guide.md'], contractualDir: configDir + '/.contractual',
  });
  // The trusted base is checked out before versioning. Neither tree has a group approval.
  const missing = Object.assign(new Error('not found'), { status: 404 });
  repos.getCommit.mockImplementation(async () => ({
    data: { sha: context.sha, parents: [{ sha: '2'.repeat(40) }] },
  }));
  repos.getContent.mockRejectedValue(missing);
  git.getRef.mockImplementation(async ({ ref }) => {
    if (ref !== 'heads/main') throw missing;
    return { data: { ref: 'refs/heads/main', object: { type: 'commit', sha: context.sha } } };
  });
  io.existsSync.mockImplementation(path => !path.endsWith('/.contractual/release.json'));
  // A clean index, then a staged diff. No command runs.
  let staged = false;
  const remote = { versionHead: '' };
  io.execFileSync.mockImplementation((_exe, [command, ref]) => {
    if (command === 'rev-parse' && (ref === 'HEAD' || ref === 'HEAD^')) return checkoutRevision();
    if (command === 'ls-remote') return remote.versionHead;
    if (command === 'add') staged = true;
    if (command === 'commit') staged = false;
    if (command === 'diff' && staged) throw new Error('diff exited 1');
    return '';
  });
  pulls.list.mockResolvedValue({ data: [] });
  pulls.create.mockResolvedValue({ data: versionPR });
  return remote;
}
function release(sha = approvalSha) {
  const ref = 'refs/heads/main';
  Object.assign(context, {
    eventName: 'push', ref, sha,
    payload: { repository: prPayload.repository, ref, after: sha, head_commit: { id: sha } },
  });
  return runRelease({ ...inputs, mode: 'release' }, runtime);
}
function approvedRecord(introduced = true) {
  const record = {
    words: 'brave-silver-ocean', tag: true, producer: repository,
    contracts: [{ name: contract, version: '3.0.0', sources }],
  };
  const missing = Object.assign(new Error('not found'), { status: 404 });
  repos.getCommit.mockResolvedValue({ data: { sha: approvalSha, parents: [{ sha: mergeBase }] } });
  repos.getContent.mockImplementation(async ({ path, ref }) => {
    if (ref !== approvalSha && ref !== mergeBase) throw missing;
    // Readable legacy metadata is unchanged. A copied approval is also readable
    // at the parent and therefore cannot establish a new approval at this SHA.
    const versions = { [contract]: { version: '3.0.0' } };
    if (path === '.contractual/versions.json') {
      return { data: { content: Buffer.from(JSON.stringify(versions)).toString('base64') } };
    }
    if (path !== '.contractual/release.json' || (introduced && ref === mergeBase)) throw missing;
    return { data: { content: Buffer.from(JSON.stringify(record)).toString('base64') } };
  });
  git.getRef.mockRejectedValue(missing);
}

describe('W4 • version review and approval', () => {
  it('refreshes a single proposal without authorizing publication or recursively generating intent', async () => {
    const remote = proposal();
    await release(head);
    expect(output('version-pr-url')).toBe(versionPR.html_url);
    expect(output('release-id')).toBeUndefined();
    expect(output('release-created')).not.toBe('true');
    expect(pulls.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      head: inputs.versionPrBranch, base: 'main', body: expect.stringContaining('GET /refunds'),
    }));
    const branch = 'refs/heads/' + inputs.versionPrBranch;
    const priorVersionHead = '5'.repeat(40);
    remote.versionHead = priorVersionHead + '\t' + branch;
    pulls.list.mockResolvedValue({ data: [versionPR] });
    runtime.inspect.mockResolvedValue(inspection(intent('major', 'refunds.md', 'Amended refund note')));
    runtime.version.mockResolvedValue({
      bumps: [{ contract, oldVersion: '2.4.0', newVersion: '3.0.0', bumpType: 'major', changes: 'Amended refund note' }],
      consumedChangesets: ['refunds.md'], contractualDir: configDir + '/.contractual',
    });
    core.setOutput.mockClear();
    await release(amended);
    expect(pushes()).toEqual([
      'git push --force-with-lease=' + branch + ': origin HEAD:' + branch,
      'git push --force-with-lease=' + branch + ':' + priorVersionHead + ' origin HEAD:' + branch,
    ]);
    expect(pulls.create).toHaveBeenCalledTimes(1);
    expect(pulls.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      pull_number: 486, body: expect.stringContaining('Amended refund note'),
    }));
    expect(output('version-pr-url')).toBe(versionPR.html_url);
    expect(output('release-id')).toBeUndefined();
    expect(output('release-created')).not.toBe('true');
    expect(io.exec).not.toHaveBeenCalled();
    noPublication();

    Object.assign(context, { eventName: 'pull_request', ref: 'refs/pull/486/merge', sha: proposedMerge, payload: prPayload });
    pr.number = versionPR.number;
    pr.head.ref = inputs.versionPrBranch;
    currentHead(amended);
    io.paginate.mockResolvedValue([{ filename: '.contractual/release.json', status: 'modified' }]);
    runtime.inspect.mockResolvedValue(inspection());
    runtime.check.mockResolvedValue(result([], [], amended));
    await check({ autoChangeset: true });
    expect(runtime.createChangeset).not.toHaveBeenCalled();
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it('surfaces organization policy denial and never merges, tags or uploads instead', async () => {
    proposal();
    pulls.create.mockRejectedValue(Object.assign(new Error('organization prohibits PR creation'), { status: 403 }));
    await expect(release()).rejects.toThrow('organization prohibits PR creation');
    expect(pulls.merge).not.toHaveBeenCalled();
    expect(git.createRef).not.toHaveBeenCalled();
    expect(git.updateRef).not.toHaveBeenCalled();
    for (const push of pushes()) {
      expect(push.split(' ').slice(-2)).toEqual(['origin', 'HEAD:refs/heads/' + inputs.versionPrBranch]);
    }
    expect(io.exec).not.toHaveBeenCalled();
    expect(output('version-pr-url')).toBeUndefined();
    noPublication();
  });

  it('supplies both verified associations including an amendment, omits guesses and retains Orders', async () => {
    proposal();
    const candidate = {
      ...inspection(intent('major'), ordersIntent),
      associations: [
        { ...sources[0], contract, verified: true },
        { ...sources[1], contract, verified: true, amendment: true },
        { number: 489, landedSha: head, contract, verified: false },
      ],
    };
    runtime.inspect.mockResolvedValue(candidate);
    await release();
    expect(pulls.create.mock.calls[0][0].body).toContain('orders-api');
    expect(runtime.version).toHaveBeenCalledWith(expect.objectContaining({
      sources: { [contract]: sources, 'orders-api': [] },
    }), expect.anything());
  });

  it('requests one bare group tag at the full approval commit without package delivery', async () => {
    approvedRecord();
    await release();
    expect.soft(output('release-id')).toBe(releaseId);
    expect.soft(io.exec.mock.calls.filter(([, args]) => args[0] === 'tag')).toEqual([
      ['git', ['tag', '-a', releaseId, approvalSha, '-m', expect.any(String)]],
    ]);
    expect.soft(pushes()).toEqual(['git push origin ' + releaseId]);
    noPublication();
  });

  it.each([
    { condition: 'forged by an untrusted PR', event: 'pull_request', sourceSha: approvalSha,
      sourceRepository: 'contributor/platform', reason: /report (?:is |was )?(?:untrusted|forged)/i },
    { condition: 'stale after a newer revision', event: 'push', sourceSha: mergeBase,
      sourceRepository: repository, reason: /report (?:is |was )?(?:stale|outdated|from an older revision)/i },
  ])('does not accept an approval report $condition', async ({ event, sourceSha, sourceRepository, reason }) => {
    approvedRecord(false);
    const unverified = {
      ...inspection(), report: { ...run, event, sourceSha, sourceRepository, approvalSha, releaseId, approved: true },
    };
    runtime.inspect.mockResolvedValue(unverified);
    // Ignore neutral progress messages such as "checking for stale reports".
    const refusesApproval = (message: string) =>
      reason.test(message) ||
      /(?:missing|unverified|no|invalid|unconfirmed|cannot verify) (?:git )?approval\b/i.test(message) ||
      /(?:report|approval) (?:is |was )?(?:rejected|refused|ignored|denied|not verified|not introduced)\b/i.test(message) ||
      /(?:reject|refus|ignor|block|deni)\w* (?:the |this )?(?:stale |forged |untrusted )?(?:report|approval)\b/i.test(message);
    const rejection = await release().then(() => '', (error: unknown) => {
      if (!(error instanceof Error) || error instanceof TypeError || !refusesApproval(error.message)) throw error;
      return error.message;
    });
    expect(output('release-id')).toBeUndefined();
    expect(output('release-created')).not.toBe('true');
    expect(io.exec).not.toHaveBeenCalledWith('git', expect.arrayContaining(['tag']));
    noPush();
    noPublication();
    // An unrelated no-op or transport failure is not evidence of a refusal.
    const diagnostics = [
      rejection, ...core.setFailed.mock.calls.flat(), ...core.error.mock.calls.flat(),
      ...core.warning.mock.calls.flat(), ...core.info.mock.calls.flat(), ...core.summary.addRaw.mock.calls.flat(),
      ...(output('report-path') ? [JSON.stringify(report().errors)] : []),
    ].filter((message): message is string => typeof message === 'string');
    expect(diagnostics.some(refusesApproval),
      'expected a refusal of the report or unverified Git approval, received: ' + diagnostics.join('\n')).toBe(true);
  });
});

describe('W6 • workflow evidence from existing modes', () => {
  it('includes both comparisons, a linked location and check outputs in the pr-check evidence', async () => {
    runtime.check.mockResolvedValue(result([compatible], [combined]));
    await check();
    expect(core.setFailed).toHaveBeenCalled();
    for (const key of ['has-changes', 'has-breaking', 'has-pr-breaking', 'changeset-created']) {
      expect.soft(output(key), key).toEqual(expect.stringMatching(/^(true|false)$/));
    }
    const data = expectEvidence('pr-check', head);
    const json = JSON.stringify(data);
    for (const value of [mergeBase, head, lastApproval, proposedMerge, contract, 'GET /refunds', 'openapi.yaml', '#L42']) {
      expect(json).toContain(value);
    }
    expect(data.errors.length).toBeGreaterThan(0);
  });

  it('exposes proposal and approval outputs at their applicable release stages', async () => {
    proposal();
    await release(mergeBase);
    expect(output('version-pr-url')).toBe(versionPR.html_url);
    expect.soft(output('source-sha'), 'proposal source-sha').toBe(mergeBase);
    expect.soft(output('report-path'), 'proposal report-path').toEqual(expect.stringMatching(/\S/));
    expect.soft(core.summary.write, 'proposal job summary').toHaveBeenCalled();
    if (output('report-path')) expect(JSON.stringify(expectEvidence('release', mergeBase))).toContain(versionPR.html_url);
    vi.clearAllMocks();
    runtime.inspect.mockResolvedValue(inspection());
    approvedRecord();
    await release();
    expect.soft(output('release-id'), 'approval release-id').toBe(releaseId);
    // The precise event that sets release-created is still open.
    expect.soft(output('release-created'), 'approval release-created').toEqual(expect.stringMatching(/^(true|false)$/));
    const data = expectEvidence('release', approvalSha);
    expect(data).toMatchObject({ approvalSha, releaseId });
    expect(JSON.stringify(data)).toContain(contract);
  });
});

it('W7 [control] declines repository Latest at the actual GitHub Release API boundary', async () => {
  const url = repoUrl + '/releases/tag/' + releaseId;
  repos.getReleaseByTag.mockRejectedValue({ status: 404 });
  repos.createRelease.mockResolvedValue({ data: { id: 79, html_url: url } });
  const release = await createRelease(github.getOctokit('fixture'), github.context, {
    tagName: releaseId, releaseName: 'Payments and Orders', body: 'Orders needs a retry', prerelease: false,
  });
  expect(release).toEqual({ id: 79, url });
  expect(repos.createRelease).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    tag_name: releaseId, make_latest: 'false',
  }));
});
