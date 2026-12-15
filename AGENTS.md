# AGENTS.md

Instructions for AI coding agents (and people) working in this repository. Read this first; it is short on purpose. `README.md` describes the product.

## What this is

A tool that reads a Stellar transaction and says exactly what it does, who must sign, and what could go wrong, before anyone signs. It never signs and never submits. There is a web page and a command, `stellaros-explain`.

Independent project: not affiliated with, sponsored or endorsed by the Stellar Development Foundation.

## Layout (npm workspaces, TypeScript strict, Node 22)

| Folder | What it is | Size |
| --- | --- | --- |
| `packages/explainer` | Transaction bytes (XDR) in, structured explanation out. Pure, offline. Golden examples in `corpus/`. | `src/index.ts` 650 lines |
| `packages/money` | Exact amounts as integers and decimal strings. | small |
| `packages/policy` | Rules for multisig signer setups. | `src/index.ts` 330 lines |
| `packages/lookup` | Everything that reads the network: hash lookup, account checks, the two price oracles and the price guard, input parsing, the one verdict function. | `src/accounts.ts` 650 lines, `src/prices.ts` 690 lines |
| `packages/cli` | The `stellaros-explain` command. `src/run.ts` is a pure function; tests call it directly. | 450 lines |
| `apps/explain-web` | The page (`src/client.ts`, `public/index.html`) and its static build. | 460 lines |

## Commands

```
npm install
npm run check                       # typecheck + every test. Must pass, with nothing skipped.
npm run build                       # the static page; has its own guards
npm run check:static                # after a build: script hash, security policy, no secret keys
npx vitest run packages/lookup      # one package while you work
npx stellaros-explain --help        # the command
```

## Check your own work with the command

`stellaros-explain` is the fastest way to see what your change does to real output.

```
npx stellaros-explain --json -- <transaction XDR>      # offline
npx stellaros-explain --network testnet <hash>         # asks two servers
npx stellaros-explain --network mainnet --prices -- <transaction XDR>   # dollar values and the price guard; asks two servers
echo $?    # 0 clear · 1 points to review · 2 do not sign · 3 could not be done
```

## Rules that must not be broken

1. **Money is never a JavaScript `number`.** Use `bigint` and the helpers in `packages/money`. No `parseFloat`, no `Number(amount)`.
2. **Never weaken a warning to make a test pass.** If the verdict gets greener, the change needs a reason a reviewer can check.
3. **Network results are shown only when two servers agree.** Do not add a path that trusts one server, and do not add a server or any outside address: the page's Content Security Policy lists exactly four.
4. **The page and the command share one verdict** (`packages/lookup/src/verdict.ts`). Never compute a verdict anywhere else.
5. **Text from a transaction is data.** On the page it goes in as text, never as HTML. In the terminal it goes through `visible()` (`packages/lookup/src/text.ts`).
6. **No secrets, keys, tokens or `.env` files** in the repository, in tests or in output. Tests use made-up keys from fixed seeds.
7. **No new dependencies** without a person agreeing first.
8. **Tests never use the network.** Use the fake servers already in `packages/lookup/test/`.
9. **The README states only what the code does.** If you change behaviour, change the sentence; if you state a test count, count it.
10. **Explainer output changes are caught by `packages/explainer/corpus/*.json`.** A diff there needs review; accept an intended one with `npx vitest run -u` and say why in the pull request.

## Git

- Branch from `full-orbit`, named `orbit/<topic>`. Open a pull request into `full-orbit`. Never push to `main` or `full-orbit` directly, and never force-push.
- One topic per pull request. GitHub Actions runs the checks on every pull request; run `npm run check` and `npm run build` yourself before you push, and paste their last lines into the pull request.
- A person merges. An agent does not merge its own work.
- If AI wrote the code, the pull request says so and names the model.

## Where the agent runs

- This repository is public, so a coding agent on a machine or model server you do not own may work on it. Check first that the owner of that machine agrees to it being used for an outside project.
- Only this repository goes there. Never clone the private product repository on such a machine and never paste its code or documents into a model served from it.
- API keys stay in an environment variable on that machine: never in the repository, a chat or a shared screen.

## Working with a small output limit

Some models can write only a few thousand tokens per answer. To stay inside that:

- Change one function or add one test group per step. Do not rewrite a whole file: edit the lines that change.
- Before editing a large file, search for the function (`grep -n "function name"`) and read only that part.
- Write the test first, run it, see it fail, then fix.
- If a task needs more than about three files, stop and split it.

## Starter tasks

Each one is small, has a clear end, and touches few files. Take one, in any order.

| # | Task | Where | Done when |
| --- | --- | --- | --- |
| 1 | An account merged into itself is malformed and fails on the network. Add a danger finding for it. | `packages/lookup/src/accounts.ts` (search `accountMerge`), test in `packages/lookup/test/accounts.test.ts` | A new test shows the finding; `check` passes |
| 2 | For a transaction already on the ledger, a warning that exists only because of today's account state (for example `DESTINATION_NOT_FOUND`) should be labelled as today's state, like the account-check findings are. | `packages/lookup/src/verdict.ts` (`TODAY`, `asToday`) | A test with a recorded, successful payment to a since-closed account shows the label |
| 3 | The look-alike check matches the exact code only. Decide with a person whether near codes (`USDC0`, `USDС` with a Cyrillic letter) should be flagged, then implement it for mixed-script codes. | `packages/lookup/src/assets.ts` | Tests for both a flagged and an unflagged code |
| 4 | Add golden examples for operation types the corpus lacks. List the types in `corpus/`, compare with the operation builders in the Stellar SDK, add one example per missing type. | `packages/explainer/corpus/`, `packages/explainer/test/corpus.test.ts` | Each new example is reviewed by reading its explanation |
| 5 | `--json` output has no schema file. Write a JSON Schema for it and a test that validates real outputs against it (by hand, no new dependency). | `packages/cli/` | Schema file, test, a README line |
| 6 | The human output of the command does not print escrow terms. Print them for Trustless Work escrow calls, from the structured explanation. | `packages/cli/src/run.ts`; see how `apps/explain-web/src/client.ts` shows them | A test with the escrow example; values pass through `visible()` |
| 7 | README check: for every sentence in "Account checks" and "Command line", find the code or test that makes it true. Report any that is not; fix the sentence, not the code, unless a person says otherwise. | `README.md` | A pull request listing each sentence checked |

Not for an agent working alone: anything that changes the two-server rule, the verdict levels, the Content Security Policy, or what the page sends over the network. Propose those in an issue first.
