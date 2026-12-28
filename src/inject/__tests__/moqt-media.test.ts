import { describe, expect, it } from 'vitest';
import { parseCatalog, type Rendition } from '../../shared/catalog';
import { createLiteTracker } from '../moqt/lite';
import { analyzeFrame, isInitSegment, looksLikeJson } from '../moqt/media';

const fromHex = (hex: string): Uint8Array<ArrayBuffer> => Uint8Array.from((hex.match(/../g) ?? []).map((b) => parseInt(b, 16)));
const legacyAvc: Rendition = { name: '2.avc3', kind: 'video', codec: 'avc3.64001f', container: 'legacy' };
const STAMP = 'c0000025c8490fd5';

function moof(trunFlags: number, firstFlags: number | null, tfhdFlags = 0, defaultFlags = 0): Uint8Array<ArrayBuffer> {
  const u32 = (v: number): number[] => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const box = (type: string, body: number[]): number[] => [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body];
  const tfhd = box('tfhd', [...u32(tfhdFlags), ...u32(1), ...(tfhdFlags & 0x20 ? u32(defaultFlags) : [])]);
  const trun = box('trun', [...u32(trunFlags), ...u32(1), ...(trunFlags & 1 ? u32(100) : []), ...(firstFlags === null ? [] : u32(firstFlags))]);
  return Uint8Array.from(box('moof', box('traf', [...tfhd, ...trun])));
}

