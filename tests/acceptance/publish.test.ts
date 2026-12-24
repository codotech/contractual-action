import { describe, expect, it, vi } from 'vitest';
import { approvalSha, orders, payments, releaseId, repoUrl, run, sources, versionPR } from './acme.js';

// Proposed *production* boundary. Load lazily so a missing module does not mask
// failures in other modes. Never catch implementation or dependency errors.
const modules = import.meta.glob<Publish>('../../src/modes/publish.ts');
async function decision<K extends keyof Publish>(name: K): Promise<Publish[K]> {
  const load = modules['../../src/modes/publish.ts'];
  expect(load, 'Unbound acceptance case: src/modes/publish.ts#' + name).toBeTypeOf('function');
  const implementation = await load();
  expect(implementation[name], 'Missing production export: ' + name).toBeTypeOf('function');
  return implementation[name];
}

type Identity = { releaseId: string; approvalSha: string };
type Approval = Identity & { tag: boolean; complete: boolean };
type Selection = {
  trigger: 'tag' | 'manual' | 'automatic';
  tag?: string;
  releaseId?: string;
  approvalSha?: string;
  allPending?: boolean;
};
const target = { releaseId, approvalSha };
const first = { ...target, tag: true, complete: false };
const second = {
  releaseId: '0da5f12-calm-river-blossom', approvalSha: '0da5f12'.padEnd(40, 'a'),
  tag: false, complete: false,
};
const complete = {
  releaseId: '44db20f-happy-little-fox', approvalSha: '44db20f'.padEnd(40, 'b'),
  tag: true, complete: true,
};

function history() {
  return {
    branch: 'main', trusted: true, approvals: [second, complete, first],
    verify: vi.fn<(approval: Approval) => boolean>().mockReturnValue(true),
    upload: vi.fn(),
  };
}

describe('W5 • explicit approval selection', () => {
  it('a group tag selects only its introducing commit and verifies tag policy', async () => {
    const select = await decision('selectApprovals');
    const git = history();
    const event: Selection = { trigger: 'tag', tag: releaseId };
    const result = await select(event, git);
    expect(result.selected).toEqual([expect.objectContaining(target)]);
    expect(git.verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...target, tag: true }));
    expect((await select({ trigger: 'tag', tag: second.releaseId }, git)).selected).toEqual([]);
    git.verify.mockReturnValue(false);
    expect((await select(event, git)).selected).toEqual([]);
    expect(git.upload).not.toHaveBeenCalled();
  });

  it.each([
    { trigger: 'manual' as const, approval: second, reason: 'tagless retry' },
    { trigger: 'automatic' as const, approval: first, reason: 'suppressed tag push' },
  ])('selects one approval by ID and full SHA for a $reason', async ({ trigger, approval }) => {
    const select = await decision('selectApprovals');
    const git = history();
    const identity = { releaseId: approval.releaseId, approvalSha: approval.approvalSha };
    const result = await select({ trigger, ...identity }, git);
    expect(result.selected).toEqual([expect.objectContaining(identity)]);
    expect(git.verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(approval));
    git.verify.mockReturnValue(false);
    expect((await select({ trigger, ...identity }, git)).selected).toEqual([]);
  });

  const invalid: [string, Selection][] = [
    ['unrelated tag', { trigger: 'tag', tag: 'v4.2.0' }],
    ['missing selection', { trigger: 'manual' }],
    ['approval SHA alone', { trigger: 'manual', approvalSha }],
    ['tagless ID alone', { trigger: 'manual', releaseId: second.releaseId }],
    ['short SHA after suppressed push', { trigger: 'automatic', releaseId, approvalSha: 'a83f912' }],
    ['mismatched approval SHA', { trigger: 'manual', releaseId, approvalSha: second.approvalSha }],
    ['automatic all-pending', { trigger: 'automatic', allPending: true }],
  ];
  it.each(invalid)('rejects %s without selecting or uploading anything', async (_name, selection) => {
    const select = await decision('selectApprovals');
    const git = history();
    const result = await select(selection, git);
    expect(result.selected).toEqual([]);
    expect(git.upload).not.toHaveBeenCalled();
  });

  it('manual all-pending verifies unresolved approvals independently and omits completed work', async () => {
    const select = await decision('selectApprovals');
    const git = history();
    git.verify.mockImplementation(record => record.releaseId === releaseId);
    const result = await select({ trigger: 'manual', allPending: true }, git);
    expect(git.verify).toHaveBeenCalledTimes(2);
    expect(git.verify).toHaveBeenCalledWith(expect.objectContaining(first));
    expect(git.verify).toHaveBeenCalledWith(expect.objectContaining(second));
    expect(result.selected).toEqual([expect.objectContaining(target)]);
    expect(result.outcomes).toHaveLength(2);
    expect(result.outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...target, verified: true }),
      expect.objectContaining({ releaseId: second.releaseId, approvalSha: second.approvalSha, verified: false }),
    ]));
  });
});

