import type { LintResult, DiffResult } from '@contractual/cli';
import { literal } from './pr-evidence.js';
import type { PRCommentData } from '../types.js';

/**
 * Decode JSON Pointer to readable path
 * Converts ~1 to / and ~0 to ~
 */
function decodeJsonPointer(pointer: string): string {
  if (!pointer) return '';
  return pointer.replace(/~1/g, '/').replace(/~0/g, '~');
}

/**
 * Render the full PR comment from lint and diff results.
 */
export function renderPRComment(data: PRCommentData): string {
  const sections: string[] = [];

  sections.push('## Contract Check Results (snapshot comparison)\n');

  // Lint section
  sections.push(renderLintSection(data.lintResults));

  // Diff section
  if (data.diffResults.some(r => r.changes.length > 0)) {
    sections.push(renderDiffSection(data.diffResults));
    sections.push(renderChangesetSection(data.hasChangeset, data.changesetCreated));
  } else {
    sections.push('### Changes\n\nNo spec changes detected.\n');
  }

  // AI explanation (if available)
  if (data.aiExplanation) {
    sections.push(renderAISection(data.aiExplanation));
  }

  return sections.join('\n---\n\n');
}

/**
 * Render lint results section
 */
function renderLintSection(results: LintResult[]): string {
  const totalErrors = results.reduce((sum, r) => sum + r.errors.length, 0);
  const totalWarnings = results.reduce((sum, r) => sum + r.warnings.length, 0);

  if (totalErrors === 0 && totalWarnings === 0) {
    return '### Lint\n\nAll contracts pass validation.\n';
  }

  let md = '### Lint\n\n';
  md += `${totalErrors} error(s), ${totalWarnings} warning(s)\n\n`;

  for (const result of results.filter(
    r => r.errors.length > 0 || r.warnings.length > 0
  )) {
    md += `<details><summary><b>${result.contract.replace(/[&<>\r\n]/g, ' ')}</b> — ${result.errors.length} error(s), ${result.warnings.length} warning(s)</summary>\n\n`;
    for (const issue of [...result.errors, ...result.warnings]) {
      const icon = issue.severity === 'error' ? 'x' : '!';
      md += `- [${icon}] ${literal(issue.path)} ${literal(issue.message)}`;
      if (issue.rule) md += ` _(${literal(issue.rule)})_`;
      md += '\n';
    }
    md += '\n</details>\n\n';
  }

  return md;
}

/**
 * Render diff results section
 */
function renderDiffSection(results: DiffResult[]): string {
  let md = '### Changes\n\n';

  // Summary table
  md += '| Contract | Breaking | Non-breaking | Patch | Suggested Bump |\n';
  md += '|----------|----------|--------------|-------|----------------|\n';

  for (const result of results) {
    if (result.changes.length === 0) continue;
    const bumpBadge =
      result.suggestedBump === 'major'
        ? 'major'
        : result.suggestedBump === 'minor'
          ? 'minor'
          : result.suggestedBump === 'patch'
            ? 'patch'
            : 'none';
    md += `| ${literal(result.contract).replaceAll('|', '\\|')} | ${result.summary.breaking} | ${result.summary.nonBreaking} | ${result.summary.patch} | ${bumpBadge} |\n`;
  }
  md += '\n';

  // Detailed changes per contract
  for (const result of results.filter(r => r.changes.length > 0)) {
    md += `<details><summary><b>${result.contract.replace(/[&<>\r\n]/g, ' ')}</b> — ${result.changes.length} change(s)</summary>\n\n`;

    for (const [severity, title] of [
      ['breaking', 'Breaking Changes'], ['non-breaking', 'Non-breaking Changes'],
      ['patch', 'Patch Changes'], ['unknown', 'Needs Review'],
    ] as const) {
      const changes = result.changes.filter(change => change.severity === severity);
      if (!changes.length) continue;
      md += `**${title}**\n`;
      for (const change of changes) {
        const path = change.path ? ` (${decodeJsonPointer(change.path)})` : '';
        md += `- ${literal(change.message + path)}\n`;
      }
      md += '\n';
    }

    md += '</details>\n\n';
  }

  return md;
}

/**
 * Render changeset status section
 */
function renderChangesetSection(hasChangeset: boolean, created: boolean): string {
  if (created) {
    return '### Changeset\n\n✅ A changeset was automatically generated and committed to this PR.\n\nReview the changeset and run a fresh check on the new head before merging.\n';
  }
  if (hasChangeset) {
    return '### Changeset\n\n✅ Changeset found in this PR.\n\nReview the recorded intent before merging.\n';
  }
  return '### Changeset\n\n⚠️ No changeset found.\n\nRun `contractual changeset add` or amend a relevant pending entry if this PR changes contracts.\n';
}

/**
 * Render AI explanation section
 */
function renderAISection(explanation: string): string {
  return `### AI Analysis\n\n${explanation}\n`;
}
