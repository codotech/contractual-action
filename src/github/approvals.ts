import type * as github from '@actions/github';
import { isDeepStrictEqual } from 'node:util';
import type { Inspection, SourcePR } from '../runtime/contractual.js';

type Octokit = ReturnType<typeof github.getOctokit>;
type Context = typeof github.context;

interface Approval {
  approvalSha: string;
  releaseId: string;
  tag: boolean;
  contracts: Array<{ name: string; version: string; sources: SourcePR[] }>;
}

export function validSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && value !== '0'.repeat(40);
}

const words = /^[a-z]+-[a-z]+-[a-z]+$/;
const version = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;

function validVersion(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const match = version.exec(value);
  return !!match && !match[1]?.split('.').some(identifier => /^0\d+$/.test(identifier));
}

function validSource(source: SourcePR): boolean {
  return Number.isSafeInteger(source?.number) && source.number > 0 &&
    validSha(source.landedSha);
}

/** Project the CLI's verified associations onto just the pending contracts. */
export function proposalSources(inspection: Inspection): Record<string, SourcePR[]> {
  const pending = new Set(inspection.changesets.flatMap(change => Object.keys(change.bumps)));
  const sources: Record<string, SourcePR[]> = Object.create(null);
  for (const name of pending) sources[name] = [];
  for (const association of inspection.associations ?? []) {
    if (association.verified !== true || !validSource(association)) continue;
    const { contract, number, landedSha } = association;
    const members = sources[contract];
    if (members && !members.some(item => item.number === number && item.landedSha === landedSha)) {
      members.push({ number, landedSha });
    }
  }
  return sources;
}

async function recordAt(octokit: Octokit, context: Context, path: string, ref: string): Promise<unknown> {
  try {
    const { data } = await octokit.rest.repos.getContent({ ...context.repo, path, ref });
    if (!('content' in data) || (data.type && data.type !== 'file') ||
        (data.encoding && data.encoding !== 'base64') || (data.path && data.path !== path)) {
      throw new Error('Cannot verify Git approval record contents.');
    }
    try {
      return JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
    } catch {
      throw new Error('Invalid Git approval record JSON.');
    }
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

// The reviewed group is identified by its producer, words and independent
// versions. Formatting, source annotations and other metadata can be edited
// without introducing a second approval of those same members.
function sameRelease(current: unknown, previous: unknown): boolean {
  function identity(value: unknown) {
    const record = value as { producer: string; words: string; contracts: Approval['contracts'] };
    if (!record || !Array.isArray(record.contracts)) return value;
    const members = record.contracts.map(member => [member?.name, member?.version]);
    members.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return { producer: record.producer, words: record.words, members };
  }
  return isDeepStrictEqual(identity(current), identity(previous));
}

function parseApproval(context: Context, inspection: Inspection, value: unknown): Approval {
  const record = value as { words: string; producer: string; tag?: boolean; contracts: Approval['contracts'] };
  const repository = `${context.repo.owner}/${context.repo.repo}`;
  if (!record || record.producer !== repository || context.payload.repository?.full_name !== repository ||
      Object.hasOwn(record, 'approvalSha') || Object.hasOwn(record, 'releaseId') ||
      typeof record.words !== 'string' || !words.test(record.words) || record.words.length > 240 ||
      (record.tag !== undefined && typeof record.tag !== 'boolean') ||
      !Array.isArray(record.contracts) || !record.contracts.length) {
    throw new Error('Invalid Git approval producer, release words, tag policy or membership.');
  }
  const names = new Set(inspection.config.contracts.map(c => c.name));
  const contracts = record.contracts.map(member => {
    if (!member || !names.delete(member.name) || !validVersion(member.version) || (member.sources !== undefined &&
          (!Array.isArray(member.sources) || !member.sources.every(validSource)))) {
      throw new Error('Invalid Git approval contract, version or source.');
    }
    if (inspection.changesets.some(change => Object.hasOwn(change.bumps, member.name))) {
      throw new Error('Invalid Git approval with unresolved changesets for an approved member.');
    }
    // Never expose arbitrary fields from the reviewed file in the workflow report.
    const sources = (member.sources ?? []).map(({ number, landedSha }) => ({ number, landedSha }));
    return { name: member.name, version: member.version, sources };
  });
  return {
    approvalSha: context.sha,
    releaseId: `${context.sha.slice(0, 7)}-${record.words}`,
    tag: record.tag ?? true,
    contracts,
  };
}

/**
 * The first parent is the previous authorized branch state, including for a
 * merge whose second parent already contains the proposed record. Read both
 * trees by immutable SHA, independent of checkout depth and paginated diffs.
 */
export async function readApproval(
  octokit: Octokit, context: Context, inspection: Inspection, path: string,
): Promise<Approval | 'unchanged' | 'legacy'> {
  if (path.startsWith('../') || path.startsWith('/')) {
    throw new Error('Cannot verify Git approval outside the workflow repository.');
  }
  if (!validSha(context.sha)) throw new Error('Cannot verify Git approval without a full commit SHA.');
  const { data: commit } = await octokit.rest.repos.getCommit({ ...context.repo, ref: context.sha });
  const parent = commit.parents?.[0]?.sha;
  if (commit.sha !== context.sha || !Array.isArray(commit.parents) ||
      (commit.parents.length && !validSha(parent))) {
    throw new Error('Cannot verify Git approval history. Check the full source and first parent.');
  }
  const current = await recordAt(octokit, context, path, context.sha);
  const previous = parent ? await recordAt(octokit, context, path, parent) : undefined;
  if (sameRelease(current, previous)) {
    if (inspection.report !== undefined) {
      throw new Error('Report rejected. No Git approval was introduced by this revision.');
    }
    return current === undefined ? 'legacy' : 'unchanged';
  }
  if (!parent) throw new Error('Cannot verify Git approval without the previous branch revision.');
  if (current === undefined) throw new Error('Missing Git approval record after an earlier approval.');
  const approval = parseApproval(context, inspection, current);
  // Looking up an object by SHA alone also succeeds for unmerged PR commits.
  // Check the live authorized ref, allowing retries of a landed ancestor.
  const { data: tip } = await octokit.rest.repos.getCommit({ ...context.repo, ref: context.ref });
  if (!validSha(tip.sha)) throw new Error('Cannot verify Git approval on the authorized branch.');
  if (tip.sha !== context.sha) {
    const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
      ...context.repo, basehead: `${context.sha}...${tip.sha}`, per_page: 1,
    });
    if (data.status !== 'ahead' || data.merge_base_commit.sha !== context.sha) {
      throw new Error('Cannot verify Git approval on the authorized branch.');
    }
  }
  return approval;
}
