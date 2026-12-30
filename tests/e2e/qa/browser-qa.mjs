#!/usr/bin/env node
// Audit QA — vrai front (Vue compilé servi par le serveur de TEST) dans Chromium.
// Joueurs réels (navigateur) et virtuels (API + WebSocket) mélangés ; coupures
// réseau simulées par interception du WebSocket (context.routeWebSocket) et
// context.setOffline.
//
//   STATIC_DIR=$PWD/frontend/dist tests/e2e/rust-stack.sh up
//   QA_SHOTS=/chemin/captures node tests/e2e/qa/browser-qa.mjs [--only n1,n2,…] [--headed]
//
// Les captures peuvent montrer des données de la copie de base (historique) :
// elles vont dans QA_SHOTS (hors dépôt), jamais dans tests/e2e/results.

import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, TARGETS } from '../lib/context.mjs'
import { Bot, closeAll, everyone, marks, myCharacter, oracle, setupRoom, sleep, startGame, state } from './lib.mjs'

const args = process.argv.slice(2)
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null
const base = 'http://127.0.0.1:18101/binome'
const SHOTS = process.env.QA_SHOTS ?? join(tmpdir(), 'binome-qa-shots')
mkdirSync(SHOTS, { recursive: true })
const corePath = process.env.PLAYWRIGHT_CORE ?? '/Users/killiadmin/Meszappli/savoir-lire/node_modules/playwright-core'
const engines = createRequire(import.meta.url)(corePath)
const ENGINE = process.env.QA_BROWSER ?? 'chromium' // chromium | webkit (Safari)

const ctx = new Context(TARGETS.rust(), { quiet: true })
if (!ctx.target.baseUrl.includes('127.0.0.1:18101')) throw new Error('serveur de test uniquement')
const api = ctx.api
const results = []
const observations = []
const problems = []
const ok = (cond, id, msg, detail) => {
    results.push({ ok: !!cond, id, message: msg, detail })
    console.log(`${cond ? '✓' : '✗'} [${id}] ${msg}${!cond && detail !== undefined ? ` — ${JSON.stringify(detail).slice(0, 300)}` : ''}`)
    return !!cond
}
const observe = (id, text) => {
    observations.push({ id, text })
    console.log(`   · [${id}] ${text}`)
}
await ctx.loginAdmin()
await ctx.openGameModes()
const browser = await engines[ENGINE].launch({ headless: !args.includes('--headed') })
console.log(`Moteur : ${ENGINE}`)
// Réponses d'erreur simulées volontairement (U4) : pas des erreurs de l'application
let simulated5xx = null
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true }

// ─── Outils ──────────────────────────────────────────────────────────────────

// Rejets de promesse que le code de la page n'a pas interceptés (vus de l'intérieur).
// WebKit signale aussi en « pageerror » des chargements annulés que le code a
// bien interceptés (« … due to access control checks ») : ce relevé tranche.
const unhandled = []
// Étape en cours d'un balayage (écran et taille), ajoutée aux erreurs relevées
let step = ''

function watch(page, label) {
    page.on('pageerror', (e) => problems.push(`${label} JS${step ? ` (${step})` : ''} : ${e.message}`))
    page.on('response', (r) => { if (r.status() >= 500 && !(simulated5xx && simulated5xx.test(r.url()))) problems.push(`${label} HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`) })
    page.exposeFunction('__qaUnhandled', (m) => unhandled.push(`${label} : ${m}`)).catch(() => {})
    page.addInitScript(() => {
        window.addEventListener('unhandledrejection', (e) => window.__qaUnhandled?.(`rejet non intercepté : ${e.reason?.message ?? e.reason}`))
        window.addEventListener('error', (e) => window.__qaUnhandled?.(`exception : ${e.message}`))
    }).catch(() => {})
}

/** Contexte navigateur dont on contrôle le WebSocket (coupure, retard des envois). */
async function newPlayerContext(options = PHONE) {
    const context = await browser.newContext(options)
    // mute : la connexion reste ouverte mais n'apporte plus rien (event perdu)
    const net = { offline: false, delayUp: 0, mute: false, sockets: [] }
    await context.routeWebSocket(/\/binome\/ws/, (ws) => {
        if (net.offline) {
            ws.close({ code: 4000, reason: 'hors ligne' }).catch(() => {})
            return
        }
        const server = ws.connectToServer()
        ws.onMessage((m) => (net.delayUp ? setTimeout(() => server.send(m), net.delayUp) : server.send(m)))
        server.onMessage((m) => { if (!net.mute) ws.send(m) })
        ws.onClose(() => server.close().catch(() => {}))
        server.onClose(() => ws.close().catch(() => {}))
        net.sockets.push({ ws, server })
    })
    net.goOffline = async () => {
        net.offline = true
        await context.setOffline(true)
        for (const s of net.sockets) {
            await s.ws.close({ code: 4000, reason: 'hors ligne' }).catch(() => {})
            await s.server.close().catch(() => {})
        }
        net.sockets = []
    }
    net.goOnline = async () => {
        net.offline = false
        await context.setOffline(false)
    }
    return { context, net }
}

/** Identité de profil d'un joueur créé par l'API (comme la reçoit le front). */
async function identity(bot) {
    const token = api.tokens.get(bot.id)
    const player = (await api.get('/profile', { headers: { 'X-Profile-Token': token }, expect: 200 })).data.player
    return { token, player }
}

async function openAs(page, id, session, path) {
    await page.goto(`${base}/up`)
    await page.evaluate(({ id, session }) => {
        localStorage.clear()
        localStorage.setItem('profile', JSON.stringify({ token: id.token, player: id.player }))
        if (session) localStorage.setItem('session', JSON.stringify(session))
    }, { id, session })
    await page.goto(`${base}${path}`)
}

async function joinBot(name, room) {
    const b = new Bot(ctx, name)
    const res = await api.post('/rooms/join', { body: { pseudo: b.pseudo, code: room.code }, expect: 200 })
    b.setId(res.data.player.id)
    return b
}

/** Joueur créé par l'API : connecté au salon le temps du lancement (QA-02). */
async function present(bot, s) {
    await bot.connect()
    await bot.sub(s.roomCh)
}

async function readyAll(roomId, bots) {
    for (const b of bots) {
        const p = (await api.get('/rooms/:room', { params: { room: roomId }, expect: 200 })).data.room.players.find((x) => x.id === b.id)
        if (!p.is_ready) await api.patch('/rooms/:room/ready', { params: { room: roomId }, body: { player_id: b.id }, expect: 200 })
    }
}

async function vote(gameId, bot, accepted = true) {
    const ch = await myCharacter(ctx, gameId, bot)
    return api.post('/games/:game/character-vote', { params: { game: gameId }, body: { player_id: bot.id, character_id: ch.id, accepted }, expect: 200 })
}

async function adminEnd(gameId) {
    return api.post('/admin/games/:game/end', { params: { game: gameId }, admin: true })
}

/** Joue la partie jusqu'à la fin par accusations exactes (oracle). */
async function playToEnd(gameId, bots, { beforeLast = null } = {}) {
    void bots
    const truth = await oracle(ctx, gameId)
    let called = false
    for (let i = 0; i < 20; i++) {
        const st = await state(ctx, gameId)
        if (st.status === 'finished') return st
        const cur = st.current_round.current_player_id
        const alive = st.players.filter((p) => !p.is_eliminated && p.id !== cur)
        const orphan = [...truth.entries()].find(([, o]) => o.isOrphan)?.[0]
        const target = alive.find((p) => p.id === orphan) ?? alive[0]
        const acc = await api.post('/games/:game/rounds/:round/accusation', {
            params: { game: gameId, round: st.current_round.id }, body: { player_id: cur, target_player_id: target.id, character_name: truth.get(target.id).character }, expect: 200,
        })
        // Coupure avant la première confirmation : le joueur est hors ligne quand la partie se termine
        if (beforeLast && !called) {
            called = true
            await beforeLast()
        }
        await api.post('/games/:game/rounds/:round/actions/:action/confirm', {
            params: { game: gameId, round: st.current_round.id, action: acc.data.action.id }, body: { player_id: target.id, confirmed: true }, expect: 200,
        })
    }
    return state(ctx, gameId)
}

async function shot(page, name) {
    await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false }).catch(() => {})
}

const visible = (page, text) => page.getByText(text).first().isVisible().catch(() => false)

// ─── N1 (A11 / H1) : hors ligne au moment du lancement ───────────────────────