const releaseUrl = repoUrl + '/releases/tag/' + releaseId;
const registryLink = 'https://npm.pkg.github.com/@acme/payments-api/3.0.0';
const paymentArchive = {
  name: 'acme-payments-api-3.0.0.tgz', bytes: Buffer.from('verified Payments tarball'),
  package: payments, audience: 'same',
};
const orderArchive = {
  name: 'acme-orders-api-1.8.3.tgz', bytes: Buffer.from('verified Orders tarball'),
  package: orders, audience: 'same',
};
const archives = [paymentArchive, orderArchive];
const uploaded = { ...payments, newlyUploaded: true, verified: true };
const timedOut = { ...orders, newlyUploaded: false, verified: false, error: 'timeout' };
const existing = { ...payments, newlyUploaded: false, verified: true };
const partial = [uploaded, timedOut];
const recovered = [existing, { ...orders, newlyUploaded: true, verified: true }];
const matched = [existing, { ...orders, newlyUploaded: false, verified: true }];
type Delivery = { name: string; version: string; newlyUploaded: boolean; verified: boolean; error?: string };

const attempt = { ...run, ...target, mode: 'publish', sourceSha: approvalSha };
function evidence(deliveries: Delivery[]) {
  return {
    ...attempt, deliveries, links: { release: releaseUrl },
    downloads: [{ ...payments, available: true }, { ...orders, available: false }],
    feedback: [{ number: 482, error: 'comment update denied' }],
    requiredGitHubOperationsSucceeded: true,
  };
}
type Release = {
  id: number; url: string; title: string; body: string; latest: boolean; immutable: boolean;
};
type Comment = { number: number; id: number; body: string; accessible: boolean };
type Handoff = {
  run: typeof attempt;
  report?: ReturnType<typeof evidence>;
  archives: typeof archives;
  approvedPackages: (typeof payments)[];
  gitOnly: string[];
  verifyApproval: (target: Identity) => boolean;
  verifyArchive: (archive: typeof paymentArchive) => boolean;
  features: { release: boolean; comments: boolean };
  release?: Release;
  alternative?: { url: string; verified: boolean; audience: 'same' | 'unknown' };
  comments?: Comment[];
  sources?: Record<string, typeof sources>;
  links?: { versionPR: string; package: string; release: string; restricted: string };
  updateComment?: (id: number, body: string) => { ok: boolean; error?: string };
};
function handoff(overrides: Partial<Handoff> = {}) {
  return {
    run: attempt, report: evidence(partial), archives, approvedPackages: [payments, orders],
    gitOnly: ['audit-log'], features: { release: true, comments: true },
    verifyApproval: vi.fn().mockReturnValue(true), verifyArchive: vi.fn().mockReturnValue(true),
    ...overrides,
  };
}

