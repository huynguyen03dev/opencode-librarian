import { tool, type ToolContext, type ToolDefinition } from "@opencode-ai/plugin/tool"

const GITHUB_READER_OPERATIONS = [
  "search_repositories",
  "search_code",
  "search_issues",
  "search_pull_requests",
  "search_commits",
  "read_file",
  "list_directory",
  "repo_info",
  "read_issue",
  "read_pull_request",
  "read_commit",
] as const

type GithubReaderOperation = (typeof GITHUB_READER_OPERATIONS)[number]

interface GithubApiError {
  message?: string
  documentation_url?: string
}

function getGithubHeaders(accept = "application/vnd.github+json"): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "opencook-librarian",
  }

  const token = process.env.OPENCOOK_GITHUB_TOKEN
  if (token) headers.Authorization = `Bearer ${token}`

  return headers
}

function getPaginationNotice(response: Response): string {
  const linkHeader = response.headers.get("link")
  if (!linkHeader || !linkHeader.includes('rel="next"')) return ""
  return "\nnote: results are truncated for this request; additional pages are available."
}

async function formatGithubError(response: Response): Promise<string> {
  let details = `HTTP ${response.status}`

  try {
    const body = (await response.json()) as GithubApiError
    if (body.message) details += ` - ${body.message}`
    if (body.documentation_url) details += ` (${body.documentation_url})`
  } catch {
    // noop
  }

  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers.get("x-ratelimit-remaining")
    const reset = response.headers.get("x-ratelimit-reset")
    const retryAfter = response.headers.get("retry-after")
    const rateParts: string[] = []
    if (remaining) rateParts.push(`remaining=${remaining}`)
    if (reset) rateParts.push(`reset=${reset}`)
    if (retryAfter) rateParts.push(`retry_after=${retryAfter}`)
    if (rateParts.length > 0) details += ` [rate_limit ${rateParts.join(", ")}]`
  }

  if (response.status === 404) {
    if (process.env.OPENCOOK_GITHUB_TOKEN) {
      details += " (not found or private repository/resource; token may lack required repository access)"
    } else {
      details += " (not found or private repository/resource; set OPENCOOK_GITHUB_TOKEN if private access is required)"
    }
  }

  return details
}

async function githubRequest<T>(url: string, accept = "application/vnd.github+json"): Promise<{ data: T; paginationNotice: string }> {
  const response = await fetch(url, {
    method: "GET",
    headers: getGithubHeaders(accept),
  })

  if (!response.ok) {
    throw new Error(await formatGithubError(response))
  }

  return {
    data: (await response.json()) as T,
    paginationNotice: getPaginationNotice(response),
  }
}

async function githubRequestRaw(url: string): Promise<string> {
  const response = await fetch(url, {
    method: "GET",
    headers: getGithubHeaders("application/vnd.github.raw"),
  })

  if (!response.ok) {
    throw new Error(await formatGithubError(response))
  }

  return await response.text()
}

function ensureRepo(repo?: string): string {
  const normalized = repo?.trim()
  if (!normalized) throw new Error("repo is required (format: owner/name)")
  if (!/^[^/\s]+\/[^/\s]+$/.test(normalized)) {
    throw new Error("repo must be in exact owner/name format")
  }
  return normalized
}

function decodeBase64(content: string): string {
  return Buffer.from(content.replace(/\n/g, ""), "base64").toString("utf8")
}

