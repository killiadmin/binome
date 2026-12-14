// Audit QA — sondes API + WebSocket (joueurs virtuels).
// Chaque vérification décrit le comportement ATTENDU ; un ✗ est une anomalie
// observée (à qualifier dans le rapport), `observe` note un fait sans verdict.

import { execSync } from 'node:child_process'
import {
    acceptAll, closeAll, current, everyone, marks, myCharacter, oracle, parallel, readyGame,
    round, routes, setupRoom, sleep, startGame, state, tally,
} from './lib.mjs'

const ACT = '/games/:game/rounds/:round/actions/:action'

async function adminEnd(ctx, gameId) {
    return ctx.api.post('/admin/games/:game/end', { params: { game: gameId }, admin: true })
}

// ─── A. Salons : création, arrivée, lancement ───────────────────────────────

export async function rooms(ctx) {
    const { api } = ctx

    // A1 — 5 salons créés en même temps
    const pseudos = Array.from({ length: 5 }, (_, i) => ctx.pseudo(`a1r${i}`))
    const made = await parallel(pseudos.map((p) => () => api.post('/rooms', { body: { pseudo: p } })))
    made.filter((r) => r.status === 201).forEach((r) => ctx.created.players.add(r.data.player.id))
    const codes = made.filter((r) => r.status === 201).map((r) => r.data.room.code)
    ctx.check(codes.length === 5 && new Set(codes).size === 5, 'A1 5 salons créés en parallèle, codes uniques', tally(made))
    for (const r of made.filter((x) => x.status === 201)) {
        await api.delete('/rooms/:room/leave', { params: { room: r.data.room.id }, body: { player_id: r.data.player.id }, expect: 200 })
    }

    // A3 — codes invalides, salon supprimé, complet, verrouillé, partie lancée
    await ctx.refused(422, 'POST', '/rooms/join', { body: { pseudo: ctx.pseudo('a3x'), code: 'AB' } }, 'A3 code de 2 caractères')
    await ctx.refused(422, 'POST', '/rooms/join', { body: { pseudo: ctx.pseudo('a3x'), code: '#####!' } }, 'A3 code inexistant')
    const gone = await api.post('/rooms', { body: { pseudo: ctx.pseudo('a3g') }, expect: 201 })
    ctx.created.players.add(gone.data.player.id)
    await api.delete('/rooms/:room/leave', { params: { room: gone.data.room.id }, body: { player_id: gone.data.player.id }, expect: 200 })
    await ctx.refused(422, 'POST', '/rooms/join', { body: { pseudo: ctx.pseudo('a3y'), code: gone.data.room.code } }, 'A3 code d\'un salon supprimé (« expiré »)')

    const small = await setupRoom(ctx, 3, 'a3s', { maxPlayers: 3, subscribe: false })
    await ctx.refused(409, 'POST', '/rooms/join', { body: { pseudo: ctx.pseudo('a3z'), code: small.room.code } }, 'A3 salon complet (3/3)')

    const open = await setupRoom(ctx, 1, 'a3o', { subscribe: false })
    const lower = await api.post('/rooms/join', { body: { pseudo: ctx.pseudo('a3low'), code: open.room.code.toLowerCase() } })
    if (lower.status === 200) ctx.created.players.add(lower.data.player.id)
    ctx.observe('A3', `code saisi en minuscules (${open.room.code.toLowerCase()}) → ${lower.status} ${lower.data?.message ?? ''}`)
    await api.patch('/rooms/:room/lock', { params: { room: open.room.id }, body: { player_id: open.host.id, is_locked: true }, expect: 200 })
    await ctx.refused(403, 'POST', '/rooms/join', { body: { pseudo: ctx.pseudo('a3k'), code: open.room.code } }, 'A3 salon verrouillé')

    // A4 — 7 arrivées simultanées dans un salon de 6 places (hôte compris)
    const six = await setupRoom(ctx, 1, 'a4h', { maxPlayers: 6, subscribe: false })
    const rush = await parallel(Array.from({ length: 7 }, (_, i) => () => api.post('/rooms/join', { body: { pseudo: ctx.pseudo(`a4j${i}`), code: six.room.code } })))
    rush.filter((r) => r.status === 200).forEach((r) => ctx.created.players.add(r.data.player.id))
    const members = (await api.get('/rooms/:room', { params: { room: six.room.id }, expect: 200 })).data.room.players.length
    ctx.check(members === 6 && tally(rush)[200] === 5 && tally(rush)[409] === 2, 'A4 7 arrivées simultanées pour 5 places : jamais plus de 6 membres', { members, tally: tally(rush) })

    // A5 — rejoindre deux fois le même salon
    const twice = await setupRoom(ctx, 2, 'a5', { subscribe: true })
    const g = twice.guests[0]
    await ctx.refused(409, 'POST', '/rooms/join', { body: { pseudo: g.pseudo, code: twice.room.code } }, 'A5 rejoindre avec un pseudo connecté au salon')
    g.disconnect()
    await sleep(300)
    const back = await api.post('/rooms/join', { body: { pseudo: g.pseudo, code: twice.room.code } })
    const membersNow = (await api.get('/rooms/:room', { params: { room: twice.room.id }, expect: 200 })).data.room.players.length
    ctx.check(back.status === 200 && back.data.player.id === g.id && membersNow === twice.bots.length,
        'A5/H8 membre hors ligne qui retape le code de SON salon : il y retrouve sa place (même joueur, pas de doublon)',
        { status: back.status, message: back.data?.message, joueur: back.data?.player?.id, attendu: g.id, membres: membersNow, avant: twice.bots.length })
    closeAll(twice)

    // A6 / H6 — double création (double-clic d'un joueur connecté : pas de modale)
    const login = await api.post('/profile/login', { body: { pseudo: ctx.pseudo('a6p') }, expect: 200 })
    const pid = login.data.player.id
    ctx.created.players.add(pid)
    const token = login.data.token
    const dbl = await parallel([0, 1].map(() => () => api.post('/rooms', { body: { pseudo: login.data.player.pseudo }, headers: { 'X-Profile-Token': token } })))
    // Le doublon reçoit le salon déjà créé (201, même corps) : on compte les salons distincts
    const roomsMade = [...new Map(dbl.filter((r) => r.status === 201).map((r) => [r.data.room.id, r.data.room])).values()]
    ctx.check(roomsMade.length === 1, 'A6/H6 double « Créer une partie » simultané : un seul salon créé', { tally: tally(dbl), rooms: dbl.map((r) => r.data?.room?.code) })
    for (const r of roomsMade) {
        const inRoom = (await api.get('/rooms/:room', { params: { room: r.id }, expect: 200 })).data.room.players.some((p) => p.id === pid)
        ctx.observe('H6', `salon ${r.code} : le joueur en est membre = ${inRoom}`)
    }
    const seq = await api.post('/rooms', { body: { pseudo: login.data.player.pseudo }, headers: { 'X-Profile-Token': token } })
    ctx.observe('H6', `3e création à la suite, dans les 5 s (même joueur) → ${seq.status}, ${seq.data?.room?.id === roomsMade[0]?.id ? 'même salon (doublon écarté)' : 'nouveau salon'}`)
    const profileNow = (await api.get('/profile', { headers: { 'X-Profile-Token': token }, expect: 200 })).data
    ctx.observe('H6', `GET /profile.current après plusieurs créations → salon ${profileNow.current?.room_code ?? 'aucun'}`)

    // A6 — double bascule « prêt »
    const rdy = await setupRoom(ctx, 3, 'a6r')
    const gid = rdy.guests[0].id
    const toggles = await parallel([0, 1].map(() => () => api.patch('/rooms/:room/ready', { params: { room: rdy.room.id }, body: { player_id: gid } })))
    const after = (await api.get('/rooms/:room', { params: { room: rdy.room.id }, expect: 200 })).data.room.players.find((p) => p.id === gid)
    ctx.observe('A6', `double appui sur « Prêt » sans état voulu (ancien front, 2 requêtes) → ${JSON.stringify(tally(toggles))}, état final is_ready=${after.is_ready} (sans le champ, le serveur bascule)`)
    const gid2 = rdy.guests[1].id
    const wanted = await parallel([0, 1].map(() => () => api.patch('/rooms/:room/ready', { params: { room: rdy.room.id }, body: { player_id: gid2, ready: true } })))
    const after2 = (await api.get('/rooms/:room', { params: { room: rdy.room.id }, expect: 200 })).data.room.players.find((p) => p.id === gid2)
    ctx.check(after2.is_ready === 1, 'A6 double « Prêt » avec l\'état voulu (ready: true) : le joueur finit prêt', { tally: tally(wanted), is_ready: after2.is_ready })

    // A9 — double lancement
    for (const b of rdy.bots) await api.patch('/rooms/:room/ready', { params: { room: rdy.room.id }, body: { player_id: b.id, ready: true }, expect: 200 })
    const starts = await parallel([0, 1].map(() => () => api.post('/rooms/:room/start', { params: { room: rdy.room.id }, body: { player_id: rdy.host.id } })))
    starts.filter((r) => r.status === 201).forEach((r) => ctx.created.games.add(r.data.game_id))
    ctx.check(tally(starts)[201] === 1 && tally(starts)[409] === 1, 'A9 double lancement simultané : une seule partie', tally(starts))
    const started = starts.find((r) => r.status === 201)
    if (started) await adminEnd(ctx, started.data.game_id)
    closeAll(rdy)

    // A8 / QA-09 — l'hôte ferme son navigateur dans le salon. Règle (lot 5) : après
    // 30 s, le premier membre connecté (ordre d'arrivée) mène le salon à sa place,
    // retire les absents (l'hôte compris, il devient alors hôte) et lance.
    const lob = await setupRoom(ctx, 4, 'a8')
    for (const b of lob.bots) await api.patch('/rooms/:room/ready', { params: { room: lob.room.id }, body: { player_id: b.id, ready: true }, expect: 200 })
    const [first, second] = lob.guests
    const kick = (by, target) => api.post('/rooms/:room/players/:player/kick', { params: { room: lob.room.id, player: target.id }, body: { player_id: by.id } })
    lob.host.disconnect()
    await sleep(500)
    const early = await kick(first, lob.host)
    ctx.check(early.status === 403, 'A8 hôte parti depuis moins de 30 s : personne ne le retire (simple rechargement possible)', { status: early.status, message: early.data?.message })
    await sleep(31_000)
    const notFirst = await kick(second, lob.host)
    const m = marks([first, second])
    const removed = await kick(first, lob.host)
    const [ev] = await everyone([second], lob.roomCh, 'player.kicked', { since: m }).catch(() => [null])
    const hostNow = (await api.get('/rooms/:room', { params: { room: lob.room.id }, expect: 200 })).data.room.created_by
    const guestStart = await api.post('/rooms/:room/start', { params: { room: lob.room.id }, body: { player_id: first.id } })
    if (guestStart.status === 201) ctx.created.games.add(guestStart.data.game_id)
    ctx.check(notFirst.status === 403 && removed.status === 200 && hostNow === first.id && ev?.data?.new_host_id === first.id && guestStart.status === 201,
        'A8/QA-09 hôte parti depuis 30 s : le premier arrivé le retire du salon, devient hôte et lance la partie',
        { autreMembre: notFirst.status, retrait: [removed.status, removed.data?.message], nouvelHote: hostNow === first.id, event: ev?.data?.new_host_id, lancement: [guestStart.status, guestStart.data?.message] })
    if (guestStart.status === 201) await adminEnd(ctx, guestStart.data.game_id)
    closeAll(lob)
}

