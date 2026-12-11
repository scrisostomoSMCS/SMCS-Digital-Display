# SMCS Digital Bulletin and Website

![SMCS Digital Bulletin](docs/dbss.png)

**What this is, in one paragraph.** This is the website and wall-screen system
for **Saint Mary's Community Services (SMCS)**. Its main job is the **Digital
Bulletin**: a full-screen, auto-rotating slideshow on TVs around campus that
shows services, announcements, the weekly menu, weather, and live bed
availability. Staff change what the screens show from a web page (`/manage`),
and the TVs update on their own within seconds. The same app also serves a
public Live Calendar, a home page, and the staff and admin tools.

**Jump to**

| If you are... | Start here |
| --- | --- |
| Staff or IT, a screen looks wrong | [Troubleshooting](#5-troubleshooting) |
| Staff or IT, installing a TV | [Add a new screen](#3-add-a-new-screen-software-side), then [Set up a new TV](#4-set-up-a-new-tv-hardware-side) |
| Staff, changing what's on the screens | [Content management basics](#6-content-management-basics) |
| A developer | [Quick start](#2-quick-start-for-developers), [Architecture](#7-architecture-and-conventions), [Deploying](#8-deploying) |

---

## 1. What this is

### The pieces

| Piece | What it is, in plain words |
| --- | --- |
| **Supabase** | The hosted database plus logins, live updates ("Realtime"), and image storage. Every piece of bulletin content lives here. |
| **Next.js app on Vercel** | This repository. **Vercel** is the hosting service that builds and serves the website. |
| **Yodeck player** | A small box plugged into each TV's HDMI port. It runs a web browser that loads the bulletin page full screen. |
| **TV** | Just a display. It shows whatever the Yodeck player sends it. |
| **GitHub Actions** | Scheduled jobs that read the bed-count and weekly-menu emails and put them on the bulletin. |

### Who owns what

**SMCS IT owns the Supabase projects (production: SMCSWebsite; development:
smcs-dev), the Vercel project, the GitHub repository, and the Yodeck
account.** Anyone who needs access to any of them (a
new developer, a contractor, a staff member) asks SMCS IT. They also hold the staff Wi-Fi
password the TVs use, and have admin access to the SMCS WordPress site (which
does not embed the bulletin).

```mermaid
flowchart LR
    subgraph Cloud
      SB[("Supabase<br/>database, logins,<br/>live updates, images")]
      APP["Next.js app<br/>on Vercel"]
      GH["GitHub Actions<br/>bed counts, weekly menu"]
    end
    MAIL["Staff mailbox<br/>(Microsoft 365)"]
    STAFF["Staff browser<br/>/manage"]
    YOD["Yodeck player"]
    TV["Wall TV"]

    APP -- "serves pages" --> YOD
    YOD -- "HDMI" --> TV
    YOD <-- "reads content,<br/>live updates" --> SB
    STAFF <-- "edits" --> SB
    SB -- "pg_cron starts jobs" --> GH
    GH -- "reads email" --> MAIL
    GH -- "writes counts / menu" --> SB
```

In short: **staff edit in `/manage` → Supabase stores it → every TV's bulletin
page gets a live update in about a second.** Nobody has to touch the TVs.

### The pages and who uses them

| Page | What it is | Who uses it | Sign-in |
| --- | --- | --- | --- |
| `/information` | **The Digital Bulletin.** What every TV loads. | TVs (via Yodeck) | Public |
| `/dashboard` | Live Calendar: a week view of events, for wall displays and phones | Public | Public |
| `/` | Home page with a live bulletin preview and bed availability popup | Public | Public |
| `/manage` | Staff editor: announcements, bed counts, calendar, bulletin pages, custom slides, locations | Staff | `employee` or `admin` |
| `/manage/health` | **Screen health**: which TVs are alive, and where you register new ones | Staff | `employee` or `admin` |
| `/manage/logs` | Audit log of every bulletin change, by person or automation | Admins | `admin` |
| `/admin` | User list and role changes | Admins | `admin` |
| `/schedule` | A signed-in user's personal schedule. **Currently turned off** (`SHOW_MY_SCHEDULE = false` in `src/lib/siteConfig.ts`); visiting it redirects home. | n/a | Signed in |
| `/login`, `/signup` | Sign in, or create a staff account (only `@smcares.org` emails) | Staff | Public |

**Roles** (stored in `public.profiles.role`): `client` (the default for every
new account, no editing), `employee` (staff editing), `admin` (staff editing
plus users, roles and logs).

---

## 2. Quick start for developers

### Supabase projects

| Project | Purpose | Used by | Owner |
| --- | --- | --- | --- |
| **SMCSWebsite** | Production. The real users, content, bed counts, and screens. | The live screens, Vercel, the GitHub Actions automations | SMCS IT |
| **smcs-dev** | Development. Same tables and security rules as production, but no real users or content. | Local `.env.local`, testing new migrations | SMCS IT |

**Point `.env.local` at smcs-dev, never at SMCSWebsite**, so local testing can
never change the live screens.

### Prerequisites

- **Node 22.x.** Nothing is pinned, but the GitHub workflows use Node 22, and
  the automation scripts in `scripts/automation/` need **Node 22.18+** (they
  run TypeScript directly).
- **npm.** The repo commits `package-lock.json`, so use `npm ci`.
- Access to the GitHub repository and the development Supabase project
  (smcs-dev). Both are owned by SMCS IT; ask them for access.

### Steps

1. Clone the repository (access from SMCS IT) and `cd` into it.
2. Install exactly what the lockfile says:
   ```sh
   npm ci
   ```
3. Create `.env.local` from the template and fill in values from the
   development project, **smcs-dev** (Supabase dashboard → Project Settings →
   API). Never use SMCSWebsite's values here:
   ```sh
   cp .env.example .env.local
   ```
4. Start the dev server (`npm run dev`) and open
   <http://localhost:3000/information> for the bulletin or
   <http://localhost:3000> for the home page.

### Environment variables (names only)

`.env.local` is gitignored. Never commit it, and never paste real values into
docs, issues, or chat.

| Variable | Needed for | Notes |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | **Required** | Supabase "Project URL". Public on purpose; ships to the browser. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | **Required** | Supabase "Publishable"/anon key. Public on purpose; access is limited by RLS (see below). |
| `TRANSLATION_PROVIDER` | Optional | `azure` (default) or `mymemory`. Used by English → Spanish auto-translate on save. |
| `AZURE_TRANSLATOR_KEY`, `AZURE_TRANSLATOR_REGION`, `AZURE_TRANSLATOR_ENDPOINT` | Optional | Azure Translator. Without the key, saves still work but show an "auto-translate failed" warning. |
| `MYMEMORY_EMAIL` | Optional | Raises MyMemory's free quota when that provider is used. |
| `NEXT_PUBLIC_BUILD_VERSION` | Automatic | Set in `next.config.ts` from Vercel's commit SHA. Locally it is `dev`. Don't set it yourself. |

- **Never** put a Supabase `service_role` or secret key in a `NEXT_PUBLIC_`
  variable or anywhere in browser code. It bypasses all security rules.
- `DATABASE_URL` appears commented out in `.env.example`; nothing reads it.
- The automation jobs use a different set of secrets, stored in GitHub, not in
  `.env.local`. See [Automations](#automations-bed-counts-and-weekly-menu).

**RLS (Row Level Security)** is Postgres's per-row permission system. It is
the real security boundary here: the browser talks to Supabase directly with
the public key, and the database decides what each user may read or change.

### Dev vs prod Supabase

There are two Supabase projects (see the [table above](#supabase-projects)):
the development project (**smcs-dev**), for `.env.local` and testing
migrations, and the production project (**SMCSWebsite**), which the TVs and
Vercel use. The migration files say which project to run them on; the usual
rule is **smcs-dev first, then SMCSWebsite**. Two exceptions:

- `0040_bed_counts_dispatch.sql` runs on **SMCSWebsite only**.
- After running `0041_weekly_menu_automation.sql` on **smcs-dev**, also run
  `select cron.unschedule('weekly-menu-trigger');` there.

### Commands

| Command | What it does | When |
| --- | --- | --- |
| `npm run lint` | ESLint (`next lint`) | Routine check. Safe while the dev server runs. |
| `npm run build` | Production build. Also the **only type check**. | **Stop `npm run dev` first**: both use the `.next` folder. |
| `npm run start` | Serves an existing production build | Only for production-server testing |
| `npm run dev` | Dev server on port 3000 | Day-to-day work |

There is no test suite. The offline OCR check for menu images is
`scripts/automation/test-menu-ocr.ts` (its sample images are gitignored).

---

## 3. Add a new screen (software side)

**No migration or database editing is needed.** Everything is done in
`/manage` by a staff member (`employee` or `admin`). Do this **before**
setting up the TV, because you need the URL it gives you.

There are two kinds of records:

| Record | What it means | Table | Where in the UI |
| --- | --- | --- | --- |
| **Location** | A place, like "Dining Room". Slides and pages are *targeted* to locations. Several TVs can share one. | `bulletin_locations` | `/manage` → **Digital Bulletin pages** |
| **Screen** | One physical TV. It belongs to one location and checks in so you can see it's alive. | `screens` | `/manage/health` → **Manage screens** |

### Steps

1. **Check the location exists.** Go to `/manage`, scroll to **Digital
   Bulletin pages**, and look at the location pills.
   - If the TV's location is missing, click **+ Add location**, type the
     name, and click **Add location**. The short URL name ("slug") is created
     from the name automatically.
   - Renaming a location later changes only its display name, never its slug,
     so nothing breaks.
2. **Register the screen.** Go to `/manage/health` (or **Screen health** in the
   manage sidebar), open **Manage screens**, and fill in:
   - **Screen name**, e.g. "Dining Room TV 1".
   - **Screen ID**, e.g. `dining-room-1`: lowercase letters, numbers, and
     single hyphens, up to 64 characters. **It can't be changed later** (it's
     part of the TV's URL). To change it, delete the screen and add it again,
     then update the URL in Yodeck.
   - **Location**: pick the one from step 1.
3. **Copy the TV's URL.** Click **Copy URL** next to the new screen. You get
   `https://<production-domain>/information?screen=<screen-id>`. This goes into
   Yodeck in [step 4 of the TV setup](#4-set-up-a-new-tv-hardware-side).
4. **Choose what it shows.** In `/manage`, assign pages and custom slides to
   the location (or leave them on "All locations").
5. **Confirm it's alive.** Once the TV is loading its URL, its row on
   `/manage/health` turns **Online** within a few minutes.

### How location targeting works

- A slide or page with **no locations assigned shows on every screen**.
- A slide or page **assigned to locations shows only on screens in those
  locations**.
- A plain `/information` URL (no `?screen=`, no `?location=`) shows **only the
  "All locations" items**, not everything.
- The TV looks up its location from its screen record when it starts and at
  every 5-minute check-in. **Moving a screen to another location on Screen
  health reaches the TV by itself within about 5 minutes.** No Yodeck change
  is needed.
- Older URLs of the form `/information?location=<slug>&screen=<id>` still
  work. If the screen record names a location, that location wins.

### Screen health status

Each TV checks in every **5 minutes**. The health page refreshes every minute.

| Status | Meaning |
| --- | --- |
| **Online** | Checked in less than 10 minutes ago |
| **Delayed** | Last check-in 10 to 20 minutes ago (one or two missed) |
| **Offline** | No check-in for over 20 minutes |
| **Never seen** | Registered, but has never loaded its URL. Usually a TV not set up yet, or a typo in the Yodeck URL. |

Other columns worth knowing:

- **Content last loaded**: red **"Can't load content"** means the TV is
  checking in but can't read content from Supabase.
- **Code version**: red **"Old code"** or **"Not reported (old code; reload
  this TV)"** means the TV is on an older deploy. TVs normally reload onto new
  code by themselves; reload that TV in Yodeck if it stays this way.

The **Preview** button on Manage screens opens the bulletin *without*
checking in, so previewing from a laptop never makes a dead TV look Online.

### Screens that exist today

| Screen | Screen ID | Physical spot |
| --- | --- | --- |
| Dining Room | see `/manage/health` | see `/manage/health` |
| Women's Hygiene | see `/manage/health` | see `/manage/health` |
| Men's Hygiene | see `/manage/health` | see `/manage/health` |
| Zeiter Housing Lobby | see `/manage/health` | see `/manage/health` |
| Family Shelter Cafeteria | see `/manage/health` | see `/manage/health` |

`/manage/health` is always the up-to-date list.

---

## 4. Set up a new TV (hardware side)

A checklist. Do [Add a new screen](#3-add-a-new-screen-software-side) first so
you have the TV's URL.

> **When to do it:** set up TVs when as few people as possible are at the
> location, ideally nobody. If that isn't possible, keep the setup area clear
> and **never leave tools, cables, or the Yodeck player unattended**, even for
> a minute.

### What to bring

- [ ] **A USB keyboard**, to move through the TV's menus and type the Wi-Fi
      password.
- [ ] **The staff Wi-Fi password.** Get it from SMCS IT. Don't write it on the
      TV, the player, or in this README.
- [ ] **The TV's URL**, from **Copy URL** on `/manage/health`.
- [ ] Mounting hardware, and cable ties or clips.
- [ ] A phone or laptop signed in to `/manage/health`, to confirm the screen
      comes online.

### Mount and secure

- [ ] Mount the TV on a secure wall mount at a height people can read from.
- [ ] **Secure the Yodeck player properly.** Players have been stolen. Use a
      locking mount, a lockable enclosure, or screw the player to the TV mount
      or wall where it can't be seen or reached. **Tape or Velcro is not
      enough.**
- [ ] Secure the HDMI and power cables with ties or clips so they can't be
      pulled loose by accident.

**Player mount:** most locations use the
[StarTech universal TV accessory mount](https://www.cdw.com/product/startech-universal-tv-accessory-mount-adjustable-behind-tv-or-wall-mount/6344424),
fixed behind the TV or on the wall. Use the same mount for new screens.

### Power

- [ ] Plug the TV and the player into a power source that is **not on a light
      switch**.
- [ ] Power the player from its own power adapter. Some TV USB ports turn off
      when the TV goes to sleep.
- [ ] In the TV's settings, turn on **power-on after power loss** (sometimes
      called "Power On Mode: Last" or "Auto power on"), if the TV has it.
      **None of the current TVs have this**, so after any power cut someone
      has to turn each TV on by hand. The Yodeck player boots straight back
      into the bulletin by itself.

### Network

- [ ] Connect to the **SMCS staff Wi-Fi**. Not the guest Wi-Fi.
- [ ] Get the staff Wi-Fi password from SMCS IT. Never write the network name
      or password in this README, on the TV, or on the player.
- [ ] Plug the **USB keyboard** into the TV. Use it to move through the menus
      to the Wi-Fi settings and type the password.
- [ ] Unplug the keyboard and take it with you when you're done.

### Point Yodeck at the bulletin

The Yodeck account is owned by SMCS IT; ask them for access.

- [ ] In Yodeck, add a **Web Page** item using the URL from **Copy URL**:
      `https://<production-domain>/information?screen=<screen-id>`.
- [ ] Use the **production** URL, never `localhost` or a preview link.
- [ ] Show it full screen, with no scrollbars.
- [ ] Turn **scheduled refresh off.** The page updates its own content and
      reloads itself onto new code.
- [ ] Assign it to this player and publish.

> TODO (Nick): The exact Yodeck menu steps to add a Web Page item and assign it
> to a player, and the player model in use.
>
> TODO (Nick): Production domain (not final yet). Until then, take the URL from
> **Copy URL** on `/manage/health`.

### Display settings

- [ ] Resolution **1920×1080** (1080p). The bulletin is designed on a fixed
      1920×1080 canvas; other sizes are letterboxed, not cropped.
- [ ] **No overscan**: set the TV's picture size to "Just Scan", "Screen Fit",
      or "1:1 pixel", so edges aren't cut off.
- [ ] **Turn off** sleep timers, eco or power-saving mode, "no signal" auto
      power-off, and screensavers, on both the TV and the player.
- [ ] Select the correct **HDMI input** and, if the TV supports it, make it the
      default input at power-on.

### Confirm

- [ ] The TV shows the bulletin rotating (each slide stays up for 30 seconds).
- [ ] Within a few minutes, `/manage/health` shows the screen as **Online**,
      with no red "Can't load content" or "Old code".
- [ ] Unplug the power for 10 seconds and plug it back in. Turn the TV back
      on (unless it has power-on after power loss). The Yodeck player should
      boot straight back into the bulletin without anyone touching it. If it
      doesn't, see [After a power outage](#after-a-power-outage).

---

## 5. Troubleshooting

### Before you call for help

Work through this list first. Most problems are found by step 4.

1. **Is the TV on? If not, turn the TV back on** with its power button or
   remote. After any power outage, every TV has to be turned on by hand; none
   of the current TVs turn on by themselves.
2. **Is it on the right input?** Press Input/Source and pick the HDMI port the
   player is plugged into.
3. **Is the Yodeck player there, and does it have power?** Look for its light.
4. **Are the cables seated?** Check them in order:
   1. power to the TV;
   2. power to the player;
   3. HDMI at **both** ends.

   Unplug and firmly re-plug each one.
5. **Is there a Wi-Fi login page or a "no connection" message on screen?** See
   the Wi-Fi row in the table below.
6. **Check Screen health.** A staff member opens `/manage/health` and finds the
   screen. Is it Online, Delayed, Offline, or Never seen? Does it say "Can't
   load content" or "Old code"?
7. **Are other screens affected?** If **every** screen is wrong, the problem is
   probably the website or Supabase, not the TV. Skip to escalation.
8. **Write down** which screen, what you saw, when it started, and what you
   already tried.

### Symptom → cause → fix

Staff can do the "First steps". "Next steps" need SMCS IT, who own the
Supabase project, the Vercel project, the GitHub repository, and the Yodeck
account.

| Symptom | Likely cause | First steps (anyone) | Next steps (IT / developer) |
| --- | --- | --- | --- |
| **Screen is black / "No signal"** | TV off, wrong input, loose HDMI, player unpowered, or a recent power outage | Steps 1 to 4 above: TV power, input, player light, HDMI at both ends. | If the player has power but there's still no picture, try another HDMI cable or port, then check the player in Yodeck. |
| **After a power outage**, screen is off or blank | **None of the current TVs turn back on by themselves** after a power cut. The Yodeck player boots straight back into the bulletin on its own. | **Turn each TV back on by hand.** Then check the input, and wait 2 to 3 minutes. | Confirm every screen returns to **Online** on Screen health. |
| **Cable or wire disconnected** | Pulled or knocked loose | Re-seat in this order: TV power → player power → HDMI (both ends). | Secure the cables with ties or clips. |
| **Screen shows a Wi-Fi login page, or no connection** | It's probably on the wrong network, or the staff Wi-Fi password changed | Report it. | Reconnect the TV to the **staff Wi-Fi** using a USB keyboard; get the current password from SMCS IT. Re-check Screen health. |
| **Yodeck player missing, stolen, or unplugged** | Theft or someone needing the outlet or port | Report it right away, with the location and time. | Replace the player, register it in Yodeck with the **same** URL, and secure it properly (see [Mount and secure](#mount-and-secure)). Remove the lost device from Yodeck. |
| **Screen shows old content or isn't updating** | Lost network, Supabase unreachable, live-update connection dropped, or the player caching a page | Check Screen health. If **Online** with no warnings, wait 10 minutes: screens re-read everything at least every 10 minutes. | See [Old content, explained](#old-content-explained). If "Old code" persists, reload the page in Yodeck. If "Can't load content", check the production project (SMCSWebsite) in Supabase. |
| **Screen shows only "Services available at the front desk"** | The bulletin page crashed and is showing its safe fallback card | Nothing. It retries every 30 seconds by itself. | If it stays, open the URL in a browser and check the console; check that the production project (SMCSWebsite) is up. |
| **A slide is missing on one screen** | Slide hidden ("Hide slide"), in "Recently deleted", or targeted to other locations; or the screen is in the wrong location | Check the slide in `/manage`: is it hidden, and which locations is it on? | Check the screen's location on Screen health. A plain `/information` URL shows only "All locations" items. |
| **Bed counts not updating** | The email didn't arrive or wasn't trusted, or a scheduled run failed | Staff can update counts by hand in `/manage` → **Live Bed Availability** → **Update**. | See [Automations](#automations-bed-counts-and-weekly-menu); check SMCSWebsite. |
| **Weekly menu not updating, or menu slide disappeared** | No menu email, the image failed its checks and was held, or a run failed. The menu slide is hidden automatically at midnight (Pacific) on Monday if that week's menu hasn't been published. | Staff can edit the menu slide by hand in `/manage` → **Custom slides**. | See [Automations](#automations-bed-counts-and-weekly-menu); check SMCSWebsite. |
| **Bed counts or menu stopped updating for days** | A credential expired or was revoked (the Entra client secret or the GitHub dispatch token), or runs keep failing | Staff can update counts and the menu slide by hand in `/manage`. Report it to SMCS IT. | Look for alert emails to `NOTIFY_EMAILS`. **No alerts at all** points to the Entra secret, since alerts use it too. Check the run history in the GitHub Actions tab and the error rows in `automation_runs`. Check whether the Entra client secret has expired or the GitHub token lost access. See [Integrations](#integrations). |
| **Spanish text missing or wrong** | Auto-translation failed on save (staff saw a warning) or gave a poor translation | Fix it in `/manage` with **Edit Spanish manually**, then save. | If it keeps failing, the Azure key (`AZURE_TRANSLATOR_KEY` in Vercel) may be invalid. Contact SMCS IT. See [Integrations](#integrations). |
| **Every screen is stale, and `/manage` won't load data** | The production Supabase project (SMCSWebsite) is paused or down | Report it; this affects every screen at once. | Check SMCSWebsite in the Supabase dashboard. See [Supabase paused or down](#supabase-paused-or-down). |
| **Staff can't log in to `/manage`** | Wrong password, account not confirmed, or no staff role yet | Check the email for typos; use the address the account was created with. | See [Login problems](#login-problems). |

### After a power outage

**Comes back on its own:**
- **the Yodeck player**, which boots straight back into the bulletin;
- the bulletin page, its content, and its screen check-ins, once the TV is on
  and the network is up;
- the website and Supabase, which are cloud-hosted and unaffected by a local
  outage.

**Needs a person:**
- **every TV.** None of the current TVs turn back on by themselves, so after
  any outage someone has to turn each one on by hand;
- the TV's **input**, on some models;
- **the staff Wi-Fi**, if it didn't come back cleanly. Tell SMCS IT.

**To check:**
1. Wait about 5 minutes after power returns.
2. Open `/manage/health`. Any screen not **Online** within 10 to 20 minutes
   needs a visit.

### Old content, explained

The bulletin is built to keep showing *something useful* rather than go blank:

- **Normal:** edits arrive through Supabase live updates in about **1 second**.
- **Live connection silently dropped:** every screen re-reads all content
  every **10 minutes** anyway. Announcements re-check every **30 seconds**.
- **Supabase unreachable while the page is open:** the screen keeps the **last
  content it successfully loaded** (in memory) and keeps rotating it.
- **Page reloaded while Supabase is unreachable:** the in-memory copy is gone.
  - The built-in fallback text from `src/lib/informationContent.ts` shows.
  - Custom slides don't show.
  - The weather keeps its last forecast (saved in the browser).
- **Bed panel:** keeps its last good numbers. If it never loaded any, it shows
  nothing rather than a wrong number.
- **New code deployed:** each screen checks every 10 minutes and reloads itself
  at a slide change. Screens show "Old code" on Screen health until they do.
- **Yodeck caching:** keep Yodeck's scheduled refresh **off**. If a player is
  stuck on an old page, reload or re-push the Web Page item in Yodeck.

### Automations (bed counts and weekly menu)

Both jobs read emails from a shared Microsoft 365 mailbox and write to the
production project (**SMCSWebsite**). The pg_cron schedules that start them
also live in SMCSWebsite.

**How a run starts:**

1. Supabase's scheduler (**pg_cron**) calls GitHub's API on a schedule.
2. GitHub runs the job in **GitHub Actions**.
3. The job reads the mailbox, checks the email, and either publishes or holds
   it.
4. Every run is logged in the `automation_runs` table. Changes the job makes
   appear on `/manage/logs` as "Bed count automation" or "Weekly menu
   automation".

| | Bed counts | Weekly menu |
| --- | --- | --- |
| Workflow | `.github/workflows/bed-counts.yml` | `.github/workflows/weekly-menu.yml` |
| Script | `scripts/automation/bed-counts.ts` | `scripts/automation/weekly-menu.ts` |
| Started by Supabase | Every 15 min, 16:00 to 20:45 UTC (about 8 to 12:45 Pacific in winter), migration `0040` | Every 30 min, Mondays and Tuesdays, 09:00 to 14:00 Pacific, migration `0041` |
| Backup schedule | GitHub's own cron, 3 times a day | None |
| Shadow-mode variable | `SHADOW_MODE` | `MENU_SHADOW_MODE` |
| Stops for the day/week when | That day has a `shadow`, `published`, or `no_email` run | That week has a `shadow`, `published`, or `no_email` run |

**Both automations are live:** `SHADOW_MODE` and `MENU_SHADOW_MODE` are both
`false` in production, so the jobs publish to the screens. The stale-menu pause
(`weekly-menu-stale-pause`, section C of `0041`) is also scheduled.

**Shadow mode** means the job records and emails what it *would* publish but
changes nothing on the screens. To turn it back on for a job, set its repo
variable to anything other than exactly `false`, or delete it (GitHub →
Settings → Secrets and variables → Actions → Variables). Changing repo
variables and secrets needs admin access to the repository, which SMCS IT
owns.

**Run statuses** in `automation_runs`:

| Status | Meaning |
| --- | --- |
| `published` | Done; the screens were updated |
| `shadow` | Would have published, but shadow mode is on |
| `held` | Email found but not trusted, or it didn't pass the checks. SMCS IT was emailed (`NOTIFY_EMAILS`). |
| `no_email` | No suitable email arrived in time |
| `error` | The run failed; later ticks retry |

**Trust rules:** an email is used only if the sender's domain is in
`BED_SENDER_DOMAINS` **and** the email came from inside the SMCS Microsoft 365
tenant. A menu image must also pass OCR checks: at least 5 weekday names, 3
dates in that week, and 2 of breakfast / lunch / dinner.

**Debug in this order:**

1. **GitHub → Actions tab.** Did the "Bed counts" or "Weekly menu" workflow
   run? Open the run log. It logs statuses and message IDs only, never email
   contents. You can also click **Run workflow** to start it by hand.
2. **Supabase SQL Editor, in SMCSWebsite:**
   ```sql
   -- What each run decided
   select job, ran_at, status, report_date, errors
   from public.automation_runs order by ran_at desc limit 20;

   -- Did pg_cron fire?
   select * from cron.job_run_details order by start_time desc limit 10;

   -- Did GitHub accept the request? (204 = yes)
   select id, status_code, created from net._http_response order by created desc limit 10;
   ```
3. **Common causes:**
   - **401 or 404 in `net._http_response`:** the GitHub token stored in
     Supabase Vault as `github_dispatch_token` has lost access. It is set to never
     expire, so this usually means it was revoked or its permissions changed.
     SMCS IT creates a new fine-grained token (this repository only, "Actions:
     Read and write") and replaces the Vault secret.
   - **Workflow shows as "skipped":** the repository was moved or renamed. Each
     workflow has an `if: github.repository == ...` guard, and `0040`/`0041`
     each hard-code the repo in `c_repo`. Update all four together.
   - **Weekly menu `error`, "no menu_slide_id":** set it once in the SQL
     Editor (see the header of `0041`). The slide must use the **Image with
     caption** template and must not be in Recently deleted.
   - **Missing secrets:** the job fails early and names the missing variable.
     The names are listed at the top of each workflow file.

SMCS IT receives the `NOTIFY_EMAILS` alerts for both jobs. The GitHub
dispatch token (`github_dispatch_token`) is set to never expire.

### Supabase paused or down

- **Free-tier pause.** Supabase free projects are paused after a stretch of
  inactivity. `.github/workflows/supabase-keepalive.yml` pings the production
  project (**SMCSWebsite**) daily (15:17 UTC) to prevent this.
  - If it has been failing, check the **Actions** tab for red runs.
  - Its secrets are `SUPABASE_URL` and `SUPABASE_ANON_KEY`.
- **If SMCSWebsite is paused:** restore it from the Supabase dashboard. The
  screens recover on their own within about 10 minutes of Supabase coming back.
- **If Supabase itself is down:** check Supabase's status page. Screens that
  stay open keep their last content while you wait.

SMCS IT owns SMCSWebsite; ask them to restore it or check its status.

**There is no uptime monitor.** The keep-alive workflow only stops the
Supabase project from pausing; it doesn't alert anyone if the site or the
screens go down. Outages are noticed by people, or on `/manage/health`.

### Login problems

- **Only `@smcares.org` addresses can sign up.** A database trigger enforces
  this (`0020`).
- **New accounts start as `client`** and can't open `/manage`. An admin must
  give them `employee` or `admin` on `/admin`.
- **The very first admin** has to be promoted directly in the production
  project, SMCSWebsite (Table Editor → `profiles` → set `role` to `admin`).
  SMCS IT, who own it, can do this.
- **Account not confirmed:** check the inbox and spam for the Supabase
  confirmation email. The template is in
  `docs/supabase-confirm-signup-email.html`.
- **Supabase Auth settings:** the Site URL and redirect URLs must point at the
  production domain, or confirmation links break.

### When to escalate, and who to contact

Escalate right away when:

- **every** screen is wrong at once;
- `/manage` won't load or save;
- a player is **stolen**;
- bed counts are wrong on screen and you can't fix them by hand.

Otherwise, escalate after the [Before you call for help](#before-you-call-for-help)
checklist doesn't fix it.

**For anything, email or talk to SMCS IT.** That includes:

- the website, Supabase, Vercel, the GitHub repository, or Yodeck (SMCS IT
  owns the Supabase project, the Vercel project, the repository, and the
  Yodeck account);
- access to any of those;
- the staff Wi-Fi password.

---

## 6. Content management basics

Everything is in `/manage` (staff: `employee` or `admin`). The sidebar jumps to
each section.

| Section | What you can do |
| --- | --- |
| **Announcements** ("Create an Announcement") | Push a short red banner (up to 200 characters) to every screen for **5 minutes**. Pushing a new one replaces the current one; **End Now** removes it early. |
| **Live Bed Availability** | Edit bed counts and press **Update**. Update re-saves every count, which also moves the "as of" date to today. Screens update in about a second. |
| **Calendar** | Create, drag, resize, repeat, and delete events for the Live Calendar. |
| **Digital Bulletin pages** | Edit the built-in pages (services, new arrivals, and so on) in English; Spanish is auto-translated on save. Add and rename **locations** and choose which pages show where. |
| **Custom slides** | Make slides from templates (including image, weekly menu, weather, and lost & found), upload images, reorder by dragging, and target locations. |

Useful to know:

- **Hide slide**, the switch at the top of each slide or page panel, takes it
  off every screen without deleting it.
- **Deleting is recoverable.** Deleted slides and pages go to **Recently
  deleted** in the manage sidebar, with a Restore button.
- **Screen health** (`/manage/health`) lists the TVs; see
  [section 3](#3-add-a-new-screen-software-side).
- **Logs** (`/manage/logs`, admins only) shows who changed what and when,
  including automations.
- Roles are changed on **`/admin`** (admins only).

---

## 7. Architecture and conventions

The full rules are in **[CONTRIBUTING.md](CONTRIBUTING.md)**; read it before changing
code. The essentials:

- **Stack:** Next.js 15 App Router, React 19, strict TypeScript, Tailwind CSS 4,
  Supabase. UI libraries: FullCalendar, Framer Motion, Lucide; i18n via
  `next-intl` (`messages/en.json`, `messages/es.json`).
  - Email automations: a Microsoft Entra ID app reads and sends mail through
    Microsoft Graph, run by GitHub Actions (see [Integrations](#integrations)).
  - Auto-translation: Microsoft Azure Translator, English → Spanish on save,
    server-side only (see [Integrations](#integrations)).
- **Supabase is the single source of truth.**
  - Queries live in `src/lib/`, not in pages.
  - The browser client is `src/lib/supabase.ts`; the server client is
    `src/lib/supabase-server.ts`.
- **Security is layered:**
  1. `src/middleware.ts` requires sign-in for `/schedule`, `/manage`, and
     `/admin`.
  2. Each page re-checks the user's role.
  3. **RLS is the real enforcement.**
- **The 1920×1080 canvas** (`src/lib/bulletinCanvas.ts`): every bulletin slide
  is laid out at a fixed size and scaled to fit its box. Size things against
  the canvas, never the viewport: use container queries and `cqw`/`cqh`, not
  `sm:`/`lg:` or `vw`/`vh`. The home page also shows the bulletin in an iframe
  (`src/components/BulletinPreviewCard.tsx`).
- **The database owns the clock.** Check-in times, announcement expiry, and
  bed "as of" times use Postgres `now()`, never a TV's or laptop's clock.
  Calendars deliberately use UTC as a fixed wall clock.
- **Screens never crash to a blank page.**
  - Display-side code never throws.
  - A failed read keeps the last good data.
  - `src/app/information/error.tsx` is the final fallback.
- **Automations label their writes.** Any job writing without a signed-in user
  must call `set_config('app.actor_label', ...)`, so the Logs screen shows who
  made the change (see the header of `0034_audit_logs.sql`).
- **Accessibility:** large text, WCAG AA contrast, minimal motion. Use the
  theme tokens in `src/app/globals.css` (`blue`, `teal`, `ink`, `paper`,
  `placeholder`), not new colors.
- **Free tier only.** SMCS is a nonprofit on Vercel Hobby and Supabase free.
  Don't add paid services or patterns that exceed free-tier limits.

### Where things are

```
src/app/                 Pages. (site)/ has the shared header and footer;
                         information/, dashboard/, admin/ are full-screen.
src/app/api/             info-content/save, slides/translate, translate
                         (staff, translate on save), version (current deploy),
                         weather (cached Open-Meteo forecast)
src/components/          UI, by feature (information/, manage/, calendar/, ...)
src/lib/                 Data access, Supabase clients, shared types and config
supabase/migrations/     Ordered SQL: the database's source of truth
scripts/automation/      Bed-count and weekly-menu jobs (run by GitHub Actions)
.github/workflows/       bed-counts, weekly-menu, supabase-keepalive
messages/                English and Spanish UI strings
docs/                    Screenshots, Supabase email template
```

### Adding things

- **A database change:** add a new, numbered, idempotent migration (safe to run
  twice). Never edit one that has already been applied. Keep the RLS role
  checks. Add new display tables to the `supabase_realtime` publication if
  screens should update live.
- **A new slide template:** follow the existing templates in
  `src/components/information/SlideTemplateView.tsx` and `src/lib/slides.ts`,
  and lay it out against the canvas.
- **A new screen or location:** no code is needed; see
  [section 3](#3-add-a-new-screen-software-side).

### Integrations

Two outside Microsoft services are connected to the bulletin. Both belong to
SMCS's Microsoft accounts, managed by SMCS IT.

#### Email automations (Microsoft Entra ID + Microsoft Graph)

**What it does.** Two recurring emails update the bulletin automatically:

- **Bed counts, daily:** the SMCS bed-count email.
- **Weekly menu, on Mondays:** the menu image.

Nobody has to retype them. For day-to-day debugging, see
[Automations](#automations-bed-counts-and-weekly-menu) in Troubleshooting.

**How it gets access to the mailbox.**

- SMCS IT created an *app registration* in **Microsoft Entra ID**, Microsoft's
  sign-in and identity system.
- The app uses **app-only access**: a client ID and client secret, with no
  person signing in. With them it gets a token for **Microsoft Graph**, the
  API for Microsoft 365 mail (`scripts/automation/graph.ts`).
- Its permissions are **Mail.Read** and **Mail.Send**, limited to the
  `digitalbulletin@` shared mailbox. Every other mailbox is blocked. That
  limit is set by SMCS IT on the Microsoft side, not in this code.
- The mailbox is on the allstaff list, which is how
  the emails reach it.

**The flow:**

1. **Supabase starts the job.** pg_cron on the production project
   (**SMCSWebsite**) uses pg_net to call GitHub's `workflow_dispatch` API on
   a schedule. The GitHub token it sends is stored in Supabase Vault as
   `github_dispatch_token`. Supabase does the scheduling because GitHub's own
   scheduler ran hours late (13+ hours, per `0040`).
   - Bed counts: every 15 minutes, about 8:00 AM to 12:45 PM Pacific in
     winter (9:00 AM to 1:45 PM in summer). GitHub's own cron still runs 3
     times a day as a backup; duplicate runs are harmless.
   - Weekly menu: every 30 minutes, Monday and Tuesday, 9 AM to 2 PM
     Pacific. It has no GitHub backup schedule.
   - Each job stops being started once that day (bed counts) or week (menu)
     is settled.
2. **GitHub Actions runs the job** in `scripts/automation/`
   (`bed-counts.ts` or `weekly-menu.ts`), using the code on the `main`
   branch.
3. **The job reads the mailbox** through Graph.
4. **It checks the email:**
   - **Sender (both jobs):** any internal SMCS sender, not specific people.
     The sender's domain must be one listed in `BED_SENDER_DOMAINS` (SMCS's
     own email domain), and
     the email's headers must show it was sent from inside SMCS's Microsoft
     365. The first email from a new sender is still used, but the result
     email asks someone to check it.
   - **Bed counts:** the job reads the plain text of the email.
     - For Men's Lodge, Women's Lodge, and the two TAY rows, bottom and top
       bunks are added together.
     - Recuperative Care, Family Lodge, Zeiter and Pathways are single
       numbers and are used as they are.
     - Every number must be present and between 0 and 500, and the email
       must be dated today.
   - **Weekly menu:** the image (PNG, JPEG or WebP, up to 10 MB, at least
     300 px on its short side) is read with **OCR** (Tesseract, run locally
     inside the job; nothing is sent to an outside service). To pass it
     needs:
     - at least 5 weekday names;
     - at least 3 of this week's dates;
     - at least 2 of the words BREAKFAST / LUNCH / DINNER.
   - **Menu slide timing:** at 12:00 AM Monday (Pacific), the menu slide hides
     itself until the new menu arrives. That's the `weekly-menu-stale-pause`
     schedule, `0041` section C. Last week's menu is never shown as this
     week's.
5. **It writes to Supabase** (SMCSWebsite) through a database function that
   sets an actor label. The Logs screen (`/manage/logs`) shows the change with
   an **Automated** tag, as "Bed count automation" or "Weekly menu
   automation". Every run is also recorded in `automation_runs`.
6. **It emails the result** through Graph, from the shared mailbox, to
   `NOTIFY_EMAILS` (SMCS IT). This covers published, would-publish (shadow),
   held, no-email and error results. Error emails go out at most once a day
   per job.

**Fail closed.** Nothing reaches the screens unless it passes every check.

- **Held:** an email from an untrusted sender, or a menu image that comes
  close but fails the OCR check. It is recorded as `held` and IT gets an alert
  email; for the menu, the alert includes the image.
- **Ignored:** emails that aren't recognizable as bed counts or a menu at all
  get no row and no alert.
- **No usable email:** if nothing usable arrives, a "no email" alert goes out
  after 12 PM for bed counts and after 2 PM Tuesday for the menu. The screens
  keep the last bed counts, and the menu slide stays hidden.

**Shadow mode.** `SHADOW_MODE` (bed counts) and `MENU_SHADOW_MODE` (menu) are
GitHub repository *variables*.

- When a variable is anything other than exactly `false`, or isn't set, its
  job records and emails what it *would* publish, and publishes nothing.
- **Both are `false` in production**, so both jobs publish.

**Where it runs and where the secrets live.**

- **Repository:** the workflows run from the **`nickaustinn/SMCS-Website`**
  GitHub repository, on its `main` branch.
- **Repository lock:** each workflow has an
  `if: github.repository == 'nickaustinn/SMCS-Website'` guard, so it is
  skipped in any other copy of the repo. `0040` and `0041` dispatch to that
  repo too (`c_repo`).
- **Moving the jobs to another repository:** update the guards and `c_repo`
  together, and re-create the secrets and variables in the new repository.
- **Job secrets:** stored as GitHub Actions secrets in that repository
  (Settings → Secrets and variables → Actions):
  - Graph app: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`
  - Mailbox: `GRAPH_MAILBOX`
  - Production project: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`
  - `BED_SENDER_DOMAINS`, `NOTIFY_EMAILS`
- **Shadow switches:** `SHADOW_MODE` and `MENU_SHADOW_MODE` are repository
  variables in the same place.
- **Dispatch token:** `github_dispatch_token` is not in GitHub. It lives in
  Supabase Vault on SMCSWebsite.

**Expiring credentials.**

- **Entra client secret (`AZURE_CLIENT_SECRET`):** it expires two years after
  SMCS IT created it. It was created around December 2026, so it expires
  around December 2028. When it expires, **both automations stop.**
  - **Alerts stop too.** The alert emails use the same app, so they can't be
    sent either. The only signs are failed runs in the GitHub Actions tab and
    `error` rows in `automation_runs` (the error mentions the Graph token
    request).
  - **To renew:** SMCS IT creates a new client secret on the app registration
    in Entra ID. Then someone with admin access updates the
    `AZURE_CLIENT_SECRET` GitHub secret in the repository the workflows run
    from.

  > TODO (Nick): Confirm the exact Entra client secret expiry date with SMCS
  > IT.
- **GitHub dispatch token (`github_dispatch_token`):** set to never expire. If
  it is revoked or its permissions change, Supabase can no longer start the
  jobs. See [Automations](#automations-bed-counts-and-weekly-menu).

#### Auto-translation (Azure Translator)

**What staff see.**

- Staff type English in `/manage` and save. The server translates it to
  Spanish with **Microsoft Azure Translator**. This covers the built-in
  bulletin pages, custom slides, and lost & found items.
- A field is sent for translation only when its English changed since the
  last save, or when its Spanish is empty (so a past failure fixes itself on
  the next save). Lost & found items are translated when they are added.
- In the bulletin page and custom slide editors, a collapsed **Edit Spanish
  manually** field lets staff correct the translation.
- **Translation never blocks a save.** If it fails, the save still goes
  through, the Spanish stays as it was submitted, and staff see a warning.
  The translator never throws an error into the save.

**How it's wired.**

- **Server-side only:** `src/lib/translate.server.ts` and
  `src/lib/translateAzure.server.ts`, called from the save routes in
  `src/app/api/`.
- **The key:** a Vercel environment variable, **`AZURE_TRANSLATOR_KEY`**. It
  is never sent to the browser.
- **Global resource:** leave `AZURE_TRANSLATOR_REGION` unset.
  `AZURE_TRANSLATOR_ENDPOINT` is optional and defaults to Azure's global
  endpoint.
- **Provider:** `TRANSLATION_PROVIDER` defaults to `azure`.
- **Batching:** each save sends one batched request with an 8-second timeout.
  If Azure is down, every field in that save keeps its submitted Spanish, and
  each failed field is listed in the warning.

**Billing.** It runs on SMCS's Azure subscription, on the Translator **free
tier**.

- **Limit:** the free tier includes 2 million characters of translation per
  month at no cost. If that runs out, the free tier doesn't charge more;
  translation just fails until the next month.
- **What counts:** characters are counted on the English text sent for
  translation, and text is re-sent only when the English changes.
- **Not a risk:** only the digital bulletin uses auto-translation, and it
  will never come close to 2 million characters a month. If translation ever
  does fail, saves still work, staff see a warning, and they can enter the
  Spanish manually.

---

## 8. Deploying

The website and the database deploy **separately**.

### Web app (Vercel)

- The Vercel project and the GitHub repository it deploys from are owned by
  SMCS IT. Ask them for access to deploy or change settings.
- Standard Next.js on Vercel. There is **no `vercel.json`** and no checked-in
  Vercel config, so assume default settings: install `npm ci`, build
  `npm run build`.
- Set `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (plus any
  translation variables) in Vercel → Settings → Environment Variables, for
  Production and Preview. Production uses the values from the production
  project, **SMCSWebsite**.
- After a deploy, open TVs pick up the new code by themselves within about 10
  minutes, at a slide change. Watch the **Code version** column on Screen
  health.
- Day-to-day work happens on `dev`. `git release` is a local git alias that
  fast-forwards `main` from `dev` and pushes `main` to the configured remotes.

- Vercel deploys production from the **`main`** branch.

> TODO (Nick): Production domain (not final yet).

### Database (Supabase migrations)

A **migration** is a numbered SQL file that changes the database (new tables,
permissions, functions). They live in `supabase/migrations/`.

1. Open the Supabase dashboard → **SQL Editor** → New query.
2. Paste the migration file and click **Run**. Do it on the development
   project (**smcs-dev**) first, then the production project
   (**SMCSWebsite**).
3. Apply files **in numeric order**. Read each file's header: some must run
   before the code that uses them is deployed, and some are production-only.
4. **Apply any new migration to SMCSWebsite before running `git release`.**

Notes:

- `0011` is superseded by `0020`. Don't re-run `0011` afterward.
- There are two `0023_*` files; run them in name order
  (`0023_sidebar_names`, then `0023_updated_at_tracking`).
- `0040` is **SMCSWebsite only**. It needs the Vault secret
  `github_dispatch_token` created first (instructions are in the file).
- `0041`: on **smcs-dev**, unschedule `weekly-menu-trigger` afterward. Set
  `menu_slide_id` on SMCSWebsite.
- `0008` creates the public `slide-images` storage bucket.

---

## 9. Known limitations and unfinished work

- **QR code not implemented.** The Live Calendar has a hidden placeholder
  (`SHOW_QR_PLACEHOLDER = false` in `src/lib/dashboardConfig.ts`). Generate a
  real code, then flip the flag.
- **Contact details are edited in code.** The phone and email appear in both
  `src/lib/siteConfig.ts` and `INFO_BAR_ITEMS` in `src/lib/dashboardConfig.ts`;
  change both together. Bed reserve and intake phone numbers are in
  `src/lib/bedAvailability.ts`.
- **"My Schedule" is turned off** (`SHOW_MY_SCHEDULE = false`). Client
  self-registration, and a way for staff to assign personal sign-ups, are not
  built; sign-up only accepts staff emails.
- **No uptime monitor.** The keep-alive workflow only prevents the Supabase
  pause; nothing alerts anyone if the site goes down.
- **Current TVs don't power back on by themselves** after an outage; each one
  has to be turned on by hand.
- **Screen IDs can't be renamed**; delete and re-add instead.
- **Check-ins aren't authenticated.** Anyone who knows a screen ID could mark it
  alive. This is accepted: it can only change two timestamps.
- **A page reload during a Supabase outage** shows built-in fallback text
  without custom slides (see [Old content, explained](#old-content-explained)).
- `src/lib/informationContent.ts` is sample and fallback copy. Saved content in
  Supabase takes precedence.
- **The bed panel's size is tied to `BED_PANEL_CLEARANCE`** in
  `src/components/BedAvailabilitySlide.tsx`. Resize the panel and you must
  update that constant, or slides slide under it.
- Some code comments still say "Phase 1/2/3"; trust the current code over them.
