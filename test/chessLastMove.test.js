'use strict';

// Players could not see what their opponent had just played: the panel showed the new position only, and telling two
// board images apart square by square is hard. The chess view now carries the last move, the panel says it in words
// with the player's name ("上一步：⚪ 白方 @小明 兵 E2→E4"), lists the latest moves in standard notation, and the board
// image marks the start and end squares and repeats the move in its bottom line.

const test = require('node:test');
const assert = require('node:assert/strict');

const chess = require('../src/systems/games/board/engines/chess');
const { buildBoardMessagePayload, buildMoveLines } = require('../src/systems/games/board/discord/boardPresenter');
const { describeLastMove, renderBoardSvg } = require('../src/systems/games/board/renderer/svgBoardRenderer');

const WHITE = '100000000000000201';
const BLACK = '100000000000000202';
const PLAYERS = [WHITE, BLACK];

function context(actorId) {
  return { actorId, players: PLAYERS, activePlayers: PLAYERS, retiredPlayers: [] };
}

// Plays the moves in turn, white first: each entry is "e2e4" or "e7e8q".
function play(...moves) {
  let state = chess.createInitialState({ players: PLAYERS, rules: {}, seed: 'seed' });
  moves.forEach((move, index) => {
    const action = { type: 'move', from: move.slice(0, 2), to: move.slice(2, 4), ...(move[4] ? { promotion: move[4] } : {}) };
    state = chess.applyAction(state, action, context(PLAYERS[index % 2])).state;
  });
  return state;
}

function session(game) {
  return {
    id: 'session-1', gameKey: 'chess', status: 'active', revision: 4, rulesVersion: '1.0.0',
    players: PLAYERS.map((userId, seat) => ({ userId, seat, status: 'active' })),
    turn: game.turn, outcome: null,
  };
}

test('before the first move there is no last move, no highlight and no move line', () => {
  const view = chess.getPublicView(play());
  assert.equal(view.lastMove, null);
  assert.equal(view.recentMoves, '');
  assert.deepEqual(view.board.decorations, []);
  assert.deepEqual(buildMoveLines(session(view), view), []);
  assert.doesNotMatch(renderBoardSvg(view, { playerOrder: PLAYERS }), /上一步|data-decoration="highlight"/u);
});

test('a plain move names the side, the player, the piece and both squares', () => {
  const view = chess.getPublicView(play('e2e4'));
  assert.deepEqual(view.lastMove, {
    playerId: WHITE, color: 'w', from: 'E2', to: 'E4', piece: 'p', captured: null, promotion: null,
    castle: null, enPassant: false, check: false, mate: false, san: 'e4',
  });
  assert.deepEqual(buildMoveLines(session(view), view), [
    `上一步：⚪ 白方 <@${WHITE}> 兵 E2→E4`,
    '最近棋步：1. e4',
  ]);
});

test('the board image marks the start and end squares under the pieces and repeats the move in its bottom line', () => {
  const view = chess.getPublicView(play('e2e4', 'e7e5', 'g1f3'));
  assert.deepEqual(view.board.decorations, [
    { type: 'highlight', tone: 'from', position: { x: 6, y: 7 } },
    { type: 'highlight', tone: 'to', position: { x: 5, y: 5 } },
  ]);
  const svg = renderBoardSvg(view, { playerOrder: PLAYERS });
  assert.equal(svg.match(/data-decoration="highlight"/gu).length, 2);
  assert.ok(svg.indexOf('data-tone="from"') < svg.indexOf('data-piece-id'), 'the squares are drawn before the pieces');
  assert.match(svg, /上一步：白方 馬 G1→F3｜輪到：黑方（座位 2）/u);
});

