import { handleChat } from "./chat";
import type { Env } from "./env";

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return new Response("ok");
    if (pathname === "/chat") {
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      return handleChat(request, env);
    }
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
