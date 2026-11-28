import path from "path";
import fs from "fs";
import { randomUUID } from "crypto";
import type { Express, Request, Response, NextFunction } from "express";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      bandId?: string;
    }
  }
}
import { createServer, type Server } from "http";
import bcrypt from "bcrypt";
import multer from "multer";
import { z } from "zod";
import { parseBuffer } from "music-metadata";
import { eq, and, ne, count, asc, desc, gte, max, min, inArray, isNull, not } from "drizzle-orm";
import { db, sqlite } from "./db";
import { isValidSongBpm, SONG_BPM_ERROR } from "@shared/songTempo";
import { storage, DEFAULT_INSTRUMENTS, DEFAULT_SECTIONS, insertProductionTaskForSection, ensureSongSection, getSongSections, getSongTempo, latestTempoAuthors, computeSongLayout, songPickupLeftLimit, sectionAppendOffset, writeTimelineClipTrim, applyTrimToInstances, updateTimelineClipKeepingSpot, moveSongSection, setSongSectionBaseLength, SectionBaseLengthError, SectionBaseLengthNotOnTimelineError, insertTimelineClipPlaced, insertTimelineClipWithPushes, PushedClipError, SectionNotOnTimelineError, setTimelineClipOffsets, sectionPlacementClips, TimelineOverlapError, PickupLimitError, TailLimitError, withTailCutCheck, TrimValidationError, ReplaceTooShortError, LooseFileNotFoundError, ClipNotLooseableError, ClipNotDeletableError, othersCommentTimestamp, taskSectionHiddenSql, DEMO_BAND_ID, DEMO_GUEST_ID } from "./storage";
import { SectionMoveError, type SectionPlacementHint } from "@shared/sectionOrder";
import { parseSectionBaseLengthBody } from "@shared/sectionBaseLength";
import { findOverlap, toPlacementClip, pickupOffsetError } from "@shared/timelinePlacement";
import { CLIP_IN_USE_CODE, hasClipDependents, taskStatusAfterVersionLeaves, taskStatusAfterRestore, type TaskStatus } from "@shared/clip-dependents";
import {
  type InstrumentTrack,
  insertSongSchema,
  insertInstrumentTrackSchema,
  insertTimelineClipSchema,
  type InsertTimelineClip,
  insertIdeaSchema,
  insertClipSchema,
  insertLooseFileSchema,
  type ClipMetadata,
  type Clip,
  type LooseFile,
  insertProductionTaskSchema,
  insertTaskCommentSchema,
  songs,
  ideas,
  clips,
  timelineClips,
  instrumentTracks,
  productionTasks,
  taskComments,
  clipComments,
  songReviewComments,
  songReviews,
  lyricsComments,
  activityLog,
  bands,
  albums,
} from "@shared/schema";

const STATUS_LABELS: Record<string, string> = {
  "todo": "Status changed to To Do",
  "in-progress": "Status changed to In Progress",
  "complete": "Status changed to Complete",
  "will-not-play": "Status changed to Will Not Play",
};

const updateSongBody = insertSongSchema.partial();

// The user-editable subset of a loose file's metadata (ClipInfoWindow's Musical
// Intelligence + Meta Tags). .strict() rejects every other key with a 400.
const looseFileMetadataBody = z.object({
  bpm: z.number().min(20).max(400),
  key: z.string().trim().max(20),
  timeSignature: z.string(),
  tags: z.array(z.string()),
}).partial().strict();

// ─── Multer setup ─────────────────────────────────────────────────────────────

const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.resolve("uploads");
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const multerStorage = multer.memoryStorage(); // buffer in memory so music-metadata can read it
const upload = multer({
  storage: multerStorage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB
  fileFilter: (_req, file, cb) => {
    const allowed = ["audio/mpeg", "audio/wav", "audio/wave", "audio/x-wav", "audio/aiff", "audio/x-aiff", "audio/flac", "audio/ogg", "audio/mp4", "audio/x-m4a"];
    if (allowed.includes(file.mimetype) || file.mimetype.startsWith("audio/")) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${file.mimetype}`));
    }
  },
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Build a unique physical filename: {instrument}_{section}_v{n}_{token}.{ext}
 * The readable prefix is for humans browsing uploads/ only — nothing parses it.
 * The token (8 chars of a random UUID) is what makes it unique: the prefix alone
 * is neither song-scoped nor stable (v{n} comes from a clip count that drops when
 * clips leave an idea, and loose uploads always get v1), so without it a new
 * upload could overwrite another row's audio. Unrelated to the clip's display
 * name and V-number.
 */
function buildFilename(
  instrument: string,
  section: string,
  versionNum: number,
  originalName: string
): string {
  // instrument/section come from the request body: keep only [a-z0-9-] so a value
  // like "../../x" can never steer the write outside uploads/.
  const slug = (s: string) =>
    s.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "unknown";
  const rawExt = path.extname(originalName).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10);
  const ext = rawExt ? `.${rawExt}` : ".wav";
  const inst = slug(instrument);
  const sec = slug(section);
  const token = randomUUID().slice(0, 8);
  return `${inst}_${sec}_v${versionNum}_${token}${ext}`;
}

// ─── Stored uploads ───────────────────────────────────────────────────────────
// The file half of every upload: POST /api/upload (two-step flow, still used by
// UploadModal) and the one-request upload-and-create routes (Finder drops) share it.

/** buildFilename's output resolved outside uploads/ — answered with a 400. */
class UploadPathError extends Error {
  constructor() {
    super("Invalid upload destination.");
    this.name = "UploadPathError";
  }
}

/** A one-request upload's row could not be built from the request — answered with a 400. */
class UploadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadRequestError";
  }
}

interface StoredUpload {
  destPath: string;
  url: string;
  duration: number;
  format: string;
  originalFileName: string;
  sampleRate: string;
  bitDepth: string;
  channels: string;
  uploadedDate: string;
}

/**
 * Write a multer upload to uploads/ under a unique name (buildFilename) and read
 * its duration and technical metadata. Throws UploadPathError before writing if the
 * name would land outside uploads/; the "wx" write throws rather than overwrite.
 */
async function storeUploadedFile(
  file: Express.Multer.File,
  instrument: string,
  section: string,
  versionNum: number,
): Promise<StoredUpload> {
  const filename = buildFilename(instrument, section, versionNum, file.originalname);
  const destPath = path.join(UPLOADS_DIR, filename);
  // Second line of defense behind buildFilename's slugging.
  if (path.dirname(path.resolve(destPath)) !== path.resolve(UPLOADS_DIR)) {
    throw new UploadPathError();
  }

  // Write buffer to disk. "wx" fails if the file exists — an upload must never
  // overwrite audio another row points at; a token collision fails the upload instead.
  fs.writeFileSync(destPath, file.buffer, { flag: "wx" });

  // Extract duration and technical metadata using music-metadata
  let duration = 0;
  let format = path.extname(file.originalname).replace(".", "").toUpperCase() || "WAV";
  let sampleRateHz: number | undefined;
  let bitDepth: number | undefined;
  let numChannels: number | undefined;
  try {
    // Try with mimetype string first
    let meta = await parseBuffer(file.buffer, file.mimetype, { duration: true });
    duration = meta.format.duration ?? 0;

    // If that returns 0, try without mimetype hint (let music-metadata auto-detect)
    if (duration === 0) {
      meta = await parseBuffer(file.buffer, undefined, { duration: true });
      duration = meta.format.duration ?? 0;
    }

    if (meta.format.container) format = meta.format.container;
    sampleRateHz = meta.format.sampleRate;
    bitDepth = meta.format.bitsPerSample;
    numChannels = meta.format.numberOfChannels;
  } catch {
    console.warn("[upload] could not parse metadata for", file.originalname);
  }

  // If duration is still 0, fall back to a default so the clip is visible on the timeline
  if (duration < 1) {
    duration = 5;
  }

  // Format technical fields into display strings
  const sampleRateStr = sampleRateHz
    ? (sampleRateHz % 1000 === 0 ? `${sampleRateHz / 1000}kHz` : `${(sampleRateHz / 1000).toFixed(1)}kHz`)
    : '';
  const bitDepthStr = bitDepth ? `${bitDepth}-bit` : '';
  const channelsStr = numChannels === 1 ? 'Mono' : numChannels === 2 ? 'Stereo' : numChannels === 6 ? '5.1' : '';

  return {
    destPath,
    // The URL the browser's <audio> tag will use
    url: `/uploads/${filename}`,
    duration,
    format,
    originalFileName: file.originalname,
    sampleRate: sampleRateStr,
    bitDepth: bitDepthStr,
    channels: channelsStr,
    uploadedDate: new Date().toISOString().split('T')[0],
  };
}

/** Remove a stored upload whose row was never created. Best-effort. */
function discardStoredUpload(stored: StoredUpload): void {
  try {
    fs.unlinkSync(stored.destPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error("[upload] failed to remove orphaned upload:", err);
    }
  }
}

/**
 * Store the file, then create its row with `create`. If `create` throws, the file
 * is unlinked before the error propagates — a one-request upload never leaves audio
 * on disk without a row. Anything that runs after the row exists (activity, tasks)
 * belongs outside `create`, so its failure can't unlink a file a row points at.
 */
async function storeUploadThenCreate<T>(
  file: Express.Multer.File,
  instrument: string,
  section: string,
  versionNum: number,
  create: (stored: StoredUpload) => Promise<T>,
): Promise<T> {
  const stored = await storeUploadedFile(file, instrument, section, versionNum);
  try {
    return await create(stored);
  } catch (err) {
    discardStoredUpload(stored);
    throw err;
  }
}

/** Error response for a one-request upload route. */
function sendUploadError(res: Response, err: unknown, logTag: string): void {
  if (err instanceof UploadPathError || err instanceof UploadRequestError) {
    res.status(400).json({ message: err.message });
    return;
  }
  console.error(`${logTag} error:`, err);
  res.status(500).json({ message: "Upload failed" });
}

/**
 * The metadata a loose file is created with — the shape POST /api/songs/:songId/
 * loose-files and POST /api/loose-files/unassigned build from the upload fields.
 */
function looseFileUploadMetadata(fields: {
  format?: string; originalFileName?: string; uploadedDate?: string;
  sampleRate?: string; bitDepth?: string; channels?: string;
}, uploadedBy: string): ClipMetadata {
  return {
    format: fields.format ?? '',
    originalFileName: fields.originalFileName ?? '',
    uploadedBy,
    uploadedDate: fields.uploadedDate ?? new Date().toISOString().split('T')[0],
    sampleRate: fields.sampleRate ?? '',
    bitDepth: fields.bitDepth ?? '',
    channels: fields.channels === 'Mono' || fields.channels === '5.1' ? fields.channels : 'Stereo',
    peakLevel: '',
    timeSignature: '',
    key: '',
    bpm: 0,
    description: '',
    tags: [],
  };
}

/**
 * The loose-file fields a one-request upload fills in — UploadModal's loose and
 * band-loose bodies (name = original filename, type 'audio', gold) plus the
 * metadata the create routes build. Callers add id and songId / trackId / bandId.
 */
function looseFileUploadRow(stored: StoredUpload, file: Express.Multer.File, uploadedBy: string) {
  return {
    name: stored.originalFileName || file.originalname,
    type: 'audio' as const,
    color: 'hsl(var(--primary))',
    duration: stored.duration,
    src: stored.url,
    metadata: looseFileUploadMetadata(stored, uploadedBy),
    uploadedBy,
  };
}

/**
 * The 'loose-file-uploaded' feed row for a song-scoped loose file. clip_id carries
 * the loose file's id so an upload's Undo can delete the row. Band-wide files log
 * nothing (activity_log.songId is NOT NULL).
 */
function logLooseFileUploaded(songId: string, looseFile: LooseFile, actor: string): void {
  storage.logActivity({
    id: randomUUID(),
    songId,
    type: 'loose-file-uploaded',
    description: `${actor} added ${looseFile.name}`,
    timestamp: Date.now(),
    author: actor,
    clipId: looseFile.id,
  }).catch(console.error);
}

// ─── Band session enrichment ──────────────────────────────────────────────────
// Runs before all routes. If a logged-in session lacks bandId (e.g. sessions
// created before the bands migration), resolves it from the users table and
// caches it in the session. Never rejects — simply skips if not logged in.
async function enrichSessionBand(req: Request, _res: Response, next: NextFunction) {
  if (req.session.userId && !req.session.bandId) {
    const user = await storage.getUser(req.session.userId);
    if (user?.bandId) {
      req.session.bandId = user.bandId;
    }
  }
  next();
}

// requireBand — apply to individual routes to enforce band scoping.
// Reads the bandId already cached in the session and exposes it as req.bandId.
export function requireBand(req: Request, res: Response, next: NextFunction) {
  const bandId = req.session.bandId;
  if (!bandId) return res.status(403).json({ message: "Band not resolved for session." });
  req.bandId = bandId;
  next();
}

// The demo guest can't add files. Runs before multer on every route that accepts
// one, so the file is never read. Demo bandmates (real logins) still can.
function rejectDemoGuestUpload(req: Request, res: Response, next: NextFunction) {
  if (req.session.userId === DEMO_GUEST_ID) {
    return res.status(403).json({ message: "Uploads are turned off in the demo." });
  }
  next();
}

// ─── Ownership helpers ────────────────────────────────────────────────────────
// Returns true if song exists and belongs to req.bandId; otherwise sends 404.
function assertSongOwned(req: Request, res: Response, rawId: string | string[]): boolean {
  const songId = Array.isArray(rawId) ? rawId[0] : rawId;
  const row = db.select({ bandId: songs.bandId }).from(songs).where(eq(songs.id, songId)).get();
  if (!row || row.bandId !== req.bandId) {
    res.status(404).json({ message: "Not found" });
    return false;
  }
  return true;
}

// Returns true if album exists and belongs to req.bandId; otherwise sends 404.
function assertAlbumOwned(req: Request, res: Response, rawId: string | string[]): boolean {
  const albumId = Array.isArray(rawId) ? rawId[0] : rawId;
  const row = db.select({ bandId: albums.bandId }).from(albums).where(eq(albums.id, albumId)).get();
  if (!row || row.bandId !== req.bandId) {
    res.status(404).json({ message: "Not found" });
    return false;
  }
  return true;
}

// Returns true if the given loose file belongs to req.bandId, whether it's
// song-scoped (assert via its songId, same as any other song-owned entity) or
// band-wide/unassigned (songId null — assert its own bandId directly instead,
// since there's no song to chain-walk through). Otherwise sends 404.
function assertLooseFileOwned(req: Request, res: Response, looseFile: { songId: string | null; bandId: string | null }): boolean {
  if (looseFile.songId !== null) {
    return assertSongOwned(req, res, looseFile.songId);
  }
  if (looseFile.bandId !== req.bandId) {
    res.status(404).json({ message: "Not found" });
    return false;
  }
  return true;
}

// Chain-walk helpers: return songId or null.
function trackSongId(trackId: string): string | null {
  return db.select({ songId: instrumentTracks.songId }).from(instrumentTracks)
    .where(eq(instrumentTracks.id, trackId)).get()?.songId ?? null;
}
function ideaSongId(ideaId: string): string | null {
  const row = db.select({ songId: instrumentTracks.songId })
    .from(ideas).innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
    .where(eq(ideas.id, ideaId)).get();
  return row?.songId ?? null;
}
function clipSongId(clipId: string): string | null {
  const row = db.select({ songId: instrumentTracks.songId })
    .from(clips)
    .innerJoin(ideas, eq(clips.ideaId, ideas.id))
    .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
    .where(eq(clips.id, clipId)).get();
  return row?.songId ?? null;
}
function timelineClipSongId(clipId: string): string | null {
  const row = db.select({ songId: instrumentTracks.songId })
    .from(timelineClips)
    .innerJoin(instrumentTracks, eq(timelineClips.trackId, instrumentTracks.id))
    .where(eq(timelineClips.id, clipId)).get();
  return row?.songId ?? null;
}
function taskSongId(taskId: string): string | null {
  return db.select({ songId: productionTasks.songId }).from(productionTasks)
    .where(eq(productionTasks.id, taskId)).get()?.songId ?? null;
}
// Write backstop for a task whose section is hidden for its track (the Production
// tab shows it disabled). User-facing task routes only — call it after the ownership
// check and before any write. Server-internal writes (System comments, reconcile,
// release/remove flows) call storage directly and never go through this.
function assertTaskEditable(res: Response, taskId: string): boolean {
  if (storage.isTaskSectionHidden(taskId)) {
    res.status(409).json({ message: "This section has been removed for this track. Restore it to edit this task." });
    return false;
  }
  return true;
}
function taskCommentTaskId(commentId: string): string | null {
  return db.select({ taskId: taskComments.taskId }).from(taskComments)
    .where(eq(taskComments.id, commentId)).get()?.taskId ?? null;
}
function taskCommentSongId(commentId: string): string | null {
  const row = db.select({ songId: productionTasks.songId })
    .from(taskComments)
    .innerJoin(productionTasks, eq(taskComments.taskId, productionTasks.id))
    .where(eq(taskComments.id, commentId)).get();
  return row?.songId ?? null;
}
function clipCommentSongId(commentId: string): string | null {
  const row = db.select({ songId: instrumentTracks.songId })
    .from(clipComments)
    .innerJoin(clips, eq(clipComments.clipId, clips.id))
    .innerJoin(ideas, eq(clips.ideaId, ideas.id))
    .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
    .where(eq(clipComments.id, commentId)).get();
  return row?.songId ?? null;
}

// ─── Comment author helpers ───────────────────────────────────────────────────
// Comment authors are always the session user — never read from the request body.
async function sessionUsername(req: Request): Promise<string | null> {
  if (!req.session.userId) return null;
  return (await storage.getUser(req.session.userId))?.username ?? null;
}
// Case-insensitive: usernames are stored lowercase today, but older comment rows
// may carry a differently-cased author string.
function isCommentAuthor(username: string | null, author: string): boolean {
  return username !== null && username.toLowerCase() === author.toLowerCase();
}

function reviewSongId(reviewId: string): string | null {
  return db.select({ songId: songReviews.songId }).from(songReviews)
    .where(eq(songReviews.id, reviewId)).get()?.songId ?? null;
}
function reviewCommentSongId(commentId: string): string | null {
  const row = db.select({ songId: songReviews.songId })
    .from(songReviewComments)
    .innerJoin(songReviews, eq(songReviewComments.reviewId, songReviews.id))
    .where(eq(songReviewComments.id, commentId)).get();
  return row?.songId ?? null;
}
function lyricsCommentSongId(commentId: string): string | null {
  return db.select({ songId: lyricsComments.songId }).from(lyricsComments)
    .where(eq(lyricsComments.id, commentId)).get()?.songId ?? null;
}

// ─── reconcileSectionTaskStatus ───────────────────────────────────────────────
// Central helper: reads the current isFinal state of ALL timeline clips for a
// given trackId+sectionName and reconciles the linked production task status.
//
// Rules:
//   - 0 clips       → no-op (leave task as-is)
//   - all final     → advance to "complete" if not already
//   - not all final → revert to "in-progress" if currently "complete"
//   - task is "todo" && ≥1 clip → advance to "in-progress"
//
// The task comments it writes are system comments (author 'System', never a user or
// the request body); actor is only for the activity_log row.
//
// outcomeSortOnly: the caller already logged a feed row naming the user's own action
// (a clip marked/unmarked Final), so the task outcome is logged under sort-only types
// ('task-auto-completed' / 'task-auto-reverted') — still counted by the Your Songs sort,
// hidden from the feed. Callers whose only record is this row (placing or deleting a
// timeline clip) leave it false and keep the visible 'marked-final' /
// 'clip-unmarked-final' rows.
async function reconcileSectionTaskStatus(
  trackId: string,
  sectionName: string,
  actor: string,
  outcomeSortOnly = false,
): Promise<void> {
  const sectionClips = db.select().from(timelineClips)
    .where(and(eq(timelineClips.trackId, trackId), eq(timelineClips.sectionName, sectionName)))
    .all();

  if (sectionClips.length === 0) return;

  const track = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, trackId)).get();
  if (!track) return;

  const task = await storage.getTaskByInstrumentSection(track.songId, track.name, sectionName);
  if (!task) return;

  const allFinal = sectionClips.every(c => c.isFinal);

  if (allFinal && task.status !== 'complete') {
    await storage.updateTask(task.id, { status: 'complete' });
    await storage.addTaskComment({
      id: randomUUID(),
      taskId: task.id,
      author: 'System',
      text: 'All clips marked final — task completed',
      timestamp: Date.now(),
    });
    storage.logActivity({
      id: randomUUID(),
      songId: track.songId,
      type: outcomeSortOnly ? 'task-auto-completed' : 'marked-final',
      description: `${actor} completed ${track.name} · ${sectionName}`,
      timestamp: Date.now(),
      instrument: track.name,
      sectionName,
      author: actor,
    }).catch(console.error);
  } else if (!allFinal && task.status === 'complete') {
    await storage.updateTask(task.id, { status: 'in-progress' });
    await storage.addTaskComment({
      id: randomUUID(),
      taskId: task.id,
      author: 'System',
      text: 'Clip state changed — task reverted to In Progress',
      timestamp: Date.now(),
    });
    storage.logActivity({
      id: randomUUID(),
      songId: track.songId,
      type: outcomeSortOnly ? 'task-auto-reverted' : 'clip-unmarked-final',
      description: `${actor} reverted ${track.name} · ${sectionName} to In Progress`,
      timestamp: Date.now(),
      instrument: track.name,
      sectionName,
      author: actor,
    }).catch(console.error);
  } else if (task.status === 'todo') {
    await storage.updateTask(task.id, { status: 'in-progress' });
  }
}

// ─── advanceTaskOnClipAdded ────────────────────────────────────────────────────
// Shared by POST /api/ideas/:ideaId/clips (bucket upload) and the loose-file
// organize/place-on-timeline routes: advances the matching production task from
// "todo" to "in-progress" when a clip first lands in a section, then reconciles
// full section status (handles the case where clips already exist and this one
// completes the set). Returns true only if it moved the task from To Do to In
// Progress itself (what an upload's Undo may revert); reconcile's outcomes don't count.
async function advanceTaskOnClipAdded(track: InstrumentTrack, sectionName: string, actor: string): Promise<boolean> {
  const task = await storage.getTaskByInstrumentSection(track.songId, track.name, sectionName);
  let advanced = false;
  if (task?.status === "todo") {
    await storage.updateTask(task.id, { status: "in-progress" });
    advanced = true;
  }
  await reconcileSectionTaskStatus(track.id, sectionName, actor);
  return advanced;
}

// ─── afterClipUploaded ─────────────────────────────────────────────────────────
// What follows an uploaded clip's insert, for POST /api/ideas/:ideaId/clips and the
// one-request POST /api/ideas/:ideaId/clips/upload: the sort-only 'file-uploaded'
// row (clip_id set, so an upload's Undo can delete it) and the task advance. Never
// throws — a failure is logged and the upload still succeeds, as it always has.
// Returns advanceTaskOnClipAdded's result.
async function afterClipUploaded(req: Request, songId: string, ideaId: string, clip: Clip, logTag: string): Promise<boolean> {
  // Advance task from "todo" → "in-progress" when the first clip lands in the bucket
  const uploadActor = req.session.userId
    ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
    : 'Someone';
  try {
    const idea = db.select().from(ideas).where(eq(ideas.id, ideaId)).get();
    if (idea?.sectionName && idea.trackId) {
      const track = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, idea.trackId)).get();
      if (track) {
        storage.logActivity({
          id: randomUUID(), songId,
          type: 'file-uploaded',
          description: `${uploadActor} uploaded ${clip.name}`,
          timestamp: Date.now(),
          instrument: track.name,
          sectionName: idea.sectionName,
          author: uploadActor,
          clipId: clip.id,
        }).catch(console.error);
        // Keep direct todo→in-progress for bucket-only uploads (reconcile returns early
        // when there are zero timeline clips, so this is the only path that fires then),
        // and also reconcile in case timeline clips already exist for this section.
        return await advanceTaskOnClipAdded(track, idea.sectionName, uploadActor);
      }
    }
  } catch (err) {
    console.error(`${logTag} failed to advance task status:`, err);
  }
  return false;
}

// ─── applyTaskAfterVersionLeaves ───────────────────────────────────────────────
// Recomputes the task of a section a real-song version just left (Remove today,
// moves later), after the leave has committed. Applies taskStatusAfterVersionLeaves
// to the section's remaining ACTIVE versions — not timeline copies. Deliberately
// does not call reconcileSectionTaskStatus: that helper does nothing when a section
// has no timeline clips (so a Complete task would stay Complete after its last copy
// went), and it can push a task to Complete when the remaining copies are all final,
// which this rule never does.
// leavingWasFinal is the clip's isFinal from BEFORE the leave (releaseClipDependencies
// has already cleared it by the time this runs).
async function applyTaskAfterVersionLeaves(
  track: InstrumentTrack,
  sectionName: string,
  ideaId: string,
  leavingWasFinal: boolean,
  actor: string,
): Promise<void> {
  const task = await storage.getTaskByTrackSection(track.id, sectionName);
  if (!task) return;
  const activeVersionsLeft = await storage.countActiveClipsForIdea(ideaId);
  const anyRemainingFinal = await storage.hasActiveFinalClipInIdea(ideaId);
  const next = taskStatusAfterVersionLeaves(task.status as TaskStatus, activeVersionsLeft, leavingWasFinal, anyRemainingFinal);
  if (next === task.status) return;
  await storage.updateTask(task.id, { status: next });
  const label = STATUS_LABELS[next];
  await storage.addTaskComment({
    id: randomUUID(),
    taskId: task.id,
    author: 'System',
    text: next === 'todo'
      ? `${label} — no files left in this section`
      : `${label} — the section's Final file left`,
    timestamp: Date.now(),
  });
  // Sort-only, like reconcile's outcomes after a clip-level Final change: the file's own
  // 'clip-removed' row is the feed record of the action. Still counted by the Your Songs
  // sort. Both outcomes here (In Progress, To Do) are reverts.
  storage.logActivity({
    id: randomUUID(),
    songId: track.songId,
    type: 'task-auto-reverted',
    description: `${actor} changed status to ${label.replace(/^Status changed to /, '')} — ${track.name} · ${sectionName}`,
    timestamp: Date.now(),
    instrument: track.name,
    sectionName,
    author: actor,
  }).catch(console.error);
}

