import * as core from '@actions/core';
import * as github from '@actions/github';
import { checkedOutRevision } from '../github/pr-head.js';
import { bundledRuntime } from '../runtime/bundled.js';
import type { CheckResult, ContractualRuntime, Inspection } from '../runtime/contractual.js';
import { postOrUpdateComment } from '../github/comments.js';
import { commitChangeset } from '../github/commits.js';
import { renderPRComment } from '../render/pr-comment.js';
import { renderCheckEvidence } from '../render/pr-evidence.js';
import { redact, writeReport } from '../report.js';
import { assessComparisons, evaluateCoverage } from './pr-policy.js';
import { isCommit, type Diagnostic } from './pr-types.js';
import type { ActionInputs } from '../types.js';

async function compare(runtime: ContractualRuntime, { config }: Inspection): Promise<CheckResult> {
  // The bundled engine treats these placeholders as executable shell commands.
  if (config.contracts.some(c => (c.lint && c.lint.includes('{spec}')) ||
      (c.breaking && /\{(?:old|new)\}/.test(c.breaking)))) {
    throw new Error('PR checks require built-in linters and differs. Custom commands cannot run from a pull request.');
  }
  const result = await runtime.check(config);
  const history = result.history;
  if (history?.missing.length && history.canFetch === true && runtime.fetchHistory && history.missing.every(isCommit)) {
    // Retry the comparison once. Fetching objects by itself proves no verdict.
    try {
      await runtime.fetchHistory(history.missing);
    } catch {
      // Keep the original evidence, including any independent completed comparison.
      return result;
    }
    const retry = await runtime.check(config);
    return retry.pr || retry.cumulative ? retry : result;
  }
  return result;
}

export async function runPRCheck(inputs: ActionInputs, runtime: ContractualRuntime = bundledRuntime): Promise<void> {
  const { context } = github;
  const pr = context.payload.pull_request;
  if (!pr?.number || context.eventName !== 'pull_request') {
    throw new Error('This action must run on pull_request events');
  }

  const octokit = github.getOctokit(inputs.githubToken);
  const repository = context.payload.repository?.full_name;
  const trusted = repository === `${context.repo.owner}/${context.repo.repo}` && pr.head?.repo?.full_name === repository;
  const versionPR = !!inputs.versionPrBranch && pr.head?.ref === inputs.versionPrBranch;
  const outputs: Record<string, boolean> = { 'changeset-created': false };
  const errors: Diagnostic[] = [];
  const evidence: Record<string, unknown> = { errors, outputs };
  let sourceSha = '';
  let body: string;
  let relevant = true;

  try {
    // Both engines load project configuration and pending intent from this checkout.
    if (!isCommit(pr.head?.sha) || !isCommit(pr.base?.sha) || !isCommit(context.sha)) {
      throw new Error('Expected full commit IDs for the PR head, base and proposed merge.');
    }
    const checkout = checkedOutRevision();
    if (checkout !== pr.head.sha && checkout !== context.sha) {
      throw new Error('The checkout does not match this pull request. Check out the event head or proposed merge.');
    }
    evidence.checkoutSha = checkout;
    sourceSha = checkout;
    const inspection = await runtime.inspect();
    const check = await compare(runtime, inspection);
    const { legacy, prBreaking, cumulativeBreaking, errors: failures } = assessComparisons(check, pr.head.sha, context.sha);
    errors.push(...failures);
    if (!legacy) sourceSha = pr.head.sha;
    if (prBreaking !== undefined) outputs['has-pr-breaking'] = prBreaking;
    if (cumulativeBreaking !== undefined) outputs['has-breaking'] = cumulativeBreaking;
    evidence.lintResults = check.lintResults;
    if (legacy) evidence.snapshot = check.diffResults;
    else Object.assign(evidence, { pr: check.pr, cumulative: check.cumulative, packaging: check.packaging, history: check.history });

    const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
      ...context.repo, pull_number: pr.number, per_page: 100,
    });
    if (pr.changed_files > files.length) throw new Error('GitHub returned an incomplete list of PR files.');
    const coverage = !failures.length ? evaluateCoverage(inspection, check, files) : undefined;
    if (coverage) {
      evidence.coverage = coverage.coverage;
      outputs['has-changes'] = coverage.hasChanges;
    }
    if (check.lintResults.some(r => r.errors.length)) errors.push({ message: 'Lint errors found.' });
    if (inputs.failOnBreaking && (legacy ? cumulativeBreaking : prBreaking)) {
      errors.push({ message: legacy ? 'Breaking changes detected against the snapshot.' : 'This PR introduces breaking changes.' });
    }

    if (coverage?.diagnostics.length) {
      if (inputs.autoChangeset && trusted && !versionPR && !errors.length &&
          coverage.generate.length === coverage.diagnostics.length) {
        try {
          const changeset = await runtime.createChangeset(coverage.generate);
          await commitChangeset({ ...changeset, directory: coverage.directory, octokit });
          outputs['changeset-created'] = true;
          if (!legacy) errors.push({ message: 'Run a fresh check on the new changeset commit.' });
        } catch (error) {
          const detail = error instanceof Error ? error.message : 'Unknown error';
          const message = redact(inputs, 'Could not create the changeset. ' + detail);
          core.warning(message);
          evidence.changesetError = message;
        }
      }
      if (!outputs['changeset-created'] && (!legacy || inspection.config.changeset?.requireOnPR !== false)) {
        errors.push(...coverage.diagnostics);
      }
    }

    relevant = !!outputs['has-changes'] || errors.length > 0;
    if (legacy) {
      body = renderPRComment({
        lintResults: check.lintResults,
        diffResults: check.diffResults,
        hasChangeset: !!coverage?.hasChanges && !coverage.diagnostics.length,
        changesetCreated: outputs['changeset-created'],
        aiExplanation: null,
      });
    } else {
      const repoUrl = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}`;
      const rendered = renderCheckEvidence(repoUrl, check, files, errors, outputs, inputs.failOnBreaking);
      body = rendered.body;
      evidence.links = rendered.links;
      for (const { file, line, messages } of rendered.annotations) {
        core.error(redact(inputs, [...messages].join('\n')), { file, startLine: line });
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to check the project.';
    errors.push({ message });
    body = '## Contractual · Check failed\n\nSee the workflow report and job logs for details.';
  }

  if (trusted && sourceSha) {
    try {
      const comment = redact(inputs, body);
      if (relevant) await postOrUpdateComment(octokit, context, pr.number, comment);
      else await postOrUpdateComment(octokit, context, pr.number, comment, false);
    } catch {
      const message = 'Could not post the PR comment. Check pull request write permissions.';
      core.warning(message);
      evidence.commentError = message;
    }
  }
  for (const [key, value] of Object.entries(outputs)) core.setOutput(key, String(value));
  await writeReport(inputs, sourceSha, evidence, body);
  if (errors.length) core.setFailed(redact(inputs, errors.map(error => error.message).join('\n')));
}