describe('analyzeFrame', () => {
  it('reads a real keyframe head, with an IDR after SPS, PPS and SEI', () => {
    // The head of a real frame of a live H.264 stream, then the NAL units that follow the SPS in such a frame.
    const data = fromHex(`${STAMP}00000001091000000001 6764001f 0000000168eb 0000000106 05 0000000165 88`.replace(/ /g, ''));
    expect(analyzeFrame(data, legacyAvc)).toEqual({ key: true, mediaUs: 0x25c8490fd5 });
  });

  it('reads a real delta frame head', () => {
    const data = fromHex(`${STAMP}000000010930000000010601020081800000000141 9a`.replace(/ /g, ''));
    expect(analyzeFrame(data, legacyAvc).key).toBe(false);
  });

  it('reads the NAL types of HEVC', () => {
    const hevc = { ...legacyAvc, codec: 'hev1.1.6' };
    expect(analyzeFrame(fromHex(`${STAMP}000000012601`), hevc).key).toBe(true);
    expect(analyzeFrame(fromHex(`${STAMP}000000010201`), hevc).key).toBe(false);
  });

  it('gives audio its timestamp but no key, and says nothing for no catalog or a codec it does not read', () => {
    expect(analyzeFrame(fromHex(`${STAMP}0000000165`), { ...legacyAvc, kind: 'audio' })).toEqual({ mediaUs: 0x25c8490fd5 });
    expect(analyzeFrame(fromHex(`${STAMP}0000000165`), { ...legacyAvc, kind: 'audio', container: 'cmaf' })).toEqual({});
    expect(analyzeFrame(fromHex(`${STAMP}0000000165`), undefined)).toEqual({});
    expect(analyzeFrame(fromHex(`${STAMP}0000000165`), { ...legacyAvc, codec: 'vp8' })).toEqual({ mediaUs: 0x25c8490fd5 });
  });

  // The heads of real frames, made with ffmpeg from its test picture.
  it.each([
    ['AV1 key frame, after a delimiter and a sequence header', 'av01.0.04M.08', '12000a0b000000043cfecc4af9004032952210008640808204101fbc', true],
    ['AV1 delta frame', 'av01.0.04M.08', '120032a3043006001b6d6d2a460000008000c00046da69ec1be17313', false],
    ['AV1 frame that is not shown', 'av01.0.04M.08', '120032fa1b2810002492493d10c102081040bf78101c00d87bef296d', false],
    ['AV1 frame that shows an older one', 'av01.0.04M.08', '12001a01e8', false],
    ['VP9 key frame', 'vp09.00.10.08', '824983420013f00b360438241c18420009307fd9', true],
    ['VP9 delta frame', 'vp9', '86004092f0e15580001870c94ece00007edfffb0', false],
    ['VP9 key frame of profile 2', 'vp09.02.10.10', '924983420009f8059b021c120e0c2c0004e07fd9', true],
    ['VP9 delta frame of profile 2', 'vp09.02.10.10', '96004092f0d140000034768f7ed71f1c0993b9a6', false],
    ['VP9 key frame of profile 3', 'vp09.03.10.10', 'b124c1a100009f8059b021c120e0c2c0004b007f', true],
    ['VP9 delta frame of profile 3', 'vp09.03.10.10', 'b30020497860a0000048769886888f5ae07c1d61', false],
  ])('reads a real %s', (_name, codec, hex, key) => {
    expect(analyzeFrame(fromHex(STAMP + hex), { ...legacyAvc, codec })).toEqual({ key, mediaUs: 0x25c8490fd5 });
  });

  it.each([
    ['a key frame with no sequence header', '1200320110', false],
    ['a key frame that is not shown', '0a0100320100', false],
    ['an intra-only frame', '0a0100320150', false],
    ['a frame header OBU with an extension', '0e0001001e000110', true],
    ['a last OBU with no size', '0a01003010', true],
    ['a reduced still picture', '0a0118320100', true],
    ['a metadata OBU before the frame', '0a01002a03ffffff320110', true],
    ['a size in more bytes than needed', '0a810000320110', true],
    ['no frame', '12000a0100', undefined],
    ['the forbidden bit', '8a0100320110', undefined],
    ['a size that does not end', '0affffffffffff', undefined],
    ['an empty frame', '0a01003200', undefined],
  ])('reads AV1 OBUs: %s', (_name, hex, key) => {
    expect(analyzeFrame(fromHex(STAMP + hex), { ...legacyAvc, codec: 'av01.0.04M.08' }).key).toBe(key);
  });

  it.each([
    ['a frame that shows an older one', '88', false],
    ['a frame that shows an older one, in profile 3', 'b4', false],
    ['no marker', '42', undefined],
    ['no bytes', '', undefined],
  ])('reads a VP9 header: %s', (_name, hex, key) => {
    expect(analyzeFrame(fromHex(STAMP + hex), { ...legacyAvc, codec: 'vp09.00.10.08' }).key).toBe(key);
  });

  describe('LOC: the payload is the frame, with no timestamp', () => {
    const loc = (codec: string): Rendition => ({ name: 'v', kind: 'video', codec, container: 'loc', bareFrames: true });
    /** A NAL unit with its length before it. */
    const unit = (size: number, ...head: number[]): number[] => [0, 0, size >> 8, size & 0xff, ...head, ...Array.from({ length: size - head.length }, () => 0x55)];
    const frame = (...parts: number[][]): Uint8Array<ArrayBuffer> => Uint8Array.from(parts.flat());

    it.each([
      ['H.264 key frame after SEI', 'avc1.64000d', frame(unit(20, 0x06), unit(900, 0x65)), true],
      ['H.264 delta frame', 'avc3.64000d', frame(unit(617, 0x41)), false],
      ['H.265 key frame', 'hvc1.1.6', frame(unit(12, 0x40, 1), unit(700, 0x26, 1)), true],
      // Its length, 0x144, reads as a start code of 3 bytes, and 0x44 as a NAL unit of another type.
      ['H.265 delta frame of 324 bytes', 'hvc1.1.6', frame(unit(324, 0x00, 1)), false],
      ['H.264 delta frame of 357 bytes, 0x165', 'avc1.64000d', frame(unit(357, 0x41)), false],
      ['H.264 with start codes of 4 bytes', 'avc3.64000d', frame([0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x65, 0x88]), true],
      ['H.264 with start codes of 3 bytes', 'avc3.64000d', frame([0, 0, 1, 0x67, 0x64, 0, 0, 1, 0x65, 0x88]), true],
      ['AV1 key frame', 'av01.0.05M.08', fromHex('12000a0b000000043cfecc4af9004032952210008640'), true],
      ['AV1 delta frame', 'av01.0.05M.08', fromHex('120032a3043006001b6d6d2a4600'), false],
      ['VP9 key frame', 'vp09.00.10.08', fromHex('824983420013f00b36'), true],
      ['VP9 delta frame', 'vp09.00.10.08', fromHex('86004092f0e155'), false],
      ['no picture', 'avc1.64000d', frame(unit(20, 0x67)), undefined],
      ['nothing', 'avc1.64000d', new Uint8Array(0), undefined],
      ['lengths that do not fit', 'avc1.64000d', frame([0, 0, 9, 9, 0x65, 1, 2]), undefined],
    ])('%s', (_name, codec, data, key) => {
      expect(analyzeFrame(data, loc(codec))).toEqual(key === undefined ? {} : { key });
    });

    it('reads the first bytes of a frame when it knows the size of all of it', () => {
      const whole = frame(unit(20, 0x06), unit(900, 0x65));
      expect(analyzeFrame(whole.subarray(0, 100), loc('avc1'), whole.length)).toEqual({ key: true });
      expect(analyzeFrame(whole.subarray(0, 10), loc('avc1'), whole.length)).toEqual({});
    });

    it('is only for a tracks list: a moq-lite loc container has properties before the frame', () => {
      const list = parseCatalog(JSON.stringify({ tracks: [{ name: 'v', role: 'video', codec: 'avc1', packaging: 'loc' }] }));
      expect(list?.[0]).toMatchObject({ container: 'loc', bareFrames: true });
      const lite = parseCatalog(JSON.stringify({ video: { renditions: { v: { codec: 'vp09', container: { kind: 'loc' } } } } }));
      expect(analyzeFrame(fromHex('824983420013f00b36'), lite?.[0])).toEqual({});
    });
  });

  it('says nothing about a key with no picture in the bytes', () => {
    expect(analyzeFrame(fromHex(`${STAMP}00000001091000000001 67`.replace(/ /g, '')), legacyAvc).key).toBeUndefined();
  });

  it.each([
    ['first sample flags, sync', moof(0x4, 0x02000000), true],
    ['first sample flags, not sync', moof(0x4, 0x01010000), false],
    ['with a data offset', moof(0x5, 0x01010000), false],
    ['per sample flags', moof(0x400, 0x02000000), true],
    ['the default of the tfhd', moof(0x1, null, 0x20, 0x01010000), false],
  ])('reads a moof: %s', (_name, data, key) => {
    expect(analyzeFrame(data, undefined).key).toBe(key);
  });

  it('does not throw on a cut or odd moof', () => {
    const data = moof(0x4, 0);
    for (let end = 0; end < data.length; end++) expect(() => analyzeFrame(data.subarray(0, end), undefined)).not.toThrow();
    expect(analyzeFrame(Uint8Array.of(0, 0, 0, 4, 0x6d, 0x6f, 0x6f, 0x66), undefined)).toEqual({});
  });
});

