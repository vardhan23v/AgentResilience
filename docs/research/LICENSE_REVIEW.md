# License Review

Reviewed from the clones in `/tmp/ar-research/` on 2026-12-30 (licence file headers + `package.json`/`pyproject.toml` fields). AgentResilience itself is MIT (`package.json:6`). **Rule for this project: never copy code without a licence basis.** "Inspiration" (protocol ideas, failure modes) is not code reuse; identifiers, structure-for-structure ports, and snippets are.

| Project | Evidence in clone | Licence | May AgentResilience (MIT) reuse code? |
|---|---|---|---|
| rewind | No `LICENSE`/`COPYING` file anywhere in tree; no licence statement in `README.md` | **All rights reserved** (default copyright; absence of a licence = no permission) | ❌ **No.** Clean-room only. |
| worktree-ledger | No `LICENSE` file; `README.md`: "currently has no published license"; `CITATION.cff` is a citation request, not a licence; `pyproject.toml` declares none | **All rights reserved** | ❌ **No.** Clean-room only. |
| agent-crystallize | `LICENSE` = Apache-2.0 full text; `LICENSING.md` maps `src/ docs/ examples/` → Apache-2.0; `package.json:49` `"license": "Apache-2.0"` | Apache-2.0 | ⚠️ Yes, permissively — **with conditions** (below). Currently **none reused**. |
| Hyperion-Delta | `LICENSE` = MIT, `Copyright (c) 2026 Ayush`; `package.json:5` `"license": "MIT"` | MIT | ⚠️ Yes — **with notice retention**. Currently **none reused**. |
| Nexus | `LICENSE` = GNU AGPL v3 full text; `package.json:5` `"license": "AGPL-3.0-only"`; `OPEN_SOURCE_EDITION.md`: "repository uses AGPL-3.0-only; preserve its licensing obligations" | AGPL-3.0-only | ❌ **No.** Incompatible with MIT distribution (below). Clean-room only. |

## Per-project analysis

### rewind — no licence (all rights reserved)

No `LICENSE` file exists in `/tmp/ar-research/rewind/`. Under copyright default, the author retains all rights; reading code for research does not grant reuse. **Verdict: zero code, zero snippet-level paraphrase-as-port.** What we legitimately take from rewind is the *protocol insight* (class-C intent-before-send, read-only reconciliation, never-auto-retry) — ideas/facts are not copyrightable expression — re-expressed in our own types (`src/types.ts:1-7`) and journal (`src/journal.ts`). If rewind later publishes a licence, revisit; until then, treat as look-don't-touch. (Its three-way merge-on-resume is additionally a product non-goal for v1.)

### worktree-ledger — no licence (all rights reserved)

Same posture: no `LICENSE` file, README explicitly says no published licence (`README.md`), `CITATION.cff` asks for academic citation to a paper/report — a citation request confers **no** code rights. **Verdict: zero code reuse.** Our evidence-row concept (exit code + output hash bound to a checkpoint, cf. `store.py:27-31`) is re-derived from the *problem* (Gap 5 in FEATURE_GAP_ANALYSIS.md) in our own `RecoveryReport` shape; no `continuity/` code may be ported. Note its SQLite-authoritative design is also the thing ADR-0001 deliberately rejects, licence aside.

### agent-crystallize — Apache-2.0

Reusable in an MIT project provided: include the Apache-2.0 licence + copyright notice in redistributions, mark modified files, include `NOTICE` if present (none spotted), and note §3's patent grant/termination. Apache-2.0 → MIT combination is compatible. **However:** AgentResilience copies *no* crystallize code. Its monolith (`src/index.ts`, 2,772 lines) is a Markdown-memory tool with no fsync/checkpoint machinery we need; the only transferable idea is "recovery output should include a human-readable handoff note", already present as `note`/`notes` fields in our own types. If future work borrows crystallize *format* text, add its notice to `NOTICE`/THIRD_PARTY file at that time — do not pre-emptively claim reuse that hasn't happened.

### Hyperion-Delta — MIT

Reusable provided the `Copyright (c) 2026 Ayush` + MIT permission notice is included in copies/substantial portions. MIT → MIT is trivially compatible. **Currently none reused:** our blob store is content-addressed by SHA-256, whereas Hyperion's `pure-manifest` copies by path (`pure-manifest-strategy.ts:247-249`) and its link/tmpfs strategies are volatility/platform trade-offs we reject on durability grounds (details in TECHNICAL_DIFFERENTIATION.md). Should any Hyperion file ever be adapted, retain its notice in that file and list it in `NOTICE`. Its name/branding must not be used to imply endorsement.

### Nexus — AGPL-3.0-only (incompatible)

AGPL-3.0 is a strong copyleft licence with a network-use clause (§13): a combined/distributed work (including over a network) based on AGPL code must be licensed under AGPL-3.0 with corresponding source available. AgentResilience is MIT (`package.json:6`); embedding Nexus code (e.g. from `apps/runner/src/agent-task/action-ledger-wal.ts`) would force AGPL terms on the whole or a derivative work and is **incompatible with shipping this as MIT**. Static/dynamic linking, snippet copying, and close structural ports all count as derivation risk. **Verdict: zero code reuse, zero identifier/structure copying.** Permitted: reading its *behaviour* as prior art (e.g. that uncertain actions must become non-retryable), documented in our audit, and implementing the equivalent policy independently — our `IN_DOUBT` rule comes from the class-C protocol in our own `types.ts`/`journal.ts`, and where Nexus's implementation is weak (unchained checksums, swallowed WAL errors, name-prefix idempotency guessing) we deliberately do the opposite. Also respect `THIRD_PARTY_NOTICES.md`/`CLA.md` signals in that repo when citing it: cite as prior art, not as a dependency.

## Practical rules going forward

1. **No-licence repos (rewind, worktree-ledger): research reading only.** No copying, no transliteration into TypeScript, no "rewrote it from memory" ports of specific functions (e.g. rewind's `_read_lenient`, Nexus's WAL replay). Protocols may be re-derived and must be written from our own contracts first.
2. **MIT/Apache repos (Hyperion-Delta, agent-crystallize):** reuse allowed with notices, but prefer clean-room reimplementation unless a concrete file is worth vendoring — record any vendoring in `NOTICE` + this file.
3. **AGPL repo (Nexus):** no code path from clone to repo. If a future contributor has read it (as this audit did), that's fine; what matters is the delivered `src/` is independently written. Same rule applies to any future AGPL/GPL-3.0 source.
4. New dependencies must be licence-checked (MIT/Apache-2.0/BSD/ISC preferred; anything copyleft requires an ADR).
5. `package.json` declares MIT; keep it truthful — if a copyleft dependency is ever added, the licence field and this document must change together.

*This is an engineering record, not legal advice. For any actual redistribution decision involving Nexus/AGPL material, get counsel.*
