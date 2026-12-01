# Site Sign-In — Subcontractor Safety Log

A standalone PWA for subcontractors to sign in/out of a construction site
and submit hazard assessments, equipment operation certificates, and
incident reports from their own phone — reached via a QR code, with no
account or login required.

This is a **separate project** from Josh's Site Log superintendent tool
(`site-tracker` repo) — different repo, different deployment, no shared
files. It only shares the same Supabase project as its data backend (by
choice, to avoid provisioning a second one), in its own tables.

## What it does
- **Sign in** — a mandatory daily questionnaire (see "Daily sign-in form"
  below) plus a signature, then timestamped. **Sign out** is a single tap.
- **Submit a form**: Hazard Assessment, Equipment Operation Certificate, or
  Incident Report — photographed or scanned from the phone, uploaded
  straight from the browser (`<input capture="environment">` opens the
  camera directly on mobile).
- **Safety Forms** — filled out directly in the app rather than uploaded as
  a photo. Site Safety Orientation is the first; see "Structured safety
  forms" below — more are coming the same way.
- **One-time profile, remembered per phone.** First visit asks for name,
  company, trade, phone; saved to `localStorage` so every later visit on
  that phone skips straight to sign-in. "Not you? Switch profile" clears it
  for a shared device.
- **Admin tab** — a real login (per-person Supabase account) for reviewing
  who's currently on site, the full activity history, and every submitted
  file, with a date-range filter, CSV export, and print view for handing to
  a safety auditor. Lives inside the same app as a second tab, not a
  separate install — see "Admin tab" below for how that stays restricted to
  invited people even though the tab itself is visible to anyone.
- **`qr.html`** — printable QR code page pointing at the sign-in app; post
  it at the site entrance/trailer.

## Architecture
Plain static HTML/CSS/JS, no build step, no framework — same style as the
Site Log app it's a sibling to. Deploy target is GitHub Pages.

One app, one installed icon, one URL — `index.html` has a small bottom tab
bar with **Sign In** (the subcontractor flow) and **Admin**. Both tabs
render into the same page; switching tabs just swaps what's in `#app`, no
navigation/reload. `admin.html` still exists as a redirect stub (in case
anyone bookmarked or installed it from before this changed) that sends
visitors to `index.html` and cleans up the old standalone admin service
worker/cache along the way.

- `index.html` / `style.css` / `manifest.json` / `sw.js` — the app shell (both tabs)
- `admin.html` — legacy redirect to `index.html`, not otherwise used
- `qr.html` — printable QR code
- `js/storage.js` — Supabase config, subcontractor-flow data access (profile, sign in/out, document upload/submit, local status/activity tracking), and admin auth (Supabase Auth session handling)
- `js/modal.js` — modal/toast/confirm helpers, `escapeHtml`, and the "Add to Home Screen" hint
- `js/app.js` — tab-switch wiring + subcontractor app UI (setup, home, sign-in form, submit flow)
- `js/admin-view.js` — Admin tab UI (login, dashboard, date filter, CSV export, print); loaded after `js/app.js` and shares its `app`/`DOC_TYPES` globals rather than redeclaring them

## Data / Storage
Uses the same Supabase project as the Site Log app
(`https://iafzmkwahiusfdxodgdi.supabase.co`), but its own tables:

- `subcontractors` — one row per profile (name, company, trade, phone)
- `site_visits` — sign in/out timestamps
- `safety_documents` — submitted form metadata + uploaded file URL

**Writes are open, reads require login.** INSERT/UPDATE on these tables are
open to anyone with the public anon key — a subcontractor scanning the QR
code has zero setup, so there's nothing to gate sign-in/sign-out/submission
with. SELECT is restricted to the `authenticated` Supabase role — only
someone logged into the Admin tab with a real account can read the data
back. (Because reads are locked down, the subcontractor app itself never
reads these tables — "am I signed in" and "recent activity" are tracked
locally in `localStorage` on the phone instead; see `js/storage.js`.)

### One-time Supabase setup
Run once in the Supabase SQL editor:

```sql
create table if not exists subcontractors (
  id text primary key,
  name text not null,
  company text,
  trade text,
  phone text,
  created_at timestamptz not null default now()
);

create table if not exists site_visits (
  id text primary key,
  subcontractor_id text not null,
  subcontractor_name text,
  subcontractor_company text,
  sign_in_at timestamptz not null,
  sign_out_at timestamptz
);

create table if not exists safety_documents (
  id text primary key,
  subcontractor_id text not null,
  subcontractor_name text,
  subcontractor_company text,
  type text not null, -- 'hazard_assessment' | 'equipment_cert' | 'incident_report'
  file_url text not null,
  notes text,
  uploaded_at timestamptz not null
);

alter table subcontractors enable row level security;
alter table site_visits enable row level security;
alter table safety_documents enable row level security;

-- Anyone (the QR-code subcontractor app, no login) can write.
create policy "public insert subcontractors" on subcontractors for insert with check (true);
create policy "public insert site_visits" on site_visits for insert with check (true);
create policy "public update site_visits" on site_visits for update using (true);
create policy "public insert safety_documents" on safety_documents for insert with check (true);

-- Only a logged-in admin account can read.
create policy "authenticated select subcontractors" on subcontractors for select to authenticated using (true);
create policy "authenticated select site_visits" on site_visits for select to authenticated using (true);
create policy "authenticated select safety_documents" on safety_documents for select to authenticated using (true);
```

Then **Storage → New bucket** named exactly `safety-submissions`, set to
**Public bucket** (same reasoning as the Site Log app's `hazard-photos`
bucket — the anon key is already public by design; this isn't a new
exposure, and it's what lets the Admin tab's "View submitted file" links
work with a plain URL).

**"Public bucket" only affects reading files, not uploading them** —
uploads are still gated by RLS on Storage's own `storage.objects` table,
separately from the `create policy` statements above (those are for the
`subcontractors`/`site_visits`/`safety_documents` tables, not Storage).
Without this, every upload — hazard assessment, equipment cert, incident
report, or signature — fails with "new row violates row-level security
policy." Run this too:

```sql
create policy "public insert safety-submissions"
on storage.objects for insert
to public
with check (bucket_id = 'safety-submissions');

create policy "public select safety-submissions"
on storage.objects for select
to public
using (bucket_id = 'safety-submissions');
```

Until the tables/bucket/storage policies above exist, `index.html` loads
fine but every sign-in/sign-out and form submission fails with a toast —
nothing else breaks.