function truncate(text: string, max = 14_000): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n\n[truncated ${text.length - max} chars]`
}

function clampLimit(value?: number, max = 30): number {
  if (!value || Number.isNaN(value)) return 5
  return Math.min(Math.max(Math.floor(value), 1), max)
}

function ensureNumber(value: unknown, fieldName: string): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }

  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }

  throw new Error(`${fieldName} is required and must be a positive integer`)
}

function normalizeGithubContentPath(input?: string): { path: string; isRoot: boolean } {
  const raw = (input ?? "").trim()
  if (raw === "" || raw === "/") return { path: "", isRoot: true }

  let path = raw.replace(/\\/g, "/")
  path = path.replace(/^\/+/, "")
  path = path.replace(/\/+$/, "")
  path = path.replace(/\/{2,}/g, "/")

  if (path === "") return { path: "", isRoot: true }

  if (path.split("/").some(segment => segment === "..")) {
    throw new Error("path must be repo-relative and must not contain '..'")
  }

  return { path, isRoot: false }
}

function encodePathPreservingSlashes(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/")
}

function toLineNumberedText(text: string): string {
  return text
    .split("\n")
    .map((line, idx) => `${idx + 1}: ${line}`)
    .join("\n")
}

export function createGithubReaderTool(): ToolDefinition {
  return tool({
    description:
      "Remote-first GitHub reader for librarian subagent. Supports code search, files, directories, repo metadata, issues, pull requests, and commits.",
    args: {
      operation: tool.schema
        .enum(GITHUB_READER_OPERATIONS)
        .describe("Exact operation name. Do not invent new values."),
      repo: tool.schema
        .string()
        .optional()
        .describe("Repository in owner/name format. Required for repo_info/read_file/list_directory/read_issue/read_pull_request/read_commit. Optional for search operations to scope results."),
      query: tool.schema
        .string()
        .optional()
        .describe("Search query for search_repositories/search_code/search_issues/search_pull_requests/search_commits"),
      path: tool.schema
        .string()
        .optional()
        .describe("File or directory path for read_file/list_directory"),
      ref: tool.schema
        .string()
        .optional()
        .describe("Git ref for read_file/list_directory (branch, tag, or SHA)"),
      limit: tool.schema
        .number()
        .optional()
        .describe("Result limit for search operations (default 5, max 30)."),
      issue_number: tool.schema
        .union([tool.schema.number(), tool.schema.string()])
        .optional()
        .describe("Issue number for read_issue"),
      pull_number: tool.schema
        .union([tool.schema.number(), tool.schema.string()])
        .optional()
        .describe("Pull request number for read_pull_request"),
      commit_sha: tool.schema
        .string()
        .optional()
        .describe("Commit SHA for read_commit"),
    },
    execute: async (args, ctx?: ToolContext) => {
      try {
        if (!ctx?.agent || ctx.agent !== "librarian") {
          throw new Error("This tool is restricted to the librarian subagent")
        }

        const operation = args.operation as GithubReaderOperation

        if (operation === "repo_info") {
          const repo = ensureRepo(args.repo)
          const { data } = await githubRequest<{
            full_name: string
            description: string | null
            html_url: string
            default_branch: string
            stargazers_count: number
            forks_count: number
            open_issues_count: number
            pushed_at: string
          }>(`https://api.github.com/repos/${repo}`)

          return JSON.stringify(data, null, 2)
        }

        if (operation === "search_repositories") {
          if (!args.query) throw new Error("query is required for search_repositories")
          const limit = clampLimit(args.limit, 30)
          const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(args.query)}&per_page=${limit}`
          const { data, paginationNotice } = await githubRequest<{
            total_count: number
            incomplete_results: boolean
            items: Array<{
              full_name: string
              description: string | null
              html_url: string
              private: boolean
              fork: boolean
              archived: boolean
              default_branch: string
              stargazers_count: number
              updated_at: string
            }>
          }>(url)

          const lines = [
            `total_count: ${data.total_count}`,
            `incomplete_results: ${data.incomplete_results}`,
            ...data.items.map((repo, idx) =>
              `${idx + 1}. ${repo.full_name}\n   url: ${repo.html_url}\n   default_branch: ${repo.default_branch}\n   stars: ${repo.stargazers_count}\n   updated_at: ${repo.updated_at}\n   flags: private=${repo.private}, fork=${repo.fork}, archived=${repo.archived}\n   description: ${repo.description ?? ""}`,
            ),
          ]

          return `${lines.join("\n")}${paginationNotice}`
        }

        if (operation === "search_issues" || operation === "search_pull_requests") {
          if (!args.query) {
            throw new Error(`query is required for ${operation}`)
          }

          const limit = clampLimit(args.limit, 30)
          const repoQualifier = args.repo ? ` repo:${args.repo}` : ""
          const typeQualifier = operation === "search_pull_requests" ? " is:pr" : " is:issue"
          const scopedQuery = `${args.query}${repoQualifier}${typeQualifier}`

          const { data, paginationNotice } = await githubRequest<{
            total_count: number
            incomplete_results: boolean
            items: Array<{
              html_url: string
              number: number
              title: string
              state: string
              created_at: string
              updated_at: string
              closed_at: string | null
              pull_request?: { html_url?: string }
              repository_url: string
              user: { login: string }
            }>
          }>(`https://api.github.com/search/issues?q=${encodeURIComponent(scopedQuery)}&per_page=${limit}`)

          const lines = [
            `effective_query: ${scopedQuery}`,
            `total_count: ${data.total_count}`,
            `incomplete_results: ${data.incomplete_results}`,
            ...data.items.map((item, idx) => {
              const repoName = item.repository_url.replace("https://api.github.com/repos/", "")
              const kind = item.pull_request ? "pull_request" : "issue"
              return `${idx + 1}. [${kind}] ${repoName}#${item.number} - ${item.title}\n   url: ${item.html_url}\n   state: ${item.state}\n   author: ${item.user.login}\n   created_at: ${item.created_at}\n   updated_at: ${item.updated_at}\n   closed_at: ${item.closed_at ?? ""}`
            }),
          ]

          return `${lines.join("\n")}${paginationNotice}`
        }

        if (operation === "search_commits") {
          if (!args.query) throw new Error("query is required for search_commits")

          const limit = clampLimit(args.limit, 30)
          const repoQualifier = args.repo ? ` repo:${args.repo}` : ""
          const scopedQuery = `${args.query}${repoQualifier}`

          const { data, paginationNotice } = await githubRequest<{
            total_count: number
            incomplete_results: boolean
            items: Array<{
              html_url: string
              sha: string
              repository: { full_name: string }
              commit: {
                message: string
                author: { name: string; date: string }
                committer: { name: string; date: string }
              }
              author: { login: string } | null
            }>
          }>(`https://api.github.com/search/commits?q=${encodeURIComponent(scopedQuery)}&per_page=${limit}`, "application/vnd.github.cloak-preview+json")

          const lines = [
            `total_count: ${data.total_count}`,
            `incomplete_results: ${data.incomplete_results}`,
            ...data.items.map((item, idx) => {
              const firstLine = item.commit.message.split("\n")[0] ?? ""
              return `${idx + 1}. ${item.repository.full_name}@${item.sha.slice(0, 12)} - ${firstLine}\n   url: ${item.html_url}\n   author: ${item.author?.login ?? item.commit.author.name}\n   author_date: ${item.commit.author.date}\n   committer_date: ${item.commit.committer.date}`
            }),
          ]

          return `${lines.join("\n")}${paginationNotice}`
        }

        if (operation === "list_directory") {
          const repo = ensureRepo(args.repo)
          const { path, isRoot } = normalizeGithubContentPath(args.path)
          const refPart = args.ref ? `?ref=${encodeURIComponent(args.ref)}` : ""
          const encodedPath = isRoot ? "" : `/${encodePathPreservingSlashes(path)}`
          const { data } = await githubRequest<Array<{
            name: string
            path: string
            type: string
            size?: number
            html_url: string
          }> | {
            name: string
            path: string
            type: string
            size?: number
            html_url: string
          }>(`https://api.github.com/repos/${repo}/contents${encodedPath}${refPart}`)

          if (!Array.isArray(data)) {
            throw new Error("path points to a file; use read_file for file paths")
          }

          const refLabel = args.ref?.trim() || "default"
          const dirPath = isRoot ? "" : path
          const sourceUrl = `https://github.com/${repo}/tree/${encodeURIComponent(refLabel)}${dirPath ? `/${encodePathPreservingSlashes(dirPath)}` : ""}`

          return [
            `repo: ${repo}`,
            `ref: ${refLabel}`,
            `path: ${dirPath || "(root)"}`,
            `source_url: ${sourceUrl}`,
            "",
            JSON.stringify(data, null, 2),
          ].join("\n")
        }

        if (operation === "read_file") {
          const repo = ensureRepo(args.repo)
          if (!args.path) throw new Error("path is required for read_file")

          const { path, isRoot } = normalizeGithubContentPath(args.path)
          if (isRoot) throw new Error("path must be a file path; use list_directory for repo root")

          const refPart = args.ref ? `?ref=${encodeURIComponent(args.ref)}` : ""
          const encodedPath = encodePathPreservingSlashes(path)
          const contentsUrl = `https://api.github.com/repos/${repo}/contents/${encodedPath}${refPart}`
          const { data } = await githubRequest<{
            name: string
            path: string
            sha: string
            html_url: string
            encoding: string
            content?: string
          }>(contentsUrl)

          let text: string
          if (data.encoding === "base64" && data.content) {
            text = decodeBase64(data.content)
          } else {
            text = await githubRequestRaw(contentsUrl)
          }

          const sourceUrl = data.html_url
          const refLabel = args.ref?.trim() || "default"

          return [
            `repo: ${repo}`,
            `path: ${data.path}`,
            `sha: ${data.sha}`,
            `ref: ${refLabel}`,
            `source_url: ${sourceUrl}`,
            "",
            truncate(toLineNumberedText(text)),
          ].join("\n")
        }

        if (operation === "search_code") {
          if (!args.query) throw new Error("query is required for search_code")
          const limit = clampLimit(args.limit, 30)
          const scopedQuery = args.repo ? `${args.query} repo:${args.repo}` : args.query
          const url = `https://api.github.com/search/code?q=${encodeURIComponent(scopedQuery)}&per_page=${limit}`
          const { data, paginationNotice } = await githubRequest<{
            total_count: number
            items: Array<{
              name: string
              path: string
              sha: string
              html_url: string
              repository: { full_name: string }
            }>
          }>(url)

          const lines = [
            `total_count: ${data.total_count}`,
            ...data.items.map(
              (item, idx) =>
                `${idx + 1}. ${item.repository.full_name}/${item.path} @ ${item.sha.slice(0, 12)}\n   ${item.html_url}`,
            ),
          ]
          return `${lines.join("\n")}${paginationNotice}`
        }

        if (operation === "read_issue") {
          const repo = ensureRepo(args.repo)
          const issueNumber = ensureNumber(args.issue_number, "issue_number")
          const { data: issue } = await githubRequest<{
            html_url: string
            number: number
            title: string
            state: string
            user: { login: string }
            created_at: string
            updated_at: string
            body: string | null
            comments: number
          }>(`https://api.github.com/repos/${repo}/issues/${issueNumber}`)

          const { data: comments, paginationNotice: commentsPaginationNotice } = await githubRequest<Array<{
            html_url: string
            user: { login: string }
            created_at: string
            body: string
          }>>(`https://api.github.com/repos/${repo}/issues/${issueNumber}/comments?per_page=20`)

          const formattedComments = comments.length === 0
            ? "(no comments)"
            : comments.map((comment, idx) => [
                `- comment #${idx + 1} by ${comment.user.login} at ${comment.created_at}`,
                `  url: ${comment.html_url}`,
                `  ${truncate(comment.body ?? "")}`,
              ].join("\n")).join("\n\n")

          return [
            `repo: ${repo}`,
            `issue: #${issue.number}`,
            `title: ${issue.title}`,
            `state: ${issue.state}`,
            `author: ${issue.user.login}`,
            `created_at: ${issue.created_at}`,
            `updated_at: ${issue.updated_at}`,
            `url: ${issue.html_url}`,
            `comments_count: ${issue.comments}`,
            "",
            "body:",
            truncate(issue.body ?? ""),
            "",
            "comments (up to 20):",
            formattedComments,
            commentsPaginationNotice ? commentsPaginationNotice.trimStart() : "",
          ].filter(Boolean).join("\n")
        }

        if (operation === "read_pull_request") {
          const repo = ensureRepo(args.repo)
          const pullNumber = ensureNumber(args.pull_number, "pull_number")
          const { data: pull } = await githubRequest<{
            html_url: string
            number: number
            title: string
            state: string
            user: { login: string }
            created_at: string
            updated_at: string
            body: string | null
            comments: number
            review_comments: number
            commits: number
            additions: number
            deletions: number
            changed_files: number
            head: { ref: string; sha: string }
            base: { ref: string; sha: string }
          }>(`https://api.github.com/repos/${repo}/pulls/${pullNumber}`)

          const { data: files, paginationNotice: filesPaginationNotice } = await githubRequest<Array<{
            filename: string
            status: string
            additions: number
            deletions: number
            changes: number
            blob_url: string
          }>>(`https://api.github.com/repos/${repo}/pulls/${pullNumber}/files?per_page=50`)

          const { data: issueComments, paginationNotice: issueCommentsPaginationNotice } = await githubRequest<Array<{
            html_url: string
            user: { login: string }
            created_at: string
            body: string
          }>>(`https://api.github.com/repos/${repo}/issues/${pullNumber}/comments?per_page=20`)

          const { data: reviewComments, paginationNotice: reviewCommentsPaginationNotice } = await githubRequest<Array<{
            html_url: string
            user: { login: string }
            created_at: string
            body: string
            path: string
            line: number | null
          }>>(`https://api.github.com/repos/${repo}/pulls/${pullNumber}/comments?per_page=20`)

          const formattedFiles = files.length === 0
            ? "(no files)"
            : files.map((file, idx) =>
                `${idx + 1}. ${file.filename} [${file.status}] +${file.additions} -${file.deletions} (${file.changes})\n   ${file.blob_url}`,
              ).join("\n")

          const formattedIssueComments = issueComments.length === 0
            ? "(no issue comments)"
            : issueComments.map((comment, idx) => [
                `- issue comment #${idx + 1} by ${comment.user.login} at ${comment.created_at}`,
                `  url: ${comment.html_url}`,
                `  ${truncate(comment.body ?? "")}`,
              ].join("\n")).join("\n\n")

          const formattedReviewComments = reviewComments.length === 0
            ? "(no review comments)"
            : reviewComments.map((comment, idx) => [
                `- review comment #${idx + 1} by ${comment.user.login} at ${comment.created_at}`,
                `  path: ${comment.path}${comment.line ? `:${comment.line}` : ""}`,
                `  url: ${comment.html_url}`,
                `  ${truncate(comment.body ?? "")}`,
              ].join("\n")).join("\n\n")

          return [
            `repo: ${repo}`,
            `pull_request: #${pull.number}`,
            `title: ${pull.title}`,
            `state: ${pull.state}`,
            `author: ${pull.user.login}`,
            `created_at: ${pull.created_at}`,
            `updated_at: ${pull.updated_at}`,
            `url: ${pull.html_url}`,
            `head: ${pull.head.ref} (${pull.head.sha.slice(0, 12)})`,
            `base: ${pull.base.ref} (${pull.base.sha.slice(0, 12)})`,
            `commits: ${pull.commits}`,
            `changed_files: ${pull.changed_files}`,
            `additions: ${pull.additions}`,
            `deletions: ${pull.deletions}`,
            `issue_comments_count: ${pull.comments}`,
            `review_comments_count: ${pull.review_comments}`,
            "",
            "body:",
            truncate(pull.body ?? ""),
            "",
            "files (up to 50):",
            formattedFiles,
            filesPaginationNotice ? filesPaginationNotice.trimStart() : "",
            "",
            "issue comments (up to 20):",
            formattedIssueComments,
            issueCommentsPaginationNotice ? issueCommentsPaginationNotice.trimStart() : "",
            "",
            "review comments (up to 20):",
            formattedReviewComments,
            reviewCommentsPaginationNotice ? reviewCommentsPaginationNotice.trimStart() : "",
          ].filter(Boolean).join("\n")
        }

        if (operation === "read_commit") {
          const repo = ensureRepo(args.repo)
          const commitSha = args.commit_sha?.trim()
          if (!commitSha) throw new Error("commit_sha is required for read_commit")

          const { data: commit } = await githubRequest<{
            sha: string
            html_url: string
            commit: {
              author: { name: string; email: string; date: string }
              committer: { name: string; email: string; date: string }
              message: string
            }
            author: { login: string } | null
            committer: { login: string } | null
            parents: Array<{ sha: string; html_url: string }>
            files: Array<{
              filename: string
              status: string
              additions: number
              deletions: number
              changes: number
              patch?: string
              blob_url: string
            }>
            stats: { total: number; additions: number; deletions: number }
          }>(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(commitSha)}`)

          const filesSummary = commit.files.length === 0
            ? "(no files)"
            : commit.files.map((file, idx) => [
                `${idx + 1}. ${file.filename} [${file.status}] +${file.additions} -${file.deletions} (${file.changes})`,
                `   ${file.blob_url}`,
                file.patch ? `   patch:\n${truncate(file.patch, 1200)}` : "",
              ].filter(Boolean).join("\n")).join("\n\n")

          const parentsSummary = commit.parents.length === 0
            ? "(no parents)"
            : commit.parents.map((parent, idx) =>
                `${idx + 1}. ${parent.sha.slice(0, 12)} - ${parent.html_url}`,
              ).join("\n")

          return [
            `repo: ${repo}`,
            `sha: ${commit.sha}`,
            `url: ${commit.html_url}`,
            `author_name: ${commit.commit.author.name}`,
            `author_email: ${commit.commit.author.email}`,
            `author_date: ${commit.commit.author.date}`,
            `author_login: ${commit.author?.login ?? "(none)"}`,
            `committer_name: ${commit.commit.committer.name}`,
            `committer_email: ${commit.commit.committer.email}`,
            `committer_date: ${commit.commit.committer.date}`,
            `committer_login: ${commit.committer?.login ?? "(none)"}`,
            `total_changes: ${commit.stats.total}`,
            `additions: ${commit.stats.additions}`,
            `deletions: ${commit.stats.deletions}`,
            "",
            "message:",
            truncate(commit.commit.message, 3000),
            "",
            "parents:",
            parentsSummary,
            "",
            `files (${commit.files.length}):`,
            filesSummary,
          ].join("\n")
        }

        throw new Error("Invalid operation. Use: search_repositories | search_code | search_issues | search_pull_requests | search_commits | read_file | list_directory | repo_info | read_issue | read_pull_request | read_commit")
      } catch (error) {
        return `Error: ${error instanceof Error ? error.message : String(error)}`
      }
    },
  })
}