// ─── H2 / A10 / QA-02 — un joueur absent au lancement ou pendant le vote ─────
// Règle (lot 5) : lancement refusé tant qu'un membre est hors ligne ; pendant
// le vote, l'hôte exclut un absent (30 s), le vote se conclut sans lui.

export async function voteBlock(ctx) {
    const { api } = ctx
    const s = await setupRoom(ctx, 5, 'h2')
    for (const b of s.bots) await api.patch('/rooms/:room/ready', { params: { room: s.room.id }, body: { player_id: b.id, ready: true }, expect: 200 })
    const [host] = s.bots
    const c = s.bots[2]
    c.disconnect()
    await sleep(500)
    const refused = await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: host.id } })
    if (refused.status === 201) ctx.created.games.add(refused.data.game_id)
    ctx.check(refused.status === 409 && /hors ligne/.test(refused.data?.message ?? ''), 'H2/A10 lancement refusé tant qu\'un joueur du salon est hors ligne',
        { status: refused.status, message: refused.data?.message })
    if (refused.status === 201) return

    await c.reconnect()
    await sleep(300)
    const start = await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: host.id } })
    if (start.status !== 201) {
        ctx.check(false, 'H2 lancement une fois tout le monde revenu', { status: start.status, message: start.data?.message })
        return
    }
    const gameId = start.data.game_id
    ctx.created.games.add(gameId)
    const present = s.bots.filter((b) => b !== c)
    for (const p of present) await p.sub(`game.${gameId}`)
    // c ferme son navigateur pendant le vote, les autres acceptent
    c.disconnect()
    for (const p of present) {
        const ch = await myCharacter(ctx, gameId, p)
        await api.post('/games/:game/character-vote', { params: { game: gameId }, body: { player_id: p.id, character_id: ch.id, accepted: true }, expect: 200 })
    }
    const skip = await api.post('/games/:game/skip-turn', { params: { game: gameId }, body: { player_id: host.id } })
    ctx.observe('H2', `passer un tour pendant le vote → ${skip.status} « ${skip.data?.message} » (aucun tour n'existe encore)`)
    await sleep(31_000) // au-delà du délai de 30 s après lequel le front propose l'exclusion
    const m = marks(present)
    const excl = await api.post('/games/:game/players/:player/exclude', { params: { game: gameId, player: c.id }, body: { player_id: host.id } })
    const begun = await everyone([host], `game.${gameId}`, 'round.started', { since: m }).then(() => true, () => false)
    const st = await state(ctx, gameId)
    ctx.check(excl.status === 200 && st.players.find((p) => p.id === c.id)?.is_excluded && (st.characters_confirmed || st.status === 'finished') && (begun || st.status === 'finished'),
        'H2/QA-02 vote bloqué par un absent : l\'hôte l\'exclut après 30 s, le vote se conclut et la partie commence',
        { exclude: [excl.status, excl.data?.message], vote_clos: st.characters_confirmed, statut: st.status, round: begun })
    await adminEnd(ctx, gameId)
    closeAll(s)
}

// ─── H3 / C7 / D9 / E6 — actions acceptées après la fin de partie ────────────

