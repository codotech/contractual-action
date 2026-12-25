import { validSha } from '../github/approvals.js';
import { literal } from '../render/pr-evidence.js';
import type { SourcePR } from '../runtime/contractual.js';
import { validRun, type Identity, type PackageRef, type PublicationEvidence, type PublicationRun } from './publication-types.js';

type MaybeAsync<T> = T | Promise<T>;
type Archive = { name: string; bytes: Buffer; package: PackageRef; audience: string };
type Job = { requested: boolean; permissions: Record<string, 'write'> };
type Feedback = { number: number; error?: string };

/** Accept only authenticated registry job evidence for the selected workflow.
 * The trusted caller supplies approved membership, audiences, source PRs, permitted
 * URLs and editable bot comments independently of that evidence. */
export interface PublicationHandoff {
  run: PublicationRun;
  report?: PublicationEvidence;
  archives: Archive[];
  approvedPackages: (PackageRef & { contract?: string; disclose?: boolean })[];
  gitOnly: string[];
  verifyApproval: (target: Identity) => MaybeAsync<boolean>;
  verifyArchive: (archive: Archive) => MaybeAsync<boolean>;
  features: { release: boolean; comments: boolean };
  release?: { id: number; url: string; title: string; body: string; latest: boolean; immutable: boolean };
  alternative?: { url: string; verified: boolean; audience: string; package?: PackageRef };
  comments?: { number: number; id: number; body: string; accessible: boolean }[];
  sources?: Record<string, SourcePR[]>;
  links?: { versionPR?: string; package?: string; release?: string };
  updateComment?: (id: number, body: string) => MaybeAsync<{ ok: boolean; error?: string }>;
}

export interface Finalization {
  jobs: { registry: Job; finalization: Job };
  attachments: { name: string; bytes: Buffer }[];
  verifiedUploads: PackageRef[];
  creates: { tag_name: string; draft: false; make_latest: 'false'; body: string }[];
  updates: { id: number; url: string; body: string }[];
  notes: string;
  feedback: Feedback[];
  errors: string[];
}

function matches(a: PackageRef, b: PackageRef): boolean {
  return a.name === b.name && a.version === b.version;
}

function currentReport(input: PublicationHandoff, report: PublicationEvidence): boolean {
  const { run, approvedPackages } = input;
  const keys: (keyof PublicationRun)[] = ['mode', 'repository', 'runId', 'attempt', 'sourceSha', 'releaseId', 'approvalSha'];
  return validRun(run) && new Set(approvedPackages.map(pkg => pkg.name)).size === approvedPackages.length &&
    keys.every(key => report[key] === run[key]) && Array.isArray(report.deliveries) &&
    report.deliveries.length === approvedPackages.length &&
    approvedPackages.every(pkg => report.deliveries.filter(d => d && matches(pkg, d)).length === 1);
}

function link(label: string, value?: string): string {
  if (!value || !URL.canParse(value) || /[\s<>]/.test(value)) return '';
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
  return ' · [' + label + '](<' + url.href + '>)';
}

/** Replace the one generated block, never the title, Latest choice or user text. */
function refresh(body: string, key: string, content: string): string {
  const start = '<!-- contractual:' + key + ' -->';
  const end = '<!-- /contractual:' + key + ' -->';
  const block = [start, content, end].join('\n');
  const left = body.indexOf(start);
  const right = body.indexOf(end, left + start.length);
  if (left < 0 || right < 0) return body ? body + '\n\n' + block : block;
  return body.slice(0, left) + block + body.slice(right + end.length);
}

async function notify(input: PublicationHandoff, notices: Map<number, string[]>, result: Finalization) {
  if (!input.features.comments || !input.updateComment) return;
  for (const [number, lines] of notices) {
    const comment = input.comments?.find(c => c.number === number && c.accessible && c.body.startsWith('<!-- contractual-bot -->'));
    if (!comment) continue;
    const body = refresh(comment.body, input.run.releaseId, lines.join('\n'));
    if (body === comment.body) continue;
    try {
      const response = await input.updateComment(comment.id, body);
      if (!response.ok) result.feedback.push({ number, error: response.error || 'Comment update failed.' });
    } catch {
      result.feedback.push({ number, error: 'Comment update failed.' });
    }
  }
}

