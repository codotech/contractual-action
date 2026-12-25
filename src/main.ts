import * as core from '@actions/core';
import { redact } from './report.js';
import { runPRCheck } from './modes/pr-check.js';
import { runRelease } from './modes/release.js';
import { bundledRuntime } from './runtime/bundled.js';
import { installNativeCli } from './runtime/installer.js';
import { NativeRuntime } from './runtime/native.js';
import type { ActionInputs, TagPrefix } from './types.js';

/**
 * Parse and validate action inputs
 */
function getInputs(): ActionInputs {
  const mode = core.getInput('mode', { required: true });

  if (mode !== 'pr-check' && mode !== 'release') {
    throw new Error(`Invalid mode: "${mode}". Must be 'pr-check' or 'release'.`);
  }

  const githubToken = core.getInput('github-token');
  if (!githubToken) {
    throw new Error('github-token is required');
  }

  // Parse tag-prefix with validation
  const tagPrefixInput = core.getInput('tag-prefix') || 'contract';
  if (!['contract', 'v', 'none'].includes(tagPrefixInput)) {
    throw new Error(`Invalid tag-prefix: "${tagPrefixInput}". Must be 'contract', 'v', or 'none'.`);
  }

  return {
    mode,
    githubToken,
    nativeCliVersion: core.getInput('native-cli-version') || undefined,
    fetchHistory: core.getInput('fetch-history') === 'true',
    anthropicApiKey: core.getInput('anthropic-api-key') || undefined,
    failOnBreaking: core.getInput('fail-on-breaking') === 'true',
    autoChangeset: core.getInput('auto-changeset') === 'true',
    versionPrTitle: core.getInput('version-pr-title') || 'chore: version contracts',
    versionPrBranch: core.getInput('version-pr-branch') || 'contractual/version-contracts',
    baseBranch: core.getInput('base-branch') || undefined,
    preReleaseTag: core.getInput('pre-release-tag') || undefined,
    createReleases: core.getInput('create-releases') !== 'false',
    tagPrefix: tagPrefixInput as TagPrefix,
    attachSpecs: core.getInput('attach-specs') !== 'false',
    syncVersion: core.getInput('sync-version') !== 'false',
  };
}

async function run(): Promise<void> {
  let inputs: ActionInputs | undefined;
  try {
    inputs = getInputs();
    core.setSecret(inputs.githubToken);
    if (inputs.anthropicApiKey) core.setSecret(inputs.anthropicApiKey);

    core.debug(`Running in ${inputs.mode} mode`);

    // Existing workflows can continue to use the bundled engine.
    const runtime = inputs.nativeCliVersion
      ? new NativeRuntime(
          await installNativeCli(inputs.nativeCliVersion, inputs.githubToken),
          process.cwd(),
          inputs.fetchHistory,
        )
      : bundledRuntime;

    switch (inputs.mode) {
      case 'pr-check':
        await runPRCheck(inputs, runtime);
        break;
      case 'release':
        await runRelease(inputs, runtime);
        break;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'An unexpected error occurred';
    core.setFailed(inputs ? redact(inputs, message) : message);
  }
}

// Run and handle unhandled rejections
run().catch((error) => {
  core.setFailed(`Unhandled error: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
