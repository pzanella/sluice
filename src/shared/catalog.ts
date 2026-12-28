// The catalog of a broadcast, checked on real traffic: `video` and `audio` with `renditions` (moq-lite), or a `tracks` list (IETF MoQT
// sessions, with `name`, `role`, `codec`, `width`, `height`, `bitrate`, `samplerate` and `channelConfig`). All of it comes from the
// page, so it is read with care.

export interface Rendition {
  name: string;
  kind: 'video' | 'audio';
  codec: string;
  container: string;
  width?: number;
  height?: number;
  bitrate?: number;
  sampleRate?: number;
  channels?: number;
  /** LOC in a `tracks` list: the payload of an object is the frame itself. In a moq-lite `loc` container a block of properties comes first. */
  bareFrames?: true;
}

const MAX_RENDITIONS = 64;

const text = (value: unknown): string => (typeof value === 'string' ? value.slice(0, 128) : '');
const number = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

function renditionsOf(section: unknown, kind: Rendition['kind']): Rendition[] {
  if (typeof section !== 'object' || section === null) return [];
  const renditions = (section as { renditions?: unknown }).renditions;
  if (typeof renditions !== 'object' || renditions === null) return [];
  const out: Rendition[] = [];
  for (const [name, value] of Object.entries(renditions).slice(0, MAX_RENDITIONS)) {
    if (typeof value !== 'object' || value === null) continue;
    const r = value as Record<string, unknown>;
    const width = number(r.codedWidth);
    const height = number(r.codedHeight);
    const bitrate = number(r.bitrate);
    const sampleRate = number(r.sampleRate);
    const channels = number(r.numberOfChannels);
    out.push({
      name: name.slice(0, 256),
      kind,
      codec: text(r.codec),
      container: text((r.container as { kind?: unknown } | null | undefined)?.kind),
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(bitrate === undefined ? {} : { bitrate }),
      ...(sampleRate === undefined ? {} : { sampleRate }),
      ...(channels === undefined ? {} : { channels }),
    });
  }
  return out;
}

/** A `tracks` list. The kind is the role, or else what the fields say: a size is video, a sample rate is audio. */
function tracksOf(list: unknown): Rendition[] {
  if (!Array.isArray(list)) return [];
  const out: Rendition[] = [];
  for (const value of list.slice(0, MAX_RENDITIONS)) {
    if (typeof value !== 'object' || value === null) continue;
    const t = value as Record<string, unknown>;
    const name = text(t.name);
    if (!name) continue;
    const width = number(t.width);
    const height = number(t.height);
    const bitrate = number(t.bitrate);
    const sampleRate = number(t.samplerate);
    // A string such as "2" in the catalogs seen, a number in others.
    const channelConfig = typeof t.channelConfig === 'string' ? Number.parseInt(t.channelConfig, 10) : number(t.channelConfig);
    const channels = channelConfig !== undefined && Number.isFinite(channelConfig) ? channelConfig : undefined;
    const role = text(t.role);
    const kind: Rendition['kind'] | null =
      role === 'video' || role === 'audio' ? role : width !== undefined || height !== undefined ? 'video' : sampleRate !== undefined ? 'audio' : null;
    if (!kind) continue;
    out.push({
      name,
      kind,
      codec: text(t.codec),
      container: text(t.packaging),
      ...(t.packaging === 'loc' ? { bareFrames: true as const } : {}),
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(bitrate === undefined ? {} : { bitrate }),
      ...(sampleRate === undefined ? {} : { sampleRate }),
      ...(channels === undefined ? {} : { channels }),
    });
  }
  return out;
}

/** Null if this is not a catalog with renditions. */
export function parseCatalog(json: string): Rendition[] | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { video, audio, tracks } = value as { video?: unknown; audio?: unknown; tracks?: unknown };
  const out = [...renditionsOf(video, 'video'), ...renditionsOf(audio, 'audio'), ...tracksOf(tracks)];
  return out.length > 0 ? out : null;
}
