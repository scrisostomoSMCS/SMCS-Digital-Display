# Contributing

Guidelines for developers working on this repository. For setup, setting up
screens, troubleshooting, and deployment walkthroughs, see
[README.md](README.md).

## Application

SMCS is the public website and digital scheduling application for Saint Mary's Community Services. It provides:

- a public home page and real-time Live Calendar (`/dashboard`) for wall displays and phones;
- an auto-rotating public Digital Schedule (`/information`);
- a signed-in user's personal schedule (`/schedule`);
- staff tools for events, information content, and custom slides (`/manage`);
- an admin-only user and role manager (`/admin`).

The app uses Next.js 15 App Router, React 19, strict TypeScript, Tailwind CSS 4, and Supabase Auth/Postgres/Realtime/Storage. Major UI dependencies are FullCalendar, Framer Motion, and Lucide React.

## Repository Map

- `src/app/`: App Router pages and layouts. `(site)` supplies shared header/navigation/footer; `/dashboard`, `/information`, and `/admin` intentionally use standalone full-screen layouts.
- `src/components/`: shared UI plus feature folders for `admin`, `auth`, `calendar`, `dashboard`, `information`, `manage`, and `schedule`.
- `src/lib/`: Supabase browser/server clients, query and mutation functions, shared types, display configuration, and static fallback content.
- `supabase/migrations/`: ordered SQL schema, RLS, Realtime, RPC, and Storage changes. These files are the database source of truth.
- `scripts/automation/`: standalone Node scripts for the bed-count and weekly-menu email automations. They run TypeScript directly (Node 22.18+) and deliberately use no Next.js or `@/` imports.
- `.github/workflows/`: scheduled and on-demand jobs: `bed-counts.yml`, `weekly-menu.yml`, and `supabase-keepalive.yml`. Their secrets are stored in the GitHub repository settings, which SMCS IT owns.
- `public/`: checked-in site images.
- `docs/`: screenshots and the Supabase confirmation-email template.
- `src/app/globals.css`: Tailwind import, design tokens, base accessibility rules, and scoped FullCalendar/display styling.

## Supabase Projects

| Project | Purpose | Used by | Owner |
| --- | --- | --- | --- |
| **SMCSWebsite** | Production. The real users, content, bed counts, and screens. | The live screens, Vercel, the GitHub Actions automations | SMCS IT |
| **smcs-dev** | Development. Same tables and security rules as production, but no real users or content. | Local `.env.local`, testing new migrations | SMCS IT |

## Local Development

No Node version is pinned in this repository. Use the committed npm lockfile:

```sh
npm ci
```

The current application requires `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` in `.env.local`. Use `.env.example` only as a name template and supply values locally; never commit or share them. **`.env.local` must point at the development project (smcs-dev), never the production project (SMCSWebsite)**, so local testing can't change the live screens.

```sh
npm run dev
```

The development server uses Next.js's default local URL, `http://localhost:3000`. Run one dev server at a time.

## Verification Commands

```sh
npm run lint
npm run build
npm run start
```

- `npm run lint` runs the configured Next.js ESLint checks. Next.js reports that `next lint` is deprecated for a future major version.
- `npm run build` creates the production build and runs Next.js lint/type validation.
- `npm run start` serves an existing production build.
- There is no test script, test suite, or standalone type-check script. Use `npm run build` for type validation.
- **Don't run `npm run build` while `npm run dev` is running.** Both write to the `.next` folder. Stop the dev server first, and never run development and production builds at the same time against the same `.next` directory. `npm run lint` is safe to run alongside the dev server.

## Deployment

This is a standard Next.js application and can be deployed on Vercel with `npm run build`. There is no `vercel.json` or other checked-in Vercel project configuration, so do not assume custom redirects, regions, build settings, or a linked Vercel project. Configure the two required public Supabase environment variables in each deployment environment without exposing their values.

