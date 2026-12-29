import { verifySessionToken } from './sessionTokens.js'
import { customAlphabet } from 'nanoid'
import {
  buildRoast,
  isPromptPack,
  missionLabel,
  pickBluffMission,
  pickPrompt,
  pickSabotageMission,
} from './content.js'
import type {
  Award,
  Highlight,
  Lang,
  Player,
  PlayerCareer,
  PlayerMission,
  PromptPack,
  PublicRoom,
  PublicRound,
  Room,
  RoomStatus,
  RoundMode,
  RoundState,
  SuspectOption,
} from './types.js'

const makeCode = customAlphabet('ABCDEFGHJKLMNPQRSTUVWXYZ', 4)

export const MIN_PLAYERS = 3
export const MAX_PLAYERS = 8
export const DEFAULT_MAX_ROUNDS = 5
export const DRAW_MS = 45_000
export const SABOTAGE_MS = 25_000
export const GUESS_MS = 20_000
export const VOTE_MS = 18_000
/** Reveal/results still auto-advance so the show keeps moving */
export const REVEAL_MS = 16_000
export const RESULTS_MS = 45_000
/** Innocent players shown next to the saboteur(s) when voting */
const VOTE_DECOYS = 2
export const NONE_GUESS = '__none__'

const DISCONNECT_GRACE_MS = 3 * 60_000
const ROOM_IDLE_MS = 12 * 60 * 60 * 1000
const MAX_IMAGE_CHARS = 900_000

const rooms = new Map<string, Room>()
const socketToPlayer = new Map<string, { code: string; playerId: string }>()
const disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()

let onPersist: (() => void) | null = null
let onRoomDirty: ((code: string) => void) | null = null

export function setPersistHook(fn: (() => void) | null) {
  onPersist = fn
}

export function setRoomDirtyHook(fn: ((code: string) => void) | null) {
  onRoomDirty = fn
}

function touch(room?: Room) {
  if (room) room.updatedAt = Date.now()
  onPersist?.()
}

function playerKey(code: string, playerId: string) {
  return `${code}:${playerId}`
}

function cancelDisconnectTimer(code: string, playerId: string) {
  const key = playerKey(code, playerId)
  const t = disconnectTimers.get(key)
  if (t) {
    clearTimeout(t)
    disconnectTimers.delete(key)
  }
}

function hasLiveBinding(code: string, playerId: string) {
  for (const b of socketToPlayer.values()) {
    if (b.code === code && b.playerId === playerId) return true
  }
  return false
}

function inDisconnectGrace(code: string, playerId: string) {
  return disconnectTimers.has(playerKey(code, playerId))
}

/** Online for UI / startGame: live socket or still within reconnect grace. */
export function isEffectivelyConnected(code: string, playerId: string) {
  return hasLiveBinding(code, playerId) || inDisconnectGrace(code, playerId)
}

function uniqueCode(): string {
  let code = makeCode()
  while (rooms.has(code)) code = makeCode()
  return code
}

function playingPlayers(room: Room) {
  return room.players.filter((p) => p.playing)
}

/** Players a phase should wait for: playing, not left, and online (or within grace). */
function activePlayers(room: Room) {
  return playingPlayers(room).filter((p) => !p.left && isEffectivelyConnected(room.code, p.id))
}

/** Forget players who left on purpose. They stay listed until the round is over. */
function dropLeavers(room: Room) {
  room.players = room.players.filter((p) => !p.left)
}

/** Hand the host role to someone present when the host is gone. */
function ensureHost(room: Room) {
  const present = (p: Player) => !p.left && isEffectivelyConnected(room.code, p.id)
  const host = room.players.find((p) => p.id === room.hostId)
  if (host && present(host)) return
  const next = room.players.find((p) => p.playing && present(p)) ?? room.players.find(present)
  if (!next) return
  room.hostId = next.id
  room.hostPlays = next.playing
}

function startDisconnectGrace(code: string, playerId: string) {
  cancelDisconnectTimer(code, playerId)
  const key = playerKey(code, playerId)
  disconnectTimers.set(
    key,
    setTimeout(() => {
      disconnectTimers.delete(key)
      const room = getRoom(code)
      if (!room || hasLiveBinding(code, playerId)) return
      const player = room.players.find((p) => p.id === playerId)
      if (player) player.connected = false
      ensureHost(room)
      settlePhase(room)
      touch(room)
      onRoomDirty?.(code)
    }, DISCONNECT_GRACE_MS),
  )
}

function sanitizeImage(dataUrl: string) {
  const raw = String(dataUrl ?? '')
  if (!raw.startsWith('data:image/')) return null
  if (raw.length > MAX_IMAGE_CHARS) return null
  return raw
}

function emptyRoomMeta() {
  return {
    promptPack: 'classic' as PromptPack,
    saboteurStreak: {} as Record<string, number>,
    highlights: [] as Highlight[],
    career: {} as Record<string, PlayerCareer>,
    awards: [] as Award[],
  }
}

function careerOf(room: Room, playerId: string): PlayerCareer {
  if (!room.career[playerId]) {
    room.career[playerId] = { spots: 0, votes: 0, stealth: 0, saboteurRounds: 0, revenge: 0 }
  }
  return room.career[playerId]!
}

export function allRooms() {
  return rooms
}