async function n1() {
    const s = await setupRoom(ctx, 2, 'n1h')
    const C = await joinBot('n1c', s.room)
    const { context, net } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N1')
    await openAs(page, await identity(C), { roomId: s.room.id, gameCode: s.room.code, playerId: C.id, hostId: s.host.id, isHost: false, gameId: null }, '/rooms')
    await page.locator('.player-token', { hasText: C.pseudo }).waitFor({ timeout: 10_000 })
    await page.locator('button[title="Je suis prêt !"]').click()
    await page.locator('button[title="Je ne suis plus prêt"]').waitFor({ timeout: 8000 })
    await readyAll(s.room.id, s.bots)

    // Hors ligne : le lancement est refusé (QA-02, lot 5)
    await net.goOffline()
    await sleep(1500)
    const refused = await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id } })
    if (refused.status === 201) ctx.created.games.add(refused.data.game_id)
    ok(refused.status === 409 && /hors ligne/.test(refused.data?.message ?? ''), 'A10/QA-02', 'lancement refusé tant qu\'un joueur du salon est hors ligne', { status: refused.status, message: refused.data?.message })
    const seen = s.host.rt.mark()
    await net.goOnline()
    await s.host.rt.waitFor((e) => e.event === 'presence:joining' && e.data.id === C.id, { since: seen, timeout: 15_000 })

    // Lancement accepté, mais game.started perdu (connexion muette) puis coupure :
    // au retour, la page relit le salon et bascule sur la partie (QA-01)
    net.mute = true
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    await sleep(1000)
    await net.goOffline()
    await sleep(1500)
    net.mute = false
    await net.goOnline()
    const back = await page.waitForURL(/\/game\/\d+/, { timeout: 20_000 }).then(() => true, () => false)
    ok(back, 'A11/H1', 'lancement manqué (event perdu, connexion coupée) : à son retour, la page bascule sur la partie')
    if (!back) {
        await shot(page, 'n1-reste-au-salon')
        observe('H1', `20 s après le retour du réseau : URL ${new URL(page.url()).pathname}, statut affiché « ${(await page.locator('.pill').allInnerTexts()).join(' / ')} »`)
        await page.reload()
        const afterReload = await page.waitForURL(/\/game\/\d+/, { timeout: 10_000 }).then(() => true, () => false)
        ok(afterReload, 'A11/H1', '… ou au moins après un rechargement de la page')
        if (!afterReload) {
            observe('H1', `après rechargement : URL ${new URL(page.url()).pathname}, bouton « Prêt » visible = ${await page.locator('button[title*="prêt" i]').count() > 0}`)
            await shot(page, 'n1-apres-rechargement')
        }
    }
    for (const b of s.bots) await vote(gameId, b)
    const st = await state(ctx, gameId)
    observe('H1', `vote des personnages : ${st.accepted_player_ids.length}/3 acceptés, partie ${st.characters_confirmed ? 'lancée' : 'en attente du joueur absent'}`)
    await adminEnd(gameId)
    await context.close()
}

// ─── N2 (B8 / H4) : events perdus entre le chargement et l'abonnement ────────

async function n2() {
    const s = await setupRoom(ctx, 2, 'n2h', { subscribe: true })
    const C = await joinBot('n2c', s.room)
    await readyAll(s.room.id, [...s.bots, C])
    await present(C, s)
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    C.rt.close()
    for (const b of s.bots) await b.sub(`game.${gameId}`)
    for (const b of [...s.bots, C]) await vote(gameId, b)
    await sleep(500)
    const { context, net } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N2')
    await openAs(page, await identity(C), { roomId: s.room.id, gameCode: s.room.code, playerId: C.id, hostId: s.host.id, isHost: false, gameId }, `/game/${gameId}`)
    await page.getByText('À toi de deviner').first().waitFor({ timeout: 10_000 })

    // Abonnement retardé de 3 s : élargit la fenêtre réelle (quelques centaines de ms)
    net.delayUp = 3000
    const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && /\/api\/games\/\d+\/me$/.test(new URL(r.url()).pathname), { timeout: 10_000 })
    await page.reload()
    await loaded
    await sleep(300)
    let st = await state(ctx, gameId)
    const asker = st.current_round.current_player_id
    const q1 = await api.post('/games/:game/rounds/:round/question', { params: { game: gameId, round: st.current_round.id }, body: { player_id: asker, target_player_id: C.id, question: 'Question pendant le chargement ?' }, expect: 200 })
    await sleep(8000)
    net.delayUp = 0
    const shown = await visible(page, 'On te pose une question')
    ok(shown, 'B8/H4', 'question reçue pendant l\'ouverture de la page (abonnement lent) : la fenêtre de réponse s\'ouvre')
    if (!shown) {
        await shot(page, 'n2-question-manquee')
        await sleep(10_000)
        observe('H4', `18 s après la question, toujours pas de fenêtre de réponse : ${!(await visible(page, 'On te pose une question'))}`)
        await page.getByRole('button', { name: /Rafraîchir/ }).click()
        await sleep(1500)
        observe('H4', `après « Rafraîchir » : fenêtre de réponse ouverte = ${await visible(page, 'On te pose une question')}`)
    }
    await api.post('/games/:game/rounds/:round/actions/:action/answer', { params: { game: gameId, round: q1.data.action.round_id, action: q1.data.action.id }, body: { player_id: C.id, answer: 'no' }, expect: 200 })

    // Témoin : même chose sans retard → la fenêtre doit s'ouvrir
    await page.reload()
    await page.getByText(/À toi de deviner|Question ou accusation/).first().waitFor({ timeout: 10_000 })
    await sleep(2000)
    st = await state(ctx, gameId)
    const asker2 = st.current_round.current_player_id
    if (asker2 !== C.id) {
        await api.post('/games/:game/rounds/:round/question', { params: { game: gameId, round: st.current_round.id }, body: { player_id: asker2, target_player_id: C.id, question: 'Question témoin, page prête ?' }, expect: 200 })
        const control = await page.getByText('On te pose une question').first().waitFor({ timeout: 8000 }).then(() => true, () => false)
        ok(control, 'B8/H4', 'témoin : question posée une fois la page abonnée → fenêtre de réponse ouverte')
    }
    await adminEnd(gameId)
    await context.close()
    for (const b of s.bots) b.rt.close()
}

// ─── N3 (A6 / H6) : double-clic Créer, double appui Prêt ─────────────────────

async function n3() {
    const login = await api.post('/profile/login', { body: { pseudo: ctx.pseudo('n3d') }, expect: 200 })
    ctx.created.players.add(login.data.player.id)
    const { context } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N3')
    const posts = []
    page.on('response', async (r) => {
        if (r.request().method() === 'POST' && /\/api\/rooms$/.test(new URL(r.url()).pathname)) posts.push({ status: r.status(), code: (await r.json().catch(() => ({})))?.room?.code })
    })
    await openAs(page, { token: login.data.token, player: login.data.player }, null, '/rooms')
    const create = page.getByRole('button', { name: /Créer une partie/ })
    await create.waitFor({ timeout: 8000 })
    await create.dblclick()
    await sleep(2500)
    const created = posts.filter((p) => p.status === 201)
    ok(created.length === 1, 'A6/H6', 'double-clic sur « Créer une partie » (profil connecté) : un seul salon', created.map((p) => p.code))
    const prompt = page.locator('.modal.show').filter({ hasText: 'Protéger ton profil' })
    if (await prompt.count()) await prompt.getByRole('button', { name: 'Non merci' }).click().catch(() => {})
    await sleep(500)
    const session = await page.evaluate(() => JSON.parse(localStorage.getItem('session') ?? 'null'))
    observe('H6', `salon affiché : ${session?.gameCode} ; salons créés : ${created.map((p) => p.code).join(', ')}`)

    const readyBtn = page.locator('button[title="Je suis prêt !"]')
    await readyBtn.waitFor({ timeout: 8000 })
    await readyBtn.dblclick()
    await sleep(1500)
    const me = (await api.get('/rooms/:room', { params: { room: session.roomId }, expect: 200 })).data.room.players.find((p) => p.id === login.data.player.id)
    ok(me.is_ready === 1, 'A6', 'double appui rapide sur « Prêt » : le joueur finit prêt (un seul basculement pris en compte)', { is_ready: me.is_ready })
    await context.close()
}

// ─── N4 (H7) : indicateur de présence du salon ───────────────────────────────