// ─── applyTaskAfterRestore ─────────────────────────────────────────────────────
// Recomputes the task of a section just brought back for a track (per-track restore,
// song-wide section restore, track restore), after the restore has committed. Hiding
// deleted the section's timeline copies, so taskStatusAfterRestore applies the
// timeline rule: Complete needs a placement. Same System comment + sort-only activity
// row as applyTaskAfterVersionLeaves; the restore's own row is the feed record. Never
// touches clips.isFinal.
async function applyTaskAfterRestore(
  track: InstrumentTrack,
  sectionName: string,
  ideaId: string,
  actor: string,
): Promise<void> {
  const task = await storage.getTaskByTrackSection(track.id, sectionName);
  if (!task) return;
  const hasTimelineClips = !!db.select({ id: timelineClips.id }).from(timelineClips)
    .where(and(eq(timelineClips.trackId, track.id), eq(timelineClips.sectionName, sectionName)))
    .get();
  const hasActiveVersions = (await storage.countActiveClipsForIdea(ideaId)) > 0;
  const next = taskStatusAfterRestore(task.status as TaskStatus, hasTimelineClips, hasActiveVersions);
  if (next === task.status) return;
  await storage.updateTask(task.id, { status: next });
  const label = STATUS_LABELS[next];
  await storage.addTaskComment({
    id: randomUUID(),
    taskId: task.id,
    author: 'System',
    text: next === 'todo'
      ? `${label} — section restored with no files`
      : `${label} — section restored with nothing on the timeline`,
    timestamp: Date.now(),
  });
  storage.logActivity({
    id: randomUUID(),
    songId: track.songId,
    type: 'task-auto-reverted',
    description: `${actor} changed status to ${label.replace(/^Status changed to /, '')} — ${track.name} · ${sectionName}`,
    timestamp: Date.now(),
    instrument: track.name,
    sectionName,
    author: actor,
  }).catch(console.error);
}

