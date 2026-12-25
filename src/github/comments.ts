import type * as github from '@actions/github';
import { isCurrentPR } from './pr-head.js';

const COMMENT_MARKER = '<!-- contractual-bot -->';

/** Only edit a marked bot comment, or one owned by the supplied personal token. */
export async function postOrUpdateComment(
  octokit: ReturnType<typeof github.getOctokit>,
  context: typeof github.context,
  prNumber: number,
  body: string,
  create = true,
): Promise<void> {
  const { issues, users } = octokit.rest;
  let existing;
  let userId: number | undefined;
  for (let page = 1; !existing; page++) {
    const { data } = await issues.listComments({ ...context.repo, issue_number: prNumber, per_page: 100, page });
    for (const comment of data) {
      if (!comment.body?.startsWith(COMMENT_MARKER) || !comment.user) continue;
      if (comment.user.type !== 'Bot' || comment.user.login !== 'github-actions[bot]') {
        // Installation tokens cannot call /user. Never infer identity from a copied marker.
        userId ??= await users.getAuthenticated().then(({ data }) => data.id).catch(() => 0);
        if (!userId || comment.user.id !== userId) continue;
      }
      existing = comment;
      break;
    }
    if (data.length < 100) break;
  }
  if (!existing && !create) return;

  const previous = existing?.body?.split('\n', 2)[1]?.match(/^<!-- contractual-run (\d+) (\d+) -->$/);
  if (previous && (Number(previous[1]) > context.runId ||
      (Number(previous[1]) === context.runId && Number(previous[2]) > context.runAttempt))) return;

  if (!await isCurrentPR(octokit, context)) return;
  const run = `<!-- contractual-run ${context.runId} ${context.runAttempt} -->`;
  const marked = `${COMMENT_MARKER}\n${run}\n${body}`;
  const text = marked.length <= 65000 ? marked : marked.slice(0, 64900) + '\n\nSee the workflow report for the remaining findings.';
  if (existing) {
    await issues.updateComment({ ...context.repo, comment_id: existing.id, body: text });
  } else {
    await issues.createComment({ ...context.repo, issue_number: prNumber, body: text });
  }
}
