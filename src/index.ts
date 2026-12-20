import { createMcpHandler } from "agents/mcp/server";
import { isAuthorized } from "./auth";
import { createServer } from "./server";

const handler = createMcpHandler(createServer, {
  route: "/mcp",
  allowedHostnames: ["ha-mcp.crunchypancake.com", "home.crunchypancake.com", "localhost", "127.0.0.1"],
});

export default {
  async fetch(request, env, ctx) {
    const expected = await env.MCP_AUTH_TOKEN.get();
    if (!(await isAuthorized(request, expected))) {
      return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
