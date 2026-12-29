import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import * as R from './rooms.js'
import type { Room } from './types.js'

const IMG = 'data:image/png;base64,AAAA'
const GRACE = 3 * 60_000 + 1

mock.timers.enable({ apis: ['setTimeout', 'Date'] })
beforeEach(() => R.allRooms().clear())

let n = 0
function lobby(count: number, hostPlays = true) {
  const run = ++n
  const sock = (i: number) => `r${run}s${i}`
  const { room, playerId } = R.createRoom('P0', sock(0), hostPlays)
  const ids = [playerId]
  for (let i = 1; i < count; i++) {
    const res = R.joinRoom(room.code, `P${i}`, sock(i))
    assert.ok(!('error' in res))
    ids.push(res.playerId)
  }
  return { room, ids, sock }
}
function started(count: number, hostPlays = true) {
  const g = lobby(count, hostPlays)
  assert.ok(!('error' in R.startGame(g.room.code, g.ids[0]!)))
  return g
}
const status = (room: Room): string => room.status
const draw = (room: Room, ids: string[]) => ids.forEach((id) => R.submitDrawing(room.code, id, IMG))
const edit = (room: Room, ids: string[]) => ids.forEach((id) => R.submitSabotage(room.code, id, IMG))
const guess = (room: Room, ids: string[]) =>
  ids.forEach((id) => R.submitGuess(room.code, id, Object.keys(room.round!.finals)[0]!))
const vote = (room: Room, ids: string[]) =>
  ids.forEach((id) =>
    R.submitVote(room.code, id, room.round!.voteSuspectIds!.find((x) => x !== id)!),
  )

test('a full game with everyone present reaches results', () => {
  const { room, ids } = started(4)
  for (let r = 1; r <= room.maxRounds; r++) {
    assert.equal(room.roundIndex, r)
    draw(room, ids)
    assert.equal(status(room), 'sabotage')
    edit(room, ids)
    assert.equal(status(room), 'guess')
    guess(room, ids)
    if (status(room) === 'vote') vote(room, ids)
    assert.equal(status(room), 'reveal')
    R.onPhaseTimeout(room)
  }
  assert.equal(status(room), 'results')
})

test('leaving in any phase lets the others continue', () => {
  const { room, ids, sock } = started(6)
  room.maxRounds = 5
  draw(room, ids.slice(0, 5))
  R.releaseSocket(sock(5))
  assert.equal(status(room), 'sabotage')
  edit(room, ids.slice(0, 4))
  R.releaseSocket(sock(4))
  assert.equal(status(room), 'guess')
  room.round!.mode = 'normal'
  guess(room, ids.slice(0, 3))
  R.releaseSocket(sock(3))
  assert.equal(status(room), 'vote')
  vote(room, ids.slice(0, 3))
  assert.equal(status(room), 'reveal')
  R.onPhaseTimeout(room)
  assert.equal(status(room), 'draw')
  assert.deepEqual(room.players.map((p) => p.id), ids.slice(0, 3))
})

test('a dropped player is waited for during grace, then skipped', () => {
  const { room, ids, sock } = started(4)
  draw(room, ids.slice(0, 3))
  R.disconnectSocket(sock(3))
  assert.equal(status(room), 'draw')
  mock.timers.tick(GRACE)
  assert.equal(status(room), 'sabotage')
})

test('reconnecting within grace keeps the player in the round', () => {
  const { room, ids, sock } = started(4)
  draw(room, ids.slice(0, 3))
  R.disconnectSocket(sock(3))
  assert.ok(!('error' in R.reconnectSocket(room.code, ids[3]!, 'back', undefined)))
  mock.timers.tick(GRACE)
  assert.equal(status(room), 'draw')
  draw(room, [ids[3]!])
  assert.equal(status(room), 'sabotage')
})

test('leaving in the lobby frees the seat and does not block the game', () => {
  const { room, ids, sock } = lobby(4)
  R.releaseSocket(sock(3))
  assert.equal(room.players.length, 3)
  R.startGame(room.code, ids[0]!)
  draw(room, ids.slice(0, 3))
  assert.equal(status(room), 'sabotage')
})

test('a full lobby gives an offline seat to a newcomer', () => {
  const { room, sock } = lobby(8)
  R.disconnectSocket(sock(7))
  assert.ok('error' in R.joinRoom(room.code, 'New', 'early'))
  mock.timers.tick(GRACE)
  assert.ok(!('error' in R.joinRoom(room.code, 'New', 'late')))
  assert.equal(room.players.length, 8)
})

test('host role moves on when the host leaves or times out', () => {
  const { room, ids, sock } = started(5)
  R.releaseSocket(sock(0))
  assert.equal(room.hostId, ids[1])
  R.disconnectSocket(sock(1))
  assert.equal(room.hostId, ids[1])
  mock.timers.tick(GRACE)
  assert.equal(room.hostId, ids[2])
})

