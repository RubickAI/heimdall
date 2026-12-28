# HEIMDALL — PR review behavior

This project is HEIMDALL, a Bitbucket PR reviewer. The reviewing tools are exposed by the
**`heimdall`** MCP server (`mcp-server.mjs`).

**The server owns the review standard.** The procedure, the priority order, the severity
vocabulary and the exact summary format all live in the server and are returned by
`start_review` / `get_review_instructions`. Follow what the tools tell you — this file is
only a pointer, so there is no second copy to drift out of sync.

## When I ask to review a PR

Triggers: "review this PR", "review PR #N", "review the open PRs", "heimdall review", or
anything that means reviewing a Bitbucket pull request.

Do it with the `heimdall` MCP tools — **never** reach for web search, terminal git, or any
other tool for this task.

The heimdall tools are deferred in this harness, so **first load them** with one ToolSearch
call:

```
select:mcp__heimdall__list_repositories,mcp__heimdall__start_review,mcp__heimdall__get_review_instructions,mcp__heimdall__get_review_conventions,mcp__heimdall__list_open_pull_requests,mcp__heimdall__get_pull_request,mcp__heimdall__get_pr_diff,mcp__heimdall__get_pr_file_diff,mcp__heimdall__get_pr_diffstat,mcp__heimdall__get_pr_commits,mcp__heimdall__get_file_at_commit,mcp__heimdall__search_code,mcp__heimdall__list_pr_comments,mcp__heimdall__post_inline_comment,mcp__heimdall__post_summary_comment
```

Then:

1. `list_repositories` — several repos are configured, so every call needs `repo=`.
2. `start_review(id=N, repo=...)` — **the entry point.** One call returns the PR details,
   its `source_commit`, whether it was already reviewed at that commit, the changed files,
   the review conventions, and the mandatory procedure + summary format.
3. Follow the procedure `start_review` returned, exactly. Read every diff page.
4. Post: `post_inline_comment` per line-specific finding, then `post_summary_comment`.

Each tool result ends with the next required step. Follow it.

## Posting is the deliverable — do it directly

Findings described only in chat are **not a review**. Post the inline comments and the
summary **to Bitbucket without asking me to confirm first** — I have standing authorization
for HEIMDALL to comment on these PRs. The only reasons to stop before posting are:
`start_review` reports the PR was already reviewed at this commit, or a tool returns an
error you cannot work around.

The server validates the summary body and refuses to post anything that is not in the
required format (Context → Findings[Blockers/Major/Minor] → Security → Performance → Verdict,
with a binary **APPROVE**/**REJECT**). Security is non-negotiable, like Performance: the section is
always present. On a re-review, a previous finding that is now fixed appears only as a
`- ✅ Resolved — <title> (previous review)` nit, never as a Blocker/Major/Minor. If the server
rejects your body, fix it and call again — do not give up and report the findings in chat instead.

After posting, show me a short summary of what you posted: the verdict and the counts.
