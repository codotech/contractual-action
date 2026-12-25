import * as core from '@actions/core';
import { context } from '@actions/github';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActionInputs } from './types.js';

export const reportVersion = '1';

export function reportPath(mode: ActionInputs['mode'] | 'publish'): string {
  return join(process.env.RUNNER_TEMP || tmpdir(), `contractual-${mode}-${randomUUID()}.json`);
}

/** Runner log masking does not extend to comments, summaries or files. */
export function redact(
  inputs: Partial<Pick<ActionInputs, 'githubToken' | 'anthropicApiKey'>>, text: string, secrets: string[] = [],
): string {
  for (const secret of [inputs.githubToken, inputs.anthropicApiKey, ...secrets]) {
    if (secret) text = text.replaceAll(secret, '***');
  }
  return text
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1***@')
    .replace(/(\b(?:authorization:\s*(?:basic|bearer)|_authToken\s*=)\s*)\S+/gi, '$1***');
}

/** Evidence is stored outside the checkout and is never consumed as authorization. */
export async function writeReport(
  inputs: ActionInputs,
  sourceSha: string,
  evidence: Record<string, unknown>,
  summary: string,
): Promise<void> {
  if (!context.runId) return; // No GitHub run when invoked as a local library.

  const { owner, repo } = context.repo;
  const report = {
    errors: [],
    ...evidence,
    version: reportVersion,
    mode: inputs.mode,
    repository: `${owner}/${repo}`,
    event: context.eventName,
    runId: context.runId,
    attempt: context.runAttempt,
    sourceSha,
  };
  const path = reportPath(inputs.mode);
  const json = JSON.stringify(report, (_, value) => typeof value === 'string' ? redact(inputs, value) : value, 2);
  await writeFile(path, json + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  core.setOutput('report-version', reportVersion);
  core.setOutput('report-path', path);
  core.setOutput('source-sha', sourceSha);

  try {
    await core.summary.addRaw(redact(inputs, summary), true).write();
  } catch {
    core.warning('Could not write the GitHub job summary. See report-path for the full result.');
  }
}