### Migration: daily sign-in form columns
The sign-in flow now collects a full daily questionnaire + signature (see
below), stored on `site_visits`. Run this once, in addition to the table
above (safe to run even if you already ran the original `create table` —
`add column if not exists` won't touch existing rows):

```sql
alter table site_visits
  add column if not exists crew_count integer,
  add column if not exists crew_names text,
  add column if not exists had_orientation boolean,
  add column if not exists muster_point text,
  add column if not exists fit_for_work boolean,
  add column if not exists signature_type text, -- 'drawn' | 'typed'
  add column if not exists signature_text text,
  add column if not exists signature_file_url text;
```

No new bucket needed — drawn signatures upload into the same
`safety-submissions` bucket, under a `signatures/` folder.

### Migration: multi-site support
Both sign-in and form submissions now require picking a site. Run once:

```sql
alter table site_visits add column if not exists site text;
alter table safety_documents add column if not exists site text;
```

The sites themselves (`SITES` — currently Juniper Townhomes and Aurora
Townhomes) are defined once in `js/app.js` and shared with `js/admin-view.js`
for the Admin tab's filter/CSV, same pattern as `DOC_TYPES`. Add a site by
adding one entry to that array — nothing else needs to change.

**Known limitation carried over unchanged:** the muster-point question in
the sign-in form below (Site Office vs. 81st Street SW) still has a single
hardcoded correct answer regardless of which site was picked. If Juniper
and Aurora actually have different muster points, that question needs to
branch on the selected site — I didn't build that since it wasn't asked
for, but flagging it now before it becomes a real problem.

## Daily sign-in form
Tapping **Sign In** now opens a required questionnaire before the sign-in
is recorded:
- **Which site** — Juniper Townhomes or Aurora Townhomes (radio, required).
  The same picker appears on every form submission (Hazard Assessment,
  Equipment Cert, Incident Report) too, independently — signing into one
  site doesn't imply submissions during that session are for the same one,
  since a crew member could reasonably submit a form for either site while
  signed in. Both block submission entirely if nothing's selected, same as
  every other required field here.
- How many workers are on the crew today (number)
- First and last names of all crew members (free text)
- Whether they've received orientation on this site (Yes/No) — recorded,
  does not block sign-in on its own
- Where the muster point is located — **Site Office** or **81st Street SW**.
  **81st Street SW is the only correct answer.** Choosing Site Office shows
  a red warning and blocks sign-in until corrected — the intent being that
  someone who doesn't know the real muster point needs a site orientation
  from their supervisor before they start work, not just an app screen.
- A fit-for-work / site-rules acknowledgment (Yes/No). **Choosing "No" also
  blocks sign-in**, with a message pointing them to their supervisor —
  this was my judgment call (not explicitly specified), on the reasoning
  that an acknowledgment someone can decline and still sign in isn't really
  an acknowledgment. Easy to change to non-blocking (just recorded) if
  that's not what you want — say the word.
- A signature — draw with a finger/stylus on a canvas, or tap "Type
  instead" for a typed name. Drawn signatures upload as a PNG to Storage;
  typed ones are stored as plain text. Both are shown/exportable from
  the Admin tab.

All of this is stored per sign-in on `site_visits` and surfaced in
the Admin tab's activity feed and CSV export, so a specific day's crew
count, names, orientation/fit-for-work answers, and signature are all part
of the audit record — not just "so-and-so signed in at 7:03am."

Sign-out stays a single tap — no questionnaire, since the crew/orientation
info doesn't change mid-day.

## Structured safety forms (Site Safety Orientation, and more to come)
A second kind of form, distinct from "Submit a form" above: instead of
photographing a paper form, the worker fills it out directly in the app —
same idea as the Daily Sign-In questionnaire, just a longer one. Site Safety
Orientation is the first; Josh plans a Hazard Assessment and a Machine
Pre-Trip Checklist the same way, as an in-app alternative to uploading a
photo of a filled-out paper copy (the photo-upload "Hazard Assessment"
button stays — this is an additional way to submit one, not a replacement).

**Built as data, not one-off code**, specifically so those next two don't
mean starting over: `SAFETY_FORMS` in `js/app.js` is a registry of form
types, each a list of sections/fields (text, yes/no, a single
acknowledgment checkbox, a radio group, or a textarea), rendered and
validated by one generic engine. Adding the next form means adding a new
key to `SAFETY_FORMS` with its own field list — translated from whatever
PDF Josh uploads — not new plumbing. Submissions land in a single
`safety_forms` table (`form_type` + a `answers` jsonb blob holding whatever
fields that type defines), so a new form type needs no schema migration
either.

**Group orientation, one shared set of answers.** Site Safety Orientation
is usually walked through with a whole crew at once, not one worker at a
time — so the safety questions/acknowledgments above are answered **once**
per session, and the sign-off at the bottom is a repeatable list: tap
"+ Add Another Worker" for as many people as were actually present, each
entering their own name and signing. At least one is required; an
untouched blank row (nobody typed a name or signed it) is silently
ignored rather than blocking submission, but a row with only a name or
only a signature is treated as unfinished and blocks with a clear message
naming who. This is schema-level (`signOff: { mode: 'multiple' }` in
`SAFETY_FORMS`) rather than hardcoded to this one form, in case a future
form type also needs several people to sign one shared submission — a
form that only ever needs exactly one signer (`mode: 'single'`) still
works the original way, one name + one signature, no add/remove.

**Two judgment calls worth knowing about, both easy to change:**
- The paper Site Safety Orientation form also has a Site Safety
  Representative sign, normally in person alongside the crew. In the app,
  the rep countersigns **separately**, afterward, from the Admin tab (see
  below) — not in the same session, since the two don't always happen
  together. This needs a real admin login to do (see "Countersigning"
  below), unlike every other write in this app, which is open to the
  public anon key.
- The form has a few questions explicitly marked on the paper version as
  "must be addressed before work starts" if answered "No" (new/young
  worker orientation, hazard awareness, fall protection certification).
  Answering "No" to any of these **blocks submission** with a warning,
  the same way the sign-in form already blocks on a wrong muster point or
  "not fit for work" — matching the paper form's own wording, not an
  invented rule. Ask if you'd rather this just warn instead of block.

**Countersigning**, from the Admin tab: any orientation submission shows a
"Countersign as Site Safety Representative" button until someone does —
name + signature, same component as everywhere else — after which it shows
"Countersigned by X on [date]" instead. This is an authenticated-only write
(a dedicated RLS policy, not the open-to-anon one every subcontractor
write uses), so it genuinely requires a real logged-in admin account, not
just anyone holding the app's public key. Every submission's full answers
are also visible from "View full form" on its Activity row, in case
something needs a closer look.

### Migration: safety_forms table
Already applied directly to the live Supabase project — included here for
reference/reproducibility, matching every other migration in this file:
```sql
create table public.safety_forms (
  id text primary key,
  subcontractor_id text not null,
  subcontractor_name text,
  subcontractor_company text,
  site text,
  form_type text not null,
  answers jsonb not null,
  signature_type text,
  signature_text text,
  signature_file_url text,
  submitted_at timestamptz not null default now(),
  countersigned_by text,
  countersigned_at timestamptz,
  countersign_signature_type text,
  countersign_signature_text text,
  countersign_signature_file_url text
);
alter table public.safety_forms enable row level security;
create policy "public insert safety_forms" on public.safety_forms
  for insert to public with check (true);
create policy "authenticated select safety_forms" on public.safety_forms
  for select to authenticated using (true);
create policy "authenticated countersign safety_forms" on public.safety_forms
  for update to authenticated using (true) with check (true);
```
Also already applied — the column the group sign-off (above) actually
writes to. The original `signature_type`/`signature_text`/`signature_file_url`
columns stay in the table for any future `mode: 'single'` form type, but
Site Safety Orientation no longer populates them:
```sql
alter table public.safety_forms add column if not exists signers jsonb;
```

## Admin accounts (Admin tab) — real per-person logins
The Admin tab requires signing in with a Supabase Auth account. This is a
genuine access-control boundary (unlike a client-side passphrase): the
SELECT policies above only grant read access to the `authenticated` role,
so without a valid login the data cannot be read back at all — not even by
someone with the anon key inspecting network requests.

**Setup (one time, in the Supabase dashboard):**
1. **Authentication → URL Configuration → Site URL** — set this to
   `https://joshperlette9497.github.io/site-signin/` (the real deployed
   URL). **This is required before inviting anyone** — invite and
   password-reset emails link to `{Site URL}/#access_token=...`, so if
   Site URL is still the Supabase default (often a placeholder like
   `http://localhost:3000`), the link in the email goes nowhere and looks
   broken/won't load, even though the invite itself succeeded. While
   you're there, also add that same URL under **Redirect URLs** if it
   isn't already covered.
2. **Authentication → Providers → Email** — confirm Email is enabled
   (on by default).
3. **Authentication → Settings → User Signups → disable "Allow new users to
   sign up."** This is important: if public signup stays on, *anyone* could
   create their own account and read the data, defeating the point of
   locking reads to `authenticated`. Only admin-invited accounts should
   exist.
4. **Authentication → Users → Add user → Invite user** — do this once for
   yourself and once per coworker/boss who needs access. Each person gets
   an email with a link; opening it lands them on this app's **Admin** tab
   with a "Set your password" screen (`js/admin-view.js`:
   `renderSetPasswordForm`, triggered by the `access_token` in the link's
   URL fragment — see `parseAuthCallbackHash()` in `js/storage.js`). After
   they set one, they're signed in immediately, and use that email +
   password to log into the Admin tab going forward.

**Revoking access:** delete the person's user in that same Authentication →
Users screen. Immediate — their session stops being able to read data next
time their token needs refreshing (tokens are short-lived, so this takes
effect quickly even if they don't explicitly log out).

**Using it:** the Admin tab lives inside the same app as the subcontractor
sign-in flow — no separate install. Open the app (or tap its home-screen
icon if installed), tap **Admin** in the bottom tab bar, and log in. Anyone
who opens the app sees that tab, including subcontractors — tapping it just
gets them the same login screen, which they can't get past without an
invited account. That's the actual boundary, not the tab's visibility.

**Forgotten passwords:** in the Supabase dashboard, Authentication → Users
→ find their row → send a password-reset email (or delete + re-invite if
your dashboard version doesn't expose a direct reset button). It opens the
same "Set your password" screen as a first-time invite.

## Reviewing records / audits
The Admin tab, once logged in, shows:
- **On Site Now** — anyone with an open sign-in and no sign-out yet, each
  with its own **Sign Out** button so you can close out a visit yourself if
  someone leaves without tapping "Sign Out" on their own phone (common in
  practice — otherwise they'd stay listed here indefinitely and never
  produce a "Signed out" row below).
- **Filters** — date range, a name/company search box, and checkboxes per
  event type (Sign In, Sign Out, Hazard Assessment, Equipment Cert,
  Incident Report) to narrow the Activity list to whatever you're
  reviewing or exporting.
- **Activity** — every sign-in, sign-out, and form submission matching the
  filters above. Each row has its own "Include in export" checkbox
  (**Select all** / **Select none** shortcuts sit above the list) — the
  filters narrow what's shown, the checkboxes pick exactly which of those
  rows actually go into the export. Attachments render inline rather than
  as a bare link: photos (hazard assessment/equipment cert/incident report
  uploads, drawn signatures) show as a thumbnail; non-image files (e.g. a
  PDF) show as a "View submitted file" link since there's nothing to
  thumbnail.
- **Export CSV** — downloads exactly the filtered + checked rows as a CSV
  (timestamp, name, company, action, crew/orientation/muster/fit-for-work
  detail, signature, notes, and the submitted file's URL) — hand this
  directly to a safety auditor.
- **Print Report** — a clean, printable version of the same filtered +
  checked rows, with attachment thumbnails visible on the page itself
  (browser print → save as PDF works too, so the PDF is a self-contained
  record with the photos actually in it, not just links to them).

## Real-time activity email
Every sign-in, sign-out, and form submission emails you the instant it's
saved — not on a delay, and not batched. This replaced an earlier once-a-day
digest: the digest ran on a fixed schedule (evening, UTC), so anything from
"this morning" wouldn't show up until that evening's run, which read as
"nothing arrived" even though nothing was actually broken. Real-time avoids
that entirely.

**How it works:** subcontractors write straight to Supabase from their
phone — there's no server in that path to trigger an email from on the app
side. So the trigger lives in Postgres itself: `supabase/realtime-email-trigger.sql`
adds a database trigger on `site_visits` and `safety_documents` that fires
on every insert/update and calls [Resend](https://resend.com) directly via
Supabase's `pg_net` extension, the instant the row is committed. Resend
(rather than your own Gmail/Outlook) is used for the same reason as before:
sending *as* your real account needs OAuth consent that corporate IT often
locks down, but nothing is required to *receive* email from a transactional
sender — so this needs zero admin approval.

The whole notification path is wrapped in its own error handler — if
Resend is down, the key is wrong, or anything else goes wrong in there, the
sign-in or submission that triggered it has already been saved and is
completely unaffected. A failed notification just logs a Postgres warning
(Supabase dashboard → Logs → Postgres Logs) rather than doing anything to
the app.

**One-time setup:**
1. Sign up free at [resend.com](https://resend.com) (personal account, no
   credit card, no org approval needed) and create an API key
   (Dashboard → API Keys) — reuse the one from the old digest setup if you
   still have it.
2. Open `supabase/realtime-email-trigger.sql` in this repo, fill in the
   three placeholders near the top (`YOUR_RESEND_API_KEY`,
   `YOUR_DESTINATION_EMAIL`, and optionally `YOUR_FROM_EMAIL`/
   `onboarding@resend.dev`), then paste the **whole file** into the
   Supabase dashboard's **SQL Editor → New query** and run it. Safe to
   re-run any time (e.g. to rotate the key or change the destination
   address) — every statement is written to be idempotent.
3. That's it — the next sign-in, sign-out, or submission emails you within
   seconds.

To change the destination address or rotate the Resend key later, edit the
three `YOUR_...` placeholders in step 2 of the SQL file (the `do $$ ... $$;`
block) and re-run just that block, or the whole file — it's harmless
either way.

**Old daily digest:** `scripts/daily-digest.js` / `.github/workflows/daily-digest.yml`
are kept around, but the schedule is disabled — real-time replaced it. The
workflow still has a manual **Run workflow** button (Actions tab) if you
ever want an on-demand same-day rollup instead of scrolling through
individual emails.

## OHS records sync (dedicated server)
`scripts/ohs-sync.js` runs on your own dedicated server (not GitHub Actions,
not a browser) on a schedule, and writes one PDF per submission from the
multi-site system into a local folder, organized so a specific record can be
pulled up fast during an OHS visit:

```
<baseFolder>/<Site>/<Form>/<Trade Company>/<Worker Name>/<date_time_id>.pdf
```

It uses the Supabase `service_role` key (bypasses RLS — safe here because it
only ever runs on that one trusted machine) to read every site's submissions,
and the already-proven authenticated storage endpoint to pull signature/photo
images into each PDF.

**One-time setup, on the server:**
1. Install [Node.js](https://nodejs.org) (LTS) if it isn't already there.
2. Copy this repo onto the server (or `git clone` it), then from the repo
   folder run `npm install` — this fetches `pdfkit`, the only dependency.
3. Copy `scripts/ohs-sync.config.example.json` to
   `scripts/ohs-sync.config.json` and fill in:
   - `serviceRoleKey` — Supabase dashboard → Project Settings → API →
     `service_role` secret. **Keep this file off the repo** (it's already
     gitignored) — anyone with this key can read everything in the
     database, bypassing every permission check.
   - `baseFolder` — the full local path to your OHS records folder (e.g.
     `"C:\\OHS Records"`).
4. **Windows Task Scheduler** → Create Task → Trigger: every 15 minutes →
   Action: Program `node`, Arguments
   `C:\path\to\site-signin\scripts\ohs-sync.js`, Start in
   `C:\path\to\site-signin`.
5. Run it once by hand first (`npm run ohs-sync` from that folder) to
   confirm it writes files before relying on the schedule.

Safe to re-run any time: a submission's filename is derived from its own
database id, so running it again overwrites the same file rather than
creating duplicates, and `scripts/ohs-sync-state.json` (auto-created,
gitignored) tracks the last synced timestamp so each run only processes
what's new since the last one. The first run looks back 60 days by default
(`firstRunLookbackDays` in the config) rather than regenerating all of
history at once.

## Regenerating the QR code
`qr.html` has the QR SVG hardcoded, generated once with the `qrcode` npm
package pointed at `https://joshperlette9497.github.io/site-signin/`. If
that URL ever changes:
```
npx qrcode -o out.svg 'https://<new-url>/'
```
then replace the `<svg>...</svg>` markup in `qr.html` with the new file's
contents.

## Deployment
- **GitHub**: public repo `JoshPerlette9497/site-signin` (public so GitHub
  Pages can serve it for free — Pages on private repos needs a paid plan).
  Being public is fine: the source being visible doesn't expose any data —
  writes need nothing secret, and reads need a real login the repo doesn't
  contain.
- **GitHub Pages**: enable under Settings → Pages → Deploy from a branch →
  `main` / root. No build step.
- Once live, the app is at `https://joshperlette9497.github.io/site-signin/`
  — the Admin tab is inside it, and the printable QR is at
  `https://joshperlette9497.github.io/site-signin/qr.html`.
