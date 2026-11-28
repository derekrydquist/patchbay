---
name: activity-feed
description: Architecture of PatchBay's cross-song and per-song activity feed — the two-tier event sourcing model, ActivityEvent shape, deep-link routing (activityUrl), and the "Promote to Song" Ideas-to-Song flow. Use when adding a new activity event type, debugging feed entries, or working on Dashboard/Promote to Song.
---

## Activity feed — ✅ Built

The activity feed aggregates recent events across the app into a unified timeline. It lives in `server/storage.ts` as `getActivity(songId?: string)` and is exposed via two routes.

**`ActivityEvent` interface (in `storage.ts`):**
```ts
export interface ActivityEvent {
  // Tier 1 (synthesized at read time):
  type: 'file-added' | 'marked-final' | 'clip-comment' | 'task-comment' | 'status-change'
      | 'review-shared' | 'clip-unmarked-final' | 'clip-replaced' | 'clip-added-to-timeline'
      | 'clip-removed-from-timeline' | 'section-added' | 'section-deleted'
      | 'track-added' | 'track-deleted' | 'review-comment' | 'review-reply'
      | 'song-created' | 'idea-created'
      // Tier 2 (written verbatim via logActivity()) — kept in sync with the
      // "Tier 2 event types — full reference" table in .claude/skills/activity-feed/SKILL.md;
      // last audited 2026-08-12:
      | 'song-deleted' | 'idea-deleted' | 'track-restored' | 'volume-changed' | 'pan-changed'
      | 'section-restored' | 'section-hidden' | 'timeline-reordered' | 'section-length-changed' | 'clip-trim-adjusted'
      | 'tempo-changed' | 'time-signature-changed'
      | 'clip-trim-applied-to-instances' | 'timeline-cleared' | 'idea-hidden'
      | 'idea-restored' | 'clip-metadata-edited' | 'clip-removed' | 'file-uploaded'
      | 'clip-comment-added' | 'clip-comment-reply' | 'clip-comment-edited'
      | 'clip-comment-deleted' | 'task-status-change' | 'task-comment-added'
      | 'task-comment-reply' | 'task-comment-edited' | 'task-comment-deleted'
      | 'review-comment-edited' | 'review-comment-deleted' | 'review-comment-resolved'
      | 'review-comment-unresolved' | 'song-added-to-album' | 'song-removed-from-album'
      | 'lyrics-edited' | 'lyrics-comment-added' | 'lyrics-comment-reply'
      | 'lyrics-comment-edited' | 'lyrics-comment-deleted' | 'lyrics-comment-resolved'
      | 'lyrics-comment-unresolved' | 'loose-file-comment-added' | 'loose-file-comment-reply'
      | 'loose-file-comment-edited' | 'loose-file-comment-deleted' | 'clip-moved-to-idea'
      | 'clip-made-loose' | 'clip-deleted' | 'clip-final-set' | 'clip-final-cleared'
      | 'clip-moved-to-section' | 'clip-moved-to-loose'
      // Sort-only: a task outcome whose cause already has its own feed row.
      | 'task-auto-completed' | 'task-auto-reverted';
  description: string;
  timestamp: number; // ms since epoch
  songId: string;
  songName: string;
  instrument?: string;
  sectionName?: string;
  taskId?: string;
  // comment source routing — present on clip-comment and task-comment events
  source?: 'clip' | 'task';
  clipId?: string;
  // review deep-link routing — present on review-shared, review-comment, review-reply events
  reviewId?: string;
  commentId?: string;
  // the song no longer exists — the feed renders the row as plain text with no link
  songDeleted?: boolean;
}
```

**Two-tier event sourcing:**

Events come from two sources that `getActivity()` merges and sorts by timestamp:

