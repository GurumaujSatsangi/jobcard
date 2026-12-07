// Cloudflare Worker that relays the portal's Telegram Bot API calls, for
// hosting that blocks connections to api.telegram.org.
//
// Set-up (free Cloudflare account):
//   1. dash.cloudflare.com > Workers & Pages > Create > "Hello World" Worker.
//   2. Edit code: replace everything with this file, then Deploy.
//   3. Settings > Variables and Secrets > add a Secret named RELAY_KEY with a
//      long random value (e.g. from https://www.random.org/strings/).
//   4. In the portal's .env on cPanel:
//        TELEGRAM_API_BASE=https://<worker-name>.<account>.workers.dev/<RELAY_KEY>
//      then restart the portal.
//
// Only Bot API paths (/bot<token>/<method>) are forwarded, and only when the
// URL starts with the secret RELAY_KEY, so the Worker can't be used as an open
// proxy. The bot token itself stays in the portal's .env.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const prefix = `/${env.RELAY_KEY}`;
    if (!env.RELAY_KEY || !url.pathname.startsWith(`${prefix}/bot`)) {
      return new Response("Not found", { status: 404 });
    }
    const path = url.pathname.slice(prefix.length); // /bot<token>/<method>
    if (!/^\/bot\d+:[\w-]+\/\w+$/.test(path)) return new Response("Not found", { status: 404 });
    const upstream = await fetch(`https://api.telegram.org${path}${url.search}`, {
      method: request.method,
      headers: { "Content-Type": request.headers.get("Content-Type") || "application/json" },
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { "Content-Type": upstream.headers.get("Content-Type") || "application/json" },
    });
  },
};
