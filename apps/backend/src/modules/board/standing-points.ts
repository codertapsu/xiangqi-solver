import { BoardPiece } from './xiangqi.types';

/** `rank from its own back rank, file` of every intersection these can stand on. */
const ADVISOR_POINTS = new Set(['0,3', '0,5', '1,4', '2,3', '2,5']);
const ELEPHANT_POINTS = new Set(['0,2', '0,6', '2,0', '2,4', '2,8', '4,2', '4,6']);

/**
 * How many advisors and elephants stand where they never can. In a real game
 * that is always a misread, mostly a back rank read one file off beside a gap,
 * so it counts misreads without looking at anyone's board.
 */
export function impossiblePieces(pieces: BoardPiece[]): number {
  return pieces.filter(({ type, color, file, rank }) => {
    const points =
      type === 'advisor' ? ADVISOR_POINTS : type === 'elephant' ? ELEPHANT_POINTS : undefined;
    return points !== undefined && !points.has(`${color === 'red' ? rank : 9 - rank},${file}`);
  }).length;
}