export function getRoom(code: string) {
  return rooms.get(code.toUpperCase().trim())
}

export function getBinding(socketId: string) {
  return socketToPlayer.get(socketId)
}

export function listSocketBindings() {
  return [...socketToPlayer.entries()]
}

/** Drop prior socket→player binding (e.g. creating/joining a new room). */
export function releaseSocket(socketId: string): string | null {
  const prev = socketToPlayer.get(socketId)
  if (!prev) return null
  socketToPlayer.delete(socketId)
  cancelDisconnectTimer(prev.code, prev.playerId)
  const room = getRoom(prev.code)
  if (room) {
    const player = room.players.find((p) => p.id === prev.playerId)
    if (player && !hasLiveBinding(prev.code, prev.playerId)) {
      player.connected = false
      player.left = true
      if (room.status === 'lobby') dropLeavers(room)
      if (room.players.length === 0) {
        rooms.delete(room.code)
        touch()
        return prev.code
      }
      ensureHost(room)
      settlePhase(room)
      touch(room)
      onRoomDirty?.(prev.code)
    }
  }
  return prev.code
}

export function createRoom(
  hostName: string,
  socketId: string,
  hostPlays = true,
  language: Lang = 'sv',
  isPublic = false,
): { room: Room; playerId: string } {
  releaseSocket(socketId)
  const code = uniqueCode()
  const playerId = crypto.randomUUID()
  const host: Player = {
    id: playerId,
    name: hostName.trim().slice(0, 20) || (language === 'en' ? 'Host' : 'Värd'),
    score: 0,
    connected: true,
    playing: hostPlays,
  }

  const room: Room = {
    code,
    hostId: playerId,
    players: [host],
    language: language === 'en' ? 'en' : 'sv',
    hostPlays,
    status: 'lobby',
    isPublic: Boolean(isPublic),
    ...emptyRoomMeta(),
    roundIndex: 0,
    maxRounds: DEFAULT_MAX_ROUNDS,
    phaseEndsAt: 0,
    round: null,
    updatedAt: Date.now(),
  }
  rooms.set(code, room)
  socketToPlayer.set(socketId, { code, playerId })
  touch(room)
  return { room, playerId }
}

export function joinRoom(code: string, name: string, socketId: string) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte', code: 'NOT_FOUND' as const }
  if (room.status !== 'lobby') return { error: 'Spelet har redan startat', code: 'STARTED' as const }
  if (room.players.length >= MAX_PLAYERS) {
    // Give the seat of someone who has been offline past the grace period to the newcomer.
    const gone = room.players.findIndex(
      (p) => p.id !== room.hostId && !isEffectivelyConnected(room.code, p.id),
    )
    if (gone >= 0) room.players.splice(gone, 1)
  }
  if (room.players.length >= MAX_PLAYERS) return { error: 'Rummet är fullt', code: 'FULL' as const }

  releaseSocket(socketId)
  const playerId = crypto.randomUUID()
  const player: Player = {
    id: playerId,
    name: name.trim().slice(0, 20) || (room.language === 'en' ? 'Player' : 'Spelare'),
    score: 0,
    connected: true,
    playing: true,
  }
  room.players.push(player)
  socketToPlayer.set(socketId, { code: room.code, playerId })
  touch(room)
  return { room, playerId }
}

export function reconnectSocket(code: string, playerId: string, socketId: string, sessionToken?: unknown) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte', code: 'NOT_FOUND' as const }
  const player = room.players.find((p) => p.id === playerId)
  if (!player) return { error: 'Spelaren finns inte', code: 'NO_PLAYER' as const }
  if (!verifySessionToken(room, playerId, sessionToken)) {
    return { error: 'Sessionen finns inte längre – gå med igen', code: 'NO_PLAYER' as const }
  }

  // Never steal a socket that already belongs to another room/player
  // (stale in-flight rejoin after create/join).
  const prev = socketToPlayer.get(socketId)
  if (prev && (prev.code !== room.code || prev.playerId !== playerId)) {
    return { error: 'Redan i annat rum', code: 'BUSY' as const }
  }

  cancelDisconnectTimer(room.code, playerId)
  // Drop stale bindings for this player (old socket ids), keep this socket.
  for (const [sid, b] of socketToPlayer) {
    if (sid !== socketId && b.code === room.code && b.playerId === playerId) {
      socketToPlayer.delete(sid)
    }
  }
  player.connected = true
  delete player.left
  socketToPlayer.set(socketId, { code: room.code, playerId })
  ensureHost(room)
  touch(room)
  return room
}

export function disconnectSocket(socketId: string) {
  const binding = socketToPlayer.get(socketId)
  if (!binding) return null
  socketToPlayer.delete(socketId)
  const room = getRoom(binding.code)
  if (!room) return null
  const player = room.players.find((p) => p.id === binding.playerId)
  if (!player) return room

  // Another tab/socket still live — stay online, no grace needed.
  if (hasLiveBinding(binding.code, binding.playerId)) {
    touch(room)
    return room
  }

  // Still show as online during grace — phones often blip for a few seconds.
  startDisconnectGrace(room.code, binding.playerId)
  touch(room)
  return room
}

