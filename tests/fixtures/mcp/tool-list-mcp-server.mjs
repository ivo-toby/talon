// Minimal stdio MCP server that lists the tool definitions given as JSON in
// STUB_MCP_TOOL_DEFINITIONS, so a test can serve real input schemas.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'tool-list-mcp-server', version: '0.0.0' },
  { capabilities: { tools: {} } },
);
const tools = JSON.parse(process.env.STUB_MCP_TOOL_DEFINITIONS ?? '[]');
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));

await server.connect(new StdioServerTransport());
