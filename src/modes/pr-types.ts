import type { Change, DiffResult } from '../types.js';

export interface SourceLine {
  file: string;
  line: number;
}

export interface LocatedChange extends Change {
  before?: SourceLine;
  after?: SourceLine;
  operation?: string;
}

export interface Comparison {
  from: string;
  to: string;
  results: (Omit<DiffResult, 'changes'> & { changes: LocatedChange[] })[];
}

export interface Diagnostic {
  message: string;
  scope?: string;
  remedy?: string;
  file?: string;
  line?: number;
  chain?: string[];
}

/** Optional extension of the snapshot-only CLI protocol. */
export interface PRCheckEvidence {
  pr?: Comparison;
  cumulative?: Comparison;
  errors?: Diagnostic[];
  history?: { missing: string[]; canFetch: boolean };
  packaging?: { contract: string; file: string; minimum: string }[];
}

export interface PRFile {
  filename: string;
  status: string;
  patch?: string;
}

export function isCommit(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && value !== '0'.repeat(40);
}