export function setHostPlaying(code: string, playerId: string, playing: boolean) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.hostId !== playerId) return { error: 'Bara värden' }
  if (room.status !== 'lobby') return { error: 'Spelet körs redan' }
  const host = room.players.find((p) => p.id === room.hostId)
  if (!host) return { error: 'Ingen värd' }
  host.playing = Boolean(playing)
  room.hostPlays = host.playing
  touch(room)
  return room
}

export function setLanguage(code: string, playerId: string, language: Lang) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.hostId !== playerId) return { error: 'Bara värden' }
  room.language = language === 'en' ? 'en' : 'sv'
  touch(room)
  return room
}

export function setPublicLobby(code: string, playerId: string, isPublic: boolean) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.hostId !== playerId) return { error: 'Bara värden' }
  room.isPublic = Boolean(isPublic)
  touch(room)
  return room
}

export function setGameOptions(
  code: string,
  playerId: string,
  opts: { maxRounds?: number; promptPack?: string },
) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.hostId !== playerId) return { error: 'Bara värden' }
  if (opts.maxRounds != null) room.maxRounds = Math.min(8, Math.max(1, Math.round(opts.maxRounds)))
  if (opts.promptPack != null && isPromptPack(opts.promptPack)) {
    room.promptPack = opts.promptPack
  }
  touch(room)
  return room
}

function shuffle<T>(arr: T[]) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j]!, arr[i]!]
  }
  return arr
}

/** editorId → artistId, no self-assignments */
function derange(ids: string[]): Record<string, string> {
  if (ids.length < 2) return {}
  for (let attempt = 0; attempt < 50; attempt++) {
    const artists = shuffle([...ids])
    let ok = true
    const map: Record<string, string> = {}
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] === artists[i]) {
        ok = false
        break
      }
      map[ids[i]!] = artists[i]!
    }
    if (ok) return map
  }
  const map: Record<string, string> = {}
  for (let i = 0; i < ids.length; i++) {
    map[ids[i]!] = ids[(i + 1) % ids.length]!
  }
  return map
}

/** Too few players left: show results if a round was finished, otherwise back to the lobby. */
function endEarly(room: Room) {
  if (room.status === 'reveal' || room.roundIndex > 1) {
    showResults(room)
    return
  }
  resetToLobby(room)
}

function beginDraw(room: Room) {
  if (activePlayers(room).length < MIN_PLAYERS) {
    endEarly(room)
    return
  }
  dropLeavers(room)
  room.roundIndex += 1
  const isFinale = room.roundIndex >= room.maxRounds
  const scoreMult = isFinale ? 2 : 1
  const history = room.round?.usedPromptHistory ?? []
  const prompt = pickPrompt(room.language, history, room.promptPack ?? 'classic')
  room.round = {
    prompt,
    drawings: {},
    editOf: {},
    missions: {},
    mode: 'normal',
    saboteurIds: [],
    finals: {},
    sabotagedArtistIds: [],
    guesses: {},
    votes: {},
    usedPromptHistory: [...history, prompt].slice(-40),
    isFinale,
    scoreMult,
  }
  room.status = 'draw'
  room.phaseEndsAt = 0
  touch(room)
}

function tryFinishDraw(room: Room) {
  const round = room.round
  if (!round) return
  const drawn = Object.keys(round.drawings).length
  const pending = activePlayers(room).filter((p) => !round.drawings[p.id]).length
  if (drawn + pending < MIN_PLAYERS) endEarly(room)
  else if (pending === 0) beginSabotage(room)
}

/**
 * Move on if nobody we still wait for is missing. Runs after every submission and
 * whenever a player leaves or times out. An empty room is left as it is.
 */
function settlePhase(room: Room) {
  const round = room.round
  const active = activePlayers(room)
  if (!round || active.length === 0) return
  if (room.status === 'draw') tryFinishDraw(room)
  else if (room.status === 'sabotage') tryFinishSabotage(room)
  else if (room.status === 'guess') {
    if (active.every((p) => round.guesses[p.id])) beginVote(room)
  } else if (room.status === 'vote') {
    if (active.every((p) => round.votes[p.id])) beginReveal(room)
  }
}

/** The host may move on without the missing players once there is enough to play with. */
function canSkipWaiting(room: Room, viewerId: string) {
  const round = room.round
  const host = room.players.find((p) => p.id === viewerId)
  if (!round || !host || room.hostId !== viewerId) return false
  const hostDone = (done: unknown) => !host.playing || Boolean(done)
  switch (room.status) {
    case 'draw':
      return hostDone(round.drawings[viewerId]) && Object.keys(round.drawings).length >= MIN_PLAYERS
    case 'sabotage': {
      const artistId = round.editOf[viewerId]
      return (!artistId || Boolean(round.finals[artistId])) && Object.keys(round.finals).length > 0
    }
    case 'guess':
      return hostDone(round.guesses[viewerId]) && Object.keys(round.guesses).length > 0
    case 'vote':
      return hostDone(round.votes[viewerId]) && Object.keys(round.votes).length > 0
    default:
      return false
  }
}

export function skipWaiting(code: string, playerId: string) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.hostId !== playerId) return { error: 'Bara värden' }
  if (!canSkipWaiting(room, playerId)) return { error: 'Går inte att hoppa över än' }
  if (room.status === 'draw') beginSabotage(room)
  else if (room.status === 'sabotage') beginGuess(room)
  else if (room.status === 'guess') beginVote(room)
  else beginReveal(room)
  return room
}

