import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as github from '@actions/github';
import { commitChangeset } from '../src/github/commits.js';
import { assessComparisons } from '../src/modes/pr-policy.js';
import { runPRCheck } from '../src/modes/pr-check.js';
import type { ActionInputs } from '../src/types.js';
import type { ContractualRuntime } from '../src/runtime/contractual.js';

const io = vi.hoisted(() => {
  const repository = { full_name: 'demo/contracts', default_branch: 'main' };
  const head = { sha: 'a'.repeat(40), ref: 'feature', repo: repository };
  return {
    context: {
      eventName: 'pull_request', sha: 'b'.repeat(40), repo: { owner: 'demo', repo: 'contracts' },
      payload: { repository, pull_request: { number: 1, head, base: { sha: 'c'.repeat(40) } } },
    },
    get: vi.fn(), git: vi.fn(), write: vi.fn(), stat: vi.fn(), setFailed: vi.fn(),
  };
});
vi.mock('@actions/github', () => ({
  context: io.context, getOctokit: () => ({ rest: { pulls: { get: io.get } } }),
}));
vi.mock('node:child_process', () => ({ execFileSync: io.git }));
vi.mock('node:fs', () => ({ lstatSync: io.stat, mkdirSync: vi.fn(), writeFileSync: io.write }));
vi.mock('../src/runtime/bundled.js', () => ({ bundledRuntime: undefined }));
vi.mock('../src/github/comments.js', () => ({ postOrUpdateComment: vi.fn() }));
vi.mock('../src/report.js', () => ({ writeReport: vi.fn(), redact: (_inputs: unknown, message: string) => message }));
vi.mock('@actions/core', () => ({ setFailed: io.setFailed, setOutput: vi.fn() }));

const { head, base } = io.context.payload.pull_request;
const octokit = github.getOctokit('fixture');
const changeset = { directory: '.contractual/changesets', filename: 'one.md', content: 'new intent', octokit };

beforeEach(() => {
  vi.resetAllMocks();
  base.sha = 'c'.repeat(40);
  head.sha = 'a'.repeat(40);
  io.context.sha = 'b'.repeat(40);
  io.get.mockResolvedValue({ data: { head: { ...head }, base } });
  io.git.mockImplementation((_exe, [cmd]) => cmd === 'rev-parse' ? head.sha : '');
});

describe('PR write safety', () => {
  it.each(['unrelated checkout', 'zero base', 'zero head', 'zero merge'])(
    'rejects %s before inspecting project files or generating intent', async condition => {
      if (condition === 'unrelated checkout') io.git.mockReturnValue('d'.repeat(40));
      if (condition === 'zero base') base.sha = '0'.repeat(40);
      if (condition === 'zero head') head.sha = '0'.repeat(40);
      if (condition === 'zero merge') io.context.sha = '0'.repeat(40);
      const inspect = vi.fn();
      const check = vi.fn();
      await runPRCheck({ githubToken: 'fixture' } as ActionInputs, { inspect, check } as unknown as ContractualRuntime);
      expect(io.setFailed).toHaveBeenCalledWith(expect.stringMatching(/checkout|commit IDs/));
      expect(inspect).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
      expect(io.write).not.toHaveBeenCalled();
    },
  );

  it('permits the proposed merge checkout and verifies it before inspection', async () => {
    io.git.mockReturnValue(io.context.sha);
    const inspect = vi.fn().mockRejectedValue(new Error('project diagnostic'));
    await runPRCheck({ githubToken: 'fixture' } as ActionInputs, { inspect } as unknown as ContractualRuntime);
    expect(io.git).toHaveBeenCalledExactlyOnceWith('git', ['rev-parse', 'HEAD'], expect.anything());
    expect(io.git).toHaveBeenCalledBefore(inspect);
    expect(io.setFailed).toHaveBeenCalledWith('project diagnostic');
  });

  it.each(['untrusted repository', 'wrong checkout', 'dirty index', 'symlink', 'invalid filename'])(
    'refuses to write with %s', async condition => {
      if (condition === 'untrusted repository') {
        io.get.mockResolvedValue({ data: { base, head: { ...head, repo: { full_name: 'untrusted/contracts' } } } });
      }
      if (condition === 'wrong checkout') io.git.mockReturnValue(io.context.sha);
      if (condition === 'dirty index') {
        io.git.mockImplementation((_exe, [cmd]) => {
          if (cmd === 'diff') throw new Error('staged changes');
          return cmd === 'rev-parse' ? head.sha : '';
        });
      }
      if (condition === 'symlink') io.stat.mockReturnValue({ isSymbolicLink: () => true });
      const filename = condition === 'invalid filename' ? '../outside.md' : changeset.filename;
      await expect(commitChangeset({ ...changeset, filename })).rejects.toThrow();
      expect(io.write).not.toHaveBeenCalled();
      expect(io.git.mock.calls.map(([, args]) => args[0])).not.toContain('push');
    },
  );

  it('rejects a commit whose parent is not the checked head before pushing', async () => {
    io.git.mockImplementation((_exe, [cmd]) => {
      if (cmd === 'rev-parse') return head.sha;
      if (cmd === 'rev-list') return 'e'.repeat(40) + ' ' + io.context.sha;
      return '';
    });
    await expect(commitChangeset(changeset)).rejects.toThrow(/direct child/);
    expect(io.git.mock.calls.map(([, args]) => args[0])).not.toContain('push');
  });

  it('refuses PR-provided custom commands before invoking the checker', async () => {
    const contract = { name: 'orders', lint: 'custom {spec}' };
    const check = vi.fn();
    const inspect = vi.fn().mockResolvedValue({ config: { contracts: [contract] } });
    await runPRCheck({ githubToken: 'fixture' } as ActionInputs, { inspect, check } as unknown as ContractualRuntime);
    expect(check).not.toHaveBeenCalled();
    expect(io.setFailed).toHaveBeenCalledWith(expect.stringMatching(/custom commands/i));
  });
});

it('does not silently substitute snapshot results for a mismatched or missing PR comparison', () => {
  const cumulative = { from: 'c'.repeat(40), to: io.context.sha, results: [] };
  for (const pr of [undefined, { ...cumulative, to: 'd'.repeat(40) }]) {
    const result = assessComparisons({ lintResults: [], diffResults: [], cumulative, pr }, head.sha, io.context.sha);
    expect(result.prBreaking).toBeUndefined();
    expect(result.cumulativeBreaking).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ scope: 'pr' }));
  }
});
