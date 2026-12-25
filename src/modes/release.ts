import * as core from '@actions/core';
import * as github from '@actions/github';
import { existsSync } from 'node:fs';
import { join, extname, relative } from 'node:path';
import { proposalSources, readApproval, validSha } from '../github/approvals.js';
import { writeReport } from '../report.js';
import { bundledRuntime } from '../runtime/bundled.js';
import type { ContractualRuntime, Inspection } from '../runtime/contractual.js';
import { createOrUpdateVersionPR, verifyProposalBase } from '../github/pull-requests.js';
import {
  createGitTag,
  createRelease,
  uploadReleaseAsset,
  formatTag,
  isPrerelease,
  tagExists,
} from '../github/releases.js';
import { renderVersionPRBody } from '../render/version-pr.js';
import { renderReleaseNotes } from '../render/release-notes.js';
import { extractChangelogSection } from '../lib/changelog.js';
import type { ActionInputs, ResolvedConfig } from '../types.js';

export async function runRelease(inputs: ActionInputs, runtime: ContractualRuntime = bundledRuntime): Promise<void> {
  const context = github.context;
  const evidence: Record<string, unknown> = {};
  let summary: string;
  try {
    summary = await processRelease(inputs, runtime, evidence);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not complete release.';
    await writeReport(inputs, context.sha, { ...evidence, errors: [{ message }] },
      'Contractual release failed. See the workflow report for details.');
    throw error;
  }
  await writeReport(inputs, context.sha, evidence, summary);
}

async function processRelease(
  inputs: ActionInputs, runtime: ContractualRuntime, evidence: Record<string, unknown>,
): Promise<string> {
  const context = github.context;
  const { payload, eventName, repo, ref, sha } = context;
  const baseBranch = inputs.baseBranch || payload.repository?.default_branch || 'next';
  if (!['push', 'workflow_dispatch'].includes(eventName) || ref !== `refs/heads/${baseBranch}` ||
      (context.runId && (!validSha(sha) || !payload.repository?.full_name)) ||
      (payload.repository?.full_name && payload.repository.full_name !== `${repo.owner}/${repo.repo}`) ||
      (payload.head_commit?.id && payload.head_commit.id !== sha) ||
      (payload.ref && payload.ref !== ref && !(eventName === 'workflow_dispatch' && payload.ref === baseBranch)) ||
      (payload.after !== undefined && payload.after !== sha) || payload.deleted || payload.forced) {
    throw new Error(`Release mode must run on a push or manual run on ${baseBranch}.`);
  }

  const octokit = github.getOctokit(inputs.githubToken);
  const inspection = await runtime.inspect();
  const { config, changesets } = inspection;
  if (config.versioning?.mode === 'fixed') throw new Error('Fixed versioning is not implemented. Use independent versioning.');

  // Inspect the two Git trees on branch events even if the checkout lacks the
  // file. A deletion must not silently re-enable the legacy tag/upload path.
  const recordPath = join(config.configDir, '.contractual/release.json');
  const checkApproval = payload.after !== undefined || eventName === 'workflow_dispatch' ||
    inspection.report !== undefined || (!changesets.length && (context.runId || existsSync(recordPath)));
  const approval = checkApproval
    ? await readApproval(octokit, context, inspection, relative(process.cwd(), recordPath).replaceAll('\\', '/'))
    : 'legacy';

  if (typeof approval === 'object') {
    const { approvalSha, releaseId, tag } = approval;
    Object.assign(evidence, approval);
    if (!tag && inputs.createReleases) {
      throw new Error('Disabling the group tag requires disabling GitHub Releases.');
    }
    const created: string[] = [];
    if (tag && !(await tagExists(octokit, context, releaseId, approvalSha))) {
      await createGitTag(releaseId, `Contractual release ${releaseId}`, approvalSha);
      created.push(releaseId);
    }
    const releaseCreated = eventName === 'push';
    core.setOutput('created-tags', JSON.stringify(created));
    core.setOutput('release-id', releaseId);
    core.setOutput('release-created', String(releaseCreated));
    Object.assign(evidence, { createdTags: created, releaseCreated });
    return `Approved Contractual release \`${releaseId}\` at \`${approvalSha}\`.`;
  }

  const legacy = approval === 'legacy' && inspection.associations === undefined;
  if (legacy && checkApproval && existsSync(recordPath)) {
    throw new Error('Cannot verify Git approval. The checkout contains an unconfirmed release record.');
  }
  if (legacy && inputs.tagPrefix !== 'contract' && config.contracts.length > 1) {
    throw new Error('Multiple contracts require tag-prefix: contract to avoid tag collisions.');
  }

  if (changesets.length > 0) {
    const sources = proposalSources(inspection);
    const proposal = await handleVersioning(octokit, context, { ...inspection, sources }, inputs, runtime);
    Object.assign(evidence, proposal, { sources });
    return `[Review the proposed contract versions](${proposal.versionPrUrl}).`;
  }

  if (legacy) {
    const versionMergeInfo = await checkIfVersionMerge(octokit, context, config);
    if (versionMergeInfo) {
      evidence.contracts = versionMergeInfo.bumps;
      const result = await handlePostRelease(octokit, context, config, versionMergeInfo, inputs, runtime);
      Object.assign(evidence, result);
      return `Processed ${versionMergeInfo.bumps.length} legacy contract version changes.`;
    }
  }
  return 'No new Git approval or pending changesets.';
}

