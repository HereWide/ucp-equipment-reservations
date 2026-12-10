# Release checklist (before this repository is made public)

Nothing has been published, posted or submitted. This file records the review done on 10 December 2026 and the decisions only the founder can take.

## 1. Secret and sensitive-data review (done)

Searched the whole tree, excluding `node_modules/`, `.git/` and the Apache `LICENSE` text, with case-insensitive patterns:

| Search | Result |
|---|---|
| The maintainer's own company, product and marketplace names (three names, kept in the maintainer's private review notes so they do not appear here) | None. Business references are generic ("a commercial AV equipment hire operator", "a business that hires AV equipment") |
| A personal name or handle of the maintainer | None. Git author is the placeholder `Draft author (set before publishing)`, `draft@example.invalid` |
| Local paths: drive letters, `/Users`, `/d/`, temp directories | None in source, docs, tests or results (`results/*.json` hold Node version, platform and timings only) |
| Secrets: `password`, `secret`, `api key`, `token`, `bearer`, private-key headers, `sk_live`, JWT prefix `eyJ` | None |
| Email addresses and URLs | Only `draft@example.invalid` (git config, not in the tree), `example.com` schema identifiers, `developercertificate.org`, `json-schema.org` |
| Personal data in tests and examples | None. Requesters (`agent_a`), resources and amounts are synthetic |
| Dependencies | `pg` and, for tests only, `embedded-postgres`, both pinned in `package.json` |

Still to do at publication time:
- Re-run the searches on the final tree (`git grep -niE` with those three names must print nothing).
- `node_modules` is a junction to another project's folder, used only for local verification. It is in `.gitignore`; confirm it is not committed, then run `npm install` in a clean clone and `npm test` once.
- `git log` shows only the placeholder author; set the real one first (`git config user.name`, `user.email`) and rewrite the draft commits if the founder wants them attributed.

## 2. Credits and third-party text to check

- SPEC.md section 2 names public GitHub contributors and the Wix Universal Scheduling Protocol (Apache-2.0). Their names are credited as published in public threads; keep, shorten to proposal numbers, or ask them. Nothing is quoted beyond short paraphrase.
- `ligament-oss/ucp-scheduling-extension` has no licence and was not used. The statement in SPEC.md section 2 should stay.
- Links to the sibling repository (`../ucp-purchasing-authority`) are relative and will break once published separately. Replace them with absolute URLs.
- A draft public comment is kept privately by the maintainer and holds a placeholder repository link; it must be updated with the final link before anyone posts it.

## 3. Founder decisions before publication

1. **Copyright holder** for `NOTICE` (a company, the founder personally, or a new open-source entity). Placeholder text is in `NOTICE`.
2. **Security contact** for `SECURITY.md`: a monitored address on a domain the founder controls, or GitHub private vulnerability reporting.
3. **GitHub organisation and repository name.** Needs a vendor-neutral home so the repository does not read as a single company's product. The package name and the `$id` URLs (`https://example.com/schemas/equipment-reservations/`) change with it.
4. **Licence and contribution route.**
   - This repository: Apache-2.0 with a Developer Certificate of Origin sign-off (`git commit -s`). No CLA, which keeps the barrier low and matches the licence of UCP and the Wix protocol.
   - Contributions to upstream UCP repositories require Google's CLA. If the draft is later proposed into UCP, whoever submits needs to sign it, and anyone else's contribution to this repository needs to be compatible with that.
   - Decide which of the two is the canonical home of the draft, because text moved upstream is then under the CLA.
5. **Whether to name the sibling draft** and publish both together, since SPEC.md section 9 depends on it.
6. **Who posts** the public comment, from which account, and whether it should disclose that the author operates an equipment-hire business. Nothing may be posted without this decision.
7. **Trademark and naming:** the placeholder namespace `com.example.equipment_reservations` must not be mistaken for an approved UCP capability; keep the "experimental" banner.

## 4. Quality gates

- [x] `npm test` passes: 17 tests, three consecutive runs recorded in `docs/BENCHMARK.md` and `results/`.
- [x] Every reason code the code can raise is in `schemas/refusal.schema.json` (tested).
- [ ] Re-run on a second machine or against a PostgreSQL via `DATABASE_URL` and add the result to `docs/BENCHMARK.md`.
- [ ] Have someone outside the project read SPEC.md section 9 (cooperation and compensation) for claims that overreach.

## Fresh-clone check (10 December 2026)

`git clone`, `npm install`, `npm test` in an empty directory on Windows 11, Node 26.8.1: all tests passed (see README). `package-lock.json` is now committed so `npm ci` reproduces exact dependency versions.