describe('catalog', () => {
  const real = '{"video":{"renditions":{"2.avc3":{"codec":"avc3.64001f","codedWidth":854,"codedHeight":480,"bitrate":2090432,"container":{"kind":"legacy"}}}},"audio":{"renditions":{"0.aac":{"codec":"mp4a.40.2","sampleRate":48000,"numberOfChannels":2,"bitrate":242818,"container":{"kind":"legacy"}}}}}';

  it('reads the renditions of a real catalog', () => {
    expect(parseCatalog(real)).toEqual([
      { name: '2.avc3', kind: 'video', codec: 'avc3.64001f', container: 'legacy', width: 854, height: 480, bitrate: 2090432 },
      { name: '0.aac', kind: 'audio', codec: 'mp4a.40.2', container: 'legacy', bitrate: 242818, sampleRate: 48000, channels: 2 },
    ]);
  });

  it.each([['{'], ['null'], ['[]'], ['{}'], ['{"video":1}'], ['{"video":{"renditions":{"x":1}}}']])('finds nothing in %s', (json) => {
    expect(parseCatalog(json)).toBeNull();
  });

  it('reads the catalog of a stream once, and marks keyframes after it', () => {
    const seen: string[] = [];
    const tracker = createLiteTracker(6, (_broadcast, json) => seen.push(json));
    const catalogTrack = { broadcast: 'b', name: 'catalog.json' };
    const bytes = new TextEncoder().encode(real);
    const video = { broadcast: 'b', name: '2.avc3' };
    const frame = fromHex(`${STAMP}0000000165`);
    expect(tracker.frameFacts(video, frame).key).toBeUndefined();
    expect(tracker.frameFacts(catalogTrack, bytes)).toEqual({});
    expect(tracker.frameFacts(catalogTrack, bytes)).toEqual({});
    expect(seen.length).toBe(1);
    expect(tracker.frameFacts(video, frame).key).toBe(true);
    expect(tracker.frameFacts({ broadcast: 'other', name: '2.avc3' }, frame).key).toBeUndefined();
  });
});