// ─── advanceTaskOnVersionArrived ───────────────────────────────────────────────
// The destination side of a real-song version move (move-to-section): the existing
// "clip addition → task in-progress" rule (see advanceTaskOnClipAdded and the
// isfinal-sync skill) — To Do advances to In Progress; In Progress, Complete and
// Will Not Play are never touched. Looked up by track id, not track name, and
// without reconcileSectionTaskStatus (which only acts on timeline clips). Like the
// upload path, it writes no task comment and no activity row: the move's own
// 'clip-moved-to-section' row is the record.
async function advanceTaskOnVersionArrived(trackId: string, sectionName: string): Promise<void> {
  const task = await storage.getTaskByTrackSection(trackId, sectionName);
  if (task?.status === 'todo') {
    await storage.updateTask(task.id, { status: 'in-progress' });
  }
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {

  app.use(enrichSessionBand);

  // ─── Users ──────────────────────────────────────────────────────────────────

  app.get("/api/users", requireBand, async (req, res) => {
    const bandUsers = await storage.getUsersByBand(req.bandId!);
    res.json(bandUsers.map(u => ({ id: u.id, username: u.username })));
  });

  // ─── Auth ───────────────────────────────────────────────────────────────────

  app.post("/api/auth/login", async (req, res) => {
    const { username: rawUsername, password } = req.body as { username?: string; password?: string };
    if (!rawUsername || !password) {
      return res.status(400).json({ message: "Username and password are required." });
    }
    const username = rawUsername.toLowerCase();
    const user = await storage.getUserByUsername(username);
    if (!user) {
      return res.status(401).json({ message: "Invalid username or password." });
    }
    const match = await bcrypt.compare(password, user.password);
    if (!match) {
      return res.status(401).json({ message: "Invalid username or password." });
    }
    req.session.userId = user.id;
    if (user.bandId) req.session.bandId = user.bandId;
    const { password: _pw, ...safeUser } = user;
    const band = user.bandId
      ? db.select({ name: bands.name }).from(bands).where(eq(bands.id, user.bandId)).get()
      : null;
    return res.json({ ...safeUser, bandName: band?.name ?? null });
  });

  // Public demo: signs the visitor in as the demo guest, exactly as login does.
  // demoSongId is the demo band's most recently updated real song, which the client
  // opens in Workspace; null when the band has none.
  app.post("/api/auth/demo", async (req, res) => {
    const user = await storage.getUser(DEMO_GUEST_ID);
    if (!user) {
      return res.status(503).json({ message: "The demo isn't available right now." });
    }
    req.session.userId = user.id;
    if (user.bandId) req.session.bandId = user.bandId;
    const { password: _pw, ...safeUser } = user;
    const band = user.bandId
      ? db.select({ name: bands.name }).from(bands).where(eq(bands.id, user.bandId)).get()
      : null;
    const demoSong = db.select({ id: songs.id }).from(songs)
      .where(and(eq(songs.bandId, DEMO_BAND_ID), eq(songs.type, "song")))
      .orderBy(desc(songs.updatedAt), desc(songs.createdAt))
      .get();
    return res.json({ ...safeUser, bandName: band?.name ?? null, demoSongId: demoSong?.id ?? null });
  });

  app.post("/api/auth/logout", (req, res) => {
    req.session.destroy(() => {
      res.json({ ok: true });
    });
  });

  app.get("/api/auth/me", async (req, res) => {
    const userId = req.session.userId;
    if (!userId) return res.status(401).json({ message: "Not logged in." });
    const user = await storage.getUser(userId);
    if (!user) return res.status(401).json({ message: "Not logged in." });
    const { password: _pw, ...safeUser } = user;
    const band = user.bandId
      ? db.select({ name: bands.name }).from(bands).where(eq(bands.id, user.bandId)).get()
      : null;
    return res.json({ ...safeUser, bandName: band?.name ?? null });
  });

  // ─── Settings ───────────────────────────────────────────────────────────────

  app.get("/api/settings", requireBand, async (req, res) => {
    const settings = await storage.getSettings(req.bandId!);
    res.json(settings);
  });

  app.patch("/api/settings", requireBand, async (req, res) => {
    const { defaultInstruments, defaultSections, defaultBpm } = req.body;
    // Song tempo limits (shared/songTempo.ts). Left out = unchanged; null is refused
    // (the column is NOT NULL, so it used to fail with a 500).
    if (defaultBpm !== undefined && !isValidSongBpm(defaultBpm)) {
      return res.status(400).json({ message: SONG_BPM_ERROR });
    }
    await storage.updateSettings(req.bandId!, { defaultInstruments, defaultSections, defaultBpm });
    res.json({ ok: true });
  });

  // ─── Songs ──────────────────────────────────────────────────────────────────

  app.get("/api/tasks", requireBand, async (req, res) => {
    const tasks = await storage.getAllTasks(req.bandId!);
    res.json(tasks);
  });

  app.get("/api/activity", requireBand, async (req, res) => {
    const events = await storage.getActivity(req.bandId!);
    res.json(events);
  });

  /**
   * GET /api/new-files-count — the Dashboard greeting's "N new files since yesterday":
   * active clips created in the last 48 hours, on real songs and Ideas, whether or not
   * their feed row is shown. Still-loose files don't count until they're organized.
   */
  app.get("/api/new-files-count", requireBand, async (req, res) => {
    const since = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const count = await storage.countClipsCreatedSince(req.bandId!, since);
    res.json({ count });
  });

  app.get("/api/songs/:songId/activity", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const events = await storage.getActivity(req.bandId!, songId);
    res.json(events);
  });

  app.get("/api/songs", requireBand, async (req, res) => {
    const sessionUser = req.session.userId ? await storage.getUser(req.session.userId) : null;
    const result = sessionUser
      ? await storage.getSongsWithLastActive(req.bandId!, sessionUser.username)
      : await storage.getSongs(req.bandId!);
    const rows = db
      .select({ songId: instrumentTracks.songId })
      .from(clips)
      .innerJoin(ideas, eq(clips.ideaId, ideas.id))
      .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
      .all();
    const hasFilesSet = new Set(rows.map(r => r.songId));

    // Idea-type songs have a single default track+idea (see ensureIdeaDefaultFolder)
    // that the UI never shows as a Folder step — exposed here as defaultTrackId/
    // defaultSectionName so an Idea row in the Ideas-shelf list can act as a
    // drag-and-drop organize target without first being opened/selected.
    const ideaDefaults = new Map<string, { trackId: string; sectionName: string }>();
    for (const s of result) {
      if (s.type === 'idea') {
        const def = await storage.ensureIdeaDefaultFolder(s.id);
        if (def) ideaDefaults.set(s.id, def);
      }
    }

    res.json(result.map(s => ({
      ...s,
      hasFiles: hasFilesSet.has(s.id),
      ...(ideaDefaults.has(s.id) ? {
        defaultTrackId: ideaDefaults.get(s.id)!.trackId,
        defaultSectionName: ideaDefaults.get(s.id)!.sectionName,
      } : {}),
    })));
  });

  app.get("/api/songs/:id", requireBand, async (req, res) => {
    const id = req.params.id as string;
    if (!assertSongOwned(req, res, id)) return;
    const song = await storage.getSongById(id);
    if (!song) return res.status(404).json({ message: "Song not found" });
    res.json(song);
  });

  app.post("/api/songs", requireBand, async (req, res) => {
    const bodyInstruments: unknown = req.body.instruments;
    const instruments: string[] = Array.isArray(bodyInstruments)
      ? (bodyInstruments as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : DEFAULT_INSTRUMENTS;

    const bodyForSchema = { ...req.body };
    if (bodyForSchema.type !== 'idea' && (!Array.isArray(bodyForSchema.sections) || bodyForSchema.sections.length === 0)) {
      bodyForSchema.sections = DEFAULT_SECTIONS;
    }

    const parsed = insertSongSchema.safeParse(bodyForSchema);

    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }
    // Song tempo limits (shared/songTempo.ts). Null (no tempo; every Idea) is still allowed.
    if (parsed.data.bpm != null && !isValidSongBpm(parsed.data.bpm)) {
      return res.status(400).json({ message: SONG_BPM_ERROR });
    }
    const song = await storage.createSong(parsed.data, req.bandId!);
    if (song.type !== 'idea') {
      await storage.seedSong(song.id, instruments, song.sections);
    } else {
      await storage.ensureIdeaDefaultFolder(song.id);
    }

    const songCreatedActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId: song.id,
      type: song.type === 'idea' ? 'idea-created' : 'song-created',
      description: song.type === 'idea'
        ? `${songCreatedActor} created a new idea — ${song.name}`
        : `${songCreatedActor} created a new song — ${song.name}`,
      timestamp: Date.now(),
      author: songCreatedActor,
    }).catch(console.error);

    res.status(201).json(song);
  });

  app.delete("/api/songs/:id", requireBand, async (req, res) => {
    const id = req.params.id as string;
    if (!assertSongOwned(req, res, id)) return;
    const deleteSongActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    // Logs its own song-deleted / idea-deleted row inside the delete transaction.
    await storage.deleteSong(id, deleteSongActor);
    res.status(204).end();
  });

  app.patch("/api/songs/:id", requireBand, async (req, res) => {
    const id = req.params.id as string;
    if (!assertSongOwned(req, res, id)) return;
    const parsed = updateSongBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }
    // Song tempo limits (shared/songTempo.ts). Null (no stored tempo) is still allowed.
    if (parsed.data.bpm != null && !isValidSongBpm(parsed.data.bpm)) {
      return res.status(400).json({ message: SONG_BPM_ERROR });
    }
    const before = getSongTempo(id);
    const song = await storage.updateSong(id, parsed.data);
    if (!song) return res.status(404).json({ message: "Song not found" });

    // Sort-only rows (never in the feed) for a real tempo / time-signature change; the
    // timeline poll reads their author for the bandmate toast. A resend of the same
    // value writes nothing.
    const tempoChanged = parsed.data.bpm !== undefined && before?.bpm !== song.bpm;
    const timeSignatureChanged = parsed.data.timeSignature !== undefined && before?.timeSignature !== song.timeSignature;
    if (tempoChanged || timeSignatureChanged) {
      const actor = (await sessionUsername(req)) ?? 'Someone';
      const now = Date.now();
      if (tempoChanged) {
        await storage.logActivity({
          id: randomUUID(),
          songId: id,
          type: 'tempo-changed',
          description: `${actor} changed the tempo of ${song.name} to ${song.bpm ?? 'none'}`,
          timestamp: now,
          author: actor,
        }).catch(console.error);
      }
      if (timeSignatureChanged) {
        await storage.logActivity({
          id: randomUUID(),
          songId: id,
          type: 'time-signature-changed',
          description: `${actor} changed the time signature of ${song.name} to ${song.timeSignature}`,
          timestamp: now,
          author: actor,
        }).catch(console.error);
      }
    }
    res.json(song);
  });

  // ─── Lyrics ─────────────────────────────────────────────────────────────────

  app.patch("/api/songs/:id/lyrics", requireBand, async (req, res) => {
    const id = req.params.id as string;
    if (!assertSongOwned(req, res, id)) return;
    const { lyrics } = req.body as { lyrics: string };
    if (typeof lyrics !== 'string') {
      return res.status(400).json({ message: "lyrics must be a string" });
    }
    const song = await storage.updateSong(id, { lyrics });
    if (!song) return res.status(404).json({ message: "Song not found" });

    const lyricsActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId: id,
      type: 'lyrics-edited',
      description: `${lyricsActor} edited the lyrics for ${song.name}`,
      timestamp: Date.now(),
      author: lyricsActor,
    }).catch(console.error);

    res.json(song);
  });

  app.get("/api/songs/:songId/lyrics-comments", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const comments = await storage.getLyricsComments(songId);
    res.json(comments);
  });

  app.post("/api/songs/:songId/lyrics-comments", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const { text, anchorText, anchorOffset, parentId } = req.body as {
      author?: string; text: string; anchorText: string; anchorOffset: number; parentId?: string;
    };
    if (parentId) {
      const parent = db.select().from(lyricsComments).where(eq(lyricsComments.id, parentId)).get();
      if (!parent || parent.parentId || parent.songId !== songId) {
        return res.status(400).json({ message: "parentId must reference a top-level comment on this song" });
      }
    }

    const lyricsCommentActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    const comment = await storage.addLyricsComment({
      id: randomUUID(),
      songId,
      author: lyricsCommentActor,
      text,
      anchorText,
      anchorOffset,
      parentId: parentId ?? null,
    });

    storage.logActivity({
      id: randomUUID(),
      songId,
      type: parentId ? 'lyrics-comment-reply' : 'lyrics-comment-added',
      description: parentId
        ? `${lyricsCommentActor} replied to a comment on the lyrics`
        : `${lyricsCommentActor} commented on the lyrics`,
      timestamp: Date.now(),
      author: lyricsCommentActor,
    }).catch(console.error);

    res.status(201).json(comment);
  });

  app.patch("/api/lyrics-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const songId = lyricsCommentSongId(commentId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    const { text, resolved } = req.body as { text?: string; resolved?: boolean };
    const updates: { text?: string; resolved?: boolean } = {};
    if (text !== undefined) updates.text = text;
    if (resolved !== undefined) updates.resolved = resolved;
    const comment = await storage.updateLyricsComment(commentId, updates);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    const editLyricsCommentActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    if (text !== undefined) {
      storage.logActivity({
        id: randomUUID(), songId,
        type: 'lyrics-comment-edited',
        description: `${editLyricsCommentActor} edited a comment on the lyrics`,
        timestamp: Date.now(), author: editLyricsCommentActor,
      }).catch(console.error);
    } else if (resolved !== undefined) {
      storage.logActivity({
        id: randomUUID(), songId,
        type: resolved ? 'lyrics-comment-resolved' : 'lyrics-comment-unresolved',
        description: `${editLyricsCommentActor} ${resolved ? 'resolved' : 'unresolved'} a comment on the lyrics`,
        timestamp: Date.now(), author: editLyricsCommentActor,
      }).catch(console.error);
    }

    res.json(comment);
  });

  app.delete("/api/lyrics-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const songId = lyricsCommentSongId(commentId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    const comment = db.select().from(lyricsComments).where(eq(lyricsComments.id, commentId)).get();
    if (!comment) return res.status(404).json({ message: "Comment not found" });
    const requester = req.session.userId ? await storage.getUser(req.session.userId) : undefined;
    if (!requester || comment.author !== requester.username) {
      return res.status(403).json({ message: "You can only delete your own comments." });
    }
    const deleteLyricsCommentActor = requester.username;
    storage.logActivity({
      id: randomUUID(), songId,
      type: 'lyrics-comment-deleted',
      description: `${deleteLyricsCommentActor} deleted a comment on the lyrics`,
      timestamp: Date.now(), author: deleteLyricsCommentActor,
    }).catch(console.error);
    await storage.deleteLyricsComment(commentId);
    res.status(204).send();
  });

  // ─── Tracks ─────────────────────────────────────────────────────────────────

  app.post("/api/songs/:songId/tracks", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const maxRow = db.select({ val: max(instrumentTracks.sortOrder) })
      .from(instrumentTracks)
      .where(eq(instrumentTracks.songId, songId))
      .get();
    const nextSortOrder = (maxRow?.val ?? -1) + 1;
    const parsed = insertInstrumentTrackSchema.safeParse({
      id: randomUUID(),
      type: "audio",
      color: "hsl(var(--chart-1))",
      ...req.body,
      sortOrder: nextSortOrder,
      songId,
    });
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }
    const existingAny = db.select().from(instrumentTracks)
      .where(and(
        eq(instrumentTracks.songId, songId),
        eq(instrumentTracks.name, parsed.data.name),
      )).get();
    if (existingAny) {
      const hint = existingAny.active
        ? `A track named "${parsed.data.name}" already exists in this song.`
        : `A track named "${parsed.data.name}" already exists. It's currently hidden — you can restore it from the Add Track dialog's restore option.`;
      return res.status(409).json({ message: hint });
    }
    const track = await storage.createTrack(parsed.data);

    const trackAddedActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    const trackAddedSong = await storage.getSongById(songId);
    const trackAddedDesc = trackAddedSong?.type === 'idea'
      ? `${trackAddedActor} added a part — ${track.name}`
      : `${trackAddedActor} added a track — ${track.name}`;

    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'track-added',
      description: trackAddedDesc,
      timestamp: Date.now(),
      instrument: track.name,
      author: trackAddedActor,
    }).catch(console.error);

    res.status(201).json(track);
  });

  app.delete("/api/tracks/:trackId", requireBand, async (req, res) => {
    const trackId = req.params.trackId as string;
    const trackSongIdVal = trackSongId(trackId);
    if (!trackSongIdVal || !assertSongOwned(req, res, trackSongIdVal)) return;
    const trackToDelete = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, trackId)).get();
    const trackDeletedActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    await storage.hideTrack(trackId);
    if (trackToDelete) {
      storage.logActivity({
        id: randomUUID(),
        songId: trackToDelete.songId,
        type: 'track-deleted',
        description: `${trackDeletedActor} deleted a track — ${trackToDelete.name}`,
        timestamp: Date.now(),
        instrument: trackToDelete.name,
        author: trackDeletedActor,
      }).catch(console.error);
    }
    res.status(200).json({ ok: true });
  });

  app.post("/api/tracks/:trackId/restore", requireBand, async (req, res) => {
    const trackId = req.params.trackId as string;
    const trackSongIdVal = trackSongId(trackId);
    if (!trackSongIdVal || !assertSongOwned(req, res, trackSongIdVal)) return;
    const trackToRestore = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, trackId)).get();
    if (!trackToRestore) return res.status(404).json({ message: "Track not found" });
    await storage.restoreTrack(trackId);
    const restoreTrackActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    // Hiding the track deleted all its timeline copies — recompute the task of every
    // section that comes back with it. Its own hidden sections stay hidden (their
    // tasks stay disabled) and are recomputed when they're restored.
    if (!trackToRestore.active) {
      const restoredIdeas = db.select().from(ideas)
        .where(and(eq(ideas.trackId, trackId), eq(ideas.active, true)))
        .all();
      for (const idea of restoredIdeas) {
        try {
          await applyTaskAfterRestore(trackToRestore, idea.sectionName, idea.id, restoreTrackActor);
        } catch (err) {
          console.error("[tracks/:trackId/restore] failed to recompute task:", err);
        }
      }
    }
    storage.logActivity({
      id: randomUUID(),
      songId: trackToRestore.songId,
      type: 'track-restored',
      description: `${restoreTrackActor} restored track — ${trackToRestore.name}`,
      timestamp: Date.now(),
      instrument: trackToRestore.name,
      author: restoreTrackActor,
    }).catch(console.error);
    res.status(200).json({ ok: true });
  });

  app.patch("/api/tracks/:trackId", requireBand, async (req, res) => {
    const trackId = req.params.trackId as string;
    const trackSongIdVal = trackSongId(trackId);
    if (!trackSongIdVal || !assertSongOwned(req, res, trackSongIdVal)) return;
    const { volume, pan } = req.body as { volume?: unknown; pan?: unknown };
    if (volume === undefined && pan === undefined) return res.status(400).json({ message: "No updates provided" });
    if (volume !== undefined && (typeof volume !== "number" || !Number.isFinite(volume) || volume < 0 || volume > 100)) {
      return res.status(400).json({ message: "volume must be a number between 0 and 100" });
    }
    if (pan !== undefined && (typeof pan !== "number" || !Number.isFinite(pan) || pan < -100 || pan > 100)) {
      return res.status(400).json({ message: "pan must be a number between -100 and 100" });
    }
    const updates: { volume?: number; pan?: number } = {};
    if (volume !== undefined) updates.volume = Math.round(volume as number);
    if (pan !== undefined) updates.pan = Math.round(pan as number);
    const track = await storage.updateTrack(trackId, updates);
    if (!track) return res.status(404).json({ message: "Track not found" });

    const trackChangeActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    // Timeline.tsx's volume slider always sends { volume } only; Track.tsx's L/C/R pan
    // buttons always send { pan } only — no current client sends both in one request.
    // Handled explicitly anyway (rather than silently mislabeling) in case a future
    // caller ever combines them.
    const volumeChanged = volume !== undefined;
    const panChanged = pan !== undefined;
    const trackChangeType = panChanged && !volumeChanged ? 'pan-changed' : 'volume-changed';
    const trackChangeDescription = volumeChanged && panChanged
      ? `${trackChangeActor} changed volume and pan on ${track.name}`
      : panChanged
        ? `${trackChangeActor} changed pan on ${track.name}`
        : `${trackChangeActor} changed volume on ${track.name}`;
    storage.logActivity({
      id: randomUUID(),
      songId: trackSongIdVal,
      type: trackChangeType,
      description: trackChangeDescription,
      timestamp: Date.now(),
      instrument: track.name,
      author: trackChangeActor,
    }).catch(console.error);

    res.json(track);
  });

  app.get("/api/songs/:songId/hidden-tracks", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const hidden = await storage.getHiddenTracks(songId);
    res.json(hidden);
  });

  // The song's song_sections rows in timeline order — the timeline's only source of
  // section order (see shared/timelineLayout.ts). sortOrder is never null here.
  app.get("/api/songs/:songId/sections", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    res.json(getSongSections(songId));
  });

  // Section header drag on the timeline. `section` is the dragged section; `before`
  // is the timeline section it now sits directly in front of, `after` the one it now
  // sits directly behind (at least one is set). It moves within ALL the song's rows —
  // clip-less and hidden ones included, so a clip-less section lands in the right
  // place once it gets its first clip — and every row is renumbered 0…n−1
  // (moveSongSection, shared/sectionOrder.ts). Arrangement order only: the filing
  // order (ideas.sortOrder) of the Media Bucket, Production and pickers never changes.
  // Clip offsets don't change, so no clip is written.
  app.put("/api/songs/:songId/sections/order", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const { section, before = null, after = null } = (req.body ?? {}) as {
      section?: unknown; before?: unknown; after?: unknown;
    };
    const isNameOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
    if (typeof section !== "string" || !isNameOrNull(before) || !isNameOrNull(after)) {
      return res.status(400).json({ message: "section must be a section name; before and after must be section names or null" });
    }
    try {
      moveSongSection(songId, section, before, after);
    } catch (err) {
      if (err instanceof SectionMoveError) return res.status(400).json({ message: err.message });
      throw err;
    }

    // Same sort-only type the per-clip start PATCHes logged when a section drag
    // rewrote every clip; one row per drag now.
    const sectionReorderActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'timeline-reordered',
      description: `${sectionReorderActor} reordered sections on the timeline`,
      timestamp: Date.now(),
      author: sectionReorderActor,
    }).catch(console.error);

    res.json(getSongSections(songId));
  });

  // The section-end handle on the timeline. `baseLength` is the section's length in
  // whole beats (1–4096), or null for fit to content; it adds empty space at the end of
  // the section, and every later section slides on every track. A value at or below
  // what the content needs now is stored as NULL rather than refused — a bandmate may
  // have added content since the drag started (setSongSectionBaseLength). 400 for a bad
  // body or a section with no row; 409 when the section has no timeline clips (it
  // isn't on the timeline any more). No clip moves; a stored length uses up the
  // overhangs it covers completely (tail_seconds, setSongSectionBaseLength), a null one
  // never touches them. Returns the song's song_sections rows, like the order route.
  app.put("/api/songs/:songId/sections/base-length", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const parsed = parseSectionBaseLengthBody(req.body);
    if (!parsed.ok) return res.status(400).json({ message: parsed.message });
    const { section, baseLength } = parsed.value;
    try {
      setSongSectionBaseLength(songId, section, baseLength);
    } catch (err) {
      if (err instanceof SectionBaseLengthError) return res.status(400).json({ message: err.message });
      if (err instanceof SectionBaseLengthNotOnTimelineError) return res.status(409).json({ message: err.message });
      throw err;
    }

    // Sort-only, like timeline-reordered: bumps the song in "Your Songs", never a feed row.
    const sectionLengthActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'section-length-changed',
      description: `${sectionLengthActor} changed the length of ${section} on the timeline`,
      timestamp: Date.now(),
      author: sectionLengthActor,
    }).catch(console.error);

    res.json(getSongSections(songId));
  });

  // Atomic song-wide section creation: inserts one ideas row per active track in a
  // single transaction, sortOrder computed once, full name-uniqueness check (active or hidden).
  app.post("/api/songs/:songId/sections", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const { sectionName } = req.body as { sectionName?: string };
    if (!sectionName?.trim()) return res.status(400).json({ message: "sectionName required" });
    const name = sectionName.trim();

    // 1. All active tracks for this song.
    const activeTracks = db.select().from(instrumentTracks)
      .where(and(eq(instrumentTracks.songId, songId), eq(instrumentTracks.active, true)))
      .all();
    if (!activeTracks.length) return res.status(400).json({ message: "No active tracks found for this song." });

    // 2. Uniqueness check — active OR hidden — across every active track.
    const trackIds = activeTracks.map(t => t.id);
    const existingIdeas = db.select().from(ideas).where(inArray(ideas.trackId, trackIds)).all();
    const existingIdea = existingIdeas.find(
      i => i.sectionName.toLowerCase() === name.toLowerCase()
    );
    if (existingIdea) {
      const hint = existingIdea.active
        ? `A section named "${name}" already exists in this song.`
        : `A section named "${name}" already exists. It's currently hidden — you can restore it from the Add Section dialog's restore option.`;
      return res.status(409).json({ message: hint });
    }

    // 3. Shared sortOrder: MAX across all ideas on these tracks + 1.
    const maxOrderRow = db.select({ val: max(ideas.sortOrder) })
      .from(ideas)
      .where(inArray(ideas.trackId, trackIds))
      .get();
    const nextSortOrder = (maxOrderRow?.val ?? -1) + 1;

    // 4. Insert one ideas row per track in a single transaction (UNIQUE index is the final backstop).
    const insertTxn = sqlite.transaction((): typeof ideas.$inferSelect[] => {
      const created: typeof ideas.$inferSelect[] = [];
      for (const track of activeTracks) {
        const id = randomUUID();
        db.insert(ideas).values({
          id,
          trackId: track.id,
          name: `${track.name} ${name}`,
          sectionName: name,
          sortOrder: nextSortOrder,
          active: true,
        }).run();
        created.push(db.select().from(ideas).where(eq(ideas.id, id)).get()!);
      }
      ensureSongSection(songId, name);
      return created;
    });

    let createdIdeas: typeof ideas.$inferSelect[];
    try {
      createdIdeas = insertTxn();
    } catch (err: any) {
      if (err?.message?.includes('UNIQUE constraint failed')) {
        return res.status(409).json({ message: `A section named "${name}" already exists in this song.` });
      }
      throw err;
    }

    // 5. Production tasks — outside the transaction (uses onConflictDoNothing).
    for (const track of activeTracks) {
      insertProductionTaskForSection({ songId, trackId: track.id, instrument: track.name, sectionName: name });
    }

    // 6. Activity log (no dedup needed — single endpoint call per user action).
    const sectionAddedSong = await storage.getSongById(songId);
    if (sectionAddedSong?.type !== 'idea') {
      const actor = req.session.userId
        ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
        : 'Someone';
      storage.logActivity({
        id: randomUUID(),
        songId,
        type: 'section-added',
        description: `${actor} added section ${name}`,
        timestamp: Date.now(),
        sectionName: name,
        author: actor,
      }).catch(console.error);
    }

    res.status(201).json({ sectionName: name, ideas: createdIdeas });
  });

  app.delete("/api/songs/:songId/sections/:sectionName", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const decodedSection = decodeURIComponent(req.params.sectionName as string);
    console.log('[route deleteSection] songId:', songId, 'sectionName:', decodedSection);
    const sectionDeletedActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    const deleteSectionResult = await storage.deleteSection(songId, decodedSection);
    console.log('[route deleteSection] deleteSection returned:', deleteSectionResult);

    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'section-deleted',
      description: `${sectionDeletedActor} deleted section ${decodedSection}`,
      timestamp: Date.now(),
      sectionName: decodedSection,
      author: sectionDeletedActor,
    }).catch(console.error);

    res.status(204).send();
  });

  // Song-wide section restore: reactivate hidden ideas for every active track, and
  // backfill missing ideas+tasks for tracks added after the section was hidden.
  // Song-wide section hide — Production Tracker's Remove Section. Hides the section on
  // every active track (same per-idea hideIdea as PATCH /api/ideas/:ideaId, so each
  // track's timeline copies go too) and logs ONE 'section-hidden' row for the action
  // instead of an 'idea-hidden' row per track. Restorable through /sections/restore.
  // Not 'section-deleted': that type belongs to the permanent song-wide delete.
  app.post("/api/songs/:songId/sections/hide", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const { sectionName } = req.body as { sectionName?: string };
    if (!sectionName) return res.status(400).json({ message: "sectionName required" });

    const toHide = db.select({ id: ideas.id })
      .from(ideas)
      .innerJoin(instrumentTracks, and(eq(ideas.trackId, instrumentTracks.id), eq(instrumentTracks.active, true)))
      .where(and(eq(instrumentTracks.songId, songId), eq(ideas.sectionName, sectionName), eq(ideas.active, true)))
      .all();
    if (!toHide.length) return res.status(404).json({ message: "Section not found" });
    for (const { id } of toHide) await storage.hideIdea(id);

    const hideSectionActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'section-hidden',
      description: `${hideSectionActor} removed section ${sectionName} from all tracks`,
      timestamp: Date.now(),
      sectionName,
      author: hideSectionActor,
    }).catch(console.error);

    res.status(200).json({ ok: true, hidden: toHide.length });
  });

  app.post("/api/songs/:songId/sections/restore", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const { sectionName } = req.body as { sectionName?: string };
    if (!sectionName) return res.status(400).json({ message: "sectionName required" });

    const activeTracks = db
      .select()
      .from(instrumentTracks)
      .where(and(eq(instrumentTracks.songId, songId), eq(instrumentTracks.active, true)))
      .all();

    const restoreSectionActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    // The section's position: its sortOrder on the song's other tracks (the lowest if
    // they differ), for a track that never had this section. Read before any insert.
    const sectionSortOrder = db.select({ minOrder: min(ideas.sortOrder) })
      .from(ideas)
      .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
      .where(and(eq(instrumentTracks.songId, songId), eq(ideas.sectionName, sectionName)))
      .get()?.minOrder ?? null;

    // Ideas actually brought back, for the task recompute after the loop.
    const restored: { track: InstrumentTrack; ideaId: string }[] = [];
    for (const track of activeTracks) {
      const existing = db
        .select()
        .from(ideas)
        .where(and(eq(ideas.trackId, track.id), eq(ideas.sectionName, sectionName)))
        .get();

      if (existing) {
        // Only touch an idea that was actually hidden — an active one is left alone.
        if (!existing.active) {
          db.update(ideas).set({ active: true }).where(eq(ideas.id, existing.id)).run();
          restored.push({ track, ideaId: existing.id });
        }
      } else {
        // Track was added after this section was hidden — create idea + task, at the
        // section's position on the other tracks (fallback: end of this track's list).
        const { cnt } = db.select({ cnt: count() }).from(ideas).where(eq(ideas.trackId, track.id)).get() ?? { cnt: 0 };
        await storage.createIdea({
          id: randomUUID(),
          trackId: track.id,
          name: `${track.name} ${sectionName}`,
          sectionName,
          sortOrder: sectionSortOrder ?? cnt,
        });
        insertProductionTaskForSection({ songId, trackId: track.id, instrument: track.name, sectionName });
      }
    }

    for (const { track, ideaId } of restored) {
      try {
        await applyTaskAfterRestore(track, sectionName, ideaId, restoreSectionActor);
      } catch (err) {
        console.error("[sections/restore] failed to recompute task:", err);
      }
    }
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'section-restored',
      description: `${restoreSectionActor} restored section ${sectionName} on all tracks`,
      timestamp: Date.now(),
      sectionName,
      author: restoreSectionActor,
    }).catch(console.error);

    res.status(200).json({ ok: true });
  });

  // ─── Timeline ───────────────────────────────────────────────────────────────

  app.get("/api/songs/:id/timeline", requireBand, async (req, res) => {
    const id = req.params.id as string;
    if (!assertSongOwned(req, res, id)) return;
    await storage.bootstrapDefaultSong();
    const [tracks, song] = await Promise.all([
      storage.getTimelineTracks(id),
      storage.getSongById(id),
    ]);
    // Tempo and time signature ride on this poll so a bandmate's change reaches an
    // open timeline (Timeline follows changes in these, not their values).
    res.json({
      songName: song?.name ?? 'Untitled',
      bpm: song?.bpm ?? null,
      timeSignature: song?.timeSignature ?? null,
      // Who made the latest change of each (null if none), for the bandmate toast.
      ...latestTempoAuthors(id),
      tracks,
    });
  });

  // The optional `placement` body field of the two routes that create a timeline clip:
  // { before?: string | null, after?: string | null }. Anything malformed is treated as
  // no hint (the end rule) rather than rejected.
  function parsePlacementHint(raw: unknown): SectionPlacementHint | null {
    if (!raw || typeof raw !== "object") return null;
    const { before, after } = raw as { before?: unknown; after?: unknown };
    const nameOrNull = (v: unknown) => (typeof v === "string" ? v : null);
    return { before: nameOrNull(before), after: nameOrNull(after) };
  }

  // The optional `pushed` body field of POST /api/tracks/:trackId/clips:
  // [{ id, sectionOffset }], the later clips a gap drop pushes along. Returns the list,
  // or an error message (400) for anything that isn't an array of distinct string ids
  // with finite offsets.
  function parsePushedClips(raw: unknown): { id: string; sectionOffset: number }[] | string {
    if (!Array.isArray(raw)) return "pushed must be an array";
    const pushed: { id: string; sectionOffset: number }[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const id = item?.id;
      const sectionOffset = item?.sectionOffset;
      if (typeof id !== 'string' || !id) return "Every pushed clip needs an id";
      if (seen.has(id)) return "A clip appears more than once";
      if (typeof sectionOffset !== 'number' || !Number.isFinite(sectionOffset)) {
        return "sectionOffset must be a finite number of seconds";
      }
      seen.add(id);
      pushed.push({ id, sectionOffset });
    }
    return pushed;
  }

  // Creates a timeline clip. Every sectioned (non-full-take) clip is saved through
  // insertTimelineClipWithPushes, so an overlap with another clip on its track in its
  // section → 409 and nothing is written, with or without `pushed`. With `pushed` in
  // the body (a version drop, even an empty list), the new clip needs an explicit
  // section and sectionOffset, and the pushed clips' new offsets are saved in the same
  // transaction: any pushed clip it won't move → 404 / 400, a pickup limit → 400. The
  // pushes add no feed row of their own. A legacy full take is never checked.
  app.post("/api/tracks/:trackId/clips", requireBand, async (req, res) => {
    const trackId = req.params.trackId as string;
    const trackSongIdVal = trackSongId(trackId);
    if (!trackSongIdVal || !assertSongOwned(req, res, trackSongIdVal)) return;
    // tailSeconds is never taken from the client: a new clip is always 0.
    const { pushed: rawPushed, tailSeconds: _ignoredTail, ...body } = req.body ?? {};
    const hasPushed = req.body != null && typeof req.body === 'object' && 'pushed' in req.body;
    const parsed = insertTimelineClipSchema.safeParse({
      ...body,
      trackId,
    });
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }
    // A new clip never starts as a pickup (file drops never make one): a sent
    // sectionOffset must be a finite number, 0 or more.
    const sentOffset = parsed.data.sectionOffset;
    if (sentOffset != null && (typeof sentOffset !== 'number' || !Number.isFinite(sentOffset) || sentOffset < 0)) {
      return res.status(400).json({ message: "sectionOffset must be a finite number of seconds, 0 or more" });
    }
    let pushed: { id: string; sectionOffset: number }[] | null = null;
    if (hasPushed) {
      const result = parsePushedClips(rawPushed);
      if (typeof result === 'string') return res.status(400).json({ message: result });
      if (sentOffset == null || !parsed.data.sectionName || parsed.data.isFullTake) {
        return res.status(400).json({ message: "A clip sent with pushed clips needs a section and a sectionOffset" });
      }
      pushed = result;
    }
    // A sectioned clip sent with no sectionOffset is appended to the end of this
    // track's section (trimmed lengths), the same rule as Place on Timeline. A
    // sectioned clip's start cache always comes from the layout.
    const sectioned = !!parsed.data.sectionName && !parsed.data.isFullTake;
    if (sectioned && parsed.data.sectionOffset == null) {
      parsed.data.sectionOffset = sectionAppendOffset(trackId, parsed.data.sectionName!);
    }
    // `placement` ({ before, after }: the timeline sections the drop landed between) is
    // used only when this is the section's first non-full-take clip — see
    // placeSectionInArrangement. Missing or unusable → the end rule.
    const hint = parsePlacementHint(req.body?.placement);
    let clip;
    if (sectioned) {
      try {
        clip = insertTimelineClipWithPushes(trackSongIdVal, parsed.data, pushed ?? [], hint);
      } catch (err) {
        if (err instanceof PushedClipError) return res.status(err.status).json({ message: err.message });
        if (err instanceof PickupLimitError || err instanceof TailLimitError) return res.status(400).json({ message: err.message });
        if (err instanceof TimelineOverlapError) {
          const trackName = db.select({ name: instrumentTracks.name }).from(instrumentTracks)
            .where(eq(instrumentTracks.id, trackId)).get()?.name ?? 'a track';
          return res.status(409).json({ message: `Clips would overlap on ${trackName} › ${err.sectionName}.` });
        }
        throw err;
      }
    } else {
      clip = insertTimelineClipPlaced(trackSongIdVal, parsed.data, hint);
    }

    // If there's already a final bucket clip for this track+section, mark the new timeline clip final too
    if (clip.sectionName) {
      const idea = db.select().from(ideas)
        .where(and(eq(ideas.trackId, trackId), eq(ideas.sectionName, clip.sectionName)))
        .get();
      if (idea) {
        const matchingBucketClip = db.select().from(clips)
          .where(and(eq(clips.ideaId, idea.id), eq(clips.name, clip.name)))
          .get();
        if (matchingBucketClip?.isFinal === true) {
          clip = (await storage.updateTimelineClip(clip.id, { isFinal: true })) ?? clip;
        }
      }
    }

    // Log activity + reconcile task status after placement
    if (clip.sectionName) {
      const clipAddedActor = req.session.userId
        ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
        : 'Someone';

      try {
        const addTrack = db.select().from(instrumentTracks)
          .where(eq(instrumentTracks.id, trackId))
          .get();
        if (addTrack) {
          storage.logActivity({
            id: randomUUID(),
            songId: addTrack.songId,
            type: 'clip-added-to-timeline',
            description: `${clipAddedActor} placed ${clip.name} on the timeline in ${addTrack.name} — ${clip.sectionName}`,
            timestamp: Date.now(),
            instrument: addTrack.name,
            sectionName: clip.sectionName,
            author: clipAddedActor,
          }).catch(console.error);
        }
      } catch (err) {
        console.error("[timeline clip add] failed to log activity:", err);
      }

      // Reconcile task status (subsumes todo→in-progress since ≥1 clip now exists)
      try {
        await reconcileSectionTaskStatus(
          trackId,
          clip.sectionName,
          clipAddedActor,
        );
      } catch (err) {
        console.error("[timeline clip add] failed to reconcile task status:", err);
      }
    }

    res.status(201).json(clip);
  });

  // Many timeline clips' section offsets in one save — a clip drag that pushes others
  // along, or a re-pack after an insert or remove (patchChangedOffsets in Timeline.tsx).
  // Body: { clips: [{ id, sectionOffset, tailSeconds? }] }. Every id must be a
  // sectioned (non-full-take) clip on this song, so in the session's band; any other id
  // refuses the whole request (404). Offsets must be finite; a negative one is a pickup.
  // tailSeconds (the overhang) is optional: omitted keeps the stored tail (pushed clips,
  // old tabs); sent, it must be finite and ≥ 0 (400). All writes go in one transaction,
  // then every track + section touched is checked for overlapping clips (trimmed
  // lengths) — 409 — every written offset against the pickup limits in the layout after
  // the whole batch — 400 — and every sent tail (shorter than the clip, > 0 only on the
  // last clip on its track in its section, and that clip's tail cut may not grow) — 400
  // (setTimelineClipOffsets); any refusal rolls the whole save back. Items without a
  // tail aren't cut-checked: the layout cuts their stored tail.
  // One sort-only timeline-reordered feed row per request. Returns the updated clips.
  app.put("/api/songs/:songId/timeline-clips/offsets", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const body = req.body?.clips;
    if (!Array.isArray(body)) return res.status(400).json({ message: "clips must be an array" });
    const updates: { id: string; sectionOffset: number; tailSeconds?: number }[] = [];
    const seen = new Set<string>();
    for (const item of body) {
      const id = item?.id;
      const sectionOffset = item?.sectionOffset;
      if (typeof id !== 'string' || !id) return res.status(400).json({ message: "Every clip needs an id" });
      if (seen.has(id)) return res.status(400).json({ message: "A clip appears more than once" });
      if (typeof sectionOffset !== 'number' || !Number.isFinite(sectionOffset)) {
        return res.status(400).json({ message: "sectionOffset must be a finite number of seconds" });
      }
      const hasTail = item != null && typeof item === 'object' && 'tailSeconds' in item;
      const tailSeconds = hasTail ? item.tailSeconds : undefined;
      if (hasTail && (typeof tailSeconds !== 'number' || !Number.isFinite(tailSeconds) || tailSeconds < 0)) {
        return res.status(400).json({ message: "tailSeconds must be a finite number of seconds, 0 or more" });
      }
      seen.add(id);
      updates.push(hasTail ? { id, sectionOffset, tailSeconds } : { id, sectionOffset });
    }
    if (updates.length === 0) return res.json([]);

    const ids = updates.map((u) => u.id);
    const rows = db.select({
      id: timelineClips.id,
      trackId: timelineClips.trackId,
      sectionName: timelineClips.sectionName,
      isFullTake: timelineClips.isFullTake,
      songId: instrumentTracks.songId,
      trackName: instrumentTracks.name,
    })
      .from(timelineClips)
      .innerJoin(instrumentTracks, eq(timelineClips.trackId, instrumentTracks.id))
      .where(inArray(timelineClips.id, ids))
      .all();
    if (rows.length !== ids.length || rows.some((r) => r.songId !== songId)) {
      return res.status(404).json({ message: "Not found" });
    }
    if (rows.some((r) => r.isFullTake || !r.sectionName)) {
      return res.status(400).json({ message: "Only clips in a section have a section offset" });
    }

    let updated;
    try {
      updated = setTimelineClipOffsets(songId, updates);
    } catch (err) {
      if (err instanceof PickupLimitError || err instanceof TailLimitError) return res.status(400).json({ message: err.message });
      if (err instanceof TimelineOverlapError) {
        const trackName = rows.find((r) => r.trackId === err.trackId)?.trackName ?? 'a track';
        return res.status(409).json({ message: `Clips would overlap on ${trackName} › ${err.sectionName}.` });
      }
      throw err;
    }

    const actor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    const first = rows[0];
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'timeline-reordered',
      description: `${actor} reordered clips on ${first.trackName}`,
      timestamp: Date.now(),
      instrument: first.trackName,
      sectionName: first.sectionName ?? undefined,
      author: actor,
    }).catch(console.error);

    res.json(updated);
  });

  // Every field a client caller of PATCH /api/timeline-clips/:id sends:
  //   patchChangedOffsets (Timeline.tsx)   sectionOffset (now sent through PUT
  //                                         /api/songs/:songId/timeline-clips/offsets)
  //   replace event handler (Timeline.tsx) name, type, color, src
  //   mark final (Clip.tsx)                 isFinal
  //   performReplace (Clip.tsx)            name, src, duration, type, color, trimStart,
  //                                         trimEnd, bucketClipId (trimStart 0 / trimEnd
  //                                         null; the route may then cut trimEnd short)
  const TIMELINE_CLIP_PATCH_FIELDS = [
    'name', 'type', 'color', 'src', 'duration', 'trimStart', 'trimEnd', 'bucketClipId', 'isFinal', 'sectionOffset',
  ] as const;

  app.patch("/api/timeline-clips/:id", requireBand, async (req, res) => {
    const clipId = req.params.id as string;
    const tclipSongId = timelineClipSongId(clipId);
    if (!tclipSongId || !assertSongOwned(req, res, tclipSongId)) return;
    // Only the fields the client actually sends are written (TIMELINE_CLIP_PATCH_FIELDS);
    // anything else in the body — `author`, `start`, `trackId`, … — is ignored. start is
    // never written from the client: a sectioned clip's position comes from the layout.
    const clipUpdates: Partial<InsertTimelineClip> = {};
    for (const key of TIMELINE_CLIP_PATCH_FIELDS) {
      if (req.body && key in req.body) (clipUpdates as Record<string, unknown>)[key] = req.body[key];
    }
    const timelineClipActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    const existingClip = db.select().from(timelineClips).where(eq(timelineClips.id, clipId)).get();
    if (!existingClip) return res.status(404).json({ message: "Clip not found" });
    // A new sectionOffset must be finite, stay within the pickup limits (a negative
    // offset is a pickup: no earlier than its left limit, or its own current offset if
    // that's further left — 400; it may end before the downbeat), and must not
    // make the clip overlap another clip on its track in its section (409), all with
    // the length this same request leaves it.
    if ('sectionOffset' in clipUpdates) {
      const offset = clipUpdates.sectionOffset;
      if (typeof offset !== 'number' || !Number.isFinite(offset)) {
        return res.status(400).json({ message: "sectionOffset must be a finite number of seconds" });
      }
      if ((!existingClip.sectionName || existingClip.isFullTake) && offset < 0) {
        return res.status(400).json({ message: "Only clips in a section can be pickups" });
      }
      if (existingClip.sectionName && !existingClip.isFullTake) {
        const after = toPlacementClip({
          id: existingClip.id,
          sectionOffset: offset,
          duration: typeof clipUpdates.duration === 'number' ? clipUpdates.duration : existingClip.duration,
          trimStart: typeof clipUpdates.trimStart === 'number' ? clipUpdates.trimStart : existingClip.trimStart,
          trimEnd: 'trimEnd' in clipUpdates ? (clipUpdates.trimEnd ?? null) : existingClip.trimEnd,
        });
        const pickupError = pickupOffsetError(
          offset, existingClip.sectionOffset ?? 0,
          offset < 0 ? songPickupLeftLimit(tclipSongId, existingClip.trackId, existingClip.sectionName) : 0,
        );
        if (pickupError) return res.status(400).json({ message: pickupError });
        const siblings = sectionPlacementClips(existingClip.trackId, existingClip.sectionName)
          .filter((c) => c.id !== existingClip.id);
        if (findOverlap([...siblings, after])) {
          return res.status(409).json({ message: "That position would overlap another clip in this section." });
        }
      }
    }
    // Compute isReplace before the update so we can use existingClip.name in the isFinal block below.
    const isReplace = typeof clipUpdates.name === 'string' && typeof clipUpdates.src === 'string'
      && clipUpdates.name !== existingClip.name;
    // For Replace: derive isFinal from the bucket clip's current state via bucketClipId rather than
    // trusting the client. Uses current DB value (not stale from when the replacement menu opened).
    if (isReplace && clipUpdates.bucketClipId) {
      const bucketClip = db.select().from(clips).where(eq(clips.id, clipUpdates.bucketClipId as string)).get();
      clipUpdates.isFinal = bucketClip?.isFinal ?? false;
    }
    // Replace changes duration and resets trim. The clip keeps its section and
    // section_offset and the clips after it never move; if the new length would run
    // into the next clip it is cut short there (updateTimelineClipKeepingSpot).
    const changesLength = 'duration' in clipUpdates || 'trimStart' in clipUpdates || 'trimEnd' in clipUpdates;
    // A new section offset on a sectioned clip keeps its stored tail (tailSeconds isn't
    // on the whitelist) and may not grow its tail cut (withTailCutCheck → 400), so this
    // route can't push an overhanging clip further into the next clip.
    const checksTail = 'sectionOffset' in clipUpdates && !!existingClip.sectionName && !existingClip.isFullTake;
    let clip: typeof existingClip | undefined;
    try {
      if (Object.keys(clipUpdates).length === 0) {
        clip = existingClip;
      } else if (checksTail) {
        clip = withTailCutCheck(tclipSongId, clipId, () => {
          if (changesLength) return updateTimelineClipKeepingSpot(clipId, clipUpdates);
          db.update(timelineClips).set(clipUpdates).where(eq(timelineClips.id, clipId)).run();
          return db.select().from(timelineClips).where(eq(timelineClips.id, clipId)).get();
        });
      } else {
        clip = changesLength
          ? updateTimelineClipKeepingSpot(clipId, clipUpdates)
          : await storage.updateTimelineClip(clipId, clipUpdates);
      }
    } catch (err) {
      if (err instanceof TailLimitError) return res.status(400).json({ message: err.message });
      if (err instanceof TimelineOverlapError) {
        return res.status(409).json({ message: "That would overlap another clip in this section." });
      }
      if (err instanceof ReplaceTooShortError) return res.status(409).json({ message: err.message });
      if (err instanceof TrimValidationError) return res.status(400).json({ message: err.message });
      throw err;
    }
    if (!clip) return res.status(404).json({ message: "Clip not found" });

    const isFinal = clipUpdates.isFinal;
    if (isFinal === true || isFinal === false) {
      try {
        // Sync isFinal to the corresponding bucket clip so it persists across reloads.
        // Skipped during Replace: performReplace always sends isFinal:false as a mechanical reset
        // ("new/replaced clips start non-final"), not as a user decision to unmark a version.
        // Running this after the rename would use clip.name (the replacement's name) and strip
        // isFinal from the replacement's own bucket clip — the bug this gate fixes.
        if (clip.sectionName && !isReplace) {
          await storage.syncFinalClipFromTimeline(clip.trackId, clip.sectionName, clip.name, isFinal);
        }

        if (isFinal === true) {
          // Same-name rule: mark all same-name timeline clips on this track as final
          db.update(timelineClips).set({ isFinal: true })
            .where(and(eq(timelineClips.trackId, clip.trackId), eq(timelineClips.name, clip.name)))
            .run();
        } else {
          // Same-name rule: clear isFinal on all same-name clips on this track
          db.update(timelineClips).set({ isFinal: false })
            .where(and(eq(timelineClips.trackId, clip.trackId), eq(timelineClips.name, clip.name)))
            .run();
        }

        // One feed row for the user's action, naming the clip — not for Replace, whose
        // isFinal:false is a mechanical reset, and only when the value changed. The task
        // outcome reconcile logs is then sort-only.
        const finalChanged = !isReplace && existingClip.isFinal !== isFinal;
        if (finalChanged) {
          const finalTrack = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, clip.trackId)).get();
          if (finalTrack) {
            storage.logActivity({
              id: randomUUID(),
              songId: finalTrack.songId,
              type: isFinal ? 'clip-final-set' : 'clip-final-cleared',
              description: `${timelineClipActor} ${isFinal ? 'marked' : 'unmarked'} ${clip.name} as Final`,
              timestamp: Date.now(),
              instrument: finalTrack.name,
              sectionName: clip.sectionName ?? undefined,
              author: timelineClipActor,
              clipId: clip.bucketClipId ?? undefined,
            }).catch(console.error);
          }
        }

        // Reconcile task status from the full section state
        if (clip.sectionName) {
          await reconcileSectionTaskStatus(
            clip.trackId,
            clip.sectionName,
            timelineClipActor,
            finalChanged,
          );
        }
      } catch (err) {
        console.error("[timeline-clip isFinal] failed to sync task status:", err);
      }
    }

    // Log clip-replaced activity when name+src both change (= replace operation from Replace submenu)
    if (isReplace && clip.sectionName) {
      try {
        const replaceTrack = db.select().from(instrumentTracks)
          .where(eq(instrumentTracks.id, clip.trackId))
          .get();
        if (replaceTrack) {
          storage.logActivity({
            id: randomUUID(),
            songId: replaceTrack.songId,
            type: 'clip-replaced',
            description: `${timelineClipActor} replaced ${existingClip.name} with ${clip.name} in ${replaceTrack.name} — ${clip.sectionName}`,
            timestamp: Date.now(),
            instrument: replaceTrack.name,
            sectionName: clip.sectionName,
            author: timelineClipActor,
          }).catch(console.error);
        }
      } catch (err) {
        console.error("[timeline-clip replace] failed to log activity:", err);
      }
    }

    // Log timeline-reordered for plain position updates (a clip reorder or insert
    // inside a section rewrites sectionOffset). isFinal and replace branches already
    // have their own logActivity calls above.
    const isFinalUpdate = clipUpdates.isFinal === true || clipUpdates.isFinal === false;
    if ('sectionOffset' in clipUpdates && !isFinalUpdate && !isReplace) {
      try {
        const reorderTrack = db.select().from(instrumentTracks)
          .where(eq(instrumentTracks.id, clip.trackId))
          .get();
        if (reorderTrack) {
          // A single drag reorder PATCHes every sibling clip whose start shifted (see
          // "API calls after mutations" in client/src/components/daw/CLAUDE.md — one
          // PATCH per shifted clip), so dedupe on songId+type+instrument+sectionName
          // within a 5-second window — same pattern as section-added's dedup at
          // POST /api/tracks/:trackId/ideas — to collapse the whole burst to one row.
          const fiveSecondsAgo = Date.now() - 5000;
          const recentReorder = db.select().from(activityLog)
            .where(and(
              eq(activityLog.songId, reorderTrack.songId),
              eq(activityLog.type, 'timeline-reordered'),
              eq(activityLog.instrument, reorderTrack.name),
              clip.sectionName
                ? eq(activityLog.sectionName, clip.sectionName)
                : isNull(activityLog.sectionName),
              gte(activityLog.timestamp, fiveSecondsAgo)
            ))
            .get();
          if (!recentReorder) {
            storage.logActivity({
              id: randomUUID(),
              songId: reorderTrack.songId,
              type: 'timeline-reordered',
              description: `${timelineClipActor} reordered clips on ${reorderTrack.name}`,
              timestamp: Date.now(),
              instrument: reorderTrack.name,
              sectionName: clip.sectionName ?? undefined,
              author: timelineClipActor,
            }).catch(console.error);
          }
        }
      } catch (err) {
        console.error("[timeline-clip reorder] failed to log activity:", err);
      }
    }

    res.json(clip);
  });

  app.delete("/api/timeline-clips/:id", requireBand, async (req, res) => {
    const clipId = req.params.id as string;
    const tclipSongId = timelineClipSongId(clipId);
    if (!tclipSongId || !assertSongOwned(req, res, tclipSongId)) return;
    const clipToRemove = db.select().from(timelineClips).where(eq(timelineClips.id, clipId)).get();
    const clipRemovedActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    await storage.deleteTimelineClip(clipId);
    if (clipToRemove) {
      const track = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, clipToRemove.trackId)).get();
      if (track) {
        storage.logActivity({
          id: randomUUID(),
          songId: track.songId,
          type: 'clip-removed-from-timeline',
          description: `${clipRemovedActor} removed ${clipToRemove.name} from the timeline in ${track.name} — ${clipToRemove.sectionName}`,
          timestamp: Date.now(),
          instrument: track.name,
          sectionName: clipToRemove.sectionName ?? undefined,
          author: clipRemovedActor,
        }).catch(console.error);
      }
      // Reconcile task status now that a clip has been removed from the section
      if (clipToRemove.sectionName) {
        await reconcileSectionTaskStatus(
          clipToRemove.trackId,
          clipToRemove.sectionName,
          clipRemovedActor,
        ).catch(err => console.error("[timeline clip delete] failed to reconcile task status:", err));
      }
    }
    res.status(204).send();
  });

  app.patch("/api/timeline-clips/:id/trim", requireBand, async (req, res) => {
    const clipId = req.params.id as string;
    const tclipSongId = timelineClipSongId(clipId);
    if (!tclipSongId || !assertSongOwned(req, res, tclipSongId)) return;
    const { trimStart, trimEnd, allowOverhang } = req.body ?? {};
    if (typeof trimStart !== 'number' || (trimEnd !== null && trimEnd !== undefined && typeof trimEnd !== 'number')) {
      return res.status(400).json({ message: "trimStart must be a number; trimEnd must be a number or null" });
    }
    if (allowOverhang !== undefined && typeof allowOverhang !== 'boolean') {
      return res.status(400).json({ message: "allowOverhang must be true or false" });
    }
    // Trim, and the clip's own section_offset moved by the trimStart change (the server
    // works it out; an offset in the body is ignored). Neighbours never move; an
    // overlap is refused (writeTimelineClipTrim). The clip's tail follows the overhang
    // rule (step 4h2b): an overhanging clip keeps hanging over, any other clip gets 0,
    // unless allowOverhang (Option, from the client) — last clip in its section only.
    let clip;
    try {
      clip = writeTimelineClipTrim(clipId, trimStart, trimEnd ?? null, { allowOverhang: allowOverhang === true });
    } catch (err) {
      if (err instanceof TrimValidationError || err instanceof TailLimitError) return res.status(400).json({ message: err.message });
      if (err instanceof TimelineOverlapError) {
        return res.status(409).json({ message: "That trim would overlap another clip in this section." });
      }
      throw err;
    }
    if (!clip) return res.status(404).json({ message: "Clip not found" });

    const trimActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    const trimTrack = db.select().from(instrumentTracks)
      .where(eq(instrumentTracks.id, clip.trackId))
      .get();
    if (trimTrack) {
      storage.logActivity({
        id: randomUUID(),
        songId: trimTrack.songId,
        type: 'clip-trim-adjusted',
        description: `${trimActor} trimmed ${clip.name} in ${trimTrack.name}`,
        timestamp: Date.now(),
        instrument: trimTrack.name,
        sectionName: clip.sectionName ?? undefined,
        author: trimActor,
      }).catch(console.error);
    }

    res.json(clip);
  });

  app.post("/api/timeline-clips/apply-trim-to-instances", requireBand, async (req, res) => {
    const { trackId, name, trimStart, trimEnd } = req.body;
    if (!trackId || !name || typeof trimStart !== 'number' || !Number.isFinite(trimStart) || trimStart < 0) {
      return res.status(400).json({ message: "trackId, name, and trimStart (0 or more) are required" });
    }
    if (trimEnd !== null && trimEnd !== undefined && (typeof trimEnd !== 'number' || !Number.isFinite(trimEnd) || trimEnd <= trimStart)) {
      return res.status(400).json({ message: "trimEnd must be a number after trimStart, or null" });
    }
    const trackSongIdVal = trackSongId(trackId);
    if (!trackSongIdVal || !assertSongOwned(req, res, trackSongIdVal)) return;
    // Each instance is clamped at its own neighbours and to the minimum clip length;
    // `instances` says which were clamped and which were skipped (no room for the
    // minimum without overlapping a neighbour), and the counts sum them up.
    const instances = applyTrimToInstances(trackId, name, trimStart, trimEnd ?? null);

    const applyTrimActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    const applyTrimTrack = db.select().from(instrumentTracks)
      .where(eq(instrumentTracks.id, trackId))
      .get();
    if (applyTrimTrack) {
      storage.logActivity({
        id: randomUUID(),
        songId: applyTrimTrack.songId,
        type: 'clip-trim-applied-to-instances',
        description: `${applyTrimActor} applied trim to all instances of ${name} in ${applyTrimTrack.name}`,
        timestamp: Date.now(),
        instrument: applyTrimTrack.name,
        author: applyTrimActor,
      }).catch(console.error);
    }

    res.json({
      ok: true,
      instances,
      clamped: instances.filter((i) => i.clamped && !i.skipped).length,
      skipped: instances.filter((i) => i.skipped).length,
    });
  });

  app.get("/api/timeline-clips/:id/replacements", requireBand, async (req, res) => {
    const clipId = req.params.id as string;
    const tclipSongId = timelineClipSongId(clipId);
    if (!tclipSongId || !assertSongOwned(req, res, tclipSongId)) return;
    const clip = db.select().from(timelineClips).where(eq(timelineClips.id, clipId)).get();
    if (!clip || !clip.sectionName) return res.json([]);

    const idea = db.select().from(ideas)
      .where(and(eq(ideas.trackId, clip.trackId), eq(ideas.sectionName, clip.sectionName)))
      .get();
    if (!idea) return res.json([]);

    const replacements = db.select({
      id: clips.id,
      name: clips.name,
      duration: clips.duration,
      src: clips.src,
      isFinal: clips.isFinal,
      createdAt: clips.createdAt,
    })
      .from(clips)
      .where(and(eq(clips.ideaId, idea.id), ne(clips.name, clip.name)))
      .orderBy(asc(clips.createdAt))
      .all();

    res.json(replacements);
  });

  app.get("/api/songs/:songId/timeline-has-finals", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const hasFinals = await storage.timelineHasFinals(songId);
    res.json({ hasFinals });
  });

  app.delete("/api/songs/:songId/timeline-clips/non-final", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    await storage.deleteNonFinalTimelineClips(songId);

    const nonFinalActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'timeline-cleared',
      description: `${nonFinalActor} cleared non-final clips from the timeline`,
      timestamp: Date.now(),
      author: nonFinalActor,
    }).catch(console.error);

    res.status(204).send();
  });

  // ─── Bucket ─────────────────────────────────────────────────────────────────

  /** GET /api/songs/:id/bucket — full bucket tree: tracks → ideas → clips */
  app.get("/api/songs/:id/bucket", requireBand, async (req, res) => {
    const id = req.params.id as string;
    if (!assertSongOwned(req, res, id)) return;
    await storage.bootstrapDefaultSong();
    await storage.ensureIdeaDefaultFolder(id);
    const bucket = await storage.getBucket(id, req.session.userId);
    res.json(bucket);
  });

  /** POST /api/ideas/:ideaId/view — mark a bucket idea folder as viewed for the session user */
  app.post("/api/ideas/:ideaId/view", requireBand, async (req, res) => {
    const ideaId = req.params.ideaId as string;
    const userId = req.session.userId;
    if (!userId) return res.status(401).json({ message: "Not authenticated" });
    const songId = ideaSongId(ideaId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    storage.upsertFolderView(userId, ideaId);
    res.json({ ok: true });
  });

  // ─── Ideas ──────────────────────────────────────────────────────────────────

  /** POST /api/tracks/:trackId/full-take — create (or restore) a Full Takes idea for a single track */
  app.post("/api/tracks/:trackId/full-take", requireBand, async (req, res) => {
    const trackId = req.params.trackId as string;
    const trackSongIdVal = trackSongId(trackId);
    if (!trackSongIdVal || !assertSongOwned(req, res, trackSongIdVal)) return;

    // Check for an existing full-take idea — active or hidden.
    const existing = db.select().from(ideas)
      .where(and(eq(ideas.trackId, trackId), eq(ideas.isFullTake, true)))
      .get();

    if (existing) {
      if (existing.active) {
        return res.status(409).json({ message: "A Full Takes section already exists for this track." });
      }
      // Hidden — restore it rather than creating a duplicate.
      db.update(ideas).set({ active: true }).where(eq(ideas.id, existing.id)).run();
      const restored = db.select().from(ideas).where(eq(ideas.id, existing.id)).get()!;
      return res.status(200).json(restored);
    }

    // Compute sortOrder: append after the last existing idea for this track.
    const maxOrderRow = db.select({ val: max(ideas.sortOrder) })
      .from(ideas)
      .where(eq(ideas.trackId, trackId))
      .get();
    const nextSortOrder = (maxOrderRow?.val ?? -1) + 1;

    const track = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, trackId)).get();
    const id = randomUUID();
    await storage.createIdea({
      id,
      trackId,
      name: `${track?.name ?? 'Unknown'} Full Takes`,
      sectionName: "Full Takes",
      sortOrder: nextSortOrder,
      isFullTake: true,
    });
    const created = db.select().from(ideas).where(eq(ideas.id, id)).get()!;
    return res.status(201).json(created);
  });

  /** POST /api/tracks/:trackId/ideas — create an idea (section slot) under a track */
  app.post("/api/tracks/:trackId/ideas", requireBand, async (req, res) => {
    const trackId = req.params.trackId as string;
    const trackSongIdVal = trackSongId(trackId);
    if (!trackSongIdVal || !assertSongOwned(req, res, trackSongIdVal)) return;
    const parsed = insertIdeaSchema.safeParse({
      id: randomUUID(),
      sortOrder: 0,
      ...req.body,
      trackId,
    });
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }
    const idea = await storage.createIdea(parsed.data);

    // Fetch the track once — shared by task creation and activity logging below.
    const ideaTrack = db.select().from(instrumentTracks)
      .where(eq(instrumentTracks.id, trackId))
      .get();

    // Create the production task for this instrument + section.
    // useAddSection fires this route in a Promise.all across all active tracks,
    // so each call independently creates its own task row.
    // Idea-type songs have no Timeline surface to reconcile task status, so a
    // task created here would be permanently orphaned — skip it for those.
    if (ideaTrack && idea.sectionName) {
      try {
        const parentSong = await storage.getSongById(ideaTrack.songId);
        if (parentSong?.type !== 'idea') {
          insertProductionTaskForSection({
            songId: ideaTrack.songId,
            trackId: ideaTrack.id,
            instrument: ideaTrack.name,
            sectionName: idea.sectionName,
          });
        }
      } catch (err) {
        console.error('[ideas] failed to create production task:', err);
      }
    }

    // Log section-added once per user action. MediaBucket fires this route for every
    // active track simultaneously (Promise.all), so deduplicate via a 5-second window.
    try {
      if (ideaTrack) {
        const fiveSecondsAgo = Date.now() - 5000;
        const recent = db.select().from(activityLog)
          .where(and(
            eq(activityLog.songId, ideaTrack.songId),
            eq(activityLog.type, 'section-added'),
            eq(activityLog.sectionName, idea.sectionName),
            gte(activityLog.timestamp, fiveSecondsAgo)
          ))
          .get();
        if (!recent) {
          const sectionAddedSong = await storage.getSongById(ideaTrack.songId);
          if (sectionAddedSong?.type !== 'idea') {
            const sectionAddedActor = req.session.userId
              ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
              : 'Someone';
            storage.logActivity({
              id: randomUUID(),
              songId: ideaTrack.songId,
              type: 'section-added',
              description: `${sectionAddedActor} added section ${idea.sectionName}`,
              timestamp: Date.now(),
              sectionName: idea.sectionName,
              author: sectionAddedActor,
            }).catch(console.error);
          }
        }
      }
    } catch (err) {
      console.error('[ideas] failed to log section-added activity:', err);
    }

    res.status(201).json(idea);
  });

  // ─── Clips (bucket versions) ─────────────────────────────────────────────────

  app.patch("/api/ideas/:ideaId", requireBand, async (req, res) => {
    const ideaId = req.params.ideaId as string;
    const songId = ideaSongId(ideaId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    const hideIdeaRow = db.select().from(ideas).where(eq(ideas.id, ideaId)).get();
    const hideIdeaTrack = hideIdeaRow
      ? db.select().from(instrumentTracks).where(eq(instrumentTracks.id, hideIdeaRow.trackId)).get()
      : null;
    await storage.hideIdea(ideaId);
    const hideIdeaActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'idea-hidden',
      description: `${hideIdeaActor} removed section ${hideIdeaRow?.sectionName ?? ideaId} from ${hideIdeaTrack?.name ?? 'a track'}`,
      timestamp: Date.now(),
      instrument: hideIdeaTrack?.name,
      sectionName: hideIdeaRow?.sectionName ?? undefined,
      author: hideIdeaActor,
    }).catch(console.error);
    res.status(200).json({ ok: true });
  });

  app.post("/api/ideas/:ideaId/restore", requireBand, async (req, res) => {
    const ideaId = req.params.ideaId as string;
    const songId = ideaSongId(ideaId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    const restoreIdeaRow = db.select().from(ideas).where(eq(ideas.id, ideaId)).get();
    const restoreIdeaTrack = restoreIdeaRow
      ? db.select().from(instrumentTracks).where(eq(instrumentTracks.id, restoreIdeaRow.trackId)).get()
      : null;
    await storage.restoreIdea(ideaId);
    const restoreIdeaActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    // Only a section that was actually hidden gets its task recomputed.
    if (restoreIdeaRow && !restoreIdeaRow.active && restoreIdeaTrack) {
      try {
        await applyTaskAfterRestore(restoreIdeaTrack, restoreIdeaRow.sectionName, restoreIdeaRow.id, restoreIdeaActor);
      } catch (err) {
        console.error("[ideas/:ideaId/restore] failed to recompute task:", err);
      }
    }
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'idea-restored',
      description: `${restoreIdeaActor} restored section ${restoreIdeaRow?.sectionName ?? ideaId} on ${restoreIdeaTrack?.name ?? 'a track'}`,
      timestamp: Date.now(),
      instrument: restoreIdeaTrack?.name,
      sectionName: restoreIdeaRow?.sectionName ?? undefined,
      author: restoreIdeaActor,
    }).catch(console.error);
    res.status(200).json({ ok: true });
  });

  // Every section name hidden on ANY active track of the song, de-duplicated — the
  // Production tab's song-wide restore list. Shape matches hidden-ideas
  // ({ id, sectionName }) with the section name as the id.
  app.get("/api/songs/:songId/hidden-sections", requireBand, (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const rows = db.select({ sectionName: ideas.sectionName, minOrder: min(ideas.sortOrder) })
      .from(ideas)
      .innerJoin(instrumentTracks, and(eq(ideas.trackId, instrumentTracks.id), eq(instrumentTracks.active, true)))
      .where(and(eq(instrumentTracks.songId, songId), eq(ideas.active, false)))
      .groupBy(ideas.sectionName)
      .orderBy(asc(min(ideas.sortOrder)))
      .all();
    res.json(rows.map(r => ({ id: r.sectionName, sectionName: r.sectionName })));
  });

  app.get("/api/tracks/:trackId/hidden-ideas", requireBand, async (req, res) => {
    const trackId = req.params.trackId as string;
    const trackSongIdVal = trackSongId(trackId);
    if (!trackSongIdVal || !assertSongOwned(req, res, trackSongIdVal)) return;
    const hidden = await storage.getHiddenIdeas(trackId);
    res.json(hidden);
  });

  app.patch("/api/clips/:clipId", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const songId = clipSongId(clipId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    // `author` is stripped so it never reaches the update; it's no longer used (system
    // task comments are authored 'System').
    const { author: _ignoredAuthor, ...clipUpdates } = req.body;
    const bucketClipActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    const wasFinal = db.select({ isFinal: clips.isFinal }).from(clips).where(eq(clips.id, clipId)).get()?.isFinal;
    const clip = await storage.updateClip(clipId, clipUpdates);
    if (!clip) return res.status(404).json({ message: "Clip not found" });

    // Temporary debug — write incoming body + updated clip to /tmp for Add to Song verification
    try {
      fs.writeFileSync('/tmp/patchbay-addsong-debug.json', JSON.stringify({ body: req.body, updatedClip: clip }, null, 2));
    } catch (_) {}


    if (clipUpdates.isFinal === true || clipUpdates.isFinal === false) {
      try {
        const idea = db.select().from(ideas).where(eq(ideas.id, clip.ideaId)).get();
        if (idea) {
          // Same-name rule: sync isFinal to timeline clips (no sibling clearing anywhere)
          if (clipUpdates.isFinal === true) {
            db.update(timelineClips).set({ isFinal: true })
              .where(and(eq(timelineClips.trackId, idea.trackId), eq(timelineClips.name, clip.name)))
              .run();
          } else {
            db.update(timelineClips).set({ isFinal: false })
              .where(and(eq(timelineClips.trackId, idea.trackId), eq(timelineClips.name, clip.name)))
              .run();
          }

          // One feed row for the user's action, naming the clip; the task outcome
          // reconcile logs is then sort-only. Only when the value actually changed.
          const finalChanged = wasFinal !== undefined && wasFinal !== clipUpdates.isFinal;
          if (finalChanged) {
            const finalTrack = db.select({ name: instrumentTracks.name }).from(instrumentTracks)
              .where(eq(instrumentTracks.id, idea.trackId)).get();
            storage.logActivity({
              id: randomUUID(),
              songId,
              type: clipUpdates.isFinal ? 'clip-final-set' : 'clip-final-cleared',
              description: `${bucketClipActor} ${clipUpdates.isFinal ? 'marked' : 'unmarked'} ${clip.name} as Final`,
              timestamp: Date.now(),
              instrument: finalTrack?.name,
              sectionName: idea.sectionName,
              author: bucketClipActor,
              clipId,
            }).catch(console.error);
          }

          // Reconcile task status from full section state
          await reconcileSectionTaskStatus(
            idea.trackId,
            idea.sectionName,
            bucketClipActor,
            finalChanged,
          );
        }
      } catch (err) {
        console.error("[isFinal] failed to sync task status:", err);
      }
    }

    // Log clip-metadata-edited for metadata-only patches
    if ('metadata' in clipUpdates && clipUpdates.isFinal === undefined && clipUpdates.active === undefined) {
      try {
        const metaIdea = db.select().from(ideas).where(eq(ideas.id, clip.ideaId)).get();
        const metaTrack = metaIdea
          ? db.select().from(instrumentTracks).where(eq(instrumentTracks.id, metaIdea.trackId)).get()
          : null;
        storage.logActivity({
          id: randomUUID(),
          songId,
          type: 'clip-metadata-edited',
          description: `${bucketClipActor} edited metadata on ${clip.name}`,
          timestamp: Date.now(),
          instrument: metaTrack?.name,
          sectionName: metaIdea?.sectionName ?? undefined,
          author: bucketClipActor,
        }).catch(console.error);
      } catch (err) {
        console.error('[clip-metadata] failed to log activity:', err);
      }
    }

    // Log clip-removed for soft-delete (active: false)
    if (clipUpdates.active === false) {
      try {
        const removeIdea = db.select().from(ideas).where(eq(ideas.id, clip.ideaId)).get();
        const removeTrack = removeIdea
          ? db.select().from(instrumentTracks).where(eq(instrumentTracks.id, removeIdea.trackId)).get()
          : null;
        storage.logActivity({
          id: randomUUID(),
          songId,
          type: 'clip-removed',
          description: `${bucketClipActor} removed ${clip.name}`,
          timestamp: Date.now(),
          instrument: removeTrack?.name,
          sectionName: removeIdea?.sectionName ?? undefined,
          author: bucketClipActor,
        }).catch(console.error);
      } catch (err) {
        console.error('[clip-remove] failed to log activity:', err);
      }
    }

    res.json(clip);
  });

  /** POST /api/ideas/:ideaId/clips — attach a clip record to an idea */
  app.post("/api/ideas/:ideaId/clips", requireBand, async (req, res) => {
    const ideaId = req.params.ideaId as string;
    const songId = ideaSongId(ideaId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    const parsed = insertClipSchema.safeParse({
      ...req.body,
      ideaId,
    });
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }
    const clip = await storage.createClip(parsed.data);
    await afterClipUploaded(req, songId, ideaId, clip, "[ideas/:ideaId/clips]");
    res.status(201).json(clip);
  });

  /**
   * POST /api/ideas/:ideaId/clips/upload — Finder drops: upload a file and create its
   * clip in one request (multipart, `file` field). Same result as POST /api/upload
   * then POST /api/ideas/:ideaId/clips with UploadModal's placed-mode body, with
   * uploadedBy from the session. Optional `id` field: the clip id (UploadModal picks
   * the clip id client-side too). Answers the clip plus taskAdvanced (this upload
   * moved the section's task from To Do to In Progress).
   */
  app.post("/api/ideas/:ideaId/clips/upload", requireBand, rejectDemoGuestUpload, upload.single("file"), async (req, res) => {
    if (!req.file) return res.status(400).json({ message: "No file provided" });
    const file = req.file;
    const ideaId = req.params.ideaId as string;
    const songId = ideaSongId(ideaId);
    if (!songId) return res.status(404).json({ message: "Not found" });
    if (!assertSongOwned(req, res, songId)) return;

    const clipId = (req.body as { id?: unknown }).id;
    if (clipId !== undefined && (typeof clipId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(clipId))) {
      return res.status(400).json({ message: "id must be 1–64 letters, digits, '-' or '_'." });
    }

    const dest = db.select({ idea: ideas, track: instrumentTracks, song: songs })
      .from(ideas)
      .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
      .innerJoin(songs, eq(instrumentTracks.songId, songs.id))
      .where(eq(ideas.id, ideaId))
      .get();
    if (!dest) return res.status(404).json({ message: "Not found" });
    const isIdeaSong = dest.song.type === 'idea';

    // Physical name: what UploadModal sends as instrument/section — the track and
    // section for a song; for an Idea, the Idea's name and its hidden section.
    const uploadedBy = (await sessionUsername(req)) ?? 'Unknown';
    const versionNum = (await storage.countClipsForIdea(ideaId)) + 1;
    let clip: Clip;
    try {
      clip = await storeUploadThenCreate(
        file,
        isIdeaSong ? dest.song.name : dest.track.name,
        dest.idea.sectionName,
        versionNum,
        async (stored) => {
          // UploadModal's name: the filename for an Idea; for a song a placeholder
          // that createClip's landingClipName replaces (Full Takes keep it).
          const activeCount = await storage.countActiveClipsForIdea(ideaId);
          const name = isIdeaSong
            ? (stored.originalFileName || file.originalname)
            : `${dest.track.name} ${dest.idea.sectionName} V${activeCount + 1}`;
          const parsed = insertClipSchema.safeParse({
            id: clipId ?? randomUUID(),
            name,
            type: dest.track.type === 'vocal' ? 'vocal' : 'audio',
            color: dest.track.color ?? 'hsl(var(--primary))',
            duration: stored.duration,
            src: stored.url,
            sectionName: dest.idea.sectionName,
            isFinal: false,
            metadata: {
              format: stored.format,
              originalFileName: stored.originalFileName,
              uploadedBy,
              uploadedDate: stored.uploadedDate,
              sampleRate: stored.sampleRate,
              bitDepth: stored.bitDepth,
              channels: (stored.channels as ClipMetadata['channels']) || 'Stereo',
              peakLevel: '', timeSignature: '', key: '', bpm: 0, description: '', tags: [],
            },
            ideaId,
          });
          if (!parsed.success) throw new UploadRequestError(parsed.error.issues[0].message);
          return storage.createClip(parsed.data);
        },
      );
    } catch (err) {
      return sendUploadError(res, err, "[ideas/:ideaId/clips/upload]");
    }

    const taskAdvanced = await afterClipUploaded(req, songId, ideaId, clip, "[ideas/:ideaId/clips/upload]");
    res.status(201).json({ ...clip, taskAdvanced });
  });

  // ─── Loose Files (song-scoped, unplaced uploads) ──────────────────────────────

  /** GET /api/songs/:songId/loose-files — list unplaced files for a song */
  app.get("/api/songs/:songId/loose-files", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const files = await storage.getLooseFilesBySong(songId, await sessionUsername(req));
    res.json(files);
  });

  /**
   * POST /api/songs/:songId/loose-files — record an uploaded-but-unplaced file.
   * Body carries the same fields POST /api/upload already returns (url, duration,
   * format, originalFileName, sampleRate, bitDepth, channels, uploadedDate), plus
   * name/type/color chosen by the client. uploadedBy is always resolved server-side
   * from the session — never trusted from the body.
   *
   * Optional trackId creates the file directly in that Track's Track-scoped tier
   * (a Finder drop onto a Track row or the Sections-column background) in one
   * write — never upload-then-assign, which could leave a song-level file behind
   * if the second call failed. The track must belong to this same song; the song
   * itself is already asserted to be in the session's band above.
   */
  app.post("/api/songs/:songId/loose-files", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;

    const {
      url, duration, format, originalFileName, sampleRate, bitDepth, channels, uploadedDate,
      name, type, color, trackId,
    } = req.body as {
      url?: string; duration?: number; format?: string; originalFileName?: string;
      sampleRate?: string; bitDepth?: string; channels?: string; uploadedDate?: string;
      name?: string; type?: string; color?: string; trackId?: string;
    };

    if (trackId !== undefined) {
      if (typeof trackId !== 'string' || !trackId) {
        return res.status(400).json({ message: "trackId must be a non-empty string." });
      }
      if (trackSongId(trackId) !== songId) {
        return res.status(400).json({ message: "Track not found in this song." });
      }
    }

    const looseFileActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Unknown'
      : 'Unknown';

    const parsed = insertLooseFileSchema.safeParse({
      id: randomUUID(),
      songId,
      ...(trackId ? { trackId } : {}),
      name,
      type,
      color,
      duration,
      src: url ?? null,
      metadata: looseFileUploadMetadata(
        { format, originalFileName, uploadedDate, sampleRate, bitDepth, channels },
        looseFileActor,
      ),
      uploadedBy: looseFileActor,
    });
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    const looseFile = await storage.createLooseFile(parsed.data);
    logLooseFileUploaded(songId, looseFile, looseFileActor);
    res.status(201).json(looseFile);
  });

  /**
   * POST /api/songs/:songId/loose-files/upload — Finder drops: upload a file and
   * create its song-scoped loose file in one request (multipart, `file` field; optional
   * `trackId` field for the Track-scoped tier, validated as above). Same result as
   * POST /api/upload then POST /api/songs/:songId/loose-files with UploadModal's
   * loose-mode body.
   */
  app.post("/api/songs/:songId/loose-files/upload", requireBand, rejectDemoGuestUpload, upload.single("file"), async (req, res) => {
    if (!req.file) return res.status(400).json({ message: "No file provided" });
    const file = req.file;
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;

    // Validated before anything is written.
    const trackId = (req.body as { trackId?: unknown }).trackId;
    if (trackId !== undefined) {
      if (typeof trackId !== 'string' || !trackId) {
        return res.status(400).json({ message: "trackId must be a non-empty string." });
      }
      if (trackSongId(trackId) !== songId) {
        return res.status(400).json({ message: "Track not found in this song." });
      }
    }

    const looseFileActor = (await sessionUsername(req)) ?? 'Unknown';
    let looseFile: LooseFile;
    try {
      looseFile = await storeUploadThenCreate(file, 'loose', 'unplaced', 1, async (stored) => {
        const parsed = insertLooseFileSchema.safeParse({
          id: randomUUID(),
          songId,
          ...(trackId ? { trackId } : {}),
          ...looseFileUploadRow(stored, file, looseFileActor),
        });
        if (!parsed.success) throw new UploadRequestError(parsed.error.issues[0].message);
        return storage.createLooseFile(parsed.data);
      });
    } catch (err) {
      return sendUploadError(res, err, "[songs/:songId/loose-files/upload]");
    }

    logLooseFileUploaded(songId, looseFile, looseFileActor);
    res.status(201).json(looseFile);
  });

  /**
   * GET /api/tracks/:trackId/loose-files — list loose files resting in the
   * Track-scoped tier for this track (dragged off the Tracks column onto this
   * Track row, not yet organized into a section). Rendered in MediaBucket's
   * Sections column, sorted below the Section list.
   */
  app.get("/api/tracks/:trackId/loose-files", requireBand, async (req, res) => {
    const trackId = req.params.trackId as string;
    const songId = trackSongId(trackId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    const files = await storage.getLooseFilesByTrack(trackId, await sessionUsername(req));
    res.json(files);
  });

  /**
   * POST /api/loose-files/:id/assign-track — move a song-scoped loose file into
   * the Track-scoped resting tier (drag onto a Track row, not a Section row).
   * Does not materialize anything — the row stays in loose_files with trackId now
   * set, and stops appearing in the Tracks column (see storage.getLooseFilesBySong).
   * Two-ID route: the loose file's own songId and the destination track's songId
   * are asserted independently, same pattern as organize/place-on-timeline.
   *
   * An explicit `trackId: null` un-assigns instead — clears trackId so the file
   * returns to the plain song-scoped shelf in the Tracks column (drag from a
   * Track's Sections column onto the Tracks column's open background). Only an
   * explicit null counts; a missing trackId is still a 400. No destination track
   * exists to assert in that case, so only the loose file's own ownership applies.
   */
  app.post("/api/loose-files/:id/assign-track", requireBand, async (req, res) => {
    const looseFileId = req.params.id as string;
    const looseFile = await storage.getLooseFile(looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Loose file not found." });
    if (!assertLooseFileOwned(req, res, looseFile)) return;

    const { trackId } = req.body as { trackId?: string | null };
    if (trackId === null) {
      const updated = await storage.assignLooseFileTrack(looseFileId, null);
      return res.json(updated);
    }
    if (!trackId) {
      return res.status(400).json({ message: "trackId is required." });
    }
    const destSongId = trackSongId(trackId);
    if (!destSongId || !assertSongOwned(req, res, destSongId)) return;

    const updated = await storage.assignLooseFileTrack(looseFileId, trackId);
    res.json(updated);
  });

  /**
   * PATCH /api/loose-files/:id/metadata — edit BPM / key / time signature / tags
   * from ClipInfoWindow. Dedicated single-field route (like PATCH
   * /api/songs/:id/lyrics). Only keys present in the body are merged into the
   * stored metadata, so a one-field edit never wipes the others. No activity event.
   */
  app.patch("/api/loose-files/:id/metadata", requireBand, async (req, res) => {
    const looseFileId = req.params.id as string;
    const looseFile = await storage.getLooseFile(looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Loose file not found." });
    if (!assertLooseFileOwned(req, res, looseFile)) return;

    const parsed = looseFileMetadataBody.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue.path.length ? `${issue.path.join('.')}: ` : '';
      return res.status(400).json({ message: `${field}${issue.message}` });
    }
    const updates: Partial<ClipMetadata> = {};
    if (parsed.data.bpm !== undefined) updates.bpm = parsed.data.bpm;
    if (parsed.data.key !== undefined) updates.key = parsed.data.key;
    if (parsed.data.timeSignature !== undefined) updates.timeSignature = parsed.data.timeSignature;
    if (parsed.data.tags !== undefined) updates.tags = parsed.data.tags;
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ message: "No metadata fields to update." });
    }

    const merged = { ...(looseFile.metadata ?? {}), ...updates } as ClipMetadata;
    const updated = await storage.updateLooseFileMetadata(looseFileId, merged);
    res.json(updated);
  });

  // ─── Loose Files (band-wide, unassigned) ──────────────────────────────────────
  // Ideas shelf Column 1's "Upload Files" — never scoped to whichever Idea happens
  // to be selected. songId is null; bandId is resolved server-side from the
  // session, same as every other band-scoped write in this app.

  /** GET /api/loose-files/unassigned — list this band's unassigned loose files */
  app.get("/api/loose-files/unassigned", requireBand, async (req, res) => {
    const files = await storage.getLooseFilesByBand(req.bandId!, await sessionUsername(req));
    res.json(files);
  });

  /**
   * POST /api/loose-files/unassigned — record an uploaded file with no song/Idea
   * association at all. Same body shape and server-side uploadedBy resolution as
   * POST /api/songs/:songId/loose-files above — the only difference is songId is
   * never read from a URL param (there isn't one) and bandId is stamped instead.
   */
  app.post("/api/loose-files/unassigned", requireBand, async (req, res) => {
    const {
      url, duration, format, originalFileName, sampleRate, bitDepth, channels, uploadedDate,
      name, type, color,
    } = req.body as {
      url?: string; duration?: number; format?: string; originalFileName?: string;
      sampleRate?: string; bitDepth?: string; channels?: string; uploadedDate?: string;
      name?: string; type?: string; color?: string;
    };

    const looseFileActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Unknown'
      : 'Unknown';

    const parsed = insertLooseFileSchema.safeParse({
      id: randomUUID(),
      songId: null,
      bandId: req.bandId,
      name,
      type,
      color,
      duration,
      src: url ?? null,
      metadata: looseFileUploadMetadata(
        { format, originalFileName, uploadedDate, sampleRate, bitDepth, channels },
        looseFileActor,
      ),
      uploadedBy: looseFileActor,
    });
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    const looseFile = await storage.createLooseFile(parsed.data);
    res.status(201).json(looseFile);
  });

  /**
   * POST /api/loose-files/unassigned/upload — Finder drops: upload a file and create
   * its band-wide loose file in one request (multipart, `file` field). Same result as
   * POST /api/upload then POST /api/loose-files/unassigned with UploadModal's
   * band-loose body. No activity row, as above.
   */
  app.post("/api/loose-files/unassigned/upload", requireBand, rejectDemoGuestUpload, upload.single("file"), async (req, res) => {
    if (!req.file) return res.status(400).json({ message: "No file provided" });
    const file = req.file;
    const looseFileActor = (await sessionUsername(req)) ?? 'Unknown';
    let looseFile: LooseFile;
    try {
      looseFile = await storeUploadThenCreate(file, 'loose', 'unplaced', 1, async (stored) => {
        const parsed = insertLooseFileSchema.safeParse({
          id: randomUUID(),
          songId: null,
          bandId: req.bandId,
          ...looseFileUploadRow(stored, file, looseFileActor),
        });
        if (!parsed.success) throw new UploadRequestError(parsed.error.issues[0].message);
        return storage.createLooseFile(parsed.data);
      });
    } catch (err) {
      return sendUploadError(res, err, "[loose-files/unassigned/upload]");
    }
    res.status(201).json(looseFile);
  });

  /**
   * POST /api/uploads/undo — undo just-finished uploads (the Finder-drop toast's Undo).
   * Body: { items: [{ kind: 'clip', id, ideaId, taskAdvanced } | { kind: 'loose-file',
   * id, songId, trackId }] } — where each file landed, as the client knew it. Each item
   * is checked and undone on its own (storage.undoUpload): a refused item doesn't stop
   * the others. 200 { results: [{ id, status: 'undone' | 'refused', reason? }] }; 400
   * only for a malformed body.
   */
  const undoUploadsBody = z.object({
    items: z.array(z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('clip'), id: z.string().min(1), ideaId: z.string().min(1), taskAdvanced: z.boolean() }),
      z.object({ kind: z.literal('loose-file'), id: z.string().min(1), songId: z.string().min(1).nullable(), trackId: z.string().min(1).nullable() }),
    ])).min(1).max(100),
  });
  app.post("/api/uploads/undo", requireBand, async (req, res) => {
    const parsed = undoUploadsBody.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return res.status(400).json({ message: `Invalid request: ${issue.path.join('.') || 'body'} — ${issue.message}` });
    }
    const ctx = { bandId: req.bandId!, username: await sessionUsername(req), now: Date.now() };
    const results = [];
    for (const item of parsed.data.items) {
      try {
        results.push(storage.undoUpload(item, ctx));
      } catch (err) {
        console.error("[uploads/undo] failed for", item.id, err);
        results.push({ id: item.id, status: 'refused' as const, reason: "Something went wrong undoing this upload." });
      }
    }
    res.json({ results });
  });

  /**
   * POST /api/loose-files/:id/organize — materialize a loose file into a real
   * clips row under the given track/section idea. Two-ID route: the loose file's
   * songId and the destination track's songId are asserted independently.
   */
  app.post("/api/loose-files/:id/organize", requireBand, async (req, res) => {
    const looseFileId = req.params.id as string;
    const looseFile = await storage.getLooseFile(looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Loose file not found." });
    if (!assertLooseFileOwned(req, res, looseFile)) return;

    const { trackId, sectionName } = req.body as { trackId?: string; sectionName?: string };
    if (!trackId || !sectionName) {
      return res.status(400).json({ message: "trackId and sectionName are required." });
    }
    const destSongId = trackSongId(trackId);
    if (!destSongId || !assertSongOwned(req, res, destSongId)) return;

    const organizeActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    let clip;
    try {
      clip = await storage.materializeLooseFile(looseFileId, trackId, sectionName);
    } catch (err) {
      if (err instanceof LooseFileNotFoundError) {
        return res.status(404).json({ message: "Loose file not found." });
      }
      console.error("[loose-files/:id/organize] materialize failed:", err);
      return res.status(500).json({ message: "Failed to organize loose file." });
    }

    const track = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, trackId)).get();
    if (track) {
      // Idea-type songs route every organize to the same hidden, auto-created
      // track/section (both literally named "Files" — see ensureIdeaDefaultFolder).
      // Naming that folder is meaningless to the user; name the Idea itself instead.
      const destSong = await storage.getSongById(destSongId);
      const organizeDesc = destSong?.type === 'idea'
        ? `${organizeActor} organized ${clip.name} into ${destSong.name}`
        : `${organizeActor} organized ${clip.name} into ${track.name} → ${sectionName}`;
      storage.logActivity({
        id: randomUUID(),
        songId: destSongId,
        type: 'loose-file-organized',
        description: organizeDesc,
        timestamp: Date.now(),
        instrument: track.name,
        sectionName,
        author: organizeActor,
        clipId: clip.id,
      }).catch(console.error);
      await advanceTaskOnClipAdded(track, sectionName, organizeActor);
    }

    res.status(201).json(clip);
  });

  /**
   * POST /api/clips/:clipId/move-to-idea — Ideas shelf only: move an organized clip
   * from its idea-type song to another idea-type song (Finder-style move, never a
   * copy). Two-ID route: the clip's song and the destination song are asserted
   * independently. Real-song clips are rejected so nothing here touches the
   * isFinal/timeline/task sync.
   */
  app.post("/api/clips/:clipId/move-to-idea", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const sourceSongId = clipSongId(clipId);
    if (!sourceSongId) return res.status(404).json({ message: "Clip not found." });
    if (!assertSongOwned(req, res, sourceSongId)) return;

    const { songId: destSongId } = req.body as { songId?: string };
    if (!destSongId) return res.status(400).json({ message: "songId is required." });
    if (!assertSongOwned(req, res, destSongId)) return;

    const sourceSong = db.select({ name: songs.name, type: songs.type }).from(songs).where(eq(songs.id, sourceSongId)).get();
    const destSong = db.select({ name: songs.name, type: songs.type }).from(songs).where(eq(songs.id, destSongId)).get();
    if (sourceSong?.type !== 'idea' || destSong?.type !== 'idea') {
      return res.status(400).json({ message: "Only files in an Idea can be moved to another Idea." });
    }
    if (sourceSongId === destSongId) {
      return res.status(400).json({ message: "The file is already in this Idea." });
    }

    const moveActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    let clip;
    try {
      clip = await storage.moveClipToIdea(clipId, destSongId);
    } catch (err) {
      console.error("[clips/:clipId/move-to-idea] move failed:", err);
      return res.status(500).json({ message: "Failed to move file." });
    }

    storage.logActivity({
      id: randomUUID(),
      songId: destSongId,
      type: 'clip-moved-to-idea',
      description: `${moveActor} moved ${clip.name} from ${sourceSong.name} to ${destSong.name}`,
      timestamp: Date.now(),
      author: moveActor,
    }).catch(console.error);

    res.json(clip);
  });

  /**
   * POST /api/clips/:clipId/remove — bucket Remove (soft: active = false). On a real
   * song, if anything depends on the version (placed timeline copies or Final) and
   * confirm isn't true, answers 409
   * { code: 'clip-in-use', message, dependents } so the client can show
   * ClipInUseDialog and repeat with confirm: true. Otherwise releases the
   * dependencies and removes in one transaction (storage.removeClip), then
   * recomputes the section's task (applyTaskAfterVersionLeaves). Idea clips have no
   * dependents and go straight through. Audio, notes and metadata stay.
   */
  app.post("/api/clips/:clipId/remove", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const songId = clipSongId(clipId);
    if (!songId) return res.status(404).json({ message: "Clip not found." });
    if (!assertSongOwned(req, res, songId)) return;
    const { confirm } = req.body as { confirm?: boolean };

    const row = db.select({ clip: clips, idea: ideas, track: instrumentTracks, song: songs })
      .from(clips)
      .innerJoin(ideas, eq(clips.ideaId, ideas.id))
      .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
      .innerJoin(songs, eq(instrumentTracks.songId, songs.id))
      .where(eq(clips.id, clipId))
      .get();
    if (!row) return res.status(404).json({ message: "Clip not found." });
    if (!row.clip.active) return res.status(409).json({ message: "This file has already been removed." });
    const isRealSong = row.song.type === 'song';

    if (isRealSong && confirm !== true) {
      const dependents = await storage.getClipDependents(clipId);
      if (dependents && hasClipDependents(dependents)) {
        return res.status(409).json({ code: CLIP_IN_USE_CODE, message: "This file is in use.", dependents });
      }
    }

    const clip = await storage.removeClip(clipId);
    if (!clip) return res.status(404).json({ message: "Clip not found." });

    const actor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    if (isRealSong) {
      try {
        // row.clip was read before removeClip, so isFinal is the pre-release value.
        await applyTaskAfterVersionLeaves(row.track, row.idea.sectionName, row.idea.id, row.clip.isFinal, actor);
      } catch (err) {
        console.error("[clips/:clipId/remove] failed to recompute task status:", err);
      }
    }

    // Same type as the old PATCH { active: false } path. Idea-type songs name the Idea,
    // never their hidden "Files" track/section.
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'clip-removed',
      description: isRealSong
        ? `${actor} removed ${clip.name} from ${row.track.name} → ${row.idea.sectionName}`
        : `${actor} removed ${clip.name} from ${row.song.name}`,
      timestamp: Date.now(),
      instrument: row.track.name,
      sectionName: row.idea.sectionName,
      author: actor,
    }).catch(console.error);

    res.json(clip);
  });

  /**
   * POST /api/clips/:clipId/move-to-section — Move A: move a real-song version to
   * another section of the same song (drag onto a Section row or the Files column).
   * Body { ideaId: destination idea, confirm? }. Two-ID route: the clip's song and the
   * destination idea's song are asserted independently. Same in-use flow as Remove: if
   * the version has placed timeline copies or is Final and confirm isn't true, answers
   * 409 { code: 'clip-in-use', message, dependents }. A task status change alone never
   * does. On success the version is released (copies deleted, Final cleared) and
   * renamed for its new section (storage.moveClipToSection); then the section it left
   * gets applyTaskAfterVersionLeaves and the destination advanceTaskOnVersionArrived.
   * One feed row: 'clip-moved-to-section'.
   */
  app.post("/api/clips/:clipId/move-to-section", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const songId = clipSongId(clipId);
    if (!songId) return res.status(404).json({ message: "Clip not found." });
    if (!assertSongOwned(req, res, songId)) return;

    const { ideaId: destIdeaId, confirm } = req.body as { ideaId?: string; confirm?: boolean };
    if (!destIdeaId || typeof destIdeaId !== 'string') {
      return res.status(400).json({ message: "ideaId is required." });
    }
    const destSongId = ideaSongId(destIdeaId);
    if (!destSongId) return res.status(404).json({ message: "Section not found." });
    if (!assertSongOwned(req, res, destSongId)) return;

    const row = db.select({ clip: clips, idea: ideas, track: instrumentTracks, song: songs })
      .from(clips)
      .innerJoin(ideas, eq(clips.ideaId, ideas.id))
      .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
      .innerJoin(songs, eq(instrumentTracks.songId, songs.id))
      .where(eq(clips.id, clipId))
      .get();
    if (!row) return res.status(404).json({ message: "Clip not found." });
    const dest = db.select({ idea: ideas, track: instrumentTracks })
      .from(ideas)
      .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
      .where(eq(ideas.id, destIdeaId))
      .get();
    if (!dest) return res.status(404).json({ message: "Section not found." });

    // Full Take is always read from ideas.isFullTake, never from the section name.
    if (row.song.type !== 'song') {
      return res.status(400).json({ message: "Only files in a song can be moved to another section." });
    }
    if (!row.clip.active) return res.status(400).json({ message: "This file has been removed." });
    if (row.idea.isFullTake) {
      return res.status(400).json({ message: "Files in a Full Takes section can't be moved to another section." });
    }
    if (!dest.idea.active) return res.status(400).json({ message: "That section is hidden." });
    if (!dest.track.active) return res.status(400).json({ message: "That track is hidden." });
    if (dest.idea.isFullTake) {
      return res.status(400).json({ message: "Files can't be moved into a Full Takes section." });
    }
    if (destSongId !== songId) {
      return res.status(400).json({ message: "Files can only be moved within the same song." });
    }
    if (dest.idea.id === row.idea.id) {
      return res.status(400).json({ message: "The file is already in this section." });
    }

    if (confirm !== true) {
      const dependents = await storage.getClipDependents(clipId);
      if (dependents && hasClipDependents(dependents)) {
        return res.status(409).json({ code: CLIP_IN_USE_CODE, message: "This file is in use.", dependents });
      }
    }

    let moved;
    try {
      moved = await storage.moveClipToSection(clipId, destIdeaId);
    } catch (err) {
      console.error("[clips/:clipId/move-to-section] move failed:", err);
      return res.status(500).json({ message: "Failed to move file." });
    }
    if (!moved) return res.status(404).json({ message: "Clip not found." });

    const actor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    try {
      // row.clip was read before the move, so isFinal is the pre-release value.
      await applyTaskAfterVersionLeaves(row.track, row.idea.sectionName, row.idea.id, row.clip.isFinal, actor);
    } catch (err) {
      console.error("[clips/:clipId/move-to-section] failed to recompute the source task:", err);
    }
    try {
      await advanceTaskOnVersionArrived(dest.track.id, dest.idea.sectionName);
    } catch (err) {
      console.error("[clips/:clipId/move-to-section] failed to advance the destination task:", err);
    }

    // The one feed row for the move. instrument/sectionName are the destination, so
    // the feed link opens the file where it now lives.
    const renamed = moved.name !== row.clip.name ? ` as ${moved.name}` : '';
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'clip-moved-to-section',
      description: `${actor} moved ${row.clip.name} to ${dest.track.name} → ${dest.idea.sectionName}${renamed}`,
      timestamp: Date.now(),
      instrument: dest.track.name,
      sectionName: dest.idea.sectionName,
      author: actor,
      clipId: moved.id,
    }).catch(console.error);

    res.json(moved);
  });

  /**
   * POST /api/clips/:clipId/move-to-loose — Moves B/C/D and "Move Out of Section": a
   * real-song version leaves its section and becomes a loose file of the same song.
   * Body { trackId: string | null, confirm? } — null = song-level (Tracks column), a
   * string = that track's shelf. A missing trackId is a 400. Two-ID route when trackId
   * is a string: the clip's song and the track's song are asserted independently. Same
   * in-use flow as Remove and move-to-section (409 'clip-in-use' only for timeline
   * copies or Final). storage.moveClipToLoose releases the version, inserts the loose
   * file under the clip's id and deletes the clip; then the section left gets
   * applyTaskAfterVersionLeaves. No destination task — a loose file has no section.
   * One feed row: 'clip-moved-to-loose'.
   */
  app.post("/api/clips/:clipId/move-to-loose", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const songId = clipSongId(clipId);
    if (!songId) return res.status(404).json({ message: "Clip not found." });
    if (!assertSongOwned(req, res, songId)) return;

    const body = req.body as { trackId?: string | null; confirm?: boolean };
    if (body.trackId === undefined) return res.status(400).json({ message: "trackId is required (null for the song's loose files)." });
    const destTrackId = body.trackId;
    if (destTrackId !== null && (typeof destTrackId !== 'string' || !destTrackId)) {
      return res.status(400).json({ message: "trackId must be a track id or null." });
    }
    let destTrack: InstrumentTrack | undefined;
    if (destTrackId !== null) {
      const destSongId = trackSongId(destTrackId);
      if (!destSongId) return res.status(404).json({ message: "Track not found." });
      if (!assertSongOwned(req, res, destSongId)) return;
      destTrack = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, destTrackId)).get();
      if (!destTrack) return res.status(404).json({ message: "Track not found." });
    }

    const row = db.select({ clip: clips, idea: ideas, track: instrumentTracks, song: songs })
      .from(clips)
      .innerJoin(ideas, eq(clips.ideaId, ideas.id))
      .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
      .innerJoin(songs, eq(instrumentTracks.songId, songs.id))
      .where(eq(clips.id, clipId))
      .get();
    if (!row) return res.status(404).json({ message: "Clip not found." });

    if (row.song.type !== 'song') {
      return res.status(400).json({ message: "Only files in a song can be moved out of a section." });
    }
    if (!row.clip.active) return res.status(400).json({ message: "This file has been removed." });
    // Full Take is always read from ideas.isFullTake, never from the section name.
    if (row.idea.isFullTake) {
      return res.status(400).json({ message: "Files in a Full Takes section can't be moved out." });
    }
    if (destTrack) {
      if (destTrack.songId !== songId) {
        return res.status(400).json({ message: "Files can only be moved within the same song." });
      }
      if (!destTrack.active) return res.status(400).json({ message: "That track is hidden." });
    }

    if (body.confirm !== true) {
      const dependents = await storage.getClipDependents(clipId);
      if (dependents && hasClipDependents(dependents)) {
        return res.status(409).json({ code: CLIP_IN_USE_CODE, message: "This file is in use.", dependents });
      }
    }

    let looseFile;
    try {
      looseFile = await storage.moveClipToLoose(clipId, destTrackId);
    } catch (err) {
      console.error("[clips/:clipId/move-to-loose] move failed:", err);
      return res.status(500).json({ message: "Failed to move file." });
    }
    if (!looseFile) return res.status(404).json({ message: "Clip not found." });

    const actor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    try {
      // row.clip was read before the move, so isFinal is the pre-release value.
      await applyTaskAfterVersionLeaves(row.track, row.idea.sectionName, row.idea.id, row.clip.isFinal, actor);
    } catch (err) {
      console.error("[clips/:clipId/move-to-loose] failed to recompute the source task:", err);
    }

    // The one feed row. instrument is the destination track for a track shelf (the
    // feed link opens Workspace on that track) and unset for song-level (the link
    // opens the song).
    const toTrack = destTrack ? ` to ${destTrack.name}` : '';
    const renamed = looseFile.name !== row.clip.name ? ` as ${looseFile.name}` : '';
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'clip-moved-to-loose',
      description: `${actor} moved ${row.clip.name} out of ${row.track.name} → ${row.idea.sectionName}${toTrack}${renamed}`,
      timestamp: Date.now(),
      instrument: destTrack?.name,
      author: actor,
      clipId: looseFile.id,
    }).catch(console.error);

    res.json(looseFile);
  });

  /**
   * POST /api/clips/:clipId/make-loose — Ideas shelf only: turn an organized clip back
   * into a band-wide, unassigned loose file (dropped on Column 1's empty space). A move,
   * never a copy: same id, same src, notes carried. bandId comes from the session only.
   * Real-song, removed, final, or timeline-placed clips are rejected with 409 by
   * storage.makeClipLoose, so nothing here touches the isFinal/timeline/task sync.
   */
  app.post("/api/clips/:clipId/make-loose", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const sourceSongId = clipSongId(clipId);
    if (!sourceSongId) return res.status(404).json({ message: "Clip not found." });
    if (!assertSongOwned(req, res, sourceSongId)) return;

    const sourceSong = db.select({ name: songs.name }).from(songs).where(eq(songs.id, sourceSongId)).get();
    const actor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    let looseFile;
    try {
      looseFile = await storage.makeClipLoose(clipId, req.bandId!);
    } catch (err) {
      if (err instanceof ClipNotLooseableError) {
        return res.status(409).json({ message: err.message });
      }
      console.error("[clips/:clipId/make-loose] failed:", err);
      return res.status(500).json({ message: "Failed to move file out." });
    }

    // Logged against the SOURCE song — the file now has no song, and
    // activity_log.songId is NOT NULL.
    storage.logActivity({
      id: randomUUID(),
      songId: sourceSongId,
      type: 'clip-made-loose',
      description: `${actor} moved ${looseFile.name} out of ${sourceSong?.name ?? 'an Idea'}`,
      timestamp: Date.now(),
      author: actor,
    }).catch(console.error);

    res.json(looseFile);
  });

  /**
   * POST /api/clips/:clipId/delete — Ideas shelf only: permanently delete an organized
   * clip (no soft-delete). Real-song clips are refused with 409 — they use Remove, which
   * keeps the isFinal/timeline/task sync intact. The physical file is unlinked only when
   * no other loose_files/clips/timeline_clips row shares its src.
   */
  app.post("/api/clips/:clipId/delete", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const songId = clipSongId(clipId);
    if (!songId) return res.status(404).json({ message: "Clip not found." });
    if (!assertSongOwned(req, res, songId)) return;

    const song = db.select({ name: songs.name }).from(songs).where(eq(songs.id, songId)).get();
    const actor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    let clip;
    try {
      clip = await storage.deleteIdeaClip(clipId);
    } catch (err) {
      if (err instanceof ClipNotDeletableError) {
        return res.status(409).json({ message: err.message });
      }
      console.error("[clips/:clipId/delete] failed:", err);
      return res.status(500).json({ message: "Failed to delete file." });
    }

    // Names the Idea, never its hidden "Files" track/section.
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'clip-deleted',
      description: `${actor} deleted ${clip.name} from ${song?.name ?? 'an Idea'}`,
      timestamp: Date.now(),
      author: actor,
    }).catch(console.error);

    res.status(204).send();
  });

  /**
   * POST /api/loose-files/:id/place-on-timeline — materialize a loose file into a
   * clips row AND a timeline_clips row in the same transaction. Same two-ID
   * ownership assertion as organize. Optional body: sectionOffset, pushed, id
   * (see below); pushed clips are checked against the song here, so in the band.
   */
  app.post("/api/loose-files/:id/place-on-timeline", requireBand, async (req, res) => {
    const looseFileId = req.params.id as string;
    const looseFile = await storage.getLooseFile(looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Loose file not found." });
    if (!assertLooseFileOwned(req, res, looseFile)) return;

    const { trackId, sectionName } = req.body as { trackId?: string; sectionName?: string };
    if (!trackId || !sectionName) {
      return res.status(400).json({ message: "trackId and sectionName are required." });
    }
    const destSongId = trackSongId(trackId);
    if (!destSongId || !assertSongOwned(req, res, destSongId)) return;

    // Optional drop position (a timeline drag + confirm): the new clip's sectionOffset,
    // the later clips it pushes (POST clips' `pushed` rules), and the client's id for
    // the new timeline clip. With a position the section must already be on the
    // timeline (409 otherwise) and an overlap → 409; either way nothing is written and
    // the file stays loose. Without one the clip is appended, as before.
    const body = req.body as { sectionOffset?: unknown; pushed?: unknown; id?: unknown };
    const hasOffset = 'sectionOffset' in body;
    if (hasOffset && (typeof body.sectionOffset !== 'number' || !Number.isFinite(body.sectionOffset) || body.sectionOffset < 0)) {
      return res.status(400).json({ message: "sectionOffset must be a finite number of seconds, 0 or more" });
    }
    let position: { sectionOffset: number; pushed: { id: string; sectionOffset: number }[] } | null = null;
    if ('pushed' in body) {
      if (!hasOffset) return res.status(400).json({ message: "Pushed clips need a sectionOffset" });
      const pushed = parsePushedClips(body.pushed);
      if (typeof pushed === 'string') return res.status(400).json({ message: pushed });
      position = { sectionOffset: body.sectionOffset as number, pushed };
    } else if (hasOffset) {
      position = { sectionOffset: body.sectionOffset as number, pushed: [] };
    }
    if (body.id !== undefined && (typeof body.id !== 'string' || !body.id)) {
      return res.status(400).json({ message: "id must be a non-empty string" });
    }
    const newClipId = body.id as string | undefined;

    const placeActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    let result;
    try {
      result = await storage.materializeLooseFileToTimeline(
        looseFileId, trackId, sectionName, parsePlacementHint(req.body?.placement), { id: newClipId, position },
      );
    } catch (err) {
      if (err instanceof LooseFileNotFoundError) {
        return res.status(404).json({ message: "Loose file not found." });
      }
      if (err instanceof SectionNotOnTimelineError) return res.status(409).json({ message: err.message });
      if (err instanceof PushedClipError) return res.status(err.status).json({ message: err.message });
      if (err instanceof PickupLimitError || err instanceof TailLimitError) return res.status(400).json({ message: err.message });
      if (err instanceof TimelineOverlapError) {
        const trackName = db.select({ name: instrumentTracks.name }).from(instrumentTracks)
          .where(eq(instrumentTracks.id, trackId)).get()?.name ?? 'a track';
        return res.status(409).json({ message: `Clips would overlap on ${trackName} › ${err.sectionName}.` });
      }
      console.error("[loose-files/:id/place-on-timeline] materialize failed:", err);
      return res.status(500).json({ message: "Failed to place loose file on the timeline." });
    }

    const track = db.select().from(instrumentTracks).where(eq(instrumentTracks.id, trackId)).get();
    if (track) {
      storage.logActivity({
        id: randomUUID(),
        songId: destSongId,
        type: 'loose-file-placed',
        description: `${placeActor} placed ${result.clip.name} on the timeline in ${track.name} → ${sectionName}`,
        timestamp: Date.now(),
        instrument: track.name,
        sectionName,
        author: placeActor,
        clipId: result.clip.id,
      }).catch(console.error);
      await advanceTaskOnClipAdded(track, sectionName, placeActor);
    }

    res.status(201).json(result);
  });

  /** DELETE /api/loose-files/:id — discard an unplaced upload (no soft-delete; nothing references it yet) */
  app.delete("/api/loose-files/:id", requireBand, async (req, res) => {
    const looseFileId = req.params.id as string;
    const looseFile = await storage.getLooseFile(looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Loose file not found." });
    if (!assertLooseFileOwned(req, res, looseFile)) return;
    await storage.deleteLooseFile(looseFileId);
    res.status(204).send();
  });

  // ─── Loose File Comments ─────────────────────────────────────────────────────
  // Notes on a loose file before it's organized; moved into clip_comments (same ids)
  // by materializeLooseFileCore. Ownership via assertLooseFileOwned, which covers both
  // song-scoped and band-wide files. Activity is logged only for song-scoped files —
  // activity_log.songId is NOT NULL, so band-wide files have nowhere to log.

  app.get("/api/loose-files/:id/comments", requireBand, async (req, res) => {
    const looseFileId = req.params.id as string;
    const looseFile = await storage.getLooseFile(looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Loose file not found." });
    if (!assertLooseFileOwned(req, res, looseFile)) return;
    res.json(await storage.getLooseFileComments(looseFileId));
  });

  app.post("/api/loose-files/:id/comments", requireBand, async (req, res) => {
    const looseFileId = req.params.id as string;
    const looseFile = await storage.getLooseFile(looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Loose file not found." });
    if (!assertLooseFileOwned(req, res, looseFile)) return;
    const { text, parentId } = req.body as { text?: string; parentId?: string };
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ message: "text is required" });
    }
    if (parentId) {
      const parent = await storage.getLooseFileComment(parentId);
      if (!parent || parent.parentId || parent.looseFileId !== looseFileId) {
        return res.status(400).json({ message: "parentId must reference a top-level comment on this loose file" });
      }
    }
    const author = await sessionUsername(req);
    if (!author) return res.status(401).json({ message: "Not logged in" });
    const comment = await storage.addLooseFileComment({
      id: randomUUID(),
      looseFileId,
      author,
      text,
      timestamp: Date.now(),
      parentId: parentId ?? null,
    });

    if (looseFile.songId) {
      storage.logActivity({
        id: randomUUID(),
        songId: looseFile.songId,
        type: parentId ? 'loose-file-comment-reply' : 'loose-file-comment-added',
        description: parentId
          ? `${author} replied to a note on ${looseFile.name}`
          : `${author} added a note to ${looseFile.name}`,
        timestamp: Date.now(),
        author,
      }).catch(console.error);
    }

    res.status(201).json(comment);
  });

  app.patch("/api/loose-file-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const existing = await storage.getLooseFileComment(commentId);
    if (!existing) return res.status(404).json({ message: "Comment not found" });
    const looseFile = await storage.getLooseFile(existing.looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Comment not found" });
    if (!assertLooseFileOwned(req, res, looseFile)) return;
    const username = await sessionUsername(req);
    if (!isCommentAuthor(username, existing.author)) {
      return res.status(403).json({ message: "Only the comment's author can edit it" });
    }
    const { text } = req.body as { text?: string };
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ message: "text is required" });
    }
    const comment = await storage.updateLooseFileComment(commentId, text);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    if (looseFile.songId) {
      storage.logActivity({
        id: randomUUID(),
        songId: looseFile.songId,
        type: 'loose-file-comment-edited',
        description: `${username} edited a note on ${looseFile.name}`,
        timestamp: Date.now(),
        author: username,
      }).catch(console.error);
    }

    res.json(comment);
  });

  app.delete("/api/loose-file-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const existing = await storage.getLooseFileComment(commentId);
    if (!existing) return res.status(404).json({ message: "Comment not found" });
    const looseFile = await storage.getLooseFile(existing.looseFileId);
    if (!looseFile) return res.status(404).json({ message: "Comment not found" });
    if (!assertLooseFileOwned(req, res, looseFile)) return;
    const username = await sessionUsername(req);
    if (!isCommentAuthor(username, existing.author)) {
      return res.status(403).json({ message: "Only the comment's author can delete it" });
    }
    await storage.deleteLooseFileComment(commentId);

    if (looseFile.songId) {
      storage.logActivity({
        id: randomUUID(),
        songId: looseFile.songId,
        type: 'loose-file-comment-deleted',
        description: `${username} deleted a note on ${looseFile.name}`,
        timestamp: Date.now(),
        author: username,
      }).catch(console.error);
    }

    res.status(204).send();
  });

  // ─── Clip Comments ────────────────────────────────────────────────────────────

  app.get("/api/clips/:clipId/comments", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const songId = clipSongId(clipId);
    if (!songId) return res.status(404).json({ message: "Not found" });
    if (!assertSongOwned(req, res, songId)) return;
    const comments = await storage.getClipComments(clipId);
    res.json(comments);
  });

  app.post("/api/clips/:clipId/comments", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const songId = clipSongId(clipId);
    if (!songId) return res.status(404).json({ message: "Not found" });
    if (!assertSongOwned(req, res, songId)) return;
    // Any `author` in the body is ignored — always the session user.
    const { text, parentId } = req.body as { text?: string; parentId?: string };
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ message: "text is required" });
    }
    if (parentId) {
      const parent = db.select().from(clipComments).where(eq(clipComments.id, parentId)).get();
      if (!parent || parent.parentId || parent.clipId !== clipId) {
        return res.status(400).json({ message: "parentId must reference a top-level comment on this clip" });
      }
    }
    const author = await sessionUsername(req);
    if (!author) return res.status(401).json({ message: "Not logged in" });
    const comment = await storage.addClipComment({
      id: randomUUID(),
      clipId,
      author,
      text,
      timestamp: Date.now(),
      parentId: parentId ?? null,
    });

    storage.logActivity({
      id: randomUUID(),
      songId,
      type: parentId ? 'clip-comment-reply' : 'clip-comment-added',
      description: parentId
        ? `${author} replied to a comment on a clip`
        : `${author} commented on a clip`,
      timestamp: Date.now(),
      author,
    }).catch(console.error);

    res.status(201).json(comment);
  });

  // Carries a source's notes onto a freshly copied clip (Add to Song / Promote to
  // Song). Two independent ids, so ownership is asserted on both the destination
  // clip's song and the source (a clip's song, or a loose file's song/band).
  app.post("/api/clips/:clipId/comments/copy-from", requireBand, async (req, res) => {
    const clipId = req.params.clipId as string;
    const destSongId = clipSongId(clipId);
    if (!destSongId) return res.status(404).json({ message: "Not found" });
    if (!assertSongOwned(req, res, destSongId)) return;

    const source = (req.body as { source?: { kind?: unknown; id?: unknown } }).source;
    if (!source || (source.kind !== 'clip' && source.kind !== 'loose') || typeof source.id !== 'string' || !source.id) {
      return res.status(400).json({ message: "source must be { kind: 'clip' | 'loose', id: string }" });
    }
    if (source.kind === 'clip') {
      if (source.id === clipId) {
        return res.status(400).json({ message: "source and destination must be different clips" });
      }
      const sourceSongId = clipSongId(source.id);
      if (!sourceSongId) return res.status(404).json({ message: "Not found" });
      if (!assertSongOwned(req, res, sourceSongId)) return;
    } else {
      const looseFile = await storage.getLooseFile(source.id);
      if (!looseFile) return res.status(404).json({ message: "Not found" });
      if (!assertLooseFileOwned(req, res, looseFile)) return;
    }

    const copied = await storage.copyCommentsToClip(clipId, { kind: source.kind, id: source.id });
    res.status(201).json(copied);
  });

  app.patch("/api/clip-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const songId = clipCommentSongId(commentId);
    if (!songId) return res.status(404).json({ message: "Comment not found" });
    if (!assertSongOwned(req, res, songId)) return;
    const existing = db.select().from(clipComments).where(eq(clipComments.id, commentId)).get()!;
    const username = await sessionUsername(req);
    if (!isCommentAuthor(username, existing.author)) {
      return res.status(403).json({ message: "Only the comment's author can edit it" });
    }
    const { text } = req.body as { text?: string };
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ message: "text is required" });
    }
    const comment = await storage.updateClipComment(commentId, text);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'clip-comment-edited',
      description: `${username} edited a comment on a clip`,
      timestamp: Date.now(),
      author: username,
    }).catch(console.error);

    res.json(comment);
  });

  app.delete("/api/clip-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const songId = clipCommentSongId(commentId);
    if (!songId) return res.status(404).json({ message: "Comment not found" });
    if (!assertSongOwned(req, res, songId)) return;
    const existing = db.select().from(clipComments).where(eq(clipComments.id, commentId)).get()!;
    const username = await sessionUsername(req);
    if (!isCommentAuthor(username, existing.author)) {
      return res.status(403).json({ message: "Only the comment's author can delete it" });
    }
    storage.logActivity({
      id: randomUUID(),
      songId,
      type: 'clip-comment-deleted',
      description: `${username} deleted a comment on a clip`,
      timestamp: Date.now(),
      author: username,
    }).catch(console.error);
    await storage.deleteClipComment(commentId);
    res.status(204).send();
  });

  // ─── File upload ─────────────────────────────────────────────────────────────

  /**
   * POST /api/upload
   *
   * Multipart form fields:
   *   file        — the audio file
   *   instrument  — track name (e.g. "Drums")
   *   section     — section name (e.g. "Verse 1")
   *   ideaId      — DB idea id this clip belongs to (used for version numbering)
   *
   * Returns: { url, duration, format, originalFileName }
   */
  app.post(
    "/api/upload",
    requireBand,
    rejectDemoGuestUpload,
    upload.single("file"),
    async (req: Request, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ message: "No file provided" });
        }

        const { instrument = "unknown", section = "unknown", ideaId = "" } = req.body as {
          instrument?: string;
          section?: string;
          ideaId?: string;
        };

        // Verify the upload destination belongs to this band
        if (ideaId) {
          const uploadSongId = ideaSongId(ideaId);
          if (!uploadSongId || !assertSongOwned(req, res, uploadSongId)) return;
        }

        // Count existing clips so we can assign the next version number
        const existingCount = ideaId
          ? await storage.countClipsForIdea(ideaId)
          : 0;
        const versionNum = existingCount + 1;

        // Write the file and read its metadata (storeUploadedFile).
        let stored: StoredUpload;
        try {
          stored = await storeUploadedFile(req.file, instrument, section, versionNum);
        } catch (err) {
          if (err instanceof UploadPathError) return res.status(400).json({ message: err.message });
          throw err;
        }

        res.status(201).json({
          url: stored.url,
          duration: stored.duration,
          format: stored.format,
          originalFileName: stored.originalFileName,
          sampleRate: stored.sampleRate,
          bitDepth: stored.bitDepth,
          channels: stored.channels,
          uploadedDate: stored.uploadedDate,
          uploadedBy: req.session.userId
            ? (await storage.getUser(req.session.userId))?.username ?? 'Unknown'
            : 'Unknown',
        });
      } catch (err) {
        console.error("[upload] error:", err);
        res.status(500).json({ message: "Upload failed" });
      }
    }
  );

  // ─── Serve uploaded files ─────────────────────────────────────────────────────
  // Express static middleware for /uploads/ is registered in server/index.ts.
  // Add this line there if it isn't already:
  //   app.use("/uploads", express.static(path.resolve("uploads")));

  // ─── Production Tasks ─────────────────────────────────────────────────────────

  app.get("/api/songs/:songId/production-tasks", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const tasks = await storage.getTasksForSong(songId);
    res.json(tasks);
  });

  app.get("/api/songs/:songId/task-counts", requireBand, (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const song = db.select({ type: songs.type }).from(songs).where(eq(songs.id, songId)).get();
    if (song?.type === "idea") {
      return res.json({ completed: 0, total: 0, applicable: false });
    }
    const rows = db
      .select({ status: productionTasks.status })
      .from(productionTasks)
      .innerJoin(instrumentTracks, and(
        eq(instrumentTracks.id, productionTasks.trackId),
        eq(instrumentTracks.active, true),
      ))
      // A task whose section is hidden for its track doesn't count toward progress.
      .where(and(eq(productionTasks.songId, songId), not(taskSectionHiddenSql)))
      .all();
    const total = rows.length;
    const completed = rows.filter(r => r.status === 'complete' || r.status === 'will-not-play').length;
    res.json({ completed, total, applicable: true });
  });

  // latestOthersCommentAt excludes the session user's own comments — it's what the
  // client's unread check uses, so your own notes never light a badge for you.
  app.get("/api/songs/:songId/clip-comment-summary", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const viewer = await sessionUsername(req);
    const rows = db
      .select({
        clipId: clipComments.clipId,
        count: count(),
        latestTimestamp: max(clipComments.timestamp),
        latestOthersTimestamp: max(othersCommentTimestamp(clipComments.author, clipComments.timestamp, viewer)),
      })
      .from(clipComments)
      .innerJoin(clips, eq(clipComments.clipId, clips.id))
      .innerJoin(ideas, eq(clips.ideaId, ideas.id))
      .innerJoin(instrumentTracks, eq(ideas.trackId, instrumentTracks.id))
      .where(eq(instrumentTracks.songId, songId))
      .groupBy(clipComments.clipId)
      .all();
    const result: Record<string, { count: number; latestCommentAt: string; latestOthersCommentAt: string | null }> = {};
    for (const row of rows) {
      if (row.count > 0) {
        result[row.clipId] = {
          count: row.count,
          latestCommentAt: new Date(row.latestTimestamp ?? 0).toISOString(),
          // max() over a raw SQL expression comes back as a string — coerce before Date().
          latestOthersCommentAt: row.latestOthersTimestamp != null ? new Date(Number(row.latestOthersTimestamp)).toISOString() : null,
        };
      }
    }
    res.json(result);
  });

  app.get("/api/songs/:songId/task-comment-counts", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const rows = db
      .select({ taskId: taskComments.taskId, count: count() })
      .from(taskComments)
      .innerJoin(productionTasks, eq(taskComments.taskId, productionTasks.id))
      .where(and(
        eq(productionTasks.songId, songId),
        ne(taskComments.author, 'System'),
        ne(taskComments.author, 'Unknown')
      ))
      .groupBy(taskComments.taskId)
      .all();
    const result: Record<string, number> = {};
    for (const row of rows) result[row.taskId] = row.count;
    res.json(result);
  });

  app.patch("/api/production-tasks/:id", requireBand, async (req, res) => {
    const taskId = req.params.id as string;
    const songId = taskSongId(taskId);
    if (!songId || !assertSongOwned(req, res, songId)) return;
    if (!assertTaskEditable(res, taskId)) return;
    // `author` in the body is ignored (stripped so it never reaches the update). User
    // actions are attributed to the session user; automatic comments to 'System'.
    const { author: _ignoredAuthor, ...taskUpdates } = req.body;
    const actorName = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    const previous = db.select().from(productionTasks).where(eq(productionTasks.id, taskId)).get();

    if (taskUpdates.status === "complete") {
      if (!previous) return res.status(404).json({ message: "Task not found" });

      // Resolve the track once so we can query timeline clips
      const completeTrack = db.select().from(instrumentTracks)
        .where(and(eq(instrumentTracks.songId, previous.songId), eq(instrumentTracks.name, previous.instrument)))
        .get();

      if (!completeTrack) {
        return res.status(400).json({ message: "Cannot mark as complete — track not found." });
      }

      // Guard: at least one timeline clip must exist for this section
      const allSectionClips = db.select().from(timelineClips)
        .where(and(
          eq(timelineClips.trackId, completeTrack.id),
          eq(timelineClips.sectionName, previous.sectionName),
        ))
        .all();

      if (allSectionClips.length === 0) {
        return res.status(400).json({
          message: "Cannot mark as complete — no clip in the timeline for this track and section.",
        });
      }

      // Mark ALL timeline clips in this section as final (same-name rule + bucket sync)
      try {
        const uniqueNames = Array.from(new Set(allSectionClips.map(c => c.name).filter((n): n is string => Boolean(n))));
        for (const name of uniqueNames) {
          db.update(timelineClips).set({ isFinal: true })
            .where(and(eq(timelineClips.trackId, completeTrack.id), eq(timelineClips.name, name)))
            .run();
          await storage.syncFinalClipFromTimeline(completeTrack.id, previous.sectionName, name, true);
        }
        if (uniqueNames.length > 0) {
          await storage.addTaskComment({
            id: randomUUID(),
            taskId,
            author: 'System',
            text: `All clips marked final: ${uniqueNames.map(n => `"${n}"`).join(', ')}`,
            timestamp: Date.now(),
          });
        }
      } catch (err) {
        console.error("[task patch] failed to auto-mark clips as final:", err);
      }
    }

    // Validate relatedClipId belongs to the same song (non-null only; null clears the link)
    if ('relatedClipId' in taskUpdates && taskUpdates.relatedClipId != null) {
      const relatedSong = clipSongId(taskUpdates.relatedClipId as string);
      if (!relatedSong || relatedSong !== songId) {
        return res.status(404).json({ message: "Not found" });
      }
    }

    const task = await storage.updateTask(taskId, taskUpdates);
    if (!task) return res.status(404).json({ message: "Task not found" });

    if (previous && taskUpdates.status && taskUpdates.status !== previous.status) {
      const label = STATUS_LABELS[taskUpdates.status as string];
      if (label) {
        await storage.addTaskComment({
          id: randomUUID(),
          taskId,
          author: actorName,
          text: label,
          timestamp: Date.now(),
        });
        const displayLabel = label.replace(/^Status changed to /, '');
        storage.logActivity({
          id: randomUUID(),
          songId: previous.songId,
          type: 'task-status-change',
          description: `${actorName} changed status to ${displayLabel} — ${previous.instrument} · ${previous.sectionName}`,
          timestamp: Date.now(),
          instrument: previous.instrument,
          sectionName: previous.sectionName,
          author: actorName,
        }).catch(console.error);
      }
    }

    if (previous && 'assignee' in taskUpdates && taskUpdates.assignee !== previous.assignee) {
      const text = !taskUpdates.assignee ? "Assignee removed" : `Assignee set to ${taskUpdates.assignee}`;
      await storage.addTaskComment({
        id: randomUUID(),
        taskId,
        author: actorName,
        text,
        timestamp: Date.now(),
      });
    }

    if (previous && 'dueDate' in taskUpdates && taskUpdates.dueDate !== previous.dueDate) {
      const text = !taskUpdates.dueDate ? "Due date removed" : `Due date set to ${taskUpdates.dueDate}`;
      await storage.addTaskComment({
        id: randomUUID(),
        taskId,
        author: actorName,
        text,
        timestamp: Date.now(),
      });
    }

    if (taskUpdates.status && taskUpdates.status !== "complete" && previous?.status === "complete") {
      try {
        const revertTrack = db.select().from(instrumentTracks)
          .where(and(eq(instrumentTracks.songId, task.songId), eq(instrumentTracks.name, task.instrument)))
          .get();
        if (revertTrack && task.sectionName) {
          // Unmark ALL currently-final timeline clips in this section (same-name rule + bucket sync)
          const finalSectionClips = db.select().from(timelineClips)
            .where(and(
              eq(timelineClips.trackId, revertTrack.id),
              eq(timelineClips.sectionName, task.sectionName),
              eq(timelineClips.isFinal, true),
            ))
            .all();

          const processedNames = new Set<string>();
          const unmarkedNames: string[] = [];
          for (const tc of finalSectionClips) {
            if (!tc.name || processedNames.has(tc.name)) continue;
            processedNames.add(tc.name);
            unmarkedNames.push(tc.name);
            db.update(timelineClips).set({ isFinal: false })
              .where(and(eq(timelineClips.trackId, revertTrack.id), eq(timelineClips.name, tc.name)))
              .run();
            await storage.syncFinalClipFromTimeline(revertTrack.id, task.sectionName, tc.name, false);
          }

          if (unmarkedNames.length > 0) {
            const statusNames: Record<string, string> = {
              "todo": "To Do",
              "in-progress": "In Progress",
              "will-not-play": "Will Not Play",
            };
            await storage.addTaskComment({
              id: randomUUID(),
              taskId,
              author: 'System',
              text: `Clips unmarked as final: ${unmarkedNames.map(n => `"${n}"`).join(', ')}. Status changed to ${statusNames[taskUpdates.status as string] ?? taskUpdates.status}.`,
              timestamp: Date.now(),
            });
          }
        }
      } catch (err) {
        console.error("[task patch] failed to unmark final clips:", err);
      }
    }

    // Same row shape as the task list routes (sectionHidden — see ProductionTaskWithHidden).
    res.json({ ...task, sectionHidden: storage.isTaskSectionHidden(task.id) });
  });

  app.get("/api/production-tasks/:id/comments", requireBand, async (req, res) => {
    const tId = req.params.id as string;
    const sId = taskSongId(tId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    const comments = await storage.getTaskComments(tId);
    res.json(comments);
  });

  app.post("/api/production-tasks/:id/comments", requireBand, async (req, res) => {
    const tId = req.params.id as string;
    const sId = taskSongId(tId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    if (!assertTaskEditable(res, tId)) return;
    const { text, parentId } = req.body as { author?: string; text: string; parentId?: string };
    if (parentId) {
      const parent = db.select().from(taskComments).where(eq(taskComments.id, parentId)).get();
      if (!parent || parent.parentId || parent.taskId !== tId) {
        return res.status(400).json({ message: "parentId must reference a top-level comment on this task" });
      }
    }
    const taskCommentActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    const comment = await storage.addTaskComment({
      id: randomUUID(),
      taskId: tId,
      author: taskCommentActor,
      text,
      timestamp: Date.now(),
      parentId: parentId ?? null,
    });
    storage.logActivity({
      id: randomUUID(),
      songId: sId,
      type: parentId ? 'task-comment-reply' : 'task-comment-added',
      description: parentId
        ? `${taskCommentActor} replied to a comment on a task`
        : `${taskCommentActor} commented on a task`,
      timestamp: Date.now(),
      author: taskCommentActor,
    }).catch(console.error);
    res.status(201).json(comment);
  });

  app.patch("/api/task-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const sId = taskCommentSongId(commentId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    if (!assertTaskEditable(res, taskCommentTaskId(commentId)!)) return;
    const comment = await storage.updateTaskComment(commentId, req.body.text);
    if (!comment) return res.status(404).json({ message: "Comment not found" });
    const editTaskCommentActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId: sId,
      type: 'task-comment-edited',
      description: `${editTaskCommentActor} edited a comment on a task`,
      timestamp: Date.now(),
      author: editTaskCommentActor,
    }).catch(console.error);
    res.json(comment);
  });

  app.delete("/api/task-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const sId = taskCommentSongId(commentId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    if (!assertTaskEditable(res, taskCommentTaskId(commentId)!)) return;
    const deleteTaskCommentActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(),
      songId: sId,
      type: 'task-comment-deleted',
      description: `${deleteTaskCommentActor} deleted a comment on a task`,
      timestamp: Date.now(),
      author: deleteTaskCommentActor,
    }).catch(console.error);
    await storage.deleteTaskComment(commentId);
    res.status(204).send();
  });

  // ─── Reviews ────────────────────────────────────────────────────────────────

  const REVIEWS_DIR = path.join(UPLOADS_DIR, "reviews");
  if (!fs.existsSync(REVIEWS_DIR)) fs.mkdirSync(REVIEWS_DIR, { recursive: true });

  app.get("/api/songs/:songId/reviews", requireBand, async (req, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    const reviews = await storage.getReviewsForSong(songId);
    res.json(reviews);
  });

  app.post("/api/songs/:songId/reviews", requireBand, rejectDemoGuestUpload, upload.single("file"), async (req: Request, res) => {
    const songId = req.params.songId as string;
    if (!assertSongOwned(req, res, songId)) return;
    try {
      if (!req.file) return res.status(400).json({ message: "No file provided" });
      const name = String(req.body.name || "").trim();
      const format = String(req.body.format || "").trim();
      const duration = parseFloat(String(req.body.duration || "0")) || 0;
      if (!name || !format) return res.status(400).json({ message: "name and format are required" });

      const ext = format === "mp3" ? "mp3" : "wav";
      const filename = `review_${songId}_${Date.now()}.${ext}`;
      const destPath = path.join(REVIEWS_DIR, filename);
      fs.writeFileSync(destPath, req.file.buffer);

      const reviewActor = req.session.userId
        ? (await storage.getUser(req.session.userId))?.username ?? 'Unknown'
        : 'Unknown';
      const review = await storage.createReview({
        id: randomUUID(),
        songId,
        name,
        src: `/uploads/reviews/${filename}`,
        format,
        duration,
        createdBy: reviewActor,
      });
      storage.logActivity({
        id: randomUUID(), songId,
        type: 'review-shared',
        description: `${reviewActor} shared ${name} to Review`,
        timestamp: Date.now(),
        reviewId: review.id,
        author: reviewActor,
      }).catch(console.error);
      res.status(201).json(review);
    } catch (err) {
      console.error("[review upload] error:", err);
      res.status(500).json({ message: "Upload failed" });
    }
  });

  app.delete("/api/reviews/:reviewId", requireBand, async (req, res) => {
    const reviewId = req.params.reviewId as string;
    const sId = reviewSongId(reviewId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    await storage.deleteReview(reviewId);
    res.status(204).send();
  });

  app.get("/api/reviews/:reviewId/comments", requireBand, async (req, res) => {
    const reviewId = req.params.reviewId as string;
    const sId = reviewSongId(reviewId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    const comments = await storage.getReviewComments(reviewId);
    res.json(comments);
  });

  app.post("/api/reviews/:reviewId/comments", requireBand, async (req, res) => {
    const reviewId = req.params.reviewId as string;
    const sId = reviewSongId(reviewId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    const { text, timestamp, parentId } = req.body as {
      author?: string; text: string; timestamp: number; parentId?: string;
    };
    if (!text || typeof timestamp !== "number") {
      return res.status(400).json({ message: "text and timestamp are required" });
    }

    const reviewCommentActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';

    const review = db.select().from(songReviews).where(eq(songReviews.id, reviewId)).get();
    if (!review) return res.status(404).json({ message: "Review not found" });

    let parentAuthor: string | undefined;
    if (parentId) {
      const parent = db.select().from(songReviewComments)
        .where(eq(songReviewComments.id, parentId))
        .get();
      if (!parent || parent.parentId || parent.reviewId !== reviewId) {
        return res.status(400).json({ message: "parentId must reference a top-level comment on this review" });
      }
      parentAuthor = parent.author;
    }

    const comment = await storage.addReviewComment({
      id: randomUUID(),
      reviewId,
      author: reviewCommentActor,
      text,
      timestamp,
      parentId: parentId ?? null,
    });

    if (parentId && parentAuthor !== undefined) {
      storage.logActivity({
        id: randomUUID(),
        songId: review.songId,
        type: 'review-reply',
        description: `${reviewCommentActor} replied to ${parentAuthor}'s comment on ${review.name}`,
        timestamp: Date.now(),
        reviewId,
        commentId: comment.id,
        author: reviewCommentActor,
      }).catch(console.error);
    } else {
      storage.logActivity({
        id: randomUUID(),
        songId: review.songId,
        type: 'review-comment',
        description: `${reviewCommentActor} commented on ${review.name}`,
        timestamp: Date.now(),
        reviewId,
        commentId: comment.id,
        author: reviewCommentActor,
      }).catch(console.error);
    }

    res.status(201).json(comment);
  });

  app.patch("/api/review-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const sId = reviewCommentSongId(commentId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    const { text, resolved } = req.body as { text?: string; resolved?: boolean };
    const updates: { text?: string; resolved?: boolean; editedAt?: string } = {};
    if (text !== undefined) {
      updates.text = text;
      updates.editedAt = new Date().toISOString();
    }
    if (resolved !== undefined) updates.resolved = resolved;
    const comment = await storage.updateReviewComment(commentId, updates);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    const patchReviewCommentActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    if (text !== undefined) {
      storage.logActivity({
        id: randomUUID(), songId: sId,
        type: 'review-comment-edited',
        description: `${patchReviewCommentActor} edited a review comment`,
        timestamp: Date.now(), author: patchReviewCommentActor,
      }).catch(console.error);
    } else if (resolved !== undefined) {
      storage.logActivity({
        id: randomUUID(), songId: sId,
        type: resolved ? 'review-comment-resolved' : 'review-comment-unresolved',
        description: `${patchReviewCommentActor} ${resolved ? 'resolved' : 'unresolved'} a review comment`,
        timestamp: Date.now(), author: patchReviewCommentActor,
      }).catch(console.error);
    }

    res.json(comment);
  });

  app.delete("/api/review-comments/:id", requireBand, async (req, res) => {
    const commentId = req.params.id as string;
    const sId = reviewCommentSongId(commentId);
    if (!sId || !assertSongOwned(req, res, sId)) return;
    const deleteReviewCommentActor = req.session.userId
      ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
      : 'Someone';
    storage.logActivity({
      id: randomUUID(), songId: sId,
      type: 'review-comment-deleted',
      description: `${deleteReviewCommentActor} deleted a review comment`,
      timestamp: Date.now(), author: deleteReviewCommentActor,
    }).catch(console.error);
    await storage.deleteReviewComment(commentId);
    res.status(204).send();
  });

  // ─── Albums ─────────────────────────────────────────────────────────────────

  app.get("/api/albums", requireBand, async (req, res) => {
    res.json(await storage.getAlbums(req.bandId!));
  });

  app.post("/api/albums", requireBand, async (req, res) => {
    const { name } = req.body as { name?: string };
    if (!name?.trim()) return res.status(400).json({ message: "Album name is required." });
    const album = await storage.createAlbum(name.trim(), req.bandId!);
    return res.status(201).json(album);
  });

  app.patch("/api/albums/:id", requireBand, async (req, res) => {
    const albumId = req.params.id as string;
    if (!assertAlbumOwned(req, res, albumId)) return;
    const { name } = req.body as { name?: string };
    if (!name?.trim()) return res.status(400).json({ message: "Album name is required." });
    const album = await storage.renameAlbum(albumId, name.trim());
    if (!album) return res.status(404).json({ message: "Album not found." });
    return res.json(album);
  });

  app.delete("/api/albums/:id", requireBand, async (req, res) => {
    const albumId = req.params.id as string;
    if (!assertAlbumOwned(req, res, albumId)) return;
    await storage.deleteAlbum(albumId);
    res.status(204).send();
  });

  app.get("/api/albums/:id/songs", requireBand, async (req, res) => {
    const albumId = req.params.id as string;
    if (!assertAlbumOwned(req, res, albumId)) return;
    res.json(await storage.getAlbumSongs(albumId));
  });

  app.post("/api/albums/:id/songs", requireBand, async (req, res) => {
    const albumId = req.params.id as string;
    if (!assertAlbumOwned(req, res, albumId)) return;
    const { songId } = req.body as { songId?: string };
    if (!songId) return res.status(400).json({ message: "songId is required." });
    if (!assertSongOwned(req, res, songId)) return;
    const result = await storage.addSongToAlbum(albumId, songId);

    // The song picker POSTs this route once per selected song in a sequential loop.
    // activity_log has no albumId column, so dedup scopes to bandId+type within a
    // 5-second window (looser than section-added's songId+sectionName scoping, but
    // that's the tightest key available here) — collapses a picker batch to one row.
    const album = db.select({ name: albums.name }).from(albums).where(eq(albums.id, albumId)).get();
    const song = await storage.getSongById(songId);
    if (album && song) {
      const fiveSecondsAgo = Date.now() - 5000;
      const recentAlbumAdd = db.select().from(activityLog)
        .where(and(
          eq(activityLog.bandId, req.bandId!),
          eq(activityLog.type, 'song-added-to-album'),
          gte(activityLog.timestamp, fiveSecondsAgo)
        ))
        .get();
      if (!recentAlbumAdd) {
        const addSongToAlbumActor = req.session.userId
          ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
          : 'Someone';
        storage.logActivity({
          id: randomUUID(),
          songId,
          type: 'song-added-to-album',
          description: `${addSongToAlbumActor} added ${song.name} to ${album.name}`,
          timestamp: Date.now(),
          author: addSongToAlbumActor,
        }).catch(console.error);
      }
    }

    return res.status(201).json(result);
  });

  app.delete("/api/albums/:id/songs/:songId", requireBand, async (req, res) => {
    const albumId = req.params.id as string;
    const songId = req.params.songId as string;
    if (!assertAlbumOwned(req, res, albumId)) return;
    if (!assertSongOwned(req, res, songId)) return;

    const album = db.select({ name: albums.name }).from(albums).where(eq(albums.id, albumId)).get();
    const song = await storage.getSongById(songId);

    await storage.removeSongFromAlbum(albumId, songId);

    if (album && song) {
      const removeSongFromAlbumActor = req.session.userId
        ? (await storage.getUser(req.session.userId))?.username ?? 'Someone'
        : 'Someone';
      storage.logActivity({
        id: randomUUID(),
        songId,
        type: 'song-removed-from-album',
        description: `${removeSongFromAlbumActor} removed ${song.name} from ${album.name}`,
        timestamp: Date.now(),
        author: removeSongFromAlbumActor,
      }).catch(console.error);
    }

    res.status(204).send();
  });

  app.patch("/api/albums/:id/songs/:songId/move", requireBand, async (req, res) => {
    const albumId = req.params.id as string;
    const songId = req.params.songId as string;
    if (!assertAlbumOwned(req, res, albumId)) return;
    if (!assertSongOwned(req, res, songId)) return;
    const { direction } = req.body as { direction?: string };
    if (direction !== 'up' && direction !== 'down') {
      return res.status(400).json({ message: "direction must be 'up' or 'down'." });
    }
    await storage.moveAlbumSong(albumId, songId, direction);
    return res.json({ ok: true });
  });

  app.get("/api/album-memberships", requireBand, async (req, res) => {
    res.json(await storage.getAllAlbumMemberships(req.bandId!));
  });

  return httpServer;
}
