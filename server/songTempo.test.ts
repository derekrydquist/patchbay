// A bandmate's tempo change reaching an open timeline: the timeline poll carries the
// song's stored tempo and time signature, PATCH /api/songs/:id keeps bpm within 20–300,
// and a drag computed at the old tempo is refused cleanly (400) by checks that always
// read the stored tempo. A tempo change never rewrites a base length (beats) or a stored
// tail. Runs the real routes over HTTP with a stub session against a throwaway SQLite
// file with patchbay.db's schema only (no data; patchbay.db is opened read-only), as the
// other server tests do. Skipped when there is no local patchbay.db.
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { createServer, type Server } from 'http';
import express from 'express';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const SOURCE = path.resolve(import.meta.dirname, '..', 'patchbay.db');

describe.skipIf(!fs.existsSync(SOURCE))('song tempo and the timeline', () => {
  let tmpDir: string;
  let raw: Database.Database;
  let server: Server;
  let base: string;
  let store: typeof import('./storage');

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-song-tempo-'));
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
      ['Intro', 'Verse'].forEach((section, i) => {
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

  type Seed = { track?: string; section: string; offset: number; duration: number; tail?: number };
  const add = (id: string, c: Seed) =>
    raw.prepare(`INSERT INTO timeline_clips (id, track_id, name, type, color, start, duration, section_name, section_offset, is_full_take, trim_start, trim_end, tail_seconds, is_final)
      VALUES (?, ?, ?, 'audio', 'x', 0, ?, ?, ?, 0, 0, NULL, ?, 0)`)
      .run(id, c.track ?? 'drums', id, c.duration, c.section, c.offset, c.tail ?? 0);

  const reset = (introBaseLength: number | null = null) => {
    const now = new Date().toISOString();
    raw.exec("DELETE FROM timeline_clips; DELETE FROM activity_log; DELETE FROM song_sections; UPDATE songs SET bpm = 120, time_signature = '4/4' WHERE id = 's1';");
    raw.prepare('INSERT INTO song_sections (id, song_id, section_name, sort_order, base_length, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('sec-Intro', 's1', 'Intro', 0, introBaseLength, now);
    raw.prepare('INSERT INTO song_sections (id, song_id, section_name, sort_order, base_length, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('sec-Verse', 's1', 'Verse', 1, null, now);
  };
  beforeEach(() => reset());

  const send = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
  };
  const offset = (id: string) =>
    (raw.prepare('SELECT section_offset AS o FROM timeline_clips WHERE id = ?').get(id) as { o: number }).o;
  const tail = (id: string) =>
    (raw.prepare('SELECT tail_seconds AS t FROM timeline_clips WHERE id = ?').get(id) as { t: number }).t;
  const baseLength = (name: string) =>
    (raw.prepare("SELECT base_length AS b FROM song_sections WHERE song_id = 's1' AND section_name = ?").get(name) as { b: number | null }).b;
  const layout = () => store.computeSongLayout('s1');
  const section = (name: string) => layout().sections.find((s) => s.name === name)!;

  describe('GET /api/songs/:id/timeline', () => {
    it('includes the stored bpm and time signature', async () => {
      raw.exec("UPDATE songs SET bpm = 96, time_signature = '3/4' WHERE id = 's1'");
      const { status, body } = await send('GET', '/api/songs/s1/timeline');
      expect(status).toBe(200);
      expect(body?.bpm).toBe(96);
      expect(body?.timeSignature).toBe('3/4');
      expect(Array.isArray(body?.tracks)).toBe(true);
    });

    it('sends a null bpm as null (the client falls back to 120)', async () => {
      raw.exec("UPDATE songs SET bpm = NULL WHERE id = 's1'");
      const { body } = await send('GET', '/api/songs/s1/timeline');
      expect(body?.bpm).toBeNull();
    });

    it('follows a PATCH on the next poll', async () => {
      expect((await send('PATCH', '/api/songs/s1', { bpm: 90 })).status).toBe(200);
      expect((await send('PATCH', '/api/songs/s1', { timeSignature: '6/8' })).status).toBe(200);
      const { body } = await send('GET', '/api/songs/s1/timeline');
      expect(body?.bpm).toBe(90);
      expect(body?.timeSignature).toBe('6/8');
    });
  });

  describe('tempo / time-signature activity rows', () => {
    type Row = { type: string; author: string | null; description: string };
    const rows = () => raw.prepare("SELECT type, author, description FROM activity_log WHERE song_id = 's1' ORDER BY timestamp").all() as Row[];

    it('a real tempo change writes one tempo-changed row with the session author', async () => {
      expect((await send('PATCH', '/api/songs/s1', { bpm: 90 })).status).toBe(200);
      expect(rows()).toEqual([expect.objectContaining({ type: 'tempo-changed', author: 'tester' })]);
    });

    it('a real time-signature change writes one time-signature-changed row', async () => {
      expect((await send('PATCH', '/api/songs/s1', { timeSignature: '3/4' })).status).toBe(200);
      expect(rows()).toEqual([expect.objectContaining({ type: 'time-signature-changed', author: 'tester' })]);
    });

    it('both in one request write both rows', async () => {
      expect((await send('PATCH', '/api/songs/s1', { bpm: 90, timeSignature: '3/4' })).status).toBe(200);
      expect(rows().map((r) => r.type).sort()).toEqual(['tempo-changed', 'time-signature-changed']);
    });

    it('resending the same value writes nothing', async () => {
      expect((await send('PATCH', '/api/songs/s1', { bpm: 120 })).status).toBe(200);
      expect((await send('PATCH', '/api/songs/s1', { timeSignature: '4/4' })).status).toBe(200);
      expect((await send('PATCH', '/api/songs/s1', { bpm: 120, timeSignature: '4/4' })).status).toBe(200);
      expect(rows()).toEqual([]);
    });

    it('a PATCH without either field (e.g. a rename) writes nothing', async () => {
      expect((await send('PATCH', '/api/songs/s1', { name: 's1' })).status).toBe(200);
      expect(rows()).toEqual([]);
    });

    it('a refused bpm writes nothing', async () => {
      expect((await send('PATCH', '/api/songs/s1', { bpm: 500 })).status).toBe(400);
      expect(rows()).toEqual([]);
    });

    it('sort-only: never in the song feed or the band feed', async () => {
      await send('PATCH', '/api/songs/s1', { bpm: 90, timeSignature: '3/4' });
      expect(rows()).toHaveLength(2);
      // A feed-visible row as a control, so an empty feed can't pass this test.
      raw.prepare("INSERT INTO activity_log (id, song_id, band_id, type, description, timestamp, author) VALUES ('ctl', 's1', 'b1', 'section-hidden', 'tester removed Intro', ?, 'tester')").run(Date.now());
      for (const url of ['/api/songs/s1/activity', '/api/activity']) {
        const { status, body } = await send('GET', url);
        expect(status).toBe(200);
        const types = (body as unknown as { type: string }[]).map((e) => e.type);
        expect(types).toContain('section-hidden');
        expect(types).not.toContain('tempo-changed');
        expect(types).not.toContain('time-signature-changed');
      }
    });

    it('the timeline response names the latest author of each, null when none', async () => {
      let { body } = await send('GET', '/api/songs/s1/timeline');
      expect(body?.bpmChangedBy).toBeNull();
      expect(body?.timeSignatureChangedBy).toBeNull();

      await send('PATCH', '/api/songs/s1', { bpm: 90 });
      ({ body } = await send('GET', '/api/songs/s1/timeline'));
      expect(body?.bpmChangedBy).toBe('tester');
      expect(body?.timeSignatureChangedBy).toBeNull();

      // The latest row wins: an older row by someone else doesn't.
      raw.prepare("INSERT INTO activity_log (id, song_id, type, description, timestamp, author) VALUES ('old-ts', 's1', 'time-signature-changed', 'x', 1, 'zed')").run();
      raw.prepare("INSERT INTO activity_log (id, song_id, type, description, timestamp, author) VALUES ('new-ts', 's1', 'time-signature-changed', 'x', ?, 'mara')").run(Date.now() + 1000);
      ({ body } = await send('GET', '/api/songs/s1/timeline'));
      expect(body?.timeSignatureChangedBy).toBe('mara');
      expect(body?.bpmChangedBy).toBe('tester');
    });
  });

  describe('POST /api/songs bpm limits', () => {
    const songCount = () => (raw.prepare("SELECT count(*) AS n FROM songs WHERE band_id = 'b1'").get() as { n: number }).n;

    it.each([19, 301, 0, 120.5, 999])('refuses bpm %s with a 400 and creates nothing', async (bpm) => {
      const before = songCount();
      const { status, body } = await send('POST', '/api/songs', { name: 'New', bpm, sections: ['Intro'], instruments: ['Drums'] });
      expect(status).toBe(400);
      // A fraction is already refused by the song schema, with its own wording.
      expect(String(body?.message)).toMatch(Number.isInteger(bpm) ? /20 to 300/ : /integer/);
      expect(songCount()).toBe(before);
    });

    it.each([20, 300, 140])('accepts bpm %s', async (bpm) => {
      const { status, body } = await send('POST', '/api/songs', { name: `Song ${bpm}`, bpm, sections: ['Intro'], instruments: ['Drums'] });
      expect(status).toBeLessThan(300);
      expect(body?.bpm).toBe(bpm);
    });

    it('still accepts no tempo (null or left out), as for every Idea', async () => {
      const a = await send('POST', '/api/songs', { name: 'No tempo', bpm: null, sections: ['Intro'], instruments: ['Drums'] });
      expect(a.status).toBeLessThan(300);
      expect(a.body?.bpm).toBeNull();
      const b = await send('POST', '/api/songs', { name: 'An idea', type: 'idea', sections: [] });
      expect(b.status).toBeLessThan(300);
      expect(b.body?.bpm).toBeNull();
    });
  });

  describe('PATCH /api/settings defaultBpm limits', () => {
    const storedDefault = async () => (await send('GET', '/api/settings')).body?.defaultBpm;

    it.each([19, 301, 120.5, null, '120'])('refuses defaultBpm %s with a 400 and stores nothing', async (defaultBpm) => {
      const before = await storedDefault();
      const { status, body } = await send('PATCH', '/api/settings', { defaultBpm });
      expect(status).toBe(400);
      expect(String(body?.message)).toMatch(/20 to 300/);
      expect(await storedDefault()).toBe(before);
    });

    it.each([20, 300, 96])('accepts defaultBpm %s', async (defaultBpm) => {
      expect((await send('PATCH', '/api/settings', { defaultBpm })).status).toBe(200);
      expect(await storedDefault()).toBe(defaultBpm);
    });

    it('a save without defaultBpm leaves it unchanged', async () => {
      await send('PATCH', '/api/settings', { defaultBpm: 110 });
      expect((await send('PATCH', '/api/settings', { defaultSections: ['Intro', 'Outro'] })).status).toBe(200);
      expect(await storedDefault()).toBe(110);
    });
  });

  describe('PATCH /api/songs/:id bpm limits', () => {
    it.each([19, 301, 0, -5, 120.5, 1000])('refuses bpm %s with a 400 and stores nothing', async (bpm) => {
      const { status, body } = await send('PATCH', '/api/songs/s1', { bpm });
      expect(status).toBe(400);
      expect(typeof body?.message).toBe('string');
      expect((raw.prepare("SELECT bpm FROM songs WHERE id = 's1'").get() as { bpm: number }).bpm).toBe(120);
    });

    it.each([20, 300, 128])('accepts bpm %s', async (bpm) => {
      const { status, body } = await send('PATCH', '/api/songs/s1', { bpm });
      expect(status).toBe(200);
      expect(body?.bpm).toBe(bpm);
    });

    it('still accepts a change that sends no bpm', async () => {
      expect((await send('PATCH', '/api/songs/s1', { timeSignature: '3/4' })).status).toBe(200);
    });
  });

  // Intro 0–8 (Bass fills it); Drums p at Verse +0. At 120 bpm in 4/4 a bar is 2 s, so
  // p's pickup limit is −2; at 240 bpm a bar is 1 s and the limit is −1.
  describe('a pickup computed at the old tempo', () => {
    beforeEach(() => {
      add('fill', { track: 'bass', section: 'Intro', offset: 0, duration: 8 });
      add('p', { section: 'Verse', offset: 0, duration: 2 });
    });
    const drag = () => send('PUT', '/api/songs/s1/timeline-clips/offsets', { clips: [{ id: 'p', sectionOffset: -2 }] });

    it('control: one bar before the downbeat is allowed at the stored tempo', async () => {
      expect((await drag()).status).toBe(200);
      expect(offset('p')).toBe(-2);
    });

    it('after the tempo goes up, the same drag gets a clean 400 and nothing moves', async () => {
      expect((await send('PATCH', '/api/songs/s1', { bpm: 240 })).status).toBe(200);
      const res = await drag();
      expect(res.status).toBe(400);
      expect(String(res.body?.message)).toMatch(/more than one bar before its section/);
      expect(offset('p')).toBe(0);
    });

    it('after the time signature shortens the bar, the same drag gets a clean 400', async () => {
      expect((await send('PATCH', '/api/songs/s1', { timeSignature: '2/4' })).status).toBe(200);
      const res = await drag();
      expect(res.status).toBe(400);
      expect(String(res.body?.message)).toMatch(/more than one bar before its section/);
      expect(offset('p')).toBe(0);
    });
  });

  // Intro: base length 10 beats; Bass b 2.5 s; Drums x (6 s, tail 5, so it counts only
  // 1 s toward the content). Verse: Drums n at +2.
  // At 120 bpm Intro = 5 s: x ends at 6, n is drawn at 7, nothing is cut. Moving x to
  // +0.8 (end 6.8) still cuts nothing, so a client at 120 allows it.
  // At 200 bpm Intro = 10 beats = 3 s: n is drawn at 5, x is already cut by 1, and the
  // same move would cut it by 1.8 — a growing tail cut.
  describe('an overhang drag computed at the old tempo', () => {
    beforeEach(() => {
      reset(10);
      add('b', { track: 'bass', section: 'Intro', offset: 0, duration: 2.5 });
      add('x', { section: 'Intro', offset: 0, duration: 6, tail: 5 });
      add('n', { section: 'Verse', offset: 2, duration: 1 });
    });
    const drag = () => send('PUT', '/api/songs/s1/timeline-clips/offsets', { clips: [{ id: 'x', sectionOffset: 0.8, tailSeconds: 5 }] });

    it('control: allowed at the stored tempo, no cut', async () => {
      expect(layout().clipTailCuts.get('x') ?? 0).toBeCloseTo(0);
      expect((await drag()).status).toBe(200);
      expect(offset('x')).toBeCloseTo(0.8);
    });

    it('after the tempo goes up, the same drag gets a clean 400 and nothing changes', async () => {
      expect((await send('PATCH', '/api/songs/s1', { bpm: 200 })).status).toBe(200);
      expect(layout().clipTailCuts.get('x') ?? 0).toBeCloseTo(1);
      const res = await drag();
      expect(res.status).toBe(400);
      expect(String(res.body?.message)).toMatch(/can't run into the next clip/);
      expect(offset('x')).toBe(0);
      expect(tail('x')).toBe(5);
    });
  });

  describe('a tempo change rewrites nothing', () => {
    beforeEach(() => {
      reset(10);
      add('b', { track: 'bass', section: 'Intro', offset: 0, duration: 2.5 });
      add('x', { section: 'Intro', offset: 0, duration: 6, tail: 5 });
      add('n', { section: 'Verse', offset: 2, duration: 1 });
    });

    it('the base length stays 10 beats and the section follows the tempo', async () => {
      expect(section('Intro').length).toBeCloseTo(5);
      expect((await send('PATCH', '/api/songs/s1', { bpm: 200 })).status).toBe(200);
      expect(baseLength('Intro')).toBe(10);
      expect(section('Intro').length).toBeCloseTo(3);
      expect((await send('PATCH', '/api/songs/s1', { bpm: 60 })).status).toBe(200);
      expect(baseLength('Intro')).toBe(10);
      expect(section('Intro').length).toBeCloseTo(10);
    });

    it('stored tails and offsets stay as they were; only the layout cut changes', async () => {
      expect((await send('PATCH', '/api/songs/s1', { bpm: 200 })).status).toBe(200);
      expect(tail('x')).toBe(5);
      expect(offset('x')).toBe(0);
      expect(offset('n')).toBe(2);
      expect(layout().clipTailCuts.get('x') ?? 0).toBeCloseTo(1);
      // Back to 120: the full overhang returns.
      expect((await send('PATCH', '/api/songs/s1', { bpm: 120 })).status).toBe(200);
      expect(tail('x')).toBe(5);
      expect(layout().clipTailCuts.get('x') ?? 0).toBeCloseTo(0);
    });

    it('a time-signature change rewrites nothing either', async () => {
      expect((await send('PATCH', '/api/songs/s1', { timeSignature: '3/4' })).status).toBe(200);
      expect(baseLength('Intro')).toBe(10);
      expect(tail('x')).toBe(5);
      expect(offset('x')).toBe(0);
    });
  });
});