export async function postEnd(ctx) {
    const { api } = ctx

    // Cas A : accusation en attente, fin par l'administrateur, puis l'accusé confirme
    {
        const s = await readyGame(ctx, 4, 'h3a')
        const r = round(s)
        const cur = current(s)
        const target = s.bots.find((b) => b.id !== cur.id)
        const acc = await api.post('/games/:game/rounds/:round/accusation', {
            params: routes(s, r.id), body: { player_id: cur.id, target_player_id: target.id, character_name: s.oracle.get(target.id).character }, expect: 200,
        })
        let m = marks(s.bots)
        await adminEnd(ctx, s.gameId)
        await everyone(s.bots, s.gameCh, 'game.ended', { since: m })
        m = marks(s.bots)
        const late = await api.post(`${ACT}/confirm`, { params: routes(s, r.id, acc.data.action.id), body: { player_id: target.id, confirmed: true } })
        await sleep(600)
        const again = s.bots[0].rt.received('game.ended', { since: m.get(s.bots[0]), channel: s.gameCh })
        const recap = (await api.get('/games/:game/recap', { params: { game: s.gameId }, expect: 200 })).data
        ctx.check(late.status === 409, 'H3/E6 confirmer une accusation après la fin (arrêt admin) → refusé', { status: late.status, message: late.data?.message })
        ctx.check(again.length === 0, 'H3 aucun second « game.ended » après la fin', { recus: again.length, winners: again.map((e) => e.data.winners) })
        ctx.check(recap.stats.length === 4, 'H3 récap : une seule ligne de score par joueur', { lignes: recap.stats.length })
        ctx.check(recap.ended_by_admin === true, 'H3 la partie reste « arrêtée par un administrateur »', { ended_by_admin: recap.ended_by_admin, winners: recap.winners })
        closeAll(s)
    }

    // Cas B : question en attente, fin par l'administrateur, puis la cible répond
    {
        const s = await readyGame(ctx, 3, 'h3b')
        const r = round(s)
        const cur = current(s)
        const target = s.bots.find((b) => b.id !== cur.id)
        const q = await api.post('/games/:game/rounds/:round/question', {
            params: routes(s, r.id), body: { player_id: cur.id, target_player_id: target.id, question: 'Est-ce un humain ?' }, expect: 200,
        })
        await adminEnd(ctx, s.gameId)
        await sleep(300)
        const m = marks(s.bots)
        const late = await api.post(`${ACT}/answer`, { params: routes(s, r.id, q.data.action.id), body: { player_id: target.id, answer: 'yes' } })
        await sleep(400)
        const ev = s.bots[0].rt.received('answer.given', { since: m.get(s.bots[0]) })
        ctx.check(late.status === 409, 'C7 répondre à une question après la fin de partie → refusé', { status: late.status, events: ev.length })
        closeAll(s)
    }

    // Cas C (D9) : l'exclusion termine la partie sans annuler une accusation entre
    // les deux derniers joueurs (l'hôte accuse son propre binôme), qui la confirme ensuite.
    {
        const s = await readyGame(ctx, 4, 'h3c')
        const H = s.host
        const cur = current(s)
        if (cur.id !== H.id) {
            ctx.observe('H3', `cas C non joué : le premier joueur n'est pas l'hôte (${cur.id} ≠ ${H.id})`)
        } else {
            const P = s.byId.get(s.oracle.get(H.id).partnerId)
            const [Z] = s.bots.filter((b) => b.id !== H.id && b.id !== P.id)
            const r = round(s)
            const acc = await api.post('/games/:game/rounds/:round/accusation', {
                params: routes(s, r.id), body: { player_id: H.id, target_player_id: P.id, character_name: s.oracle.get(P.id).character }, expect: 200,
            })
            Z.disconnect()
            await sleep(31_000) // 30 s d'absence exigées par le serveur (O7)
            let m = marks([H, P])
            const ex = await api.post('/games/:game/players/:player/exclude', { params: { game: s.gameId, player: Z.id }, body: { player_id: H.id } })
            const end1 = await everyone([H], s.gameCh, 'game.ended', { since: m }).catch(() => null)
            ctx.observe('D9', `exclusion → ${ex.status} « ${ex.data?.message} » ; fin : gagnants ${JSON.stringify(end1?.[0]?.data?.winners?.map((w) => w.pseudo))}`)
            m = marks([H, P])
            const late = await api.post(`${ACT}/confirm`, { params: routes(s, r.id, acc.data.action.id), body: { player_id: P.id, confirmed: true } })
            await sleep(600)
            const again = H.rt.received('game.ended', { since: m.get(H), channel: s.gameCh })
            const recap = (await api.get('/games/:game/recap', { params: { game: s.gameId }, expect: 200 })).data
            ctx.check(late.status === 409, 'D9/H3 l\'accusation restée en attente est refusée après la fin (exclusion)', { status: late.status, message: late.data?.message })
            ctx.check(again.length === 0, 'D9/H3 aucun second « game.ended » (résultat déjà annoncé)', { second: again.map((e) => e.data.winners.map((w) => w.pseudo)) })
            ctx.check(recap.stats.length === 4, 'D9/H3 récap : 4 lignes de score (pas de doublon)', { lignes: recap.stats.length, gagnants: recap.winners })
            await api.patch('/admin/players/:player/validation', { params: { player: H.id }, body: { validated: true }, admin: true, expect: 200 })
            const board = (await api.get('/history/leaderboard', { headers: { 'X-Profile-Token': api.tokens.get(H.id) }, expect: 200 })).data
            const rows = (board.leaderboard ?? board.players ?? board).filter?.((row) => [H.pseudo, P.pseudo].includes(row.pseudo)) ?? []
            ctx.check(rows.length === 2 && rows.every((row) => row.games_played === 1), 'D9/H3 classement : 1 partie jouée chacun (pas de double comptage)',
                rows.map((row) => ({ pseudo: row.pseudo, parties: row.games_played, score: row.total_score, victoires: row.wins })))

            // Autres actions sur une partie terminée
            await ctx.refused(409, 'POST', '/games/:game/rounds/:round/question', { params: routes(s, r.id), body: { player_id: H.id, target_player_id: P.id, question: 'Encore une question ?' } }, 'C7 poser une question après la fin')
            await ctx.refused(409, 'POST', '/games/:game/skip-turn', { params: { game: s.gameId }, body: { player_id: H.id } }, 'C7 passer un tour après la fin')
            const chH = await myCharacter(ctx, s.gameId, H)
            await ctx.refused(409, 'POST', '/games/:game/character-vote', { params: { game: s.gameId }, body: { player_id: H.id, character_id: chH.id, accepted: true } }, 'C7 voter pour son personnage après la fin')
        }
        closeAll(s)
    }
}

// ─── H9 / D8 / C10 / QA-08 — joueur qui bloque ───────────────────────────────
// Règles (lot 5) : hôte absent depuis 30 s → le premier joueur connecté (ordre
// de passage) décide à sa place ; joueur connecté inactif depuis 3 min →
// excluable ; un joueur peut quitter la partie lui-même. Les attentes longues
// tournent en parallèle.

export async function blockers(ctx) {
    const { api } = ctx
    const exclude = (s, target, by) => api.post('/games/:game/players/:player/exclude', { params: { game: s.gameId, player: target.id }, body: { player_id: by.id } })

    // H9 / D8 : l'hôte se déconnecte pendant la partie
    const hostAway = async () => {
        const s = await readyGame(ctx, 4, 'h9')
        const cur = current(s)
        const [delegate, other] = s.bots.filter((b) => b.id !== s.host.id).sort((x, y) => x.id - y.id)
        s.host.disconnect()
        await sleep(500)
        const early = await exclude(s, s.host, delegate)
        ctx.check(early.status === 409, 'H9 hôte parti depuis moins de 30 s : personne ne décide encore à sa place', { status: early.status, message: early.data?.message })
        await sleep(31_000)
        const notDelegate = await exclude(s, s.host, other)
        let skip = null
        if (cur.id === s.host.id) {
            skip = await api.post('/games/:game/skip-turn', { params: { game: s.gameId }, body: { player_id: delegate.id, expected_reason: 'turn', expected_player_id: s.host.id, expected_action_id: null } })
        }
        const excl = await exclude(s, s.host, delegate)
        ctx.observe('H9', `tour de ${cur.id === s.host.id ? 'l\'hôte' : 'un invité'} ; délégué = plus petit id connecté (${delegate.id})`)
        ctx.check(notDelegate.status === 409 && (skip === null || skip.status === 200) && excl.status === 200,
            'H9/D8/QA-04 hôte hors ligne depuis 30 s : le premier joueur connecté (ordre de passage) débloque la partie à sa place',
            { autre: [notDelegate.status, notDelegate.data?.message], skip: skip && [skip.status, skip.data?.message], exclude: [excl.status, excl.data?.message] })
        await adminEnd(ctx, s.gameId)
        closeAll(s)
    }

    // C10 : cible en ligne qui ne répond jamais
    const idle = async () => {
        const s = await readyGame(ctx, 4, 'c10')
        const r = round(s)
        const cur = current(s)
        const target = s.bots.find((b) => b.id !== cur.id && b.id !== s.host.id)
        await api.post('/games/:game/rounds/:round/question', { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: target.id, question: 'Porte-t-il un chapeau ?' }, expect: 200 })
        await sleep(300)
        const skip = await api.post('/games/:game/skip-turn', { params: { game: s.gameId }, body: { player_id: s.host.id } })
        const early = await exclude(s, target, s.host)
        ctx.check(skip.status === 409 && /3 minutes/.test(skip.data?.message ?? '') && early.status === 409 && /dans \d+ min/.test(early.data?.message ?? ''),
            'C10 cible connectée qui vient d\'être interrogée : pas encore excluable, le message donne le délai restant',
            { skip: [skip.status, skip.data?.message], exclude: [early.status, early.data?.message] })
        await sleep(181_000)
        const excl = await exclude(s, target, s.host)
        ctx.check(excl.status === 200, 'C10/QA-10 cible connectée mais inactive depuis 3 min : l\'hôte peut l\'exclure', { exclude: [excl.status, excl.data?.message] })
        await adminEnd(ctx, s.gameId)
        closeAll(s)
    }

    // QA-08 : un joueur quitte la partie de lui-même (« Abandonner »)
    const leaves = async () => {
        const s = await readyGame(ctx, 5, 'q8')
        const leaver = s.guests[1]
        const m = marks([s.host])
        const out = await exclude(s, leaver, leaver)
        const [ev] = await everyone([s.host], s.gameCh, 'player.excluded', { since: m }).catch(() => [null])
        const st = await state(ctx, s.gameId)
        ctx.check(out.status === 200 && ev?.data?.excluded_by?.id === leaver.id && st.players.find((p) => p.id === leaver.id)?.is_excluded,
            'QA-08 un joueur quitte la partie lui-même : exclu (binôme éliminé), sans attendre l\'hôte', { status: out.status, message: out.data?.message, excluded_by: ev?.data?.excluded_by })
        await adminEnd(ctx, s.gameId)
        closeAll(s)
    }

    await Promise.all([hostAway(), idle(), leaves()])
}

// ─── C — courses en partie ───────────────────────────────────────────────────

