# Ngome Pocket

Kimina's notes on the iPhone (any phone browser): a small web app that reads and writes the private notes repo
`Kimina-Santuri/kimina-notes` straight through GitHub's API. Built 2026-11-29 because Obsidian Git on the phone had
stopped updating ("nothing updates at all"); the user chose this over fixing Obsidian Git or an iCloud bridge.
Part of Ngome (`~/Documents/ngome`, the Mac HQ app and notes hub). Standing rule applies: free hosting, light on
data, simple for a non-technical person.

## How it works

- Static files only (no build step, no libraries): `index.html`, `app.js`, `style.css`, `sw.js` (offline app shell,
  bump `VERSION` when shipping), `manifest.webmanifest`, icons (Ngome's fort, from `ngome icon`).
- **Token:** a fine-grained GitHub token limited to `kimina-notes`, Contents read/write, pasted once on the phone,
  kept in that browser's localStorage only. The app code holds no notes and no keys, so its repo can be public.
- **Reading:** one `branches/main` request per sync; when the head moved, the recursive tree, then only the note
  texts whose blob sha isn't cached, 40 per GraphQL request (fallback: `git/blobs`). Texts are cached in IndexedDB
  by sha. `.`-folders and `Private/` (gitignored anyway) are skipped. Measured on the real repo: first open about
  6 requests for 148 notes; later opens 1 request when nothing changed.
- **Writing:** a queue in localStorage (survives offline and restarts). Each change is re-applied to the newest copy
  of the file (contents API GET, then PUT with its sha; 409/422 → redo up to 3 times):
  `capture` (Inbox: fill the empty `- ` bullet, else after the last item, like Kilele; or the Log section of today's
  journal), `daily` (today's journal from Templates/Daily Template.md with agenda + carried-over to-dos, then listed
  newest-first in Journal/Journal.md), `tick` (finds the same unticked text even if the line moved), `save` (full
  edit; if the note changed elsewhere since it was opened, saved as `Name (phone copy YYYY-MM-DD HHMM).md` + an Inbox
  merge to-do, the same wording as `~/bin/notes-sync`). Commit messages: `Phone YYYY-MM-DD HHMM: …`.
  The Mac picks changes up through notes-sync (Ngome runs it on launch, every 2 min and on quit).
- Rules ported from Ngome's `NotesFeatures.swift`/`Notes.swift` (to-dos incl. Tasks board cards, `@YYYY-MM-DD`
  dues and labels, gigs from `Gigs/YYYY-MM-DD Venue.md` tables, agenda, carry-over). Keep them in step when Ngome's
  change.
- Screens: Today (capture to Inbox/Journal, today's journal, next gig, due & late, In progress cards), Notes (areas,
  full-text search, rendered Markdown with tappable [[links]] and to-do boxes, backlinks, Edit), To-dos (by due,
  board columns), Settings (theme, re-download, forget token). Hash routes (`#note/Name`) so the phone's back works.

## Verified (2026-11-29)

- Node harness (`app.js` in a vm with DOM stubs) on a copy of the notes: today's journal and the Journal.md list are
  **byte-identical** to `tsuzuri today -n` on the same copy (which Ngome matches); 148 notes render; 22 to-dos (same
  as the Mac); Inbox/Log/tick edits as intended.
- Read-only pull from the real repo with the user's gh token: 148 notes, no empty texts, Inbox identical to disk;
  second pull = 1 request. No write was made to the real repo.
- **Not verified:** how it looks in a browser (headless screenshots were blocked by the session's safety checks),
  writes against GitHub (PUT path), offline queue on a phone, Add to Home Screen.
- Published 2026-11-29 at the user's request: public repo `Kimina-Santuri/ngome-pocket`, GitHub Pages from main /,
  https://kimina-santuri.github.io/ngome-pocket/ (all files return 200).

## Known limits

- Images in notes show as an "image" chip (assets are in a private repo; loading them needs the token).
- On `kimina-santuri.github.io`, every Pages site of the org shares one browser origin (so one localStorage). Only
  Kimina's own sites live there; a custom subdomain (e.g. pocket.kimina.co.ke, a DNS change by the user) would
  isolate it.
- The journal's agenda can't see to-dos in `Private/` (never on GitHub); the Mac's can.
