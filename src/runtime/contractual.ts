import type { ActionInputs, BumpResult, ChangesetFile, ChangesetToCommit, DiffResult, LintResult, ResolvedConfig } from '../types.js';

export interface Inspection {
  config: ResolvedConfig;
  changesets: ChangesetFile[];
}

export interface CheckResult {
  lintResults: LintResult[];
  diffResults: DiffResult[];
}

export interface VersionResult {
  bumps: BumpResult[];
  consumedChangesets: string[];
  contractualDir: string;
}

/** The GitHub orchestration uses the same contract for the bundled and native engines. */
export interface ContractualRuntime {
  inspect(): Promise<Inspection>;
  check(config: ResolvedConfig): Promise<CheckResult>;
  createChangeset(results: DiffResult[]): Promise<ChangesetToCommit>;
  version(inspection: Inspection, inputs: ActionInputs): Promise<VersionResult>;
  snapshotPaths(config: ResolvedConfig): Promise<Record<string, string>>;
}