/**
 * Handle versioning when changesets exist
 */
async function handleVersioning(
  octokit: ReturnType<typeof github.getOctokit>,
  context: typeof github.context,
  inspection: Inspection,
  inputs: ActionInputs,
  runtime: ContractualRuntime
) {
  const { config } = inspection;
  await verifyProposalBase(octokit, context);
  const { bumps: bumpResults, consumedChangesets, contractualDir } = await runtime.version(inspection, inputs);
  const changelogPath = join(config.configDir, 'CHANGELOG.md');

  // Set bumped-versions output
  const bumpedVersions: Record<string, string> = Object.create(null);
  for (const bump of bumpResults) {
    bumpedVersions[bump.contract] = bump.newVersion;
  }
  core.setOutput('bumped-versions', JSON.stringify(bumpedVersions));

  // Render PR body
  const prBody = renderVersionPRBody({
    bumps: bumpResults,
    consumedChangesets,
  });

  try {
    const prUrl = await createOrUpdateVersionPR(octokit, context, {
      branch: inputs.versionPrBranch,
      title: inputs.versionPrTitle,
      body: prBody,
      baseBranch: inputs.baseBranch,
      files: [contractualDir, changelogPath, ...config.contracts.map(c => c.absolutePath)]
        .filter(path => existsSync(path))
        .map(path => relative(process.cwd(), path)),
    });

    core.setOutput('version-pr-url', prUrl);
    core.info(`Version Contracts PR: ${prUrl}`);
    return { versionPrUrl: prUrl, contracts: bumpResults, consumedChangesets };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new Error(`Failed to create Version PR: ${message}`);
  }
}

/**
 * Information about a version merge commit
 */
interface VersionMergeInfo {
  /** Contracts that were bumped with their old and new versions */
  bumps: Array<{
    contract: string;
    oldVersion: string;
    newVersion: string;
  }>;
}

/**
 * Handle post-release when Version PR was merged
 * Creates git tags and GitHub Releases for each bumped contract
 */
