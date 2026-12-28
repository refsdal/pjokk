# CLAUDE.md — Pjokk

Pjokk ("en liten pjokk" — a little tyke) is a self-hosted baby tracker for
families, shipped as a Docker container. It is a from-scratch replacement for
sprout-track (https://github.com/Oak-and-Sprout/sprout-track), built mobile-first
as a PWA. Domain: the public marketing + legal site is a separate prerendered
build on the apex, **pjokk.no** (live) — zero JavaScript, and served by the
SAME image in its own dispatch mode (`pjokk landing`), which opens no
database, no auth and no API. There is no second image to publish: the
deployment-specific values are substituted into the prerendered HTML at
startup, not baked in at build time, so one artifact serves the apex, a test
host and a self-hoster's own domain. The static tree remains buildable
(`bun run build:landing`) for anyone who would rather host files. The app
itself lives on **app.pjokk.no**, whose signed-in home screen is `/home`.
Test environment: **test.pjokk.no** (the app host; the landing site has no
separate test deploy).

> **Runtime note (2026-09-01):** the app has had three runtimes. It ran on
> Cloudflare Workers + D1 + R2 + KV through Phase 10; it then ran as a Bun
> process in a container against Postgres and S3-compatible storage; since
> the Go migration the backend is a single static Go binary in a distroless
> image, still against Postgres and object storage, with the SPA embedded in
> the binary. Comments through the codebase that say "this used to be X on
> Workers" or "ports `apps/api/src/routes/feeds.ts`" are deliberate: they
> record why a piece of code is shaped the way it is, and which TypeScript
> file each Go file and Go test is answerable to. `apps/api` and
> `apps/server/src/*.ts` no longer exist — a path with `src/` and a `.ts`
> extension in a comment is always history. `apps/server` is the Go module.

## Product principles (read before writing any UI)

1. **Status before action.** The most common use is a glance, not a log. The home
   screen must answer "when did she last eat / sleep / get changed" with zero taps,
   in relative time ("1 hour 32 minutes ago", never a bare clock time), and it
   stays minute-accurate for the whole 24 hours rather than rounding to whole
   hours once past the first — the precision matters most exactly where the
   rounding used to start.
2. **Five-second transactions.** Logging is done one-handed, often in the dark,
   by a sleep-deprived person. Every log flow: open sheet → (adjust) → save.
   The happy path is two taps.
3. **Last-value prefill.** Every log form defaults to the previous entry of that
   type (same amount, same type, time = now). Prefill from the data layer, always.
4. **Retroactive logging is the norm.** People log after the fact. Every time field
   offers quick-offset chips: Now / 15 m ago / Pick time.
5. **Steppers and chips, not keyboards and dropdowns.** Avoid popping the OS
   keyboard. Number steppers for amounts, chip groups for enums.
6. **Night is a first-class theme.** Scheduled night mode (default 22:00–07:00):
   near-black warm background, single amber ramp, no blue light, only three
   actions (Wake / Feed / Diaper), everything in the bottom half of the screen.
7. **Calm, not cute.** One accent color + per-category tints used ONLY on icons
   and badges, never as backgrounds. Category colors: sleep=purple, feeds=blue,
   diapers=teal, growth/measurements=coral, barnehage=dark green
   (`--color-daycare`, 2026-09-18). The baby header's ring takes the
   category of what she is doing right now — sleep purple while a session
   runs, barnehage green while she is there, the accent otherwise
   (`lib/baby-status.ts`) — which is why barnehage needed a colour of its
   own: the ring and the card must agree.
8. **Attribution is ambient.** Timeline entries show "by <caretaker>": the
   person who DID the care, which defaults to the session but can be a
   partner chosen on the sheet (spec
   `docs/superpowers/specs/2026-09-14-who-did-it-design.md`). Every log row
   also keeps `loggedById`, who saved it — set by the server, never by a
   client — shown only as a muted "Logged by" line on an edit when the two
   differ. Useful the morning after; free from the auth model. Attribution
   uses the display name (nickname, else full name) and the caretaker's
   avatar.

## Stack (decided — do not substitute)

**Backend**
- Go 1.27, stdlib `net/http` — no web framework. One static, CGO-free binary
  (`apps/server`, module `github.com/refsdal/pjokk/server`) serving both the
  SPA and the API from one process. The SPA, the OpenAPI spec, the SQL
  migrations and the IANA zone database are all `go:embed`ed, which is what
  lets the runtime image be distroless `static`. No CORS in the default setup (same
  origin).
- **Spec first.** `openapi/pjokk.yaml` at the repo root is hand-written and
  is the single source of truth. It does triple duty: `oapi-codegen`
  generates the **strict server** interface and types into
  `apps/server/internal/api/gen` (committed — neither CI nor the image runs
  codegen), kin-openapi validates every request against it at runtime as
  middleware, and `bun run gen:client` turns it into
  `packages/shared/src/api-schema.d.ts` for the SPA. Adding an endpoint
  means editing the YAML and running `go generate ./...` from `apps/server`;
  `internal/api/pjokk.yaml` is a committed copy of the same file that exists
  only because `go:embed` cannot reach above the module root — never
  hand-edit it. Scalar docs at `/api/docs`, behind a session gate.
- pgx v5 (`pgxpool`) + sqlc for queries + goose for migrations. No ORM: the
  queries in `internal/db/queries` are SQL, and sqlc generates typed Go for
  them into `internal/db/gen`. Migrations run via `/app/pjokk migrate`
  (alias `migrations`) in the image, or `go run ./cmd/pjokk migrate` from
  source. The **default dispatch mode also migrates**, at startup, guarded by
  a Postgres advisory lock (`MIGRATION_LOCK_KEY`,
  `apps/server/internal/db/migrate.go`) so several containers booting at once
  serialise instead of racing to apply the same DDL — the first acquires the
  lock and migrates, the rest block and then find nothing pending. `server`
  mode NEVER migrates; it is what replicas run. Orchestrated deployments
  (Kubernetes, several `server` replicas) should still prefer the explicit
  one-off `migrate` before a rollout, ahead of any replica depending on the
  new schema, rather than relying on whichever replica happens to boot first
  — the advisory lock makes that one-off safe to run concurrently with a
  starting default-mode container, it does not make it unnecessary.
- Files go through the `storage.Storage` port
  (`apps/server/internal/storage`), which has **two drivers** chosen by
  `STORAGE_DRIVER`: `s3` (any S3-compatible store — MinIO, S3, R2, Ceph) and
  `fs` (a mounted volume, `STORAGE_FS_PATH`). `fs` is the compose default and
  the reason a self-hoster needs two containers rather than four. Never a
  public bucket — files are always streamed back through an authed route
  (`/api/files/:id`). Access storage ONLY through the port; nothing else
  constructs an S3 client.
- A `rate_limit` Postgres table for the app's own rate-limiting counters.
  (Distinct from `rate_limits`, which is Limen's — see Auth below.)
- Scheduled work (reminders, nightly backup) runs via `/app/pjokk cron
  <nightly|frequent>` in the image, `go run ./cmd/pjokk cron <job>` from
  source. The in-process scheduler (`apps/server/internal/cron`) uses
  `robfig/cron/v3` with the location set to UTC **explicitly** (robfig
  defaults to `time.Local`, the image sets no `TZ`, and the 30-day backup
  retention window is a privacy-policy commitment stated in UTC). There is no
  env flag for this — the dispatch mode expresses it: the default mode and
  `worker` mode both start the scheduler, `server` mode never does (nor does
  `landing`, which starts nothing at all). Under
  Kubernetes, scale `server` for HTTP and drive the scheduled work from
  either CronJobs or exactly one `worker` replica — never more than one thing
  scheduling at once, or every replica/worker fires every job N times.
  Every run — the scheduler, `pjokk cron <job>`, or the console's Run now —
  goes through `cron.Claim`, which takes a per-job Postgres advisory lock
  and writes a `job_run` row (pruned after 30 days), so the Ops page can
  say whether a job ran wherever it ran. The lock stops runs OVERLAPPING,
  not repeating: it is not a licence to schedule from several places.
- Web push is `SherClockHolmes/webpush-go` (VAPID). Absent `VAPID_*` the
  subsystem is simply off and the boot log says so.
- Configuration is environment variables, parsed and validated at startup in
  `apps/server/internal/config`, which reports EVERY problem at once rather
  than failing on the first. Add new settings there, never by reading
  `os.Getenv` at a call site.
- `internal/api` never constructs a dependency and never reads the
  environment; it receives its collaborators through a plain `Deps` struct
  (`apps/server/internal/api/api.go`) passed to `NewHandler(deps)`.
  `cmd/pjokk` is the sole composition root: it builds `Deps` from validated
  config and hands it to the API, to the cron CLI, and to the in-process
  scheduler. This is why the suite can exercise the whole API in-process
  against a real Postgres without a container.
- **No billing.** Stripe, `@better-auth/stripe`, the entitlements module and
  `canUse` are all gone. `organization.plan` survives as a vestigial column
  (values still `free`), but nothing reads it to gate anything: everything
  that was Premium — calendar, contacts, play, API keys, CSV export, the
  growth chart, stats beyond 7 days, vaccine documents — is free. A
  self-hosted tracker has nobody to bill. Do not reintroduce a gate without
  reintroducing a reason.

**EU data residency is mandatory**
- The app stores GDPR Article 9 health data about children. Every stateful
  component — Postgres, the object store, and any backup of either — MUST live
  in the EU.
- This used to be enforced by Cloudflare's jurisdiction flags, which pinned a
  resource at creation and could never be changed. That mechanism is gone: it
  is now a **deployment-time** property, which means it is easier to get wrong
  and nothing will warn you. Whoever provisions the database and the bucket
  owns this guarantee.
- Practically: choose an EU region for the managed Postgres and the S3 bucket,
  and confirm the backup target is EU too. The nightly snapshot contains every
  table, health data included, so a bucket in the wrong region undoes the
  whole arrangement.
- **No component stores a client IP address.** The app's own rate limiter
  keys on a digest, not the address; the original reason (KV was globally
  replicated and could not be pinned) no longer applies now that counters
  live in the same EU database, but there is still no reason to start
  recording addresses. Limen needed the same treatment in two places its
  defaults did record one — its rate-limiter key generator and, less
  obviously, the `ip_address` it writes into every session row's `metadata`
  JSON — so `internal/auth` passes a keyed extractor to both. It is an
  **HMAC**-SHA-256 derived from `AUTH_SECRET` with its own domain separator,
  not a bare digest: the IPv4 space is small enough that an unkeyed hash of
  an address is reversible in seconds and would not be pseudonymisation at
  all. Keep it that way.
- The privacy policy (`apps/landing/src/legal/privacy.tsx`) names the
  processors and promises EU storage. **It must be kept in step with where the
  container is actually deployed** — it is a legal statement, not decoration.

**Auth & tenancy**
- **Limen** (`github.com/thecodearcher/limen`) with its credential-password,
  oauth/oauth-google and **organization** plugins, replacing better-auth. An
  organization IS a family. Members can belong to multiple families; the
  session's active organization is the current family. Roles: parents =
  `admin` (settings, invites, deletes), others = `member` (log + view).
  Sessions are opaque cookies (`limen_session`); the SPA talks to it through
  `limen-auth/react`.
- **Limen is confined to `apps/server/internal/auth` and reached only through
  the `auth.Service` interface.** Nothing outside that package imports Limen.
  It is a young library and this is the seam that makes replacing it a
  rewrite of one package rather than of the app; it is also where the
  hardening lives. Two rules that must survive any upgrade:
  - **Every Limen dependency is version-pinned**, adapters and plugins
    included. Its HTTP surface and defaults move between releases.
  - **Its HTTP routes are an ALLOWLIST, not a denylist.** Registering the
    plugins mounts ~40 routes, most of which duplicate or contradict Pjokk's
    own API. `internal/auth` disables everything known except credential
    sign-in, Google authorize + callback, signout, the session read, and
    organization create/list/switch (plus signup when `OPEN_SIGNUP=1`).
    `knownRouteIDs` is hand-maintained: an upgrade that adds a route
    upstream would silently enable it, which is why
    `TestLimenRouteAllowlist` probes concrete paths.
  - **A cookie holds `<token>.<signature>`; the `sessions` table holds the
    bare token** (Limen 0.2.4). Anything that takes a token off a request
    and looks a row up must verify it first (`VerifySignedValue`) — the
    lookup otherwise matches nothing, which for the banned guard means
    letting everyone through.
- Social sign-in: Google + email/password. Design the login screen to accept a
  third provider button (Apple) without rework — Apple sign-in becomes
  mandatory only if/when a Capacitor App Store build ships. **Passkeys are
  gone**: better-auth's plugin was server-side only and never had UI, and
  Limen has no equivalent, so nothing observable was lost.
- **Open signup is DISABLED — but the guarantee is no ACCESS without an
  invite, not no ACCOUNTS.** OAuth account creation (Google) stays open even
  under closed signup: it is the only way a brand-new invitee can get the
  account they need to redeem an invite, since Limen has no per-invite
  signup gate. Credential signup, by contrast, is the founder-bootstrap
  escape hatch and is gated on `OPEN_SIGNUP` directly. What actually keeps
  the alpha closed is family creation: an uninvited OAuth account cannot
  create an organization (`allowOrgCreation` requires `OPEN_SIGNUP` or
  sysadmin) or reach any family route, so it cannot be parlayed into an
  unlimited supply of families — it can only sit inert until it redeems an
  invite or is removed by the orphan-account purge.
- Custom invite codes (Limen's org invitations, like better-auth's, are
  email-addressed; wrong grain for QR-at-Sunday-dinner). Table:
  `family_invite(code, familyId, role, expiresAt, maxUses, usedCount)`.
  Defaults: 72 h expiry, revocable, role baked into the code. Redeem endpoint is
  rate-limited (codes are credentials). Flow: open `https://app.pjokk.no/join/CODE`
  (also rendered as QR) → social sign-in → validate code → addMember → land on
  family home.
- The Limen instance is built ONCE at startup, in `cmd/pjokk`'s composition
  root, and handed to handlers through `Deps`. It used to be per-request under
  Workers because D1 bindings only existed inside the handler — which meant
  every request rebuilt the whole plugin chain. Do not reintroduce that.
- **API keys are our own table**, not an auth-library plugin: `api_key`
  (`pjk_` bearer tokens, SHA-256 at rest, read-only flag, family-scoped) for
  Home Assistant / Grafana. Cookies for web, bearer keys for integrations, and
  a future Capacitor shell reuses the same header path.
- **Kiosk devices are our own table too** (`device`, spec
  `docs/superpowers/specs/2026-09-10-kiosk-devices-design.md`): a
  family-scoped credential in an HttpOnly `pjokk_device` cookie (SHA-256 at
  rest; a cookie because avatars load through `<img src>`), enrolled with a
  one-time code and un-enrolled by a PIN stored as an HMAC keyed from
  `AUTH_SECRET`. `middleware.DeviceAuth` resolves it; `RequireFamily`
  credits a device's writes to the member named in `X-Pjokk-Caretaker`
  (role always `member` — choosing yourself grants nothing).
  **`deviceOperations` in `internal/api/api.go` is an ALLOWLIST** of what a
  kiosk may call: a kiosk feature that needs a new operation adds a line
  there, and anything else answers `403 NOT_FOR_DEVICES`.

**Tenancy discipline (non-negotiable)**
- Every domain table carries `family_id` referencing the organization.
- `internal/api/middleware` resolves the family from the session's active
  organization and puts it on the request context; a route that needs one is
  wrapped in `RequireFamily` (403 `NO_FAMILY` otherwise).
- **Every sqlc query on a domain table takes `family_id` in its WHERE
  clause** — the scope lives in the SQL, not in a handler's discipline. No
  handler ever queries a domain table without it. Enforce from commit one.
- Resources are owned by the family, never the user.
- Families have a `plan` column, always `free`. It is vestigial: there is no
  `canUse`, no entitlements module, and no 402. Every feature is available to
  every family (see "No billing" above).

**Frontend**
- Vite + React SPA. TanStack Router + TanStack Query + TanStack Table.
- Forms: plain controlled components (`useState` in the sheet), which is
  what every form in the app has always been. react-hook-form + zod were
  the plan and were never used; both were removed with the last zod types
  (2026-09-11). Add a form library when a form outgrows `useState`, not
  before.
- Charts: shadcn chart components (Recharts underneath). Do NOT use TanStack
  Charts (perpetual beta). Do NOT add TanStack DB or Store now.
- UI: Tailwind + shadcn/ui + vaul for bottom sheets. Mobile-first. Crank touch
  targets well above shadcn defaults on log-flow screens (44 px minimum).
- API client: `openapi-fetch` over `packages/shared/src/api-schema.d.ts`,
  which `bun run gen:client` generates from `openapi/pjokk.yaml` (it replaced
  the Hono RPC client, which could only exist while the server was
  TypeScript). Configurable base URL (`''` same-origin on web; overridable
  for a future native shell). `lib/api.ts`'s `unwrap` adapts openapi-fetch's
  `{ data, error }` result back to the throw-`ApiError` shape every call site
  expects. The generated `.d.ts` is committed and excluded from biome —
  reformatting it would make regeneration a diff.
- Offline: `persistQueryClient` to IndexedDB (timeline renders instantly
  offline) + paused mutations that queue and auto-resume. Logging a feed with
  no signal must not fail. The persisted cache's `buster` is the BUILD
  version (`__PJOKK_VERSION__`, the same string stamped into the binary),
  so a response-shape change never renders a previous build's snapshot —
  no hand-bumped string to forget. A render error anywhere lands on
  `components/ErrorBoundary.tsx`'s screen (router `defaultErrorComponent`
  + a boundary around the app): try again, reload, or clear saved data
  and reload.
- PWA from day 1: `vite-plugin-pwa` + Workbox. Precache app shell, NetworkFirst
  for API GETs, NEVER cache auth endpoints or mutations. Implement an "update
  available" toast wired to registerSW (no silent stale versions).
  The installed icon does three more things (#51): manifest `shortcuts`
  (Feed / Diaper / Sleep → `/home?log=<kind>`, which Home opens as that
  sheet and then strips from the URL), an app badge while a session is
  running (`lib/badge.ts`, mounted in the shell), and push notifications
  with a "log it now" button (`PushPayload.actions`, read by
  `public/push-sw.js`, which navigates the open window to the action's
  URL) and a **Snooze 15 min** button on every reminder: a background POST
  (`post: true`) to `/api/push/snooze` carrying a signed token
  (`internal/push/snooze.go`), and a `push_snooze` row the frequent job
  sends again one tick later unless the kind was logged meanwhile
  (`internal/jobs/snooze.go`). Widgets, Live Activities and Watch need a native shell and stay on
  the Phase 7 backlog.
- `viewport-fit=cover` + `env(safe-area-inset-*)` padding from the start.
- Responsive shell (spec `docs/superpowers/specs/2026-09-08-responsive-shell-design.md`):
  three viewport tiers — compact (< 768), regular (`md:`), wide (`xl:`).
  From `md` the tab bar is a left rail (CSS only, `TabBar.tsx`), sheets
  are a 420 px right panel (`Sheet.tsx`, the only vaul import), and Home
  is two panes with the More actions unfolded as row tiles
  (`HomeActions.tsx`, fed by `moreActions()`); `xl` adds a Recent pane
  (`HomeRecent.tsx` over `TimelineList.tsx`). `lib/layout.ts` is the JS
  side of the tier and exists for exactly what CSS cannot do. Desktop is
  the tablet tier plus F / D / S hotkeys (`lib/hotkeys.ts`) — never
  density or hover UI.
- Kiosk mode (specs `docs/superpowers/specs/2026-09-08-kiosk-mode-design.md`
  and `2026-09-10-kiosk-devices-design.md`): a tablet ENROLLED as a family
  device — never a person's session — routes every app screen to `/kiosk`,
  the care station (`screens/Kiosk.tsx`, `components/kiosk/*`): its own
  `.kiosk` palette (night still wins), three cards that log with one tap
  and an Undo through the ordinary mutations, a medicine strip, wake lock
  and idle dim (`lib/kiosk-screen.ts`). An admin adds a device in Settings →
  Family → Devices and gets a one-time code the tablet redeems on
  `/kiosk/setup`; `DeviceGate` (not `AuthGate`) guards `/kiosk`, and
  `AppShell` sends an enrolled browser there before its session gate runs.
  A caretaker row says who is logging (attribution only, cleared on dim):
  the kiosk's mutations carry `caretakerId` in their VARIABLES — so a
  paused one keeps it — and send it as `X-Pjokk-Caretaker`. Leaving is the
  device PIN, checked by the server, which un-enrols the tablet.
  `lib/kiosk.ts` keeps only a routing flag and the PIN's length; pure view
  logic in `lib/kiosk-ui.ts`. The kiosk shows metric (a device has no unit
  preference).
- Push subscription logic behind a small interface (web push now; native push
  token later is a second implementation of the same interface).

**Locale (Norwegian defaults, quietly)**
- Units: ml, grams/kg. 24-hour clock. Monday week start. `nb-NO` formatting via
  `Intl` from the first commit. Stored values are ALWAYS metric; `users.units`
  (`metric | imperial`, #53) is a per-person display preference and
  `lib/units.ts` is the only place oz / lb / in / °F are derived — sheets
  keep canonical state and convert only what the user stepped, so an
  untouched prefill is saved unchanged. The CSV export stays metric.
- Pipe every user-facing string through a `t()` helper now; actual translation
  (English/Norwegian) comes later. Default UI language: English for now.
- The language choice (Auto / English / Norsk) is the PERSON's, stored as
  `users.language_mode` and followed by every signed-in device; the
  server also keeps `users.language`, what the app last resolved it to,
  and writes push notifications in that (`internal/push/text.go`, keyed
  by the English string like `t()`; its test fails on an untranslated
  string). Sign-in screens and kiosk tablets keep a device-local choice.

## Information architecture

Five tabs: **Home · Timeline · Stats · Calendar · Settings**. Two sheets (log
entry, More).
No FAB, no swipe navigation (fights PWA back-gesture), no onboarding tutorials
(the invite flow IS onboarding).

- **Home:** the baby header (`components/BabyHeader.tsx`, the SAME on
  Home, Timeline, Stats and Vaccines — Calendar and Settings are
  family-wide and carry none): the babies in a fixed row on the left, in
  list order, the selected one a pill with photo (or initial), name and
  age, the others bare faces — one tap switches, the ring says which is
  current and the positions never move; the caretaker's own face on the
  right opens the account sheet (profile, family switcher, sign out). A
  baby's photo is `baby.avatar_key`, set on the baby's settings page,
  served through `/api/babies/{id}/avatar` (a family's, so the kiosk's
  care station shows it too), and — unlike a person's — copied by the
  nightly photo backup. Then the active-session banner (live
  counter + Wake button when sleeping), last-feed / last-diaper status cards,
  2×2 grid of big log buttons (Feed, Diaper, Sleep, More), tab bar. The
  Awake card carries the nap-window guide: a typical wake window for the
  baby's age (`data/wake-windows.json`, Cleveland Clinic 2024, cited in the
  file) added to the last wake, shown as a window ("Nap window 13:10–14:25",
  then "In the nap window", then "Past the usual nap window"). A guide,
  never a prediction; it shows nothing without a birth date, past 12 months,
  or when the last wake is over 12 h old; per-device switch in Settings.
  Past 12 months the table stops because its source does (#112: no
  clinical source gives toddler wake windows), so a family can set its own
  **usual nap** time per baby (`baby_about.usual_nap_minute`, minutes after
  local midnight, on the summary as `usualNapMinute`). When set, the card
  says "Usual nap 11:30" / "Usual nap was 11:30" INSTEAD of a window, at
  any age and on weekends too; `lib/nap-window.ts` `usualNap` goes quiet
  once a sleep has begun around or after the time, or three hours on.
- **Log sheets (vaul):** type chips → prefilled stepper/fields → time chips
  (Now / 15 m ago / Pick time) → full-width Save at the very bottom. The SAME
  component handles create and edit.
- **Timeline:** day-grouped feed, dense ~44 px rows with hairline dividers (not
  cards), per-category icon + tint, sleep rows show spans + duration, "active"
  badge for running sessions, "by <name>" attribution, day-summary line
  ("6 feeds · 3 naps · 5 diapers"), filter chips (All/Feeds/Sleep/Diapers).
  Tap row → edit sheet. A search button (#52) reveals a field; `?q=` on
  `/api/timeline` is an ILIKE over each kind's free text (notes, medicine
  and vaccine names, milestone titles, note bodies, food, sleep location),
  combined with the filter chips.
- **Stats:** deliberately minimal at first — avg sleep/day (split night /
  day since #50), avg intake/day with feeds by type, a **Longest stretch**
  row (last night's longest `night` session, its wakings, and a Δ against
  the window's earlier nights; a night runs local noon to noon and belongs
  to the day it began on), one bar chart (sleep per day stacked night /
  day, week/month toggle), weight row w/ percentile
  teaser, a **Daycare days and home days** card (#111: daytime sleep,
  bedtime and the night after, averaged over completed days of each kind
  by `internal/api/stats_daycare.go`, shown only once the window holds two
  of each, with the barnehage days dotted under the chart's bars), an
  **Ill days** row (#127: the local days an illness episode touched,
  `internal/api/stats_ill.go`, ringed under the same bars — a ring, not a
  second colour, because colour alone fails and night mode is one ramp;
  shown only when the window has any), and one
  growth chart with Weight / Length / Head chips against the
  WHO P3/P50/P97 curves. WHO growth reference data ships as bundled static
  JSON (`data/who-*-for-age-lms.json`, weight, length and head, 0–60 months,
  each cited in the file; no API).
- **Settings:** a hub, not a list — three scopes, three places. **Family**
  (`/settings/family`): caretakers + invite link w/ QR and devices inline,
  then one row per shared section, each its own page at
  `/settings/family/$section` (contacts, the barnehage — the place and
  each enrolled baby's pick-up plan, read-only for a member — medicines,
  sleep locations,
  sick-child days, API keys, the **Calendar subscription** link — #52,
  which mints a read-only `pjk_` key into `/api/calendar.ics?key=…`; the
  route lifts the query key into the Authorization header and then runs
  the ordinary key middleware, so the URL is a credential like any key —
  and Export CSV). `lib/settings-nav.ts` is the ONE list behind both the
  rows and the route, admin-only flag included. **One page per baby**
  (`/settings/baby/$babyId`): details and photo, usual nap, "About
  <name>", the medicine sheet, the PDF report — these take the baby from the URL and
  never from Home's selection. **You** is `/profile` (below); the hub only
  points at it. iOS-style grouped rows throughout.
- **What to track (per baby, spec
  `docs/superpowers/specs/2026-09-17-per-baby-tracking-design.md`):**
  `baby.features` is the ENABLED keys of thirteen switches (`feeds, pump,
  sleep, diapers, medicine, measurements, milestones, bath, notes, play,
  daycare, illness, vaccines`), all on for a baby that predates the
  column (00033's backfill), none for a new one until the carousel
  (`/settings/baby/$babyId/tracking`, `components/tracking/`) runs right
  after creation with a set recommended from the birth date
  (`lib/tracking.ts` `recommended`: bands at 4 and 12 months; barnehage
  is never age-recommended, its card carries its own tag). Off HIDES
  entry points — the Home button and card, the More tile, the timeline
  chip, the Stats card, the Settings row, the reminder kind, the kiosk
  card — and never history, never a write: `PUT /api/babies/{id}/features`
  is admin-only and not a device operation, the server gates nothing on
  it, and the only server readers are the reminder job (holds) and the
  closing alert (skips). Every screen asks `useTracking(baby).has(key)`;
  nothing reads the array. Family-wide things (Calendar, Contacts, help,
  keys) have no switch; the Family page's shared-list rows follow the
  union of the babies' switches (`familySections`' second argument).
- **Calendar recurrence (#52):** `calendar_event.recurrence`
  (none|daily|weekly|biweekly|weekdays|monthly|yearly) + `recurrence_until`
  (`weekdays` is Monday to Friday, #125: the pick-up rota, offered as a
  "Pick-up, weekdays" preset under the Daycare category). A
  series is ONE row; `internal/recur` expands it at read time (stepping on
  the Europe/Oslo calendar so a daily 08:00 stays 08:00 across DST,
  clamping the day for monthly/yearly), the list returns one entry per
  occurrence sharing the id with `seriesStart`, the reminder job reminds
  per occurrence (`reminded_at` = the occurrence start for a series), and
  the ICS feed emits an RRULE instead of expanding. "This event" (the
  sheet's default for a tapped occurrence) deletes it as a skip
  (`calendar_event_skip`, an EXDATE in the feed) or, for an edit, detaches
  it into a standalone event carrying the change; "All events" edits the
  series, and a real change to its start or rule clears its skips (spec
  `docs/superpowers/specs/2026-09-11-calendar-occurrence-exceptions-design.md`).
- **Barnehage on the calendar (#110):** a `daycare` category (planning
  days, parent meetings, photo day) and `calendar_event.closed`, a flag
  that means something only there — `closedFor` in
  `internal/api/calendar.go` stores it false on any other category and
  clears it when an event leaves the category. A closed day on the local
  today or tomorrow shows on Home as one quiet line
  (`components/ClosedDayLine.tsx` over `closedNotices`), read from the
  ordinary calendar list; the ICS feed already carried `CATEGORIES`.
- **Profile (`/profile`):** the person, not the family — full name,
  nickname (shown instead of the name everywhere, via the users
  `display_name` generated column), phone (private), photo, display
  units; then everything that is the person's or this device's:
  notifications and reminders, theme, language, night mode schedule, the
  nap-window switch, install, the admin console link, sign out. Reached
  from the account sheet and Settings → You. Global across families.
- **PDF report (Settings → <baby>, #53):** the last 7 or 30 days for the
  selected baby — averages, day by day, latest growth with WHO
  percentiles, temperatures with the fever flag, medicines, the vaccine
  schedule — built in the browser with jsPDF (lazy-loaded; `lib/report.ts`)
  from the same API reads the screens use. Never server-side. Tables, no
  charts. File name `pjokk-<baby>-<from>-<to>.pdf`.
- **"About <name>" (Settings → <baby>, #109, spec
  `docs/superpowers/specs/2026-09-17-about-me-page-design.md`):** the one
  page a barnehage asks for before tilvenning — routines read off the last
  two weeks of logs (`lib/about-me.ts`: medians rounded to five minutes, at
  least three days behind every figure, a reaction never expires) plus four
  free-text lines kept in `baby_about`. The card's preview IS the page:
  any section can be left out, and one list feeds both it and the PDF
  (jsPDF, lazy, in the browser like the report). File name
  `pjokk-<baby>-about.pdf`.
- **Medicine sheet for the barnehage (Settings → <baby>, #113):** one
  page per baby from the family's OWN catalogue entries, with blank lines
  for when / how / from–until and a signature (`lib/medicine-sheet.ts`,
  jsPDF in the browser). No dosing data of the app's own and no consent
  wording. `pjokk-<baby>-medicines.pdf`.
- **Operator console (`/admin`, system admins only):** Users, Families
  and Audit lists (server-side search, keyset paging, Load more), a page
  per family (spec `docs/superpowers/specs/2026-09-08-admin-family-management-design.md`)
  and per person (spec `docs/superpowers/specs/2026-09-11-admin-user-support-design.md`:
  families, sign-in methods, sessions with sign-out, change email, revoke
  system admin), and an Ops tab (spec `docs/superpowers/specs/2026-09-11-admin-ops-design.md`:
  build and schema versions, where storage points, each job's recorded runs
  with Run now, the backup list with an audited download, and each
  snapshot's deleted families with a restore). Metadata only —
  never a log entry; the one exception is a backup download, which the
  operator chose knowing it hands out every family's data. Every write
  audits first; the system-admin role can be revoked over HTTP but never
  granted.
- **Night mode:** scheduled + manual override; deliberate exit gesture.
- **Active sessions are state, not screens:** one `activeSession` query,
  rendered everywhere (home banner, timeline badge, tab tint). The nursing
  and pump timers are the same kind of state (`feed_timer`, one row per
  baby and kind, on `/api/summary` as `activeFeed` / `activePump`): every
  caretaker sees the running clock, and the server banks the seconds — the
  client only ever says start / switch / pause / stop. There is no
  device-local timer any more. A day at barnehage is the same kind of
  state again (`activeDaycare`, #105): a banner from drop-off to pick-up —
  the calmest of the four, no ring and no app badge, because it is on
  screen eight hours a day — and while it runs the since-last feed and
  diaper reminders HOLD; the pick-up then answers them (the gap runs from
  the later of the last log and the last pick-up,
  `internal/jobs/reminders.go` `sinceLastAnchor`). The banner's quiet third
  line is the family's plan, "Pick-up 15:30 · Anne", and inside the place's
  alert lead it turns to "Closes 16:30 · in 25 min"
  (`daycareBannerLine`); still no ring and no badge.

## Data model (Phase 1 core)

Limen tables (`users`/`sessions`/`accounts`/`organizations`/
`organization_members`/`organization_member_roles`/`verifications`/
`rate_limits`/`organization_invitations`) + domain. Note the plural table
names and the join-table roles: these are Limen's shapes, verified against
the library rather than guessed, and they are NOT the better-auth names the
Bun-era schema used. Domain tables kept their singular names:

- `baby(id, familyId, name, birthDate, sex?, avatarKey?, …)` — `avatarKey`
  is the baby's photo (00032), a person's `users.avatar_key` transposed.
- Every log table carries two people (00019): `caretakerId`, who did the
  care — optional on every create and update body, must be a family member
  (403 `NOT_MEMBER`), defaults to the caller — and `loggedById`, who saved
  the row, always the family context's user. `internal/api/caretaker.go`
  is the one rule; a kiosk's chosen face is both. The columns are listed
  once here and implied below.
- `sleep_log(id, familyId, babyId, caretakerId, loggedById, startTime,
  endTime NULL while active, location?, type nap|night?, notes?)`
- `feed_log(id, familyId, babyId, caretakerId, time, type bottle|breast|solids,
  amountMl?, side?, durationMin?, contents formula|breast_milk|mixed?,
  food?, reaction bool?, appetite well|some|little?, notes?)`
- `diaper_log(id, familyId, babyId, caretakerId, time, type
  wet|dirty|both|dry, color?, consistency normal|loose|firm?, notes?)`
- The optional detail columns (bottle contents, solids food + reaction +
  appetite, diaper colour/consistency, sleep nap-vs-night) are nullable and never
  required on the wire: NULL means "not recorded", the two-tap happy path
  never sends them, and the sleep `type` is defaulted by the SPA from the
  device's night-mode schedule because the server has no timezone to guess
  with. `dry` is its own diaper count in the summary so a dry check never
  inflates the wet count.
- `feed_timer(id, familyId, babyId, caretakerId, kind breast|pump, startTime,
  runningSide?, sideStartedAt?, leftSec, rightSec)` — the running nursing /
  pump clock, UNIQUE (babyId, kind). Its own table, not a `feed_log` row
  with a NULL end, because a logged feed has one `time`; stopping turns it
  into a `feed_log` / `pump_log` row and deletes it in one transaction.
- `daycare_log(id, familyId, babyId, caretakerId, loggedById,
  pickupCaretakerId?, startTime, endTime NULL while she is there, notes?)`
  — a day at barnehage (#105, spec
  `docs/superpowers/specs/2026-09-17-daycare-session-design.md`), a
  `sleep_log` clone as `play_log` is, with a second person: `caretakerId`
  dropped off, `pickupCaretakerId` picked up. Code says `daycare`; the UI
  says "Barnehage" / "Daycare". Not in `deviceOperations`.
- **The pick-up handover (#106, spec
  `docs/superpowers/specs/2026-09-17-daycare-handover-design.md`) is a
  view over ordinary rows, not a table**: what the staff said is saved as
  `sleep_log` naps, solids `feed_log` meals and `diaper_log` rows that
  carry `daycare_id` (nullable FK, `ON DELETE SET NULL`), plus
  `daycare_log.mood good|ok|hard?`. `PUT /api/daycare/{id}/handover`
  REPLACES them in one transaction (idempotent, so the edit path is the
  create path and a replayed offline save is harmless); GET rebuilds the
  document from the rows. Their people columns hold whoever typed it in —
  the staff are not users — so a row with `daycareId` reads "at barnehage"
  instead of "by <name>", and anything that credits care to a person must
  count `WHERE daycare_id IS NULL`. Diapers are a count, spread evenly
  over the day. Rows must fall inside the day (400 `OUTSIDE_DAY`).
  `Summary.handoverDue` backs Home's "How was the day?" card for 12 h
  after a pick-up.
- **The barnehage as a place, and the pick-up plan** (spec
  `docs/superpowers/specs/2026-09-17-daycare-place-and-pickup-plan-design.md`):
  `daycare_place(id, familyId, name, address?, phone?, email?, website?,
  notes?, openMinute?, closeMinute?, alertLeadMin?, tz)` — one opening and
  closing time for every weekday, wall-clock minutes in the row's own IANA
  zone (a reminder's reason: the server has none) — with
  `daycare_enrolment(babyId PK, placeId)`, one place per baby;
  `daycare_pickup_plan(babyId, weekday 1..5, pickupMinute?, userId?)`, the
  Monday-to-Friday grid; and `daycare_pickup_override(babyId, date,
  userId)`, the one-day exception any member may set (`date` is the
  client's local day, the `care_day` rule). Parents write the place and the
  grid (`tierAdmin`), everyone reads. `Summary.daycare` hands the place, the
  grid and the exceptions to the client, which resolves "today"
  (`lib/daycare-ui.ts`); the server resolves a day only in
  `jobs.RunDaycareClosingAlerts`, the third step of the */15 sweep: one
  push per day there, latched on `daycare_log.closing_alerted_at`, to the
  exception's person, else the grid's, else the family's admins — a named
  person who is not an unbanned member reads as nobody. **The expected
  pick-up time fires nothing** (a plan, not a deadline) and the push has no
  Snooze (closing time does not move). A removed member is cleared from the
  grid and their exceptions deleted (`auth.sql`); the override table is
  `userOwned` in `internal/restore`. Not a `contact` row, and not in
  `deviceOperations`.
- `illness(id, familyId, babyId, caretakerId, loggedById, startTime,
  endTime NULL while ill, symptoms text[], lastSymptomAt?, clearHours?,
  notes?)` — an illness episode (#107, spec
  `docs/superpowers/specs/2026-09-17-illness-and-care-days-design.md`),
  state like `daycare_log`. **The app ships no medical judgement**, the
  medicine interval's stance: `clearHours` is the FAMILY's number for this
  episode (the sheet suggests 48 for vomiting or diarrhoea, FHI's guidance,
  quoted and linked) and the card says when those hours will have passed
  since the last symptom, never that she "may return". The server stores
  both and compares neither; the clock is `lib/illness-ui.ts`, which also
  moves it past a fever reading logged afterwards — the one fever
  threshold in the codebase stays in `lib/measurements.ts`.
- `care_day(id, familyId, userId, babyId?, illnessId?, date, fraction
  0.5|1, note?)` UNIQUE (familyId, userId, date), and
  `care_day_quota(familyId, userId, days)` — days at home with an ill
  child, Norway's «sykt barn-dager» (#108, same spec as `illness`). A
  PERSON's row, not the child's: `user_id` CASCADEs, a removed member's
  rows leave with them (`auth.sql`), and both tables are `userOwned` in
  `internal/restore`. `date` is a calendar DATE sent by the client as its
  own local day; the server derives none from a timestamp. **No default
  quota and no entitlement arithmetic**: NAV's rule is reference text in
  the SPA, and someone who has set no number sees "4 days", not "4 of 10".
- `milestone_photo(id, familyId, milestoneLogId, objectKey, width, height,
  size)` — up to three photos per milestone, server re-encoded to JPEG
  (EXIF gone) under a server-generated key, served only through
  `/api/photos/{id}`, counted against `PHOTO_QUOTA_MB` per family, and
  copied nightly by the photo backup (see README → Backups).
- `reminder(id, familyId, userId, babyId?, kind feed|diaper|pump|medicine|
  custom, mode since_last|at_time, intervalMin?, atMinute?, daysMask, tz,
  quietStart?, quietEnd?, label?, lastFiredAt?)` — a caretaker's own
  reminders, per family (replaced the one-integer `push_pref`). The */15
  cron decides "due" on the row's own IANA zone; `since_last` is the old
  one-nudge-per-gap rule per kind, `at_time` fires once per matching local
  day, quiet hours hold rather than latch.
- `medicine(id, familyId, name, defaultAmount?, unit?, minIntervalMin?,
  isSupplement, archivedAt?)` — the family's own medicine catalogue (#49).
  `medicine_log.medicineId` links a dose to its entry (NULL for free text
  and imports, `ON DELETE SET NULL`). The interval is the FAMILY's number:
  the app ships no dosing data and never blocks a save — the sheet and the
  newest timeline dose say "next dose OK from HH:MM", nothing more.
- `family_invite(code, familyId, role, expiresAt, maxUses, usedCount)`
- Organization/family metadata: `plan` (default `free`), units, night-mode
  schedule.

Later phases add: medicine (+units), bath, note, milestone, measurement
(weight/length/head), pump. These are structural copies of the Phase 1 CRUD +
sheet pattern — build the pattern well once.

## Postgres notes (respect these)

- **Real transactions.** Multi-row atomic writes use `pgx`'s `Begin`/`Commit`
  (`pool.BeginTx`, with the sqlc `Queries` bound to the transaction via
  `WithTx`). D1 had only `batch()`, which is why several writes were once
  split into a batch plus a separate ownership check, and why invite
  redemption was hand-written SQL with duplicated guards and a compensating
  DELETE. Those are gone; do not reintroduce the pattern.
- **Dialect traps that types cannot catch.** All three of these were live bugs
  during the Bun-era port and are still true:
  - `COUNT()` is bigint. sqlc types it `int64` in Go, but cast raw aggregates
    to `::int` where the API contract is an int.
  - Postgres `real` is 4-byte single precision, unlike SQLite's 8-byte REAL.
    Use `double precision` for anything measured (weights, doses).
  - `timestamptz - integer` is not an operator. Lead times are intervals:
    `start_time - (minutes * interval '1 minute')`.
- **Unique violations** are detected by SQLSTATE `23505` (a `*pgconn.PgError`
  with `Code == "23505"`), never by matching error text.
- **`user` is a reserved word** — the reason Limen's table is `users`. Quote
  any identifier that collides.
- Timestamps are `timestamptz` everywhere and map to Go `time.Time`, exactly
  as they mapped to JS `Date` before, and to epoch-ms integers before that.
- Backups: a nightly row dump to object storage, pruned after 30 days — the
  window the privacy policy commits to for a deletion to take full effect. A
  row dump rather than `pg_dump` so the image needs no Postgres client binary
  (the distroless runtime could not run one anyway). Two deliberate
  subtractions: **live credential columns are nulled before the dump**
  (`users.password`, `accounts.access_token`/`refresh_token`/`id_token`,
  `sessions.token`) — thirty days of retained snapshots must not amount to
  thirty days of valid session cookies — and two tables are excluded
  outright: `impersonation`, because every one of its rows is a pair of live
  session tokens, and `family_invite`, because its primary key IS the invite
  code, a credential that can be issued for the whole 30-day window.
  `jobs.DeliberatelyExcluded` names both alongside the two rate-limit tables
  and the bookkeeping tables (goose's and `job_run`), and
  `backup_tables_test.go` checks the list against the live schema **in both
  directions**, so "every table" stays true as the schema grows.
- Restores (`internal/restore`, spec
  `docs/superpowers/specs/2026-09-11-admin-restore-design.md`): `pjokk
  restore --from DATE | --file PATH` loads a snapshot into an EMPTY
  database (never over live data), and `pjokk restore family <id>` or the
  console's Deleted families brings back one family that no longer exists.
  Both are driven by the live schema — foreign keys set the order,
  `json_populate_recordset` types the rows — so a new table restores
  without touching the package. But a new table must be classifiable for
  the family restore (a family id, a parent that has one, or an entry in
  restore's `globalTables` / `neverForAFamily`), or
  `TestEveryTableHasAFamilyRestoreRule` fails. `pjokk set-password <email>`
  (stdin) is the way back in after a whole restore.

## Phased roadmap

> **Status (2026-08-24): Phases 1–4 SHIPPED** to https://pjokk.no
> (custom domain; workers.dev is off; Refsdal Holding AS account). Phase 2 delivered the day-grouped timeline (merged
> `/api/timeline` endpoint with before-cursor pagination), edit/delete
> through the same log sheets (incl. the notes field), filter chips, day
> summaries, and dark mode (system/light/dark — night mode still overrides).
> Phase 3 delivered the six extra activity types (medicine, bath, note,
> milestone, measurement, pump) as ONE generic CRUD + route factory
> (`scoped.ts logCrud` / `routes/other-logs.ts makeLogRoutes`) and ONE
> dispatcher sheet (`OtherLogSheet`), reachable from the More button and the
> timeline's new Other filter. Phase 4 delivered the Stats tab (avg
> sleep/intake per day, sleep-per-day bar chart w/ week/month toggle —
> recharts lazy-loaded — and a weight row with trend; percentile deferred to
> Phase 7, needs a baby sex field + WHO LMS data) and CSV export under
> Settings → Data (`GET /api/export.csv`). Phase 5 delivered web push
> (web-push pkg verified working under nodejs_compat; VAPID secrets;
> subscription lifecycle w/ 410 pruning), per-caretaker feed reminders
> (off/3/4/6 h, one nudge per gap, */15 cron), the nightly D1 → R2 JSON
> backup (03:15 UTC cron), a configurable night-mode schedule, and the
> Settings → Notifications section (enable/disable device, test push).
> Phase 6 delivered the full Tabler icon swap: lucide-react is gone, all
> icons are @tabler/icons-react (Feed=baby-bottle, Diaper=diaper,
> Pump=milk; the attached-note indicator and the Note activity now share
> IconNote deliberately). Phase 7 (partial) delivered WHO growth
> percentiles + growth chart (baby.sex field, bundled WHO LMS JSON,
> client-side math), Norwegian translation (auto-from-device + manual
> toggle; dictionary in lib/i18n.ts), and read+write API keys for
> HA/Grafana (pjk_ bearer keys, Settings → API keys). Still on the
> Phase 7 backlog at the time: PDF report, kiosk/PIN mode, Capacitor
> shell. Since then the PDF report shipped in #53 and kiosk mode in
> PR #71, leaving only the Capacitor shell.
> Phase 8 delivered the system-admin console at /admin (better-auth admin
> plugin; user.role === "admin" ≠ family roles): platform stats, family
> overview + cascade delete, user support (sessions/password/ban/delete),
> impersonation with an in-app banner, and an append-only admin_audit
> trail. Phase 9 delivered Stripe billing via @better-auth/stripe, org-level
> subscriptions AND org-level Stripe customers (users pay, families are
> Premium; any family admin manages billing). `organization.plan` is one of
> free/premium/lifetime/comp: webhooks flip free↔premium, a one-time
> checkout grants lifetime, comp is an audited sysadmin override
> (free/comp only — Stripe-derived values are webhook-only). Soft-lock
> gates (402 PLAN_REQUIRED) sit on API key creation + consumption, CSV
> export, and stats beyond a 7-day window; the growth chart is client-gated.
> Settings → Billing offers monthly/yearly subscribe (plugin checkout),
> lifetime (custom mode:payment route), and the Stripe Customer Portal for
> self-service management. Admin gained an audited comp override and
> cancels a family's subscription on cascade delete. Admin billing tools
> (revenue/subscription visibility) and coupons remain the post-Phase-9
> backlog.
> Also already in place ahead of schedule: night mode (scheduled + manual),
> minimal Settings (members, invite link w/ QR + revoke, night mode, sign
> out), PWA update toast, offline persist + paused-mutation queue.
> Deviations & boring choices are logged in DECISIONS.md — notably:
> passkey plugin is server-side only (no UI yet), email/password sign-IN is
> enabled as the dev/demo path (signup stays closed), log sheets omit the
> notes field until the edit sheet lands in Phase 2, and Google OAuth
> credentials are still placeholders (see SMOKE-TEST.md for go-live steps).
> Post-Phase-9: the premium Calendar shipped — fifth tab (month/week grid +
> upcoming list), family-wide events with multi-baby + multi-assignee chips,
> category tints reusing the existing tokens, 402-gated creation
> (edit/delete stay open per the soft-lock rule), and calendar push
> reminders on the */15 cron with a remindedAt latch + 60-min grace window.
> Phase 10 (2026-08-27) closed the biggest sprout-track migration gaps:
> **Contacts** (premium) — family address book under Settings → Family,
> shared across babies via a contact_baby join table where zero rows means
> the whole family; **Play** (premium) — tummy time / walk / play with
> server-side timers built as a sleep_log clone (end_time IS NULL =
> running, partial unique index, activePlay on /api/summary, running
> banner on Home), no Durable Object; **Vaccines** (free log, premium
> documents) — the bundled barnevaksinasjonsprogrammet as a reference
> overlay at /vaccines, plus the first real R2 file path
> (`/api/files/:id`, allowlisted images+PDF, 10 MB, 5 per entry,
> attachment-only). The sprout-track importer gained mappings for all
> three and stopped silently dropping TBSP amounts, DRY diapers, sleep
> type/quality, diaper detail, feed reaction fields and calendar events.
> **Landing page + apex move (2026-08-27):** — SUPERSEDED on the hostname
> point: the landing split later un-retired `app.pjokk.no` (the app lives
> there again; the apex serves the static landing site — see DECISIONS.md
> "Supersedes" entry). Historically: the app moved to the apex
> (`pjokk.no`, test `test.pjokk.no`; the `app.` hostnames were retired,
> workers.dev off, `trustedOrigins` down to one) and the signed-in home
> screen moved from `/` to `/home`. `/` is now a public landing page
> rendered BY THE WORKER — one self-contained document, inline CSS, zero
> JavaScript, no app bundle — which required adding `"/"` to the assets
> `run_worker_first` list. Language is negotiated server-side (`?lang=` →
> `pjokk_lang` cookie → `Accept-Language`), and the call to action is
> derived from a session-cookie presence check plus `OPEN_SIGNUP`, so
> opening signup is an env flip rather than a code change. The mock-up in
> the hero is a CSS animation, deliberately conceptual rather than the real
> components. A new `INDEXABLE` var gates `robots.txt`, `sitemap.xml` and
> the noindex headers so only production is crawlable.
> **Docker/Postgres port (2026-08-28):** the app left Cloudflare entirely.
> Bun in a container replaces Workers; Postgres replaces D1; S3-compatible
> storage replaces R2; a `rate_limit` table replaces KV; `bun run cron`
> replaces cron triggers. `src/worker` is now `src/server`, the package
> manager is bun, and the suite is `bun test` against a real Postgres (200
> green). Deliverables: `Dockerfile`, `docker-compose.yml` (app + Postgres +
> MinIO, with one-off `migrate` and `minio-init` services),
> `docker-compose.test.yml`, `/healthz` + `/readyz`, and a one-shot cron CLI
> so a Kubernetes CronJob runs the same image. No production data was
> migrated — the port started from an empty database. `robots.txt`,
> `sitemap.xml` and the security headers moved from build time to runtime, so
> ONE image now serves both test and production. Bugs the port surfaced and
> fixed: single-precision `real` rounding recorded weights, `COUNT()` served
> as a string, SQLite-worded unique-violation detection, epoch-ms interval
> arithmetic, an unconditional Stripe client that crash-looped without
> credentials, and a rate limiter that silently degraded to one shared bucket
> behind an ingress.
>
> **Go migration (2026-09-01):** the backend was rewritten in Go and the
> TypeScript one deleted. `apps/api` + `apps/server` (Bun, Hono,
> `@hono/zod-openapi`, Drizzle, better-auth, Stripe) are gone; `apps/server`
> is now a Go module producing one static binary that embeds the SPA, the
> spec and the migrations, shipped from a distroless image built for amd64 and
> arm64. What changed in kind, not just in language: the OpenAPI document
> flipped from generated to **hand-written and authoritative**
> (`openapi/pjokk.yaml` → oapi-codegen strict server + runtime request
> validation + the SPA's client types); Drizzle became sqlc + goose over pgx;
> better-auth became **Limen**, confined behind `internal/auth`'s
> `auth.Service` with a route allowlist; the object store gained an **`fs`
> driver** so a self-hoster needs two containers, not four. **Billing was
> dropped entirely** — no Stripe, no entitlements, no 402: every feature that
> was Premium is free, `organization.plan` is vestigial. Passkeys went with
> better-auth (server-side only, no UI, nothing observable lost). The cutover
> was a **fresh database** — no data was migrated, the schema is Limen-shaped
> and differs from the better-auth one — and the dispatch modes, the advisory
> -lock migrate semantics and the 30-day backup window are all unchanged. The
> suite was ported test-for-test: every Go test file names the `apps/api`
> test it descends from.

1. **Core loop:** schema, auth (social + orgs + invite codes), tenancy
   middleware, home screen with status cards + Feed/Diaper/Sleep sheets,
   active sleep session. This alone replaces 80 % of daily usage.
2. **Timeline:** day-grouped feed, edit/delete via the same sheets, filters,
   day summaries, dark mode.
3. **More activity types:** medicine, bath, note, milestone, measurements,
   pump (repeat the Phase 1 pattern).
4. **Calendar/Stats + export:** stats tab, CSV export (skip xlsx).
5. **Push + PWA polish:** web push (VAPID), subscription lifecycle (cleanup on
   410), per-caretaker notification prefs, Cron reminders, night mode schedule,
   update toast. iOS web push works for installed PWAs.
6. **Tabler icons:** replace ALL icons so the app exclusively uses Tabler
   icons (`@tabler/icons-react`), dropping lucide-react entirely. Tabler has
   literal `diaper` and `baby-bottle` glyphs (lucide has neither); pairing:
   Feed = `baby-bottle`, Pump = `milk`. Same 24×24 / 2px-stroke style, so it's
   a mechanical swap in the icon maps (`otherKindMeta`, `kindStyle`, home grid)
   plus any stray UI icons.
7. **Nice-to-haves:** WHO growth curves, client-side PDF report (jsPDF — never
   server-side), API keys for Home Assistant/Grafana, kiosk/PIN mode for a
   shared nursery tablet, Norwegian translation, Capacitor shell if ever needed.
   All shipped except the Capacitor shell.

## Engineering conventions

- Importers (`docs/importing.md`, #54): one shared writer
  (`scripts/lib/import-writer.mjs` — SQL rendering by column type,
  deterministic ids, the resolve-by-email guard, ON CONFLICT DO NOTHING,
  the summary) and one reader per source (`import-sprout-track.mjs`,
  `import-babybuddy.mjs`, `import-huckleberry.mjs`). They emit SQL to review, never touch a live
  connection, and are tested with fixtures under `scripts/test`
  (`bun test scripts`, part of `bun run test`). No reader is written
  without a real export to write against.
- Two languages, one repo. Go for the server (`apps/server`, its own module,
  outside the bun workspace); TypeScript strict for everything else. Neither
  toolchain runs the other's build — `bun run build` produces the SPA and the
  landing site, `go build ./cmd/pjokk` produces the server, and the Dockerfile
  is the only place both meet.
- `openapi/pjokk.yaml` is the single source of truth for API shapes
  (validation → generated Go server → generated TS client). `packages/shared`
  (`@pjokk/shared`) IS that generated client plus names for it: the
  generated `api-schema.d.ts`, and `index.ts`, which only aliases its
  schemas (`Baby`, `FeedLog`, …) and lists the few enums the SPA renders
  chips from — checked against the spec so a new value cannot be missed.
  Never hand-write a wire type; add it to the spec and alias it.
- No `<form>` submission tricks; standard handlers.
- Keep bundle size honest — the SPA is embedded in the binary, so it is also
  image size.
- Category color tokens defined once in the Tailwind theme; used by home grid,
  timeline, charts.
- Tests, both halves against a REAL Postgres where a database is involved
  (`docker compose -f docker-compose.test.yml up -d`, which publishes 55432)
  — the database is the thing most likely to differ, so faking it defeats the
  purpose:
  - `cd apps/server && go test ./...` — packages and tests run in
    parallel. The rig (`internal/testrig`) gives EVERY test a database of
    its own, cloned from a template migrated once per Postgres (named after
    a hash of the embedded migrations, made under an advisory lock), and
    drops it when the test ends; `t.Parallel()` is the norm in every
    database-backed package (exception: `internal/cron`, whose tests share
    a job registry, and `cmd/pjokk`, which uses `t.Setenv`). A test that
    needs "an empty, migrated database" mid-way calls `rig.Empty(t)`; a
    test of the migrator asks `testrig.FreshDatabaseURL(t)` for a schema-
    less one; `Rig.URL` is the plain URL for a CLI under test. Pools are
    capped at four connections and at most eight tests per package binary
    hold a database (`TEST_DB_PARALLEL`), so a many-core machine stays
    under the compose Postgres's `max_connections=400`. The whole suite
    takes about a minute (it took six serial). Object storage is
    substituted with an in-memory `Storage`. Prioritize the tenancy
    middleware, invite redeem flow, and active-session logic.
  - `bun test apps/frontend apps/landing` (or `bun run test`) — the SPA's own
    unit tests and the landing site's render tests. No database.
  - `bun run check` is lint + i18n coverage + typecheck for the TypeScript
    side; `go vet ./...` for the Go side.
- Commit style: small, scoped commits following **Conventional Commits**
  (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`, …). Reference the
  roadmap phase in the body when the work is phase-scoped, e.g.
  `feat(timeline): day-grouped feed` with `Phase 2` noted in the body.

