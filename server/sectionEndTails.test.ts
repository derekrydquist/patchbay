// Step 4h6: the section-end handle uses up overhangs. A stored base length
// (PUT /api/songs/:songId/sections/base-length with a number that isn't clamped to
// NULL) sets tail 0 on every non-full-take clip in that section on an active track
// whose full end is at or before the new end; a clip still reaching past it keeps its
// whole tail (never a partial reduction). A null write (Fit to Content, a
// release at fit) never touches tails, and the "store NULL at or below the content
// need" check reads the need before the tails change. Runs the real routes over HTTP
// with a stub session against a throwaway SQLite file with patchbay.db's schema only
// (no data; patchbay.db is opened read-only), as timelineTailIndirect.test.ts does.
// Skipped when there is no local patchbay.db to copy the schema from.
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { createServer, type Server } from 'http';
import express from 'express';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const SOURCE = path.resolve(import.meta.dirname, '..', 'patchbay.db');

describe.skipIf(!fs.existsSync(SOURCE))('the section-end handle uses up overhangs', () => {
  let tmpDir: string;
  let raw: Database.Database;
  let server: Server;
  let base: string;
  let store: typeof import('./storage');

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-section-end-tails-'));
    const file = path.join(tmpDir, 'test.db');
    const src = new Database(SOURCE, { readonly: true, fileMustExist: true });
    const objects = src.prepare(
      "SELECT type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END",
    ).all() as { type: string; sql: string }[];
    src.close();
    const dst = new Database(file);
    for (const o of objects) dst.exec(o.sql);
    dst.close();
    process.env.DATABASE_URL = file;
    raw = (await import('./db')).sqlite;
    const { registerRoutes } = await import('./routes');
    store = await import('./storage');

    const now = new Date().toISOString();
    raw.prepare("INSERT INTO bands (id, name, created_at) VALUES ('b1', 'Band', ?)").run(now);
    raw.prepare("INSERT INTO users (id, username, password, band_id) VALUES ('u1', 'tester', 'x', 'b1')").run();
    raw.prepare("INSERT INTO songs (id, name, bpm, sections, type, created_at, updated_at, band_id, time_signature) VALUES ('s1', 's1', 120, '[]', 'song', ?, ?, 'b1', '4/4')").run(now, now);
    for (const [id, name, order] of [['drums', 'Drums', 0], ['bass', 'Bass', 1], ['keys', 'Keys', 2]] as const) {
      raw.prepare("INSERT INTO instrument_tracks (id, song_id, name, type, sort_order) VALUES (?, 's1', ?, 'instrument', ?)").run(id, name, order);
      ['Intro', 'Verse', 'Chorus'].forEach((section, i) => {
        raw.prepare('INSERT INTO ideas (id, track_id, name, section_name, sort_order) VALUES (?, ?, ?, ?, ?)')
          .run(`idea-${id}-${section}`, id, section, section, i);
      });
    }

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = { userId: 'u1', bandId: 'b1' } as unknown as typeof req.session;
      next();
    });
    server = createServer(app);
    await registerRoutes(server, app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    raw?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  type Seed = {
    track?: string; section: string; offset: number; duration: number;
    trimStart?: number; trimEnd?: number | null; tail?: number; fullTake?: boolean;
  };
  const add = (id: string, c: Seed) =>
    raw.prepare(`INSERT INTO timeline_clips (id, track_id, name, type, color, start, duration, section_name, section_offset, is_full_take, trim_start, trim_end, tail_seconds, is_final)
      VALUES (?, ?, ?, 'audio', 'x', 0, ?, ?, ?, ?, ?, ?, ?, 0)`)
      .run(id, c.track ?? 'drums', id, c.duration, c.section, c.offset, c.fullTake ? 1 : 0, c.trimStart ?? 0, c.trimEnd ?? null, c.tail ?? 0);

  // Every test starts with Intro, Verse, Chorus rows (no base lengths) at 120 bpm
  // (0.5 s a beat) and no clips; each test adds its own.
  beforeEach(() => {
    const now = new Date().toISOString();
    raw.exec("DELETE FROM timeline_clips; DELETE FROM activity_log; DELETE FROM song_sections; UPDATE songs SET bpm = 120 WHERE id = 's1';");
    for (const [name, order] of [['Intro', 0], ['Verse', 1], ['Chorus', 2]] as const) {
      raw.prepare('INSERT INTO song_sections (id, song_id, section_name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)').run(`sec-${name}`, 's1', name, order, now);
    }
  });

  const put = async (section: string, baseLength: unknown) => {
    const res = await fetch(`${base}/api/songs/s1/sections/base-length`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ section, baseLength }),
    });
    return res.status;
  };
  const tail = (id: string) =>
    (raw.prepare('SELECT tail_seconds AS t FROM timeline_clips WHERE id = ?').get(id) as { t: number } | undefined)?.t;
  const storedBase = (section: string) =>
    (raw.prepare("SELECT base_length AS b FROM song_sections WHERE song_id = 's1' AND section_name = ?").get(section) as { b: number | null }).b;
  const layout = () => store.computeSongLayout('s1');
  const sectionEnd = (name: string) => layout().sections.find((s) => s.name === name)!.end;
  const tailCut = (id: string) => layout().clipTailCuts.get(id) ?? 0;

  // The usual overhang: Drums x in Intro, 6 s from offset 0 with a 2 s tail, so Intro
  // needs 4 s (8 beats) and x hangs 2 s past it.
  const seedOverhang = () => add('x', { section: 'Intro', offset: 0, duration: 6, tail: 2 });

  it('fully covered: the tail goes to 0 and the base length is kept', async () => {
    seedOverhang();
    expect(sectionEnd('Intro')).toBeCloseTo(4);
    expect(await put('Intro', 16)).toBe(200); // 8 s, past x's full end (6 s)
    expect(tail('x')).toBe(0);
    expect(storedBase('Intro')).toBe(16);
    expect(sectionEnd('Intro')).toBeCloseTo(8);
  });

  it('partly covered: the whole tail stays, and the handle can go back to the original end', async () => {
    seedOverhang();
    expect(await put('Intro', 10)).toBe(200); // 5 s: x (to 6) still hangs 1 s past
    expect(tail('x')).toBe(2);
    expect(storedBase('Intro')).toBe(10);
    expect(sectionEnd('Intro')).toBeCloseTo(5);
    expect(layout().clipEnds.get('x')).toBeCloseTo(6);
    // Back to the original end (fit): the overhang is 2 s again.
    expect(await put('Intro', null)).toBe(200);
    expect(sectionEnd('Intro')).toBeCloseTo(4);
    expect(tail('x')).toBe(2);
  });

  it('exactly at the clip\'s full end counts as covered', async () => {
    seedOverhang();
    expect(await put('Intro', 12)).toBe(200); // 6 s = x's full end
    expect(tail('x')).toBe(0);
    expect(storedBase('Intro')).toBe(12);
  });

  it('already cut by a later clip: the tail stays until the end covers the full clip', async () => {
    seedOverhang();
    add('n', { section: 'Verse', offset: 0.5, duration: 1 }); // drawn at 4.5: cuts x by 1.5
    expect(tailCut('x')).toBeCloseTo(1.5);
    expect(await put('Intro', 9)).toBe(200); // 4.5 s
    expect(tail('x')).toBe(2);
    expect(tailCut('x')).toBeCloseTo(1);      // n now drawn at 5
    expect(await put('Intro', 12)).toBe(200); // 6 s: the full clip
    expect(tail('x')).toBe(0);
    expect(tailCut('x')).toBe(0);
  });

  it('a stale hidden tail on a clip that isn\'t last is cleared', async () => {
    add('h', { section: 'Intro', offset: 0, duration: 2, tail: 1 }); // hidden: x follows it
    add('x', { section: 'Intro', offset: 3, duration: 1 });
    expect(await put('Intro', 10)).toBe(200);
    expect(tail('h')).toBe(0);
    expect(tail('x')).toBe(0);
  });

  it('another track\'s longer clip: the tail stays until the end covers the full clip', async () => {
    seedOverhang();
    add('b', { track: 'bass', section: 'Intro', offset: 0, duration: 5 }); // Intro needs 5 s
    expect(sectionEnd('Intro')).toBeCloseTo(5);
    expect(await put('Intro', 11)).toBe(200); // 5.5 s
    expect(tail('x')).toBe(2);
    expect(storedBase('Intro')).toBe(11);
    expect(await put('Intro', 12)).toBe(200); // 6 s
    expect(tail('x')).toBe(0);
    expect(tail('b')).toBe(0);
  });

  it('a legacy full take is untouched', async () => {
    seedOverhang();
    add('ft', { track: 'keys', section: 'Intro', offset: 0, duration: 10, tail: 3, fullTake: true });
    expect(await put('Intro', 16)).toBe(200);
    expect(tail('x')).toBe(0);
    expect(tail('ft')).toBe(3);
  });

  it('only that section: an overhang in another section stays', async () => {
    seedOverhang();
    add('y', { section: 'Verse', offset: 0, duration: 3, tail: 1 });
    expect(await put('Intro', 16)).toBe(200);
    expect(tail('x')).toBe(0);
    expect(tail('y')).toBe(1);
  });

  it('null (Fit to Content, a release at fit) never touches tails', async () => {
    seedOverhang();
    add('b', { track: 'bass', section: 'Intro', offset: 0, duration: 5 }); // the formula would eat 1 s at fit
    raw.prepare("UPDATE song_sections SET base_length = 20 WHERE section_name = 'Intro'").run();
    expect(await put('Intro', null)).toBe(200);
    expect(storedBase('Intro')).toBeNull();
    expect(tail('x')).toBe(2);
  });

  it('a release at or below the content need is stored as NULL and touches no tails', async () => {
    seedOverhang();
    add('b', { track: 'bass', section: 'Intro', offset: 0, duration: 5 }); // need 10 beats
    expect(await put('Intro', 9)).toBe(200); // 4.5 s: would leave x 1.5 s if applied
    expect(storedBase('Intro')).toBeNull();
    expect(tail('x')).toBe(2);
    expect(await put('Intro', 10)).toBe(200); // exactly the need
    expect(storedBase('Intro')).toBeNull();
    expect(tail('x')).toBe(2);
  });

  it('a clip ending a few milliseconds past the new end keeps its whole tail', async () => {
    add('x', { section: 'Intro', offset: 0, duration: 6.003, tail: 2.003 }); // full end 6.003
    expect(await put('Intro', 12)).toBe(200); // 6 s
    expect(tail('x')).toBeCloseTo(2.003, 9);
    expect(sectionEnd('Intro')).toBeCloseTo(6); // not a beat longer
  });

  it('a tempo other than 120: the new end is base length × seconds per beat', async () => {
    raw.prepare("UPDATE songs SET bpm = 90 WHERE id = 's1'").run(); // 2/3 s a beat
    seedOverhang(); // Intro needs 4 s = 6 beats; x's full end 6 s = 9 beats
    expect(await put('Intro', 8)).toBe(200); // 16/3 s: short of 6
    expect(tail('x')).toBe(2);
    expect(sectionEnd('Intro')).toBeCloseTo(16 / 3);
    expect(await put('Intro', 9)).toBe(200); // 9 × 2/3 = 6 s, within float tolerance
    expect(tail('x')).toBe(0);
  });

  it('400 and 409 write nothing, tails included', async () => {
    seedOverhang();
    expect(await put('Intro', 2.5)).toBe(400);
    expect(await put('Intro', 5000)).toBe(400);
    expect(await put('Nope', 16)).toBe(400);
    expect(await put('Verse', 16)).toBe(409); // no clips: not on the timeline
    expect(tail('x')).toBe(2);
    expect(storedBase('Intro')).toBeNull();
    expect(storedBase('Verse')).toBeNull();
  });

  it('logs only the sort-only section-length-changed row', async () => {
    seedOverhang();
    expect(await put('Intro', 16)).toBe(200);
    // logActivity runs after the response; give it a moment.
    await new Promise((r) => setTimeout(r, 50));
    const types = (raw.prepare('SELECT type FROM activity_log').all() as { type: string }[]).map((r) => r.type);
    expect(types).toEqual(['section-length-changed']);
  });
});