Database deployment is separate from the web deployment. Apply `supabase/migrations/*.sql` in numeric order, to the development project (smcs-dev) first and then the production project (SMCSWebsite); the migration comments direct maintainers to the Supabase SQL Editor. RLS is the authorization boundary, Realtime publications drive live updates, and migration `0008` creates the public `slide-images` Storage bucket and its staff-write policies.

**Release order:** if a change includes a new migration, apply it to smcs-dev, then to SMCSWebsite, **before** releasing the code to production. List the migration files that need applying in the commit or pull request description.

## Architecture And Conventions

- Keep Server Components as the default. Add `"use client"` only for browser state, effects, Supabase browser calls, or interactive third-party UI.
- Use `@/` imports for code under `src`. Keep shared non-UI behavior and Supabase access in `src/lib` rather than embedding queries in pages.
- Use `createSupabaseServerClient()` for server auth/role checks and the shared browser `supabase` client for client queries and Realtime. Never put a Supabase service-role key in browser code.
- Preserve middleware authentication for `/schedule`, `/manage`, and `/admin`, page-level role redirects, and database RLS. UI route guards are not substitutes for RLS.
- Preserve the shared calendar boundary: `DashboardEvent` is the UI contract, database rows are mapped from snake_case to camelCase in `src/lib`, `WeekCalendar` is presentational, and thin wrappers select public or personal data.
- Calendar times intentionally use UTC as a fixed wall clock. FullCalendar uses `timeZone="UTC"`; do not introduce local-time conversion without an explicit product decision and data migration plan.
- Keep Realtime subscriptions paired with cleanup and reload through the existing data-layer functions.
- Preserve the accessible, high-contrast visual system for an older audience. Reuse the Tailwind theme tokens in `globals.css` (`blue`, `teal`, `ink`, `paper`, `placeholder`), large base text, and scoped calendar classes instead of introducing unrelated colors or global overrides.
- Use FullCalendar for calendar behavior, Framer Motion for information-display transitions, and Lucide icons where the existing interface does.
- Add database changes as new, ordered, idempotent migrations. Preserve role checks and RLS policies; do not rewrite already-applied migration history.

## Known Unfinished Work

- QR generation is not implemented. The Live Calendar's `QrPlaceholder` slot is hidden behind `SHOW_QR_PLACEHOLDER` in `src/lib/dashboardConfig.ts` (currently `false`) so the wall display never shows an empty "QR" box. Keep the component; flip the flag once a real code is generated.
- The Live Calendar info bar (`INFO_BAR_ITEMS` in `dashboardConfig.ts`) and the header contact details (`siteConfig.ts`) hold the real SMCS values but are code-edited, not staff-editable, and the phone/email are duplicated across both files.
- `informationContent.ts` identifies its built-in copy as sample/fallback content, although staff can override it through Supabase.
- Client self-registration and a staff/admin assignment path for personal `signups` are not implemented. The current database trigger allows only the configured staff email domain to create users.
- Some inline comments still use "Phase 1/2/3" labels. Trust the current code over them.

## Contribution Guidelines

- Keep changes small and focused. Preserve the existing architecture and coding style unless a change to them has been agreed.
- Read the related code before modifying it, and check the repository for the answer before assuming.
- If you remove or replace working functionality, explain why in the description.
- Avoid adding dependencies unless they are clearly needed.
- Explain what changed and why in commit and pull request descriptions.
- Run `npm run lint`, and `npm run build` (with the dev server stopped), before pushing.
- Don't rewrite history on shared branches (`dev`, `main`): no force-pushes, rebases, or amended commits that others may already have.

## Security

- Never commit secrets, credentials, API keys, tokens, or private configuration.
- Never copy values from `.env` files into code, docs, issues, or other generated files.
- Never put the Supabase service-role key in browser code or in a `NEXT_PUBLIC_` variable.
- Coordinate with SMCS IT before changing environment variables or secrets in Vercel or GitHub; they own both.
- Don't share private repository information outside this project.
