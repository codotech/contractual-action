import { describe, expect, it, vi } from 'vitest';
import { finalizePublication, type PublicationHandoff } from '../src/modes/publication-finalization.js';

const sourceSha = 'a'.repeat(40);
const run = {
  repository: 'demo/platform', runId: 136, attempt: 2, mode: 'publish' as const,
  sourceSha, approvalSha: sourceSha, releaseId: 'aaaaaaa-quiet-red-road',
};
const item = { name: '@demo/ledger', version: '1.0.1' };
const archive = { name: 'demo-ledger-1.0.1.tgz', bytes: Buffer.from('approved bytes'), package: item, audience: 'same' };
const delivered = { ...item, verified: true, newlyUploaded: true };
const report = { ...run, deliveries: [delivered], requiredGitHubOperationsSucceeded: true };

function input(): PublicationHandoff {
  return {
    run, approvedPackages: [item], gitOnly: [], archives: [archive], report,
    verifyApproval: vi.fn(async () => true), verifyArchive: vi.fn(async () => true),
    features: { release: true, comments: true },
  };
}

describe('Publish job boundary', () => {
  it.each([
    { repository: 'other/project' }, { runId: 1 }, { sourceSha: 'b'.repeat(40) },
    { deliveries: [delivered, delivered] }, { deliveries: [{ ...delivered, version: '3.0.0' }] },
  ])('refuses mismatched evidence %j', async mismatch => {
    const handoff = input();
    const result = await finalizePublication({ ...handoff, report: { ...report, ...mismatch } });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.verifiedUploads).toEqual([]);
    expect(result.attachments).toEqual([]);
    expect(result.creates).toEqual([]);
    expect(handoff.verifyArchive).not.toHaveBeenCalled();
  });

  it('withholds package details when the download audience is unknown', async () => {
    const result = await finalizePublication({ ...input(), archives: [{ ...archive, audience: 'unknown' }] });
    expect(result.attachments).toEqual([]);
    expect(result.notes).not.toContain('ledger');
    expect(result.verifiedUploads).toEqual([item]);
  });

  it('refuses a release for a different group', async () => {
    const result = await finalizePublication({
      ...input(), release: { id: 1, title: 'Other', url: 'https://github.com/demo/platform/releases/tag/other',
        body: 'Other release', immutable: false, latest: false },
    });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.updates).toEqual([]);
    expect(result.attachments).toEqual([]);
  });

  it('does not infer registry verification from a valid archive after delivery failed', async () => {
    const result = await finalizePublication({
      ...input(), report: { ...report, deliveries: [{ ...delivered, error: 'conflict' }] },
    });
    expect(result.notes).toContain('Registry unresolved');
    expect(result.attachments).toHaveLength(1);
    expect(result.verifiedUploads).toEqual([]);
  });

  it('does not overwrite human edits when download verification fails', async () => {
    const result = await finalizePublication({
      ...input(), verifyArchive: () => false,
      release: { id: 4, title: 'Ledger', url: 'https://github.com/demo/platform/releases/tag/' + run.releaseId,
        body: 'Read this!', immutable: false, latest: false },
    });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.updates).toEqual([]);
    expect(result.verifiedUploads).toEqual([]);
  });

  it('never offers another version or a loose schema as an attachment', async () => {
    const result = await finalizePublication({ ...input(), archives: [
      { ...archive, package: { ...item, version: '2.0.0' } }, { ...archive, name: 'openapi.yaml' },
    ] });
    expect(result.attachments).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('preserves registry delivery on a rejected comment and requests only comment permissions', async () => {
    const updateComment = vi.fn().mockRejectedValue(new Error('raw API failure'));
    const result = await finalizePublication({
      ...input(), features: { comments: true, release: false }, updateComment,
      comments: [{ id: 1, number: 24, body: '<!-- contractual-bot -->\nPassed', accessible: true }],
      sources: { ledger: [{ number: 24, landedSha: sourceSha }] },
    });
    expect(result.jobs.finalization.permissions).toEqual({ 'pull-requests': 'write' });
    expect(updateComment).toHaveBeenCalledOnce();
    expect(result.feedback).toEqual([{ number: 24, error: 'Comment update failed.' }]);
    expect(result.verifiedUploads).toEqual([item]);
    expect(result.creates).toEqual([]);
    expect(result.attachments).toEqual([]);
  });

  it('leaves an immutable announcement untouched, including assets', async () => {
    const result = await finalizePublication({
      ...input(), release: { id: 37, title: 'Ledger', url: 'https://github.com/demo/platform/releases/tag/' + run.releaseId,
        latest: true, immutable: true, body: 'Edited by release manager.' },
    });
    expect(result.updates).toEqual([]);
    expect(result.attachments).toEqual([]);
    expect(result.notes).not.toContain(archive.name);
  });
});