async function handlePostRelease(
  octokit: ReturnType<typeof github.getOctokit>,
  context: typeof github.context,
  config: ResolvedConfig,
  mergeInfo: VersionMergeInfo,
  inputs: ActionInputs,
  runtime: ContractualRuntime
) {
  const snapshots = await runtime.snapshotPaths(config);
  const createdTags: string[] = [];
  const releaseUrls: string[] = [];
  const failures: string[] = [];

  for (const bump of mergeInfo.bumps) {
    const { contract: contractName, oldVersion, newVersion } = bump;

    // Find contract config
    const contract = config.contracts.find((c) => c.name === contractName);
    if (!contract) throw new Error(`Cannot release unknown contract: ${contractName}`);

    // Format tag name
    const tagName = formatTag(contractName, newVersion, inputs.tagPrefix);

    // Check if tag already exists (idempotency)
    // Create git tag
    try {
      if (!(await tagExists(octokit, context, tagName))) {
        await createGitTag(tagName, `Release ${contractName} ${newVersion}`, context.sha);
        createdTags.push(tagName);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      core.warning(`Failed to create tag ${tagName}: ${message}`);
      failures.push(`${tagName}: ${message}`);
      continue;
    }

    // Create GitHub Release
    if (inputs.createReleases) {
      try {
        // Extract changelog section for this version
        const changes = extractChangelogSection(contractName, newVersion, join(config.configDir, 'CHANGELOG.md'));

        const releaseNotes = renderReleaseNotes({
          contractName,
          oldVersion,
          newVersion,
          changes,
          bumpType: detectBumpType(oldVersion, newVersion),
        });

        const release = await createRelease(octokit, context, {
          tagName,
          releaseName: `${contractName} v${newVersion}`,
          body: releaseNotes,
          prerelease: isPrerelease(newVersion),
        });

        releaseUrls.push(release.url);

        // Attach spec file as asset
        if (inputs.attachSpecs && contract) {
          const snapshotPath = Object.hasOwn(snapshots, contractName) ? snapshots[contractName] : undefined;
          if (!snapshotPath || !existsSync(snapshotPath)) {
            throw new Error(`Missing release snapshot for ${contractName}`);
          }
          if (snapshotPath && existsSync(snapshotPath)) {
            const ext = extname(snapshotPath);
            const assetName = `${contractName}-${newVersion}${ext}`;

            try {
              await uploadReleaseAsset(octokit, context, release.id, {
                name: assetName,
                path: snapshotPath,
              });
              core.info(`Attached spec: ${assetName}`);
            } catch (error) {
              const message = error instanceof Error ? error.message : 'Unknown error';
              core.warning(`Failed to attach spec ${assetName}: ${message}`);
              failures.push(`${assetName}: ${message}`);
            }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        core.warning(`Failed to create release for ${tagName}: ${message}`);
        failures.push(`${tagName}: ${message}`);
      }
    }
  }

  // Set outputs
  core.setOutput('created-tags', JSON.stringify(createdTags));
  core.setOutput('release-urls', JSON.stringify(releaseUrls));
  if (failures.length) throw new Error(`Release incomplete; rerun to resume: ${failures.join('; ')}`);

  core.info(`Created ${createdTags.length} tag(s) and ${releaseUrls.length} release(s)`);
  return { createdTags, releaseUrls };
}

/**
 * Detect bump type by comparing versions
 */
function detectBumpType(oldVersion: string, newVersion: string): 'major' | 'minor' | 'patch' {
  const oldParts = oldVersion.split('.').map((p) => parseInt(p.split('-')[0], 10));
  const newParts = newVersion.split('.').map((p) => parseInt(p.split('-')[0], 10));

  if (newParts[0] > oldParts[0]) return 'major';
  if (newParts[1] > oldParts[1]) return 'minor';
  return 'patch';
}

/**
 * Check if current commit is a version merge (modified versions.json)
 * Returns bump information if it is, null otherwise
 */
async function checkIfVersionMerge(
  octokit: ReturnType<typeof github.getOctokit>,
  context: typeof github.context,
  config: ResolvedConfig
): Promise<VersionMergeInfo | null> {
  const versionsPath = relative(process.cwd(), join(config.configDir, '.contractual/versions.json')).replaceAll('\\', '/');
  try {
    const { data: commit } = await octokit.rest.repos.getCommit({
      owner: context.repo.owner,
      repo: context.repo.repo,
      ref: context.sha,
    });

    // Compare contents directly: commit.files is paginated and may omit versions.json.

    // Get the current versions.json content
    const { data: currentContent } = await octokit.rest.repos.getContent({
      owner: context.repo.owner,
      repo: context.repo.repo,
      path: versionsPath,
      ref: context.sha,
    });

    // Get the parent commit's versions.json content
    const parentSha = commit.parents?.[0]?.sha;
    let previousVersions: Record<string, { version: string }> = {};

    if (parentSha) {
      try {
        const { data: previousContent } = await octokit.rest.repos.getContent({
          owner: context.repo.owner,
          repo: context.repo.repo,
          path: versionsPath,
          ref: parentSha,
        });

        if ('content' in previousContent) {
          const decoded = Buffer.from(previousContent.content, 'base64').toString('utf-8');
          previousVersions = JSON.parse(decoded);
        }
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        // Parent might not have versions.json (first version)
        core.debug('Could not read parent versions.json - assuming first release');
      }
    }

    // Parse current versions
    let currentVersions: Record<string, { version: string }> = {};
    if ('content' in currentContent) {
      const decoded = Buffer.from(currentContent.content, 'base64').toString('utf-8');
      currentVersions = JSON.parse(decoded);
    }

    // Calculate bumps by comparing versions
    const bumps: VersionMergeInfo['bumps'] = [];

    for (const [contractName, entry] of Object.entries(currentVersions)) {
      const currentVersion = entry.version;
      const previousVersion = previousVersions[contractName]?.version ?? '0.0.0';

      if (currentVersion !== previousVersion) {
        bumps.push({
          contract: contractName,
          oldVersion: previousVersion,
          newVersion: currentVersion,
        });
        core.info(`Detected bump: ${contractName} ${previousVersion} → ${currentVersion}`);
      }
    }

    if (bumps.length === 0) {
      core.debug('versions.json modified but no version changes detected');
      return null;
    }

    return { bumps };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    if ((error as { status?: number }).status === 404) return null;
    throw new Error(`Failed to check if version merge: ${message}`);
  }
}
