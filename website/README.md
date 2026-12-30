# AgentResilience website

Static site — no build step, no backend, no dependencies. Pages are plain
HTML using `assets/style.css` (design tokens per `DESIGN.md`) and
`assets/app.js` (theme, nav, tabs, copy buttons, terminal walkthrough,
live GitHub Releases, docs search).

## Pages

`index.html` · `install.html` · `quickstart.html` · `docs.html` ·
`integrations.html` · `releases.html` · `community.html`

## Local preview

```sh
python3 -m http.server 4173 --directory website
# then open http://localhost:4173/
```

## Deployment

**Live:** https://agentresilience.vercel.app (Vercel project `agentresilience`)

- `vercel.json` carries the strict CSP headers (`script-src 'self'`, GitHub
  API allowed via `connect-src` only for the Releases page fetch).
- `_headers` carries the same policy for Cloudflare Pages if ever used.
- Redeploy: `vercel deploy --prod` from this directory.
- No build command, no environment variables, no framework preset needed.

> **Domain status:** canonical/OG/sitemap URLs point at the live
> `agentresilience.vercel.app`. If a custom domain is assigned later,
> update those URLs (and `robots.txt`) to it.
