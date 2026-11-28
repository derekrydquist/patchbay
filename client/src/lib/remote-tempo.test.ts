import { describe, expect, it } from 'vitest';
import {
  INITIAL_REMOTE_TEMPO,
  localTempoEdit,
  receiveServerTempo,
  remoteTempoMessages,
  serverTempoValues,
  takeTempoToApply,
  type RemoteTempoState,
  type TempoApplyBlockers,
  type TempoValues,
} from './remote-tempo';

const FREE: TempoApplyBlockers = { ready: true, playing: false, typing: false, editing: false };
const v = (bpm: number, timeSignature = '4/4'): TempoValues => ({ bpm, timeSignature });

// One poll, then try to apply with the given local values and blockers.
function poll(state: RemoteTempoState, server: TempoValues, local: TempoValues, blockers = FREE) {
  return takeTempoToApply(receiveServerTempo(state, server), local, blockers);
}

describe('serverTempoValues', () => {
  it('uses the same fallbacks as the seed: null bpm → 120, missing time signature → 4/4', () => {
    expect(serverTempoValues(null, null)).toEqual(v(120, '4/4'));
    expect(serverTempoValues(undefined, '')).toEqual(v(120, '4/4'));
    expect(serverTempoValues(90, '3/4')).toEqual(v(90, '3/4'));
  });
});

describe('follow server changes, not server values', () => {
  it('first poll equal to the seeded values applies nothing', () => {
    const { apply } = poll(INITIAL_REMOTE_TEMPO, v(120), v(120));
    expect(apply).toEqual({});
  });

  it("a bandmate's change is applied once", () => {
    let { state } = poll(INITIAL_REMOTE_TEMPO, v(120), v(120));
    const r = poll(state, v(90), v(120));
    expect(r.apply).toEqual({ bpm: 90 });
    state = r.state;
    // The same value on the next poll (local is now 90) changes nothing.
    expect(poll(state, v(90), v(90)).apply).toEqual({});
  });

  it('a time-signature change is applied on its own', () => {
    const { state } = poll(INITIAL_REMOTE_TEMPO, v(120), v(120));
    expect(poll(state, v(120, '3/4'), v(120)).apply).toEqual({ timeSignature: '3/4' });
  });

  it('a poll that left before my own save landed (old value) never undoes my edit', () => {
    let { state } = poll(INITIAL_REMOTE_TEMPO, v(120), v(120));
    state = localTempoEdit(state, 'bpm'); // I typed 130; the save is in flight.
    const stale = poll(state, v(120), v(130));
    expect(stale.apply).toEqual({});
    // Then my save lands and comes back: equal to local → dropped silently.
    const own = poll(stale.state, v(130), v(130));
    expect(own.apply).toEqual({});
    expect(own.state.pending).toEqual({});
  });

  it('my own edit drops a bandmate change still waiting', () => {
    let state = receiveServerTempo(receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120)), v(90));
    state = localTempoEdit(state, 'bpm');
    expect(takeTempoToApply(state, v(130), FREE).apply).toEqual({});
  });

  it('a local edit of one field keeps the other field waiting', () => {
    let state = receiveServerTempo(receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120)), v(90, '3/4'));
    state = localTempoEdit(state, 'bpm');
    expect(takeTempoToApply(state, v(130), FREE).apply).toEqual({ timeSignature: '3/4' });
  });

  it('a change back and forth between polls while blocked applies the latest value', () => {
    let state = receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120));
    state = receiveServerTempo(state, v(90));
    state = receiveServerTempo(state, v(100));
    expect(takeTempoToApply(state, v(120), FREE).apply).toEqual({ bpm: 100 });
  });

  it('a change that returns to the local value while waiting applies nothing', () => {
    let state = receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120));
    state = receiveServerTempo(state, v(90));
    state = receiveServerTempo(state, v(120));
    expect(takeTempoToApply(state, v(120), FREE).apply).toEqual({});
  });

  it('a poll with nothing new keeps the same state object', () => {
    const state = receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120));
    expect(receiveServerTempo(state, v(120))).toBe(state);
  });
});

