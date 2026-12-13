import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { UNANSWERED_FILE, UnansweredMarks } from './local-claude-unanswered.store';

const FOLDER = 'xiangqi-solver/jsgq-sh8dlhzw86imf20ejsmmh3dlezoealhnpjl60w-/2026-12-13';
const OTHER_FOLDER = 'xiangqi-solver/device-two-0001/2026-12-13';
const CONV = '0b0c5c1e-1f4a-4c55-9a3e-6a2f1c0d9e11';

const hashOf = (folder: string): string => createHash('sha256').update(folder).digest('hex');

describe('UnansweredMarks', () => {
  let dir: string;
  let file: string;
  let warn: jest.SpyInstance;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xq-unanswered-'));
    file = path.join(dir, UNANSWERED_FILE);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('keeps marks across a restart', async () => {
    const before = new UnansweredMarks(file);
    before.set(FOLDER, CONV);
    before.set(OTHER_FOLDER, undefined);
    await before.flush();

    const after = new UnansweredMarks(file);
    expect(after.get(FOLDER)).toBe(CONV);
    // Marked without a conversation: the folder's newest is forgotten.
    expect(after.get(OTHER_FOLDER)).toBeNull();
    expect(after.get('xiangqi-solver/someone-else/2026-12-13')).toBeUndefined();
  });

  it('keeps a folder only as its hash: a folder names its device', async () => {
    const marks = new UnansweredMarks(file);
    marks.set(FOLDER, CONV);
    await marks.flush();

    const text = await fs.readFile(file, 'utf8');
    expect(text).not.toContain('jsgq');
    expect(Object.keys(JSON.parse(text) as object)).toEqual([hashOf(FOLDER)]);
  });

  it('clears a mark for good', async () => {
    const marks = new UnansweredMarks(file);
    marks.set(FOLDER, CONV);
    marks.delete(FOLDER);
    await marks.flush();

    expect(new UnansweredMarks(file).get(FOLDER)).toBeUndefined();
  });

  it('drops marks older than a week when it reads the file', async () => {
    const now = Date.parse('2026-12-13T05:00:00Z');
    jest.useFakeTimers({ now, doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    await fs.writeFile(
      file,
      JSON.stringify({
        [hashOf(FOLDER)]: {
          conversationId: CONV,
          at: new Date(now - 8 * 86_400_000).toISOString(),
        },
        [hashOf(OTHER_FOLDER)]: {
          conversationId: null,
          at: new Date(now - 86_400_000).toISOString(),
        },
      }),
    );

    const marks = new UnansweredMarks(file);
    expect(marks.get(FOLDER)).toBeUndefined();
    expect(marks.get(OTHER_FOLDER)).toBeNull();
  });

  it('starts empty, with a warning, when the file is not JSON', async () => {
    await fs.writeFile(file, 'not json');

    expect(new UnansweredMarks(file).get(FOLDER)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring'));
  });

  it('keeps at most 1000 marks, dropping the oldest', () => {
    const marks = new UnansweredMarks();
    for (let i = 0; i <= 1000; i += 1) marks.set(`folder-${i}`, CONV);

    expect(marks.get('folder-0')).toBeUndefined();
    expect(marks.get('folder-1')).toBe(CONV);
    expect(marks.get('folder-1000')).toBe(CONV);
  });

  it('keeps marks in memory when the file cannot be written', async () => {
    // Its folder is a file: nothing can be written under it.
    await fs.writeFile(path.join(dir, 'blocked'), '');
    const marks = new UnansweredMarks(path.join(dir, 'blocked', UNANSWERED_FILE));

    marks.set(FOLDER, CONV);
    await marks.flush();

    expect(marks.get(FOLDER)).toBe(CONV);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not save'));
  });

  it('lives in memory only without a file', async () => {
    const marks = new UnansweredMarks();
    marks.set(FOLDER, CONV);
    await marks.flush();

    expect(marks.get(FOLDER)).toBe(CONV);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