**Tier 1 — existing tables (text-parsed at read time):**
1. **`file-added`** — one event per `clips` row (joined through `ideas → instrument_tracks → songs`, plus `songs.type`). Description: `"{uploadedBy} added {clipName} to {trackName} — {sectionName}"` — actor resolved from `clip.metadata.uploadedBy`, falling back to `'Someone'`. Timestamp: `clip.createdAt`. **Idea-type songs branch to `"{uploadedBy} added {clipName} to {songName}"`** (the Idea's real display name, no track/section) — every idea-type song resolves to the same single hidden default track/section (both literally named "Files" — see `ensureIdeaDefaultFolder`), so the plain format rendered as the meaningless "...to Files — Files". Real songs are unchanged.
2. **`marked-final`** — from `task_comments` rows where `text.startsWith('Clip marked as final:')`. Clip name extracted from the text. Timestamp is the moment the user marked it final. Includes `taskId`.
3. **`clip-comment`** — from `clip_comments` where `isNull(parentId)` (top-level only — replies are excluded to avoid duplicate events). Joined through `clips → ideas → instrument_tracks → songs`. `author = 'Unknown'` renders as `"You"`. Description: `"You commented on {trackName} · {sectionName}"`. Includes `source: 'clip'` and `clipId`.
4. **`task-comment` / `status-change`** — from `task_comments` where `isNull(parentId)` (top-level only). Joined through `production_tasks → songs`. Routed by text pattern — see routing rules below.
5. **`review-shared`** — one event per `song_reviews` row. Description: `"{createdBy} exported {name} to Review"`. Song-level only (no `instrument` or `sectionName`).

**Tier 2 — `activity_log` table (type + description stored verbatim at write time):**

All tier-2 events resolve the actor from `req.session.userId → storage.getUser()?.username`, falling back to `'Someone'` if the session can't be resolved. The pattern appears at the top of each route handler as a const before the `logActivity` call.

**Loose-file events (`loose-file-uploaded` / `loose-file-organized` / `loose-file-placed`, logged from `server/routes.ts`)** are not yet fully catalogued in the reference table below — noted here as a known gap. The one detail worth knowing: `loose-file-organized` (from `POST /api/loose-files/:id/organize`) fetches the destination song and branches the same way `file-added` does above — idea-type songs get `"{actor} organized {clipName} into {ideaName}"` instead of the redundant `"...into Files → Files"`; real songs keep the full `"into {trackName} → {sectionName}"` form. `loose-file-uploaded` (song-scoped upload landing unorganized) reads `"{actor} added {looseFileName}"` — no destination, since nothing has been organized yet. `loose-file-placed` (place-on-timeline) is untouched by this branching — idea-type songs have no Timeline surface, so it can never hit the redundant case.

**Read-path filtering (added 2026-08-12):** `activity_log` had never had type-based filtering — every write, including types intended as "sort-only" (meant only to feed `getSongsWithLastActive`'s ranking, never to render), rendered as a visible Activity Feed row. This is now corrected inside `getActivity()` (`server/storage.ts`): a `notInArray(activityLog.type, [...])` condition excludes sort-only types from the `events[]` array returned to the client. The filter is read-path only — `logActivity()` still writes every type unconditionally, and `getSongsWithLastActive` (a separate function, separate query, no `type` condition) is untouched and still sees the full unfiltered table. Sort-only events continue to influence the Dashboard "Your Songs" ranking; they just never appear as feed rows. This also means the "Feed-visible?" column below is no longer just documentation intent — it is enforced in code for the first time. Two classifications changed as a result of actually auditing this (see the numbered lists below for detail): `idea-hidden` (item 15) turned out to be sort-only despite living in the old "Structural events" grouping (made feed-visible again in Oct 2026: a hide now deletes timeline copies and disables Production cells), and the old single `clip-trimmed` type was split into `clip-trim-adjusted` (sort-only) and `clip-trim-applied-to-instances` (feed-visible) — they were previously indistinguishable in the log.

**One row per user action (Oct 2026):**
- Rows a single action also produces are logged but sort-only, or hidden in `getActivity`. They still count for the Your Songs sort, which reads every row regardless of type.
- **Clip-built `file-added` row:** hidden for organized and placed clips. New rows link through `activity_log.clip_id`; older ones match strictly on song, track, section, the clip's name in the text, and a 2-second window.
- **Task comments:** due-date and assignee comments are reworded as actions ("set the due date for T · S to X", "assigned T · S to X"). Automatic comments ("All clips marked final", "Clip state changed", "Clips unmarked as final") are skipped.
- **Greeting "new files":** `GET /api/new-files-count` returns the band's active clips created in the last 48h. Removed or deleted clips don't count; a loose file counts only once organized.

### Tier 2 event types — full reference

| Type | Feed-visible? | Notes |
|---|---|---|
| `marked-final` | Yes | |
| `clip-unmarked-final` | Yes | |
| `song-created` | Yes | |
| `idea-created` | Yes | |
| `clip-moved-to-idea` | Yes | Ideas shelf drag of an organized file to another Idea; logged once, against the destination song. |
| `clip-made-loose` | Yes | Ideas shelf drag of an organized file onto Column 1's open space (back to a band-wide loose file); logged once, against the source song. |
| `clip-deleted` | Yes | Ideas shelf Delete of an organized file; logged once, against the Idea. |
| `clip-moved-to-section` | Yes | Real-song version moved to another section (Move A); logged once, `clipId` set, session author. |
| `clip-moved-to-loose` | Yes | Real-song version moved back to a loose file (Moves B/C/D, "Remove from Section"); logged once, `clipId` set (the loose file reuses the clip id), session author. |
| `song-deleted` / `idea-deleted` | Yes | Logged inside `deleteSong`'s transaction with the band id. Rendered with no link (`songDeleted`). |
| `track-added` | Yes | |
| `track-deleted` | Yes | |
| `track-restored` | Yes | |
| `volume-changed` | No — sort-only | Debounced 500ms on the volume slider. Split from `pan-changed` this session — the route previously conflated both under this single type. |
| `pan-changed` | No — sort-only | Discrete on L/C/R button click. New type, split out from `volume-changed`. |
| `section-added` | Yes | Two independent call sites (song section add; per-track idea/section bootstrap) both dedup via a 5-second lookback window against `activity_log` so simultaneous per-track calls collapse to one row. |
| `section-deleted` | Yes | |
| `section-restored` | Yes | Only Production uses it now (`useRestoreSectionSongWide`); MediaBucket and the Library switched to the per-idea route (`idea-restored`). New rows read "restored section X on all tracks". |
| `section-hidden` | Yes | Production Tracker's song-wide Remove Section via `POST /api/songs/:songId/sections/hide`; one row per action (it used to be one `idea-hidden` row per track). Not `section-deleted`, which is the permanent hard delete. |
| `clip-added-to-timeline` | Yes | Reads "placed X on the timeline in T — S" (older rows reworded in `getActivity`). |
| `clip-removed-from-timeline` | Yes | Reads "removed X from the timeline in T — S" (older rows reworded). |
| `clip-final-set` / `clip-final-cleared` | Yes | "X marked/unmarked {clip} as Final", from `PATCH /api/clips` and `PATCH /api/timeline-clips` when the value changes (not Replace). |
| `task-auto-completed` / `task-auto-reverted` | No — sort-only | Task outcome whose cause has its own row: a clip-level Final change, Remove, or a restore (`applyTaskAfterRestore`). |
| `clip-replaced` | Yes | |
| `timeline-reordered` | No — sort-only | A clip drag's batch save (`PUT /api/songs/:songId/timeline-clips/offsets`) logs one row per request; a single `PATCH /api/timeline-clips/:id` with `sectionOffset` logs one too, deduped via a 5-second lookback scoped to `songId + type + instrument + sectionName`; a section header reorder logs one. |
| `section-length-changed` | No — sort-only | `PUT /api/songs/:songId/sections/base-length` (the section-end handle). Arrangement only; bumps the song in Your Songs. |
| `tempo-changed` / `time-signature-changed` | No — sort-only | `PATCH /api/songs/:id`, only when the value actually changes. The timeline poll reads the latest row's author for the bandmate toast ("Jordan changed the tempo to 90 BPM"). Bumps the song in Your Songs. |
| `clip-removed-from-timeline` | Yes | |
| `clip-trim-adjusted` | No — sort-only | Single-clip drag trim. Split from the old shared `clip-trimmed` type this session. |
| `clip-trim-applied-to-instances` | Yes | Explicit bulk "Apply Trim to All Instances" action. Split from `clip-trimmed`; distinct from the drag-trim case above — was previously indistinguishable in the log. |
| `timeline-cleared` | Yes | |
| `idea-hidden` | Yes | Per-track Remove Section (MediaBucket, Library). Reads "removed section X from Track"; rows before Oct 2026 read "hid section X from Track". |
| `idea-restored` | Yes | MediaBucket / Library per-track restore (`POST /api/ideas/:ideaId/restore`); unused before Oct 2026. |
| `clip-metadata-edited` | No — sort-only | Fires once per blur-to-save field edit in `ClipInfoWindow` — too granular for the feed. |
| `clip-removed` | Yes | Bucket soft-delete. |
| `file-uploaded` | No — sort-only | Repeated the clip-built `file-added` row. |
| `clip-comment-added` / `clip-comment-reply` | No — sort-only (both) | Top-level comments show through the row built from `clip_comments` (names track · section), so this generic row was a duplicate (Oct 2026). |
| `clip-comment-edited` / `clip-comment-deleted` | No — sort-only | Editing/deleting comment text isn't meaningful production activity. |
| `loose-file-comment-added` / `-reply` / `-edited` / `-deleted` | Added: Yes / others: No — sort-only | Notes on a loose file; logged only when the file has a `songId` (band-wide files log nothing). Same rationale as clip comments. Tier-1 `clip-comment` synthesis skips `clip_comments` rows with `carried_from_comment_id` set (notes moved in on organize or copied via copy-from). |
| `task-status-change` | Yes | |
| `task-comment-added` / `task-comment-reply` | No — sort-only (both; the row built from `task_comments` shows instead) | Same rationale as clip comments. |
| `task-comment-edited` / `task-comment-deleted` | No — sort-only | Same rationale as clip comments. |
| `review-shared` | Yes | |
| `review-comment` / `review-reply` | Yes | Review comments are the one comment surface where all five actions (add/reply/edit/delete/resolve) were already correctly wired for live feed updates before this session — reference pattern. |
| `review-comment-edited` / `review-comment-deleted` | No — sort-only | Consistent with clip/task comment treatment, despite review comments' add/reply being feed-visible. |
| `review-comment-resolved` / `review-comment-unresolved` | Yes | |
| `album-created` / `album-renamed` / `album-deleted` | Not implemented | No `songId` to attach to under the current `activity_log` schema (`songId` is NOT NULL). Deferred — would require a nullable `songId` (or new `albumId` column), a LEFT JOIN change in `getActivity()`, and client `ActivityEvent`/`activityUrl()` changes to route song-less events. Scoped as a future schema decision, not implemented this session. |
| `song-added-to-album` | Yes | Dedup note: the album song picker POSTs this route sequentially per selected song. No `albumId` column exists on `activity_log` to scope a tight dedup key, so this dedups on `bandId + type` within a 5-second window — looser than other dedup keys in this doc. Tradeoff: two different users adding songs to two different albums within the same 5 seconds would also collapse to one logged row. Underlying album membership writes are unaffected either way — this only suppresses a duplicate log row. |
| `song-removed-from-album` | Yes | |
| `album-song-reordered` | No — sort-only, and not currently implemented | The Move Up/Down route (`PATCH /api/albums/:id/songs/:songId/move`) has no `logActivity()` call today. Listed here so if that logging is ever added, it's pre-classified as sort-only, consistent with `timeline-reordered`. |

**Known dedup tradeoffs:** Three event types use a 5-second lookback window to collapse a burst of near-identical server calls (from one client gesture) into a single logged row: `section-added`, `timeline-reordered`, `song-added-to-album`. In all three cases, the dedup key is a proxy for "same user gesture," not a guarantee — two independent actions from different users landing in the same narrow window and matching the same key will also collapse to one row. This is treated as an acceptable tradeoff: the underlying mutation always succeeds regardless of what gets logged; only the activity-feed/sort-input row can be silently suppressed in the rare collision case.

The numbered lists below retain per-event route and description detail not repeated in the table above; where the two disagree on feed-visibility, the table above is authoritative (it reflects the enforced filter, not just original intent).

**Structural events (feed-visible and user-visible):**

6. **`clip-added-to-timeline`** — logged from `POST /api/tracks/:trackId/clips`. Description: `"{user} added {clipName} to {trackName} — {sectionName}"`.
7. **`clip-removed-from-timeline`** — logged from `DELETE /api/timeline-clips/:id`. Description: `"{user} removed {clipName} from {trackName} — {sectionName}"`.
8. **`clip-replaced`** — logged from `PATCH /api/timeline-clips/:id` when name+src both change. Description: `"{user} replaced {oldName} with {newName} in {trackName} — {sectionName}"`.
9. **`clip-unmarked-final`** — logged from `PATCH /api/timeline-clips/:id` and `PATCH /api/clips/:clipId` on `isFinal=false`. Description: `"{user} unmarked {clipName} as final"`.
10. **`marked-final`** — logged from the complete-status guard in `PATCH /api/production-tasks/:id`. Description: `"Clip marked as final: \"{clipName}\""`. Note: tier-1 synthesis of `marked-final` from `task_comments` rows is now suppressed (those rows still exist for audit; the tier-2 event covers the same action).
11. **`task-status-change`** — logged from `PATCH /api/production-tasks/:id` when `status` changes. Description: `"{user} changed {instrument} · {sectionName} to {label}"`. Tier-1 synthesis of `status-change` from `task_comments` rows is suppressed to avoid duplication.
12. **`section-added`** — logged from `POST /api/tracks/:trackId/ideas` with 5-second dedup. Description: `"{user} added section {sectionName}"`. **Skipped entirely when the parent song has `type='idea'`** — sub-bucket creation for idea Parts is an invisible implementation detail. The type check fetches the song via `storage.getSongById(ideaTrack.songId)` after the dedup check.
13. **`section-deleted`** — logged from `DELETE /api/songs/:songId/sections/:sectionName`. Description: `"{user} deleted section {sectionName}"`.
14. **`section-restored`** — logged from `POST /api/songs/:songId/sections/restore`. Description: `"{user} restored section {sectionName} on all tracks"`.
15. **`idea-hidden`** — logged from `PATCH /api/ideas/:ideaId` (active=false). Description: `"{user} removed section {sectionName} from {trackName}"` (this list used to say "on {trackName}"; stored rows always said "from").
16. **`idea-restored`** — logged from `POST /api/ideas/:ideaId/restore`. Description: `"{user} restored section {sectionName} on {trackName}"`.
17. **`track-added`** — logged from `POST /api/songs/:songId/tracks`. Description branches on parent song type: `"{user} added a part — {trackName}"` when `song.type === 'idea'`; `"{user} added an instrument — {trackName}"` when `song.type === 'song'`. Song is fetched via `storage.getSongById(req.params.songId)` after track creation.
18. **`track-deleted`** — logged from `DELETE /api/tracks/:trackId`. Description: `"{user} deleted an instrument — {trackName}"`.
19. **`track-restored`** — logged from `POST /api/tracks/:trackId/restore`. Description: `"{user} restored instrument — {trackName}"`.
20. **`song-deleted`** / **`idea-deleted`** — written by `storage.deleteSong` inside the delete transaction. Description: `"{user} deleted the song {name}"` / `"{user} deleted the Idea {name}"`. Older rows read `"{user} deleted song — {name}"` and have a NULL `band_id`, so they stay hidden.
21. **`review-shared`** — logged from `POST /api/songs/:songId/reviews`. Description: `"{user} shared {name} to Review"`. (Also synthesized tier-1 from `song_reviews` rows — both coexist.)
22. **`review-comment`** — logged from `POST /api/reviews/:reviewId/comments` (top-level). Description: `"{author} commented on {reviewName}"`.
23. **`review-reply`** — logged from `POST /api/reviews/:reviewId/comments` (reply). Description: `"{author} replied to {parentAuthor}'s comment on {reviewName}"`.
24. **`song-created`** — logged from `POST /api/songs` when `type !== 'idea'`. Description: `"{user} created a new song — {name}"`.
25. **`idea-created`** — logged from `POST /api/songs` when `type === 'idea'`. Description: `"{user} created a new idea — {name}"`.

**Events 26–43 below (mixed feed-visibility — see "Tier 2 event types — full reference" above for the authoritative Yes/No per type):**

This grouping predates the read-path filter and originally assumed every item here was sort-only "not yet evaluated for feed display." That assumption turned out to be wrong for several of them once actually audited (2026-08-12) — `file-uploaded`, `clip-removed`, `clip-comment-added`, `task-comment-added`, `review-comment-resolved`/`unresolved`, `clip-trim-applied-to-instances`, `timeline-cleared`, `song-added-to-album`, and `song-removed-from-album` are all feed-visible today. The reference table above is the source of truth for visibility; this list keeps the per-route implementation detail.

26. **`file-uploaded`** — logged from `POST /api/ideas/:ideaId/clips`. Bumps the song in the sort even though `file-added` is already synthesized tier-1 from the `clips` table.
27. **`clip-removed`** — logged from `PATCH /api/clips/:clipId { active: false }` (bucket clip soft-delete).
28. **`clip-metadata-edited`** — logged from `PATCH /api/clips/:clipId` when only metadata changes.
29. **`clip-comment-added`** / **`clip-comment-reply`** — logged from `POST /api/clips/:clipId/comments`.
30. **`clip-comment-edited`** / **`clip-comment-deleted`** — logged from `PATCH`/`DELETE /api/clip-comments/:id`.
31. **`task-comment-added`** / **`task-comment-reply`** — logged from `POST /api/production-tasks/:id/comments`.
32. **`task-comment-edited`** / **`task-comment-deleted`** — logged from `PATCH`/`DELETE /api/task-comments/:id`.
33. **`review-comment-edited`** — logged from `PATCH /api/review-comments/:id` when `text` changes.
34. **`review-comment-resolved`** / **`review-comment-unresolved`** — logged from `PATCH /api/review-comments/:id` when `resolved` changes.
35. **`review-comment-deleted`** — logged from `DELETE /api/review-comments/:id`.
36. **`volume-changed`** — logged from `PATCH /api/tracks/:trackId` when `volume` changes, debounced 500ms on slider drag. **Split from `pan-changed` (item 36b) on 2026-08-12** — the route previously wrote `volume-changed` for both volume and pan updates.
36b. **`pan-changed`** — logged from the same `PATCH /api/tracks/:trackId` route when `pan` changes (L/C/R button click, discrete). New type as of 2026-08-12; previously indistinguishable from `volume-changed` in the log.
37. **`clip-trim-adjusted`** — logged from `PATCH /api/timeline-clips/:id/trim` (single-clip drag trim). **Split from the old shared `clip-trimmed` type on 2026-08-12** into this (sort-only) and item 37b (feed-visible) — they were previously the same type and indistinguishable in the log.
37b. **`clip-trim-applied-to-instances`** — logged from `POST /api/timeline-clips/apply-trim-to-instances`, covering both the "Apply Trim to All Instances" and "Reset Trim on All Instances" actions. Feed-visible — an explicit bulk action, unlike the single-clip drag trim above.
38. **`timeline-reordered`** — logged once per request by `PUT /api/songs/:songId/timeline-clips/offsets` (a clip drag and the clips it pushes), by `PUT /api/songs/:songId/sections/order`, and by `PATCH /api/timeline-clips/:id` when `sectionOffset` is sent (that one deduped via a 5-second lookback scoped to `songId + type + instrument + sectionName`; see "Known dedup tradeoffs" above).
38b. **`section-length-changed`** — logged from `PUT /api/songs/:songId/sections/base-length`. Sort-only.
38c. **`tempo-changed`** / **`time-signature-changed`** — logged from `PATCH /api/songs/:id` when `bpm` / `timeSignature` actually changes (a resend of the same value logs nothing; a request changing both logs both), author from the session. Sort-only. `latestTempoAuthors` (`storage.ts`) reads the latest of each for `GET /api/songs/:id/timeline`'s `bpmChangedBy` / `timeSignatureChangedBy`.
39. **`timeline-cleared`** — logged from `DELETE /api/songs/:songId/timeline-clips/non-final`.
40. **`song-added-to-album`** — logged from `POST /api/albums/:id/songs`. Deduped on `bandId + type` within a 5-second window (looser than other dedup keys here — `activity_log` has no `albumId` column to scope tighter) so the album song picker's sequential per-song POSTs collapse to one row.
41. **`song-removed-from-album`** — logged from `DELETE /api/albums/:id/songs/:songId`. No dedup (not a batch-prone action).
42. **`album-song-reordered`** — not currently implemented. `PATCH /api/albums/:id/songs/:songId/move` (Move Up/Down) has no `logActivity()` call today. Pre-classified sort-only for whenever that logging is added, consistent with `timeline-reordered`.
43. **`clip-moved-to-idea`** — logged from `POST /api/clips/:clipId/move-to-idea`, once, against the destination. Description: `"{user} moved {clipName} from {sourceIdea} to {destIdea}"`.
44. **`clip-made-loose`** — logged from `POST /api/clips/:clipId/make-loose`, once, against the source Idea (the file has no song afterward, and `activity_log.songId` is `NOT NULL`). Description: `"{user} moved {clipName} out of {sourceIdea}"`.
45. **`clip-deleted`** — logged from `POST /api/clips/:clipId/delete`, once, against the Idea. Description: `"{user} deleted {clipName} from {idea}"` (never "Files"). The clip's built `file-added` and comment rows vanish with it; older text-only rows stay as history.
46. **`clip-moved-to-section`** — logged from `POST /api/clips/:clipId/move-to-section`, once. Description: `"{user} moved {oldName} to {track} → {section} as {newName}"` (" as …" dropped when the name didn't change). `instrument`/`sectionName` are the destination.
47. **`clip-moved-to-loose`** — logged from `POST /api/clips/:clipId/move-to-loose`, once. Description: `"{user} moved {oldName} out of {track} → {section}"`, plus `" to {track}"` for a track shelf (C/D) and `" as {newName}"` when the loose file's name differs. `instrument` is the destination track for C/D, unset for B; no `sectionName`.
48. **`section-hidden`** — logged from `POST /api/songs/:songId/sections/hide`. Description: `"{user} removed section {sectionName} from all tracks"`.

**Album lifecycle events not implemented:** `album-created` / `album-renamed` / `album-deleted` have no logging path — `activity_log.songId` is `NOT NULL`, and albums have no song to attach an event to. Implementing these would need a nullable `songId` (or a new `albumId` column), a `LEFT JOIN` change in `getActivity()`, and client `ActivityEvent`/`activityUrl()` changes to route song-less events. Scoped as a future schema decision.

**`task-comment` routing (tier 1, event type 4):**
   - `text.startsWith('Status changed to ')` → **skipped** (now covered by tier-2 `task-status-change` events written at mutation time; suppressed to avoid duplication).
   - `text.startsWith('Clip marked as final:')` → **skipped** (now covered by tier-2 `marked-final` events written at mutation time via the complete-status guard; suppressed to avoid duplication).
   - `text.startsWith('Clip unmarked as final')` → `clip-unmarked-final` — actor from `row.author`, falling back to `'Someone'`.
   - `author === 'System'` or `'Unknown'` (any other text, e.g. assignee/due-date changes) → silently skipped; audit trail only.
   - All other comments → `task-comment`: `"You commented on {instrument} · {sectionName} task"`. Includes `source: 'task'` and `taskId`.

**Implementation note — status-change author:** Status-change comments in `task_comments` are written by `PATCH /api/production-tasks/:id` with `author` set to the session user (resolved via `req.session.userId → storage.getUser()`), falling back to the `commentAuthor` from the request body, then `'Unknown'`. This stores the actual actor (not the assignee) so the activity feed can attribute the action correctly. Assignee/due-date system comments still use the same `author` resolution. Mark-final comments (e.g. `"Clip marked as final: ..."`) use `commentAuthor || 'Unknown'` from the request body — the client always sends `user.username` here.

**Deleted songs:** `activity_log` is LEFT JOINed to `songs` and scoped by its own `band_id`, so a deleted song's rows still show, flagged `songDeleted` (plain text, no link on Home). Name: deletion row text, then creation row, then "Deleted song".

**JS-level merge, no SQL UNION:** Each event type is fetched with a separate Drizzle query (or read from `activity_log`) and merged into a single `events[]` array in JavaScript, then sorted by `timestamp` descending. No SQL UNION needed.

**Frontend queries:**
```ts
// Dashboard — cross-song
useQuery({ queryKey: ['activity'], queryFn: () => fetch('/api/activity').then(r => r.json()), refetchInterval: 10000 })

// SongHome — per-song
useQuery({ queryKey: ['activity', songId], queryFn: () => fetch(`/api/songs/${songId}/activity`).then(r => r.json()), refetchInterval: 10000 })
```

**TanStack Query invalidation:** `queryClient.invalidateQueries({ queryKey: ['activity'] })` uses prefix matching — it invalidates both `['activity']` (Dashboard) and `['activity', songId]` (SongHome) simultaneously. Every mutation that triggers a feed-visible activity event should call this in its `onSuccess` (or `.then()` for fire-and-forget fetches) — note that even a mutation missing this call isn't permanently stale: both surfaces also poll on `refetchInterval: 10000`, so a missing invalidation shows up as up to a 10-second display delay, not a dead feed.

An audit on 2026-08-12 found 10 mutation call sites missing this invalidation and fixed them: `Dashboard.tsx` `createSong` (song-created) and `deleteSong` (song-deleted); `Dashboard.tsx` `addSongToAlbumMutation` and `removeSongFromAlbumMutation` (song-added-to-album / song-removed-from-album); `Track.tsx` `patchPan` (pan-changed); `Timeline.tsx` `handleUpdateVolume` (volume-changed) plus all 5 of its start-shift PATCH call sites that produce `timeline-reordered`; `Clip.tsx` `patchTrim` and `performApplyTrimToInstances` (plus its Reset-to-instances sibling) for `clip-trim-adjusted`/`clip-trim-applied-to-instances`; and Production Tracker's `restoreSectionMutation` (`section-restored`) — a second, independent client mutation hitting the same restore route as MediaBucket's already-correct `useRestoreSectionSongWide`. Mutations confirmed correctly wired (including pre-existing ones): idea created (modal), file upload, clip added to timeline, clip removed from timeline, clip marked/unmarked final (both bucket and timeline), clip replaced, section added, section deleted, track (instrument/part) added/deleted/restored, review shared, and all five review-comment actions (add/reply/edit/delete/resolve) — the last of these was already a full reference pattern for comment-thread invalidation before this session, unlike the equivalent clip-comment and task-comment surfaces (see the `clip-comment-reply`/`task-comment-reply` note in the reference table above — those remain sort-only by design, not a gap).

**Current user:** Auth is built — `CURRENT_USER` is no longer a hardcoded constant anywhere in the codebase. On the client, `Dashboard.tsx` and `SongHome.tsx` read `user?.username ?? ''` from `useAuth()` to filter tasks to the logged-in user. On the server, actors are resolved from `req.session.userId → storage.getUser()` for all activity events — `uploadedBy`/`createdBy` in upload/review routes, `author` on status-change task comments, and tier-2 `activity_log` descriptions. `getActivity()` in `storage.ts` reads `row.author` (stored at write time) and `clip.metadata.uploadedBy` for tier-1 events — no hardcoded name anywhere.

**Deep-link navigation from activity rows:**

```ts
function activityUrl(event: ActivityEvent): string {
  const base = `/songs/${event.songId}/workspace`;
  const songBase = `/songs/${event.songId}`;
  if (event.type === 'status-change' && event.taskId)
    return `${base}?tab=production&taskId=${event.taskId}`;
  if (event.type === 'task-comment' && event.source === 'task' && event.taskId)
    return `${base}?tab=production&taskId=${event.taskId}`;
  if (event.type === 'clip-comment' && event.source === 'clip' && event.instrument && event.sectionName) {
    const params = new URLSearchParams({
      instrument: event.instrument,
      section: event.sectionName,
      ...(event.clipId ? { clipId: event.clipId } : {}),
      openComments: 'true',
    });
    return `${base}?${params}`;
  }
  if (event.type === 'review-shared' && event.reviewId)
    return `${songBase}?tab=review&reviewId=${event.reviewId}`;
  if ((event.type === 'review-comment' || event.type === 'review-reply') && event.reviewId) {
    const params = new URLSearchParams({ tab: 'review', reviewId: event.reviewId });
    if (event.commentId) params.set('commentId', event.commentId);
    return `${songBase}?${params}`;
  }
  if (event.type === 'song-created')
    return `/?tab=files&filter=songs&songId=${event.songId}`;
  if (event.type === 'idea-created' || event.type === 'clip-moved-to-idea' || event.type === 'clip-deleted')
    return `/?tab=files&filter=ideas&ideaId=${event.songId}`;
  if (event.type === 'clip-made-loose')
    return '/?tab=files&filter=ideas';
  if (event.instrument && event.sectionName)
    return `${base}?instrument=${encodeURIComponent(event.instrument)}&section=${encodeURIComponent(event.sectionName)}`;
  return songBase;
}
```

- **`status-change`** and **`task-comment`** events open the workspace Production tab with the task modal auto-opened (ProductionTracker reads `?taskId=` from the URL on mount).
- **`clip-comment`** events open the workspace File Browser navigated to the matching instrument + section, then automatically open the More Info / inspection modal for the specific clip with the notes input focused. See `autoOpenInfo` prop below.
- **`song-created`** navigates to `/?tab=files&filter=songs&songId=X` — Dashboard reads this via `useSearch()` and auto-selects the song in the Files tab Songs column.
- **`idea-created`**, **`clip-moved-to-idea`** and **`clip-deleted`** navigate to `/?tab=files&filter=ideas&ideaId=X` (the destination Idea for a move) — Dashboard reads this and auto-selects the idea in the Ideas column.
- **`clip-made-loose`** navigates to `/?tab=files&filter=ideas` with no `ideaId` — the file is band-wide now, sitting in Column 1.
- **`clip-moved-to-section`** has no special case: `instrument` + `sectionName` (the destination) route it to Workspace at the new section, like `clip-removed`.
- **`clip-moved-to-loose`** with `instrument` (C/D) navigates to `/songs/:songId/workspace?instrument=X` (the destination track, no section); without it (B) to the song. Same case in Dashboard's and SongHome's `activityUrl`.
- **`idea-hidden`** with `instrument` navigates to `/songs/:songId/workspace?instrument=X` — the track only, because the section is hidden. Checked before the generic instrument + section rule. Same in Dashboard's and SongHome's `activityUrl`.
- **`section-hidden`** and **`section-restored`** navigate to `/songs/:songId/workspace?tab=production` (`section-restored` used to open Song Home). Same in Dashboard's and SongHome's `activityUrl`.
- All other events (`file-added`, `marked-final`) open the workspace File Browser via `?instrument=` + `?section=`.

**`autoOpenInfo` — clip inspection modal auto-open:**

`MediaBucket` reads `clipId` and `openComments` from the URL params inside the session restore `useEffect` (the same one-shot effect that resolves `instrument` and `section`). If both are present, it sets `autoOpenClipId` state and passes `autoOpenInfo={clip.id === autoOpenClipId}` to the matching `BucketClip`.

`BucketClip` (`Clip.tsx`) has an `autoOpenInfo?: boolean` prop. A `useEffect([autoOpenInfo])` calls `setShowInfo(true)` and `setFocusNotes(true)` when it becomes true — replicating the same trigger path as the right-click "Add Note" shortcut. The `ClipInfoWindow` then opens with the comment input focused.

**ProductionTracker auto-open modal from URL:**
```ts
const taskIdFromUrl = new URLSearchParams(window.location.search).get('taskId');
const { data: tasks = [] } = useQuery<ProductionTask[]>({ ... }); // must be declared BEFORE the useEffect

// IMPORTANT: useEffect must come AFTER the tasks declaration to avoid temporal dead zone
useEffect(() => {
  if (taskIdFromUrl && tasks.length > 0 && !activeTaskId) {
    setActiveTaskId(taskIdFromUrl);
  }
}, [taskIdFromUrl, tasks.length]);
```

The `useEffect` must come after the `tasks` query declaration in the component body — placing it before causes a `"Cannot access uninitialized variable"` runtime error due to JavaScript's temporal dead zone for `const`.

### Add to Song (Ideas file browser) — ✅ Built

Right-clicking a clip in the IDEAS mode FILES column shows **"Add to Song"** (gold `Share2` icon). Copies the clip's audio into a chosen instrument + section of an existing song — a genuine copy (new `clips` row, re-uploaded file, `isFinal: false` always), never a live link back to the source.

**Modal state (in `Dashboard.tsx`):** `addToSongClip: ApiClip | null`, `destSongId`/`destInstrumentId`/`destSectionId`, `isAddingToSong`, `addToSongDuplicateError`.

**`handleAddToSong` — sequential async steps:**
1. Duplicate check — rejects if the destination idea already has a clip whose `metadata.originalFileName` matches the source's.
2. `fetch(addToSongClip.src)` → re-uploads via `POST /api/upload` with the destination's `instrument`/`section`/`ideaId`.
3. `POST /api/ideas/:destIdeaId/clips` — creates the clip record at the destination. Clip name follows the Songs convention: `"{track} {section} V{n}"`.
4. `PATCH /api/clips/:sourceClipId { addedToSongs: [...] }` — stamps the source clip so its "already added" gold pill shows up without a refetch; also updates `selectedInstrument` local state immediately. **Skipped for a loose-file source** — see "Loose-file source support" below.
5. Invalidates `['bucket', sourceFileId]`, `['bucket', destSongId]`, `['songs']`, `['activity']`; closes the modal.
6. Toast `"Added to {songName} — {instrument} · {section}"` with an **"Open Workspace →"** `ToastAction` to `/songs/:destSongId/workspace?instrument=...&section=...&file={newClipId}` — `file` makes MediaBucket scroll to and flash the new clip (landing flash, root `CLAUDE.md`).

**No backend changes** — reuses `/api/upload`, `/api/ideas/:id/clips`, and `/api/clips/:id`.

### Promote to Song (Ideas file browser) — ✅ Built

Right-clicking a clip in the IDEAS mode FILES column shows **"Promote to Song"** (gold `Sparkles` icon, separated from "Add to Song" by a `ContextMenuSeparator`). This creates a brand-new song from the clip and places a copy of the audio in a chosen instrument + section of that new song.

**Modal state (in `Dashboard.tsx`):**
```ts
const [promoteClip, setPromoteClip] = useState<ApiClipDash | null>(null);
const [promoteSongName, setPromoteSongName] = useState('');
const [promoteInstrument, setPromoteInstrument] = useState('');
const [promoteSection, setPromoteSection] = useState('');
const [isPromoting, setIsPromoting] = useState(false);
```

**On menu click** — pre-populates:
- `promoteSongName` = clip name with file extension stripped (`clip.name.replace(/\.[^.]+$/, '')`)
- `promoteInstrument` = first entry from `settings?.defaultInstruments ?? DEFAULT_INSTRUMENTS`
- `promoteSection` = first entry from `settings?.defaultSections ?? DEFAULT_SECTIONS`

**Modal** — user can edit all three fields. Instrument and section selects are driven by `settings?.defaultInstruments`/`settings?.defaultSections` (falls back to `DEFAULT_INSTRUMENTS`/`DEFAULT_SECTIONS`). Submit is disabled until all three fields are non-empty and `isPromoting` is false.

**`handlePromoteToSong` — sequential async steps:**
1. `POST /api/songs` — creates the new song using `settings.defaultBpm`, `settings.defaultSections`, `settings.defaultInstruments`, `type: 'song'`. This triggers the normal seed bootstrap (instrument tracks + section ideas auto-created).
2. `GET /api/songs/:newSongId/bucket` — fetches the freshly seeded bucket to resolve real `trackId`/`ideaId` for the selected instrument + section name.
3. `fetch(promoteClip.src)` → re-uploads the audio via `POST /api/upload` with the correct `instrument`, `section`, `ideaId`.
4. `POST /api/ideas/:ideaId/clips` — creates the clip record in the new song's bucket. Clip name follows the Songs convention: `"{instrument} {section} V1"`. Metadata is copied from the upload response.
5. `PATCH /api/clips/:sourceClipId { addedToSongs: [...] }` — stamps the source clip with `{ songId, songName, instrument, section }` so a gold pill badge appears on the original clip without waiting for a refetch. Also calls `setSelectedInstrument(prev => ...)` for immediate local state update. **Skipped for a loose-file source** — see "Loose-file source support" below.
6. Invalidates `['bucket', sourceFileId]` and `['songs']`.
7. `closePromoteModal()` then shows a toast: `"Promoted to {songName} — {instrument} · {section}"` with an **"Open Workspace →"** `ToastAction` that navigates to `/songs/:newSongId/workspace?instrument=...&section=...&file={newClipId}` — `file` makes MediaBucket scroll to and flash the new clip (landing flash, root `CLAUDE.md`).

**No backend changes** — reuses `/api/songs`, `/api/songs/:id/bucket`, `/api/upload`, `/api/ideas/:id/clips`, and `/api/clips/:id`.

### Loose-file source support (Sept 2026, loose-file delete rollout) — ✅ Built

Both Add to Song and Promote to Song now also work from the Ideas-shelf's one-off loose-file preview card, not just an organized clip — triggered from the same shared `IdeaFileContextMenu` component (`Dashboard.tsx`; see the "Idea Shelf" entry in root `CLAUDE.md`'s "On the horizon" for the menu-level context, including why More Info/Add Note are disabled there).

**`looseFileAsApiClip(lf: ApiLooseFile): ApiClip`** — a small adapter that converts the loose file into the exact `ApiClip` shape both `handleAddToSong` and `handlePromoteToSong` already consume (`id`, `name`, `type`, `color`, `duration`, `src`, `metadata`; `ideaId`/`sectionName` set to meaningless placeholders since neither flow reads them, `addedToSongs` omitted). This works cleanly because both flows only ever read `src`/`name`/`metadata`/`duration`/`id` off the source object to perform the actual copy (fetch the file → re-upload → create a new `clips` row at the destination) — none of that requires the source to already be backed by a real `clips` row, so the copy itself runs completely unmodified for a loose-file source.

**The one real difference — the trailing "mark source as added" PATCH is skipped for a loose source.** Step 4 of Add to Song and step 5 of Promote to Song both PATCH the *source's own* `clips` row afterward (`addedToSongs`) so its "already added" pill shows up later. A loose file has no `clips` row for that PATCH to target — before this fix it would have silently 404'd (both call sites already tolerated a failed PATCH without throwing, so nothing broke, but a doomed network call on every use is bad practice). Fixed by two boolean flags, `addToSongSourceIsLoose`/`promoteSourceIsLoose` (set alongside `setAddToSongClip`/`setPromoteClip` at the loose-file call sites, reset in `closeAddToSongModal`/`closePromoteModal`), that skip the PATCH block entirely when the source is a loose file. Net effect: the copy is byte-for-byte identical either way; a loose-file source is simply left with no "added to song" history afterward, which is invisible anyway since the preview card doesn't render that badge. Both flows remain copies, not moves, exactly as for an organized clip — the loose file itself is untouched and stays exactly where it was (unassigned, or scoped to its Idea) after being added/promoted.


### Metadata and notes carry over (Oct 2026) — ✅ Built

Both flows now copy the source's user-entered Musical Intelligence fields (`key`, `bpm`, `tags`, `timeSignature`, via `carriedMusicalMetadata()`) instead of blanking them; technical fields still come from the re-upload. After the destination clip is created, both call `copyNotesToClip(newClipId, { kind: sourceIsLoose ? 'loose' : 'clip', id })` → `POST /api/clips/:clipId/comments/copy-from` **exactly once** (the route is not idempotent; never retried). The new clip's id is generated client-side up front so the call can target it. If the note copy fails, the file copy still stands and the success toast's description says "The file was copied, but its notes didn't copy." (one toast only — `TOAST_LIMIT` is 1). Copied notes carry `carried_from_comment_id`, so they don't appear as new feed events.
---

