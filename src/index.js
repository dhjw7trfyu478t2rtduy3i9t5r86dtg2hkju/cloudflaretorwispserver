import { DurableObject } from "cloudflare:workers";

const PORT = 8080;

function idleMs(env) {
  return Math.max(1, Number(env.IDLE_MINUTES) || 15) * 60 * 1000;
}

export class WispTor extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    const container = ctx.container;
    if (container && container.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(idleMs(env)));
    }
  }

  async fetch(request) {
    try {
      this.starting ??= this.startAndWaitForPort().finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    } catch (error) {
      console.error("container start failed:", error);
      return new Response("Tor container is not ready yet, try again in a minute.", { status: 503 });
    }
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.ctx.container.getTcpPort(PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "basic",
        enableInternet: true
      });
    }
    await container.setInactivityTimeout(idleMs(this.env));
    const port = container.getTcpPort(PORT);
    let lastError;
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1000)
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error("health " + response.status);
        return;
      } catch (error) {
        lastError = error;
        await scheduler.wait(200);
      }
    }
    throw new Error("Container did not become ready on port " + PORT, { cause: lastError });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let path = url.pathname;
    if (env.ACCESS_TOKEN) {
      const prefix = "/" + env.ACCESS_TOKEN;
      if (path === prefix || path.startsWith(prefix + "/")) path = path.slice(prefix.length) || "/";
      else return new Response("Not found", { status: 404 });
    }
    const isSocket = (request.headers.get("Upgrade") || "").toLowerCase() === "websocket";
    if (path.startsWith("/wisp")) {
      if (!isSocket) return new Response("This is a Wisp endpoint. Connect with a WebSocket.", { status: 426 });
    } else if (path !== "/status") {
      return new Response("Onion Wisp server is running.", { headers: { "content-type": "text/plain" } });
    }
    url.pathname = path;
    return env.WISP_TOR.getByName("main").fetch(new Request(url, request));
  }
};
