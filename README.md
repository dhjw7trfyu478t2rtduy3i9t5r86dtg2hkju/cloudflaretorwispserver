# Venom Onion Wisp

A Wisp server for the VenomOS Tor Browser app. A Cloudflare Worker takes the WebSocket and hands it to a container that runs Tor and a small Wisp server. It only connects to v3 `.onion` addresses. Clearnet requests are refused.

You need a Cloudflare account on the Workers Paid plan (Containers is not on the free plan) and a GitHub account. No commands and no Docker on your computer.

## Deploy (all in the browser)

1. On github.com, click New repository, name it `venom-onion-wisp`, and create it.
2. Unzip the download. In the new repo click Add file, then Upload files, and drag in everything that is inside the `venom-onion-wisp` folder (not the folder itself). `wrangler.jsonc` must end up at the top level of the repo. Commit.
3. In the Cloudflare dashboard go to Workers & Pages, click Create application, then Import a repository, and pick the repo.
4. Leave the Worker name as `venom-onion-wisp`. Leave the build command empty and the deploy command as `npx wrangler deploy`. Click Deploy.
5. Wait for the build to finish. The first one takes a few minutes, and the container can need a few more minutes after that before it answers.

## Lock it with a secret path (recommended)

Without this, anyone who finds your URL can use your server and your usage bill.

1. Open the Worker in the dashboard, then Settings, then Variables and Secrets, then Add.
2. Type: Secret. Name: `ACCESS_TOKEN`. Value: a long random string of letters and numbers.
3. Deploy the change.

## Use it in VenomOS

In the Tor Browser app, open the server settings and paste this into the Wisp server field:

```
wss://venom-onion-wisp.<your-subdomain>.workers.dev/<token>/wisp/
```

Without a token: `wss://venom-onion-wisp.<your-subdomain>.workers.dev/wisp/`

Your Worker URL is shown at the top of the Worker's page in the dashboard.

## Check that it works

Open `https://venom-onion-wisp.<your-subdomain>.workers.dev/<token>/status` in a browser. It starts the container and shows JSON like `{"tor":{"ready":true,"progress":100},"clients":0}`. If `ready` is false, Tor is still bootstrapping. Reload after about 30 seconds.

## Things to know

- The container sleeps after 15 idle minutes (`IDLE_MINUTES` in `wrangler.jsonc`). The first connection after that waits about 20 to 60 seconds for Tor to start. Opening the `/status` link first warms it up.
- Each WebSocket session gets its own Tor circuit isolation.
- Limits: 40 simultaneous sessions and 64 streams per session (`MAX_CLIENTS` and `MAX_STREAMS` in `container/server.mjs`).
- Every push to the repo redeploys automatically.
