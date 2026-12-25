import * as core from '@actions/core';
import { context } from '@actions/github';
import { execFileSync, spawnSync } from 'node:child_process';
import { isCommit } from '../modes/pr-types.js';
import type { ActionInputs, ChangesetToCommit, DiffResult } from '../types.js';
import type { CheckResult, ContractualRuntime, Inspection, VersionResult } from './contractual.js';

interface NativeInspection extends Inspection {
  contractualDir: string;
  snapshots: Record<string, string>;
  snapshotError?: string;
}

/** Native engine adapter. The executable is an absolute verified install path. */
export class NativeRuntime implements ContractualRuntime {
  private inspection?: NativeInspection;

  constructor(
    private readonly executable: string,
    private readonly cwd = process.cwd(),
    private readonly allowHistoryFetch = false,
  ) {}

  private invoke<T>(operation: string, input?: unknown): T {
    const result = spawnSync(this.executable, ['action', operation], {
      cwd: this.cwd,
      encoding: 'utf8',
      input: input === undefined ? undefined : JSON.stringify(input),
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      shell: false,
    });
    if (result.error) throw new Error(`Native CLI ${operation} failed: ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`Native CLI ${operation} failed (${result.signal || result.status}): ${result.stderr.trim()}`);
    }
    if (result.stderr.trim()) core.warning(result.stderr.trim());
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new Error(`Native CLI ${operation} returned invalid JSON`);
    }
  }

  async inspect(): Promise<Inspection> {
    this.inspection = this.invoke<NativeInspection>('inspect');
    return this.inspection;
  }

  async check(): Promise<CheckResult> {
    const pr = context.payload.pull_request;
    // The original protocol ignores stdin for check. Never derive a PR verdict
    // from its snapshot diff. Only the CLI can resolve both baselines.
    const revisions = context.eventName === 'pull_request' && pr &&
      isCommit(pr.base?.sha) && isCommit(pr.head?.sha) && isCommit(context.sha)
      ? { baseSha: pr.base.sha, headSha: pr.head.sha, proposedMergeSha: context.sha }
      : undefined;
    const result = this.invoke<CheckResult>('check', revisions);
    if (result.history && !this.allowHistoryFetch) result.history.canFetch = false;
    return result;
  }

  async fetchHistory(missing: string[]): Promise<void> {
    if (!this.allowHistoryFetch || context.eventName !== 'pull_request') {
      throw new Error('History retrieval is disabled. Check out the full history with fetch-depth: 0.');
    }
    if (!missing.length || !missing.every(isCommit)) {
      throw new Error('The native checker must identify missing history with full commit IDs.');
    }

    // Use the workflow repository, never a remote or ref from the PR. Fetch
    // objects only, leaving the checkout, local refs and tags unchanged.
    const { owner, repo } = context.repo;
    const url = new URL(`/${owner}/${repo}.git`, context.serverUrl);
    if (url.protocol !== 'https:' || url.origin !== new URL(context.serverUrl).origin) {
      throw new Error('History retrieval requires the GitHub repository HTTPS URL.');
    }
    const options = { cwd: this.cwd, encoding: 'utf8' as const, stdio: 'pipe' as const };
    try {
      const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], options).trim() === 'true';
      execFileSync('git', [
        '-c', 'http.followRedirects=false', 'fetch', '--no-tags', '--no-recurse-submodules',
        '--no-write-fetch-head', ...(shallow ? ['--unshallow'] : []), url.href, ...new Set(missing),
      ], { ...options, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    } catch {
      throw new Error('Cannot fetch comparison history. Grant contents: read and check out with fetch-depth: 0.');
    }
  }

  async createChangeset(results: DiffResult[]): Promise<ChangesetToCommit> {
    const changeset = this.invoke<ChangesetToCommit>('changeset', { results });
    if (!/^[a-z0-9-]+\.md$/.test(changeset.filename) || typeof changeset.content !== 'string') {
      throw new Error('Native CLI returned an invalid changeset');
    }
    return changeset;
  }

  async version(inspection: Inspection, inputs: ActionInputs): Promise<VersionResult> {
    const result = this.invoke<VersionResult>('version', {
      preReleaseTag: inputs.preReleaseTag,
      syncVersion: inputs.syncVersion,
      // Older executables reject unknown fields. Only an engine providing
      // association evidence on inspect participates in source attribution.
      sources: inspection.associations ? inspection.sources : undefined,
    });
    for (const bump of result.bumps) {
      core.info(`Bumped ${bump.contract}: ${bump.oldVersion} → ${bump.newVersion} (${bump.bumpType})`);
    }
    return result;
  }

  async snapshotPaths(): Promise<Record<string, string>> {
    if (!this.inspection) await this.inspect();
    if (!this.inspection?.contractualDir) throw new Error('No .contractual directory found');
    if (this.inspection.snapshotError) throw new Error(this.inspection.snapshotError);
    return this.inspection.snapshots;
  }
}
