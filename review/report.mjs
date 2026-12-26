import assert from 'node:assert/strict';

export const marker = '<!-- contractual:revision-review:v1 -->';
const commit = /^[0-9a-f]{40}$/;
const field = value => typeof value === 'string' && value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value);
const code = value => '`' + value.replaceAll('`', "'") + '`';
const covered = d => ['covered', 'unchanged'].includes(d.status);
const reason = f => {
  if (f.category === 'type-widened' && f.path.includes('/responses/')) {
    const id = f.after?.pointer.match(/^\/components\/schemas\/([a-zA-Z0-9_-]+)\/properties\/([a-zA-Z0-9_-]+)\/type$/);
    const field = id ? id[1] + '.' + id[2] : 'The response field';
    const transition = /^Type widened from ("[a-z]+"|\["[a-z]+"(?:,"[a-z]+")*\]) to (\["[a-z]+"(?:,"[a-z]+")*\]) at /.exec(f.message || '');
    if (transition) {
      const types = raw => [JSON.parse(raw)].flat().join(' or ');
      return field + ' now allows ' + types(transition[2]) + '. Preserve ' + types(transition[1]) + ' for existing clients.';
    }
    return field + ' allows additional types. Restore the previous response type for existing clients.';
  }
  if (f.category === 'path-removed') return 'Route removed. Check callers of the previous API.';
  if (f.category === 'path-added') return 'Route added.';
  return f.category.replaceAll('-', ' ');
};

