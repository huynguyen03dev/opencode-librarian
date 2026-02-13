import type { PluginInput, Hooks } from "@opencode-ai/plugin"
import { createGithubReaderTool } from "./tools/github-reader"
import { createLibrarianAgent } from "./agents/librarian"

export default async function OpencodeLibrarianPlugin(_input: PluginInput): Promise<Hooks> {
  const githubReaderTool = createGithubReaderTool()

  return {
    tool: {
      github_reader: githubReaderTool,
    },
    config: async (config: Record<string, unknown>) => {
      if (!config.agent) config.agent = {}
      const agentConfig = config.agent as Record<string, unknown>
      agentConfig.librarian = createLibrarianAgent()
    },
  }
}