export async function gameplay(ctx) {
    const { api } = ctx
    const s = await readyGame(ctx, 4, 'c2')
    let r = round(s)
    let cur = current(s)
    const [t1, t2] = s.bots.filter((b) => b.id !== cur.id)

    // C2 — double question (double-clic)
    let m = marks(s.bots)
    const qs = await parallel([0, 1].map(() => () => api.post('/games/:game/rounds/:round/question', { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: t1.id, question: 'Est-il grand ?' } })))
    await sleep(400)
    const played = s.bots.map((b) => b.rt.received('action.played', { since: m.get(b), channel: s.gameCh }).length)
    ctx.check(tally(qs)[200] === 1 && tally(qs)[409] === 1 && played.every((n) => n === 1), 'C2 double question simultanée : une seule action, un seul event par joueur', { tally: tally(qs), played })
    const qId = qs.find((x) => x.status === 200).data.action.id

    // C3 — hors tour, cible soi-même, cible inexistante, round d'une autre partie
    await ctx.refused(409, 'POST', '/games/:game/rounds/:round/question', { params: routes(s, r.id), body: { player_id: t2.id, target_player_id: t1.id, question: 'Hors de mon tour ?' } }, 'C3 question hors de son tour')
    await ctx.refused(404, 'POST', '/games/:game/rounds/:round/question', { params: { game: s.gameId, round: 999999999 }, body: { player_id: cur.id, target_player_id: t1.id, question: 'Round inconnu ?' } }, 'C3 round inexistant')

    // C4 — réponse par un autre que la cible, puis double réponse simultanée
    await ctx.refused(409, 'POST', `${ACT}/answer`, { params: routes(s, r.id, qId), body: { player_id: t2.id, answer: 'yes' } }, 'C4 réponse par un joueur non ciblé')
    m = marks(s.bots)
    const answers = await parallel([0, 1].map((i) => () => api.post(`${ACT}/answer`, { params: routes(s, r.id, qId), body: { player_id: t1.id, answer: i ? 'no' : 'yes' } })))
    await sleep(400)
    const turns = s.bots.map((b) => b.rt.received('round.started', { since: m.get(b), channel: s.gameCh }).length)
    ctx.check(tally(answers)[200] === 1 && tally(answers)[409] === 1 && turns.every((n) => n === 1), 'C4 double réponse simultanée : une seule réponse, le tour avance une fois', { tally: tally(answers), turns })

    // Accusation : confirmation de l'accusé (hors ligne côté WebSocket) et passage de tour de l'hôte en même temps
    s.state = await state(ctx, s.gameId)
    r = round(s)
    cur = current(s)
    if (cur.id !== s.host.id) {
        // Cas sensible : l'accusé joue juste après (sinon un des deux est refusé de toute façon)
        const nextId = s.bots.map((b) => b.id).sort((x, y) => x - y).find((id) => id > cur.id)
        const accused = s.bots.find((b) => b.id === nextId && b.id !== s.host.id) ?? s.bots.find((b) => b.id !== cur.id && b.id !== s.host.id)
        const acc = await api.post('/games/:game/rounds/:round/accusation', { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: accused.id, character_name: 'Personne inconnue' }, expect: 200 })
        accused.disconnect()
        await sleep(31_000) // le passage n'est permis qu'après 30 s d'absence (O7)
        m = marks([s.host])
        // Le front de l'hôte envoie le blocage qu'il affiche (RoundPage.skipBlockedTurn)
        const seen = { expected_reason: 'accusation', expected_player_id: accused.id, expected_action_id: acc.data.action.id }
        const race = await parallel([
            () => api.post(`${ACT}/confirm`, { params: routes(s, r.id, acc.data.action.id), body: { player_id: accused.id, confirmed: false } }),
            () => api.post('/games/:game/skip-turn', { params: { game: s.gameId }, body: { player_id: s.host.id, ...seen } }),
        ])
        await sleep(500)
        const next = s.host.rt.received('round.started', { since: m.get(s.host), channel: s.gameCh }).length
        ctx.check(race.filter((x) => x.status === 200).length === 1 && next === 1, 'C4 confirmation et passage de tour simultanés : un seul l\'emporte, le tour avance une fois',
            { statuts: race.map((x) => x.status), next })
    } else {
        ctx.observe('C4', 'course confirmation / passage non jouée (tour de l\'hôte)')
    }
    await adminEnd(ctx, s.gameId)
    closeAll(s)
}

// ─── C5 / X6 — redémarrage du serveur pendant un tirage de carte ─────────────

export async function restartDuringDraw(ctx) {
    const { api } = ctx
    const s = await readyGame(ctx, 3, 'c5')
    const r = round(s)
    const cur = current(s)
    const target = s.bots.find((b) => b.id !== cur.id)
    const q = await api.post('/games/:game/rounds/:round/question', { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: target.id, question: 'Sait-il voler ?' }, expect: 200 })
    await api.post(`${ACT}/answer`, { params: routes(s, r.id, q.data.action.id), body: { player_id: target.id, answer: 'dont_know' }, expect: 200 })
    await ctx.refused(409, 'POST', `${ACT}/draw`, { params: routes(s, r.id, q.data.action.id), body: { player_id: target.id, card: 0 } }, 'C5 la cible tente de tirer la carte')
    await ctx.refused(409, 'POST', `${ACT}/draw/decision`, { params: routes(s, r.id, q.data.action.id), body: { player_id: cur.id, share: true } }, 'C5 décider avant d\'avoir tiré')
    closeAll(s)
    const t0 = Date.now()
    execSync('docker restart binome_rust_test', { stdio: 'ignore' })
    for (let i = 0; i < 60; i++) {
        try { if ((await fetch(`${ctx.target.baseUrl}/up`)).ok) break } catch { /* redémarrage */ }
        await sleep(500)
    }
    ctx.observe('C5', `serveur de test redémarré en ${((Date.now() - t0) / 1000).toFixed(1)} s, tirage ouvert`)
    await sleep(Math.max(0, 36_000 - (Date.now() - t0)))
    const st = await state(ctx, s.gameId)
    const a = st.actions.find((x) => x.action_id === q.data.action.id)
    // L'API publique ne dit pas l'issue du tirage (montré / gardé / expiré → « done »)
    ctx.check(a?.card_draw?.status === 'done' && st.current_round.current_player_id !== cur.id,
        'C5/X6 tirage ouvert pendant un redémarrage : clos à l\'échéance, le tour avance', { card_draw: a?.card_draw, asker: cur.id, current: st.current_round })
    await adminEnd(ctx, s.gameId)
}

// ─── Temps réel ──────────────────────────────────────────────────────────────

export async function realtime(ctx) {
    const { api } = ctx

    // R2 / H5 — ordre des events sous votes simultanés (12 joueurs, 3 parties)
    let violations = 0
    let observed = 0
    const samples = []
    for (let k = 0; k < 3; k++) {
        const s = await setupRoom(ctx, 12, `r2${k}x`)
        await startGame(ctx, s)
        const chars = await Promise.all(s.bots.map((b) => myCharacter(ctx, s.gameId, b)))
        const m = marks(s.bots)
        await Promise.all(s.bots.map((b, i) => api.post('/games/:game/character-vote', { params: { game: s.gameId }, body: { player_id: b.id, character_id: chars[i].id, accepted: true }, expect: 200 })))
        await everyone(s.bots, s.gameCh, 'round.started', { since: m })
        await sleep(500)
        for (const b of s.bots) {
            const seq = b.rt.log.slice(m.get(b)).filter((e) => e.channel === s.gameCh && ['character.vote.cast', 'round.started'].includes(e.event))
            const counts = seq.map((e) => (e.event === 'round.started' ? 'R' : e.data.accepted_player_ids.length))
            observed++
            const nums = counts.filter((c) => c !== 'R')
            const rIdx = counts.indexOf('R')
            const bad = nums.some((n, i) => i > 0 && n < nums[i - 1]) || counts.slice(rIdx + 1).some((c) => c !== 'R' && c < 12)
            const dupR = counts.filter((c) => c === 'R').length !== 1
            if (bad || dupR) {
                violations++
                if (samples.length < 3) samples.push(counts.join(','))
            }
        }
        await adminEnd(ctx, s.gameId)
        closeAll(s)
    }
    ctx.check(violations === 0, `R2/H5 ordre des events (12 votes simultanés × 3 parties) : séquences monotones, round.started unique`, { violations, sur: observed, exemples: samples })

    // R1 — double abonnement sur la même connexion : pas d'event en double
    const s = await readyGame(ctx, 3, 'r1')
    await s.host.rt.subscribe(s.gameCh)
    const reactions = (await api.get('/reactions', { headers: { 'X-Profile-Token': api.tokens.get(s.host.id) }, expect: 200 })).data.reactions
    const emoji = reactions.find((x) => x.is_public !== false) ?? reactions[0]
    let m = marks(s.bots)
    await api.post('/games/:game/reactions', { params: { game: s.gameId }, body: { player_id: s.guests[0].id, reaction_id: emoji.id }, expect: 200 })
    await sleep(400)
    const got = s.host.rt.received('reaction.sent', { since: m.get(s.host), channel: s.gameCh }).length
    ctx.check(got === 1, 'R1 abonnement répété au même canal : chaque event reçu une seule fois', { recus: got })

    // X1 — rafale de réactions : limite de débit
    const burst = await parallel(Array.from({ length: 35 }, () => () => api.post('/games/:game/reactions', { params: { game: s.gameId }, body: { player_id: s.guests[1].id, reaction_id: emoji.id } })))
    ctx.check((tally(burst)[429] ?? 0) > 0 && !tally(burst)[500], 'X1 rafale de 35 réactions : limite 429, aucune erreur 500', tally(burst))

    // R5 / H10 — jeton révoqué (mot de passe posé) pendant une connexion ouverte
    const g = s.guests[0]
    const oldToken = api.tokens.get(g.id)
    const set = await api.put('/profile/password', { body: { password: 'qa-secret-1' }, headers: { 'X-Profile-Token': oldToken } })
    ctx.observe('R5', `pose d'un mot de passe → ${set.status}`)
    await ctx.refused(401, 'GET', '/games/:game/me', { params: { game: s.gameId }, query: { player_id: g.id }, headers: { 'X-Profile-Token': oldToken } }, 'R5 ancien jeton refusé en HTTP')
    m = marks([g])
    const cur = current(s)
    const target = s.bots.find((b) => b.id !== cur.id)
    await api.post('/games/:game/rounds/:round/question', { params: routes(s, round(s).id), body: { player_id: cur.id, target_player_id: target.id, question: 'Encore abonné ?' }, expect: 200 })
    await sleep(400)
    const leaked = g.rt.received('action.played', { since: m.get(g) }).length
    ctx.check(leaked === 0, 'R5/H10 connexion temps réel ouverte avec un jeton révoqué : plus d\'events', { events_recus: leaked })
    ctx.check(g.rt.closed && g.rt.closeCode === 4001, 'R5/RP-4 connexion au jeton révoqué fermée par le serveur (4001) : canal privé compris', { fermee: g.rt.closed, code: g.rt.closeCode })
    const stale = await ctx.connect('jeton-revoque', null, oldToken)
    const res = await stale.subscribe(`player.${g.id}`).then(() => 'accepté', (e) => `refusé ${e.status}`)
    ctx.check(res.startsWith('refusé'), 'R5 nouvelle connexion avec l\'ancien jeton : canal privé refusé', res)
    stale.close()
    await adminEnd(ctx, s.gameId)
    closeAll(s)

    // R4 — départ du salon sans désabonnement côté client
    const lob = await setupRoom(ctx, 3, 'r4')
    const leaver = lob.guests[0]
    await api.delete('/rooms/:room/leave', { params: { room: lob.room.id }, body: { player_id: leaver.id }, expect: 200 })
    m = marks([leaver])
    const j = await api.post('/rooms/join', { body: { pseudo: ctx.pseudo('r4new'), code: lob.room.code }, expect: 200 })
    ctx.created.players.add(j.data.player.id)
    await sleep(400)
    const after = leaver.rt.received('player.joined', { since: m.get(leaver) }).length
    ctx.check(after === 0, 'R4 un joueur parti du salon ne reçoit plus ses events (désabonnement côté serveur)', { recus: after })
    closeAll(lob)
}