describe('W6 • Publish evidence and handoff', () => {
  it('retains publish outputs and writes a versioned report and summary for this exact run', async () => {
    const project = await decision('publicationResult');
    const result = await project(evidence(partial));
    const { outputs, summary, reports } = result;
    expect(outputs['source-sha']).toBe(approvalSha);
    expect(outputs['report-version']).toMatch(/\S/);
    expect(outputs['report-path']).toMatch(/\S/);
    for (const key of ['publish-status', 'published', 'published-packages']) expect(outputs[key]).toBeDefined();
    expect(summary).toContain('Orders');
    const report = JSON.parse(reports[outputs['report-path']]);
    expect(report).toMatchObject({ ...attempt, version: outputs['report-version'] });
    const json = JSON.stringify(report);
    for (const item of [payments.name, orders.name, 'timeout', releaseUrl]) expect(json).toContain(item);
  });

  it.each([
    { name: 'Payments uploads and Orders times out', deliveries: partial, status: 'partial', uploaded: 'true', members: [payments], fails: true },
    { name: 'retry uploads only Orders', deliveries: recovered, status: 'complete', uploaded: 'true', members: [orders], fails: false },
    { name: 'retry finds both versions', deliveries: matched, status: 'complete', uploaded: 'false', members: [], fails: false },
  ])('$name', async ({ deliveries, status, uploaded, members, fails }) => {
    const project = await decision('publicationResult');
    const { outputs, failed, reports } = await project(evidence(deliveries));
    expect(outputs['publish-status']).toBe(status);
    expect(outputs.published).toBe(uploaded);
    expect(JSON.parse(outputs['published-packages'])).toEqual(members);
    expect(failed).toBe(fails);
    const report = JSON.parse(reports[outputs['report-path']]);
    expect(report.deliveries).toEqual(deliveries);
    expect(report.downloads).toContainEqual(expect.objectContaining({ ...orders, available: false }));
    expect(report.feedback).toContainEqual(expect.objectContaining({ number: 482, error: 'comment update denied' }));
  });

  it('runs finalization after partial delivery with only the required GitHub permissions and fresh verification', async () => {
    const finalize = await decision('finalizePublication');
    const input = handoff({ features: { release: true, comments: false } });
    const result = await finalize(input);
    expect(result.jobs.registry.permissions.packages).toBe('write');
    expect(result.jobs.finalization).toEqual(expect.objectContaining({
      requested: true, permissions: { contents: 'write' },
    }));
    expect(input.verifyApproval).toHaveBeenCalledWith(expect.objectContaining(target));
    for (const archive of archives) expect(input.verifyArchive).toHaveBeenCalledWith(expect.objectContaining(archive));
    expect(result.attachments).toEqual(archives.map(({ name, bytes }) => ({ name, bytes })));
    vi.mocked(input.verifyApproval).mockReturnValue(false);
    expect((await finalize(input)).attachments).toEqual([]);
  });

  const badEvidence: [string, () => Handoff][] = [
    ['missing report', () => handoff({ report: undefined })],
    ['stale attempt', () => handoff({ report: { ...evidence(partial), attempt: 1 } })],
    ['different approval', () => handoff({ report: { ...evidence(partial), approvalSha: second.approvalSha } })],
    ['conflicting bytes', () => handoff({
      archives: [{ ...paymentArchive, bytes: Buffer.from('unapproved transfer') }, orderArchive],
      verifyArchive: archive => archive.bytes.equals(orderArchive.bytes),
    })],
  ];
  it.each(badEvidence)('does not claim delivery or attach Payments from a handoff with %s', async (_name, input) => {
    const finalize = await decision('finalizePublication');
    const result = await finalize(input());
    expect(result.attachments.map(asset => asset.name)).not.toContain(paymentArchive.name);
    expect(result.verifiedUploads).toEqual([]);
  });
});

