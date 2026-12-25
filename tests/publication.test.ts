import { expect, it, vi } from 'vitest';
import { publicationResult, selectApprovals } from '../src/modes/publish.js';

const approvalSha = 'e'.repeat(40);
const identity = { releaseId: 'eeeeeee-slow-quiet-day', approvalSha };
const approval = { ...identity, complete: false, tag: true };
const history = { branch: 'main', trusted: true, approvals: [approval] };

it('rejects untrusted, ambiguous and mixed requests before verification', async () => {
  const verify = vi.fn(async () => true);
  const git = { ...history, verify };
  const event = { trigger: 'manual' as const, ...identity };
  const conflict = { ...approval, approvalSha: 'eeeeeee'.padEnd(40, 'f') };
  expect((await selectApprovals(event, { ...git, trusted: false })).selected).toEqual([]);
  expect((await selectApprovals({ ...event, allPending: true }, git)).selected).toEqual([]);
  expect((await selectApprovals({ trigger: 'tag', tag: identity.releaseId },
    { ...git, approvals: [approval, conflict] })).selected).toEqual([]);
  expect((await selectApprovals({ trigger: 'manual', allPending: true },
    { ...git, approvals: [approval, approval] })).selected).toEqual([]);
  expect(verify).not.toHaveBeenCalled();
});

it('rejects inconsistent release IDs even when the supplied history has the same inconsistency', async () => {
  const invalid = { ...approval, releaseId: 'fffffff-slow-quiet-day' };
  const verify = vi.fn(async () => true);
  const { selected } = await selectApprovals({ trigger: 'manual', ...identity, releaseId: invalid.releaseId },
    { ...history, approvals: [invalid], verify });
  expect(selected).toEqual([]);
  expect(verify).not.toHaveBeenCalled();
});

const member = { name: '@org/api', version: '2.0.0', verified: true, newlyUploaded: true };
const result = {
  ...identity, sourceSha: approvalSha, mode: 'publish' as const, repository: 'org/producer',
  runId: 32, attempt: 2, deliveries: [member], requiredGitHubOperationsSucceeded: true,
};

it('keeps a required GitHub failure independent of verified registry uploads', () => {
  const report = publicationResult({ ...result, requiredGitHubOperationsSucceeded: false });
  expect(report.failed).toBe(true);
  expect(report.outputs.published).toBe('true');
  expect(report.outputs['publish-status']).toBe('partial');
});

it('omits unconfirmed uploads and masks credentials in registry errors', () => {
  const error = 'http://user:password@registry.example/ failed with private-token';
  const output = publicationResult({
    ...result, deliveries: [{ ...member, error, verified: false }],
  }, ['private-token']);
  expect(output.failed).toBe(true);
  expect(output.outputs['published-packages']).toBe('[]');
  expect(output.outputs.published).toBe('false');
  expect(JSON.stringify(output)).not.toMatch(/password|private-token/);
});

it('rejects duplicate package evidence and unrelated source revisions', () => {
  expect(() => publicationResult({ ...result, deliveries: [member, member] })).toThrow(/duplicate/);
  expect(() => publicationResult({ ...result, sourceSha: 'c'.repeat(40) })).toThrow(/approval/);
});
