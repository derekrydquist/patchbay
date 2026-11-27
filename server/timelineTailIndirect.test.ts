// Step 4h5: indirect changes never write timeline_clips.tail_seconds. Section reorder,
// section hide (per track and song-wide), track hide, Remove and Smart Clear only
// change what's around an overhanging clip; the layout alone decides
// where its overhang is cut ("cut, don't push"), and the full overhang comes back when
// the clip that cut it goes. (The section-end handle is the exception since step 4h6:
// a stored base length uses up the overhangs it covers — sectionEndTails.test.ts.) Runs the real routes over HTTP with a stub session against
// a throwaway SQLite file with patchbay.db's schema only (no data; patchbay.db is opened
// read-only), as timelineTailSeconds.test.ts does. Skipped when there is no local
// patchbay.db to copy the schema from.
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { createServer, type Server } from 'http';
import express from 'express';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const SOURCE = path.resolve(import.meta.dirname, '..', 'patchbay.db');

describe.skipIf(!fs.existsSync(SOURCE))('indirect changes never write tail_seconds', () => {
  let tmpDir: string;
  let raw: Database.Database;
  let server: Server;
  let base: string;
  let store: typeof import('./storage');

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-tail-indirect-'));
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
    raw.prepare("INSERT INTO instrument_tracks (id, song_id, name, type, sort_order) VALUES ('drums', 's1', 'Drums', 'instrument', 0)").run();
    raw.prepare("INSERT INTO instrument_tracks (id, song_id, name, type, sort_order) VALUES ('bass', 's1', 'Bass', 'instrument', 1)").run();
    for (const track of ['drums', 'bass']) {
      ['Intro', 'Verse', 'Chorus'].forEach((section, i) => {
        raw.prepare('INSERT INTO ideas (id, track_id, name, section_name, sort_order) VALUES (?, ?, ?, ?, ?)')
          .run(`idea-${track}-${section}`, track, section, section, i);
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
    trimStart?: number; trimEnd?: number | null; tail?: number; isFinal?: boolean;
  };
  const add = (id: string, c: Seed) =>
    raw.prepare(`INSERT INTO timeline_clips (id, track_id, name, type, color, start, duration, section_name, section_offset, is_full_take, trim_start, trim_end, tail_seconds, is_final)
      VALUES (?, ?, ?, 'audio', 'x', 0, ?, ?, ?, 0, ?, ?, ?, ?)`)
      .run(id, c.track ?? 'drums', id, c.duration, c.section, c.offset, c.trimStart ?? 0, c.trimEnd ?? null, c.tail ?? 0, c.isFinal ? 1 : 0);

  // Intro 0–8: Drums x (offset 5, 5 s trimmed, tail 2) ends at 10, 2 s past Intro.
  // Verse 8–10: Drums n at +1 (drawn at 9) cuts x by 1; Bass v fills Verse.
  // Chorus 10–11: Bass c only.
  beforeEach(() => {
    const now = new Date().toISOString();
    raw.exec('DELETE FROM timeline_clips; DELETE FROM activity_log; DELETE FROM song_sections; UPDATE ideas SET active = 1; UPDATE instrument_tracks SET active = 1;');
    for (const [name, order] of [['Intro', 0], ['Verse', 1], ['Chorus', 2]] as const) {
      raw.prepare('INSERT INTO song_sections (id, song_id, section_name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)').run(`sec-${name}`, 's1', name, order, now);
    }
    add('x', { section: 'Intro', offset: 5, duration: 10, trimStart: 2, trimEnd: 7, tail: 2, isFinal: true });
    add('n', { section: 'Verse', offset: 1, duration: 1 });
    add('v', { track: 'bass', section: 'Verse', offset: 0, duration: 2 });
    add('c', { track: 'bass', section: 'Chorus', offset: 0, duration: 1 });
  });

  const send = async (method: string, url: string, body?: Record<string, unknown>) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.status;
  };
  const tail = (id: string) =>
    (raw.prepare('SELECT tail_seconds AS t FROM timeline_clips WHERE id = ?').get(id) as { t: number } | undefined)?.t;
  const layout = () => store.computeSongLayout('s1');
  const tailCut = (id: string) => layout().clipTailCuts.get(id) ?? 0;
  const sectionEnd = (name: string) => layout().sections.find((s) => s.name === name)!.end;

  it('the seed: x hangs 2 s past Intro and n cuts it by 1', () => {
    expect(sectionEnd('Intro')).toBeCloseTo(8);
    expect(layout().clipEnds.get('x')).toBeCloseTo(10);
    expect(tailCut('x')).toBeCloseTo(1);
    expect(tail('x')).toBe(2);
  });

  it('section reorder: the cut follows the new order, the stored tail never changes', async () => {
    // Intro, Chorus, Verse: Chorus holds no Drums, so x hangs through it uncut.
    expect(await send('PUT', '/api/songs/s1/sections/order', { section: 'Chorus', before: 'Verse', after: 'Intro' })).toBe(200);
    expect(tailCut('x')).toBe(0);
    expect(tail('x')).toBe(2);
    // Chorus, Verse, Intro: Intro is last, the overhang rings past the end.
    expect(await send('PUT', '/api/songs/s1/sections/order', { section: 'Intro', before: null, after: 'Verse' })).toBe(200);
    expect(layout().sections.map((s) => s.name)).toEqual(['Chorus', 'Verse', 'Intro']);
    expect(tailCut('x')).toBe(0);
    expect(layout().timelineEnd).toBeCloseTo(sectionEnd('Intro') + 2);
    expect(tail('x')).toBe(2);
    // Back to Intro, Verse, Chorus: cut by 1 again.
    expect(await send('PUT', '/api/songs/s1/sections/order', { section: 'Chorus', before: null, after: 'Intro' })).toBe(200);
    expect(await send('PUT', '/api/songs/s1/sections/order', { section: 'Intro', before: 'Verse', after: null })).toBe(200);
    expect(layout().sections.map((s) => s.name)).toEqual(['Intro', 'Verse', 'Chorus']);
    expect(tailCut('x')).toBeCloseTo(1);
    expect(tail('x')).toBe(2);
  });

  it('Remove of the clip that cuts it: the full overhang comes back', async () => {
    expect(await send('DELETE', '/api/timeline-clips/n')).toBeLessThan(300);
    expect(tailCut('x')).toBe(0);
    expect(tail('x')).toBe(2);
  });

  it('Smart Clear (Leave Final Clips): the non-final cutter goes, the final overhang stays whole', async () => {
    expect(await send('DELETE', '/api/songs/s1/timeline-clips/non-final')).toBe(204);
    expect(tail('n')).toBeUndefined();
    expect(tailCut('x')).toBe(0);
    expect(tail('x')).toBe(2);
  });

  it('section hide for one track (Drums › Verse): the cutter goes, the overhang comes back', async () => {
    expect(await send('PATCH', '/api/ideas/idea-drums-Verse', {})).toBe(200);
    expect(tail('n')).toBeUndefined();
    expect(tailCut('x')).toBe(0);
    expect(tail('x')).toBe(2);
  });

  it('song-wide section hide (Verse): the cutter goes, the overhang comes back', async () => {
    expect(await send('POST', '/api/songs/s1/sections/hide', { sectionName: 'Verse' })).toBeLessThan(300);
    expect(tail('n')).toBeUndefined();
    expect(tailCut('x')).toBe(0);
    expect(tail('x')).toBe(2);
  });

  it('track hide (Bass): Drums clips and the stored tail are untouched', async () => {
    expect(await send('DELETE', '/api/tracks/bass')).toBeLessThan(300);
    expect(tail('v')).toBeUndefined();
    expect(tail('x')).toBe(2);
    // Verse now holds only n (to 2 s): x is still cut by n at 9.
    expect(tailCut('x')).toBeCloseTo(1);
  });

  it('base length: a stored length that covers the overhang uses it up for good; fit to content leaves it gone', async () => {
    // 24 beats = 12 s at 120 bpm: x (full end 10) is covered completely, tail 0.
    expect(await send('PUT', '/api/songs/s1/sections/base-length', { section: 'Intro', baseLength: 24 })).toBe(200);
    expect(sectionEnd('Intro')).toBeCloseTo(12);
    expect(tailCut('x')).toBe(0);
    expect(tail('x')).toBe(0);
    // Fit to Content: Intro now ends where x does (10 s); nothing hangs over any more.
    expect(await send('PUT', '/api/songs/s1/sections/base-length', { section: 'Intro', baseLength: null })).toBe(200);
    expect(sectionEnd('Intro')).toBeCloseTo(10);
    expect(tailCut('x')).toBe(0);
    expect(tail('x')).toBe(0);
  });
});