function pickRoundMode(playerCount: number): RoundMode {
  const roll = Math.random()
  if (playerCount >= 5 && roll < 0.18) return 'doubleSaboteur'
  if (roll < 0.14) return 'doubleBluff'
  return 'normal'
}

function beginSabotage(room: Room) {
  const round = room.round
  if (!round) return
  const artists = playingPlayers(room).filter((p) => round.drawings[p.id])
  if (artists.length < 2) {
    endEarly(room)
    return
  }
  const ids = artists.map((p) => p.id)
  round.editOf = derange(ids)
  const editors = shuffle(Object.keys(round.editOf))
  // Someone who already left can't sabotage, so pick saboteurs among those present.
  const activeIds = new Set(activePlayers(room).map((p) => p.id))
  const present = editors.filter((id) => activeIds.has(id))
  const candidates = present.length >= 2 ? present : editors
  const mode = pickRoundMode(candidates.length)
  round.mode = mode

  const streakEligible = candidates.filter((id) => (room.saboteurStreak[id] ?? 0) >= 2)
  let saboteurIds: string[] = []

  if (mode === 'doubleBluff') {
    saboteurIds = []
  } else if (mode === 'doubleSaboteur') {
    const count = Math.min(2, candidates.length)
    if (streakEligible.length > 0 && Math.random() < 0.55) {
      saboteurIds = [streakEligible[0]!]
      const rest = candidates.filter((e) => e !== saboteurIds[0])
      saboteurIds.push(rest[Math.floor(Math.random() * rest.length)]!)
    } else {
      saboteurIds = candidates.slice(0, count)
    }
  } else {
    if (streakEligible.length > 0 && Math.random() < 0.6) {
      saboteurIds = [streakEligible[Math.floor(Math.random() * streakEligible.length)]!]
    } else {
      saboteurIds = [candidates[Math.floor(Math.random() * candidates.length)]!]
    }
  }

  round.saboteurIds = saboteurIds
  round.sabotagedArtistIds = saboteurIds.map((sid) => round.editOf[sid]!).filter(Boolean)

  const usedMissionIds: string[] = []
  const missions: Record<string, PlayerMission> = {}
  for (const editorId of editors) {
    const isSab = saboteurIds.includes(editorId)
    if (isSab) {
      const preferStealth = (room.saboteurStreak[editorId] ?? 0) >= 2
      const sabMission = pickSabotageMission(usedMissionIds, preferStealth)
      usedMissionIds.push(sabMission.id)
      missions[editorId] = {
        id: sabMission.id,
        kind: 'sabotage',
        difficulty: sabMission.difficulty,
        label: missionLabel(sabMission, room.language),
      }
    } else {
      const bluff = pickBluffMission(usedMissionIds)
      usedMissionIds.push(bluff.id)
      missions[editorId] = {
        id: bluff.id,
        kind: 'bluff',
        difficulty: bluff.difficulty,
        label: missionLabel(bluff, room.language),
      }
    }
  }
  round.missions = missions
  round.finals = {}
  room.status = 'sabotage'
  room.phaseEndsAt = 0
  touch(room)
}

function tryFinishSabotage(room: Room) {
  const round = room.round
  if (!round) return
  const pending = activePlayers(room).filter((p) => {
    const artistId = round.editOf[p.id]
    return artistId && !round.finals[artistId]
  })
  if (pending.length === 0) beginGuess(room)
}

/** A saboteur who never submitted didn't sabotage anything. */
function dropIdleSaboteurs(round: RoundState) {
  round.saboteurIds = round.saboteurIds.filter((id) => round.finals[round.editOf[id]!])
  round.sabotagedArtistIds = round.saboteurIds.map((id) => round.editOf[id]!)
  if (round.saboteurIds.length === 0) round.mode = 'doubleBluff'
  else if (round.saboteurIds.length === 1) round.mode = 'normal'
}

function fillMissingFinals(round: RoundState) {
  for (const [, artistId] of Object.entries(round.editOf)) {
    if (!round.finals[artistId]) {
      round.finals[artistId] = round.drawings[artistId] ?? ''
    }
  }
}

type RoundExtra = RoundState & {
  _correctGuessers?: string[]
  _correctVoters?: string[]
  _revengeIds?: string[]
  _stealthBonusIds?: string[]
  _roast?: string
  _editSubmitted?: Record<string, boolean>
  _suspectOrder?: string[]
}

function beginGuess(room: Room) {
  const round = room.round as RoundExtra | null
  if (!round) return
  dropIdleSaboteurs(round)
  fillMissingFinals(round)
  round.guesses = {}
  const order = Object.keys(round.finals).filter((id) => Boolean(round.finals[id]))
  shuffle(order)
  round._suspectOrder = order
  room.status = 'guess'
  room.phaseEndsAt = 0
  touch(room)
}

/**
 * Everyone here changed a picture and drew one of their own. The artist of a sabotaged
 * picture can't have edited it, so naming them as a suspect would be a wasted option.
 */
function pickVoteSuspects(round: RoundState): string[] {
  const innocents = Object.keys(round.editOf).filter(
    (id) => !round.saboteurIds.includes(id) && !round.sabotagedArtistIds.includes(id),
  )
  return shuffle([...round.saboteurIds, ...shuffle(innocents).slice(0, VOTE_DECOYS)])
}

