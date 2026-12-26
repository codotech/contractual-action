import { describe, it, expect, vi } from 'vitest';
import { groups, marker, project, render, upsert } from '../review/report.mjs';

const revisions = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), proposedMergeSha: 'c'.repeat(40) };
const event = { ...revisions, repository: 'org/service', number: 7, runId: '42', attempt: '1' };
const build = { core: 'd'.repeat(40), digest: 'e'.repeat(64), mergeBase: revisions.baseSha };
const approved = 'f'.repeat(40);
const file = '.contractual/contracts/api/openapi.yaml';

function fixture() {
  const findings = ['/payments', '/latest'].map(route => ({
    scope: 'pr', operation: 'GET ' + route, path: '/paths/' + route + '/get/responses/200',
    contract: 'api', severity: 'breaking', category: 'type-widened', message: 'PRIVATE RAW MESSAGE',
    after: { file, sha: event.headSha, pointer: '/components/schemas/Payment/properties/id/type', line: 29 },
  }));
  const previous = {
    scope: 'cumulative', operation: 'GET /legacy', path: '/paths/~1legacy',
    contract: 'api', severity: 'breaking', category: 'path-removed',
    before: { file, sha: approved, pointer: '/paths/~1legacy', line: 5 },
  };
  return {
    protocolVersion: 1, revisions, repository: event.repository, errors: [], lintStatus: 'not-run',
    pr: { from: build.mergeBase, to: event.headSha, results: [{ contract: 'api', summary: { breaking: 2 }, changes: [{}, {}] }] },
    cumulative: {
      baselines: { api: { version: '2.4.0', sha: approved } }, to: event.proposedMergeSha,
      results: [{ contract: 'api', summary: { breaking: 1 }, changes: [{}] }],
    },
    decisions: { api: { prior: '2.4.0', next: '3.0.0', minimum: 'major', requested: 'major', status: 'covered',
      freshIntent: true, prBreaking: true, gateFailed: true } },
    findings: [...findings, previous],
  };
}

describe('review feedback', () => {
  it('keeps strict policy separate from version intent and groups shared locations', () => {
    const report = project(fixture(), event, build);
    expect(report.failed).toBe(true);
    expect(JSON.stringify(report)).not.toContain('PRIVATE RAW MESSAGE');
    expect(groups(report)).toEqual([{ file, line: 29, message: expect.stringContaining('GET /payments, GET /latest') }]);
    expect(render(report, 'url')).toContain('/blob/' + approved + '/' + file + '#L5');
  });

  it('passes a compatible PR when the approved API still has a cumulative break', () => {
    const raw = fixture();
    raw.findings = raw.findings.filter(f => f.scope !== 'pr');
    raw.pr.results = [];
    Object.assign(raw.decisions.api, { prBreaking: false, gateFailed: false });
    const report = project(raw, event, build);
    expect(report).toMatchObject({ failed: false, hasBreaking: true, hasPrBreaking: false });
    expect(groups(report)).toEqual([]);
    Object.assign(raw.decisions.api, { status: 'missing-pr-intent', freshIntent: false });
    expect(project(raw, event, build).failed).toBe(true);
  });

  it('rejects stale, missing and inconsistent evidence', () => {
    const raw = fixture();
    expect(() => project({ ...raw, errors: [{}] }, event, build)).toThrow();
    expect(() => project({ ...raw, cumulative: undefined }, event, build)).toThrow();
    expect(() => project({ ...raw, findings: [] }, event, build)).toThrow();
    expect(() => project(raw, { ...event, headSha: approved }, build)).toThrow();
    raw.decisions.api.gateFailed = false;
    expect(() => project(raw, event, build)).toThrow();
  });

  it('updates only the marked bot comment, and never writes to a stale head or base', async () => {
    const report = project(fixture(), event, build);
    const repo = { full_name: event.repository };
    const live = { state: 'open', head: { repo, sha: event.headSha }, base: { repo, sha: event.baseSha } };
    const api = vi.fn(async (path: string) => {
      if (path.startsWith('issues/7/comments?')) return [
        { id: 1, user: { login: 'user', type: 'User' }, body: marker + '\n' },
        { id: 2, user: { login: 'github-actions[bot]', type: 'Bot' }, body: marker + '\nold' },
      ];
      if (path === 'pulls/7') return live;
      return { id: 2 };
    });
    expect(await upsert(report, 'url', api)).toBe(2);
    expect(api).toHaveBeenLastCalledWith('issues/comments/2', 'PATCH', expect.anything());
    for (const field of ['headSha', 'baseSha']) {
      api.mockClear();
      await expect(upsert({ ...report, [field]: approved }, 'url', api)).rejects.toThrow(/Stale/);
      expect(api).toHaveBeenCalledTimes(2);
    }
  });
});