async function n4() {
    const s = await setupRoom(ctx, 3, 'n4')
    const [H, B, C] = s.bots
    const { context } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N4')
    await openAs(page, await identity(H), { roomId: s.room.id, gameCode: s.room.code, playerId: H.id, hostId: H.id, isHost: true, gameId: null }, '/rooms')
    const token = (b) => page.locator('.player-token', { hasText: b.pseudo })
    await token(C).waitFor({ timeout: 10_000 })
    const offline = async (b) => (await token(b).getAttribute('class')).includes('is-offline')
    C.disconnect()
    await sleep(3500)
    const before = await offline(C)
    ok(before, 'H7', 'joueur déconnecté affiché « hors ligne » dans le salon', before)
    const D = await joinBot('n4d', s.room)
    await sleep(1500)
    ok(await offline(C), 'H7', 'après l\'arrivée d\'un autre joueur, le joueur déconnecté reste affiché « hors ligne »')
    await api.patch('/rooms/:room/ready', { params: { room: s.room.id }, body: { player_id: B.id }, expect: 200 })
    await sleep(1500)
    ok(await offline(C), 'H7', 'après un « prêt », le joueur déconnecté reste affiché « hors ligne »')
    await shot(page, 'n4-presence')
    void D
    await context.close()
    for (const b of s.bots) if (b.rt && !b.rt.closed) b.rt.close()
}

// ─── N5 (E4 / E5 / H8 / E7) : fin de partie, retour, rejouer ─────────────────

async function n5() {
    const s = await setupRoom(ctx, 2, 'n5h')
    const C = await joinBot('n5c', s.room)
    await readyAll(s.room.id, [...s.bots, C])
    await present(C, s)
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    C.rt.close()
    for (const b of [...s.bots, C]) await vote(gameId, b)
    const { context, net } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N5')
    const id = await identity(C)
    await openAs(page, id, { roomId: s.room.id, gameCode: s.room.code, playerId: C.id, hostId: s.host.id, isHost: false, gameId }, `/game/${gameId}`)
    await page.getByText(/À toi de deviner|Question ou accusation/).first().waitFor({ timeout: 10_000 })

    // E4 : hors ligne au moment de la fin, puis retour
    await playToEnd(gameId, [...s.bots, C], { beforeLast: () => net.goOffline() })
    await sleep(2000)
    await net.goOnline()
    const board = await page.locator('.scoreboard-row').first().waitFor({ timeout: 25_000 }).then(() => true, () => false)
    ok(board, 'E4', 'joueur hors ligne à la fin : au retour, l\'écran de fin et les scores s\'affichent')
    const rows = await page.locator('.scoreboard-row').count()
    ok(rows === 3, 'E1', `tableau des scores : 3 lignes (${rows})`)
    await shot(page, 'n5-fin')

    // E5 : rechargement de l'écran de fin
    await page.reload()
    const again = await page.locator('.scoreboard-row').first().waitFor({ timeout: 15_000 }).then(() => true, () => false)
    ok(again, 'E5', 'rechargement de l\'écran de fin : scores toujours affichés')

    // H8 : retour à l'accueil puis rejouer
    await page.getByRole('button', { name: 'Retour à l\'accueil' }).click()
    await page.waitForFunction(() => !location.pathname.includes('/game/'), null, { timeout: 8000 })
    await page.goto(`${base}/rooms`)
    await sleep(2500)
    const inLobby = await page.locator('.board-card__title', { hasText: 'Votre partie' }).count()
    observe('H8', `après « Retour à l'accueil » puis /rooms : salon de la partie affiché = ${inLobby > 0}`)
    await page.getByRole('button', { name: /Rejoindre une partie/ }).click()
    const modal = page.locator('.modal.show')
    await modal.getByPlaceholder('Entrez le code').fill(s.room.code)
    await modal.getByRole('button', { name: 'Rejoindre' }).click()
    await sleep(1500)
    const msg = (await page.locator('.modal.show .arcade-alert, .modal.show [role=alert], .page-alert').allInnerTexts()).join(' | ')
    const entered = await page.locator('.board-card__title', { hasText: 'Votre partie' }).count()
    ok(entered > 0, 'H8', 'rejouer avec les mêmes joueurs : retaper le code de son salon ramène dans le salon', msg || 'aucun message')
    if (!entered) observe('H8', `message affiché : « ${msg} »`)
    await shot(page, 'n5-rejoindre-ancien-salon')
    const outsider = await api.post('/rooms/join', { body: { pseudo: ctx.pseudo('n5out'), code: s.room.code } })
    if (outsider.status === 200) ctx.created.players.add(outsider.data.player.id)
    observe('H8', `un nouveau venu rejoint l'ancien salon (hôte absent) → ${outsider.status}`)
    const keys = await page.evaluate(() => Object.keys(localStorage))
    observe('E7', `clés locales après la partie : ${keys.join(', ')}`)
    await context.close()
    for (const b of s.bots) if (b.rt && !b.rt.closed) b.rt.close()
}

// ─── N6 (C8 / N10 / S3 / X5 / U4) : rechargement, 2 onglets, XSS, erreurs ───

