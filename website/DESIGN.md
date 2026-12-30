# AgentResilience Website — Design System

<!-- Canonical base URL below is PLANNED (no custom domain is configured yet).
     Update every canonical/OG URL when a domain is actually assigned. -->

## Brand principles

- **Local-first infrastructure, not AI SaaS.** The product runs on the
  developer's machine, offline, with no API key. The site must feel like
  serious developer infrastructure (think SQLite / Git documentation):
  precise, quiet, evidence-led.
- **One subject dominates.** The hero is a working terminal walkthrough of a
  real recovery, not a slogan panel. Copy is plain and specific; every
  technical claim maps to v0.1.0 behaviour documented in the repo.
- **Never overclaim.** Support labels (Supported / Experimental / Fallback
  only / Planned) are first-class UI. Simulated terminal output is labelled.
  No fake install commands, no fake download counts, no emoji icons.
- **Restraint.** Flat graphite surfaces, hairline borders, one accent.
  No purple gradients, no glow, no glassmorphism, no animated decoration
  that doesn't explain state.

## Positioning

Tagline: **"Your agent can fail. Your work shouldn't."**
Sub: Local-first recovery infrastructure for AI coding agents — durable
journal, incremental Git checkpoints, transaction-aware recovery.

## Design tokens (`assets/style.css` `:root`)

Dark is the default (`color-scheme: dark`); light via `[data-theme="light"]`.

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bg` | `#0c0e11` | `#f6f7f9` | page background |
| `--surface` | `#12151a` | `#ffffff` | panels, terminal |
| `--surface-2` | `#171b21` | `#eef0f3` | raised rows, code |
| `--border` | `#262c35` | `#d7dce2` | hairlines |
| `--text` | `#e9ebee` | `#14181d` | primary text (≥7:1 on bg) |
| `--muted` | `#a3adb8` | `#4b5563` | secondary text (≥4.5:1) |
| `--accent` | `#4cc2ff` | `#0369a1` | links, focus, primary actions |
| `--accent-ink` | `#03222e` | `#ffffff` | text on accent fills |
| `--ok` | `#3fb68b` | `#067647` | verified/ok states |
| `--warn` | `#e3a008`→`#f0b429` dark text-safe | `#b54708` | drift, caution |
| `--danger` | `#f2765c` | `#b42318` | in-doubt/corrupt |
| `--radius` | `10px` | — | panels/buttons (8px small) |
| `--font-sans` | system-ui stack | — | UI text |
| `--font-mono` | ui-monospace stack | — | commands, hashes, IDs |

Spacing on a 4px scale (4/8/12/16/24/32/48/64). Container max 72rem,
docs layout `240px 1fr` collapsing to single column under 900px.

## Typography

- Sans for prose/UI; mono only for commands, file paths, hashes, JSON keys.
- Scale: h1 2.5rem/1.15 → h2 1.75rem → h3 1.25rem → body 1rem/1.65.
- One h1 per page. No skipped heading levels. Letter-spacing only on the
  wordmark; no uppercase eyebrow labels, no gradient text.

## Colour rules

- Semantic tokens only in components; raw hex lives in `:root`.
- State is never colour-alone: status badges always carry text labels.
- Accent appears on links, focus rings, primary button, active tab — nowhere else.

## Component contracts (class names are the API — do not rename)

- Shell: `.site-header`, `.brand`, `.nav-links`, `.nav-toggle`, `.theme-toggle`, `.wrap`, `.site-footer`
- Hero: `.hero`, `.hero-copy`, `.hero-actions`, `.terminal` (`.term-bar`, `.term-title`, `.term-body`, `.tline.cmd/.out/.ok/.warn/.err`, `.term-controls`, `.term-step-btn`)
- Buttons/links: `.btn`, `.btn-primary`, `.btn-ghost`; copy: `.copy-btn` with `data-copy-target="<id>"`
- Code: `.codeblock` wrapping `<pre><code class="language-…">`; inline `<code>`
- Tabs (ARIA tabs pattern, keyboard arrows): `.tabs`, `.tablist [role="tab"]`, `.tabpanel [role="tabpanel"]`
- Panels: `.panel`, `.panel-head`; definition rows `.kv` (`dt/dd`); tables `.table`
- Status: `.badge.badge-ok|badge-exp|badge-fallback|badge-planned` (always with text)
- Docs: `.docs-layout`, `.sidebar` (nav of guidelines anchors), `.doc-main`, `.doc-search` (input filters sections by text)
- Steps: `ol.steps`
- Callouts: `.callout`, `.callout-warn`, `.callout-danger`
- Grids: `.grid-2`, `.grid-3` — use sparingly; prefer stacked panels over card trios

## Accessibility rules (WCAG 2.2 AA targets)

- Skip link first in DOM. Landmarks: header/nav/main/footer. One h1/page.
- Focus visible: 2px accent outline offset 2px (`:focus-visible`), never removed.
- All controls are real `<button>`/`<a>`; icon-only controls get `aria-label`.
- Touch targets ≥44px height for nav/buttons/tabs.
- Tabs implement the WAI-ARIA tabs pattern (arrow keys, `aria-selected`, roving tabindex).
- Terminal stepper: buttons + `aria-live="polite"` region announcing the current step.
- `@media (prefers-reduced-motion: reduce)`: no smooth scroll, no transitions; terminal renders final step immediately.
- Contrast: body text ≥4.5:1 both themes; muted text ≥4.5:1 (verified tokens above).

## Animation principles

- Motion only in service of state: terminal line reveal, panel focus, theme
  cross-fade ≤150ms. No parallax, no scroll-jacking, native scroll kept.
- Typing effect only in the terminal, disabled under reduced-motion.

## Responsive breakpoints

- ≤1080px: hero stacks (copy above terminal).
- ≤900px: docs sidebar becomes horizontal scroll nav above content.
- ≤760px: nav collapses behind `.nav-toggle` (button, `aria-expanded`).
- ≤480px: hero h1 2rem, terminal code wraps, tables scroll within `.table-wrap`.
- QA widths: 375 / 768 / 1024 / 1440.

## SEO / deployment

- Every page: title, meta description, OG + Twitter card tags, canonical
  (planned base `https://agentresilience.dev` — see note at top), theme-color.
- `sitemap.xml`, `robots.txt` (points at sitemap; allows all crawlers).
- JSON-LD `SoftwareApplication` on homepage.
- Static only: no build step, no backend, no API keys. Deployable to
  Cloudflare Pages / GitHub Pages / any static host from `website/`.
  `_headers` ships a strict CSP (self-only; GitHub API allowed for the
  releases fetch) — see `website/_headers`.
