import { validateEnv } from '../../../config/env.validation';
import {
  clientIdTemplateProblem,
  DEFAULT_LOCAL_CLAUDE_CLIENT_ID,
  folderName,
  resolveClientId,
} from './local-claude-client-id';

describe('Local Claude client ID', () => {
  describe('folderName', () => {
    it.each([
      // The app's device IDs: base64, mixed case, `+`, `/` and `=`.
      [
        'JsGq+sH8DLHzw86iMf20eJsmmH3dLezoeAlhNPJl60w=',
        'jsgq-sh8dlhzw86imf20ejsmmh3dlezoealhnpjl60w-',
      ],
      ['ab/cd', 'ab-cd'],
      ['  device_1.a-b  ', 'device_1.a-b'],
      ['棋 1', '--1'],
      ['..x', '..x'],
    ])('names %j %j', (value, expected) => {
      expect(folderName(value)).toBe(expected);
    });

    it.each([[undefined], [''], ['   '], ['.'], ['....']])(
      'has no name for %j, as Mother Claude drops it',
      (value) => {
        expect(folderName(value)).toBeUndefined();
      },
    );
  });

  describe('resolveClientId', () => {
    const date = '2026-11-18';

    it("files a device's reads by day with the default template", () => {
      expect(resolveClientId(DEFAULT_LOCAL_CLAUDE_CLIENT_ID, { deviceId: 'Dev/1+X=', date })).toBe(
        'xiangqi-solver/dev-1-x-/2026-11-18',
      );
    });

    it('files a read without a device ID under `anonymous`', () => {
      expect(resolveClientId(DEFAULT_LOCAL_CLAUDE_CLIENT_ID, { date })).toBe(
        'xiangqi-solver/anonymous/2026-11-18',
      );
    });

    it.each([
      ['203.0.113.7', '203.0.113.7'],
      ['::ffff:203.0.113.7', '203.0.113.7'],
      ['2001:DB8::1', '2001-db8--1'],
      [undefined, 'unknown'],
    ])('fills {ip} with %j as %j', (ip, expected) => {
      expect(resolveClientId('xiangqi-solver/{ip}', { ip, date })).toBe(
        `xiangqi-solver/${expected}`,
      );
    });

    it('drops the empty and dot-only folders Mother Claude drops', () => {
      expect(resolveClientId('/xiangqi-solver//./{date}/', { date })).toBe(
        'xiangqi-solver/2026-11-18',
      );
    });

    it('fills placeholders inside a folder name', () => {
      expect(resolveClientId('xiangqi-solver/day-{date}', { date })).toBe(
        'xiangqi-solver/day-2026-11-18',
      );
    });
  });

  describe('clientIdTemplateProblem', () => {
    it.each([
      [DEFAULT_LOCAL_CLAUDE_CLIENT_ID],
      ['xiangqi-solver/{ip}/{date}'],
      ['a/b/c/d/e/{deviceId}'],
      ['Xiangqi_Solver.v2/{deviceId}-{date}'],
    ])('accepts %j', (template) => {
      expect(clientIdTemplateProblem(template)).toBeUndefined();
    });

    it.each([
      ['xiangqi-solver/{device}', /unknown placeholder \{device\}/],
      ['xiangqi-solver/{}', /unknown placeholder \{\}/],
      ['xiangqi solver/{deviceId}', /letters, digits/],
      ['xiangqi-solver/{deviceId', /letters, digits/],
      ['/', /names no folder/],
      ['a/b/c/d/e/f/{deviceId}', /7 folders deep; Mother Claude allows 6/],
    ])('refuses %j', (template, problem) => {
      expect(clientIdTemplateProblem(template)).toMatch(problem);
    });
  });

  describe('LOCAL_CLAUDE_CLIENT_ID', () => {
    it.each([[undefined], [''], ['   ']])('is the default when set to %j', (value) => {
      expect(validateEnv({ LOCAL_CLAUDE_CLIENT_ID: value }).LOCAL_CLAUDE_CLIENT_ID).toBe(
        DEFAULT_LOCAL_CLAUDE_CLIENT_ID,
      );
    });

    it('keeps a template of its own, trimmed', () => {
      expect(
        validateEnv({ LOCAL_CLAUDE_CLIENT_ID: ' xiangqi-solver/{ip}/{date} ' })
          .LOCAL_CLAUDE_CLIENT_ID,
      ).toBe('xiangqi-solver/{ip}/{date}');
    });

    it('fails at boot on a template Mother Claude could not use', () => {
      expect(() => validateEnv({ LOCAL_CLAUDE_CLIENT_ID: 'xiangqi-solver/{device}' })).toThrow(
        /LOCAL_CLAUDE_CLIENT_ID: unknown placeholder \{device\}/,
      );
    });
  });
});
