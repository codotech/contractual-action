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

function initFixture(cwd: string) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Contractual fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(cwd, '.contractual', 'changesets'), { recursive: true });
  mkdirSync(join(cwd, '.contractual', 'snapshots'), { recursive: true });
  writeFileSync(join(cwd, '.contractual', 'versions.json'), JSON.stringify({
    'payments-api': { version: '2.4.0', released: '2026-01-01T00:00:00Z' },
  }));
  writeFileSync(join(cwd, 'contractual.yaml'),
    'contracts:\n  - name: payments-api\n    type: openapi\n    path: openapi.json\n    lint: false\n');
  return git;
}

// The target and feature independently remove the same route. A comparison
// against the target tip or the working copy would miss the regression.
export function divergedHistory(cwd: string) {
  const git = initFixture(cwd);
  const doc = (withRoute: boolean) => JSON.stringify({
    openapi: '3.1.0', info: { title: 'Payments', version: '2.4.0' },
    paths: withRoute ? { '/legacy-payments': { get: { responses: { 200: { description: 'OK' } } } } } : {},
  });
  const file = join(cwd, 'openapi.json');
  writeFileSync(join(cwd, '.contractual', 'snapshots', 'payments-api.json'), doc(true));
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

// Both endpoints return the same component. Restoring the type must preserve
// the independently added endpoint and change the minimum bump to minor.
export function paymentRevisions(cwd: string) {
  const git = initFixture(cwd);
  const api = (wide: boolean, refunds: boolean) => {
    const response = { get: { responses: { 200: { description: 'OK', content: {
      'application/json': { schema: { $ref: '#/components/schemas/Payment' } },
    } } } } };
    const doc = {
      openapi: '3.1.0', info: { title: 'Payments', version: '2.4.0' },
      paths: {
        '/payments': response, '/latest-payment': response,
        ...(refunds ? { '/refunds': { get: { responses: { 200: { description: 'OK' } } } } } : {}),
      },
      components: { schemas: { Payment: {
        type: 'object', required: ['id'], properties: { id: { type: wide ? ['integer', 'string'] : 'integer' } },
      } } },
    };
    writeFileSync(join(cwd, 'openapi.json'), JSON.stringify(doc));
    git('add', '.');
    git('commit', '-qm', wide ? 'widen response' : 'integer response');
    return git('rev-parse', 'HEAD');
  };
  const baseSha = api(false, false);
  const proposal = (headSha: string) => ({
    baseSha, headSha,
    proposedMergeSha: git('commit-tree', headSha + '^{tree}', '-p', baseSha, '-p', headSha, '-m', 'test merge'),
  });
  git('switch', '-q', '-c', 'feature');
  const broken = proposal(api(true, true));
  const repaired = proposal(api(false, true));
  return { broken, repaired };
}
