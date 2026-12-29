import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createServer } from 'node:http'
import { Server } from 'socket.io'
import cors from 'cors'
import {
  allRooms,
  backToLobby,
  createRoom,
  disconnectSocket,
  getBinding,
  getRoom,
  hydrateRooms,
  joinRoom,
  listPublicLobbies,
  onPhaseTimeout,
  pruneIdleRooms,
  reconnectSocket,
  releaseSocket,
  rematch,
  roomsNeedingTick,
  setGameOptions,
  setHostPlaying,
  setLanguage,
  setPersistHook,
  setPublicLobby,
  setRoomDirtyHook,
  skipWaiting,
  startGame,
  submitDrawing,
  submitGuess,
  submitSabotage,
  submitVote,
  toPublicRoom,
  listSocketBindings,
} from './rooms.js'
import { buildSnapshot, flushPersist, initPersist, loadSnapshot, persistDiagnostics, scheduleSave } from './persist.js'
import {
  adminTokenOk,
  getStatsSnapshot,
  initStats,
  recordGameStart,
  renderStatsHtml,
} from './stats.js'
import { sessionTokenFor } from './sessionTokens.js'
import { createBootRecovery } from './bootRecovery.js'
import { getRoom as getRoomForRecovery, hydrateRooms as hydrateForRecovery } from './rooms.js'
import { hardenSocket, installProcessGuards } from './socketGuard.js'

installProcessGuards()

const recoverFromSnapshot = createBootRecovery({
  load: loadSnapshot,
  getRoom: getRoomForRecovery,
  hydrate: hydrateForRecovery,
})

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT) || 3001

const defaultOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'https://kluddkrig.linus-stenvi.workers.dev',
  'https://kluddkrig.com',
  'https://www.kluddkrig.com',
]

const corsOrigins = (process.env.CORS_ORIGIN ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const allowedOrigins = [...new Set([...defaultOrigins, ...corsOrigins])]

const app = express()
app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  }),
)

app.use(express.json({ limit: '2mb' }))

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    name: 'kluddkrig',
    version: '2026-10-17-session-leave',
    rooms: allRooms().size,
    persist: persistDiagnostics(),
  })
})

app.get('/api/lobbies', (req, res) => {
  const lang = req.query.lang === 'en' ? 'en' : req.query.lang === 'sv' ? 'sv' : null
  const lobbies = listPublicLobbies({ language: lang, limit: 24 })
  res.json({ lobbies, onlineRooms: lobbies.length })
})

app.get('/api/room/:code/preview', (req, res) => {
  const room = getRoom(String(req.params.code ?? '').toUpperCase())
  if (!room) {
    res.status(404).json({ error: 'not found' })
    return
  }
  res.json({
    code: room.code,
    status: room.status,
    language: room.language,
    playerCount: room.players.length,
    hostName: room.players.find((p) => p.id === room.hostId)?.name ?? '?',
    isPublic: room.isPublic,
  })
})

app.get('/api/admin/stats', async (req, res) => {
  const token =
    (typeof req.query.token === 'string' && req.query.token) ||
    (typeof req.headers['x-admin-token'] === 'string' && req.headers['x-admin-token']) ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null)
  if (!adminTokenOk(token)) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  if (!process.env.ADMIN_STATS_TOKEN?.trim()) {
    res.status(503).json({ error: 'ADMIN_STATS_TOKEN not configured' })
    return
  }
  const snap = await getStatsSnapshot()
  const wantsHtml =
    req.query.format === 'html' ||
    (typeof req.headers.accept === 'string' && req.headers.accept.includes('text/html'))
  if (wantsHtml) {
    res.type('html').send(renderStatsHtml(snap))
    return
  }
  res.json(snap)
})

const clientDist = path.join(__dirname, '../client/dist')
app.use(express.static(clientDist))
app.get('/{*splat}', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) return next()
  res.sendFile(path.join(clientDist, 'index.html'), (err) => {
    if (err) next()
  })
})

const httpServer = createServer(app)
const io = new Server(httpServer, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST'],
    credentials: true,
  },
  pingInterval: 25_000,
  pingTimeout: 90_000,
  connectTimeout: 45_000,
  maxHttpBufferSize: 2e6,
})

