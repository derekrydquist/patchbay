---
name: api-reference
description: Full reference of every implemented PatchBay API route (method, path, request body, and behavior notes) under server/routes.ts. Use when adding a new API route, checking whether an endpoint already exists, or looking up an existing route's exact contract.
---

## API Conventions

All API routes live under `/api/`. Define them in `server/routes.ts`.

Always return JSON. Use standard HTTP status codes. Wrap errors as:
```json
{ "message": "Human-readable error description" }
```

### Implemented endpoints

```
GET    /api/users                        — list users in the caller's own band (requireBand +
                                           storage.getUsersByBand(req.bandId!)); returns
                                           [{ id, username }] (password omitted), sorted
                                           alphabetically by username; used by assignee dropdowns
                                           and @ mention autocomplete

POST   /api/auth/login                   — body: { username, password }; normalizes username to lowercase;
                                           validates against users table via bcrypt.compare; sets
                                           req.session.userId on success; returns user object without password
POST   /api/auth/logout                  — destroys the session; returns { ok: true }
GET    /api/auth/me                      — returns current user from session (without password) or 401

GET    /api/settings                     — returns { defaultInstruments, defaultSections, defaultBpm };
                                           auto-seeds factory defaults on first call if the row is missing
PATCH  /api/settings                     — partial update; body: { defaultInstruments?, defaultSections?,
                                           defaultBpm? }; uses INSERT … ON CONFLICT DO UPDATE so the
                                           global row is always present; returns { ok: true }; 400 for a
                                           defaultBpm that isn't a whole number from 20 to 300 (null
                                           included; left out = unchanged)

GET    /api/songs                        — list all songs (ordered by createdAt); each song is
                                           annotated with `hasFiles: boolean` — computed via a
                                           JOIN (clips → ideas → instrument_tracks) that builds
                                           a Set of songIds with at least one clip; used by the
                                           Dashboard Files tab to fill the Lightbulb icon on Ideas
GET    /api/songs/:id                    — get a song with nested tracks → ideas → clips
POST   /api/songs                        — create a song; body: { name, bpm?, sections, type?,
                                           instruments? }; `type` defaults to `"song"`; when
                                           `type === "idea"`, `seedSong` is skipped so the new
                                           song has no instrument tracks or sections bootstrapped;
                                           always logs a `song-created` or `idea-created` activity
                                           event with the session-resolved username; 400 for a bpm
                                           outside 20–300 (a fraction is refused by the schema); null or
                                           left out (no tempo, every Idea) is allowed
PATCH  /api/songs/:id                    — partial update of song metadata; 400 for a bpm that isn't a whole
                                           number from 20 to 300 (null is allowed); logs a sort-only
                                           `tempo-changed` / `time-signature-changed` row (session author)
                                           only when that value actually changes
DELETE /api/songs/:id                    — delete a song or Idea and all associated data; logs song-deleted/idea-deleted in the same transaction

PATCH  /api/songs/:id/lyrics             — body: { lyrics: string }; 400 if not a string;
                                           logs a `lyrics-edited` activity event with the
                                           session-resolved username
GET    /api/songs/:songId/lyrics-comments — list lyrics comments for a song (top-level + replies)
POST   /api/songs/:songId/lyrics-comments — add a comment; body: { text, anchorText, anchorOffset,
                                           parentId? }; author always resolved server-side from
                                           the session, never trusted from the body; if parentId
                                           is set, validates it references an existing top-level
                                           comment on this song (400 otherwise); logs
                                           `lyrics-comment-added` or `lyrics-comment-reply`
PATCH  /api/lyrics-comments/:id          — partial update; body accepts { text?, resolved? };
                                           logs `lyrics-comment-edited` or
                                           `lyrics-comment-resolved`/`lyrics-comment-unresolved`
DELETE /api/lyrics-comments/:id          — author-only: 403 if the requester's session username
                                           doesn't match the comment's stored author; deletes
                                           child replies first (no FK cascade on parentId), then
                                           the parent → 204; logs `lyrics-comment-deleted`

GET    /api/tasks                        — list all production tasks across all songs; includes
                                           songId and songName fields for cross-song context;
                                           used by Dashboard task widget
GET    /api/activity                     — aggregated activity feed across all songs; returns
                                           ActivityEvent[] sorted by timestamp desc — see
                                           Activity Feed architecture section
GET    /api/songs/:songId/activity       — same as /api/activity but filtered to one song

GET    /api/songs/:id/timeline           — get instrument tracks with their placed timeline clips;
                                           response { songName, bpm, timeSignature, bpmChangedBy,
                                           timeSignatureChangedBy, tracks } — bpm null when unset; the two
                                           *ChangedBy are the author of the latest tempo-changed /
                                           time-signature-changed row, null if none
                                           auto-bootstraps the default song + tracks if missing
POST   /api/tracks/:trackId/clips        — place a clip on the timeline; body: InsertTimelineClip;
                                           auto-sets isFinal: true if a final bucket clip already
                                           exists for this track+section; advances the linked
                                           production task from todo to in-progress if its current
                                           status is todo (no-op otherwise); wrapped in try/catch
                                           so a missing task never blocks clip creation; optional
                                           placement: { before, after }, used only for a section's
                                           first clip (placeSectionInArrangement); fills in the
                                           append offset (after the furthest clip end) when a
                                           sectioned clip arrives without sectionOffset; a sent
                                           sectionOffset must be finite and ≥ 0 (a new clip is
                                           never a pickup). Optional pushed: [{ id, sectionOffset }]
                                           (needs a section and a sectionOffset): saved with the
                                           new clip in one transaction (insertTimelineClipWithPushes)
                                           — same track and section only, no full takes, no
                                           duplicates, pushes only move later, a pickup is never
                                           pushed. Any new sectioned clip that would overlap → 409,
                                           nothing saved. No extra feed row for pushes
POST   /api/loose-files/:id/place-on-timeline — materialize a loose file as a clip + timeline clip;
                                           optional placement: { before, after }, used only for a
                                           section's first clip. Optional id (the new clip's id),
                                           sectionOffset and pushed (same rules as POST clips):
                                           saved in one transaction (materializeLooseFileAtPosition);
                                           the section must already be on the timeline (409
                                           otherwise); overlap → 409 with full rollback, the file
                                           stays loose. Without sectionOffset it appends as before
PUT    /api/songs/:songId/timeline-clips/offsets — body { clips: [{ id, sectionOffset,
                                           tailSeconds? }] }; saves many clips' offsets in one
                                           transaction (a clip drag and the clips it pushes). Every
                                           id must be a sectioned (non-full-take) clip on this song
                                           (404 for a missing or other-song id, 400 for a full take
                                           or unsectioned clip); offsets finite (400); negative =
                                           pickup, checked against the pickup limits in the layout
                                           after the whole batch (400); any overlap on a touched
                                           track + section → 409.
                                           tailSeconds (optional overhang): omitted keeps the stored
                                           tail. Sent: must be a finite number ≥ 0 (400), shorter
                                           than the clip's trimmed length (400), > 0 only on the
                                           last clip on its track in its section after the batch
                                           (400; 0 is fine anywhere), and that clip's tail cut in
                                           the layout after the batch may not grow (400,
                                           tailWriteError). Items without tailSeconds are never
                                           cut-checked: the layout cuts their stored tail.
                                           Any refusal rolls everything back. One sort-only
                                           timeline-reordered row per request. Returns the updated
                                           clips
PATCH  /api/timeline-clips/:id           — update a placed clip; field whitelist: name, type, color,
                                           src, duration, trimStart, trimEnd, bucketClipId, isFinal,
                                           sectionOffset (never start or tailSeconds); a new sectionOffset is
                                           checked for pickup limits (400) and overlap (409), and
                                           refused if it would grow the clip's tail cut (400); a
                                           length change (Replace) keeps the clip's offset and is
                                           cut short at the next clip (updateTimelineClipKeepingSpot;
                                           409 if too short); its tail is rewritten from the layout
                                           before the Replace: an overhanging clip keeps its part
                                           inside the section and the overhang absorbs the length
                                           difference (tailAfterReplace), cut with trimEnd where the
                                           next clip on its track is drawn (any later section); any
                                           other clip gets tail 0 (never creates an overhang); a tail
                                           check failure is 400; logs sort-only
                                           timeline-reordered when sectionOffset is sent; also accepts
                                           { isFinal: bool, author? } to mark/unmark the clip as
                                           final — syncs the bucket clip via syncFinalClipFromTimeline,
                                           marks ALL same-name timeline clips on the track final (or
                                           clears them), clears sibling names in the same section,
                                           and updates the linked production task status
PATCH  /api/timeline-clips/:id/trim      — update trim points only; body: { trimStart: number,
                                           trimEnd: number | null, allowOverhang?: boolean }; goes
                                           through writeTimelineClipTrim: 400 unless the trim is in
                                           range, at least 0.5 s (or the whole file), and within the
                                           pickup limits; section_offset moves with trimStart; the
                                           tail is derived from the layout before the write
                                           (tailAfterTrim: an overhanging clip keeps hanging over,
                                           any other clip gets 0 unless allowOverhang); 400 when
                                           allowOverhang isn't a boolean, is true on a clip that
                                           isn't the last on its track in its section, the tail
                                           would reach the clip's trimmed length, or the clip's
                                           tail cut would grow; nothing written then; neighbours
                                           never move; does not touch isFinal or start;
                                           client calls queryClient.invalidateQueries on success to
                                           push updated trimStart/trimEnd into the tracks state
POST   /api/timeline-clips/apply-trim-to-instances — bulk-sets trimStart/trimEnd on all timeline clips
                                           where trackId AND name match; body: { trackId, name,
                                           trimStart, trimEnd }; used by both "Apply Trim to All
                                           Instances" (current values) and "Reset Trim on All
                                           Instances" (trimStart: 0, trimEnd: null); each instance
                                           through writeTimelineClipTrim, clamped at its own limits
                                           or skipped; never creates a pickup or an overhang (no
                                           allowOverhang); an overhanging instance is clamped at the
                                           next clip on its track (nextClipStop) — or where it ends
                                           now if already cut further — and before its section's
                                           end; a refused write is reported as skipped (never 500)
DELETE /api/timeline-clips/:id           — remove a clip from the timeline
GET    /api/timeline-clips/:id/replacements — returns bucket clips that can replace this timeline clip:
                                              looks up the clip's trackId+sectionName → idea → all
                                              clips for that idea, excluding the one whose name matches
                                              the current clip. Fields: id, name, duration, src,
                                              isFinal, createdAt. Ordered by createdAt asc. Returns []
                                              if clip not found or has no sectionName.
GET    /api/songs/:songId/timeline-has-finals     — returns { hasFinals: boolean }; true if any
                                                    timeline clip with isFinal=true exists for this song
DELETE /api/songs/:songId/timeline-clips/non-final — deletes all non-final timeline clips for the song,
                                                      keeps the remaining ones at their offsets (no
                                                      re-pack) and writes their start cache from the
                                                      layout → 204
GET    /api/songs/:songId/sections        — the song's song_sections rows as [{ name, sortOrder,
                                           baseLength }] in arrangement order; NULL sort orders go
                                           last by name. requireBand + song ownership
PUT    /api/songs/:songId/sections/order  — body { section, before, after }; moves only that section
                                           in the arrangement order; 400 for unknown names, a
                                           self-reference, or both neighbours null. Logs
                                           timeline-reordered
PUT    /api/songs/:songId/sections/base-length — body { section, baseLength }; baseLength = whole
                                           beats 1–4096 or null (fit to content); stored as NULL when
                                           at or below the content need (setSongSectionBaseLength);
                                           400 for a bad body or no song_sections row; 409 when the
                                           section has no timeline clips. A stored number (never
                                           null or a value clamped to NULL) sets tail_seconds
                                           to 0, in the same transaction, on each clip in the
                                           section whose full end it reaches (tailsAfterSectionEnd);
                                           clips still hanging over keep their tail. Logs
                                           sort-only section-length-changed. Returns the song's
                                           song_sections rows

GET    /api/songs/:id/bucket             — full bucket tree: tracks → ideas → clips (active only)
POST   /api/songs/:id/tracks             — create a new instrument track; body: { name }; server
                                           generates id, sets type "audio", color, sortOrder =
                                           the song's highest track sortOrder + 1; also creates one
                                           idea + production task per section currently active on
                                           the song's other active tracks (Full Takes excluded),
                                           idea sortOrder = its position in that list
DELETE /api/tracks/:trackId              — hide a track (active=false); also deletes its timeline clips
POST   /api/tracks/:trackId/restore      — restore a hidden track (active=true); if it was hidden,
                                           recomputes the task of each of its active sections
                                           (taskStatusAfterRestore)
GET    /api/songs/:songId/hidden-tracks  — list hidden tracks for a song
POST   /api/tracks/:trackId/ideas        — create an idea (section slot) under a track;
                                           server generates id and defaults sortOrder to 0
PATCH  /api/ideas/:ideaId               — hide an idea (active=false); also deletes timeline clips
                                           for that track+section
POST   /api/ideas/:ideaId/restore        — restore a hidden idea (active=true) for its track only;
                                           if it was hidden, recomputes its task
                                           (taskStatusAfterRestore); logs idea-restored
GET    /api/tracks/:trackId/hidden-ideas — list hidden ideas for a track
POST   /api/songs/:songId/sections/hide  — song-wide hide (Production): body { sectionName };
                                           hides the section's active ideas on every active track
                                           (deleting their timeline clips); 404 if none; logs ONE
                                           section-hidden row
POST   /api/songs/:songId/sections/restore — song-wide restore (Production): body { sectionName };
                                           flips only ideas that were hidden, recomputing their
                                           tasks; a track added while hidden gets a new idea + task
                                           at the section's lowest sortOrder; logs section-restored
GET    /api/songs/:songId/hidden-sections — sections hidden on ANY active track, de-duplicated,
                                           as [{ id: sectionName, sectionName }]
POST   /api/ideas/:ideaId/clips          — attach a clip record to an idea; also advances
                                           the linked production task from todo to in-progress
                                           via getTaskByInstrumentSection (no-op if already
                                           in-progress, complete, or will-not-play); wrapped
                                           in try/catch so a missing task never blocks the
                                           clip create
PATCH  /api/clips/:clipId               — partial update of a bucket clip; when isFinal: true,
                                           clears isFinal on all sibling bucket clips (same ideaId),
                                           marks ALL same-name timeline clips on the track as final,
                                           and clears sibling timeline clips (same trackId+sectionName,
                                           different name); when isFinal: false, clears all same-name
                                           timeline clips on the track
GET    /api/clips/:clipId/comments       — list comments on a bucket clip; returns ClipCommentWithReplies[]
                                           (top-level comments with a `replies` array); ordered by
                                           timestamp asc; replies ordered by createdAt asc
POST   /api/clips/:clipId/comments       — add a comment; body: { text, parentId? } (any `author` in
                                           the body is ignored — resolved from the session; 401 if
                                           none); timestamp set to Date.now(); if parentId provided,
                                           validates it references a top-level comment (no grandchild
                                           replies → 400); empty text → 400
PATCH  /api/clip-comments/:id            — edit a comment's text; body: { text }; author-only (403)
DELETE /api/clip-comments/:id            — author-only (403); deletes child replies first (no FK
                                           cascade on parentId), then deletes the parent → 204
POST   /api/clips/:clipId/comments/copy-from — body: { source: { kind: 'clip' | 'loose', id } };
                                           copies the source's notes onto this (freshly copied) clip
                                           with new ids, reply parentIds remapped, original author +
                                           timestamp kept, carried_from_comment_id set (hidden from the
                                           feed). Ownership asserted on both ids. NOT idempotent — call
                                           once per copy. Self-copy → 400. Returns 201 with the copied rows
POST   /api/clips/:clipId/remove         — soft-remove a version (active = false) via releaseClipDependencies;
                                           body: { confirm? }. Real songs without confirm → 409
                                           { code, message, dependents } if in use. Logs clip-removed
POST   /api/clips/:clipId/move-to-section — real songs; body: { ideaId, confirm? } (destination idea).
                                           requireBand; clip's song and destination's song both asserted.
                                           400: not a real song, clip inactive, source or destination is a
                                           Full Take, destination idea or track hidden, different song,
                                           same idea. Without confirm → 409 { code: 'clip-in-use', message,
                                           dependents } if it has timeline copies or Final. Renamed via
                                           landingClipName; tasks recomputed on both sides. Logs
                                           clip-moved-to-section
POST   /api/clips/:clipId/move-to-loose  — real songs; body: { trackId: string | null, confirm? } (null =
                                           song-level; missing → 400). requireBand; clip's song asserted, and
                                           the track's song when trackId is a string. 400: not a real song,
                                           clip inactive, Full Take, track hidden or in a different song.
                                           Same 409 clip-in-use. Clip → loose file (same id, original
                                           createdAt, original filename, notes moved). Logs
                                           clip-moved-to-loose
POST   /api/clips/:clipId/move-to-idea   — Ideas only; body: { songId } (destination Idea). Same clip id,
                                           notes follow. Both songs asserted. Logs clip-moved-to-idea
POST   /api/clips/:clipId/make-loose     — Ideas only; clip → band-wide loose file (same id, notes moved).
                                           Final / removed / timeline-placed → 409. Logs clip-made-loose
POST   /api/clips/:clipId/delete         — Ideas only; permanent delete, notes cascade, audio unlinked only
                                           if no other row shares src. Real-song / Final / placed → 409;
                                           204. Logs clip-deleted

Loose-file notes (mirror of the above; ownership via assertLooseFileOwned, covering song-scoped
and band-wide files; activity logged only when the file has a songId):
GET    /api/loose-files/:id/comments     — LooseFileCommentWithReplies[]
POST   /api/loose-files/:id/comments     — body: { text, parentId? }; author from the session
PATCH  /api/loose-file-comments/:id      — body: { text }; author-only (403)
DELETE /api/loose-file-comments/:id      — author-only (403); replies first → 204
Loose-file list routes (GET /api/songs/:songId/loose-files, /api/tracks/:trackId/loose-files,
/api/loose-files/unassigned) add commentCount, latestCommentAt, latestOthersCommentAt per file.
Organize / place-on-timeline reuse the loose file's id as the new clip's id and move its notes
into clip_comments (same ids).

PATCH  /api/loose-files/:id/metadata     — merges only the keys sent (bpm 20–400, key ≤ 20 chars,
                                           timeSignature, tags); no activity event
GET    /api/new-files-count              — { count }: band's active clips created in the last 48h

POST   /api/songs/:songId/loose-files    — record an uploaded-but-unplaced file (body: the
                                           POST /api/upload result fields + name/type/color;
                                           uploadedBy from the session). Optional trackId creates it
                                           directly in that Track's Track-scoped tier in one write
                                           (Finder drop on a Track row / Sections background) — the
                                           track must belong to this song, else 400. Omitted =
                                           song-level. Logs loose-file-uploaded.

POST   /api/upload                       — upload an audio file; multipart fields: file, instrument,
                                           section, ideaId; returns { url, duration, format, originalFileName }

GET    /api/songs/:songId/task-counts             — returns { completed: number, total: number } for
                                                     a song; counts `complete` and `will-not-play` both
                                                     as completed; `will-not-play` is a final decision;
                                                     excludes hidden-section tasks

GET    /api/songs/:songId/clip-comment-summary      — map of { clipId → { count, latestCommentAt,
                                                     latestOthersCommentAt } } — the last is the newest
                                                     comment NOT by the session user (null if none),
                                                     used for unread badges
                                                     for clips that have at least one comment; aggregates
                                                     clip_comments by clipId (GROUP BY) including replies
                                                     (replies share clipId, only differ by parentId); used
                                                     by the clip comment indicator badge to compute
                                                     read/unread state client-side

GET    /api/songs/:songId/task-comment-counts      — map of { taskId → count } for human comments
                                                     (excludes author = "System" or "Unknown")

GET    /api/songs/:songId/production-tasks        — list all tasks for a song; each row carries a
                                                     computed sectionHidden (also on GET /api/tasks)
PATCH  /api/production-tasks/:id                  — partial update of a task (status, assignee, dueDate, etc.);
                                                     response includes sectionHidden. This route and the
                                                     task comment create/edit/delete routes return 409
                                                     when the task's section is hidden (assertTaskEditable)
GET    /api/production-tasks/:id/comments         — list comments on a task; returns
                                                     TaskCommentWithReplies[] (top-level comments
                                                     with a `replies` array); ordered by timestamp asc
POST   /api/production-tasks/:id/comments         — add a comment; body: { text, parentId? } (author
                                                     is resolved from the session);
                                                     if parentId provided, validates it references a
                                                     top-level comment (no grandchild replies → 400)
PATCH  /api/task-comments/:id                     — edit a comment's text; body: { text }
DELETE /api/task-comments/:id                     — deletes child replies first, then deletes
                                                     the parent → 204

GET    /api/songs/:songId/reviews           — list all reviews for a song (ordered by createdAt desc)
POST   /api/songs/:songId/reviews           — upload a review mix; multipart fields: file (audio);
                                             writes to uploads/reviews/{reviewId}.{ext}; returns
                                             SongReview with { id, name, src, format, duration,
                                             createdAt, createdBy }
DELETE /api/reviews/:reviewId               — delete a review and its comments

GET    /api/reviews/:reviewId/comments      — list top-level comments + nested replies for a review;
                                             ordered by timestamp asc; top-level comments include a
                                             `replies` array of child comments; returns
                                             ReviewCommentWithReplies[]
POST   /api/reviews/:reviewId/comments      — add a comment; body: { author, text, timestamp,
                                             parentId? }; validates that parentId (if set) is itself
                                             a top-level comment (no grandchild replies); sets
                                             resolved: false, editedAt: null; returns 201
PATCH  /api/review-comments/:id            — partial update; body accepts { text?, resolved? };
                                             when text is patched, sets editedAt to current ISO
                                             timestamp automatically; returns updated comment
DELETE /api/review-comments/:id            — deletes all child replies first (no FK cascade on
                                             parentId), then deletes the parent → 204
```

---

