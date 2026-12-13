import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  isReadFailure,
  LOCAL_VISION_FIRST_PAUSE_MS,
  LOCAL_VISION_LONGEST_PAUSE_MS,
  LOCAL_VISION_UNSURE_FAILURES_BEFORE_PAUSE,
  LocalVisionAdmission,
  LocalVisionGate,
  LocalVisionPass,
} from './local-vision.gate';

function gateWith(ai: Record<string, unknown> = {}): LocalVisionGate {
  return new LocalVisionGate({
    get: (key: string) => (key === 'app.ai' ? ai : undefined),
  } as unknown as ConfigService);
}

function passOf(admission: LocalVisionAdmission): LocalVisionPass {
  if (!admission.admitted) throw new Error(`expected admission, got "${admission.reason}"`);
  return admission.pass;
}

const bridgeDown = new ServiceUnavailableException({
  message: 'Local Claude request error: fetch failed',
  code: 'VISION_API_ERROR',
});
const notABoard = new ServiceUnavailableException({
  message: 'not a board',
  code: 'VISION_INVALID_RESPONSE',
});
const tooSlow = new ServiceUnavailableException({
  message: 'Local Claude timed out after 40000ms.',
  code: 'VISION_TIMEOUT',
});
/** A turn's own 400: one image the API can't process, or a setting every read fails on. */
const refusedRequest = new ServiceUnavailableException({
  message: 'Local Claude could not read the board (HTTP 400, invalid_request_error): Bad image.',
  code: 'VISION_API_ERROR',
  scope: 'unsure',
});