/** Rooms saved before suspects existed fall back to everyone who changed a picture. */
function voteSuspectIds(round: RoundState): string[] {
  return round.voteSuspectIds ?? Object.keys(round.editOf)
}

function beginVote(room: Room) {
  if (!room.round) return
  if (room.round.mode === 'doubleBluff') {
    beginReveal(room)
    return
  }
  room.round.votes = {}
  room.round.voteSuspectIds = pickVoteSuspects(room.round)
  room.status = 'vote'
  room.phaseEndsAt = 0
  touch(room)
}

function scoreRound(room: Room) {
  const round = room.round as RoundExtra | null
  if (!round) return
  // People who left or were skipped shouldn't count towards the majority.
  const activeIds = new Set(activePlayers(room).map((p) => p.id))
  const players = playingPlayers(room).filter(
    (p) => activeIds.has(p.id) || round.guesses[p.id] || round.votes[p.id],
  )
  const sabotagedSet = new Set(round.sabotagedArtistIds)
  const saboteurSet = new Set(round.saboteurIds)
  const mult = Math.max(1, round.scoreMult || 1)

  const correctIds: string[] = []
  for (const g of players) {
    const guess = round.guesses[g.id]
    if (!guess) continue
    const ok =
      round.mode === 'doubleBluff'
        ? guess === NONE_GUESS
        : sabotagedSet.has(guess)
    if (ok) {
      correctIds.push(g.id)
      g.score += 1 * mult
      careerOf(room, g.id).spots += 1
    }
  }
  const halfG = Math.ceil(players.length / 2)
  const majoritySpotted = correctIds.length >= halfG && players.length > 0

  const correctVoters: string[] = []
  let rightVotes = 0
  let wrongVotes = 0
  const revengeIds: string[] = []

  if (round.mode !== 'doubleBluff') {
    for (const v of players) {
      if (saboteurSet.has(v.id)) continue
      const vote = round.votes[v.id]
      if (!vote) continue
      if (saboteurSet.has(vote)) {
        correctVoters.push(v.id)
        v.score += 1 * mult
        rightVotes += 1
        careerOf(room, v.id).votes += 1
      } else {
        wrongVotes += 1
      }

      const myEditor = Object.entries(round.editOf).find(([, artistId]) => artistId === v.id)?.[0]
      if (
        myEditor &&
        saboteurSet.has(myEditor) &&
        round.sabotagedArtistIds.includes(v.id) &&
        vote === myEditor
      ) {
        revengeIds.push(v.id)
        v.score += 1 * mult
        careerOf(room, v.id).revenge += 1
      }
    }
  }

  const stealthBonusIds: string[] = []
  const stealthOk =
    round.mode === 'doubleBluff'
      ? correctIds.length < halfG
      : !majoritySpotted || wrongVotes > rightVotes

  for (const sid of round.saboteurIds) {
    careerOf(room, sid).saboteurRounds += 1
    const saboteur = room.players.find((p) => p.id === sid)
    if (saboteur && stealthOk) {
      saboteur.score += 3 * mult
      stealthBonusIds.push(sid)
      room.saboteurStreak[sid] = (room.saboteurStreak[sid] ?? 0) + 1
      careerOf(room, sid).stealth += 1
    } else {
      room.saboteurStreak[sid] = 0
    }
  }

  for (const artistId of round.sabotagedArtistIds) {
    const artist = room.players.find((p) => p.id === artistId)
    if (artist && !majoritySpotted) artist.score += 2 * mult
  }

  const sabName =
    round.saboteurIds.length > 0
      ? round.saboteurIds
          .map((id) => room.players.find((p) => p.id === id)?.name ?? '?')
          .join(' & ')
      : null

  round._correctGuessers = correctIds
  round._correctVoters = correctVoters
  round._revengeIds = revengeIds
  round._stealthBonusIds = stealthBonusIds
  round._roast = buildRoast(
    room.language,
    correctIds.length,
    players.length,
    round.mode,
    sabName,
  )
}

function computeAwards(room: Room): Award[] {
  const lang = room.language
  const playing = playingPlayers(room)
  if (playing.length === 0) return []

  const used = new Set<string>()
  const awards: Award[] = []

  const pick = (
    id: string,
    metric: (p: Player) => number,
    titleSv: string,
    titleEn: string,
    blurbSv: string,
    blurbEn: string,
  ) => {
    const ranked = [...playing]
      .filter((p) => !used.has(p.id))
      .map((p) => ({ p, v: metric(p) }))
      .filter((x) => x.v > 0)
      .sort((a, b) => b.v - a.v || a.p.name.localeCompare(b.p.name))
    const top = ranked[0]
    if (!top) return
    used.add(top.p.id)
    awards.push({
      id,
      playerId: top.p.id,
      name: top.p.name,
      title: lang === 'en' ? titleEn : titleSv,
      blurb: lang === 'en' ? blurbEn.replace('{n}', String(top.v)) : blurbSv.replace('{n}', String(top.v)),
    })
  }

  const champ = [...playing].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))[0]
  if (champ) {
    used.add(champ.id)
    awards.push({
      id: 'champion',
      playerId: champ.id,
      name: champ.name,
      title: lang === 'en' ? 'Champion' : 'Mästaren',
      blurb:
        lang === 'en'
          ? `${champ.score} points — ruled the night`
          : `${champ.score} poäng — kvällens kung`,
    })
  }

  pick(
    'ghost',
    (p) => careerOf(room, p.id).stealth,
    'Spöket',
    'The Ghost',
    '{n} stealth-wins — invisible',
    '{n} stealth wins — invisible',
  )
  pick(
    'detective',
    (p) => careerOf(room, p.id).spots,
    'Detektiven',
    'Detective',
    '{n} rätt saboterade bilder',
    '{n} sabotaged drawings spotted',
  )
  pick(
    'hunter',
    (p) => careerOf(room, p.id).votes,
    'Jägaren',
    'Hunter',
    '{n} rätt sabotör-röster',
    '{n} correct saboteur votes',
  )
  pick(
    'revenge',
    (p) => careerOf(room, p.id).revenge,
    'Hämnaren',
    'Vigilante',
    '{n} hämndträffar',
    '{n} revenge hits',
  )
  pick(
    'chaos',
    (p) => careerOf(room, p.id).saboteurRounds,
    'Kaoskungen',
    'Chaos Agent',
    'Sabotör {n} gånger',
    'Saboteur {n} times',
  )

  return awards
}

