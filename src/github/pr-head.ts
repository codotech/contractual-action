import { execFileSync } from 'node:child_process';
import type * as github from '@actions/github';
import { isCommit } from '../modes/pr-types.js';

export function checkedOutRevision(): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' }).trim();
}

/** A branch can advance, disappear or be retargeted while checks are running. */
export async function isCurrentPR(
  octokit: ReturnType<typeof github.getOctokit>,
  context: typeof github.context,
): Promise<boolean> {
  const pr = context.payload.pull_request;
  const repo = context.payload.repository?.full_name;
  if (context.eventName !== 'pull_request' || !pr || !isCommit(pr.head?.sha) || !isCommit(pr.base?.sha) ||
      repo !== `${context.repo.owner}/${context.repo.repo}` || pr.head.repo?.full_name !== repo || !pr.head.ref) return false;

  const { data } = await octokit.rest.pulls.get({ ...context.repo, pull_number: pr.number });
  return !data.merged && !data.closed_at && data.head.sha === pr.head.sha &&
    data.head.ref === pr.head.ref && data.head.repo?.full_name === repo &&
    data.base?.sha === pr.base.sha;
}
