import { handleMcp } from "../src/mcp.js";
import { authorize, authServerMetadata, callback, register, resourceMetadata, token } from "../src/oauth.js";

export default {
  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    const route = `${req.method} ${pathname}`;
    try {
      if (pathname === "/mcp") return await handleMcp(req);
      if (route.startsWith("GET /.well-known/oauth-protected-resource")) return resourceMetadata(req);
      if (route.startsWith("GET /.well-known/oauth-authorization-server")) return authServerMetadata(req);
      if (route === "POST /register") return await register(req);
      if (route === "GET /authorize") return await authorize(req);
      if (route === "GET /callback") return await callback(req);
      if (route === "POST /token") return await token(req);
      return new Response("Not found", { status: 404 });
    } catch (e) {
      console.error(route, e instanceof Error ? e.message : "unknown error");
      return Response.json({ error: "server_error" }, { status: 500 });
    }
  },
};