describe('catalog with a tracks list (IETF MoQT sessions)', () => {
  const msf = JSON.stringify({
    version: 1,
    tracks: [
      { name: 'video-1080', packaging: 'cmaf', role: 'video', codec: 'avc1.640028', width: 1920, height: 1080, framerate: 30, bitrate: 6_000_000, initData: 'AAAA' },
      { name: 'audio-en', packaging: 'cmaf', role: 'audio', codec: 'mp4a.40.2', bitrate: 128_000, samplerate: 48_000, channelConfig: '2' },
      { name: 'no-role', codec: 'opus', samplerate: 48_000, channelConfig: 1 },
      { name: 'unknown', codec: 'x' },
    ],
  });

  it('reads name, codec, size, bitrate, sample rate and channels', () => {
    expect(parseCatalog(msf)).toEqual([
      { name: 'video-1080', kind: 'video', codec: 'avc1.640028', container: 'cmaf', width: 1920, height: 1080, bitrate: 6_000_000 },
      { name: 'audio-en', kind: 'audio', codec: 'mp4a.40.2', container: 'cmaf', bitrate: 128_000, sampleRate: 48_000, channels: 2 },
      { name: 'no-role', kind: 'audio', codec: 'opus', container: '', sampleRate: 48_000, channels: 1 },
    ]);
  });

  it('is null for a tracks list with nothing it can read', () => {
    expect(parseCatalog(JSON.stringify({ tracks: [{ name: 'x' }, 7, null] }))).toBeNull();
  });
});

describe('CMAF fragment that starts with styp', () => {
  const box = (type: string, body: number[]): number[] => {
    const size = 8 + body.length;
    return [size >>> 24, (size >> 16) & 0xff, (size >> 8) & 0xff, size & 0xff, ...Array.from(type, (c) => c.charCodeAt(0)), ...body];
  };
  const u32 = (n: number): number[] => [n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  // trun flags 0x000205: data offset, first sample flags, sample sizes. tfhd flags 0x020020: default base is moof, default flags.
  const fragment = (firstFlags: number): Uint8Array => {
    const tfhd = box('tfhd', [...u32(0x020020), ...u32(1), ...u32(0x01010000)]);
    const trun = box('trun', [...u32(0x000205), ...u32(1), ...u32(0), ...u32(firstFlags), ...u32(10)]);
    return Uint8Array.from([...box('styp', Array.from('cmfscmfs', (c) => c.charCodeAt(0))), ...box('moof', box('traf', [...tfhd, ...trun])), ...box('mdat', [1, 2])]);
  };

  it('finds the key frame from the first sample flags, after the styp box', () => {
    expect(analyzeFrame(fragment(0x02000000), undefined)).toEqual({ key: true });
    expect(analyzeFrame(fragment(0x01010000), undefined)).toEqual({ key: false });
  });

  it('knows an init segment, which is not media to skip', () => {
    expect(isInitSegment(Uint8Array.from([...box('ftyp', Array.from('isom', (c) => c.charCodeAt(0))), ...box('moov', [])]))).toBe(true);
    expect(isInitSegment(Uint8Array.from(box('moov', [])))).toBe(true);
    expect(isInitSegment(fragment(0x02000000))).toBe(false);
    expect(isInitSegment(Uint8Array.from([0, 0, 0]))).toBe(false);
  });

  it('knows a JSON catalog from its first bytes', () => {
    const text = (value: string): Uint8Array => new TextEncoder().encode(value);
    expect(looksLikeJson(text(' {"tracks":[]}'))).toBe(true);
    expect(looksLikeJson(text('[1]'))).toBe(true);
    expect(looksLikeJson(fragment(0x02000000))).toBe(false);
    expect(looksLikeJson(new Uint8Array(0))).toBe(false);
  });
});
