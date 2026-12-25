import { redact, reportPath, reportVersion } from '../report.js';
import { validIdentity, validRun, type Identity, type PublicationEvidence } from './publication-types.js';

export { packageAccess, routeCredentials } from './publication-access.js';
export { finalizePublication } from './publication-finalization.js';

interface Approval extends Identity {
  tag: boolean;
  complete: boolean;
}

interface History {
  branch: string;
  trusted: boolean;
  approvals: Approval[];
  // Recheck the introducing commit on the authorized branch, reviewed inputs,
  // and (for a tag trigger) the ref's exact target before returning true.
  verify: (approval: Approval) => boolean | Promise<boolean>;
}

interface Selection extends Partial<Identity> {
  trigger: 'tag' | 'manual' | 'automatic';
  tag?: string;
  allPending?: boolean;
}

function candidates(event: Selection, approvals: Approval[]): Approval[] {
  const { trigger, tag, releaseId, approvalSha, allPending } = event;
  if (trigger === 'tag') {
    if (!tag || releaseId !== undefined || approvalSha !== undefined || allPending) return [];
    const matches = approvals.filter(item => item.releaseId === tag);
    return matches.length === 1 && matches[0].tag === true ? matches : [];
  }
  if (tag !== undefined || (trigger !== 'manual' && trigger !== 'automatic')) return [];
  if (allPending === true && trigger === 'manual' && releaseId === undefined && approvalSha === undefined) {
    return approvals.filter(item => item.complete === false);
  }
  if (allPending || !releaseId || !approvalSha) return [];
  const matches = approvals.filter(item => item.releaseId === releaseId && item.approvalSha === approvalSha);
  return matches.length === 1 ? matches : [];
}

/** Only trusted, independently verified Git facts may select registry work. */
export async function selectApprovals(event: Selection, git: History) {
  const selected: Identity[] = [];
  const outcomes: (Identity & { verified: boolean })[] = [];
  if (git.trusted !== true || !git.branch.trim()) return { selected, outcomes };

  const pending = candidates(event, git.approvals);
  const occurrences = new Map<string, number>();
  for (const { approvalSha } of git.approvals) {
    occurrences.set(approvalSha, (occurrences.get(approvalSha) ?? 0) + 1);
  }
  for (const approval of pending) {
    const { approvalSha, releaseId } = approval;
    const verified = validIdentity(approval) &&
      occurrences.get(approvalSha) === 1 &&
      await git.verify(approval) === true;
    outcomes.push({ releaseId, approvalSha, verified });
    if (verified) selected.push({ releaseId, approvalSha });
  }
  return { selected, outcomes };
}

/** Project this job's observations only. A report cannot authorize a subsequent job. */
export function publicationResult(input: PublicationEvidence, secrets: string[] = []) {
  const { repository, runId, attempt, mode, sourceSha, releaseId, approvalSha, deliveries } = input;
  if (!validRun(input)) {
    throw new Error('Publication evidence must identify one approval and workflow attempt.');
  }
  const names = new Set<string>();
  const rows = deliveries.map(({ name, version, newlyUploaded, verified, error }) => {
    if (!name || !version || names.has(name)) throw new Error('Missing or duplicate package identity.');
    names.add(name);
    return { name, version, newlyUploaded, verified, error };
  });
  const verified = rows.filter(row => row.verified === true && !row.error);
  const uploaded = verified.filter(row => row.newlyUploaded === true).map(({ name, version }) => ({ name, version }));
  const githubOk = input.requiredGitHubOperationsSucceeded === true;
  const failed = !githubOk || verified.length !== rows.length;
  const status = failed ? (verified.length ? 'partial' : 'failed') : 'complete';
  const path = reportPath('publish');
  const outputs = {
    'source-sha': sourceSha, 'report-version': reportVersion, 'report-path': path,
    'publish-status': status,
    published: String(uploaded.length > 0),
    'published-packages': JSON.stringify(uploaded),
  };
  const report = {
    version: reportVersion, repository, runId, attempt, mode, sourceSha, releaseId, approvalSha,
    status, deliveries: rows, requiredGitHubOperationsSucceeded: githubOk,
    links: input.links,
    downloads: input.downloads?.map(({ name, version, available }) => ({ name, version, available })),
    feedback: input.feedback?.map(({ number, error }) => ({ number, error })),
  };
  const clean = (value: string) => redact({}, value, secrets);
  const reports = {
    [path]: JSON.stringify(report, (_, value) => typeof value === 'string' ? clean(value) : value, 2) + '\n',
  };
  const summary = clean([
    `## Publication ${releaseId} (${status})`,
    ...rows.map(row => {
      const name = row.name.split('/').at(-1)!;
      const label = name.charAt(0).toUpperCase() + name.slice(1);
      const result = verified.includes(row) ? (row.newlyUploaded ? 'uploaded and verified' : 'already verified') : 'unresolved';
      return `- ${label} (${row.name}@${row.version}) — ${result}`;
    }),
    ...(githubOk ? [] : ['Required GitHub operations did not complete.']),
  ].join('\n'));
  return { outputs, reports, summary, failed };
}
