import type { CheckResult } from '../runtime/contractual.js';
import { isCommit, type Diagnostic, type PRFile, type SourceLine } from '../modes/pr-types.js';

/** Keep arbitrary PR content inside a single inline code span. */
export function literal(text: string): string {
  return '`' + (text || '—').replace(/\x60/g, '′').replace(/[\r\n]+/g, ' ') + '`';
}

function sourcePath({ file, line }: SourceLine): string | undefined {
  if (!Number.isSafeInteger(line) || line <= 0 || !file || /[\\\x00-\x1f]/.test(file)) return;
  const parts = file.split('/');
  if (parts.some(part => !part || part === '..' || part === '.')) return;
  return parts.map(part => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/');
}

/** Only additions in a real diff hunk are lines that can receive a new annotation. */
function addedLines(patch: string): Set<number> {
  const added = new Set<number>();
  let line: number | undefined;
  for (const row of patch.split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (header) line = Number(header[1]);
    else if (line !== undefined && row.startsWith('+')) added.add(line++);
    else if (line !== undefined && row.startsWith(' ')) line++;
  }
  return added;
}

export function renderCheckEvidence(
  repoUrl: string,
  check: CheckResult,
  files: PRFile[],
  errors: Diagnostic[],
  outputs: Record<string, boolean>,
  failOnBreaking: boolean,
) {
  const lines = ['## Contractual · ' + (errors.length ? 'Check failed' : 'Checks passed'), ''];
  const links = new Set<string>();
  const annotations = new Map<string, SourceLine & { messages: Set<string> }>();
  const additions = new Map(files.filter(f => f.patch).map(f => [f.filename, addedLines(f.patch!)]));

  if (outputs['changeset-created']) {
    lines.push('A changeset was committed. Run a fresh check on the new head before merging.', '');
  }
  for (const error of errors) {
    const location = error.file ? ` (${error.file}:${error.line ?? '?'})` : '';
    lines.push('- ' + literal(error.message + location));
    if (error.remedy) lines.push('  ' + literal(error.remedy));
    if (error.chain) lines.push('  ' + literal(error.chain.join(' → ')));
  }

  for (const scope of ['pr', 'cumulative'] as const) {
    const pair = check[scope];
    const title = scope === 'pr' ? 'This PR · merge base → head' : 'Since approval · last approval → proposed merge';
    const verdict = outputs[scope === 'pr' ? 'has-pr-breaking' : 'has-breaking'];
    lines.push('', '### ' + title, '');
    if (verdict === undefined || !pair) {
      lines.push('Comparison unavailable.');
      continue;
    }
    lines.push(`${literal(pair.from.slice(0, 7))} → ${literal(pair.to.slice(0, 7))} · ${verdict ? 'Breaking' : 'No breaking changes'}`, '');
    for (const result of pair.results) {
      if (!result.changes.length) continue;
      lines.push(`**${literal(result.contract)}** · Suggested bump ${literal(result.suggestedBump)}`, '');
      for (const change of result.changes) {
        const references: string[] = [];
        for (const [source, sha] of [[change.before, pair.from], [change.after, pair.to]] as const) {
          if (!source || !isCommit(sha)) continue;
          const path = sourcePath(source);
          if (!path) continue;
          const url = `${repoUrl}/blob/${sha}/${path}#L${source.line}`;
          links.add(url);
          references.push(`[${sha.slice(0, 7)} L${source.line}](${url})`);
        }
        const description = change.operation ? `${change.operation} · ${change.message}` : change.message;
        lines.push(`- ${literal(change.severity)} · ${literal(description)} ${references.join(' → ')}`);
        const source = change.after;
        if (scope !== 'pr' || !failOnBreaking || change.severity !== 'breaking' ||
            !source || !sourcePath(source) || !additions.get(source.file)?.has(source.line)) continue;
        const key = `${source.file}:${source.line}`;
        const group = annotations.get(key) ?? { ...source, messages: new Set<string>() };
        group.messages.add(description);
        annotations.set(key, group);
      }
      lines.push('');
    }
  }
  for (const item of check.packaging ?? []) {
    lines.push(`- ${literal(item.contract)} · Packaging change in ${literal(item.file)} · Minimum ${literal(item.minimum)}`);
  }
  for (const lint of check.lintResults) {
    for (const issue of [...lint.errors, ...lint.warnings]) {
      lines.push(`- ${literal(lint.contract)} · ${literal(issue.severity)} · ${literal(issue.path + ' ' + issue.message)}`);
    }
  }
  return { body: lines.join('\n'), links: [...links], annotations: [...annotations.values()] };
}
