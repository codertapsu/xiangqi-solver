import { NotationLanguage } from '../board/move-notation.service';
import { BoardPiece, SideToMove } from '../board/xiangqi.types';

/** Input to the vision board-extraction step. */
export interface ExtractBoardStateInput {
  imageBuffer: Buffer;
  mimeType: string;
  sideToMoveHint?: SideToMove;
  /** The user's language, which the `warnings` are written in; English when omitted. */
  language?: NotationLanguage;
  /** Override the configured model for this one call (used by the accuracy
   *  cascade to re-read a weak board on a stronger model). */
  modelOverride?: string;
  /** Local bridges only: give up after this many ms, if that is sooner than
   *  the bridge's configured timeout (see LocalVisionRouting.localBudgetMs). */
  timeoutMs?: number;
  /** Local bridges only: the request's `x-device-id`. Local Claude groups a
   *  device's reads by it (`{deviceId}` in LOCAL_CLAUDE_CLIENT_ID). */
  deviceId?: string;
  /** Local bridges only: the end user's IP address (`{ip}` in
   *  LOCAL_CLAUDE_CLIENT_ID). */
  clientIp?: string;
}

/** Structured board state extracted from an image (never a move). */
export interface ExtractBoardStateResult {
  boardDetected: boolean;
  sideToMove: SideToMove;
  confidence: number;
  pieces: BoardPiece[];
  warnings: string[];
}

/** Pluggable AI vision provider contract shared by every vision backend. */
export interface AiVisionProvider {
  /** Human-readable provider name surfaced in AnalysisResult.vision.provider. */
  readonly name: string;
  extractBoardState(input: ExtractBoardStateInput): Promise<ExtractBoardStateResult>;
}
