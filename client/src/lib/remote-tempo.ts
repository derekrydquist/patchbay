// A bandmate's tempo or time-signature change reaching an open timeline. Pure logic,
// no React: Timeline keeps the state in a ref and runs these on every timeline poll,
// on every local edit, and whenever something that blocks applying goes away.
//
// The rule: follow the server's CHANGES, not its values. A field is picked up only when
// the polled value differs from the last server value seen — never because it differs
// from the local value — so a poll that left before this browser's own save landed
// (still carrying the old value) can't undo the edit. A picked-up value waits (pending)
// while anything blocks applying it (playing, typing in the tempo box, an edit holding
// the polls, the tempo not loaded yet), and is applied only if it still differs from
// the local value then.

import { DEFAULT_BPM } from './musical-time';
import { capitalize } from './utils';

export interface TempoValues {
  bpm: number;
  timeSignature: string;
}

/** Who made the latest change of each field (stored lowercase), null when unknown. */
export type TempoAuthors = Partial<Record<keyof TempoValues, string | null>>;

export interface RemoteTempoState {
  /** The last tempo values the server sent; null before the first poll. */
  lastSeen: TempoValues | null;
  /** Server changes not applied yet. */
  pending: Partial<TempoValues>;
  /** Who made each pending change, as the poll that brought it said. */
  pendingBy: TempoAuthors;
}

export const INITIAL_REMOTE_TEMPO: RemoteTempoState = { lastSeen: null, pending: {}, pendingBy: {} };

/** The timeline response's stored values with the app's fallbacks (null bpm → 120,
 *  missing time signature → 4/4), the same ones the seeding uses. */
export function serverTempoValues(bpm: number | null | undefined, timeSignature: string | null | undefined): TempoValues {
  return { bpm: bpm ?? DEFAULT_BPM, timeSignature: timeSignature || '4/4' };
}

const FIELDS = ['bpm', 'timeSignature'] as const;

/** One poll's values (and who made the latest change of each). A field that changed
 *  since the last server value seen (or every field, on the first poll) becomes pending,
 *  with that poll's author. */
export function receiveServerTempo(state: RemoteTempoState, incoming: TempoValues, authors: TempoAuthors = {}): RemoteTempoState {
  const pending = { ...state.pending };
  const pendingBy = { ...state.pendingBy };
  let changed = false;
  for (const f of FIELDS) {
    if (state.lastSeen === null || state.lastSeen[f] !== incoming[f]) {
      (pending as Record<string, unknown>)[f] = incoming[f];
      pendingBy[f] = authors[f] ?? null;
      changed = true;
    }
  }
  if (!changed && state.lastSeen !== null) return state;
  return { lastSeen: { ...incoming }, pending, pendingBy };
}

/** This browser changed a field itself: the user's own edit wins over a server change
 *  still waiting, which is dropped. */
export function localTempoEdit(state: RemoteTempoState, field: keyof TempoValues): RemoteTempoState {
  if (!(field in state.pending)) return state;
  const pending = { ...state.pending };
  const pendingBy = { ...state.pendingBy };
  delete pending[field];
  delete pendingBy[field];
  return { ...state, pending, pendingBy };
}

export interface TempoApplyBlockers {
  /** Local tempo seeded from the song (until then there is nothing to compare with). */
  ready: boolean;
  playing: boolean;
  /** The tempo box has focus. */
  typing: boolean;
  /** An edit is holding the timeline polls. */
  editing: boolean;
}

export function tempoApplyBlocked(b: TempoApplyBlockers): boolean {
  return !b.ready || b.playing || b.typing || b.editing;
}

/** Whatever pending can be applied now: nothing while blocked; otherwise every pending
 *  field that differs from the local value (one equal to it, such as this browser's own
 *  saved edit coming back, is dropped silently). Pending is emptied either way. */
export function takeTempoToApply(
  state: RemoteTempoState,
  local: TempoValues,
  blockers: TempoApplyBlockers,
): { state: RemoteTempoState; apply: Partial<TempoValues>; by: TempoAuthors } {
  if (tempoApplyBlocked(blockers) || Object.keys(state.pending).length === 0) return { state, apply: {}, by: {} };
  const apply: Partial<TempoValues> = {};
  const by: TempoAuthors = {};
  for (const f of FIELDS) {
    const v = state.pending[f];
    if (v !== undefined && v !== local[f]) {
      (apply as Record<string, unknown>)[f] = v;
      by[f] = state.pendingBy[f] ?? null;
    }
  }
  return { state: { ...state, pending: {}, pendingBy: {} }, apply, by };
}

/** The gold toast's text for an applied change: "Jordan changed the tempo to 90 BPM",
 *  or without a name "Tempo changed to 90 BPM". The username is capitalized here, the
 *  display layer, as everywhere. */
export function remoteTempoMessages(apply: Partial<TempoValues>, by: TempoAuthors = {}): string[] {
  const out: string[] = [];
  const name = (f: keyof TempoValues) => {
    const n = by[f]?.trim();
    return n ? capitalize(n) : null;
  };
  if (apply.bpm !== undefined) {
    const n = name('bpm');
    out.push(n ? `${n} changed the tempo to ${apply.bpm} BPM` : `Tempo changed to ${apply.bpm} BPM`);
  }
  if (apply.timeSignature !== undefined) {
    const n = name('timeSignature');
    out.push(n ? `${n} changed the time signature to ${apply.timeSignature}` : `Time signature changed to ${apply.timeSignature}`);
  }
  return out;
}
