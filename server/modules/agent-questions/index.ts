// agentQuestionsMcpRoutes: mounted by the server entrypoint at /api/agent-questions-mcp,
// the MCP endpoint agents call CloudCLI's AskUserQuestion tool through.
export { default as agentQuestionsMcpRoutes } from './agent-questions-mcp.routes.js';

// Used by the Antigravity provider: its runtime opens a question channel per
// turn and hands it to agy as an ACP `mcpServers` entry; its tool-call reader
// (live and history) shows calls of the tool as the question card.
export {
  AGENT_QUESTION_TOOL_NAME,
  buildAgentQuestionsAcpMcpServer,
  isAgentQuestionToolName,
  openAgentQuestionChannel,
} from './agent-questions.service.js';

// describeAgentQuestionGuidance: used by the Codex runtime to tell the model
// when to use `request_user_input`, in the words this module's tool uses.
export { describeAgentQuestionGuidance } from './agent-questions.service.js';
