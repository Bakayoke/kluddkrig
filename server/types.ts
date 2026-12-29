export type Lang = 'sv' | 'en'

export type RoomStatus =
  | 'lobby'
  | 'draw'
  | 'sabotage'
  | 'guess'
  | 'vote'
  | 'reveal'
  | 'results'

export type MissionKind = 'sabotage' | 'bluff'
export type MissionDifficulty = 'mild' | 'wild' | 'stealth'
export type PromptPack = 'classic' | 'food' | 'dark' | 'absurd'
export type RoundMode = 'normal' | 'doubleBluff' | 'doubleSaboteur'

export type PlayerMission = {
  id: string
  kind: MissionKind
  difficulty: MissionDifficulty
  label: string
}

export type Player = {
  id: string
  name: string
  score: number
  connected: boolean
  playing: boolean
  /** Left on purpose mid-game; removed when the round is over */
  left?: boolean
}

export type Highlight = {
  roundIndex: number
  imageUrl: string
  originalUrl: string
  saboteurName: string
  artistName: string
  mission: string
  roast: string
}

export type PlayerCareer = {
  spots: number
  votes: number
  stealth: number
  saboteurRounds: number
  revenge: number
}

export type Award = {
  id: string
  playerId: string
  name: string
  title: string
  blurb: string
}

export type RoundState = {
  prompt: string
  drawings: Record<string, string>
  editOf: Record<string, string>
  missions: Record<string, PlayerMission>
  mode: RoundMode
  /** Real saboteurs (empty in doubleBluff) */
  saboteurIds: string[]
  finals: Record<string, string>
  /** Artists whose drawings got real sabotage (empty in doubleBluff) */
  sabotagedArtistIds: string[]
  /** Saboteurs plus a few innocents, in shuffled order. Set when voting starts. */
  voteSuspectIds?: string[]
  guesses: Record<string, string>
  votes: Record<string, string>
  usedPromptHistory: string[]
  isFinale: boolean
  scoreMult: number
}

export type Room = {
  /** Per-player rejoin secrets. Server-only: never include in public room payloads. */
  sessionTokens?: Record<string, string>
  code: string
  hostId: string
  players: Player[]
  language: Lang
  hostPlays: boolean
  status: RoomStatus
  isPublic: boolean
  promptPack: PromptPack
  roundIndex: number
  maxRounds: number
  phaseEndsAt: number
  round: RoundState | null
  /** Consecutive stealth successes per player */
  saboteurStreak: Record<string, number>
  highlights: Highlight[]
  career: Record<string, PlayerCareer>
  awards: Award[]
  updatedAt: number
}

export type PublicPlayer = {
  id: string
  name: string
  score: number
  connected: boolean
  playing: boolean
}

export type SuspectOption = {
  id: string
  imageUrl: string
  /** Special "nobody" option for double-bluff rounds */
  isNone?: boolean
}

export type PublicMission = {
  id: string
  label: string
  difficulty: MissionDifficulty
  /** Private to this player — helpers improve, saboteur sabotages */
  role: 'saboteur' | 'helper'
}

export type PublicRound = {
  prompt: string | null
  mode: RoundMode
  drawingsDone: number
  drawingsNeeded: number
  editsDone: number
  editsNeeded: number
  yourMission: PublicMission | null
  yourEditBaseUrl: string | null
  youCanDraw: boolean
  youCanEdit: boolean
  youCanGuess: boolean
  youCanVote: boolean
  /** Host only: can move on without the missing players */
  canSkip: boolean
  /** Vote phase: who can be voted for */
  voteCandidateIds: string[]
  /** Vote phase: the sabotaged pictures, before and after */
  voteImages: { originalUrl: string; finalUrl: string }[]
  /** Vote phase: the suspects' own drawings, to compare drawing style */
  voteSuspects: { id: string; drawingUrl: string }[]
  yourGuess: string | null
  yourVote: string | null
  suspectOptions: SuspectOption[]
  guessesCount: number
  votesCount: number
  saboteurIds: string[]
  sabotagedArtistIds: string[]
  saboteurMissions: string[]
  focusOriginalUrl: string | null
  focusFinalUrl: string | null
  gallery: { artistId: string; artistName: string; originalUrl: string; finalUrl: string }[]
  correctGuessers: string[]
  votedSaboteurCorrectly: string[]
  revengeIds: string[]
  roast: string | null
  stealthBonusIds: string[]
  isFinale: boolean
  scoreMult: number
}

export type PublicRoom = {
  code: string
  hostId: string
  hostName: string
  players: PublicPlayer[]
  language: Lang
  status: RoomStatus
  isPublic: boolean
  promptPack: PromptPack
  roundIndex: number
  maxRounds: number
  phaseEndsAt: number
  round: PublicRound | null
  youAreHost: boolean
  youPlaying: boolean
  scores: { playerId: string; name: string; score: number }[]
  highlights: Highlight[]
  awards: Award[]
  minPlayers: number
  playingCount: number
  drawSeconds: number
  sabotageSeconds: number
  yourStreak: number
  canReact: boolean
}
