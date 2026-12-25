import { validSha } from '../github/approvals.js';

export interface Identity {
  releaseId: string;
  approvalSha: string;
}

export function validIdentity({ releaseId, approvalSha }: Identity): boolean {
  return validSha(approvalSha) && typeof releaseId === 'string' &&
    releaseId.length <= 248 && releaseId.startsWith(approvalSha.slice(0, 7) + '-') &&
    /^[0-9a-f]{7}-[a-z]+-[a-z]+-[a-z]+$/.test(releaseId);
}

export interface PackageRef {
  name: string;
  version: string;
}

export interface Delivery extends PackageRef {
  newlyUploaded: boolean;
  verified: boolean;
  error?: string;
}

export interface PublicationRun extends Identity {
  repository: string;
  runId: number;
  attempt: number;
  mode: 'publish';
  sourceSha: string;
}

export interface PublicationEvidence extends PublicationRun {
  deliveries: Delivery[];
  requiredGitHubOperationsSucceeded: boolean;
  links?: Record<string, string>;
  downloads?: (PackageRef & { available: boolean })[];
  feedback?: { number: number; error?: string }[];
}

export function validRun(run: PublicationRun): boolean {
  return validIdentity(run) && run.mode === 'publish' && run.sourceSha === run.approvalSha &&
    /^[\w.-]+\/[\w.-]+$/.test(run.repository) &&
    Number.isSafeInteger(run.runId) && run.runId > 0 &&
    Number.isSafeInteger(run.attempt) && run.attempt > 0;
}