describe('W7 • announcement, downloads and feedback', () => {
  it('announces partial delivery once without Latest, then preserves edits and Latest on the same release', async () => {
    const finalize = await decision('finalizePublication');
    const initial = await finalize(handoff());
    expect(initial.creates).toHaveLength(1);
    expect(initial.updates).toHaveLength(0);
    const announcement = initial.creates[0];
    expect(announcement).toMatchObject({ tag_name: releaseId, draft: false, make_latest: 'false' });
    expect(announcement.body).toMatch(/orders[^\n]*(timeout|unresolved|retry|unconfirmed)/i);
    expect(announcement.body).toMatch(/payments[^\n]*verified/i);
    for (const asset of archives) expect(announcement.body).toContain(asset.name);
    expect(initial.attachments).toEqual([
      { name: 'acme-payments-api-3.0.0.tgz', bytes: paymentArchive.bytes },
      { name: 'acme-orders-api-1.8.3.tgz', bytes: orderArchive.bytes },
    ]);

    const release = {
      id: 79, url: releaseUrl, title: 'Quarterly changes', latest: true, immutable: false,
      body: 'Upgrade by Thursday.\n' + announcement.body + '\nContact the API team.',
    };
    const retry = await finalize(handoff({ release, report: evidence(matched) }));
    expect(retry.creates).toEqual([]);
    expect(retry.updates).toHaveLength(1);
    const update = retry.updates[0];
    expect(update.id).toBe(79);
    expect(update.url).toBe(releaseUrl);
    expect(update.body).toContain('Upgrade by Thursday.');
    expect(update.body).toContain('Contact the API team.');
    expect(update.body).toMatch(/orders[^\n]*verified/i);
    expect(update.body).not.toMatch(/orders[^\n]*(timeout|unresolved|retry|unconfirmed)/i);
    expect(update.name ?? release.title).toBe(release.title);
    expect(update.make_latest ?? 'true').toBe('true');
  });

  it.each([
    { name: 'immutable release', immutable: true, audience: 'same', verified: false, allowed: false },
    { name: 'verified registry alternative', immutable: false, audience: 'same', verified: true, allowed: true },
    { name: 'unknown audience', immutable: false, audience: 'unknown', verified: true, allowed: false },
    { name: 'mutable release recovers a download', immutable: false, audience: 'same', verified: false, allowed: false },
  ] as const)('explains a missing download for $name', async ({ immutable, audience, verified, allowed }) => {
    const finalize = await decision('finalizePublication');
    const release = {
      id: 79, url: releaseUrl, title: 'Quarterly changes', latest: false, immutable,
      body: 'Payments download missing',
    };
    const input = handoff({
      release, archives: [orderArchive], alternative: { url: registryLink, audience, verified },
      report: { ...evidence(matched), downloads: [{ ...payments, available: false }] },
    });
    const result = await finalize(input);
    expect(result.notes).toMatch(/payments[^\n]*(missing|unavailable|no download)/i);
    expect(result.notes.includes(registryLink)).toBe(allowed);
    if (immutable) expect(result.updates).toEqual([]);
    if (!immutable && !verified) {
      const retry = handoff({ release, report: evidence(matched) });
      vi.mocked(retry.verifyArchive).mockReturnValue(false);
      expect((await finalize(retry)).notes).not.toContain(paymentArchive.name);
      vi.mocked(retry.verifyArchive).mockReturnValue(true);
      const updated = await finalize(retry);
      expect(updated.updates[0].body).toContain(paymentArchive.name);
      expect(updated.updates[0].body).not.toContain('Payments download missing');
    }
  });

  it('preserves one accessible original check, deduplicates verified notices and isolates a denied update', async () => {
    const finalize = await decision('finalizePublication');
    const original = '<!-- contractual-bot -->\nChecks passed on 9bc61de for GET /refunds.';
    const comments = [
      { number: 482, id: 73, body: original, accessible: true },
      { number: 484, id: 74, body: original, accessible: false },
    ];
    const links = {
      versionPR: versionPR.html_url, package: registryLink, release: releaseUrl,
      restricted: 'https://private.example.test/restricted',
    };
    const updateComment = vi.fn().mockReturnValue({ ok: true });
    const input = handoff({
      comments, links, updateComment, sources: { 'payments-api': sources, 'orders-api': [sources[0]] },
      report: { ...evidence(partial), feedback: [] },
    });
    await finalize(input);
    expect(updateComment).toHaveBeenCalledExactlyOnceWith(73, expect.any(String));
    const firstBody = updateComment.mock.calls[0][1];
    comments[0].body = firstBody;
    await finalize(input);
    for (const [id, body] of updateComment.mock.calls) {
      expect(id).toBe(73);
      expect(body).toContain(original);
      expect(body.match(/@acme\/payments-api@3\.0\.0/g)).toHaveLength(1);
      for (const url of [versionPR.html_url, registryLink, releaseUrl]) expect(body).toContain(url);
      expect(body).not.toContain(links.restricted);
      expect(body).not.toContain(orders.name);
    }
    comments[0].body = original;
    updateComment.mockReturnValue({ ok: false, error: 'forbidden' });
    const denied = await finalize(input);
    expect(denied.feedback).toContainEqual(expect.objectContaining({ number: 482, error: 'forbidden' }));
    expect(denied.verifiedUploads).toEqual([payments]);
  });
});