// ─── Sécurité, fuites et entrées invalides ──────────────────────────────────

export async function security(ctx) {
    const { api } = ctx
    const s = await readyGame(ctx, 4, 'sec')
    const [host, a, b] = s.bots
    const meRoute = '/games/:game/me'
    await ctx.refused(403, 'GET', meRoute, { params: { game: s.gameId }, query: { player_id: b.id }, headers: { 'X-Profile-Token': api.tokens.get(a.id) } }, 'B7/S1 /me d\'un autre joueur avec son propre jeton')
    await ctx.refused(401, 'GET', meRoute, { params: { game: s.gameId }, query: { player_id: b.id }, auth: false }, 'B7/S1 /me sans jeton')
    await ctx.refused(401, 'GET', meRoute, { params: { game: s.gameId }, query: { player_id: b.id }, headers: { 'X-Profile-Token': `${b.id}.${'0'.repeat(64)}` } }, 'B7/S1 /me avec un jeton falsifié')
    await ctx.refused(403, 'GET', '/games/:game/reveal', { params: { game: s.gameId }, query: { player_id: a.id } }, 'B7 vue omnisciente par un joueur non éliminé')
    await ctx.refused(409, 'GET', '/games/:game/recap', { params: { game: s.gameId } }, 'B7 récap d\'une partie en cours')
    await api.patch('/admin/players/:player/validation', { params: { player: a.id }, body: { validated: true }, admin: true, expect: 200 })
    await ctx.refused(404, 'GET', '/history/games/:game', { params: { game: s.gameId }, headers: { 'X-Profile-Token': api.tokens.get(a.id) } }, 'B7 historique d\'une partie en cours')

    // Aucun nom de personnage dans l'état public ni dans les events reçus pendant la partie
    const names = [...s.oracle.values()].map((o) => o.character).filter(Boolean)
    const pub = JSON.stringify(await state(ctx, s.gameId))
    const events = JSON.stringify(s.bots.flatMap((x) => x.rt.log.filter((e) => e.channel === s.gameCh)))
    ctx.check(names.every((n) => !pub.includes(n)) && names.every((n) => !events.includes(n)), 'B7 aucun personnage dans GET /games ni dans les events de la partie', names.filter((n) => pub.includes(n) || events.includes(n)))

    // Canaux temps réel
    const anon = await ctx.connect('anonyme', null, null)
    for (const ch of [`room.${s.room.id}`, s.gameCh, `player.${a.id}`]) {
        const res = await anon.subscribe(ch).then(() => 'accepté', (e) => e.status)
        ctx.check(res === 403, `R5 anonyme : abonnement à ${ch.split('.')[0]} refusé`, res)
    }
    anon.close()
    const outsider = await api.post('/profile/login', { body: { pseudo: ctx.pseudo('secOut') }, expect: 200 })
    ctx.created.players.add(outsider.data.player.id)
    const out = await ctx.connect('etranger', null, outsider.data.token)
    for (const ch of [`room.${s.room.id}`, s.gameCh, `player.${a.id}`]) {
        const res = await out.subscribe(ch).then(() => 'accepté', (e) => e.status)
        ctx.check(res === 403, `R5 joueur étranger : abonnement à ${ch.split('.')[0]} refusé`, res)
    }
    out.close()

    // S2 — actions d'hôte par un invité
    await ctx.refused(403, 'PATCH', '/rooms/:room/settings', { params: { room: s.room.id }, body: { player_id: a.id, game_mode: 'random' } }, 'S2 réglages par un invité')
    await ctx.refused(403, 'PATCH', '/rooms/:room/lock', { params: { room: s.room.id }, body: { player_id: a.id, is_locked: true } }, 'S2 verrou par un invité')
    await ctx.refused(403, 'POST', '/rooms/:room/players/:player/kick', { params: { room: s.room.id, player: b.id }, body: { player_id: a.id } }, 'S2 exclusion du salon par un invité')
    const skip = await api.post('/games/:game/skip-turn', { params: { game: s.gameId }, body: { player_id: a.id } })
    ctx.observe('S2', `passer le tour par un invité → ${skip.status} « ${skip.data?.message} » (les autres refus d'hôte sont en 403)`)
    // Agir au nom d'un autre joueur
    await ctx.refused(403, 'PATCH', '/rooms/:room/ready', { params: { room: s.room.id }, body: { player_id: b.id }, headers: { 'X-Profile-Token': api.tokens.get(a.id) } }, 'S1 « prêt » au nom d\'un autre')
    await ctx.refused(403, 'POST', '/games/:game/skip-turn', { params: { game: s.gameId }, body: { player_id: host.id }, headers: { 'X-Profile-Token': api.tokens.get(a.id) } }, 'S1 passer le tour au nom de l\'hôte')

    // S3 / X3 — entrées invalides ou piégées
    const r = round(s)
    const cur = current(s)
    const tgt = s.bots.find((x) => x.id !== cur.id)
    const qRoute = '/games/:game/rounds/:round/question'
    await ctx.refused(422, 'POST', qRoute, { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: tgt.id, question: 'x'.repeat(501) } }, 'X3 question de 501 caractères')
    await ctx.refused(422, 'POST', qRoute, { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: tgt.id, question: '    ' } }, 'X3 question vide (espaces)')
    await ctx.refused(422, 'POST', qRoute, { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: 9e15, question: 'Cible inconnue ?' } }, 'X3 cible inexistante')
    await ctx.refused(422, 'POST', qRoute, { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: 'abc', question: 'Cible texte ?' } }, 'X3 cible non numérique')
    await ctx.refused(404, 'GET', '/games/:game', { params: { game: '99999999999999999999999' } }, 'X3 identifiant de partie hors limites')
    const raw = await fetch(`${ctx.target.baseUrl}/api/games/${s.gameId}/rounds/${r.id}/question`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Profile-Token': api.tokens.get(cur.id) }, body: '{"player_id": ',
    })
    ctx.check(raw.status >= 400 && raw.status < 500, 'X3 JSON corrompu : erreur client, pas 500', raw.status)
    const big = await fetch(`${ctx.target.baseUrl}/api/games/${s.gameId}/rounds/${r.id}/question`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Profile-Token': api.tokens.get(cur.id) },
        body: JSON.stringify({ player_id: cur.id, target_player_id: tgt.id, question: 'y'.repeat(3_000_000) }),
    })
    ctx.check(big.status >= 400 && big.status < 500, 'X3 corps de 3 Mo : refusé proprement', big.status)
    const xss = '<img src=x onerror=alert(1)> ?'
    const q = await api.post(qRoute, { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: tgt.id, question: xss }, expect: 200 })
    ctx.check(q.data.action.content === xss, 'S3 question HTML stockée telle quelle (l\'échappement est au rendu, vérifié dans le navigateur)')
    s.xss = { gameId: s.gameId, actionId: q.data.action.id, text: xss }

    for (const [pseudo, label] of [['  ', 'pseudo blanc'], ['a', 'pseudo d\'un caractère'], ['x'.repeat(21), 'pseudo de 21 caractères']]) {
        await ctx.refused(422, 'POST', '/rooms', { body: { pseudo } }, `X3 ${label}`)
    }
    const twin = ctx.pseudo('Twin')
    const t1 = await api.post('/profile/login', { body: { pseudo: twin }, expect: 200 })
    ctx.created.players.add(t1.data.player.id)
    const zw = `${twin.slice(0, 4)}​${twin.slice(4)}`.slice(0, 20)
    const t2 = await api.post('/profile/login', { body: { pseudo: zw } })
    if (t2.status === 200) ctx.created.players.add(t2.data.player.id)
    ctx.check(t2.status !== 200 || t2.data.player.id === t1.data.player.id, 'S3 pseudo avec caractère invisible : même joueur (pas d\'usurpation visuelle)', { status: t2.status, id1: t1.data.player.id, id2: t2.data?.player?.id })
    const html = await api.post('/profile/login', { body: { pseudo: '<b>qa</b>' } })
    if (html.status === 200) ctx.created.players.add(html.data.player.id)
    ctx.observe('S3', `pseudo HTML « <b>qa</b> » → ${html.status}`)
    await adminEnd(ctx, s.gameId)
    closeAll(s)
}