describe('deferral', () => {
  const waiting = () => receiveServerTempo(receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120)), v(90, '3/4'));

  it.each([
    ['playing', { ...FREE, playing: true }],
    ['typing in the tempo box', { ...FREE, typing: true }],
    ['an edit holding the polls', { ...FREE, editing: true }],
    ['the tempo not seeded yet', { ...FREE, ready: false }],
  ])('waits while %s, then applies', (_label, blocked) => {
    const held = takeTempoToApply(waiting(), v(120), blocked);
    expect(held.apply).toEqual({});
    expect(held.state.pending).toEqual({ bpm: 90, timeSignature: '3/4' });
    expect(takeTempoToApply(held.state, v(120), FREE).apply).toEqual({ bpm: 90, timeSignature: '3/4' });
  });

  it('the first poll waits for the seed, then applies only a real difference', () => {
    const state = receiveServerTempo(INITIAL_REMOTE_TEMPO, v(90));
    expect(takeTempoToApply(state, v(120), { ...FREE, ready: false }).apply).toEqual({});
    // Seeded at 90 (same as the server): nothing to apply.
    expect(takeTempoToApply(state, v(90), FREE).apply).toEqual({});
  });
});

describe('remoteTempoMessages', () => {
  it('names who made each change, capitalized', () => {
    expect(remoteTempoMessages({ bpm: 90 }, { bpm: 'jordan' })).toEqual(['Jordan changed the tempo to 90 BPM']);
    expect(remoteTempoMessages({ timeSignature: '3/4' }, { timeSignature: 'alex' })).toEqual(['Alex changed the time signature to 3/4']);
  });

  it("falls back to the nameless wording when the name is missing", () => {
    expect(remoteTempoMessages({ bpm: 90 })).toEqual(['Tempo changed to 90 BPM']);
    expect(remoteTempoMessages({ bpm: 90 }, { bpm: null })).toEqual(['Tempo changed to 90 BPM']);
    expect(remoteTempoMessages({ bpm: 90 }, { bpm: '  ' })).toEqual(['Tempo changed to 90 BPM']);
    expect(remoteTempoMessages({ timeSignature: '3/4' }, { bpm: 'jordan' })).toEqual(['Time signature changed to 3/4']);
    expect(remoteTempoMessages({})).toEqual([]);
  });
});

describe('authors travel with their change', () => {
  it('the poll that brought a change names its author when it is applied', () => {
    let state = receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120), { bpm: null, timeSignature: null });
    state = receiveServerTempo(state, v(90, '3/4'), { bpm: 'jordan', timeSignature: 'alex' });
    const { apply, by } = takeTempoToApply(state, v(120), FREE);
    expect(apply).toEqual({ bpm: 90, timeSignature: '3/4' });
    expect(by).toEqual({ bpm: 'jordan', timeSignature: 'alex' });
  });

  it('a later change while waiting takes the later author', () => {
    let state = receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120));
    state = receiveServerTempo(state, v(90), { bpm: 'jordan' });
    state = receiveServerTempo(state, v(100), { bpm: 'alex' });
    expect(takeTempoToApply(state, v(120), FREE).by).toEqual({ bpm: 'alex' });
  });

  it('only the changed field takes an author from a poll', () => {
    let state = receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120));
    state = receiveServerTempo(state, v(90), { bpm: 'jordan', timeSignature: 'alex' });
    const { apply, by } = takeTempoToApply(state, v(120), FREE);
    expect(apply).toEqual({ bpm: 90 });
    expect(by).toEqual({ bpm: 'jordan' });
  });

  it('my own change coming back gives no author and no message', () => {
    let state = receiveServerTempo(INITIAL_REMOTE_TEMPO, v(120));
    state = localTempoEdit(state, 'bpm');
    const r = takeTempoToApply(receiveServerTempo(state, v(130), { bpm: 'jordan' }), v(130), FREE);
    expect(r.apply).toEqual({});
    expect(remoteTempoMessages(r.apply, r.by)).toEqual([]);
  });
});
