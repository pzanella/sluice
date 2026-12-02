import { describe, expect, it } from 'vitest';
import { armParts, inWorker, type RecordingRow } from '../recordings';
import type { TraceFile } from '../../shared/protocol';

const row = (key: string, url = 'https://relay.test/'): RecordingRow => ({
  key,
  incomplete: false,
  trace: { format: 'sluice-trace', version: 1, url, close: null, events: [] } as TraceFile,
});

describe('what Play arms', () => {
  const page = row('doc 5 1');
  const worker = row('doc#worker-2 5 1');

  it('tells a part of a worker from a part of the page', () => {
    expect(inWorker(worker)).toBe(true);
    expect(inWorker(page)).toBe(false);
  });

  it('one part plays anywhere, as before', () => {
    expect(armParts(page, [page])).toEqual([{ trace: page.trace }]);
  });

  it('with a part from the page and one from a worker to the same server, each side plays its own, the picked one first', () => {
    expect(armParts(page, [page, worker])).toEqual([
      { trace: page.trace, worker: false },
      { trace: worker.trace, worker: true },
    ]);
    expect(armParts(worker, [page, worker])).toEqual([
      { trace: worker.trace, worker: true },
      { trace: page.trace, worker: false },
    ]);
  });

  it('a part to another server stays out', () => {
    const other = row('doc#worker-2 5 2', 'https://other.test/');
    expect(armParts(page, [page, other])).toEqual([{ trace: page.trace }]);
  });
});
