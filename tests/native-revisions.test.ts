import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NativeRuntime } from '../src/runtime/native.js';
import { assertRevisionEvidence, checkRevisions, divergedHistory, verifyCandidate } from './support/revision-candidate.js';

const candidate = process.env.CONTRACTUAL_TEST_REVISION_CLI;
const digest = process.env.CONTRACTUAL_TEST_REVISION_SHA256;

describe('native revision candidate', () => {
  let cwd: string;
  beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'contractual-revisions-')); });
  afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });

  it('rejects unpinned and mismatched executables before invoking them', () => {
    const file = join(cwd, 'candidate');
    writeFileSync(file, 'different bytes');
    expect(() => verifyCandidate('contractual', '')).toThrow(/absolute/);
    expect(() => verifyCandidate(file, '')).toThrow(/SHA-256/);
    expect(() => verifyCandidate(file, '0'.repeat(64))).toThrow(/digest mismatch/);
  });

  it('rejects legacy and stale evidence even when no changes were reported', () => {
    const history = divergedHistory(cwd);
    expect(() => assertRevisionEvidence({ diffResults: [] }, history)).toThrow(/protocol v1/);
    const stale = { ...history.revisions, headSha: history.from };
    expect(() => assertRevisionEvidence({ protocolVersion: 1, revisions: stale }, history)).toThrow(/Stale/);
  });

  it.skipIf(candidate === undefined && digest === undefined)('checks real Git objects with the pinned CLI', async () => {
    const binary = verifyCandidate(candidate ?? '', digest ?? '');
    const history = divergedHistory(cwd);
    const runtime = new NativeRuntime(binary, cwd);
    const inspection = await runtime.inspect();
    expect(inspection.config.contracts.map(c => c.name)).toEqual(['payments-api']);
    // The dirty checkout matches its snapshot. The feature commit does not.
    expect((await runtime.check()).diffResults).toEqual([]);
    const report = checkRevisions(binary, cwd, history.revisions);
    assertRevisionEvidence(report, history);
    const mismatch = checkRevisions(binary, cwd, { ...history.revisions, baseSha: history.from });
    expect(mismatch.pr).toBeUndefined();
    expect(mismatch.errors).toContainEqual(expect.objectContaining({ scope: 'pr', code: 'revision-mismatch' }));
  });
});
