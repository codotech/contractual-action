import * as core from '@actions/core';
import { spawnSync } from 'node:child_process';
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

  constructor(private readonly executable: string, private readonly cwd = process.cwd()) {}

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
    return this.invoke<CheckResult>('check');
  }

  async createChangeset(results: DiffResult[]): Promise<ChangesetToCommit> {
    const changeset = this.invoke<ChangesetToCommit>('changeset', { results });
    if (!/^[a-z0-9-]+\.md$/.test(changeset.filename) || typeof changeset.content !== 'string') {
      throw new Error('Native CLI returned an invalid changeset');
    }
    return changeset;
  }

  async version(_inspection: Inspection, inputs: ActionInputs): Promise<VersionResult> {
    const result = this.invoke<VersionResult>('version', {
      preReleaseTag: inputs.preReleaseTag,
      syncVersion: inputs.syncVersion,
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
