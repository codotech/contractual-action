import type { PRCheckEvidence } from '../modes/pr-types.js';
import type { ActionInputs, BumpResult, ChangesetFile, ChangesetToCommit, DiffResult, LintResult, ResolvedConfig } from '../types.js';

export interface SourcePR {
  number: number;
  landedSha: string;
}

export interface Inspection {
  config: ResolvedConfig;
  changesets: ChangesetFile[];
  associations?: Array<SourcePR & { contract: string; verified: boolean; amendment?: boolean }>;
  sources?: Record<string, SourcePR[]>;
  report?: unknown;
}

export interface CheckResult extends PRCheckEvidence {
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
  fetchHistory?(missing: string[]): Promise<void>;
  createChangeset(results: DiffResult[]): Promise<ChangesetToCommit>;
  version(inspection: Inspection, inputs: ActionInputs): Promise<VersionResult>;
  snapshotPaths(config: ResolvedConfig): Promise<Record<string, string>>;
}
