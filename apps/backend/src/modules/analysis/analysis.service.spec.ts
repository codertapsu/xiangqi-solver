import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AnalysisService } from './analysis.service';
import { AiService } from '../ai/ai.service';
import { ImagePreprocessService } from '../ai/image-preprocess.service';
import { MockVisionProvider } from '../ai/providers/mock-vision.provider';
import { GeminiVisionProvider } from '../ai/providers/gemini.provider';
import { OpenAiVisionProvider } from '../ai/providers/openai.provider';
import { ApikeyFunVisionProvider } from '../ai/providers/apikeyfun.provider';
import { LocalCodexVisionProvider } from '../ai/providers/local-codex.provider';
import { LocalClaudeVisionProvider } from '../ai/providers/local-claude.provider';
import { LocalCodexVisionAllowlist } from '../ai/local-codex-vision.allowlist';
import { LocalVisionGate } from '../ai/local-vision.gate';
import { ErrorLogService } from '../logging/error-log.service';
import { EngineService } from '../engine/engine.service';
import { MockEngineService } from '../engine/mock-engine.service';
import { PikafishEngineService } from '../engine/pikafish-engine.service';
import { BoardValidatorService } from '../board/board-validator.service';
import { BoardNormalizerService } from '../board/board-normalizer.service';
import { FenService } from '../board/fen.service';
import { MoveNotationService } from '../board/move-notation.service';
import { buildStartPosition } from '../board/start-position';
import { BoardPiece, START_POSITION_FEN } from '../board/xiangqi.types';

/** Build a ConfigService stub with mock providers + default engine settings. */
function buildConfig(): ConfigService {
  return {
    get: (key: string) => {
      switch (key) {
        case 'app.ai':
          return { provider: 'mock' };
        case 'app.engine':
          return {
            provider: 'mock',
            pikafishBinaryPath: '',
            defaultDepth: 12,
            defaultMoveTimeMs: 1000,
          };
        case 'app.upload':
          return { maxBytes: 8_388_608 };
        default:
          return undefined;
      }
    },
  } as unknown as ConfigService;
}