async function n6() {
    const s = await setupRoom(ctx, 2, 'n6h')
    const C = await joinBot('n6c', s.room)
    await readyAll(s.room.id, [...s.bots, C])
    const { context } = await newPlayerContext()
    const tab1 = await context.newPage()
    watch(tab1, 'N6-onglet1')
    const id = await identity(C)
    const seen = s.host.rt.mark()
    await openAs(tab1, id, { roomId: s.room.id, gameCode: s.room.code, playerId: C.id, hostId: s.host.id, isHost: false, gameId: null }, '/rooms')
    await tab1.locator('.player-token', { hasText: C.pseudo }).waitFor({ timeout: 10_000 })
    // Page abonnée au salon (présence vue par l'hôte) avant le lancement
    await s.host.rt.waitFor((e) => e.event === 'presence:joining' && e.data.id === C.id, { since: seen, timeout: 10_000 })
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    const pushed = await tab1.waitForURL(/\/game\/\d+/, { timeout: 10_000 }).then(() => true, () => false)
    ok(pushed, 'A7', 'lancement : la page du joueur bascule sur la partie')

    // X5 : précédent / suivant
    await tab1.goBack()
    await sleep(1500)
    const backPath = new URL(tab1.url()).pathname
    const rejoin = await tab1.locator('.modal.show').count()
    await shot(tab1, 'n6-precedent')
    observe('X5', `« précédent » depuis la partie → ${backPath}, fenêtre affichée = ${rejoin > 0}`)
    const emptyRoom = await tab1.locator('.board-card__title', { hasText: 'Votre partie' }).count()
    ok(rejoin > 0 && emptyRoom === 0, 'X5', '« précédent » : fenêtre « Partie en cours » sur le fond de l\'accueil, sans salon vide derrière', { fenetre: rejoin > 0, salon_derriere: emptyRoom > 0 })
    await tab1.goForward()
    const fwd = await tab1.getByText('Je le connais').first().waitFor({ timeout: 10_000 }).then(() => true, () => false)
    ok(fwd, 'X5', '« suivant » : retour sur la partie, écran du vote affiché')

    await tab1.getByRole('button', { name: /je le connais/i }).click()
    for (const b of s.bots) await vote(gameId, b)
    await tab1.getByText(/À toi de deviner|Question ou accusation/).first().waitFor({ timeout: 15_000 })
    const tab2 = await context.newPage()
    watch(tab2, 'N6-onglet2')
    await tab2.goto(`${base}/game/${gameId}`)
    await tab2.getByText(/À toi de deviner|Question ou accusation/).first().waitFor({ timeout: 10_000 })

    // S3 : question piégée (HTML) — affichée comme du texte
    let st = await state(ctx, gameId)
    const xss = '<img src=x onerror="window.__xss=1">Est-il bleu ?'
    const q = await api.post('/games/:game/rounds/:round/question', { params: { game: gameId, round: st.current_round.id }, body: { player_id: st.current_round.current_player_id, target_player_id: C.id, question: xss }, expect: 200 })
    const both = await Promise.all([tab1, tab2].map((t) => t.getByText('On te pose une question').first().waitFor({ timeout: 8000 }).then(() => true, () => false)))
    ok(both.every(Boolean), 'N10', 'deux onglets du même joueur : la question s\'affiche dans les deux')
    const literal = await tab1.locator('.answer-question-text').first().innerText().catch(() => '')
    const injected = await tab1.evaluate(() => window.__xss === 1 || !!document.querySelector('.answer-question-text img'))
    ok(literal.includes('<img') && !injected, 'S3', 'question contenant du HTML : affichée en texte, rien n\'est exécuté', { literal: literal.slice(0, 60), injected })

    // C8 : rechargement avec une question en attente
    await tab1.reload()
    const restored = await tab1.getByText('On te pose une question').first().waitFor({ timeout: 10_000 }).then(() => true, () => false)
    ok(restored, 'C8', 'rechargement avec une question en attente : la fenêtre de réponse revient')
    await tab1.locator('.modal.show .answer-btn-yes').click()
    const closed2 = await tab2.getByText('On te pose une question').first().waitFor({ state: 'hidden', timeout: 8000 }).then(() => true, () => false)
    ok(closed2, 'N10', 'réponse dans un onglet : la fenêtre se ferme dans l\'autre')
    const answered = (await state(ctx, gameId)).actions.find((a) => a.action_id === q.data.action.id)?.answer
    ok(answered === 'yes', 'C8', 'réponse donnée par l\'interface enregistrée (oui)', answered)

    // Accusation contre C, rechargement, « Non, ce n'est pas moi »
    st = await state(ctx, gameId)
    if (st.current_round.current_player_id !== C.id) {
        await api.post('/games/:game/rounds/:round/accusation', { params: { game: gameId, round: st.current_round.id }, body: { player_id: st.current_round.current_player_id, target_player_id: C.id, character_name: 'Personne du tout' }, expect: 200 })
        await tab1.getByText('t\'accuse d\'être').first().waitFor({ timeout: 8000 })
        await tab1.reload()
        const accRestored = await tab1.getByText('t\'accuse d\'être').first().waitFor({ timeout: 10_000 }).then(() => true, () => false)
        ok(accRestored, 'C8', 'rechargement avec une accusation en attente : la fenêtre de confirmation revient')
        await tab1.locator('.modal.show').getByRole('button', { name: /Non, ce n'est pas moi/ }).click()
        await sleep(1000)
    }
    await tab2.close()

    // U4 : erreurs à l'envoi d'une question (c'est au tour de C, dernier id)
    st = await state(ctx, gameId)
    for (let i = 0; i < 3 && st.current_round.current_player_id !== C.id; i++) {
        const cur = st.current_round.current_player_id
        const target = st.players.find((p) => p.id !== cur && !p.is_eliminated)
        const qq = await api.post('/games/:game/rounds/:round/question', { params: { game: gameId, round: st.current_round.id }, body: { player_id: cur, target_player_id: target.id, question: 'Pour passer le tour ?' }, expect: 200 })
        await api.post('/games/:game/rounds/:round/actions/:action/answer', { params: { game: gameId, round: st.current_round.id, action: qq.data.action.id }, body: { player_id: target.id, answer: 'yes' }, expect: 200 })
        st = await state(ctx, gameId)
    }
    if (st.current_round.current_player_id === C.id) {
        await tab1.getByRole('button', { name: /Poser une question/ }).waitFor({ timeout: 10_000 })
        const route = /\/api\/games\/\d+\/rounds\/\d+\/question$/
        const ask = async () => {
            await tab1.getByRole('button', { name: /Poser une question/ }).click()
            const m = tab1.locator('.modal.show')
            await m.locator('.target-chip').first().click()
            await m.getByPlaceholder('Pose ta question !').fill('A-t-il des pouvoirs ?')
            await m.getByRole('button', { name: 'Poser la question' }).click()
            return m
        }
        simulated5xx = route
        await tab1.route(route, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Erreur serveur simulée.' }) }))
        let m = await ask()
        await sleep(800)
        const err500 = await m.locator('.modal-error').innerText().catch(() => '')
        const enabled = await m.getByRole('button', { name: 'Poser la question' }).isEnabled()
        ok(err500.includes('simulée') && enabled, 'U4', 'erreur 500 à l\'envoi : message affiché, bouton de nouveau actif', { err500, enabled })
        await tab1.unroute(route)
        await tab1.route(route, (r) => r.abort('internetdisconnected'))
        await m.getByRole('button', { name: 'Poser la question' }).click()
        await sleep(800)
        const errNet = await m.locator('.modal-error').innerText().catch(() => '')
        ok(errNet.length > 0, 'U4', 'coupure réseau à l\'envoi : un message d\'erreur s\'affiche', errNet)
        await tab1.unroute(route)
        await tab1.route(route, async (r) => { await sleep(5000); await r.continue() })
        await m.getByRole('button', { name: 'Poser la question' }).click()
        await sleep(1000)
        const busy = await m.getByRole('button', { name: 'Poser la question' }).isDisabled()
        ok(busy, 'U2', 'serveur lent : le bouton est désactivé pendant l\'envoi (pas de double envoi)')
        await sleep(5500)
        const done = (await state(ctx, gameId)).actions.filter((a) => a.player?.id === C.id && a.round_id === st.current_round.id).length
        ok(done === 1 && !(await tab1.locator('.modal.show').count()), 'U2', 'réponse lente puis succès : une seule question enregistrée, fenêtre fermée', { done })
        await tab1.unroute(route)
    } else {
        observe('U4', 'erreurs à l\'envoi non testées : ce n\'était pas le tour du joueur du navigateur')
    }

    // X4 : session expirée (401) pendant la partie
    await tab1.route(/\/api\/games\/\d+$/, (r) => r.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"Non authentifié."}' }))
    await tab1.getByRole('button', { name: /Rafraîchir/ }).click()
    const toLogin = await tab1.waitForURL(/\/connexion/, { timeout: 8000 }).then(() => true, () => false)
    ok(toLogin, 'X4', 'jeton refusé (401) en pleine partie : renvoi vers la connexion')
    await adminEnd(gameId)
    await context.close()
    for (const b of s.bots) if (b.rt && !b.rt.closed) b.rt.close()
}

// ─── N7 (U1) : responsive, débordements, captures ───────────────────────────

const VIEWPORTS = [
    [320, 640], [360, 800], [390, 844], [768, 1024], [1366, 768], [1920, 1080], [844, 390],
]

async function measure(page) {
    return page.evaluate(() => {
        const vw = window.innerWidth
        const offenders = []
        for (const el of document.querySelectorAll('body *')) {
            const r = el.getBoundingClientRect()
            if (!r.width || !r.height) continue
            const cs = getComputedStyle(el)
            if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue
            if (r.right <= vw + 1 && r.left >= -1) continue
            let p = el.parentElement
            let clipped = false
            while (p && p !== document.body) {
                if (getComputedStyle(p).overflowX !== 'visible') { clipped = true; break }
                p = p.parentElement
            }
            if (!clipped) offenders.push(`${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : ''} [${Math.round(r.left)}→${Math.round(r.right)}]`)
        }
        return { vw, scrollWidth: document.documentElement.scrollWidth, offenders: offenders.slice(0, 4) }
    })
}

async function n7() {
    // Salon de 4 avec un pseudo piégé, partie jouée par étapes
    const s = await setupRoom(ctx, 3, 'n7h')
    const htmlName = `<i>${ctx.tag}</i>`
    const evil = new Bot(ctx, 'x')
    evil.pseudo = htmlName
    const j = await api.post('/rooms/join', { body: { pseudo: htmlName, code: s.room.code } })
    if (j.status === 200) {
        evil.setId(j.data.player.id)
        await present(evil, s)
    }
    const all = j.status === 200 ? [...s.bots, evil] : s.bots
    const host = s.host
    const guest = s.guests[0]
    const { context } = await newPlayerContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    const hp = await context.newPage()
    watch(hp, 'N7-hôte')
    const { context: c2 } = await newPlayerContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    const gp = await c2.newPage()
    watch(gp, 'N7-invité')
    await openAs(hp, await identity(host), { roomId: s.room.id, gameCode: s.room.code, playerId: host.id, hostId: host.id, isHost: true, gameId: null }, '/rooms')
    await openAs(gp, await identity(guest), { roomId: s.room.id, gameCode: s.room.code, playerId: guest.id, hostId: host.id, isHost: false, gameId: null }, '/rooms')
    await hp.locator('.player-token').nth(all.length - 1).waitFor({ timeout: 10_000 })
    if (j.status === 200) {
        const raw = await hp.locator('.player-token__name', { hasText: htmlName }).count()
        const tag = await hp.locator('.player-token__name i').count()
        ok(raw === 1 && tag === 0, 'S3', 'pseudo contenant du HTML affiché en texte dans le salon', { raw, tag })
    }
    const report = []
    const sweep = async (page, screen, ready) => {
        for (const [w, h] of VIEWPORTS) {
            step = `${screen} ${w}×${h}`
            await page.setViewportSize({ width: w, height: h })
            await page.reload()
            try {
                await ready(page)
            } catch (e) {
                await shot(page, `n7-echec-${screen}-${w}x${h}`)
                throw new Error(`${screen} ${w}×${h} : ${e.message.split('\n')[0]}`)
            }
            await sleep(400)
            const m = await measure(page)
            report.push({ screen, size: `${w}×${h}`, overflow: m.scrollWidth - m.vw, offenders: m.offenders })
            if ([360, 1366, 844].includes(w)) await shot(page, `n7-${screen}-${w}x${h}`)
        }
        await page.setViewportSize({ width: 390, height: 844 })
        step = ''
    }
    await sweep(hp, 'salon-hote', (p) => p.locator('.player-token').first().waitFor({ timeout: 10_000 }))
    await readyAll(s.room.id, all)
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: host.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    s.gameId = gameId
    await hp.waitForURL(/\/game\//, { timeout: 10_000 })
    await gp.waitForURL(/\/game\//, { timeout: 10_000 })
    await sweep(gp, 'vote', (p) => p.getByText('Je le connais').first().waitFor({ state: 'attached', timeout: 10_000 }))
    for (const b of all) await vote(gameId, b)
    await sweep(hp, 'mon-tour', (p) => p.getByRole('button', { name: /Poser une question/ }).waitFor({ state: 'attached', timeout: 15_000 }))
    await sweep(gp, 'attente', (p) => p.locator('.actions-section, .round-page').first().waitFor({ state: 'attached', timeout: 15_000 }).then(() => p.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})))
    await hp.getByRole('button', { name: /Poser une question/ }).click()
    await sweep(hp, 'fenetre-question', async (p) => {
        if (!(await p.locator('.modal.show').count())) await p.getByRole('button', { name: /Poser une question/ }).click()
        await p.locator('.modal.show .target-chip').first().waitFor({ timeout: 8000 })
    })
    await hp.locator('.modal.show').getByRole('button', { name: 'Annuler' }).click().catch(() => {})
    const st = await state(ctx, gameId)
    await api.post('/games/:game/rounds/:round/question', { params: { game: gameId, round: st.current_round.id }, body: { player_id: host.id, target_player_id: guest.id, question: 'Est-ce que ton personnage porte une cape très longue et très colorée ?' }, expect: 200 })
    await sweep(gp, 'fenetre-reponse', (p) => p.getByText('On te pose une question').first().waitFor({ timeout: 10_000 }))
    await api.post('/games/:game/rounds/:round/actions/:action/answer', {
        params: { game: gameId, round: st.current_round.id, action: (await state(ctx, gameId)).actions.at(-1).action_id }, body: { player_id: guest.id, answer: 'yes' }, expect: 200,
    })
    await playToEnd(gameId, all)
    await sweep(gp, 'fin', (p) => p.locator('.scoreboard-row').first().waitFor({ timeout: 20_000 }))
    await api.patch('/admin/players/:player/validation', { params: { player: guest.id }, body: { validated: true }, admin: true, expect: 200 })
    await gp.evaluate(() => localStorage.removeItem('session'))
    for (const [path, screen] of [['/', 'accueil'], ['/rooms', 'hall'], ['/rules', 'regles'], ['/historique', 'historique'], ['/profil', 'profil'], ['/idees', 'idees'], ['/connexion', 'connexion']]) {
        if (screen === 'connexion') await gp.evaluate(() => localStorage.removeItem('profile'))
        await gp.goto(`${base}${path}`)
        await sweep(gp, screen, (p) => p.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {}))
    }
    const bad = report.filter((r) => r.overflow > 0)
    ok(bad.length === 0, 'U1', `aucun défilement horizontal (${report.length} mesures : ${[...new Set(report.map((r) => r.screen))].length} écrans × ${VIEWPORTS.length} tailles)`, bad)
    observe('U1', `écrans mesurés : ${[...new Set(report.map((r) => r.screen))].join(', ')}`)
    const flagged = report.filter((r) => r.offenders.length)
    if (flagged.length) observe('U1', `éléments dépassant de l'écran (sans défilement) : ${JSON.stringify(flagged.slice(0, 8))}`)
    writeFileSync(join(SHOTS, 'n7-mesures.json'), JSON.stringify(report, null, 2))
    await context.close()
    await c2.close()
    for (const b of s.bots) if (b.rt && !b.rt.closed) b.rt.close()
}


// ─── N8 : « Abandonner » la partie depuis la fenêtre « Partie en cours » ─────

async function n8({ waitLoaded = false } = {}) {
    const s = await setupRoom(ctx, 2, 'n8h')
    const C = await joinBot('n8c', s.room)
    await readyAll(s.room.id, [...s.bots, C])
    const { context } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N8')
    const seen = s.host.rt.mark()
    await openAs(page, await identity(C), { roomId: s.room.id, gameCode: s.room.code, playerId: C.id, hostId: s.host.id, isHost: false, gameId: null }, '/rooms')
    await s.host.rt.waitFor((e) => e.event === 'presence:joining' && e.data.id === C.id, { since: seen, timeout: 10_000 })
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    await s.host.sub(`game.${gameId}`)
    await page.waitForURL(/\/game\/\d+/, { timeout: 10_000 })
    if (waitLoaded) await page.getByText('Je le connais').first().waitFor({ state: 'attached', timeout: 10_000 })
    await page.goBack()
    await sleep(3000)
    const inGame = s.host.rt.log.filter((e) => e.channel === `game.${gameId}` && e.event.startsWith('presence:') && e.data.id === C.id).map((e) => e.event.split(':')[1])
    const pageOn = await page.evaluate(() => location.pathname)
    observe('N8', `${waitLoaded ? 'retour APRÈS chargement' : 'retour PENDANT le chargement'} : page ${pageOn}, présence dans game.${gameId} vue par l'hôte : ${inGame.join(' → ') || 'aucune'}`)
    ok(inGame.length === 0 || inGame.at(-1) === 'leaving', 'N8b', `${waitLoaded ? 'retour après chargement' : 'retour pendant le chargement'} : plus abonné à la partie une fois la page quittée`, inGame)
    const modal = page.locator('.modal.show')
    await modal.getByRole('button', { name: /Abandonner/ }).click()
    const confirm = modal.getByRole('button', { name: /Quitter la partie/ })
    const asked = await confirm.waitFor({ timeout: 5000 }).then(() => true, () => false)
    ok(asked, 'N8', '« Abandonner » demande une confirmation (binôme éliminé, 0 point)')
    if (asked) await confirm.click()
    await modal.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await sleep(500)
    for (const b of s.bots) await vote(gameId, b).catch(() => {})
    const st = await state(ctx, gameId)
    const mine = st.players.find((p) => p.id === C.id)
    ok(!!mine?.is_excluded && (st.characters_confirmed || st.status === 'finished'), 'N8', '« Abandonner » : le joueur quitte la partie (exclu), elle ne l\'attend plus',
        { exclu: mine?.is_excluded, vote_clos: st.characters_confirmed, statut: st.status })
    const presence = s.host.rt.log.filter((e) => e.event.startsWith('presence:') && e.data.id === C.id).map((e) => `${e.channel} ${e.event.split(':')[1]}`)
    observe('N8', `présence du joueur vue par l'hôte : ${presence.join(' → ')}`)
    const create = page.getByRole('button', { name: /Créer une partie/ })
    const canCreate = await create.isVisible().catch(() => false)
    if (canCreate) {
        const resp = page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/rooms$/.test(new URL(r.url()).pathname), { timeout: 8000 }).catch(() => null)
        await create.click()
        const r = await resp
        observe('N8', `après « Abandonner », créer un nouveau salon → ${r?.status() ?? 'aucune requête'}`)
    }
    const excl = await api.post('/games/:game/players/:player/exclude', { params: { game: gameId, player: C.id }, body: { player_id: s.host.id } })
    observe('N8', `l'hôte tente d'exclure le joueur parti → ${excl.status} « ${excl.data?.message} »`)
    await shot(page, 'n8-apres-abandon')
    await adminEnd(gameId)
    await context.close()
    for (const b of s.bots) if (b.rt && !b.rt.closed) b.rt.close()
}

// ─── Exécution ───────────────────────────────────────────────────────────────

// ─── N9 (R5 / QA-15) : mot de passe posé depuis le salon ─────────────────────
// Le serveur ferme les connexions ouvertes avec l'ancien jeton (4001) : la page
// qui l'a posé doit revenir aussitôt avec le nouveau, sans attendre la reprise
// de secours (5 s), et continuer à recevoir les events du salon.

async function n9() {
    const s = await setupRoom(ctx, 2, 'n9h')
    const { context } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N9')
    await page.goto(`${base}/rooms`)
    await page.getByRole('button', { name: /Rejoindre une partie/ }).click()
    const modal = page.locator('.modal.show')
    await modal.getByPlaceholder('Entrez votre nom').fill(ctx.pseudo('n9p'))
    await modal.getByPlaceholder('Entrez le code').fill(s.room.code)
    await modal.getByRole('button', { name: 'Rejoindre' }).click()
    const prompt = page.locator('.modal.show').filter({ hasText: 'Protéger ton profil' })
    await prompt.waitFor({ timeout: 10_000 })
    // Fin des transitions (la fenêtre « Rejoindre » sort en fondu) : WebKit perd une saisie faite pendant
    await page.locator('.modal', { hasText: 'Rejoindre une partie' }).waitFor({ state: 'hidden', timeout: 5000 })
    await sleep(500)
    const me = await page.evaluate(() => JSON.parse(localStorage.getItem('profile')).player.id)
    ctx.created.players.add(me)
    await s.host.rt.waitFor((e) => e.event === 'presence:joining' && e.data.id === me, { timeout: 10_000 })
    const seen = s.host.rt.mark()
    await prompt.getByPlaceholder('Mot de passe (6 caractères min.)').fill('qa-secret-9')
    await prompt.getByPlaceholder('Confirme le mot de passe').fill('qa-secret-9')
    const protect = prompt.getByRole('button', { name: /Protéger/ })
    const diag = { modales: await page.locator('.modal.show').count(), desactive: await protect.isDisabled(), visible: await protect.isVisible(), champ: await prompt.getByPlaceholder('Mot de passe (6 caractères min.)').inputValue() }
    if (diag.modales !== 1 || diag.desactive || !diag.visible) observe('N9', `avant « Protéger » : ${JSON.stringify(diag)}`)
    await shot(page, 'n9-avant-proteger')
    await protect.click({ timeout: 10_000 })
    const back = await s.host.rt.waitFor((e) => e.event === 'presence:joining' && e.data.id === me, { since: seen, timeout: 4000 }).then(() => true, () => false)
    const left = s.host.rt.log.slice(seen).filter((e) => e.event === 'presence:leaving' && e.data.id === me).length
    ok(left === 1 && back, 'R5', 'mot de passe posé depuis le salon : ancienne connexion fermée, la page revient aussitôt avec son nouveau jeton', { leaving: left, retour: back })
    await api.patch('/rooms/:room/ready', { params: { room: s.room.id }, body: { player_id: s.host.id, ready: true }, expect: 200 })
    const hostReady = await page.locator('.player-token.is-ready', { hasText: s.host.pseudo }).waitFor({ timeout: 5000 }).then(() => true, () => false)
    const lost = await page.getByText('Connexion WebSocket perdue').count()
    ok(hostReady && lost === 0, 'R5', 'après la pose du mot de passe, la page reçoit toujours les events du salon, sans erreur de connexion', { pret_affiche: hostReady, erreur: lost > 0 })
    await shot(page, 'n9-mot-de-passe')
    await context.close()
    for (const b of s.bots) if (b.rt && !b.rt.closed) b.rt.close()
}

// ─── N11 (A8 / QA-09) : hôte parti du salon, le premier arrivé mène à sa place ─

async function n11() {
    const s = await setupRoom(ctx, 1, 'n11h')
    const D = await joinBot('n11d', s.room) // 2e arrivé : c'est la page
    const others = [await joinBot('n11e', s.room), await joinBot('n11f', s.room)]
    for (const b of others) await present(b, s)
    const { context } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N11')
    const seen = s.host.rt.mark()
    await openAs(page, await identity(D), { roomId: s.room.id, gameCode: s.room.code, playerId: D.id, hostId: s.host.id, isHost: false, gameId: null }, '/rooms')
    await s.host.rt.waitFor((e) => e.event === 'presence:joining' && e.data.id === D.id, { since: seen, timeout: 10_000 })
    await readyAll(s.room.id, [s.host, D, ...others])
    s.host.disconnect()
    await sleep(5000)
    const early = await page.locator('.delegate-hint').isVisible().catch(() => false)
    await page.locator('.delegate-hint').waitFor({ timeout: 45_000 })
    const remove = page.locator('.player-token', { hasText: s.host.pseudo }).locator('.player-token__kick')
    const blocked = await page.locator('.start-blocked').innerText().catch(() => '')
    const offered = await remove.isVisible()
    ok(!early && offered && /hors ligne/.test(blocked), 'QA-09', 'hôte hors ligne depuis 30 s : la page du premier arrivé propose de retirer l\'absent, le lancement attend son départ',
        { avant_30s: early, retirer: offered, lancement: blocked })
    await shot(page, 'n11-delegue')
    await remove.click()
    // Nom accessible = glyphe de l'icône + texte : « Retirer » seul, pas « Retirer et verrouiller »
    await page.locator('.modal.show').getByRole('button', { name: /Retirer$/ }).click()
    const crowned = await page.locator('.player-token', { hasText: D.pseudo }).locator('.player-token__crown').waitFor({ timeout: 8000 }).then(() => true, () => false)
    const play = page.getByRole('button', { name: /Démarrer la partie/ })
    await play.waitFor({ timeout: 8000 })
    await page.waitForFunction(() => !document.querySelector('.play-btn')?.disabled, null, { timeout: 8000 }).catch(() => {})
    await play.click()
    const started = await page.waitForURL(/\/game\/\d+/, { timeout: 10_000 }).then(() => true, () => false)
    const gameId = started ? Number(new URL(page.url()).pathname.match(/game\/(\d+)/)[1]) : null
    if (gameId) ctx.created.games.add(gameId)
    ok(crowned && started, 'QA-09', 'retirer l\'hôte absent : le joueur devient hôte et lance la partie depuis sa page', { couronne: crowned, partie: gameId })
    if (gameId) await adminEnd(gameId)
    await context.close()
    for (const b of others) if (b.rt && !b.rt.closed) b.rt.close()
}

// ─── N12 (H2 / QA-02) : vote bloqué par un absent, l'hôte l'exclut ───────────

async function n12() {
    const s = await setupRoom(ctx, 5, 'n12h') // 2 binômes + orphelin : la partie survit à l'exclusion
    const [H] = s.bots
    const gone = s.bots[4]
    const { context } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N12')
    await openAs(page, await identity(H), { roomId: s.room.id, gameCode: s.room.code, playerId: H.id, hostId: H.id, isHost: true, gameId: null }, '/rooms')
    await page.locator('.player-token').nth(4).waitFor({ timeout: 10_000 })
    await readyAll(s.room.id, s.bots)
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: H.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    await page.waitForURL(/\/game\/\d+/, { timeout: 10_000 })
    gone.disconnect() // ferme son navigateur pendant le vote
    for (const b of s.bots.filter((x) => x !== gone)) await vote(gameId, b)
    const banner = page.locator('.vote-absent-banner')
    await banner.waitFor({ timeout: 15_000 })
    const button = banner.getByRole('button', { name: /Exclure/ })
    const waiting = await button.isDisabled()
    await shot(page, 'n12-vote-en-attente')
    await page.waitForFunction(() => document.querySelector('.vote-absent-banner .afk-exclude')?.disabled === false, null, { timeout: 45_000 })
    await button.click()
    await page.locator('.modal.show').getByRole('button', { name: /Exclure/ }).click()
    let st = await state(ctx, gameId)
    for (let i = 0; i < 16 && !st.characters_confirmed && st.status !== 'finished'; i++) {
        await sleep(500)
        st = await state(ctx, gameId)
    }
    const excluded = !!st.players.find((p) => p.id === gone.id)?.is_excluded
    ok(waiting && excluded && st.characters_confirmed, 'QA-02', 'vote bloqué par un absent : la page de l\'hôte propose de l\'exclure après 30 s, puis le vote se conclut',
        { attente_30s: waiting, exclu: excluded, vote_clos: st.characters_confirmed, statut: st.status })
    await adminEnd(gameId)
    await context.close()
    closeAll(s)
}

// ─── N13 (H9 / QA-04, C10 / QA-10) : délégué en partie, joueur inactif ───────

async function n13() {
    const s = await setupRoom(ctx, 1, 'n13h')
    const P = await joinBot('n13p', s.room) // 2e id : premier dans l'ordre de passage après l'hôte
    const others = [await joinBot('n13e', s.room), await joinBot('n13f', s.room)]
    for (const b of others) await present(b, s)
    const { context } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N13')
    const seen = s.host.rt.mark()
    await openAs(page, await identity(P), { roomId: s.room.id, gameCode: s.room.code, playerId: P.id, hostId: s.host.id, isHost: false, gameId: null }, '/rooms')
    await s.host.rt.waitFor((e) => e.event === 'presence:joining' && e.data.id === P.id, { since: seen, timeout: 10_000 })
    const all = [s.host, P, ...others]
    await readyAll(s.room.id, all)
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    const gameCh = `game.${gameId}`
    for (const b of [s.host, ...others]) await b.sub(gameCh)
    await page.waitForURL(/\/game\/\d+/, { timeout: 10_000 })
    for (const b of all) await vote(gameId, b)
    let st = await state(ctx, gameId)
    for (let i = 0; i < 10 && !st.current_round; i++) {
        await sleep(300)
        st = await state(ctx, gameId)
    }
    if (st.current_round?.current_player_id !== s.host.id) {
        observe('N13', `tour 1 à ${st.current_round?.current_player_id}, pas à l'hôte ${s.host.id} : scénario non joué`)
        await adminEnd(gameId)
        await context.close()
        for (const b of others) if (b.rt && !b.rt.closed) b.rt.close()
        return
    }

    // QA-04 : l'hôte, dont c'est le tour, ferme son navigateur
    s.host.disconnect()
    const pause = page.locator('.info-banner--afk', { hasText: 'Partie en pause' })
    await pause.waitFor({ timeout: 15_000 })
    const skip = pause.getByRole('button', { name: /Passer son tour/ })
    await page.waitForFunction(() => document.querySelector('.afk-skip')?.disabled === false, null, { timeout: 45_000 })
    const hint = await pause.innerText()
    await shot(page, 'n13-delegue')
    await skip.click()
    for (let i = 0; i < 16 && st.current_round?.current_player_id === s.host.id; i++) {
        await sleep(500)
        st = await state(ctx, gameId)
    }
    ok(/tu décides à sa place/.test(hint) && st.current_round?.current_player_id !== s.host.id, 'QA-04',
        'hôte déconnecté pendant son tour : après 30 s, la page du premier joueur connecté passe son tour à sa place', { tour: st.current_round?.current_player_id, texte: hint.slice(0, 160) })

    // QA-10 : la cible d'une question, connectée, ne répond jamais
    const [idle] = others
    const cur = st.current_round?.current_player_id
    if (cur !== P.id) {
        observe('N13', `après le passage, tour de ${cur} (attendu : la page ${P.id}) : QA-10 non joué`)
    } else {
        await api.post('/games/:game/rounds/:round/question', {
            params: { game: gameId, round: st.current_round.id }, body: { player_id: P.id, target_player_id: idle.id, question: 'Est-il toujours là ?' }, expect: 200,
        })
        const slow = page.locator('.idle-banner')
        const shown = await slow.waitFor({ timeout: 200_000 }).then(() => true, () => false)
        await shot(page, 'n13-au-ralenti')
        if (shown) {
            await slow.getByRole('button', { name: /Exclure/ }).click()
            await page.locator('.modal.show').getByRole('button', { name: /Exclure/ }).click()
            await sleep(1500)
        }
        st = await state(ctx, gameId)
        const excluded = !!st.players.find((p) => p.id === idle.id)?.is_excluded
        ok(shown && excluded, 'QA-10', 'joueur connecté qui ne répond plus depuis 3 min : la page de celui qui décide propose de l\'exclure', { bandeau: shown, exclu: excluded })
    }
    await adminEnd(gameId)
    await context.close()
    for (const b of others) if (b.rt && !b.rt.closed) b.rt.close()
}

// ─── N14 (D4 / E3) : autre profil ouvert dans le même navigateur ; ex æquo ───

async function n14() {
    const s = await setupRoom(ctx, 2, 'n14h')
    const A = await joinBot('n14a', s.room)
    await readyAll(s.room.id, [...s.bots, A])
    await present(A, s)
    const gameId = (await api.post('/rooms/:room/start', { params: { room: s.room.id }, body: { player_id: s.host.id }, expect: 201 })).data.game_id
    ctx.created.games.add(gameId)
    A.rt.close()
    for (const b of [...s.bots, A]) await vote(gameId, b)
    const { context } = await newPlayerContext()
    const tab1 = await context.newPage()
    watch(tab1, 'N14-A')
    await openAs(tab1, await identity(A), { roomId: s.room.id, gameCode: s.room.code, playerId: A.id, hostId: s.host.id, isHost: false, gameId }, `/game/${gameId}`)
    await tab1.getByText(/À toi de deviner|Question ou accusation/).first().waitFor({ timeout: 10_000 })

    // Le tour passe à A (dernier id) : les bots s'interrogent
    let st = await state(ctx, gameId)
    for (let i = 0; i < 3 && st.current_round.current_player_id !== A.id; i++) {
        const cur = st.current_round.current_player_id
        const target = st.players.find((p) => p.id !== cur && p.id !== A.id)
        const q = await api.post('/games/:game/rounds/:round/question', { params: { game: gameId, round: st.current_round.id }, body: { player_id: cur, target_player_id: target.id, question: 'Pour passer le tour ?' }, expect: 200 })
        await api.post('/games/:game/rounds/:round/actions/:action/answer', { params: { game: gameId, round: st.current_round.id, action: q.data.action.id }, body: { player_id: target.id, answer: 'yes' }, expect: 200 })
        st = await state(ctx, gameId)
    }
    await tab1.getByRole('button', { name: /Poser une question/ }).waitFor({ timeout: 10_000 })

    // D4 : dans un second onglet du même navigateur, on se déconnecte puis on ouvre un autre profil
    const tab2 = await context.newPage()
    watch(tab2, 'N14-B')
    await tab2.goto(`${base}/profil`)
    await tab2.getByRole('button', { name: /Se déconnecter/ }).click()
    await tab2.waitForURL((u) => !u.pathname.endsWith('/profil'), { timeout: 8000 })
    await tab2.goto(`${base}/connexion`)
    await tab2.getByPlaceholder('Ton pseudo').fill(ctx.pseudo('n14b'))
    await tab2.locator('.login-card form button[type=submit]').click()
    await tab2.waitForURL(/\/profil/, { timeout: 8000 }).catch(() => {})
    const idB = await tab2.evaluate(() => JSON.parse(localStorage.getItem('profile') ?? 'null')?.player?.id ?? null)
    if (idB) ctx.created.players.add(idB)

    // L'onglet de A, toujours ouvert sur la partie : il le dit, et A passe hors ligne
    const notice = await tab1.getByText('Autre profil ouvert').first().waitFor({ timeout: 8000 }).then(() => true, () => false)
    const text = notice ? await tab1.locator('.modal.show').innerText().catch(() => '') : ''
    await sleep(1500)
    const members = await s.host.rt.subscribe(`game.${gameId}`).catch(() => null)
    const aOnline = Array.isArray(members) ? members.some((x) => x.id === A.id) : null
    ok(notice && aOnline === false && text.includes(A.pseudo),
        'D4', 'autre profil ouvert dans un second onglet : la page de la partie l\'explique et le joueur passe hors ligne pour les autres',
        { fenetre: notice, a_en_ligne: aOnline, texte: text.slice(0, 160) })
    await shot(tab1, 'n14-autre-profil')
    // « Reprendre en tant que A » : connexion préremplie, l'autre profil quitte le navigateur
    await tab1.locator('.modal.show').getByRole('button', { name: /Reprendre en tant que/ }).click()
    const toLogin = await tab1.waitForURL(/\/connexion/, { timeout: 8000 }).then(() => true, () => false)
    const prefilled = toLogin ? await tab1.getByPlaceholder('Ton pseudo').inputValue().catch(() => '') : ''
    const left = await tab1.evaluate(() => localStorage.getItem('profile'))
    ok(toLogin && prefilled === A.pseudo && left === null, 'D4', '« Reprendre » : page de connexion préremplie avec le pseudo du joueur, l\'autre profil est déconnecté du navigateur',
        { connexion: toLogin, pseudo: prefilled === A.pseudo, profil_restant: left !== null })
    await tab2.close()

    // E3 : partie arrêtée au premier round, tous à égalité : écran de fin
    await adminEnd(gameId)
    await openAs(tab1, await identity(A), { roomId: s.room.id, gameCode: s.room.code, playerId: A.id, hostId: s.host.id, isHost: false, gameId }, `/game/${gameId}`)
    await tab1.locator('.scoreboard-row').first().waitFor({ timeout: 20_000 })
    const rows = await tab1.locator('.scoreboard-row').evaluateAll((els) => els.map((el) => ({
        rang: el.querySelector('.scoreboard-rank')?.textContent.trim(),
        score: el.querySelector('.scoreboard-score')?.textContent.trim(),
        rounds: [...el.querySelectorAll('.stat-chip')].map((c) => c.textContent.trim()).find((t) => /round/.test(t)),
    })))
    const tiedApart = rows.some((r, i) => rows.some((o, j) => j !== i && o.score === r.score && o.rang !== r.rang))
    ok(rows.length === 3 && !tiedApart, 'E3', 'écran de fin : des joueurs à égalité de points ont le même rang (comme au classement)', rows)
    // Chacun a 1 point et a survécu à 1 round : singulier attendu (audit O9, O10)
    ok(rows.length === 3 && rows.every((r) => r.score === '1 pt' && /\b1 round$/.test(r.rounds ?? '')), 'O9/O10', 'écran de fin : « 1 pt » et « 1 round » au singulier', rows)
    await shot(tab1, 'n14-ex-aequo')
    await context.close()
    for (const b of s.bots) if (b.rt && !b.rt.closed) b.rt.close()
}

// ─── N15 : retour d'une autre application, réseau pas encore réveillé ────────
// Le hall s'ouvre pendant que l'API est injoignable : la partie ne doit pas être
// oubliée. Elle est proposée dès que le serveur répond, sinon au premier appui
// sur « Rejoindre » / « Créer ».

async function n15() {
    const s = await setupRoom(ctx, 4, 'n15h') // 5 joueurs : la partie survit à un abandon
    const C = await joinBot('n15c', s.room)
    await present(C, s)
    const gameId = await startGame(ctx, { ...s, bots: [...s.bots, C] })
    C.disconnect()
    const session = { roomId: s.room.id, gameCode: s.room.code, playerId: C.id, hostId: s.host.id, isHost: false, gameId }
    const id = await identity(C)

    const { context } = await newPlayerContext()
    const page = await context.newPage()
    watch(page, 'N15')
    // null : normal ; abort : réseau coupé ; hang : requête qui ne répond jamais
    let network = null
    let createdRooms = 0
    await page.route(/\/binome\/api\/(games|rooms|profile)/, (route) => {
        if (route.request().method() === 'POST' && /\/api\/rooms$/.test(new URL(route.request().url()).pathname)) createdRooms++
        if (network === 'abort') return route.abort('internetdisconnected')
        if (network === 'hang') return undefined
        return route.continue()
    })
    const dialog = page.locator('.modal.show', { hasText: 'Tu as une partie en cours' })
    const join = page.getByRole('button', { name: /Rejoindre une partie/ })
    const create = page.getByRole('button', { name: /Créer une partie/ })
    const shown = (timeout) => dialog.waitFor({ timeout }).then(() => true, () => false)

    // Coupure brève : proposée sans rien toucher
    network = 'abort'
    await openAs(page, id, session, '/rooms')
    await join.waitFor({ timeout: 10_000 })
    await sleep(1000)
    const early = await dialog.isVisible()
    network = null
    ok(!early && await shown(8000), 'N15a', 'réseau revenu juste après l\'ouverture du hall : « Partie en cours » s\'affiche toute seule')

    // Coupure plus longue que les relances : l'appui sur « Rejoindre » vérifie
    network = 'abort'
    await openAs(page, id, session, '/rooms')
    await join.waitFor({ timeout: 10_000 })
    await sleep(7000)
    createdRooms = 0
    await create.click()
    const told = await page.locator('.page-alert', { hasText: 'Serveur injoignable' }).waitFor({ timeout: 8000 }).then(() => true, () => false)
    ok(told && createdRooms === 0, 'N15b', 'serveur toujours injoignable : « Créer une partie » le dit et ne crée pas de salon', { message: told, salons: createdRooms })
    network = null
    await join.click()
    const viaJoin = await shown(8000)
    ok(viaJoin, 'N15b', '« Rejoindre une partie » : propose la partie en cours au lieu de demander un code')
    await shot(page, 'n15-rejoindre')
    if (viaJoin) {
        await dialog.getByRole('button', { name: /Reprendre la partie/ }).click()
        const back = await page.getByText('Je le connais').first().waitFor({ timeout: 10_000 }).then(() => true, () => false)
        ok(back, 'N15b', '« Reprendre la partie » : le joueur est de retour dans sa partie')
    }

    // Requête restée sans réponse, puis « Créer » : pas de second salon
    network = 'hang'
    await openAs(page, id, session, '/rooms')
    await join.waitFor({ timeout: 10_000 })
    await sleep(1000)
    network = null
    createdRooms = 0
    await create.click()
    const viaCreate = await shown(12_000)
    ok(viaCreate && createdRooms === 0, 'N15c', '« Créer une partie » : propose la partie en cours, sans créer de salon', { fenetre: viaCreate, salons: createdRooms })

    // Session locale perdue : retrouvée par le profil. Une fois la partie
    // abandonnée, « Rejoindre » demande de nouveau un code.
    await openAs(page, id, null, '/rooms')
    const viaProfile = await shown(8000)
    if (viaProfile) {
        await dialog.getByRole('button', { name: /Abandonner/ }).click()
        await dialog.getByRole('button', { name: /Quitter la partie/ }).click()
        await dialog.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
        await sleep(500)
    }
    const st = await state(ctx, gameId)
    const askCode = async () => {
        await join.click()
        return page.locator('.modal.show').getByPlaceholder('Entrez le code').waitFor({ timeout: 6000 }).then(() => true, () => false)
    }
    const code1 = await askCode()
    await page.reload()
    await join.waitFor({ timeout: 10_000 })
    await sleep(1000)
    const again = await dialog.isVisible()
    const code2 = !again && await askCode()
    ok(viaProfile && st.status === 'in_progress' && code1 && code2, 'N15d', 'partie abandonnée (encore en cours pour les autres) : plus proposée, « Rejoindre » demande un code',
        { proposee: viaProfile, statut: st.status, code: code1, reproposee_apres_rechargement: again, code_apres_rechargement: code2 })

    await adminEnd(gameId)
    await context.close()
    for (const b of [...s.bots, C]) if (b.rt && !b.rt.closed) b.rt.close()
}

const SCENARIOS = { n1, n2, n3, n4, n5, n6, n7, n8, n8slow: () => n8({ waitLoaded: true }), n9, n11, n12, n13, n14, n15 }
for (const name of only ?? Object.keys(SCENARIOS)) {
    console.log(`▶ ${name}`)
    const t = Date.now()
    try {
        await SCENARIOS[name]()
    } catch (e) {
        ok(false, name, `scénario interrompu : ${e.message.split('\n')[0]}`, e.message.split('\n').find((l) => /waiting for|locator\(/.test(l))?.trim())
    }
    console.log(`  ${name} : ${((Date.now() - t) / 1000).toFixed(1)} s`)
}
ok(problems.length === 0, 'JS', 'aucune erreur JavaScript ni réponse 5xx dans les pages', problems.slice(0, 8))
observe('JS', `vus depuis la page : ${unhandled.length ? unhandled.slice(0, 8).join(' ; ') : 'aucun rejet ni exception non interceptés'}`)
await browser.close()
ctx.closeAll()
for (const id of ctx.created.games) await api.delete('/admin/games/:game', { params: { game: id }, admin: true, deletion: true }).catch(() => {})
for (const id of ctx.created.players) await api.delete('/admin/players/:player', { params: { player: id }, query: { with_games: 1 }, admin: true, deletion: true }).catch(() => {})

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} vérifications navigateur conformes`)
const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)
const file = new URL(`../results/qa-browser-${ENGINE}-${stamp}.json`, import.meta.url)
writeFileSync(file, `${JSON.stringify({ results, observations, problems, shots: SHOTS }, null, 2)}\n`)
console.log(`Résultats : ${file.pathname}\nCaptures : ${SHOTS}`)
process.exit(0)