function pushHighlight(room: Room) {
  const round = room.round as RoundExtra | null
  if (!round) return
  const focusArtist = round.sabotagedArtistIds[0]
  const focusSab = round.saboteurIds[0]
  const finalUrl =
    (focusArtist && (round.finals[focusArtist] ?? round.drawings[focusArtist])) ||
    Object.values(round.finals)[0]
  const originalUrl =
    (focusArtist && round.drawings[focusArtist]) || Object.values(round.drawings)[0]
  if (!finalUrl || !originalUrl) return

  const entry: Highlight = {
    roundIndex: room.roundIndex,
    imageUrl: finalUrl,
    originalUrl,
    saboteurName: focusSab
      ? room.players.find((p) => p.id === focusSab)?.name ?? '?'
      : room.language === 'en'
        ? 'Nobody'
        : 'Ingen',
    artistName: focusArtist
      ? room.players.find((p) => p.id === focusArtist)?.name ?? '?'
      : '?',
    mission: focusSab ? round.missions[focusSab]?.label ?? '' : '',
    roast: round._roast ?? '',
  }
  room.highlights = [...room.highlights, entry].slice(-12)
}

function beginReveal(room: Room) {
  scoreRound(room)
  pushHighlight(room)
  room.status = 'reveal'
  room.phaseEndsAt = Date.now() + Math.round(REVEAL_MS * (room.round?.isFinale ? 1.15 : 1))
  touch(room)
}

function showResults(room: Room) {
  room.awards = computeAwards(room)
  room.status = 'results'
  // Stay on results until host starts again / goes to lobby — don't auto-kick.
  room.phaseEndsAt = 0
  touch(room)
}

function advanceAfterReveal(room: Room) {
  if (room.roundIndex >= room.maxRounds) {
    showResults(room)
    return
  }
  beginDraw(room)
}

export function startGame(code: string, playerId: string) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.hostId !== playerId) return { error: 'Bara värden' }
  if (room.status !== 'lobby' && room.status !== 'results') {
    return { error: 'Spelet körs redan' }
  }
  const count = activePlayers(room).length
  if (count < MIN_PLAYERS) {
    return {
      error:
        room.language === 'en'
          ? `Need at least ${MIN_PLAYERS} connected players`
          : `Behöver minst ${MIN_PLAYERS} anslutna spelare`,
    }
  }
  if (room.status === 'results') {
    for (const p of room.players) p.score = 0
    room.roundIndex = 0
    room.saboteurStreak = {}
    room.highlights = []
    room.career = {}
    room.awards = []
  }
  room.round = null
  beginDraw(room)
  return room
}

export function submitDrawing(code: string, playerId: string, imageDataUrl: string) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.status !== 'draw' || !room.round) return { error: 'Inte ritfas' }
  const player = room.players.find((p) => p.id === playerId)
  if (!player?.playing) return { error: 'Du spelar inte' }
  if (room.round.drawings[playerId]) return { error: 'Redan skickat' }
  const img = sanitizeImage(imageDataUrl)
  if (!img) return { error: 'Ogiltig bild' }
  room.round.drawings[playerId] = img
  touch(room)
  tryFinishDraw(room)
  return room
}

export function submitSabotage(code: string, playerId: string, imageDataUrl: string) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.status !== 'sabotage' || !room.round) return { error: 'Inte sabotage-fas' }
  const artistId = room.round.editOf[playerId]
  if (!artistId) return { error: 'Ingen bild att editera' }
  if (room.round.finals[artistId]) return { error: 'Redan skickat' }
  const img = sanitizeImage(imageDataUrl)
  if (!img) return { error: 'Ogiltig bild' }
  room.round.finals[artistId] = img
  const extra = room.round as RoundExtra
  if (!extra._editSubmitted) extra._editSubmitted = {}
  extra._editSubmitted[playerId] = true
  touch(room)
  tryFinishSabotage(room)
  return room
}

