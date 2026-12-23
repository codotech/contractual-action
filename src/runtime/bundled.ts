import * as core from '@actions/core';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadConfig, getLinter, getDiffer, diffContracts, readChangesets, aggregateBumps,
  createChangeset, VersionManager, extractContractChanges, appendChangelog,
  findContractualDir, incrementVersion, incrementVersionWithPreRelease, updateSpecVersion, CHANGESETS_DIR,
} from '@contractual/cli';
import type { ActionInputs, BumpResult, DiffResult, LintResult, ResolvedConfig } from '../types.js';
import type { ContractualRuntime, Inspection, VersionResult } from './contractual.js';

async function version(inspection: Inspection, inputs: ActionInputs): Promise<VersionResult> {
  const { config, changesets } = inspection;
  const contractualDir = findContractualDir(config.configDir);
  if (!contractualDir) {
    throw new Error('No .contractual directory found');
  }

  // Aggregate bumps (highest wins per contract)
  const aggregatedBumps = aggregateBumps(changesets);
  const unknown = Object.keys(aggregatedBumps).filter(name => !config.contracts.some(c => c.name === name));
  if (unknown.length) throw new Error(`Unknown contracts in changesets: ${unknown.join(', ')}. No changesets were consumed.`);

  // Initialize version manager
  const versionManager = new VersionManager(contractualDir);

  // Process each contract bump
  const bumpResults: BumpResult[] = [];
  const consumedChangesets: string[] = [];

  for (const [contractName, bumpType] of Object.entries(aggregatedBumps)) {
    const contract = config.contracts.find((c) => c.name === contractName);
    if (!contract) {
      core.warning(`Contract "${contractName}" not found in config, skipping.`);
      continue;
    }

    let oldVersion: string;
    let newVersion: string;

    const shouldSyncVersion = inputs.syncVersion && contract.syncVersion !== false;

    if (inputs.preReleaseTag) {
      // Pre-release mode: calculate version with tag and use setVersion
      oldVersion = versionManager.getVersion(contractName) ?? '0.0.0';
      newVersion = incrementVersionWithPreRelease(oldVersion, bumpType, inputs.preReleaseTag);
      if (shouldSyncVersion) {
        updateSpecVersion(contract.absolutePath, newVersion, contract.type);
      }
      versionManager.setVersion(contractName, newVersion, contract.absolutePath);
    } else {
      // Normal mode: compute version first, update spec, then bump (snapshot includes updated version)
      oldVersion = versionManager.getVersion(contractName) ?? '0.0.0';
      newVersion = incrementVersion(oldVersion, bumpType);
      if (shouldSyncVersion) {
        updateSpecVersion(contract.absolutePath, newVersion, contract.type);
      }
      versionManager.bump(contractName, bumpType, contract.absolutePath);
    }

    // Extract changes text from changesets
    const changes = extractContractChanges(changesets, contractName);

    bumpResults.push({
      contract: contractName,
      oldVersion,
      newVersion,
      bumpType,
      changes,
    });

    const tagSuffix = inputs.preReleaseTag ? ` [${inputs.preReleaseTag}]` : '';
    core.info(`Bumped ${contractName}: ${oldVersion} → ${newVersion} (${bumpType})${tagSuffix}`);
  }

  // Append to CHANGELOG.md
  const changelogPath = join(config.configDir, 'CHANGELOG.md');
  appendChangelog(changelogPath, bumpResults);
  core.info('Updated CHANGELOG.md');

  // Delete consumed changeset files
  const changesetsDir = join(contractualDir, CHANGESETS_DIR);
  for (const changeset of changesets) {
    const changesetPath = join(changesetsDir, changeset.filename);
    unlinkSync(changesetPath);
    consumedChangesets.push(changeset.filename);
    core.debug(`Deleted changeset: ${changeset.filename}`);
  }

  return { bumps: bumpResults, consumedChangesets, contractualDir };
}

/**
 * Run lint for all contracts in config
 */
async function runLint(config: ResolvedConfig): Promise<LintResult[]> {
  const results: LintResult[] = [];

  for (const contract of config.contracts) {
    // Skip if linting disabled
    if (contract.lint === false) {
      core.debug(`Skipping lint for ${contract.name} (disabled)`);
      continue;
    }

    try {
      const linter = getLinter(contract.type, contract.lint);

      if (!linter) {
        throw new Error(`No linter available for ${contract.type}. Configure a custom lint command or set lint: false.`);
      }

      const result = await linter(contract.absolutePath);
      results.push({
        ...result,
        contract: contract.name,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Linter failed';
      results.push({
        contract: contract.name,
        specPath: contract.absolutePath,
        errors: [{ path: '', message, severity: 'error' }],
        warnings: [],
      });
    }
  }

  return results;
}

/**
 * Run diff for all contracts - returns ALL classified changes.
 * This is the primitive used by both `diff` and `breaking` CLI commands.
 * The action decides separately whether to fail based on inputs.failOnBreaking.
 */
async function runDiff(config: ResolvedConfig): Promise<DiffResult[]> {
  for (const contract of config.contracts) {
    if (contract.breaking !== false && !getDiffer(contract.type, contract.breaking)) {
      throw new Error(`No differ available for ${contract.type}. Configure a custom breaking command or set breaking: false.`);
    }
  }
  const { results } = await diffContracts(config, { includeEmpty: false });
  return results;
}

export const bundledRuntime: ContractualRuntime = {
  async inspect() {
    const config = loadConfig();
    const changesets = await readChangesets(join(config.configDir, '.contractual/changesets'));
    return { config, changesets };
  },
  async check(config) {
    return { lintResults: await runLint(config), diffResults: await runDiff(config) };
  },
  async createChangeset(results) {
    return createChangeset(results);
  },
  version,
  async snapshotPaths(config) {
    const contractualDir = findContractualDir(config.configDir);
    if (!contractualDir) throw new Error('No .contractual directory found');
    const manager = new VersionManager(contractualDir);
    const paths: Record<string, string> = Object.create(null);
    for (const contract of config.contracts) {
      const path = manager.getSnapshotPath(contract.name);
      if (path) paths[contract.name] = path;
    }
    return paths;
  },
};