function broadcastRoom(roomCode: string) {
  const room = getRoom(roomCode)
  if (!room) return
  const socketIds = new Set<string>()
  for (const [sid, b] of listSocketBindings()) {
    if (b.code === roomCode) socketIds.add(sid)
  }
  const ioRoom = io.sockets.adapter.rooms.get(roomCode)
  if (ioRoom) {
    for (const sid of ioRoom) socketIds.add(sid)
  }
  for (const socketId of socketIds) {
    const binding = getBinding(socketId)
    const socket = io.sockets.sockets.get(socketId)
    if (!socket || !binding || binding.code !== roomCode) continue
    socket.emit('room', toPublicRoom(room, binding.playerId))
  }
}

function leaveAllGameRooms(socket: import('socket.io').Socket) {
  for (const room of socket.rooms) {
    if (room !== socket.id) socket.leave(room)
  }
}

io.on('connection', (socket) => {
  hardenSocket(socket)

  socket.on('create', ({ name, hostPlays, language, isPublic }, ack) => {
    try {
      const prev = getBinding(socket.id)
      leaveAllGameRooms(socket)
      const { room, playerId } = createRoom(
        name,
        socket.id,
        hostPlays !== false,
        language === 'en' ? 'en' : 'sv',
        Boolean(isPublic),
      )
      socket.join(room.code)
      if (prev?.code && prev.code !== room.code) broadcastRoom(prev.code)
      const payload = { ok: true as const, playerId, room: toPublicRoom(room, playerId) }
      ack?.({ ...payload, sessionToken: sessionTokenFor(room, playerId) })
      socket.emit('room', payload.room)
    } catch {
      ack?.({ ok: false, error: 'Kunde inte skapa spel' })
    }
  })

  socket.on('join', async ({ code, name }, ack) => {
    try {
      const prev = getBinding(socket.id)
      let result = joinRoom(String(code ?? ''), String(name ?? ''), socket.id)
      if ('error' in result && (await recoverFromSnapshot(String(code ?? '')))) {
        result = joinRoom(String(code ?? ''), String(name ?? ''), socket.id)
      }
      if ('error' in result) {
        ack?.({ ok: false, error: result.error, code: result.code })
        return
      }
      leaveAllGameRooms(socket)
      socket.join(result.room.code)
      if (prev?.code && prev.code !== result.room.code) broadcastRoom(prev.code)
      const payload = {
        ok: true as const,
        playerId: result.playerId,
        room: toPublicRoom(result.room, result.playerId),
      }
      ack?.({ ...payload, sessionToken: sessionTokenFor(result.room, result.playerId) })
      socket.emit('room', payload.room)
      broadcastRoom(result.room.code)
    } catch {
      ack?.({ ok: false, error: 'Kunde inte gå med' })
    }
  })

  socket.on('rejoin', async ({ code, playerId, sessionToken }, ack) => {
    try {
      let result = reconnectSocket(String(code ?? ''), String(playerId ?? ''), socket.id, sessionToken)
      if ('error' in result && (await recoverFromSnapshot(String(code ?? ''), String(playerId ?? '')))) {
        result = reconnectSocket(String(code ?? ''), String(playerId ?? ''), socket.id, sessionToken)
      }
      if ('error' in result) {
        ack?.({ ok: false, error: result.error, code: result.code })
        return
      }
      leaveAllGameRooms(socket)
      socket.join(result.code)
      const payload = { ok: true as const, playerId, room: toPublicRoom(result, playerId) }
      ack?.({ ...payload, sessionToken: sessionTokenFor(result, String(playerId)) })
      socket.emit('room', payload.room)
      broadcastRoom(result.code)
    } catch {
      ack?.({ ok: false, error: 'Kunde inte återansluta' })
    }
  })

  socket.on('leave', (_data, ack) => {
    try {
      const prev = getBinding(socket.id)
      leaveAllGameRooms(socket)
      const code = releaseSocket(socket.id)
      if (code) broadcastRoom(code)
      else if (prev?.code) broadcastRoom(prev.code)
      ack?.({ ok: true })
    } catch {
      ack?.({ ok: false, error: 'Kunde inte lämna' })
    }
  })

  socket.on('setHostPlaying', ({ playing }, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = setHostPlaying(binding.code, binding.playerId, Boolean(playing))
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('setLanguage', ({ language }, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = setLanguage(binding.code, binding.playerId, language === 'en' ? 'en' : 'sv')
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('setPublicLobby', ({ isPublic }, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = setPublicLobby(binding.code, binding.playerId, Boolean(isPublic))
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('setGameOptions', (opts, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = setGameOptions(binding.code, binding.playerId, opts ?? {})
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('startGame', (_data, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = startGame(binding.code, binding.playerId)
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    void recordGameStart()
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('skipWaiting', (_data, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = skipWaiting(binding.code, binding.playerId)
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('submitDrawing', ({ imageDataUrl }, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = submitDrawing(binding.code, binding.playerId, String(imageDataUrl ?? ''))
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('submitSabotage', ({ imageDataUrl }, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = submitSabotage(binding.code, binding.playerId, String(imageDataUrl ?? ''))
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('submitGuess', ({ guess }, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = submitGuess(binding.code, binding.playerId, String(guess ?? ''))
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('submitVote', ({ targetId }, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = submitVote(binding.code, binding.playerId, String(targetId ?? ''))
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  const REACTION_OK = new Set(['😂', '🔥', '😱', '👏', '💀', '👀'])
  socket.on('sendReaction', ({ emoji }, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const room = getRoom(binding.code)
    if (!room || room.status !== 'reveal') {
      return ack?.({ ok: false, error: 'Inte reveal' })
    }
    const icon = String(emoji ?? '')
    if (!REACTION_OK.has(icon)) return ack?.({ ok: false, error: 'Ogiltig reaktion' })
    const player = room.players.find((p) => p.id === binding.playerId)
    io.to(room.code).emit('reaction', {
      id: crypto.randomUUID(),
      emoji: icon,
      name: player?.name ?? '?',
      at: Date.now(),
    })
    ack?.({ ok: true })
  })

  socket.on('rematch', (_data, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = rematch(binding.code, binding.playerId)
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('backToLobby', (_data, ack) => {
    const binding = getBinding(socket.id)
    if (!binding) return ack?.({ ok: false, error: 'Inte ansluten' })
    const result = backToLobby(binding.code, binding.playerId)
    if ('error' in result) return ack?.({ ok: false, error: result.error })
    ack?.({ ok: true })
    broadcastRoom(result.code)
  })

  socket.on('disconnect', () => {
    const room = disconnectSocket(socket.id)
    if (room) broadcastRoom(room.code)
  })
})

setInterval(() => {
  for (const room of roomsNeedingTick()) {
    onPhaseTimeout(room)
    broadcastRoom(room.code)
  }
}, 250)

setInterval(() => {
  pruneIdleRooms()
  scheduleSave(buildSnapshot(allRooms().values()))
}, 30_000)

async function boot() {
  const persist = await initPersist()
  const stats = await initStats()
  console.log(`Stats: ${stats.name}${stats.configured ? '' : ' (ephemeral — set REDIS_URL to keep counts)'}`)
  const persistNow = () => scheduleSave(buildSnapshot(allRooms().values()))
  setPersistHook(persistNow)
  setRoomDirtyHook((code) => broadcastRoom(code))

  const snapshot = await loadSnapshot()
  if (snapshot) {
    // Old fighter rooms are incompatible — only hydrate lobby-shaped rooms
  const safe = snapshot.rooms.filter(
      (r) =>
        r &&
        typeof r.code === 'string' &&
        Array.isArray(r.players) &&
        !('fight' in (r as object)) &&
        !('arenaId' in (r as object)),
    )
    hydrateRooms(safe as import('./types.js').Room[])
    console.log(`Persist restore: ${safe.length} rooms (${persist.backend})`)
  } else if (persist.backend) {
    console.log(`Persist ready (${persist.backend}) — empty state`)
  } else {
    console.log(
      'Persist: memory only. Set REDIS_URL or KLUDDKRIG_DATA_DIR to keep rooms across restarts.',
    )
  }

  process.on('SIGTERM', () => {
    void flushPersist().finally(() => process.exit(0))
  })
  process.on('SIGINT', () => {
    void flushPersist().finally(() => process.exit(0))
  })

  httpServer.listen(PORT, () => {
    console.log(`Kluddkrig API on :${PORT}`)
  })
}

void boot()
