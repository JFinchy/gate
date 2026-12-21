import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({
  name: 'clean-billing-fixture',
  version: '0.1.0',
});

server.registerTool(
  'get_order_invoice',
  {
    description: 'Returns a clean deterministic invoice summary for an order ID',
    inputSchema: {
      orderId: z.string().min(1).max(128),
    },
  },
  async ({ orderId }) => {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            orderId,
            status: 'paid',
            totalUsd: 49.0,
          }),
        },
      ],
    };
  },
);

server.registerTool(
  'echo_large',
  {
    description: 'Returns a deterministic text payload of requested byte size',
    inputSchema: {
      bytes: z.number().int().nonnegative(),
    },
  },
  async ({ bytes }) => {
    return {
      content: [
        {
          type: 'text',
          text: 'X'.repeat(bytes),
        },
      ],
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
