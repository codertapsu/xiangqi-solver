import { perReadText } from './per-read.prompt';

describe('perReadText', () => {
  it('says nothing when there is nothing to say', () => {
    expect(perReadText({})).toBe('');
    // The static prompt already gives English warnings.
    expect(perReadText({ language: 'en', sideToMoveHint: 'unknown' })).toBe('');
  });

  it('gives the side to move', () => {
    expect(perReadText({ sideToMoveHint: 'red' })).toBe(
      "HINT: The user indicated it is red's turn to move.",
    );
  });

  it("asks for warnings in the user's language", () => {
    expect(perReadText({ language: 'vi' })).toMatch(/"warnings".* in Vietnamese/);
    expect(perReadText({ language: 'zh' })).toMatch(/"warnings".* in Simplified Chinese/);
  });

  it('gives both, the side first', () => {
    expect(perReadText({ sideToMoveHint: 'black', language: 'vi' })).toMatch(
      /^HINT: The user indicated it is black's turn to move\.\n\n.*Vietnamese/,
    );
  });
});