export function submitGuess(code: string, playerId: string, guess: string) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.status !== 'guess' || !room.round) return { error: 'Inte gissningsfas' }
  const player = room.players.find((p) => p.id === playerId)
  if (!player?.playing) return { error: 'Du spelar inte' }
  const artistId = String(guess ?? '')
  const valid =
    artistId === NONE_GUESS ||
    Boolean(room.round.finals[artistId]) ||
    Boolean(room.round.drawings[artistId])
  if (!valid) return { error: 'Ogiltig gissning' }
  room.round.guesses[playerId] = artistId
  touch(room)
  settlePhase(room)
  return room
}

export function submitVote(code: string, playerId: string, targetId: string) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.status !== 'vote' || !room.round) return { error: 'Inte röstrunda' }
  if (room.round.mode === 'doubleBluff') return { error: 'Ingen röstning denna runda' }
  const player = room.players.find((p) => p.id === playerId)
  if (!player?.playing) return { error: 'Du spelar inte' }
  const target = room.players.find((p) => p.id === targetId && p.playing)
  if (!target || !voteSuspectIds(room.round).includes(targetId)) return { error: 'Ogiltig röst' }
  if (targetId === playerId) return { error: 'Kan inte rösta på dig själv' }
  room.round.votes[playerId] = targetId
  touch(room)
  settlePhase(room)
  return room
}

export function onPhaseTimeout(room: Room) {
  // Interactive phases wait for everyone to submit — only reveal auto-advances.
  if (room.status === 'reveal') {
    advanceAfterReveal(room)
  }
}

export function roomsNeedingTick(): Room[] {
  const now = Date.now()
  const out: Room[] = []
  for (const room of rooms.values()) {
    if (room.phaseEndsAt > 0 && room.phaseEndsAt <= now && room.status !== 'lobby') {
      out.push(room)
    }
  }
  return out
}

function resetToLobby(room: Room) {
  dropLeavers(room)
  room.status = 'lobby'
  room.roundIndex = 0
  room.phaseEndsAt = 0
  room.round = null
  room.saboteurStreak = {}
  room.highlights = []
  room.career = {}
  room.awards = []
  for (const p of room.players) p.score = 0
  touch(room)
}

export function rematch(code: string, playerId: string) {
  const room = getRoom(code)
  if (!room) return { error: 'Rummet finns inte' }
  if (room.hostId !== playerId) return { error: 'Bara värden' }
  resetToLobby(room)
  return room
}

export function backToLobby(code: string, playerId: string) {
  return rematch(code, playerId)
}

export function pruneIdleRooms() {
  const now = Date.now()
  for (const [code, room] of rooms) {
    if (now - room.updatedAt > ROOM_IDLE_MS) rooms.delete(code)
  }
}

/** Adds rooms from a snapshot. Boot recovery restores single rooms, so others must survive. */
export function hydrateRooms(list: Room[]) {
  for (const room of list) {
    const round = room.round
      ? {
          ...room.round,
          isFinale: Boolean(room.round.isFinale),
          scoreMult: room.round.scoreMult || 1,
        }
      : null
    rooms.set(room.code, {
      ...room,
      promptPack: room.promptPack ?? 'classic',
      saboteurStreak: room.saboteurStreak ?? {},
      highlights: room.highlights ?? [],
      career: room.career ?? {},
      awards: room.awards ?? [],
      players: room.players.map((p) => ({ ...p, connected: false })),
      round,
    })
    // Give everyone time to reconnect before the round moves on without them.
    for (const p of room.players) {
      if (!p.left && !hasLiveBinding(room.code, p.id)) startDisconnectGrace(room.code, p.id)
    }
  }
}

export function listPublicLobbies(opts?: { language?: Lang | null; limit?: number }) {
  const now = Date.now()
  const limit = opts?.limit ?? 24
  return [...rooms.values()]
    .filter((r) => r.isPublic && r.status === 'lobby')
    .filter((r) => (opts?.language ? r.language === opts.language : true))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map((r) => ({
      code: r.code,
      language: r.language,
      playerCount: r.players.length,
      hostName: r.players.find((p) => p.id === r.hostId)?.name ?? '?',
      updatedAt: r.updatedAt,
      ageMs: now - r.updatedAt,
    }))
}

