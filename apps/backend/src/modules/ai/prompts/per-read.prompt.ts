import { ExtractBoardStateInput } from '../ai-provider.interface';
import { NotationLanguage } from '../../board/move-notation.service';

/**
 * The language of the `warnings`: the app shows them to the user as they are.
 * The static prompt is in English, and so are they unless told otherwise. The
 * Vietnamese piece names are the app's own (see MoveNotationService); without
 * them, the notes mixed in Chinese characters. The JSON itself stays the same.
 */
const WARNINGS_LANGUAGE: Record<NotationLanguage, string> = {
  en: '',
  vi:
    'The user reads "warnings": write them in Vietnamese, with the piece names ' +
    'Tướng, Sĩ, Tượng, Xe, Mã, Pháo, Tốt and the sides Đỏ and Đen.',
  zh: 'The user reads "warnings": write them in Simplified Chinese.',
};

/**
 * Everything that varies from read to read, for the user message ('' when there
 * is nothing to say). It never goes into the static prompt: identical in every
 * request, that one can be cached by the provider, and it fits a Claude Code
 * process that is already running.
 */
export function perReadText({
  sideToMoveHint,
  language,
}: Pick<ExtractBoardStateInput, 'sideToMoveHint' | 'language'>): string {
  return [
    sideToMoveHint && sideToMoveHint !== 'unknown'
      ? `HINT: The user indicated it is ${sideToMoveHint}'s turn to move.`
      : '',
    language ? WARNINGS_LANGUAGE[language] : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