// ─── B1 / B2 — attribution des personnages ───────────────────────────────────

export async function attribution(ctx) {
    const { api } = ctx
    const chars = (await api.get('/characters', { admin: true, expect: 200 })).data
    const list = chars.characters ?? chars.data ?? chars
    const level = new Map(list.map((c) => [c.id, c.level_affectation]))
    const problems = []
    let games = 0
    for (const n of [3, 4, 7, 12, 5, 8]) {
        const s = await setupRoom(ctx, n, `b1n${n}x`)
        await startGame(ctx, s, { subscribeGame: false })
        const detail = (await api.get('/admin/games/:game', { params: { game: s.gameId }, admin: true, expect: 200 })).data
        games++
        const ids = detail.binomes.flatMap((b) => b.players.map((p) => p.character?.id))
        if (new Set(ids).size !== n) problems.push(`${n} joueurs : personnage en double`)
        const universes = detail.binomes.map((b) => b.universe)
        if (new Set(universes).size !== universes.length) problems.push(`${n} joueurs : univers partagé entre binômes`)
        for (const b of detail.binomes) {
            if (b.players.some((p) => p.character?.universe !== b.universe)) problems.push(`${n} joueurs : personnage hors de l'univers du binôme`)
            const lv = new Set(b.players.map((p) => level.get(p.character?.id)))
            if (lv.size !== 1) problems.push(`${n} joueurs : niveaux différents dans un binôme (${[...lv]})`)
        }
        const orphans = detail.binomes.filter((b) => b.is_orphan)
        if (orphans.length !== n % 2 || orphans.some((b) => b.players.length !== 1)) problems.push(`${n} joueurs : orphelin incorrect`)
        if (detail.binomes.reduce((t, b) => t + b.players.length, 0) !== n) problems.push(`${n} joueurs : joueur sans place`)
        await api.post('/admin/games/:game/end', { params: { game: s.gameId }, admin: true })
        closeAll(s)
    }
    ctx.check(problems.length === 0, `B1 attribution correcte sur ${games} parties (3 à 12 joueurs) : sans doublon, univers distincts, même niveau, orphelin si impair`, problems)

    // B2 — mode cosmos avec trop peu d'univers jouables
    const cosmos = (await api.get('/cosmos', { expect: 200 })).data.cosmos.filter((c) => c.is_enabled !== false)
    const small = cosmos.filter((c) => c.playable_universe_count > 0).sort((a, b) => a.playable_universe_count - b.playable_universe_count)[0]
    if (small && small.playable_universe_count < 6) {
        const n = Math.min(12, small.playable_universe_count * 2 + 1)
        const s = await setupRoom(ctx, n, `b2x`)
        const set = await api.patch('/rooms/:room/settings', { params: { room: s.room.id }, body: { player_id: s.host.id, game_mode: 'cosmos', cosmos_id: small.id } })
        for (const b of s.bots) await api.patch('/rooms/:room/ready', { params: { room: s.room.id }, body: { player_id: b.id }, expect: 200 })
        const start = await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id } })
        if (start.status === 201) ctx.created.games.add(start.data.game_id)
        ctx.check(start.status === 422 && /univers/.test(start.data?.message ?? ''), `B2 cosmos « ${small.name} » (${small.playable_universe_count} univers) pour ${n} joueurs : lancement refusé avec un message clair`,
            { reglage: set.status, start: start.status, message: start.data?.message })
        closeAll(s)
    } else {
        ctx.observe('B2', 'aucun cosmos assez petit dans la base de test : non joué')
    }
}

// ─── D7 — changer de pseudo dans un salon ────────────────────────────────────

export async function misc(ctx) {
    const { api } = ctx
    const s = await setupRoom(ctx, 1, 'd7', { subscribe: false })
    await ctx.refused(409, 'PATCH', '/profile', { body: { pseudo: ctx.pseudo('d7new') }, headers: { 'X-Profile-Token': api.tokens.get(s.host.id) } }, 'D7 changer de pseudo en étant dans un salon')
    const other = await api.post('/profile/login', { body: { pseudo: ctx.pseudo('d7b') }, expect: 200 })
    ctx.created.players.add(other.data.player.id)
    const upper = await api.post('/profile/login', { body: { pseudo: ctx.pseudo('D7B').toUpperCase() } })
    ctx.check(upper.status === 200 && upper.data.player.id === other.data.player.id, 'D7 même pseudo à la casse près : même joueur', { status: upper.status, ids: [other.data.player.id, upper.data?.player?.id] })
}

// ─── Scénarios restés « non testé » après le lot 5 ───────────────────────────
// E6 arrêt admin pendant le vote ou un tirage, E2 fin simultanée (accusation
// confirmée + départ volontaire), D5 absent que la partie n'attend pas, E3 ex
// æquo au classement. B2 / B3 (catalogue) sont dans `catalog` : ils touchent
// aux réglages admin et les rétablissent.

