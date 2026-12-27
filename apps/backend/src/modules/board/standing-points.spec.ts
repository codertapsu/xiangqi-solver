import { buildStartPosition } from './start-position';
import { impossiblePieces } from './standing-points';
import { BoardPiece } from './xiangqi.types';

describe('impossiblePieces', () => {
  it('finds nothing wrong with a real position', () => {
    expect(impossiblePieces(buildStartPosition())).toBe(0);
    const moved: BoardPiece[] = [
      { color: 'red', type: 'advisor', file: 4, rank: 1 },
      { color: 'red', type: 'elephant', file: 6, rank: 4 }, // at the river
      { color: 'black', type: 'advisor', file: 3, rank: 7 },
      { color: 'black', type: 'elephant', file: 0, rank: 7 },
      { color: 'red', type: 'rook', file: 3, rank: 9 }, // the others can go anywhere
    ];
    expect(impossiblePieces(moved)).toBe(0);
  });

  it('counts the pieces of a back rank read one file off, on either side', () => {
    const slipped: BoardPiece[] = [
      { color: 'red', type: 'king', file: 4, rank: 0 },
      { color: 'red', type: 'elephant', file: 5, rank: 0 }, // "AK.E" read as "AKE."
      { color: 'black', type: 'advisor', file: 4, rank: 9 },
      { color: 'black', type: 'elephant', file: 2, rank: 4 }, // across the river
    ];
    expect(impossiblePieces(slipped)).toBe(3);
  });
});
