import { join, relative } from 'node:path';
import type { CheckResult, Inspection } from '../runtime/contractual.js';
import type { DiffResult, SuggestedBump } from '../types.js';
import { isCommit, type Diagnostic, type PRFile } from './pr-types.js';

const priority = { none: 0, patch: 1, minor: 2, major: 3 };

function breaking(results: DiffResult[]): boolean {
  return results.some(result => result.summary.breaking > 0);
}

/** A failed scope has no verdict. Never substitute the other scope or a snapshot. */
export function assessComparisons(check: CheckResult, head: string, merge: string) {
  const errors: Diagnostic[] = [...(check.errors ?? [])];
  const legacy = !('pr' in check || 'cumulative' in check || 'history' in check || 'packaging' in check) && !errors.length;
  if (legacy) {
    return { legacy, errors, cumulativeBreaking: breaking(check.diffResults), prBreaking: undefined };
  }

  const missing = check.history?.missing ?? [];
  if (missing.length) {
    const affected = (['pr', 'cumulative'] as const).filter(scope =>
      missing.some(sha => sha === check[scope]?.from || sha === check[scope]?.to));
    errors.push({
      scope: affected.length === 1 ? affected[0] : undefined,
      message: 'Missing comparison history. Fetch the required commits or use fetch-depth: 0.',
    });
  }

  function verdict(scope: 'pr' | 'cumulative', expected: string) {
    if (errors.some(error => error.scope === scope || !['pr', 'cumulative'].includes(error.scope ?? ''))) {
      return undefined;
    }
    const comparison = check[scope];
    if (!comparison || !isCommit(comparison.from) || !isCommit(comparison.to) ||
        comparison.to !== expected || !Array.isArray(comparison.results)) {
      errors.push({ scope, message: `Missing or mismatched revisions for the ${scope} comparison.` });
      return undefined;
    }
    if (comparison.results.some(result => !result?.contract || !Array.isArray(result.changes) ||
        !Object.hasOwn(priority, result.suggestedBump) ||
        result.summary?.breaking !== result.changes.filter(c => c?.severity === 'breaking').length ||
        result.changes.some(c => !['breaking', 'non-breaking', 'patch'].includes(c?.severity)))) {
      errors.push({ scope, message: `Incomplete findings in the ${scope} comparison.` });
      return undefined;
    }
    return breaking(comparison.results);
  }
  return { legacy, errors, prBreaking: verdict('pr', head), cumulativeBreaking: verdict('cumulative', merge) };
}

function highest(bumps: Map<string, SuggestedBump>, name: string, bump: SuggestedBump) {
  if (!Object.hasOwn(priority, bump)) throw new Error(`Invalid version bump for ${name}.`);
  if (priority[bump] > priority[bumps.get(name) ?? 'none']) bumps.set(name, bump);
}

/** PR-local intent and the maximum of all pending bumps answer different questions. */
export function evaluateCoverage(inspection: Inspection, check: CheckResult, files: PRFile[]) {
  const { config, changesets } = inspection;
  const directory = relative(process.cwd(), join(config.configDir, '.contractual/changesets')).replaceAll('\\', '/');
  const paths = new Set(files.filter(f => f.status !== 'removed').map(f => f.filename));
  const names = new Set(config.contracts.map(c => c.name));
  const pending = new Map<string, SuggestedBump>();
  const intent = new Set<string>();
  for (const entry of changesets) {
    const inPR = paths.has(`${directory}/${entry.filename}`);
    for (const [name, bump] of Object.entries(entry.bumps)) {
      if (!names.has(name)) throw new Error(`Changesets reference unknown contract: ${name}.`);
      if (inPR && (!check.pr || entry.body?.trim())) intent.add(name);
      if (inPR || check.pr) highest(pending, name, bump);
    }
  }

  const introduced = (check.pr?.results ?? check.diffResults).filter(r => r.changes.length > 0);
  const touched = new Set(introduced.map(r => r.contract));
  const minimum = new Map<string, SuggestedBump>();
  for (const result of check.cumulative?.results ?? check.diffResults) {
    if (result.changes.length) highest(minimum, result.contract, result.suggestedBump);
  }
  for (const item of check.packaging ?? []) {
    if (item.minimum !== 'patch') throw new Error('Invalid package change minimum.');
    touched.add(item.contract);
    highest(minimum, item.contract, item.minimum);
  }
  const coverage = [...new Set([...touched, ...minimum.keys()])].map(contract => {
    if (!names.has(contract)) throw new Error(`Unknown changed contract: ${contract}.`);
    const required = minimum.get(contract) ?? 'none';
    const requested = pending.get(contract) ?? 'none';
    const missingIntent = touched.has(contract) && !intent.has(contract);
    return { contract, required, requested, missingIntent, insufficient: priority[requested] < priority[required] };
  });

  const uncovered = coverage.filter(c => c.insufficient || c.missingIntent);
  const diagnostics = uncovered.map(({ contract, required, missingIntent, insufficient }) => {
    const reason = missingIntent ? 'This PR needs a changeset' : 'The pending bump is insufficient';
    const requirement = insufficient ? ` of at least ${required}` : '';
    return {
      message: `${contract}: ${reason}. Add or amend a changeset with a sufficient version bump${requirement}.`,
      remedy: 'Run `contractual changeset add` or amend a relevant pending entry.',
    };
  });
  const generate: DiffResult[] = [];
  for (const item of uncovered) {
    const result = introduced.find(r => r.contract === item.contract);
    if (!result) continue; // Never synthesize intent from packaging or an earlier PR.
    const suggestedBump = item.insufficient ? item.required : result.suggestedBump;
    if (suggestedBump !== 'none') generate.push({ ...result, suggestedBump });
  }
  return { coverage, diagnostics, generate, directory, hasChanges: touched.size > 0 };
}
