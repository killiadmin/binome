// Aides de l'audit QA (décembre 2026) : mise en place de salons et de parties
// par des joueurs virtuels, au-dessus des bibliothèques du banc E2E.
//
// Chaque vérification porte l'identifiant du scénario de la matrice d'audit
// (A4, C7, H3…). Une vérification échouée = comportement observé différent du
// comportement attendu par les règles : c'est une anomalie à analyser, pas une
// erreur du banc.

import { Bot, everyone, marks, oracle, sleep } from '../lib/bots.mjs'

export { Bot, everyone, marks, oracle, sleep }

/** Salon de `n` joueurs virtuels connectés au canal du salon. */
export async function setupRoom(ctx, n, prefix, { maxPlayers = null, subscribe = true } = {}) {
    const { api } = ctx
    const bots = Array.from({ length: n }, (_, i) => new Bot(ctx, `${prefix}${i + 1}`))
    const [host, ...guests] = bots
    const body = { pseudo: host.pseudo }
    if (maxPlayers) body.max_players = maxPlayers
    const created = await api.post('/rooms', { body, expect: 201 })
    host.setId(created.data.player.id)
    const room = created.data.room
    const roomCh = `room.${room.id}`
    if (subscribe) {
        await host.connect()
        await host.sub(roomCh)
    }
    for (const g of guests) {
        const res = await api.post('/rooms/join', { body: { pseudo: g.pseudo, code: room.code }, expect: 200 })
        g.setId(res.data.player.id)
        if (subscribe) {
            await g.connect()
            await g.sub(roomCh)
        }
    }
    return { bots, host, guests, room, roomCh }
}

/** Tous prêts, lancement par l'hôte, abonnement de chacun au canal de la partie. */
export async function startGame(ctx, s, { subscribeGame = true } = {}) {
    const { api } = ctx
    for (const b of s.bots) await api.patch('/rooms/:room/ready', { params: { room: s.room.id }, body: { player_id: b.id }, expect: 200 })
    const res = await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })
    const gameId = res.data.game_id
    ctx.created.games.add(gameId)
    s.gameId = gameId
    s.gameCh = `game.${gameId}`
    if (subscribeGame) for (const b of s.bots) if (b.rt && !b.rt.closed) await b.sub(s.gameCh)
    return gameId
}

export async function myCharacter(ctx, gameId, bot) {
    return (await ctx.api.get('/games/:game/me', { params: { game: gameId }, query: { player_id: bot.id }, expect: 200 })).data.character
}

/** Tout le monde accepte son personnage ; attend round.started chez les abonnés. */
export async function acceptAll(ctx, s) {
    const listening = s.bots.filter((b) => b.rt && !b.rt.closed && b.channels.has(s.gameCh))
    const m = marks(listening)
    for (const b of s.bots) {
        const ch = await myCharacter(ctx, s.gameId, b)
        await ctx.api.post('/games/:game/character-vote', { params: { game: s.gameId }, body: { player_id: b.id, character_id: ch.id, accepted: true }, expect: 200 })
    }
    if (listening.length) await everyone(listening, s.gameCh, 'round.started', { since: m })
    return state(ctx, s.gameId)
}

export async function state(ctx, gameId) {
    return (await ctx.api.get('/games/:game', { params: { game: gameId }, expect: 200 })).data
}

/** Partie prête à jouer (round 1). */
export async function readyGame(ctx, n, prefix, opts = {}) {
    const s = await setupRoom(ctx, n, prefix, opts)
    await startGame(ctx, s)
    s.state = await acceptAll(ctx, s)
    s.oracle = await oracle(ctx, s.gameId)
    s.byId = new Map(s.bots.map((b) => [b.id, b]))
    return s
}

export function round(s) {
    return s.state.current_round
}

/** Bot dont c'est le tour. */
export function current(s) {
    return s.byId.get(round(s).current_player_id)
}

export function routes(s, roundId, actionId = null) {
    return { game: s.gameId, round: roundId, ...(actionId ? { action: actionId } : {}) }
}

/** Appels parallèles : renvoie les statuts dans l'ordre. */
export async function parallel(calls) {
    const res = await Promise.all(calls.map((f) => f().catch((e) => ({ status: e.status ?? 'ERR', data: e.data ?? e.message }))))
    return res
}

/** Nombre d'occurrences de chaque statut. */
export function tally(results) {
    const t = {}
    for (const r of results) t[r.status] = (t[r.status] ?? 0) + 1
    return t
}

export function closeAll(s) {
    for (const b of s.bots) if (b.rt && !b.rt.closed) b.rt.close()
}
