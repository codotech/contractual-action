import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import * as github from '@actions/github';
import type { ChangesetToCommit } from '../types.js';
import { isCommit } from '../modes/pr-types.js';
import { isCurrentPR } from './pr-head.js';

function git(...args: string[]): string {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8', stdio: 'pipe', shell: false,
      env: {
        ...process.env, GIT_LITERAL_PATHSPECS: '1', GIT_NO_REPLACE_OBJECTS: '1',
        GIT_AUTHOR_NAME: 'contractual[bot]', GIT_COMMITTER_NAME: 'contractual[bot]',
        GIT_AUTHOR_EMAIL: 'contractual[bot]@users.noreply.github.com',
        GIT_COMMITTER_EMAIL: 'contractual[bot]@users.noreply.github.com',
      },
    }).trim();
  } catch {
    // Do not expose credentials from a remote URL or git's raw stderr.
    throw new Error(`git ${args[0]} failed. Check the checkout, branch head and write permissions.`);
  }
}

interface CheckedChangeset extends ChangesetToCommit {
  directory: string;
  octokit: ReturnType<typeof github.getOctokit>;
}

/** Stage exactly one new file and compare-and-swap only the checked branch. */
export async function commitChangeset({ filename, content, directory, octokit }: CheckedChangeset): Promise<void> {
  const { context } = github;
  const head = context.payload.pull_request?.head;
  if (!isCommit(head?.sha) || !await isCurrentPR(octokit, context)) {
    throw new Error('The pull request head changed. Run a fresh check.');
  }
  if (head.ref === context.payload.repository?.default_branch || head.ref === context.payload.pull_request?.base?.ref) {
    throw new Error('Automatic changesets require a feature branch.');
  }
  const branch = 'refs/heads/' + head.ref;
  git('check-ref-format', branch);
  if (git('rev-parse', 'HEAD') !== head.sha) {
    throw new Error('Check out the exact pull request head before creating a changeset.');
  }
  git('diff', '--cached', '--quiet');
  if (!/^[a-zA-Z0-9_-]+\.md$/.test(filename) || !content.trim()) {
    throw new Error('Invalid generated changeset.');
  }

  let path = '';
  for (const segment of directory.split('/')) {
    if (!segment || segment === '.' || segment === '..' || segment.toLowerCase() === '.git' || /[:\\\0]/.test(segment)) {
      throw new Error('Invalid changeset directory.');
    }
    path = path ? path + '/' + segment : segment;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Refusing to write through a changeset directory symlink.');
    }
    mkdirSync(path, { recursive: true });
  }
  const file = path + '/' + filename;
  writeFileSync(file, content, { encoding: 'utf-8', flag: 'wx' });
  git('add', '--', file);
  git('commit', '--only', '-m', `chore: add changeset ${filename}`, '--', file);

  const [commit, ...parents] = git('rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
  if (!isCommit(commit) || parents.length !== 1 || parents[0] !== head.sha) {
    throw new Error('The generated commit must be a direct child of the checked head.');
  }
  git('push', `--force-with-lease=${branch}:${head.sha}`, 'origin', `HEAD:${branch}`);
}