function toPublicRound(room: Room, viewerId: string): PublicRound | null {
  const round = room.round as RoundExtra | null
  if (!round) return null
  const reveal = room.status === 'reveal' || room.status === 'results'
  const active = activePlayers(room)
  const drawingsDone = Object.keys(round.drawings).length
  const drawingsNeeded = drawingsDone + active.filter((p) => !round.drawings[p.id]).length
  const editors = Object.keys(round.editOf)
  const editsDone = editors.filter((e) => Boolean(round.finals[round.editOf[e]!])).length
  const editsNeeded =
    editsDone +
    active.filter((p) => round.editOf[p.id] && !round.finals[round.editOf[p.id]!]).length
  const youPlaying = Boolean(room.players.find((p) => p.id === viewerId)?.playing)
  const artistForYou = round.editOf[viewerId]
  const youSubmittedEdit = Boolean(artistForYou && round.finals[artistForYou])

  let suspectOptions: SuspectOption[] = []
  if (room.status === 'guess' || reveal) {
    const order =
      round._suspectOrder ??
      Object.keys(round.finals).filter((id) => Boolean(round.finals[id]))
    suspectOptions = order
      .map((id) => ({ id, imageUrl: round.finals[id]! }))
      .filter((o) => Boolean(o.imageUrl))
    if (room.status === 'guess') {
      suspectOptions = [
        ...suspectOptions,
        { id: NONE_GUESS, imageUrl: '', isNone: true },
      ]
    }
  }

  const gallery = reveal
    ? Object.keys(round.drawings).map((artistId) => ({
        artistId,
        artistName: room.players.find((p) => p.id === artistId)?.name ?? '?',
        originalUrl: round.drawings[artistId]!,
        finalUrl: round.finals[artistId] ?? round.drawings[artistId]!,
      }))
    : []

  const focusArtist = round.sabotagedArtistIds[0]
  const mission = round.missions[viewerId]

  return {
    prompt:
      room.status === 'draw' && youPlaying
        ? round.prompt
        : reveal
          ? round.prompt
          : null,
    mode: round.mode,
    drawingsDone,
    drawingsNeeded,
    editsDone,
    editsNeeded,
    yourMission:
      room.status === 'sabotage' && youPlaying && mission
        ? {
            id: mission.id,
            label: mission.label,
            difficulty: mission.difficulty,
            role: mission.kind === 'sabotage' ? 'saboteur' : 'helper',
          }
        : null,
    yourEditBaseUrl:
      room.status === 'sabotage' && artistForYou && !youSubmittedEdit
        ? round.drawings[artistForYou] ?? null
        : null,
    youCanDraw: room.status === 'draw' && youPlaying && !round.drawings[viewerId],
    youCanEdit: room.status === 'sabotage' && youPlaying && Boolean(artistForYou) && !youSubmittedEdit,
    youCanGuess: room.status === 'guess' && youPlaying && !round.guesses[viewerId],
    youCanVote:
      room.status === 'vote' &&
      youPlaying &&
      round.mode !== 'doubleBluff' &&
      !round.votes[viewerId],
    canSkip: canSkipWaiting(room, viewerId),
    voteCandidateIds: room.status === 'vote' ? voteSuspectIds(round) : [],
    voteImages:
      room.status === 'vote'
        ? round.sabotagedArtistIds.map((id) => ({
            originalUrl: round.drawings[id]!,
            finalUrl: round.finals[id]!,
          }))
        : [],
    voteSuspects:
      room.status === 'vote'
        ? voteSuspectIds(round).map((id) => ({ id, drawingUrl: round.drawings[id]! }))
        : [],
    yourGuess: round.guesses[viewerId] ?? null,
    yourVote: round.votes[viewerId] ?? null,
    suspectOptions: room.status === 'guess' || reveal ? suspectOptions : [],
    guessesCount: Object.keys(round.guesses).length,
    votesCount: Object.keys(round.votes).length,
    saboteurIds: reveal ? round.saboteurIds : [],
    sabotagedArtistIds: reveal ? round.sabotagedArtistIds : [],
    saboteurMissions: reveal
      ? round.saboteurIds.map((id) => round.missions[id]?.label ?? '').filter(Boolean)
      : [],
    focusOriginalUrl: reveal && focusArtist ? round.drawings[focusArtist] ?? null : null,
    focusFinalUrl:
      reveal && focusArtist
        ? round.finals[focusArtist] ?? round.drawings[focusArtist] ?? null
        : null,
    gallery,
    correctGuessers: reveal ? round._correctGuessers ?? [] : [],
    votedSaboteurCorrectly: reveal ? round._correctVoters ?? [] : [],
    revengeIds: reveal ? round._revengeIds ?? [] : [],
    roast: reveal ? round._roast ?? null : null,
    stealthBonusIds: reveal ? round._stealthBonusIds ?? [] : [],
    isFinale: Boolean(round.isFinale),
    scoreMult: round.scoreMult || 1,
  }
}

export function toPublicRoom(room: Room, viewerId: string): PublicRoom {
  const you = room.players.find((p) => p.id === viewerId)
  const finale = Boolean(room.round?.isFinale)
  return {
    code: room.code,
    hostId: room.hostId,
    hostName: room.players.find((p) => p.id === room.hostId)?.name ?? '?',
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      connected: isEffectivelyConnected(room.code, p.id),
      playing: p.playing,
    })),
    language: room.language,
    status: room.status,
    isPublic: room.isPublic,
    promptPack: room.promptPack ?? 'classic',
    roundIndex: room.roundIndex,
    maxRounds: room.maxRounds,
    phaseEndsAt: room.phaseEndsAt,
    round: toPublicRound(room, viewerId),
    youAreHost: room.hostId === viewerId,
    youPlaying: Boolean(you?.playing),
    scores: [...room.players]
      .filter((p) => p.playing)
      .map((p) => ({ playerId: p.id, name: p.name, score: p.score }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
    highlights: room.status === 'results' ? room.highlights ?? [] : [],
    awards: room.status === 'results' ? room.awards ?? [] : [],
    minPlayers: MIN_PLAYERS,
    playingCount: activePlayers(room).length,
    drawSeconds: Math.round((DRAW_MS * (finale ? 0.7 : 1)) / 1000),
    sabotageSeconds: Math.round((SABOTAGE_MS * (finale ? 0.75 : 1)) / 1000),
    yourStreak: room.saboteurStreak[viewerId] ?? 0,
    canReact: room.status === 'reveal',
  }
}

export type { RoomStatus }
