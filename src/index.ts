import express, { type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InMemoryTaskStore } from "@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js";
import * as z from "zod";
import {
  isInitializeRequest,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { InMemoryEventStore } from "@modelcontextprotocol/sdk/examples/shared/inMemoryEventStore.js";

const PORT = 3000;

// Initialize TaskStore if table name is configured
const taskStore = new InMemoryTaskStore();

// Map to store transports by session ID
const transports: { [sessionId: string]: StreamableHTTPServerTransport } = {};

const app = express();
app.use(express.json());

const mcpServer = createMcpServer();

// MCP request handler
async function handleMcpRequest(req: Request, res: Response): Promise<void> {
  try {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (sessionId) {
      console.log(`Received MCP request for session: ${sessionId} - ${inspect(req.body)}`);
    } else {
      console.log("Request body:", req.body);
    }

    let transport: StreamableHTTPServerTransport;
    if (sessionId && transports[sessionId]) {
      // Reuse existing transport
      transport = transports[sessionId];
    } else if (!sessionId && isInitializeRequest(req.body)) {
      // New initialization request
      const eventStore = new InMemoryEventStore();
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        eventStore, // Enable resumability
        onsessioninitialized: (sessionId) => {
          // Store the transport by session ID when session is initialized
          // This avoids race conditions where requests might come in before the session is stored
          console.log(`Session initialized with ID: ${sessionId}`);
          transports[sessionId] = transport;
        },
      });

      // Set up onclose handler to clean up transport when closed
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid && transports[sid]) {
          console.log(
            `Transport closed for session ${sid}, removing from transports map`,
          );
          delete transports[sid];
        }
      };

      // Connect the transport to the MCP server BEFORE handling the request
      // so responses can flow back through the same transport
      await mcpServer.connect(transport);

      await transport.handleRequest(req, res, req.body);
      return; // Already handled
    } else {
      // Invalid request - no session ID or not initialization request
      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: No valid session ID provided",
        },
        id: null,
      });
      return;
    }

    // Handle the request with existing transport - no need to reconnect
    // The existing transport is already connected to the server
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("Error handling MCP request:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal Server Error" },
        id: null,
      });
    }
  }
}

app.post("/mcp", handleMcpRequest);
app.get("/mcp", handleMcpRequest);
app.delete("/mcp", handleMcpRequest);

function createMcpServer(): McpServer {
  const mcpServer = new McpServer(
    { name: "simple-tasks-test", version: "1.0.0" },
    {
      capabilities: {
        tools: {},
        ...(taskStore && { tasks: { requests: { tools: { call: {} } } } }),
      },
      ...(taskStore && { taskStore }),
    },
  );

  // Register a long-running task tool that takes 10 seconds to complete
  mcpServer.experimental.tasks.registerToolTask(
    "slow-operation",
    {
      title: "Slow Operation",
      description:
        "A toy tool that simulates a 10-second operation using tasks",
      inputSchema: {
        message: z.string().describe("A message to include in the result"),
      },
    },
    {
      async createTask({ message }, { taskStore: store, taskRequestedTtl }) {
        const task = await store.createTask({
          ttl: taskRequestedTtl ?? 60000,
          context: { message, completionDelayMs: 10000 },
        });
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, 10000));
          await store.storeTaskResult(task.taskId, "completed", {
            content: [
              {
                type: "text",
                text: message,
              },
            ],
          });
        })();
        return { task };
      },

      async getTask(_args, { taskId, taskStore: store }) {
        return await store.getTask(taskId);
      },

      async getTaskResult(_args, { taskId, taskStore: store }) {
        const result = await store.getTaskResult(taskId);
        return result as CallToolResult;
      },
    },
  );

  return mcpServer;
}

app.listen(PORT, () => {
  console.log(`MCP server listening on http://localhost:${PORT}`);
});