test('too few players: lobby in the first round, results later', () => {
  const a = started(3)
  R.releaseSocket(a.sock(2))
  assert.equal(status(a.room), 'lobby')
  assert.equal(a.room.roundIndex, 0)

  const b = started(3)
  draw(b.room, b.ids)
  edit(b.room, b.ids)
  guess(b.room, b.ids)
  if (status(b.room) === 'vote') vote(b.room, b.ids)
  R.releaseSocket(b.sock(2))
  R.onPhaseTimeout(b.room)
  assert.equal(status(b.room), 'results')
  assert.equal(b.room.players.length, 3)
})

test('host can skip missing players, but only when there is enough to play with', () => {
  const { room, ids } = started(5)
  draw(room, ids.slice(0, 2))
  assert.ok('error' in R.skipWaiting(room.code, ids[0]!))
  draw(room, [ids[2]!])
  assert.ok('error' in R.skipWaiting(room.code, ids[1]!))
  assert.equal(R.toPublicRoom(room, ids[0]!).round!.canSkip, true)
  assert.equal(R.toPublicRoom(room, ids[1]!).round!.canSkip, false)
  assert.ok(!('error' in R.skipWaiting(room.code, ids[0]!)))
  assert.equal(status(room), 'sabotage')
})

test('a saboteur who never submits makes it a round without saboteur', () => {
  const { room, ids, sock } = started(4)
  draw(room, ids)
  room.round!.mode = 'normal'
  room.round!.saboteurIds = [ids[3]!]
  room.round!.sabotagedArtistIds = [room.round!.editOf[ids[3]!]!]
  edit(room, ids.slice(0, 3))
  R.releaseSocket(sock(3))
  assert.equal(status(room), 'guess')
  assert.deepEqual(room.round!.saboteurIds, [])
  ids.slice(0, 3).forEach((id) => R.submitGuess(room.code, id, R.NONE_GUESS))
  assert.equal(status(room), 'reveal')
  assert.deepEqual(room.players.slice(0, 3).map((p) => p.score), [1, 1, 1])
})

test('restoring one room keeps the others and waits for its players', () => {
  const other = started(3)
  const { room, ids, sock } = started(3)
  draw(room, ids.slice(0, 2))
  const saved = JSON.parse(JSON.stringify(room)) as Room
  ids.forEach((_, i) => R.disconnectSocket(sock(i)))
  R.allRooms().delete(room.code)

  R.hydrateRooms([saved])
  assert.ok(R.getRoom(other.room.code))
  const live = R.getRoom(room.code)!
  R.reconnectSocket(live.code, ids[0]!, 'again', undefined)
  assert.equal(status(live), 'draw')
})

function toVote(count: number, saboteurs: number) {
  const g = started(count)
  const round = () => g.room.round!
  draw(g.room, g.ids)
  round().mode = saboteurs === 2 ? 'doubleSaboteur' : 'normal'
  round().saboteurIds = g.ids.slice(0, saboteurs)
  round().sabotagedArtistIds = round().saboteurIds.map((id) => round().editOf[id]!)
  edit(g.room, g.ids)
  guess(g.room, g.ids)
  assert.equal(status(g.room), 'vote')
  return g
}

test('vote suspects: the saboteur and innocents, never the sabotaged artist', () => {
  for (const [count, expected] of [[3, 2], [4, 3], [8, 3]] as const) {
    const { room, ids } = toVote(count, 1)
    const suspects = room.round!.voteSuspectIds!
    assert.equal(suspects.length, expected)
    assert.equal(new Set(suspects).size, expected)
    assert.ok(suspects.includes(ids[0]!))
    assert.ok(!suspects.includes(room.round!.sabotagedArtistIds[0]!))
  }
})

test('vote suspects: both saboteurs and at least one innocent with two saboteurs', () => {
  for (let i = 0; i < 20; i++) {
    const { room, ids } = toVote(5, 2)
    const suspects = room.round!.voteSuspectIds!
    assert.ok(suspects.includes(ids[0]!) && suspects.includes(ids[1]!))
    assert.ok(suspects.length >= 3)
  }
})

test('voting shows the evidence without naming the saboteur, and only accepts suspects', () => {
  const { room, ids } = toVote(5, 1)
  const view = R.toPublicRoom(room, ids[1]!).round!
  assert.equal(view.voteImages.length, 1)
  assert.deepEqual(view.voteSuspects.map((s) => s.id), room.round!.voteSuspectIds)
  assert.ok(view.voteSuspects.every((s) => s.drawingUrl === IMG))
  assert.deepEqual([view.saboteurIds, view.sabotagedArtistIds, view.gallery], [[], [], []])

  const outsider = ids.find((id) => !room.round!.voteSuspectIds!.includes(id))!
  const voter = ids.find((id) => id !== outsider)!
  assert.ok('error' in R.submitVote(room.code, voter, outsider))
  for (const id of ids) {
    const target = room.round!.voteSuspectIds!.find((s) => s !== id)!
    assert.ok(!('error' in R.submitVote(room.code, id, target)))
  }
  assert.equal(status(room), 'reveal')
})
