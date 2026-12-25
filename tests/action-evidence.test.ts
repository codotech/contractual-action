import { beforeEach, expect, it, vi } from 'vitest';
import { writeReport } from '../src/report.js';
import type { Inspection } from '../src/runtime/contractual.js';
import { NativeRuntime } from '../src/runtime/native.js';
import type { ActionInputs } from '../src/types.js';

const io = vi.hoisted(() => ({
  base: 'a'.repeat(40), head: 'b'.repeat(40), merge: 'c'.repeat(40),
  cli: vi.fn(), git: vi.fn(), writeFile: vi.fn(), output: vi.fn(), summary: vi.fn(),
}));
vi.mock('@actions/github', () => ({ context: {
  runId: 123, runAttempt: 2, eventName: 'pull_request', sha: io.merge,
  repo: { owner: 'org', repo: 'project' }, serverUrl: 'https://github.com',
  payload: { pull_request: { base: { sha: io.base }, head: { sha: io.head } } },
} }));
vi.mock('@actions/core', () => ({
  setOutput: io.output, summary: { addRaw: io.summary, write: vi.fn() },
}));
vi.mock('node:fs/promises', () => ({ writeFile: io.writeFile }));
vi.mock('node:child_process', () => ({ spawnSync: io.cli, execFileSync: io.git }));

const inputs = { mode: 'pr-check', githubToken: 'private-token', syncVersion: true } as ActionInputs;
const runtime = new NativeRuntime('/verified', '/checkout');
beforeEach(() => {
  vi.resetAllMocks();
  io.summary.mockReturnThis();
});

it('writes a private report with runner metadata and masks credentials outside the logs', async () => {
  const detail = 'private-token https://user:password@example.com/path Authorization: Bearer other-key';
  await writeReport(inputs, io.head, { errors: [{ message: detail }], sourceSha: io.base }, detail);
  const [path, json, options] = io.writeFile.mock.calls[0];
  expect(options).toMatchObject({ mode: 0o600, flag: 'wx' });
  expect(io.output).toHaveBeenCalledWith('report-path', path);
  expect(JSON.parse(json)).toMatchObject({ repository: 'org/project', runId: 123, attempt: 2, sourceSha: io.head });
  expect(json + io.summary.mock.calls[0][0]).not.toMatch(/private-token|password|other-key/);
});

it('passes event revisions without inventing a PR comparison from a legacy response', async () => {
  const response = { lintResults: [], diffResults: [] };
  io.cli.mockReturnValue({ status: 0, stderr: '', stdout: JSON.stringify(response) });
  expect(await runtime.check()).toEqual(response);
  expect(io.cli).toHaveBeenCalledWith('/verified', ['action', 'check'], expect.objectContaining({
    shell: false, input: JSON.stringify({ baseSha: io.base, headSha: io.head, proposedMergeSha: io.merge }),
  }));
});

it('requires workflow permission and full IDs before fetching from the workflow repository', async () => {
  const history = { missing: [io.base], canFetch: true };
  io.cli.mockReturnValue({ status: 0, stderr: '', stdout: JSON.stringify({ history }) });
  expect((await runtime.check()).history?.canFetch).toBe(false);
  await expect(runtime.fetchHistory([io.base])).rejects.toThrow(/disabled/);
  const enabled = new NativeRuntime('/verified', '/checkout', true);
  await expect(enabled.fetchHistory(['--unexpected'])).rejects.toThrow(/full commit/);
  expect(io.git).not.toHaveBeenCalled();
  io.git.mockReturnValue('true');
  await enabled.fetchHistory([io.base]);
  expect(io.git).toHaveBeenLastCalledWith('git', expect.arrayContaining([
    'fetch', '--no-tags', '--unshallow', 'https://github.com/org/project.git', io.base,
  ]), expect.anything());
});

it('only sends sources to engines participating in source attribution', async () => {
  io.cli.mockReturnValue({ status: 0, stderr: '', stdout: '{"bumps":[]}' });
  const sources = { orders: [{ number: 13, landedSha: io.base }] };
  const inspection: Inspection = {
    sources, changesets: [],
    config: {
      configPath: '/checkout/contractual.json', configDir: '/checkout', contracts: [],
      changeset: { requireOnPR: true },
    },
  };
  await runtime.version(inspection, inputs);
  await runtime.version({ ...inspection, associations: [] }, inputs);
  expect(io.cli.mock.calls.map(([, , options]) => JSON.parse(options.input))).toEqual([
    { syncVersion: true }, { syncVersion: true, sources },
  ]);
});