describe('LocalVisionGate', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-13T05:00:00Z') });
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('admits reads up to the cap, then sends the rest to the cloud until one ends', () => {
    const gate = gateWith({ localVisionMaxConcurrent: 2 });
    const first = passOf(gate.admit());
    passOf(gate.admit());

    expect(gate.admit()).toEqual({ admitted: false, reason: 'busy' });
    first.answered();
    expect(gate.admit().admitted).toBe(true);
  });

  it('caps at 4 reads when the config leaves it out', () => {
    const gate = gateWith();
    for (let i = 0; i < 4; i++) passOf(gate.admit());
    expect(gate.admit()).toEqual({ admitted: false, reason: 'busy' });
  });

  it('pauses after a bridge failure, then lets one read try it again', () => {
    const gate = gateWith();
    passOf(gate.admit()).failed(bridgeDown);

    expect(gate.admit()).toEqual({ admitted: false, reason: 'paused' });
    jest.advanceTimersByTime(LOCAL_VISION_FIRST_PAUSE_MS - 1);
    expect(gate.admit()).toEqual({ admitted: false, reason: 'paused' });

    jest.advanceTimersByTime(1);
    const trial = passOf(gate.admit());
    // While the one read finds out, the others keep going to the cloud.
    expect(gate.admit()).toEqual({ admitted: false, reason: 'paused' });

    trial.answered();
    passOf(gate.admit());
    passOf(gate.admit());
  });

  it('doubles the pause for each failure in a row, up to the longest', () => {
    const gate = gateWith();
    passOf(gate.admit()).failed(bridgeDown);
    const pauses: number[] = [];
    for (let trial = 0; trial < 5; trial++) {
      let waited = 0;
      let admission = gate.admit();
      while (!admission.admitted) {
        jest.advanceTimersByTime(1_000);
        waited += 1_000;
        admission = gate.admit();
      }
      pauses.push(waited);
      admission.pass.failed(bridgeDown);
    }
    expect(pauses).toEqual([60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(LOCAL_VISION_LONGEST_PAUSE_MS).toBe(300_000);
  });

  it('does not lengthen the pause for reads that were already running', () => {
    const gate = gateWith();
    const a = passOf(gate.admit());
    const b = passOf(gate.admit());
    a.failed(bridgeDown);
    b.failed(bridgeDown);

    jest.advanceTimersByTime(LOCAL_VISION_FIRST_PAUSE_MS);
    expect(gate.admit().admitted).toBe(true);
  });

  it('keeps the bridge when only the screenshot failed', () => {
    const gate = gateWith();
    passOf(gate.admit()).failed(notABoard);
    expect(gate.admit().admitted).toBe(true);
  });

  it('resumes when the trial read answers, even with an unreadable board', () => {
    const gate = gateWith();
    passOf(gate.admit()).failed(bridgeDown);
    jest.advanceTimersByTime(LOCAL_VISION_FIRST_PAUSE_MS);

    passOf(gate.admit()).failed(notABoard);
    expect(gate.admit().admitted).toBe(true);
    expect(gate.admit().admitted).toBe(true);
  });

  it('pauses again, for longer, when the trial read fails', () => {
    const gate = gateWith();
    passOf(gate.admit()).failed(bridgeDown);
    jest.advanceTimersByTime(LOCAL_VISION_FIRST_PAUSE_MS);

    passOf(gate.admit()).failed(bridgeDown);
    jest.advanceTimersByTime(LOCAL_VISION_FIRST_PAUSE_MS);
    expect(gate.admit()).toEqual({ admitted: false, reason: 'paused' });
    jest.advanceTimersByTime(LOCAL_VISION_FIRST_PAUSE_MS);
    expect(gate.admit().admitted).toBe(true);
  });

  it.each([
    ['timeout', tooSlow],
    ['request the API refused', refusedRequest],
  ])('lets a %s or two go by, and pauses at the third in a row', (_case, failure) => {
    const gate = gateWith();
    passOf(gate.admit()).failed(failure);
    passOf(gate.admit()).failed(failure);
    expect(gate.admit().admitted).toBe(true);

    const gate2 = gateWith();
    for (let i = 0; i < LOCAL_VISION_UNSURE_FAILURES_BEFORE_PAUSE; i++) {
      passOf(gate2.admit()).failed(failure);
    }
    expect(gate2.admit()).toEqual({ admitted: false, reason: 'paused' });
  });

  it('counts timeouts and refused requests in a row together', () => {
    const gate = gateWith();
    passOf(gate.admit()).failed(tooSlow);
    passOf(gate.admit()).failed(refusedRequest);
    passOf(gate.admit()).failed(tooSlow);

    expect(gate.admit()).toEqual({ admitted: false, reason: 'paused' });
  });

  it('counts timeouts again from zero once the bridge answers', () => {
    const gate = gateWith();
    passOf(gate.admit()).failed(tooSlow);
    passOf(gate.admit()).failed(tooSlow);
    passOf(gate.admit()).answered();
    passOf(gate.admit()).failed(tooSlow);
    passOf(gate.admit()).failed(notABoard);
    passOf(gate.admit()).failed(tooSlow);
    passOf(gate.admit()).failed(tooSlow);

    expect(gate.admit().admitted).toBe(true);
  });

  it('pauses again at once when the read that tries the bridge again times out', () => {
    const gate = gateWith();
    passOf(gate.admit()).failed(bridgeDown);
    jest.advanceTimersByTime(LOCAL_VISION_FIRST_PAUSE_MS);

    passOf(gate.admit()).failed(tooSlow);
    expect(gate.admit()).toEqual({ admitted: false, reason: 'paused' });
  });

  it('counts a pass once, however often it is settled', () => {
    const gate = gateWith({ localVisionMaxConcurrent: 1 });
    const pass = passOf(gate.admit());
    pass.answered();
    pass.answered();
    pass.failed(bridgeDown);

    // Settling again neither freed a second slot nor paused the bridge.
    passOf(gate.admit());
    expect(gate.admit()).toEqual({ admitted: false, reason: 'busy' });
  });
});

describe('isReadFailure', () => {
  it('names the failures that are about the screenshot', () => {
    for (const code of [
      'VISION_INVALID_RESPONSE',
      'VISION_OUTPUT_TRUNCATED',
      'VISION_EMPTY_RESPONSE',
    ]) {
      expect(isReadFailure(new ServiceUnavailableException({ message: 'x', code }))).toBe(true);
    }
    expect(
      isReadFailure(
        new ServiceUnavailableException({ message: 'x', code: 'VISION_TIMEOUT', scope: 'read' }),
      ),
    ).toBe(true);
  });

  it('blames the bridge for everything else', () => {
    expect(isReadFailure(bridgeDown)).toBe(false);
    expect(
      isReadFailure(new ServiceUnavailableException({ message: 'x', code: 'VISION_TIMEOUT' })),
    ).toBe(false);
    expect(
      isReadFailure(new ServiceUnavailableException({ message: 'x', code: 'VISION_UNAVAILABLE' })),
    ).toBe(false);
    // Maybe about the read, maybe not: counted like a timeout, not a read failure.
    expect(isReadFailure(refusedRequest)).toBe(false);
    expect(isReadFailure(new Error('socket hang up'))).toBe(false);
    expect(isReadFailure('unknown')).toBe(false);
  });
});
