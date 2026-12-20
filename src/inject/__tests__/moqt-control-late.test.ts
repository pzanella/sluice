// The control messages of drafts 18 to 23, checked with the MIT test vectors in the fixtures (see THIRD_PARTY_NOTICES.md).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { controlName, createIetfTracker, type ControlMessage } from '../moqt/control';

interface Vector {
  id: string;
  hex: string;
  decoded?: Record<string, unknown>;
  error?: unknown;
}

const root = join(__dirname, 'fixtures/ietf-control-vectors');
const load = (draft: number, message: string): Vector[] => {
  const file = join(root, `draft${draft}`, `${message}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { vectors: Vector[] }).vectors : [];
};
const bytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
const DRAFTS = [18, 19, 20, 21, 22, 23];

/** Each file, the name of its message, and where each field that Sluice reads is in the decoded vector. */
const MESSAGES: { file: string; name: (draft: number) => string; fields: (draft: number) => Record<string, string> }[] = [
  { file: 'request-update', name: () => 'REQUEST_UPDATE', fields: () => ({ request_id: 'request_id' }) },
  { file: 'request-error', name: () => 'REQUEST_ERROR', fields: () => ({ error_code: 'error_code', retry_interval: 'retry_interval', reason_phrase: 'reason_phrase' }) },
  {
    file: 'publish-namespace',
    name: () => 'PUBLISH_NAMESPACE',
    // From draft 22 the text calls it a prefix.
    fields: (draft) => ({ request_id: 'request_id', [draft >= 22 ? 'track_namespace_prefix' : 'track_namespace']: 'track_namespace' }),
  },
  { file: 'request-ok', name: () => 'REQUEST_OK', fields: () => ({}) },
  { file: 'namespace', name: () => 'NAMESPACE', fields: () => ({ namespace_suffix: 'namespace_suffix' }) },
  { file: 'namespace-done', name: () => 'NAMESPACE_DONE', fields: () => ({ namespace_suffix: 'namespace_suffix' }) },
  { file: 'publish-done', name: () => 'PUBLISH_DONE', fields: () => ({ status_code: 'status_code', stream_count: 'stream_count', reason_phrase: 'reason_phrase' }) },
  { file: 'track-status', name: () => 'TRACK_STATUS', fields: () => ({ request_id: 'request_id', track_namespace: 'track_namespace', track_name: 'track_name' }) },
  { file: 'publish-blocked', name: () => 'PUBLISH_BLOCKED', fields: () => ({ namespace_suffix: 'namespace_suffix', track_name: 'track_name' }) },
  { file: 'publish-skipped', name: () => 'PUBLISH_SKIPPED', fields: () => ({ namespace_suffix: 'namespace_suffix', track_name: 'track_name' }) },
  {
    file: 'goaway',
    name: () => 'GOAWAY',
    fields: (draft) => ({ new_session_uri: 'new_session_uri', timeout: 'timeout', ...(draft === 18 ? { request_id: 'request_id' } : {}) }),
  },
  { file: 'fetch-ok', name: () => 'FETCH_OK', fields: () => ({ end_of_track: 'end_of_track', end_group: 'end_group', end_object: 'end_object' }) },
  { file: 'publish', name: () => 'PUBLISH', fields: () => ({ request_id: 'request_id', track_namespace: 'track_namespace', track_name: 'track_name', track_alias: 'track_alias' }) },
  { file: 'subscribe-namespace', name: () => 'SUBSCRIBE_NAMESPACE', fields: () => ({ request_id: 'request_id', track_namespace_prefix: 'namespace_prefix' }) },
  { file: 'subscribe-tracks', name: () => 'SUBSCRIBE_TRACKS', fields: () => ({ request_id: 'request_id', track_namespace_prefix: 'namespace_prefix' }) },
  { file: 'publish-state-notify', name: () => 'PUBLISH_STATE_NOTIFY', fields: () => ({}) },
];

/** Numbers come as text in the vectors. A GOAWAY of draft 18 can leave out its Request ID. */
function expected(decoded: Record<string, unknown>, fields: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [ours, theirs] of Object.entries(fields)) {
    const value = decoded[theirs];
    if (value === undefined) continue;
    out[ours] = typeof value === 'string' && ours !== 'reason_phrase' && ours !== 'track_name' && ours !== 'new_session_uri' ? Number(value) : value;
  }
  return out;
}

const read = (draft: number, chunks: Uint8Array[], local = true): ControlMessage[] => {
  const messages: ControlMessage[] = [];
  const tracker = createIetfTracker(draft, (message) => messages.push(message));
  for (const chunk of chunks) (local ? tracker.sent : tracker.received)(4, chunk);
  return messages;
};

const cases = DRAFTS.flatMap((draft) =>
  MESSAGES.flatMap((message) => load(draft, message.file).filter((vector) => vector.decoded && vector.error === undefined).map((vector) => ({ draft, message, vector }))),
);

describe('IETF control messages, drafts 18 to 23', () => {
  it('has vectors for each message in each draft where it exists', () => {
    const files = (draft: number): string[] => MESSAGES.filter((message) => load(draft, message.file).length > 0).map((message) => message.file);
    expect(files(18)).toContain('publish-blocked');
    expect(files(19)).toContain('publish-skipped');
    expect(files(23)).not.toContain('fetch-ok');
    for (const draft of DRAFTS) expect(files(draft).length).toBeGreaterThanOrEqual(13);
    expect(cases.length).toBeGreaterThan(300);
  });

  it.each(cases.map(({ draft, message, vector }) => [draft, message.file, vector.id, draft, message, vector] as const))(
    'draft %i, %s %s: its name and fields, whole and byte by byte, from either side',
    (_d, _f, _id, draft, message, vector) => {
      const data = bytes(vector.hex);
      const want = expected(vector.decoded as Record<string, unknown>, message.fields(draft));
      for (const local of [true, false]) {
        const whole = read(draft, [data], local);
        expect(whole).toHaveLength(1);
        expect(controlName(draft, whole[0]?.type as number)).toBe(message.name(draft));
        expect(whole[0]?.fields).toEqual(want);
        expect(read(draft, [...data].map((byte) => Uint8Array.of(byte)), local)[0]?.fields).toEqual(want);
      }
    },
  );

  const broken = DRAFTS.flatMap((draft) => MESSAGES.flatMap((message) => load(draft, message.file).filter((vector) => vector.error !== undefined).map((vector) => [draft, message.file, vector.id, vector.hex] as const)));
  it.each(broken)('draft %i, %s %s: not valid, and nothing breaks', (draft, _f, _id, hex) => {
    for (const message of read(draft, [bytes(hex)])) for (const value of Object.values(message.fields)) expect(['number', 'string', 'object']).toContain(typeof value);
  });

  it('names a type only in the drafts where it has that meaning', () => {
    expect([18, 19].map((draft) => controlName(draft, 0x0f))).toEqual(['PUBLISH_BLOCKED', 'PUBLISH_SKIPPED']);
    expect([18, 19].map((draft) => controlName(draft, 0x1e))).toEqual(['PUBLISH_OK', undefined]);
    expect([19, 20].map((draft) => controlName(draft, 0x22))).toEqual([undefined, 'PUBLISH_STATE_NOTIFY']);
    expect([22, 23].map((draft) => controlName(draft, 0x18))).toEqual(['FETCH_OK', undefined]);
    expect([11, 12].map((draft) => controlName(draft, 0x1d))).toEqual([undefined, 'PUBLISH']);
    expect(controlName(18, 0x20)).toBeUndefined();
  });

  it('a PUBLISH that the server sends names its track alias; one that the app sends does not', () => {
    const vector = load(22, 'publish').find((item) => item.id === 'multi-namespace') ?? load(22, 'publish')[0];
    if (!vector?.decoded) throw new Error('no vector');
    const alias = Number(vector.decoded.track_alias);
    const fromServer = createIetfTracker(22);
    fromServer.received(5, bytes(vector.hex));
    expect(fromServer.nameOf(alias)).toBe(vector.decoded.track_name);
    const fromApp = createIetfTracker(22);
    fromApp.sent(5, bytes(vector.hex));
    expect(fromApp.nameOf(alias)).toBeUndefined();
  });

  it('a SUBSCRIBE that the server sends shows its fields and names nothing', () => {
    const vector = load(18, 'subscribe')[0] as Vector;
    const tracker = createIetfTracker(18, () => undefined);
    const messages = read(18, [bytes(vector.hex)], false);
    expect(messages[0]?.fields).toMatchObject({ request_id: 1, track_name: 'video' });
    tracker.received(5, bytes(vector.hex));
    expect(tracker.fetchOf(1)).toBeUndefined();
  });
});
