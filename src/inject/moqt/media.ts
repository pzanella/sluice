// Finds keyframes and media time in a frame, from its first bytes. Pure code, for the hot path: it reads at most SCAN_BYTES, and copies nothing.
import type { Rendition } from '../../shared/catalog';
import { readVarint } from './version';

const SCAN_BYTES = 16 * 1024;
const NON_SYNC = 0x10000;
/** Far more than an encoder makes for one frame. */
const MAX_NAL_UNITS = 512;
const OBU_SEQUENCE_HEADER = 1;
const OBU_FRAME_HEADER = 3;
const OBU_FRAME = 6;

export interface FrameFacts {
  key?: boolean;
  /** Microseconds, from the frame itself. */
  mediaUs?: number;
}

/** Boxes that can come before `moof` in a CMAF fragment. */
const BEFORE_MOOF = new Set(['styp', 'prft', 'emsg', 'sidx']);

/** A CMAF init segment (`ftyp` or `moov` first): a player needs it before any fragment, so it is not media to skip. */
export function isInitSegment(payload: Uint8Array): boolean {
  if (payload.length < 8) return false;
  const type = String.fromCharCode(payload[4] as number, payload[5] as number, payload[6] as number, payload[7] as number);
  return type === 'ftyp' || type === 'moov';
}

/** A JSON object or list first, as a catalog: kept like a catalog also when its stream comes before the name of its track. */
export function looksLikeJson(payload: Uint8Array): boolean {
  for (let at = 0; at < payload.length && at < 64; at++) {
    const byte = payload[at] as number;
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue;
    return byte === 0x7b || byte === 0x5b;
  }
  return false;
}

/** A `moof` box, after the boxes that can come before it: the sync flag of the first sample of the first `traf`. Null if the flags are not there. */
function cmafKey(data: Uint8Array): boolean | null {
  for (let at = 0; at + 8 <= data.length; ) {
    const size = ((data[at] as number) * 2 ** 24) + (((data[at + 1] as number) << 16) | ((data[at + 2] as number) << 8) | (data[at + 3] as number));
    const type = String.fromCharCode(data[at + 4] as number, data[at + 5] as number, data[at + 6] as number, data[at + 7] as number);
    if (type === 'moof') return moofKey(data.subarray(at));
    if (!BEFORE_MOOF.has(type) || size < 8) return null;
    at += size;
  }
  return null;
}

function moofKey(data: Uint8Array): boolean | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u32 = (at: number): number => (at + 4 <= data.length ? view.getUint32(at) : -1);
  const type = (at: number): string => String.fromCharCode(data[at + 4] ?? 0, data[at + 5] ?? 0, data[at + 6] ?? 0, data[at + 7] ?? 0);
  const size = u32(0);
  if (size < 16 || type(0) !== 'moof') return null;
  const moofEnd = Math.min(size, data.length);
  for (let at = 8; at + 8 <= moofEnd; ) {
    const trafSize = u32(at);
    if (trafSize < 8) return null;
    if (type(at) === 'traf') {
      const trafEnd = Math.min(at + trafSize, moofEnd);
      let defaultFlags: number | null = null;
      for (let box = at + 8; box + 12 <= trafEnd; ) {
        const boxSize = u32(box);
        if (boxSize < 8) return null;
        const flags = u32(box + 8) & 0xffffff;
        if (type(box) === 'tfhd') {
          // Track ID, then the fields that the flags name, in order.
          let field = box + 16;
          if (flags & 0x1) field += 8;
          if (flags & 0x2) field += 4;
          if (flags & 0x8) field += 4;
          if (flags & 0x10) field += 4;
          if (flags & 0x20) defaultFlags = u32(field);
        } else if (type(box) === 'trun') {
          // Sample count, then the data offset and the first sample flags, if the flags name them.
          let field = box + 16;
          if (flags & 0x1) field += 4;
          if (flags & 0x4) return !(u32(field) & NON_SYNC);
          if (flags & 0x400) {
            if (flags & 0x100) field += 4;
            if (flags & 0x200) field += 4;
            return !(u32(field) & NON_SYNC);
          }
          return defaultFlags === null ? null : !(defaultFlags & NON_SYNC);
        }
        box += boxSize;
      }
      return null;
    }
    at += trafSize;
  }
  return null;
}

/** What the first byte of a NAL unit says: a key frame, another picture, or null for a unit that is not a picture. */
function nalKey(head: number, hevc: boolean): boolean | null {
  if (hevc) {
    const type = (head >> 1) & 0x3f;
    return type >= 16 && type <= 21 ? true : type <= 9 ? false : null;
  }
  const type = head & 0x1f;
  return type === 5 ? true : type >= 1 && type <= 4 ? false : null;
}

/**
 * NAL units with a length of 4 bytes before each one: the first picture says. Null if there is none, or if the lengths do not end
 * where the frame ends: a unit of 256 to 511 bytes starts as a start code of 3 bytes does, so only the whole chain tells them apart.
 * `total` is the size of the frame, which can be more than what is in `data`.
 */
