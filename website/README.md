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

## Deployment (not yet deployed)

Cloudflare Pages (or any static host):

- Build command: *(none — leave empty)*
- Build output directory: `website`
- Root directory (if deploying monorepo-style): repository root

`_headers` ships a strict CSP (`script-src 'self'`, GitHub API allowed via
`connect-src` only for the Releases page fetch).

> **Domain status:** canonical/OG/sitemap URLs use the planned base
> `https://agentresilience.dev`. No custom domain is configured yet —
> update those URLs (and `robots.txt`) when a domain is actually assigned.
> Do not claim the domain until it resolves to this site.
