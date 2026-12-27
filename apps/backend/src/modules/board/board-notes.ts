import { NotationLanguage } from './move-notation.service';

/** What the server itself notes about a board it had to repair. */
interface BoardNotes {
  outOfRange(count: number): string;
  overlapping(count: number): string;
  tooMany(count: number): string;
  unknownSide: string;
}

/** The app shows these as they are, in one list with the vision model's own. */
export const BOARD_NOTES: Record<NotationLanguage, BoardNotes> = {
  en: {
    outOfRange: (n) => `Ignored ${n} piece(s) with out-of-range coordinates.`,
    overlapping: (n) =>
      `Resolved ${n} overlapping piece(s) on the same point (kept the most confident).`,
    tooMany: (n) =>
      `Ignored ${n} piece(s) beyond the legal count for their type (kept the most confident).`,
    unknownSide: 'Side to move is unknown; defaulting engine analysis to Red to move.',
  },
  vi: {
    outOfRange: (n) => `Đã bỏ qua ${n} quân nằm ngoài bàn cờ.`,
    overlapping: (n) => `Có ${n} quân trùng vị trí với quân khác; đã giữ quân đọc rõ hơn.`,
    tooMany: (n) => `Đã bỏ qua ${n} quân vượt quá số lượng cho phép của loại quân đó.`,
    unknownSide: 'Chưa rõ bên nào đi; tạm tính nước đi cho bên Đỏ.',
  },
  zh: {
    outOfRange: (n) => `已忽略 ${n} 个超出棋盘范围的棋子。`,
    overlapping: (n) => `${n} 个棋子与其他棋子位置重叠，已保留识别更清晰的棋子。`,
    tooMany: (n) => `已忽略 ${n} 个超出该兵种合法数量的棋子。`,
    unknownSide: '无法确定轮到哪方走棋，暂按红方计算。',
  },
};