describe('AnalysisService', () => {
  let service: AnalysisService;

  beforeEach(() => {
    const config = buildConfig();
    const errorLog = { log: () => {} } as unknown as ErrorLogService;
    // Identity preprocess: unit tests use tiny fake buffers, not real images.
    const preprocess = {
      normalizeForVision: async (buffer: Buffer, mimeType: string) => ({ buffer, mimeType }),
    } as unknown as ImagePreprocessService;
    const aiService = new AiService(
      config,
      preprocess,
      new MockVisionProvider(),
      new GeminiVisionProvider(config, errorLog),
      new OpenAiVisionProvider(config, errorLog),
      new ApikeyFunVisionProvider(config, errorLog),
      {} as LocalCodexVisionProvider,
      {} as LocalClaudeVisionProvider,
      { isAllowlisted: async () => false } as unknown as LocalCodexVisionAllowlist,
      new LocalVisionGate(config),
    );
    const engineService = new EngineService(
      config,
      new MockEngineService(),
      new PikafishEngineService(config),
    );
    service = new AnalysisService(
      config,
      aiService,
      engineService,
      new BoardValidatorService(),
      new BoardNormalizerService(),
      new FenService(),
      new MoveNotationService(),
    );
  });

  /** Build a service whose vision stub returns a fixed board (sideToMove 'red')
   *  + the given pieces — for exercising the post-vision pipeline directly. */
  function serviceWithExtraction(
    pieces: unknown[],
    providerName = 'mock',
    routings: unknown[] = [],
    inputs: { language?: string }[] = [],
  ): AnalysisService {
    const config = buildConfig();
    const aiStub = {
      defaultProvider: 'mock',
      effectiveProviderName: (p?: string) => p ?? 'mock',
      extractBoardStateForRequest: async (
        input: { language?: string },
        _provider: unknown,
        routing: unknown,
      ) => {
        routings.push(routing);
        inputs.push(input);
        return {
          providerName,
          result: {
            boardDetected: true,
            sideToMove: 'red',
            confidence: 0.5,
            pieces,
            warnings: [],
          },
        };
      },
    } as unknown as AiService;
    const engineService = new EngineService(
      config,
      new MockEngineService(),
      new PikafishEngineService(config),
    );
    return new AnalysisService(
      config,
      aiStub,
      engineService,
      new BoardValidatorService(),
      new BoardNormalizerService(),
      new FenService(),
      new MoveNotationService(),
    );
  }

  describe('analyzeBoard (no-vision path)', () => {
    it('runs the full mock pipeline and returns a complete result', async () => {
      const result = await service.analyzeBoard({
        sideToMove: 'red',
        pieces: buildStartPosition(),
      });

      expect(result.analysisId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(result.board.fen).toBe(START_POSITION_FEN);
      expect(result.board.sideToMove).toBe('red');
      expect(result.engine).toEqual({ provider: 'mock', ok: true });
      expect(result.vision).toEqual({ provider: 'none', ok: true });
    });

    it('returns the deterministic mock best move for Red (explicit en notation)', async () => {
      const result = await service.analyzeBoard({
        sideToMove: 'red',
        pieces: buildStartPosition(),
        language: 'en',
      });
      expect(result.bestMove).not.toBeNull();
      expect(result.bestMove?.uci).toBe('b2e2');
      // Traditional notation: the left cannon (Red file 8) traverses to file 5.
      expect(result.bestMove?.human).toBe('Cannon 8 traverses to 5');
      expect(result.bestMove?.notation).toBe('C8=5');
      expect(result.bestMove?.score).toBe('+0.30');
      expect(result.bestMove?.depth).toBe(12);
      expect(result.explanation).toContain('Cannon 8 traverses to 5');
    });

    it('defaults to Vietnamese move-notation when no language is given', async () => {
      const result = await service.analyzeBoard({
        sideToMove: 'red',
        pieces: buildStartPosition(),
      });
      expect(result.bestMove?.human).toBe('Pháo 8 bình 5');
      expect(result.bestMove?.notation).toBe('C8=5');
      expect(result.explanation).toContain('Pháo 8 bình 5');
    });

    it('returns the deterministic mock best move for Black', async () => {
      const result = await service.analyzeBoard({
        sideToMove: 'black',
        pieces: buildStartPosition(),
      });
      expect(result.bestMove?.uci).toBe('b7e7');
    });

    it('honors an explicit engine depth override', async () => {
      const result = await service.analyzeBoard({
        sideToMove: 'red',
        pieces: buildStartPosition(),
        engineDepth: 7,
      });
      expect(result.bestMove?.depth).toBe(7);
    });

    it('warns when side to move is unknown and defaults FEN to Red', async () => {
      const result = await service.analyzeBoard({
        sideToMove: 'unknown',
        pieces: buildStartPosition(),
      });
      expect(result.board.fen.split(' ')[1]).toBe('w');
      expect(result.warnings).toContain('Chưa rõ bên nào đi; tạm tính nước đi cho bên Đỏ.');
    });

    it('throws BadRequest on an invalid board', async () => {
      await expect(
        service.analyzeBoard({
          sideToMove: 'red',
          pieces: [{ color: 'red', type: 'king', file: 4, rank: 0 }], // missing black king
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([
      ['vi', 'Không tính được nước đi'],
      ['en', "couldn't compute a move"],
      [undefined, 'Không tính được nước đi'],
    ] as const)(
      'records engine failure (ok:false) when using an unconfigured pikafish engine (language %s)',
      async (language, text) => {
        const result = await service.analyzeBoard({
          sideToMove: 'red',
          pieces: buildStartPosition(),
          engineProvider: 'pikafish',
          language,
        });
        expect(result.engine).toEqual({ provider: 'pikafish', ok: false });
        expect(result.bestMove).toBeNull();
        expect(result.warnings).toEqual([expect.stringContaining(text)]);
      },
    );
  });

  describe('analyzeScreenshot (vision path)', () => {
    it('extracts the board via the mock vision provider then runs the engine', async () => {
      const result = await service.analyzeScreenshot({
        imageBuffer: Buffer.from('fake-png'),
        mimeType: 'image/png',
      });
      expect(result.vision).toEqual({ provider: 'mock', ok: true });
      expect(result.board.fen).toBe(START_POSITION_FEN);
      expect(result.bestMove?.uci).toBe('b2e2');
    });

    it('uses the side-to-move hint from the request', async () => {
      const result = await service.analyzeScreenshot({
        imageBuffer: Buffer.from('fake-png'),
        mimeType: 'image/png',
        sideToMove: 'black',
      });
      expect(result.board.sideToMove).toBe('black');
      expect(result.bestMove?.uci).toBe('b7e7');
    });

    it('propagates a clear error when a real provider lacks credentials', async () => {
      await expect(
        service.analyzeScreenshot({
          imageBuffer: Buffer.from('fake-png'),
          mimeType: 'image/png',
          provider: 'openai',
        }),
      ).rejects.toThrow(/OPENAI_API_KEY/i);
    });

    it('reports the provider that actually produced the device-routed extraction', async () => {
      const routings: unknown[] = [];
      const result = await serviceWithExtraction(
        buildStartPosition(),
        'apikeyfun',
        routings,
      ).analyzeScreenshot({
        imageBuffer: Buffer.from('fake-png'),
        mimeType: 'image/png',
        deviceId: 'device-allowed',
        clientIp: '203.0.113.7',
        localBudgetMs: 40_000,
      });

      expect(result.vision).toEqual({ provider: 'apikeyfun', ok: true });
      expect(routings).toEqual([
        { deviceId: 'device-allowed', clientIp: '203.0.113.7', localBudgetMs: 40_000 },
      ]);
    });
  });

  describe('extractBoard (vision-only)', () => {
    it('returns the recognized board without running the engine', async () => {
      const result = await service.extractBoard({
        imageBuffer: Buffer.from('fake-png'),
        mimeType: 'image/png',
      });
      expect(result.board.fen).toBe(START_POSITION_FEN);
      expect(result.board.pieces.length).toBe(32);
      expect(result.vision).toEqual({ provider: 'mock', ok: true });
      // An extraction result carries no engine fields.
      const asAny = result as unknown as Record<string, unknown>;
      expect(asAny.bestMove).toBeUndefined();
      expect(asAny.engine).toBeUndefined();
    });

    it('honors the side-to-move hint', async () => {
      const result = await service.extractBoard({
        imageBuffer: Buffer.from('x'),
        mimeType: 'image/png',
        sideToMove: 'black',
      });
      expect(result.board.sideToMove).toBe('black');
      expect(result.board.fen.split(' ')[1]).toBe('b');
    });

    it('propagates a provider error when credentials are missing', async () => {
      await expect(
        service.extractBoard({
          imageBuffer: Buffer.from('x'),
          mimeType: 'image/png',
          provider: 'openai',
        }),
      ).rejects.toThrow(/OPENAI_API_KEY/i);
    });
  });

  describe('analyzeScreenshot leniency (imperfect AI extraction)', () => {
    const run = (svc: AnalysisService) =>
      svc.analyzeScreenshot({ imageBuffer: Buffer.from('x'), mimeType: 'image/png' });

    it('repairs overlapping pieces instead of failing, and still returns a move', async () => {
      const result = await run(
        serviceWithExtraction([
          { color: 'red', type: 'king', file: 4, rank: 0 },
          { color: 'black', type: 'king', file: 4, rank: 9 },
          { color: 'red', type: 'rook', file: 0, rank: 0, confidence: 0.3 },
          { color: 'red', type: 'cannon', file: 0, rank: 0, confidence: 0.9 }, // overlap
        ]),
      );
      expect(result.bestMove).not.toBeNull();
      expect(result.warnings).toEqual([expect.stringContaining('trùng vị trí')]);
    });

    it('returns the board + warning (no 400, null move) when a general is missing', async () => {
      const result = await run(
        serviceWithExtraction([
          { color: 'red', type: 'king', file: 4, rank: 0 },
          { color: 'red', type: 'rook', file: 0, rank: 0, confidence: 0.9 }, // no Black king
          { color: 'red', type: 'cannon', file: 0, rank: 0, confidence: 0.4 }, // overlap
        ]),
      );
      expect(result.bestMove).toBeNull();
      expect(result.engine.ok).toBe(false);
      // First, before any other warning: the app's floating panel shows only that one.
      expect(result.warnings).toEqual([
        'Không thấy tướng Đen. Hãy chụp lại cho rõ cả bàn cờ.',
        expect.stringContaining('trùng vị trí'),
      ]);
      expect(result.board.pieces.length).toBeGreaterThan(0);
    });

    it("asks for the vision warnings in the request's language, Vietnamese when it has none", async () => {
      const inputs: { language?: string }[] = [];
      const svc = serviceWithExtraction(buildStartPosition(), 'mock', [], inputs);
      const image = { imageBuffer: Buffer.from('x'), mimeType: 'image/png' };
      await svc.analyzeScreenshot(image);
      await svc.analyzeScreenshot({ ...image, language: 'en' });
      await svc.extractBoard(image);
      expect(inputs.map((i) => i.language)).toEqual(['vi', 'en', 'vi']);
    });

    it('names the missing general(s) in the language of the request', async () => {
      const warningsFor = async (pieces: BoardPiece[], language: 'en' | 'vi') =>
        (
          await serviceWithExtraction(pieces).analyzeScreenshot({
            imageBuffer: Buffer.from('x'),
            mimeType: 'image/png',
            language,
          })
        ).warnings.join(' ');
      const rook: BoardPiece = { color: 'red', type: 'rook', file: 0, rank: 0 };
      const blackKing: BoardPiece = { color: 'black', type: 'king', file: 4, rank: 9 };
      expect(await warningsFor([rook, blackKing], 'en')).toContain("Can't see the Red general.");
      expect(await warningsFor([rook, blackKing], 'vi')).toContain('Không thấy tướng Đỏ.');
      expect(await warningsFor([rook], 'vi')).toContain('Không thấy tướng của hai bên.');
    });

    it('throws only when no board pieces are detected at all', async () => {
      await expect(run(serviceWithExtraction([]))).rejects.toBeInstanceOf(BadRequestException);
    });

    // The app shows this message as it is, in the floating panel.
    it.each([
      ['vi', 'Hãy mở ván cờ của bạn trước'],
      ['en', 'Open your Xiangqi game first'],
      [undefined, 'Hãy mở ván cờ của bạn trước'],
    ] as const)(
      'says what to do about a picture without a board (language %s)',
      async (language, text) => {
        const image = { imageBuffer: Buffer.from('x'), mimeType: 'image/png', language };
        for (const failing of [
          serviceWithExtraction([]).analyzeScreenshot(image),
          serviceWithExtraction([]).extractBoard(image),
        ]) {
          const err = await failing.catch((e: unknown) => e);
          expect(err).toBeInstanceOf(BadRequestException);
          const body = (err as BadRequestException).getResponse() as Record<string, unknown>;
          expect(body.code).toBe('NO_BOARD_DETECTED');
          expect(body.message).toContain(text);
        }
      },
    );
  });

  // The player picks their own side (red or black) in the app; that selection
  // is authoritative for whose move to solve, INDEPENDENT of how the board is
  // drawn (the vision stub always guesses 'red' here). Board geometry is a
  // separate concern, resolved from the kings in parseVisionResponse.
  describe("player-selected side drives 'side to move'", () => {
    const bothKings = [
      { color: 'red', type: 'king', file: 4, rank: 0 },
      { color: 'black', type: 'king', file: 4, rank: 9 },
    ];
    const analyze = (svc: AnalysisService, sideToMove: 'red' | 'black') =>
      svc.analyzeScreenshot({ imageBuffer: Buffer.from('x'), mimeType: 'image/png', sideToMove });

    it('solves for BLACK when the player selected black, overriding the vision guess', async () => {
      // serviceWithExtraction's stub reports sideToMove 'red'.
      const result = await analyze(serviceWithExtraction(bothKings), 'black');
      expect(result.board.sideToMove).toBe('black');
      expect(result.bestMove).not.toBeNull();
      // The mismatch is surfaced, not silently swallowed.
      expect(result.warnings.some((w) => /selected black/i.test(w))).toBe(true);
    });

    it('solves for RED when the player selected red (no spurious warning)', async () => {
      const result = await analyze(serviceWithExtraction(bothKings), 'red');
      expect(result.board.sideToMove).toBe('red');
      expect(result.bestMove).not.toBeNull();
      expect(result.warnings.some((w) => /you selected/i.test(w))).toBe(false);
    });
  });
});
