// The control messages of drafts 7 to 17, checked with the MIT test vectors in the fixtures (see THIRD_PARTY_NOTICES.md).
// The name of each message is the name of its file, and its fields are the decoded fields of the vector before the parameters.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { controlName, createIetfTracker, type ControlMessage } from '../moqt/control';

interface Vector {
  id: string;
  hex: string;
  decoded?: Record<string, unknown>;
  error?: unknown;
}
interface VectorFile {
  message_type_id: string;
  vectors: Vector[];
}

const root = join(__dirname, 'fixtures/ietf-control-vectors');
const DRAFTS = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
/** SUBSCRIBE and FETCH have their own tests (moqt-control.test.ts). */
const OWN_TESTS = new Set(['subscribe', 'fetch']);
const TEXT = new Set(['reason_phrase', 'track_name', 'new_session_uri']);
/** Not read: what comes after the fields that Sluice shows. */
const NOT_READ = new Set(['parameters', 'track_properties', 'track_extensions', 'options']);

const files = (draft: number): { message: string; file: VectorFile }[] => {
  const folder = join(root, `draft${String(draft).padStart(2, '0')}`);
  return readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({ message: name.slice(0, -5), file: JSON.parse(readFileSync(join(folder, name), 'utf8')) as VectorFile }));
};
const bytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
const hexVersion = (value: unknown): string => `0x${Number(value).toString(16)}`;

/** Some fields have another name in Sluice, so that the name says what the number is. */
function rename(message: string, key: string): string {
  if (key === 'namespace_prefix') return 'track_namespace_prefix';
  if (message === 'max-subscribe-id' && key === 'subscribe_id') return 'max_subscribe_id';
  if (message === 'max-request-id' && key === 'request_id') return 'max_request_id';
  if (message === 'requests-blocked' && key === 'request_id') return 'maximum_request_id';
  return key;
}

/** The decoded vector as Sluice shows it: numbers as numbers, a location as two numbers, a version as hex text. */
function expected(message: string, decoded: Record<string, unknown>): ControlMessage['fields'] {
  const out: ControlMessage['fields'] = {};
  for (const [key, value] of Object.entries(decoded)) {
    // What follows a filter type depends on it: Sluice stops there.
    if ('filter_type' in out) break;
    if (NOT_READ.has(key)) continue;
    if (key.endsWith('_location') && typeof value === 'object' && value !== null) {
      const location = value as { group: string; object: string };
      const prefix = key.slice(0, -'_location'.length);
      out[`${prefix}_group`] = Number(location.group);
      out[`${prefix}_object`] = Number(location.object);
    } else if (key === 'supported_versions') out[key] = (value as unknown[]).map(hexVersion);
    else if (key === 'selected_version') out[key] = hexVersion(value);
    else if (Array.isArray(value)) out[rename(message, key)] = value as string[];
    else out[rename(message, key)] = TEXT.has(key) ? String(value) : Number(value);
  }
  return out;
}

const read = (draft: number, chunks: Uint8Array[], local: boolean): ControlMessage[] => {
  const messages: ControlMessage[] = [];
  const tracker = createIetfTracker(draft, (message) => messages.push(message));
  for (const chunk of chunks) (local ? tracker.sent : tracker.received)(4, chunk);
  return messages;
};

const cases = DRAFTS.flatMap((draft) =>
  files(draft)
    .filter(({ message }) => !OWN_TESTS.has(message))
    .flatMap(({ message, file }) => file.vectors.filter((vector) => vector.decoded && vector.error === undefined).map((vector) => [draft, message, vector.id, vector] as const)),
);

describe('IETF control messages, drafts 7 to 17', () => {
  it('has vectors for each draft', () => {
    for (const draft of DRAFTS) expect(files(draft).length).toBeGreaterThanOrEqual(18);
    expect(cases.length).toBeGreaterThan(700);
  });

  it.each(cases)('draft %i, %s %s: its name and fields, whole and byte by byte, from either side', (draft, message, _id, vector) => {
    const data = bytes(vector.hex);
    const want = expected(message, vector.decoded as Record<string, unknown>);
    for (const local of [true, false]) {
      const whole = read(draft, [data], local);
      expect(whole).toHaveLength(1);
      expect(controlName(draft, whole[0]?.type as number)).toBe(message.toUpperCase().replaceAll('-', '_'));
      expect(whole[0]?.fields).toEqual(want);
      expect(read(draft, [...data].map((byte) => Uint8Array.of(byte)), local)[0]?.fields).toEqual(want);
    }
  });

  const broken = DRAFTS.flatMap((draft) =>
    files(draft).flatMap(({ message, file }) => file.vectors.filter((vector) => vector.error !== undefined).map((vector) => [draft, message, vector.id, vector.hex] as const)),
  );
  it.each(broken)('draft %i, %s %s: not valid, and nothing breaks', (draft, _m, _id, hex) => {
    for (const local of [true, false]) {
      for (const message of read(draft, [bytes(hex)], local)) for (const value of Object.values(message.fields)) expect(['number', 'string', 'object']).toContain(typeof value);
    }
  });

  it('names a type only in the drafts that have it', () => {
    for (const draft of DRAFTS) {
      const types = new Set(files(draft).map(({ file }) => parseInt(file.message_type_id, 16)));
      for (let type = 0; type <= 0x60; type++) expect([draft, type, controlName(draft, type) !== undefined]).toEqual([draft, type, types.has(type)]);
      expect(controlName(draft, 0x2f00) !== undefined).toBe(types.has(0x2f00));
    }
  });

  it('a PUBLISH that the server sends names its track alias, from draft 12; one that the app sends does not', () => {
    for (const draft of [12, 14, 16, 17]) {
      const vector = files(draft).find(({ message }) => message === 'publish')?.file.vectors.find((item) => item.decoded);
      if (!vector?.decoded) throw new Error('no vector');
      const alias = Number(vector.decoded.track_alias);
      const fromServer = createIetfTracker(draft);
      fromServer.received(0, bytes(vector.hex));
      expect(fromServer.nameOf(alias)).toBe(vector.decoded.track_name);
      const fromApp = createIetfTracker(draft);
      fromApp.sent(0, bytes(vector.hex));
      expect(fromApp.nameOf(alias)).toBeUndefined();
    }
  });

  it('a SUBSCRIBE_OK names the alias only when the server sends it', () => {
    const first = (message: string): Vector => {
      const vector = files(14).find((item) => item.message === message)?.file.vectors.find((item) => item.decoded);
      if (!vector) throw new Error('no vector');
      return vector;
    };
    const subscribe = bytes(first('subscribe').hex);
    const ok = first('subscribe-ok');
    const alias = Number(ok.decoded?.track_alias);
    const app = createIetfTracker(14);
    app.sent(0, subscribe);
    app.received(0, bytes(ok.hex));
    expect(app.nameOf(alias)).toBe(first('subscribe').decoded?.track_name);
    const server = createIetfTracker(14);
    server.received(0, subscribe);
    server.sent(0, bytes(ok.hex));
    expect(server.nameOf(alias)).toBeUndefined();
  });

  it('a FETCH that the server sends says nothing about the fetch streams of the app', () => {
    const vector = files(14).find(({ message }) => message === 'fetch')?.file.vectors.find((item) => item.decoded);
    if (!vector?.decoded) throw new Error('no vector');
    const tracker = createIetfTracker(14);
    tracker.received(0, bytes(vector.hex));
    expect(tracker.fetchOf(Number(vector.decoded.request_id))).toBeUndefined();
  });
});