const credentials = {
  githubAPI: 'fixture-explicit-github-api', ghSession: 'fixture-existing-gh-session',
  repositoryToken: 'fixture-workflow-token', npm: { 'npm.pkg.github.com': 'fixture-host-scoped-token' },
};
const github = { host: 'npm.pkg.github.com', associated: true, packagesWrite: true, credentials };
type Access = { inventory: 'listed' | 'denied'; packageRead: 'verified' | 'denied'; upload?: 'denied' };
describe('W8 • permissions and credential boundaries', () => {
  const grants: [string, Access, object][] = [
    ['inventory only', { inventory: 'listed', packageRead: 'denied' },
      { candidates: [payments.name], verified: [], incomplete: true }],
    ['direct package read only', { inventory: 'denied', packageRead: 'verified' },
      { verified: [payments], inventoryIncomplete: true }],
    ['rejected publisher', { inventory: 'listed', packageRead: 'verified', upload: 'denied' },
      { incomplete: true, missingPermission: 'packages:write' }],
  ];
  it.each(grants)('reports %s without changing identity or visibility', async (_name, grants, expected) => {
    const access = await decision('packageAccess');
    const result = await access({ ...grants, package: payments });
    expect(result.report).toMatchObject(expected);
    expect(result.identityChanges).toEqual([]);
    expect(result.visibilityChanges).toEqual([]);
  });

  it('routes only the eligible credential to each service and discloses none in generated content', async () => {
    const route = await decision('routeCredentials');
    const preferred = await route(github);
    expect(preferred.inventory).toBe(credentials.githubAPI);
    expect(preferred.read).toBe(credentials.npm['npm.pkg.github.com']);
    expect(preferred.write).toBe(credentials.repositoryToken);

    const session = await route({ ...github, credentials: { ...credentials, githubAPI: undefined, npm: {} } });
    expect(session.inventory).toBe(credentials.ghSession);
    expect(session.read).toBeUndefined();
    const attempts = [preferred, session];
    for (const options of [{ associated: false }, { packagesWrite: false }, { host: 'registry.example.test' }]) {
      const result = await route({ ...github, ...options });
      attempts.push(result);
      expect(result.write).not.toBe(credentials.repositoryToken);
      if ('host' in options) {
        expect(result.read).toBeUndefined();
        expect(result.write).toBeUndefined();
      }
    }
    // Inspect every proposed sink, including decoded archive members and bytes.
    const secrets = [credentials.githubAPI, credentials.ghSession, credentials.repositoryToken, credentials.npm['npm.pkg.github.com']];
    for (const result of attempts) {
      for (const content of ['files', 'archives', 'reports', 'logs', 'comments'] as const) {
        expect(Array.isArray(result[content])).toBe(true);
        const text = JSON.stringify(result[content], (_key, value) => {
          if (value?.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data).toString();
          if (value instanceof Uint8Array) return Buffer.from(value).toString();
          return value;
        });
        for (const secret of secrets) expect(text).not.toContain(secret);
      }
    }
    expect(preferred.reports.length + preferred.logs.length).toBeGreaterThan(0);
  });
});

// Temporary call signatures only. Implementations belong in the Action, never in
// the test suite. Adapt this binding to the reviewed production types when present.
interface Publish {
  selectApprovals(event: Selection, git: ReturnType<typeof history>): Promise<{
    selected: Identity[]; outcomes: (Identity & { verified: boolean })[];
  }>;
  publicationResult(input: ReturnType<typeof evidence>): Promise<{
    outputs: Record<string, string>; reports: Record<string, string>; failed: boolean; summary: string;
  }>;
  finalizePublication(input: Handoff): Promise<{
    jobs: Record<'registry' | 'finalization', { requested: boolean; permissions: Record<string, string> }>;
    attachments: { name: string; bytes: Buffer }[];
    verifiedUploads: (typeof payments)[];
    creates: { tag_name: string; draft: boolean; make_latest: string; body: string }[];
    updates: { id: number; url: string; name?: string; make_latest?: string; body: string }[];
    notes: string;
    feedback: { number: number; error?: string }[];
  }>;
  packageAccess(input: Access & { package: typeof payments }): Promise<{
    report: object; identityChanges: unknown[]; visibilityChanges: unknown[];
  }>;
  routeCredentials(input: {
    host: string; associated: boolean; packagesWrite: boolean;
    credentials: { githubAPI?: string; ghSession: string; repositoryToken: string; npm: Record<string, string> };
  }): Promise<{
    inventory?: string; read?: string; write?: string;
    files: unknown[]; archives: unknown[]; reports: unknown[]; logs: unknown[]; comments: unknown[];
  }>;
}