export async function finalizePublication(input: PublicationHandoff): Promise<Finalization> {
  const { report, run, features, release, links, alternative } = input;
  const result: Finalization = {
    jobs: {
      registry: { requested: true, permissions: { packages: 'write' } },
      finalization: { requested: features.release || features.comments, permissions: {} },
    },
    attachments: [], verifiedUploads: [], creates: [], updates: [], notes: '', feedback: [], errors: [],
  };
  if (features.release) result.jobs.finalization.permissions.contents = 'write';
  if (features.comments) result.jobs.finalization.permissions['pull-requests'] = 'write';
  const releasePath = '/' + run.repository + '/releases/tag/' + run.releaseId;
  if (!report || !currentReport(input, report) ||
      (features.release && release && (!link('Release', release.url) || new URL(release.url).pathname !== releasePath)) ||
      await input.verifyApproval({ releaseId: run.releaseId, approvalSha: run.approvalSha }) !== true) {
    result.errors.push('Cannot verify the publication handoff for this run and approval.');
    return result;
  }

  const notes: string[] = [];
  const notices = new Map<number, string[]>();
  for (const pkg of input.approvedPackages) {
    const { name, version } = pkg;
    const contract = pkg.contract ?? name.split('/').at(-1)!;
    if (input.gitOnly.includes(contract)) continue;
    const delivery = report.deliveries.find(d => matches(pkg, d))!;
    const files = input.archives.filter(a => matches(pkg, a.package));
    const file = files[0];
    if (file && (files.length !== 1 || !/^[\w.-][\w.+-]*\.tgz$/.test(file.name) ||
        input.archives.filter(a => a.name === file.name).length !== 1 ||
        !Buffer.isBuffer(file.bytes) || await input.verifyArchive(file) !== true)) {
      result.errors.push('Archive identity conflict.');
      continue;
    }

    const verified = delivery.verified === true && !delivery.error;
    if (verified && delivery.newlyUploaded === true) result.verifiedUploads.push({ name, version });
    if (pkg.disclose === false || (file && file.audience !== 'same')) continue;
    const member = literal(name + '@' + version);
    if (features.release) {
      let download = 'Download unavailable';
      if (file && !release?.immutable) {
        result.attachments.push({ name: file.name, bytes: file.bytes });
        download = 'Download ' + literal(file.name);
      } else if (verified && alternative?.verified && alternative.audience === 'same' &&
          (alternative.package ? matches(pkg, alternative.package) : alternative.url.endsWith('/' + name + '/' + version))) {
        download += link('Registry', alternative.url);
      }
      notes.push('- ' + member + ' · Registry ' + (verified ? 'verified' : 'unresolved') + ' · ' + download);
    }
    if (!verified || !features.comments) continue;
    const sources = input.sources?.[contract] ?? [];
    for (const number of new Set(sources.filter(s => validSha(s.landedSha)).map(s => s.number))) {
      const lines = notices.get(number) ?? [];
      const packageUrl = links?.package?.endsWith('/' + name + '/' + version) ? links.package : undefined;
      const releaseUrl = links?.release?.endsWith(releasePath) ? links.release : undefined;
      lines.push('- Published ' + member + link('Version PR', links?.versionPR) +
        link('Package', packageUrl) + link('Release', releaseUrl));
      notices.set(number, lines);
    }
  }

  if (features.release && notes.length) {
    result.notes = notes.join('\n');
    if (!release) {
      result.creates.push({ tag_name: run.releaseId, draft: false, make_latest: 'false',
        body: refresh('', 'downloads', result.notes) });
    } else if (!release.immutable) {
      // A standalone missing-download status can predate marked status blocks.
      const missing = /^([\w.-]+) download missing$/i.exec(release.body);
      const resolved = missing && result.attachments.some(a => a.name.toLowerCase().split('-').includes(missing[1].toLowerCase()));
      const body = refresh(resolved ? '' : release.body, 'downloads', result.notes);
      if (body !== release.body) result.updates.push({ id: release.id, url: release.url, body });
    }
  }
  await notify(input, notices, result);
  return result;
}
