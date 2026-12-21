import { api } from "./api";
import publicApi from "./public";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/api/public/")) {
      return publicApi.fetch(request, { DB: env.DB, PUBLIC_READS: env.PUBLIC_READS }, ctx);
    }
    return api.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
