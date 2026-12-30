# AgentResilience — Visual Identity v2: Premium Editorial Engineering

Live base: https://agentresilience.vercel.app · Previous identity (graphite/sky,
rounded cards) retired. Functionality, routes, CSP, SEO, and every JS hook
(`.term-*`, tabs, `.copy-btn`, `#release-list`, docs search/sidebar) preserved.

## Brand direction

Swiss editorial engineering: a printed technical handbook crossed with a
precision instrument. Ink on warm paper, hairline rules, numbered sections,
mono annotations, one signal colour used only where action or alarm lives.
Typography carries the design; decoration is banned (no blobs, no gradients,
no glow, no glass). Asymmetry over centred templates: headlines left-set on a
strict grid, diagrams full-bleed, feature lists as ruled rows — never card trios.

Voice: short declarative sentences. JetBrains Mono for anything machine-true
(commands, hashes, stage names). Playfair italic appears only as an editorial
accent (hero second line, pull-stats) — never for instructions.

## Colour system

| Token | Dark (ink) | Light (paper) | Notes |
|---|---|---|---|
| `--bg` | `#101114` | `#F3F0E9` | warm paper in light mode |
| `--surface` | `#17181d` | `#FBF9F4` | panels |
| `--surface-2` | `#1E2026` | `#ECE7DB` | raised rows |
| `--code-bg` | `#0B0B0D` | `#101114` | code/terminal always ink |
| `--border` | `#2A2C33` | `#D9D2C2` | hairlines |
| `--text` | `#F3F0E9` | `#101114` | |
| `--muted` | `#A7ABB3` | `#5C5F66` | ≥4.5:1 both themes |
| `--accent` | `#FF6338` | `#E8490F` | signal orange: actions, active states, danger-to-act |
| `--accent-ink` | `#101114` | `#FFFFFF` | text on accent |
| `--ok` | `#3ECF8E` | `#0B7A43` | verified |
| `--warn` | `#F5B544` | `#9A6700` | drift/caution |
| `--danger` | `#FF6B57` | `#C22E1F` | failure/in-doubt |
| `--graphite` | `#74777F` | `#74777F` | large/decorative only (never body text) |

Orange discipline: primary buttons, active tab, focus ring, timeline
progress, failure node. Everything else neutral. Orange text ≥3:1 used only
large/bold; body links in light are `--accent` at 4.5:1+ (#E8490F).

## Typography (self-hosted, `assets/fonts/`, OFL)

- **Archivo** 400–800: display + UI. Hero `clamp(2.9rem, 6.2vw, 5rem)`,
  weight 800, tracking −0.03em, leading 0.98. H2 `clamp(1.9rem,3.4vw,2.75rem)`
  700/−0.02em. Body 1.0625rem/1.72, measure ≤68ch in docs.
- **Playfair Display Italic** 500: `.serif-accent` only — hero line 2,
  occasional pull line. Never UI.
- **JetBrains Mono** 400/500/700: `.sec-index` labels (0.75rem, uppercase,
  tracking .14em), commands, tables' headers, diagram stage names, hashes.

## Layout grid & spacing

12-col mental grid, container 76rem, gutters 1.5rem. 4px spacing scale.
Sharp corners: `--radius: 4px`, buttons 3px. Sections separated by hairline
rules with mono index (`01 — WHY SESSIONS FAIL`). Hero is asymmetric
(7fr copy / 5fr note column); the recovery timeline is full-bleed width in a
ruled band. Feature content uses `.rows` (border-top list rows), not cards.

Breakpoints: ≤1080 hero stacks · ≤1024 nav collapses (menu button) ·
≤900 docs sidebar horizontal · ≤760 grids single-column · ≤520 hero type
2.6rem, timeline vertical. QA at 375/768/1024/1440.

## Components (class contract — JS hooks unchanged)

Shell `.site-header .brand .brand-mark .nav-links .nav-toggle .theme-toggle
.header-actions .wrap .site-footer .footer-grid .footer-base`; buttons
`.btn .btn-primary(orange) .btn-ghost`; terminal `.terminal .term-*`;
timeline `.timeline .tl-rail .tl-stage(.is-active/.is-alert) .tl-detail
.tl-btn`; code `.codeblock pre .copy-btn`; tabs `.tabs .tablist .tabpanel`;
badges `.badge-*` (square mono chips, always text); tables `.table-wrap
.table` (ruled, mono-caps headers, no radius); panels `.panel` (square,
hairline — sparingly); docs `.docs-layout .sidebar .doc-main .doc-search`;
callouts `.callout(-warn/-danger)` (full border + tint, no side bar);
steps `ol.steps` (square numerals); `.sec-index`, `.rows>.row`,
`.serif-accent`, `.stat-line`.

## Motion

Purposeful only: timeline stage transitions (rail fill + node state, 220ms),
terminal line reveal, theme cross-fade 150ms. `prefers-reduced-motion`:
instant final states, no smooth scroll. Native scroll/keys/touch preserved.

## Accessibility

WCAG 2.2 AA: skip link, landmarks, one h1, real buttons, aria-labelled
icon controls, visible focus (2px accent offset), ≥44px targets, ARIA tabs
pattern, timeline stages are `<button>`s with `aria-current="step"` +
`aria-live` detail panel, state never colour-alone (labels everywhere),
contrast tokens per table above. Light theme is a first-class citizen
(paper), not an inversion afterthought.

## Signature: the recovery timeline

Six stages — AGENT SESSION → CHECKPOINT → UNEXPECTED FAILURE → DRIFT
DETECTED → RECOVERY → VERIFICATION — drawn as a technical rail diagram:
square nodes on a hairline, mono stage labels, orange progress fill,
failure node in danger, detail panel showing the real command + truthful
output per stage. Interactive (click/keys/autoplay), understandable with
zero paragraphs. Real concepts only: `ares checkpoint`, SIGKILL window,
`ares status` drift verdict, worktree restore, hash verification.