export async function gaps(ctx) {
    const { api } = ctx
    const voteAs = (gameId, b, characterId, accepted = true) =>
        api.post('/games/:game/character-vote', { params: { game: gameId }, body: { player_id: b.id, character_id: characterId, accepted } })
    const exclude = (s, target, by) => api.post('/games/:game/players/:player/exclude', { params: { game: s.gameId, player: target.id }, body: { player_id: by.id } })
    const nextAfter = (s, id) => {
        const ids = s.bots.map((b) => b.id).sort((x, y) => x - y)
        return ids.find((x) => x > id) ?? ids[0]
    }

    // E6 : arrêt admin pendant le vote des personnages
    const e6vote = async () => {
        const s = await setupRoom(ctx, 3, 'e6v')
        await startGame(ctx, s)
        const chars = new Map()
        for (const b of s.bots) chars.set(b.id, (await myCharacter(ctx, s.gameId, b)).id)
        const [a, b, c] = s.bots
        const first = await voteAs(s.gameId, a, chars.get(a.id))
        const m = marks(s.bots)
        const end = await adminEnd(ctx, s.gameId)
        const late = await voteAs(s.gameId, b, chars.get(b.id))
        const late2 = await voteAs(s.gameId, c, chars.get(c.id), false)
        await sleep(600)
        const seen = (ev) => a.rt.received(ev, { since: m.get(a), channel: s.gameCh }).length
        const recap = await api.get('/games/:game/recap', { params: { game: s.gameId } })
        ctx.check(first.status === 200 && end.status === 200 && late.status === 409 && late2.status === 409
            && seen('game.ended') === 1 && seen('round.started') === 0 && seen('characters.redrawn') === 0
            && recap.status === 200 && recap.data.ended_by_admin === true && recap.data.stats.length === 3,
        'E6 arrêt admin pendant le vote : votes suivants refusés, ni tour ni nouveau tirage, une seule fin, récap « arrêtée » à 3 lignes',
        { vote1: first.status, fin: end.status, votes_apres: [late.status, late.data?.message, late2.status], fins: seen('game.ended'), rounds: seen('round.started'), tirages: seen('characters.redrawn'), recap: [recap.status, recap.data?.ended_by_admin, recap.data?.stats?.length] })
        closeAll(s)
    }

    // E6 : arrêt admin pendant un tirage de carte (« Je ne sais pas »)
    const e6draw = async () => {
        const s = await readyGame(ctx, 3, 'e6d')
        const r = round(s)
        const cur = current(s)
        const target = s.bots.find((b) => b.id !== cur.id)
        const q = await api.post('/games/:game/rounds/:round/question', { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: target.id, question: 'Vit-il sous l\'eau ?' }, expect: 200 })
        await api.post(`${ACT}/answer`, { params: routes(s, r.id, q.data.action.id), body: { player_id: target.id, answer: 'dont_know' }, expect: 200 })
        const m = marks(s.bots)
        const end = await adminEnd(ctx, s.gameId)
        const draw = await api.post(`${ACT}/draw`, { params: routes(s, r.id, q.data.action.id), body: { player_id: cur.id, card: 0 } })
        await sleep(36_000) // au-delà de l'échéance du tirage (30 s) : sa minuterie ne doit plus rien faire
        const b0 = s.bots[0]
        const seen = (ev) => b0.rt.received(ev, { since: m.get(b0), channel: s.gameCh }).length
        const st = await state(ctx, s.gameId)
        ctx.check(end.status === 200 && draw.status === 409 && seen('game.ended') === 1 && seen('round.started') === 0 && seen('card.draw.finished') === 0 && st.status === 'finished',
            'E6 arrêt admin pendant un tirage de carte : tirage refusé ensuite, l\'échéance ne fait plus avancer le tour, une seule fin',
            { fin: end.status, tirage: [draw.status, draw.data?.message], fins: seen('game.ended'), rounds: seen('round.started'), tirage_clos: seen('card.draw.finished'), statut: st.status })
        closeAll(s)
    }

    // E2 : accusation qui termine la partie confirmée pendant qu'un joueur quitte
    // la partie (exclusion volontaire), qui la termine aussi. 6 courses.
    const e2 = async () => {
        const runs = []
        for (let i = 0; i < 6; i++) {
            const s = await readyGame(ctx, 3, `e2r${i}`)
            const cur = current(s)
            const orphanId = [...s.oracle.entries()].find(([, o]) => o.isOrphan)?.[0]
            let accused
            let leaver
            if (cur.id !== orphanId) {
                accused = s.byId.get(orphanId) // l'orphelin éliminé : la paire du joueur gagne
                leaver = s.byId.get(s.oracle.get(cur.id).partnerId) // son départ fait gagner l'orphelin
            } else {
                accused = s.bots.find((b) => b.id !== cur.id)
                leaver = s.byId.get(s.oracle.get(accused.id).partnerId)
            }
            const r = round(s)
            const acc = await api.post('/games/:game/rounds/:round/accusation', {
                params: routes(s, r.id), body: { player_id: cur.id, target_player_id: accused.id, character_name: s.oracle.get(accused.id).character }, expect: 200,
            })
            const m = marks(s.bots)
            const race = await parallel([
                () => api.post(`${ACT}/confirm`, { params: routes(s, r.id, acc.data.action.id), body: { player_id: accused.id, confirmed: true } }),
                () => exclude(s, leaver, leaver),
            ])
            await sleep(700)
            const ends = s.bots.map((b) => b.rt.received('game.ended', { since: m.get(b), channel: s.gameCh }).length)
            const recap = await api.get('/games/:game/recap', { params: { game: s.gameId } })
            runs.push({ cas: cur.id === orphanId ? 'orphelin accuse' : 'paire accuse', statuts: race.map((x) => x.status), fins: ends, lignes: recap.data?.stats?.length, gagnants: recap.data?.winners?.length })
            if (recap.status !== 200) await adminEnd(ctx, s.gameId)
            closeAll(s)
        }
        // Refus attendus : 409 (partie close) ou 404 (accusation annulée, donc supprimée, par le départ)
        ctx.check(runs.every((x) => x.fins.every((n) => n === 1) && x.lignes === 3 && x.statuts.includes(200) && x.statuts.every((st) => [200, 404, 409].includes(st))),
            'E2 accusation finale confirmée et départ volontaire simultanés (6 courses) : une seule fin, 3 lignes de score, aucune erreur', runs)
        ctx.observe('E2', runs.map((x) => `${x.cas} → confirmation ${x.statuts[0]}, départ ${x.statuts[1]}`).join(' ; '))
    }

    // D5 : joueur hors ligne alors que la partie ne l'attend pas
    const d5 = async () => {
        const s = await readyGame(ctx, 5, 'd5')
        const cur = current(s)
        // X n'est pas le binôme du prochain questionneur : l'exclure éliminerait aussi ce
        // dernier, et son tour avancerait au lieu qu'il rejoue (play::exclude, règle normale)
        const truth = await oracle(ctx, s.gameId)
        const next = nextAfter(s, cur.id)
        const X = s.bots.find((b) => b.id !== cur.id && b.id !== s.host.id && b.id !== next && truth.get(next)?.partnerId !== b.id)
        X.disconnect()
        const leftAt = Date.now()
        await sleep(600)
        const online = s.bots.filter((b) => b !== X)
        const r = round(s)
        const tgt = online.find((b) => b.id !== cur.id)
        let m = marks(online)
        const q = await api.post('/games/:game/rounds/:round/question', { params: routes(s, r.id), body: { player_id: cur.id, target_player_id: tgt.id, question: 'Est-il célèbre ?' } })
        const a = q.status === 200 ? await api.post(`${ACT}/answer`, { params: routes(s, r.id, q.data.action.id), body: { player_id: tgt.id, answer: 'yes' } }) : q
        const advanced = await everyone([s.host], s.gameCh, 'round.started', { since: m }).then(() => true, () => false)
        s.state = await state(ctx, s.gameId)
        const cur2 = current(s)
        const skip = await api.post('/games/:game/skip-turn', { params: { game: s.gameId }, body: { player_id: s.host.id } })
        ctx.check(q.status === 200 && a.status === 200 && advanced && cur2.id !== X.id && skip.status === 409,
            'D5 joueur hors ligne que la partie n\'attend pas : le jeu continue (question, réponse, tour suivant), rien à débloquer',
            { question: q.status, reponse: a.status, tour_suivant: advanced, passer: [skip.status, skip.data?.message] })

        // La partie l'attend dès qu'on l'interroge : réponse obligatoire, l'exclure débloque
        const r2 = round(s)
        const q2 = await api.post('/games/:game/rounds/:round/question', { params: routes(s, r2.id), body: { player_id: cur2.id, target_player_id: X.id, question: 'Porte-t-il des lunettes ?' } })
        const skip2 = await api.post('/games/:game/skip-turn', { params: { game: s.gameId }, body: { player_id: s.host.id, expected_reason: 'answer', expected_player_id: X.id, expected_action_id: q2.data?.action?.id } })
        const decider = s.host
        const awaySeconds = ((Date.now() - leftAt) / 1000).toFixed(1)
        const early = await exclude(s, X, decider)
        ctx.check(early.status === 409 && /vient de se déconnecter/.test(early.data?.message ?? ''),
            `O7 exclure un joueur hors ligne depuis ${awaySeconds} s : refusé par le serveur, qui exige 30 s d'absence`, { status: early.status, message: early.data?.message })
        await sleep(Math.max(0, 31_000 - (Date.now() - leftAt)))
        m = marks([decider])
        const ex = await exclude(s, X, decider)
        const [ev] = await everyone([decider], s.gameCh, 'player.excluded', { since: m }).catch(() => [null])
        const after = await state(ctx, s.gameId)
        ctx.check(q2.status === 200 && skip2.status === 409 && ex.status === 200 && ev?.data?.cancelled_action_id === q2.data?.action?.id && after.current_round.current_player_id === cur2.id,
            'D5 question posée à l\'absent : passer refusé (réponse obligatoire) ; après 30 s, l\'exclure annule la question et le questionneur rejoue',
            { question: q2.status, passer: [skip2.status, skip2.data?.message], exclure: [ex.status, ex.data?.message], annulee: ev?.data?.cancelled_action_id, rejoue: after.current_round.current_player_id === cur2.id })
        await adminEnd(ctx, s.gameId)
        closeAll(s)
    }

    // E3 : ex æquo au classement (partie arrêtée au premier round : tous à égalité)
    const e3 = async () => {
        const s = await readyGame(ctx, 4, 'e3')
        await adminEnd(ctx, s.gameId)
        const recap = (await api.get('/games/:game/recap', { params: { game: s.gameId }, expect: 200 })).data
        await api.patch('/admin/players/:player/validation', { params: { player: s.host.id }, body: { validated: true }, admin: true, expect: 200 })
        const board = (await api.get('/history/leaderboard', { headers: { 'X-Profile-Token': api.tokens.get(s.host.id) }, expect: 200 })).data.leaderboard
        const mine = board.filter((row) => s.bots.some((b) => b.pseudo === row.pseudo))
        const totals = new Set(mine.map((row) => row.total_score))
        const ranks = new Set(mine.map((row) => row.rank))
        const rank = mine[0]?.rank
        const group = board.filter((row) => row.rank === rank).length
        const next = board.find((row, i) => i > board.findIndex((x) => x.rank === rank) && row.rank !== rank)
        ctx.check(mine.length === 4 && totals.size === 1 && ranks.size === 1 && (!next || next.rank === rank + group),
            'E3 égalité au score : les ex æquo partagent leur rang au classement, le rang suivant saute d\'autant (1, 2, 2, 4)',
            { lignes: mine.length, totaux: [...totals], rangs: [...ranks], groupe: group, rang_suivant: next?.rank ?? null })
        ctx.observe('E3', `récap d'une partie arrêtée au premier round : scores ${recap.stats.map((x) => x.score).join(', ')} (l'écran de fin numérote par position)`)
        closeAll(s)
    }

    await Promise.all([e6vote(), e6draw(), e2(), d5(), e3()])
}