function lengthPrefixedKey(data: Uint8Array, hevc: boolean, total: number): boolean | null {
  let key: boolean | null = null;
  let at = 0;
  for (let units = 0; at + 4 < data.length; units++) {
    const size = (data[at] as number) * 2 ** 24 + (((data[at + 1] as number) << 16) | ((data[at + 2] as number) << 8) | (data[at + 3] as number));
    const head = data[at + 4] as number;
    // A length of 1 is a start code. The first bit of a NAL unit is always 0.
    if (size < 2 || head & 0x80 || at + 4 + size > total || units >= MAX_NAL_UNITS) return null;
    key ??= nalKey(head, hevc);
    at += 4 + size;
  }
  return at === total || data.length < total ? key : null;
}

/** H.264 and H.265, with lengths or with start codes. */
const nalUnitsKey = (data: Uint8Array, hevc: boolean, total: number): boolean | null => lengthPrefixedKey(data, hevc, total) ?? annexBKey(data, hevc);

/** Annex-B: the first picture NAL unit says. Null if none is in the bytes that were read. */
function annexBKey(data: Uint8Array, hevc: boolean): boolean | null {
  const end = Math.min(data.length, SCAN_BYTES) - 3;
  for (let at = 0; at < end; at++) {
    if (data[at] !== 0 || data[at + 1] !== 0 || data[at + 2] !== 1) continue;
    const key = nalKey(data[at + 3] as number, hevc);
    if (key !== null) return key;
    at += 2;
  }
  return null;
}

/**
 * AV1, a list of OBUs: a key frame is a sequence header, then a first frame header with a key frame that is shown (the rule of
 * WebCodecs for a key chunk). Null if no frame header is in the bytes that were read.
 */
function av1Key(data: Uint8Array): boolean | null {
  const end = Math.min(data.length, SCAN_BYTES);
  let sequence = false;
  let stillPicture = false;
  for (let at = 0; at < end; ) {
    const head = data[at] as number;
    if (head & 0x80) return null;
    const type = (head >> 3) & 0xf;
    at += head & 0x4 ? 2 : 1;
    // With no size, the OBU goes to the end of the frame.
    let size = data.length - at;
    if (head & 0x2) {
      size = 0;
      for (let shift = 0; ; shift += 7) {
        if (at >= end || shift > 28) return null;
        const byte = data[at++] as number;
        size += (byte & 0x7f) * 2 ** shift;
        if (!(byte & 0x80)) break;
      }
    }
    if (type === OBU_SEQUENCE_HEADER || type === OBU_FRAME_HEADER || type === OBU_FRAME) {
      if (size === 0 || at >= end) return null;
      const first = data[at] as number;
      if (type === OBU_SEQUENCE_HEADER) {
        sequence = true;
        // reduced_still_picture_header: the frame headers then have no type, and each frame is a key frame.
        stillPicture = (first & 0x08) !== 0;
      } else {
        // show_existing_frame (1 bit) is 0, frame_type (2 bits) is 0, show_frame (1 bit) is 1.
        return sequence && (stillPicture || first >> 4 === 1);
      }
    }
    at += size;
  }
  return null;
}

/** VP9: the first byte of the frame header says. In a superframe, that is the first frame. Null if it is not a VP9 frame. */
function vp9Key(data: Uint8Array): boolean | null {
  const head = data[0];
  if (head === undefined || head >> 6 !== 2) return null;
  // The marker (2 bits) and the profile (2 bits), with one more bit in profile 3. Then show_existing_frame and frame_type, 0 for a key frame.
  const bits = (head & 0x30) === 0x30 ? head >> 1 : head >> 2;
  return (bits & 0x3) === 0;
}

/** Null for a codec that is not read here, or if the bytes do not say. */
function codecKey(codec: string, data: Uint8Array, total: number): boolean | null {
  if (codec.startsWith('avc')) return nalUnitsKey(data, false, total);
  if (codec.startsWith('hev') || codec.startsWith('hvc')) return nalUnitsKey(data, true, total);
  if (codec.startsWith('av01')) return av1Key(data);
  if (codec.startsWith('vp09') || codec === 'vp9') return vp9Key(data);
  return null;
}

/** `rendition` comes from the catalog. With none, or with a codec that is not read here, a frame says nothing. `total`: the size of the frame, when `payload` is only its first bytes. */
export function analyzeFrame(payload: Uint8Array, rendition: Rendition | undefined, total = payload.length): FrameFacts {
  if (rendition?.kind === 'audio') {
    // Audio has no key frames, but the legacy container gives it a timestamp too, for latency and A/V drift (ADR-50).
    if (rendition.container !== 'legacy') return {};
    const stamp = readVarint(payload, 0);
    return stamp && stamp.value <= Number.MAX_SAFE_INTEGER ? { mediaUs: stamp.value } : {};
  }
  const moof = cmafKey(payload.subarray(0, SCAN_BYTES));
  if (moof !== null) return { key: moof };
  if (rendition?.bareFrames) {
    const key = codecKey(rendition.codec, payload, total);
    return key === null ? {} : { key };
  }
  if (!rendition || rendition.container !== 'legacy') return {};
  // A timestamp in microseconds, then the frame.
  const stamp = readVarint(payload, 0);
  if (!stamp) return {};
  const facts: FrameFacts = stamp.value <= Number.MAX_SAFE_INTEGER ? { mediaUs: stamp.value } : {};
  const key = codecKey(rendition.codec, payload.subarray(stamp.next), total - stamp.next);
  return key === null ? facts : { ...facts, key };
}
