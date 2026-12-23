# CLAUDE.md — Kapework

Kapework is a collection of small browser apps in one repo: mostly buildless HTML and ES modules, with Netlify Functions and Supabase behind them. `apps/ma` (family care) and `apps/create/myplan` (family routines) hold private family data.

## How to work with me

I'm the senior engineer and I make the final call. Write production-ready code, not just functional code. When in doubt, flag the trade-off rather than silently picking the easy path.

- Run the tests for what you changed, once. Run the full suite (`npm test`) once at the end.
- Don't benchmark, compare old and new, or re-run passing tests unless I ask.
- Do what I asked. If you notice other work worth doing, list it at the end and leave it alone.
- For a bug that's hard to reproduce, or a risky change (migrations, sign-in, access rules, Ma's private data), check as much as you need to.

Before you call a feature complete, compare it with the standards below and tell me about any it doesn't meet.

## Security

- Secrets live in environment variables, never in source files. `.env` files are never committed.
- Use separate credentials for development and production.
- Anything sent to the browser is public, including the generated `shared/config.js`.
- Never trust client-supplied input. Validate and authorise every write on the server (row-level security, database functions, Netlify Functions). The UI preventing an action is not a security control.
- Lock CORS and access controls to specific known origins, never open wildcards.

## Reliability

- Log errors from day one, and persist them where possible: Netlify Functions use `logError` in `netlify/functions/_utils.js`, which writes to `app_errors`.
- Make failures visible to the user, especially on mobile and poor connections.
- Give services a health check (`netlify/functions/health.js` is the existing one).
- Put third-party API calls in a dedicated service module, along with their caching, retries, rate limiting and error handling. Don't call them from UI code.
- Handle the unhappy paths: network failures, unexpected API responses, missing data, midnight rollovers, empty states and first-time users.
- Test backup and restore at least once before we need them.

## Architecture and data

- Plan the data model before writing UI. Break up components and modules early, and name things clearly and consistently.
- Change the database schema only through versioned files in `supabase-migrations/`, never by manual edits. Apply a migration before deploying code that depends on it, and run its script in `supabase-migrations/verify/` if it has one.
- Store timestamps in UTC and convert to the user's timezone only for display. Daily resets and streaks follow the user's local timezone.
- Flag workarounds immediately, and track each one as an issue or a TODO with context. Feature toggles are real flags, not commented-out code.

## Deployment

- Deployments come from the Netlify pipeline, never from a local machine.
- Test significant changes in a staging environment that mirrors production before they affect live users or data. A deploy preview does not imply a separate database, so say what you couldn't test safely.
- Keep the runbooks current when a change affects running locally, environment variables, deployment or migrations. They are the app READMEs and `docs/google-sign-in.md`.

## Things that are easy to miss

- `package.json` lists the Ma and Netlify Function test files by name. A new one doesn't run until you add it there. The Make24 and Make36 tests are separate and aren't part of `npm test`.
- `shared/config.js` in the repo is a placeholder that the build overwrites. Change `scripts/generate-config.js` instead.
- Ma and My Plan load no analytics. Keep it that way.
- Read the relevant section of `apps/ma/README.md` or `apps/create/myplan/README.md` before changing either app.

## Git

- `main` is the only long-lived branch. Never push directly to it unless I explicitly ask.
- Work on the currently checked-out branch. Create a new one only if I ask, or if I've clearly asked for a distinct feature or fix that should live on its own branch. If you think one is needed, propose the name first.
- Use short-lived branches named `app-or-area/task`, such as `rainbow-rules/rebuild`, `prim4/hints` or `shared/supabase-audit`. Never use generated names like `claude/*` or `codex/*`. If a session starts on one, propose a proper name before the first push.
- After a PR is merged, assume its branch should be deleted. If a branch looks abandoned or superseded, ask whether to delete it.