// Both phases validate against the event. Never render raw documents, diff
// values, command diagnostics, arbitrary Markdown or changeset bodies.
export function project(raw, event, build) {
  const { repository, baseSha, headSha, proposedMergeSha } = event;
  assert.equal(raw.protocolVersion, 1);
  assert.equal(raw.repository, repository);
  assert.deepEqual(raw.revisions, { baseSha, headSha, proposedMergeSha });
  assert.deepEqual(raw.errors, [], 'Native comparison is incomplete');
  assert.equal(raw.lintStatus, 'not-run');
  for (const sha of [baseSha, headSha, proposedMergeSha, raw.pr?.from, build.core]) assert.match(sha, commit);
  assert.match(build.digest, /^[0-9a-f]{64}$/);
  assert.equal(raw.pr.to, headSha);
  assert.equal(raw.pr.from, build.mergeBase, 'Different merge base');
  assert.equal(raw.cumulative?.to, proposedMergeSha);
  const names = Object.keys(raw.cumulative.baselines).sort();
  assert(names.length > 0);
  assert.deepEqual(Object.keys(raw.decisions).sort(), names);
  const contracts = names.map(name => {
    assert.match(name, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    const { sha, version } = raw.cumulative.baselines[name];
    assert.match(sha, commit);
    const { prior, next, minimum, requested, status, freshIntent, prBreaking, gateFailed } = raw.decisions[name];
    assert.equal(prior, version);
    assert([prior, next, minimum, requested, status].every(field));
    assert([prBreaking, gateFailed, freshIntent].every(v => typeof v === 'boolean'));
    assert.equal(gateFailed, prBreaking, 'Strict review required');
    assert(['covered', 'unchanged', 'missing-pr-intent', 'missing-intent', 'insufficient'].includes(status));
    return { name, approval: sha, prior, next, minimum, requested, status, freshIntent, prBreaking, gateFailed };
  });
  const findings = raw.findings.map(f => {
    assert(['pr', 'cumulative'].includes(f.scope) && names.includes(f.contract));
    assert(['breaking', 'non-breaking', 'patch'].includes(f.severity));
    const { scope, contract, severity, category, path, operation = '' } = f;
    assert([category, path, operation].every(field));
    assert.match(category, /^[a-z0-9-]+$/);
    const mapped = { scope, contract, severity, category, path, operation };
    for (const key of ['before', 'after']) {
      if (!f[key]) continue;
      const { sha, file, line, pointer } = f[key];
      const old = scope === 'pr' ? raw.pr.from : raw.cumulative.baselines[contract].sha;
      const current = scope === 'pr' ? headSha : proposedMergeSha;
      assert.equal(sha, key === 'before' ? old : current);
      assert.match(file, /^\.contractual\/contracts\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/);
      assert.equal(file.split('/')[2], contract);
      assert(!file.split('/').some(x => x === '.' || x === '..'));
      assert(Number.isSafeInteger(line) && line > 0 && field(pointer));
      mapped[key] = { sha, file, line, pointer };
    }
    return { ...mapped, explanation: reason(f) };
  });
  for (const scope of ['pr', 'cumulative']) {
    const results = raw[scope].results;
    assert(Array.isArray(results));
    assert.equal(new Set(results.map(r => r.contract)).size, results.length);
    assert(results.every(r => names.includes(r.contract)));
    for (const c of contracts) {
      const list = findings.filter(f => f.scope === scope && f.contract === c.name);
      const result = results.find(r => r.contract === c.name);
      const breaks = list.filter(f => f.severity === 'breaking').length;
      assert.equal(result ? result.summary.breaking : 0, breaks);
      assert.equal(result ? result.changes.length : 0, list.length);
      if (scope === 'pr') assert.equal(c.prBreaking, breaks > 0);
      else c.cumulativeBreaking = breaks > 0;
    }
  }
  return { reportVersion: 1, ...event, mergeBase: raw.pr.from, build, lintStatus: raw.lintStatus,
    hasPrBreaking: contracts.some(c => c.prBreaking),
    hasBreaking: contracts.some(c => c.cumulativeBreaking),
    failed: contracts.some(c => c.gateFailed || !covered(c)), contracts, findings };
}

export function groups(report) {
  const byLine = new Map();
  for (const f of report.findings) {
    if (f.scope !== 'pr' || f.severity !== 'breaking' || !f.after) continue;
    const key = f.after.file + ':' + f.after.line;
    if (!byLine.has(key)) byLine.set(key, { ...f.after, operations: new Set(), messages: new Set() });
    const group = byLine.get(key);
    group.operations.add(f.operation || f.path);
    group.messages.add(f.explanation);
  }
  return [...byLine.values()].map(g => ({ file: g.file, line: g.line,
    message: [...g.messages].join(' ') + ' Affects ' + [...g.operations].join(', ') }));
}

export function render(report, artifact) {
  const repo = 'https://github.com/' + report.repository;
  const link = loc => loc ? ' [source](' + repo + '/blob/' + loc.sha + '/' + loc.file + '#L' + loc.line + ')' : '';
  const lines = [marker, '## Contractual · ' + (report.hasPrBreaking ? 'Breaking changes introduced' :
    report.failed ? 'Changeset required' : 'Review passed'), '',
    'Reviewed [' + report.headSha.slice(0, 8) + '](' + repo + '/commit/' + report.headSha + ') · [JSON report](' +
    artifact + ') · [Run](' + repo + '/actions/runs/' + report.runId + '/attempts/' + report.attempt + ')', ''];
  const pr = report.findings.filter(f => f.scope === 'pr');
  const key = f => JSON.stringify([f.contract, f.category, f.path, f.severity]);
  const current = new Set(pr.map(key));
  const earlier = report.findings.filter(f => f.scope === 'cumulative' && !current.has(key(f)));
  for (const c of report.contracts) {
    if (c.status === 'unchanged' && !c.prBreaking) continue;
    lines.push('### ' + code(c.name), '',
      'Last approval [' + code(c.prior) + '](' + repo + '/commit/' + c.approval + ')' +
      (c.next ? ' → ' + code(c.next) + ' proposed' : '') + ' · Minimum bump ' + code(c.minimum) +
      ' · Changeset ' + code(c.status), '');
    if (c.gateFailed && covered(c)) lines.push('The changeset covers the version bump. The PR still breaks compatibility.', '');
    if (!covered(c)) lines.push(c.status === 'insufficient' ? 'Increase the requested bump to cover the cumulative changes.' :
      'Add or amend a changeset for this contract in this PR.', '');
    for (const [heading, items] of [['This pull request', pr], ['Other changes since approval', earlier]]) {
      const rows = items.filter(f => f.contract === c.name);
      if (!rows.length) continue;
      lines.push('**' + heading + '**', '');
      const itemsBySource = new Map();
      for (const f of rows) {
        const loc = f.after || f.before;
        const id = JSON.stringify([loc, f.category, f.severity, f.explanation, loc ? '' : f.path]);
        if (!itemsBySource.has(id)) itemsBySource.set(id, { ...f, uses: new Set() });
        itemsBySource.get(id).uses.add(f.operation || f.path);
      }
      for (const f of [...itemsBySource.values()].slice(0, 20)) {
        const loc = f.after || f.before;
        lines.push('- ' + [...f.uses].map(code).join(', ') + ' · ' + f.severity +
          ' · ' + f.explanation + (loc?.pointer ? ' ' + code(loc.pointer) : '') + link(loc));
      }
      if (itemsBySource.size > 20) lines.push('- See the JSON report for the full list.');
      lines.push('');
    }
  }
  lines.push('Compatibility and version coverage only. Lint did not run.');
  const body = lines.join('\n');
  assert(body.length < 64000, 'Review exceeds the GitHub comment limit');
  return body;
}

export async function upsert(report, artifact, api) {
  const { number, headSha, baseSha, repository } = report;
  const body = render(report, artifact);
  const comments = [];
  for (let page = 1; ; page++) {
    const batch = await api('issues/' + number + '/comments?per_page=100&page=' + page);
    comments.push(...batch.filter(c => c.user?.login === 'github-actions[bot]' &&
      c.user.type === 'Bot' && c.body?.startsWith(marker + '\n')));
    if (batch.length < 100) break;
  }
  assert(comments.length <= 1, 'Duplicate review comments require inspection');
  const live = await api('pulls/' + number);
  assert(live.state === 'open' && live.head.repo?.full_name === repository &&
    live.base.repo?.full_name === repository && live.head.sha === headSha && live.base.sha === baseSha,
    'Stale or untrusted PR. No feedback written.');
  if (comments.length) {
    if (comments[0].body === body) return comments[0].id;
    return (await api('issues/comments/' + comments[0].id, 'PATCH', { body })).id;
  }
  return (await api('issues/' + number + '/comments', 'POST', { body })).id;
}