test('a capture, a check and a black move are told as such, and the move list starts at the right number', () => {
  const view = chess.getPublicView(play('e2e4', 'd7d5', 'e4d5', 'd8d5', 'b1c3', 'd5e5'));
  assert.equal(describeLastMove(view), '黑方 后 D5→E5，將軍！');
  const captured = chess.getPublicView(play('e2e4', 'd7d5', 'e4d5'));
  assert.equal(describeLastMove(captured), '白方 兵 E4→D5，吃掉黑方的兵');
  assert.deepEqual(buildMoveLines(session(view), view), [
    `上一步：⚫ 黑方 <@${BLACK}> 后 D5→E5，將軍！`,
    '最近棋步：1. e4 d5 2. exd5 Qxd5 3. Nc3 Qe5+',
  ]);
  const longer = chess.getPublicView(play('e2e4', 'd7d5', 'e4d5', 'd8d5', 'b1c3', 'd5e5', 'g1e2'));
  assert.equal(longer.recentMoves, '1… d5 2. exd5 Qxd5 3. Nc3 Qe5+ 4. Nge2');
});

test('castling, en passant, promotion and mate are told in words', () => {
  const castled = chess.getPublicView(play('e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'g8f6', 'e1g1'));
  assert.equal(describeLastMove(castled), '白方 王車易位（短易位）E1→G1');
  const passant = chess.getPublicView(play('e2e4', 'a7a6', 'e4e5', 'd7d5', 'e5d6'));
  assert.equal(describeLastMove(passant), '白方 兵 E5→D6，吃過路兵');
  const promoted = chess.getPublicView(play('h2h4', 'g7g5', 'h4g5', 'h7h6', 'g5h6', 'g8f6', 'h6h7', 'f6g8', 'h7g8q'));
  assert.equal(describeLastMove(promoted), '白方 兵 H7→G8，吃掉黑方的馬，升變為后');
  const mated = chess.getPublicView(play('f2f3', 'e7e5', 'g2g4', 'd8h4'));
  assert.equal(describeLastMove(mated), '黑方 后 D8→H4，將死！');
  assert.match(renderBoardSvg(mated, { playerOrder: PLAYERS }), /上一步：黑方 后 D8→H4，將死！｜對局已結束：將死，黑方獲勝/u);
});

test('the panel carries the move lines and still pings no one', async () => {
  const view = chess.getPublicView(play('e2e4'));
  const payload = await buildBoardMessagePayload({ session: session(view), game: view }, {
    renderPng: async () => Buffer.from('89504e470d0a1a0a', 'hex'),
  });
  assert.match(payload.embeds[0].description, new RegExp(`上一步：⚪ 白方 <@${WHITE}> 兵 E2→E4`, 'u'));
  assert.match(payload.embeds[0].description, /最近棋步：1\. e4/u);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
});

test('a long bottom line gets a smaller font so it fits the image, and a highlight off the board is refused', () => {
  const promoted = chess.getPublicView(play('h2h4', 'g7g5', 'h4g5', 'h7h6', 'g5h6', 'g8f6', 'h6h7', 'f6g8', 'h7g8q'));
  const size = Number(renderBoardSvg(promoted, { playerOrder: PLAYERS }).match(/font-size="(\d+)" fill="[^"]+">上一步/u)[1]);
  assert.ok(size <= 22 && size >= 14);
  const broken = { ...promoted, board: { ...promoted.board, decorations: [{ type: 'highlight', tone: 'to', position: { x: 8, y: 0 } }] } };
  assert.throws(() => renderBoardSvg(broken, { playerOrder: PLAYERS }), { code: 'INVALID_PUBLIC_VIEW' });
});

test('other games show no move line, and a stored game replays to the same last move', () => {
  assert.equal(describeLastMove({ gameKey: 'xiangqi', lastMove: { from: 'A1', to: 'A2' } }), null);
  const state = play('d2d4', 'g8f6');
  const again = chess.getPublicView(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(again.lastMove, chess.getPublicView(state).lastMove);
  assert.equal(again.lastMove.playerId, BLACK);
});
