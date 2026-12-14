#!/usr/bin/env node
// Audit QA — exécution des sondes API + WebSocket sur le serveur de TEST
// (tests/e2e/rust-stack.sh, 127.0.0.1:18101, copie de base). Jamais la production.
//
//   node tests/e2e/qa/run-qa.mjs [--only rooms,voteBlock,postEnd,blockers,gameplay,realtime,security,attribution,misc,gaps,catalog,restartDuringDraw]
//
// Écrit tests/e2e/results/qa-api-<date>.json (vérifications + observations).
// Nettoyage par ids exacts de ce qui a été créé.

import { mkdirSync, writeFileSync } from 'node:fs'
import { Context, TARGETS } from '../lib/context.mjs'
import * as probes from './api-probes.mjs'

const args = process.argv.slice(2)
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null
const ORDER = ['rooms', 'voteBlock', 'postEnd', 'blockers', 'gameplay', 'realtime', 'security', 'attribution', 'misc', 'gaps', 'catalog', 'restartDuringDraw']
const selected = only ?? ORDER

const target = TARGETS.rust()
if (!/127\.0\.0\.1:18101|localhost:18101/.test(target.baseUrl)) {
    console.error(`Refus : l'audit ne vise que le serveur de test (18101), pas ${target.baseUrl}`)
    process.exit(2)
}
const ctx = new Context(target)
ctx.observations = []
ctx.observe = (id, text) => {
    ctx.observations.push({ id, text })
    console.log(`   · [${id}] ${text}`)
}
console.log(`Audit QA → ${target.baseUrl}, étiquette « ${ctx.tag} »`)
await ctx.loginAdmin()
await ctx.openGameModes()

const timings = {}
for (const name of selected) {
    console.log(`▶ ${name}`)
    const t = Date.now()
    try {
        await probes[name](ctx)
    } catch (e) {
        ctx.check(false, `${name} interrompu : ${e.message}`)
        console.error(e.stack)
    }
    timings[name] = (Date.now() - t) / 1000
    console.log(`  ${name} : ${timings[name].toFixed(1)} s`)
}
ctx.closeAll()

const cleanup = { games: 0, players: 0 }
for (const id of ctx.created.games) {
    const r = await ctx.api.delete('/admin/games/:game', { params: { game: id }, admin: true, deletion: true })
    if (r.status === 200) cleanup.games++
}
for (const id of ctx.created.players) {
    const r = await ctx.api.delete('/admin/players/:player', { params: { player: id }, query: { with_games: 1 }, admin: true, deletion: true })
    if (r.status === 200) cleanup.players++
}
console.log(`Nettoyage : ${cleanup.games} parties, ${cleanup.players} joueurs`)

const failed = ctx.checks.filter((c) => !c.ok)
console.log(`\n${ctx.checks.length - failed.length}/${ctx.checks.length} vérifications conformes`)
for (const f of failed) console.log(`  ✗ ${f.message}\n      ${JSON.stringify(f.detail ?? '').slice(0, 400)}`)

const dir = new URL('../results/', import.meta.url)
mkdirSync(dir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)
const file = new URL(`qa-api-${stamp}.json`, dir)
writeFileSync(file, `${JSON.stringify({ target: target.baseUrl, tag: ctx.tag, timings, checks: ctx.checks, observations: ctx.observations, cleanup }, null, 2)}\n`)
console.log(`Résultats : ${file.pathname}`)
process.exit(0)
