import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export function verifyCandidate(file: string, digest: string) {
  assert(isAbsolute(file), 'Expected an absolute CLI path');
  assert.match(digest, /^[0-9a-f]{64}$/, 'Expected a pinned CLI SHA-256');
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
  assert.equal(actual, digest, 'CLI digest mismatch');
  return file;
}

// The target and feature independently remove the same route. A comparison
// against the target tip or the working copy would miss the regression.
export function divergedHistory(cwd: string) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Contractual fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const doc = (withRoute: boolean) => JSON.stringify({
    openapi: '3.1.0', info: { title: 'Payments', version: '2.4.0' },
    paths: withRoute ? { '/legacy-payments': { get: { responses: { 200: { description: 'OK' } } } } } : {},
  });
  const file = join(cwd, 'openapi.json');
  mkdirSync(join(cwd, '.contractual', 'changesets'), { recursive: true });
  mkdirSync(join(cwd, '.contractual', 'snapshots'), { recursive: true });
  writeFileSync(join(cwd, '.contractual', 'snapshots', 'payments-api.json'), doc(true));
  writeFileSync(join(cwd, '.contractual', 'versions.json'), JSON.stringify({
    'payments-api': { version: '2.4.0', released: '2026-01-01T00:00:00Z' },
  }));
  writeFileSync(join(cwd, 'contractual.yaml'),
    'contracts:\n  - name: payments-api\n    type: openapi\n    path: openapi.json\n    lint: false\n');
  writeFileSync(file, doc(true));
  git('add', '.');
  git('commit', '-qm', 'initial API');
  const from = git('rev-parse', 'HEAD');
  writeFileSync(file, doc(false));
  git('commit', '-qam', 'target drops legacy route');
  const baseSha = git('rev-parse', 'HEAD');
  git('switch', '-q', '-c', 'feature', from);
  writeFileSync(file, doc(false));
  git('commit', '-qam', 'feature drops legacy route');
  const headSha = git('rev-parse', 'HEAD');
  const proposedMergeSha = git('commit-tree', 'HEAD^{tree}', '-p', baseSha, '-p', headSha, '-m', 'test merge');
  writeFileSync(file, doc(true));
  return { from, revisions: { baseSha, headSha, proposedMergeSha } };
}

type History = ReturnType<typeof divergedHistory>;

// Only this test sends the experimental protocol. No release operations or
// environment-controlled candidate selection in the distributed Action.
export function checkRevisions(binary: string, cwd: string, revisions: History['revisions']) {
  return JSON.parse(execFileSync(binary, ['action', 'check'], {
    cwd, encoding: 'utf8', input: JSON.stringify({ protocolVersion: 1, ...revisions }),
  }));
}

export function assertRevisionEvidence(report: ReturnType<typeof checkRevisions>, history: History) {
  assert.equal(report.protocolVersion, 1, 'Missing revision protocol v1');
  assert.deepEqual(report.revisions, history.revisions, 'Stale event revisions');
  assert.equal(report.pr?.from, history.from, 'Incorrect merge base');
  assert.equal(report.pr.to, history.revisions.headSha);
  const [payment] = report.pr.results;
  assert.equal(report.pr.results.length, 1);
  assert.equal(payment.contract, 'payments-api');
  assert.equal(payment.summary.breaking, 1);
  assert.equal(payment.suggestedBump, 'major');
  assert.equal(payment.changes[0].severity, 'breaking');
  assert.equal(payment.changes[0].path, '/paths/~1legacy-payments');
  // This is a partial protocol probe. Neither lint nor cumulative impact
  // has been evaluated. Losing that diagnostic must fail the probe.
  assert.equal(report.lintStatus, 'not-run');
  assert.equal(report.cumulative, undefined);
  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].scope, 'cumulative');
  assert.equal(report.errors[0].code, 'approval-unavailable');
}