// ─── B2 / B3 — catalogue trop petit au lancement, binôme désactivé en cours ───
// Réduit un cosmos en désactivant des binômes (PATCH /admin/binomes), puis
// rétablit exactement ceux qu'il a désactivés. À lancer seul : il change le
// catalogue jouable de toute la base de test pendant quelques secondes.

export async function catalog(ctx) {
    const { api } = ctx
    const settings = async () => (await api.get('/admin/settings', { admin: true, expect: 200 })).data
    const key = (b) => `${b.universe_id}:${b.level_affectation}`
    const before = await settings()
    const disabledBefore = before.binomes.filter((b) => !b.is_enabled).map(key).sort()
    const cos = before.cosmos.filter((c) => c.is_enabled && c.playable_universe_count >= 3).sort((x, y) => x.playable_universe_count - y.playable_universe_count)[0]
    if (!cos) {
        ctx.observe('B2', 'aucun cosmos activé d\'au moins 3 univers jouables : non joué')
        return
    }
    const active = before.binomes.filter((b) => b.cosmos_id === cos.id && b.is_enabled)
    const universes = [...new Set(active.map((b) => b.universe_id))]
    const off = new Set() // binômes désactivés par la sonde (clés), rétablis à la fin
    const setBinome = (b, enabled) => api.patch('/admin/binomes', { body: { universe_id: b.universe_id, level_affectation: b.level_affectation, is_enabled: enabled }, admin: true, expect: 200 })
    const disableUniverse = async (u) => {
        for (const b of active.filter((x) => x.universe_id === u && !off.has(key(x)))) {
            await setBinome(b, false)
            off.add(key(b))
        }
    }
    const enableUniverse = async (u) => {
        for (const b of active.filter((x) => x.universe_id === u && off.has(key(x)))) {
            await setBinome(b, true)
            off.delete(key(b))
        }
    }
    const chars = (await api.get('/characters', { admin: true, expect: 200 })).data
    const universeOf = new Map((chars.characters ?? chars.data ?? chars).map((c) => [c.id, c.universe_id]))
    const held = async (gameId) => [...new Set([...(await oracle(ctx, gameId)).values()].map((o) => universeOf.get(o.characterId)))]
    const room = async (prefix) => {
        const s = await setupRoom(ctx, 3, prefix)
        const set = await api.patch('/rooms/:room/settings', { params: { room: s.room.id }, body: { player_id: s.host.id, game_mode: 'cosmos', cosmos_id: cos.id } })
        for (const b of s.bots) await api.patch('/rooms/:room/ready', { params: { room: s.room.id }, body: { player_id: b.id, ready: true }, expect: 200 })
        return { s, set }
    }
    const vote = (gameId, b, characterId, accepted) =>
        api.post('/games/:game/character-vote', { params: { game: gameId }, body: { player_id: b.id, character_id: characterId, accepted } })

    try {
        // B2 : un seul univers jouable pour 3 joueurs (2 équipes)
        for (const u of universes.slice(1)) await disableUniverse(u)
        {
            const { s, set } = await room('b2c')
            const start = await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id } })
            if (start.status === 201) ctx.created.games.add(start.data.game_id)
            ctx.check(set.status === 200 && start.status === 422 && /univers/.test(start.data?.message ?? ''),
                'B2 cosmos réduit à 1 univers jouable pour 3 joueurs : lancement refusé avec un message clair', { reglage: set.status, start: start.status, message: start.data?.message })
            closeAll(s)
        }

        // B3 : 3 univers jouables, l'admin en désactive un pendant le vote
        for (const u of universes.slice(1, 3)) await enableUniverse(u)
        const { s } = await room('b3c')
        const started = await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })
        s.gameId = started.data.game_id
        s.gameCh = `game.${s.gameId}`
        ctx.created.games.add(s.gameId)
        for (const b of s.bots) await b.sub(s.gameCh)
        const charOf = async (b) => (await myCharacter(ctx, s.gameId, b)).id
        const first = new Map()
        for (const b of s.bots) first.set(b.id, await charOf(b))
        const [hu] = await held(s.gameId)
        await disableUniverse(hu)
        const kept = []
        for (const b of s.bots) kept.push((await charOf(b)) === first.get(b.id))
        let m = marks(s.bots)
        const [asker, ...others] = s.bots
        const votes1 = [await vote(s.gameId, asker, first.get(asker.id), false)]
        for (const b of others) votes1.push(await vote(s.gameId, b, first.get(b.id), true))
        const redrawn = await everyone([s.host], s.gameCh, 'characters.redrawn', { since: m }).then(() => true, () => false)
        const held2 = await held(s.gameId)
        ctx.check(kept.every(Boolean) && votes1.every((x) => x.status === 200) && redrawn && !held2.includes(hu),
            'B3 binôme désactivé pendant le vote : la partie garde ses personnages, et le nouveau tirage ne le redonne pas',
            { personnages_gardes: kept, votes: votes1.map((x) => x.status), retirage: redrawn, univers_desactive_redonne: held2.includes(hu) })

        // L'admin en désactive un second : il ne reste qu'un univers jouable pour 2 équipes
        await disableUniverse(held2[0])
        const second = new Map()
        for (const b of s.bots) second.set(b.id, await charOf(b))
        const [, asker2, last] = s.bots
        const [voter3] = s.bots.filter((b) => b !== asker2 && b !== last)
        m = marks(s.bots)
        const v1 = await vote(s.gameId, asker2, second.get(asker2.id), false)
        const v2 = await vote(s.gameId, voter3, second.get(voter3.id), true)
        const v3 = await vote(s.gameId, last, second.get(last.id), true)
        const begun = await everyone([s.host], s.gameCh, 'round.started', { since: m, timeout: 3000 }).then(() => true, () => false)
        // Le serveur publie round.started puis le character.vote.cast final (3 votes) : on attend ce dernier
        const [cast] = await everyone([s.host], s.gameCh, 'character.vote.cast', {
            since: m, timeout: 3000,
            pred: (d) => (d.accepted_player_ids?.length ?? 0) + (d.change_player_ids?.length ?? 0) === s.bots.length,
        }).catch(() => [null])
        const same = []
        for (const b of s.bots) same.push((await charOf(b)) === second.get(b.id))
        ctx.check(v1.status === 200 && v2.status === 200 && v3.status === 200 && begun && cast?.data?.characters_kept === true && same.every(Boolean),
            'B3/QA-18 catalogue devenu trop petit pendant le vote : le dernier vote est accepté, le vote se conclut et chacun garde son personnage',
            { demande: v1.status, vote2: v2.status, dernier_vote: [v3.status, v3.data?.message], round: begun, characters_kept: cast?.data?.characters_kept, gardes: same })
        if (v3.status !== 200) {
            const retry = await vote(s.gameId, last, second.get(last.id), true)
            const again = await vote(s.gameId, asker2, second.get(asker2.id), true)
            ctx.observe('B3', `vote bloqué : nouvel essai du dernier votant → ${retry.status} « ${retry.data?.message} » ; le demandeur ne peut pas revenir sur sa demande → ${again.status} « ${again.data?.message} »`)
            await enableUniverse(held2[0])
            const unblock = await vote(s.gameId, last, second.get(last.id), true)
            ctx.observe('B3', `après rétablissement du binôme par l'admin, le dernier vote → ${unblock.status}`)
        }
        await adminEnd(ctx, s.gameId)
        closeAll(s)
    } finally {
        for (const b of active.filter((x) => off.has(key(x)))) await setBinome(b, true)
        const after = (await settings()).binomes.filter((b) => !b.is_enabled).map(key).sort()
        ctx.check(JSON.stringify(after) === JSON.stringify(disabledBefore), 'B2/B3 réglages admin rétablis à l\'identique après la sonde',
            { desactives_avant: disabledBefore.length, desactives_apres: after.length })
    }
}
