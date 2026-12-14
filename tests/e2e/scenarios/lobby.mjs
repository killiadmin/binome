// Hors partie : transfert d'hôte, limites de joueurs (3 à 12), chat du hall, emojis joueurs.

import { Bot, everyone, marks } from '../lib/bots.mjs'
import { jpegDataUri } from '../lib/http.mjs'

export async function lobby(ctx) {
    const { api } = ctx

    // ── Transfert d'hôte, salon supprimé quand il se vide ───────────────────
    const h = new Bot(ctx, 'lh')
    const g = new Bot(ctx, 'lg')
    const c = await api.post('/rooms', { body: { pseudo: h.pseudo }, expect: 201 })
    h.setId(c.data.player.id)
    const room = c.data.room
    const j = await api.post('/rooms/join', { body: { pseudo: g.pseudo, code: room.code.toLowerCase() === room.code ? room.code : room.code }, expect: 200 })
    g.setId(j.data.player.id)
    await g.connect()
    await g.sub(`room.${room.id}`)
    const mk = marks([g])
    await api.delete('/rooms/:room/leave', { params: { room: room.id }, body: { player_id: h.id }, expect: 200 })
    const [left] = await everyone([g], `room.${room.id}`, 'player.left', { since: mk })
    ctx.check(left.data.new_host_id === g.id, 'départ de l\'hôte : l\'hôte passe au joueur suivant')
    const view = (await api.get('/rooms/:room', { params: { room: room.id }, expect: 200 })).data.room
    ctx.check(view.created_by === g.id && view.players.length === 1, 'GET /rooms : created_by mis à jour')
    // L'ancien hôte garde son profil (plus supprimé au départ) mais n'est plus dans le salon
    await ctx.refused(403, 'PATCH', '/rooms/:room/ready', { params: { room: room.id }, body: { player_id: h.id } }, 'ready d\'un joueur parti du salon')
    const last = await api.delete('/rooms/:room/leave', { params: { room: room.id }, body: { player_id: g.id }, expect: 200 })
    ctx.check(/supprimé/.test(last.data.message), 'dernier départ : salon supprimé')
    g.rt.close()

    // ── Limites de joueurs : salon de 3 à 12 places, lancement dès 3 ─────────
    const trio = ['t1', 't2', 't3'].map((n) => new Bot(ctx, n))
    await ctx.refused(422, 'POST', '/rooms', { body: { pseudo: trio[0].pseudo, max_players: 2 } }, 'salon de 2 places')
    await ctx.refused(422, 'POST', '/rooms', { body: { pseudo: trio[0].pseudo, max_players: 13 } }, 'salon de 13 places')
    const dflt = await api.post('/rooms', { body: { pseudo: ctx.pseudo('td') }, expect: 201 })
    ctx.check(dflt.data.room.max_players === 12, 'salon : 12 places par défaut', dflt.data.room)
    await api.delete('/rooms/:room/leave', { params: { room: dflt.data.room.id }, body: { player_id: dflt.data.player.id }, expect: 200 })
    const tc = await api.post('/rooms', { body: { pseudo: trio[0].pseudo, max_players: 3 }, expect: 201 })
    trio[0].setId(tc.data.player.id)
    trio[1].setId((await api.post('/rooms/join', { body: { pseudo: trio[1].pseudo, code: tc.data.room.code }, expect: 200 })).data.player.id)
    for (const b of trio.slice(0, 2)) await api.patch('/rooms/:room/ready', { params: { room: tc.data.room.id }, body: { player_id: b.id }, expect: 200 })
    await ctx.refused(422, 'POST', '/rooms/:room/start', { params: { room: tc.data.room.id }, body: { player_id: trio[0].id } }, 'lancer à 2 joueurs')

    // Un 3e joueur remplit le salon (3 places) : un 4e est refusé, la partie démarre à 3,
    // puis l'admin la supprime en cours de route
    const third = await api.post('/rooms/join', { body: { pseudo: trio[2].pseudo, code: tc.data.room.code }, expect: 200 })
    trio[2].setId(third.data.player.id)
    ctx.check(third.data.room.max_players === 3, 'join : max_players renvoyé', third.data.room)
    await ctx.refused(409, 'POST', '/rooms/join', { body: { pseudo: ctx.pseudo('t4'), code: tc.data.room.code } }, 'rejoindre un salon complet')
    await api.patch('/rooms/:room/ready', { params: { room: tc.data.room.id }, body: { player_id: trio[2].id }, expect: 200 })
    // Lancement seulement si tout le salon est connecté (audit QA-02) : le 3e est encore hors ligne
    const tcCh = `room.${tc.data.room.id}`
    for (const b of trio.slice(0, 2)) {
        await b.connect()
        await b.sub(tcCh)
    }
    await ctx.refused(409, 'POST', '/rooms/:room/start', { params: { room: tc.data.room.id }, body: { player_id: trio[0].id } }, 'lancer avec un joueur hors ligne')
    await trio[2].connect()
    await trio[2].sub(tcCh)
    const started = await api.post('/rooms/:room/start', { params: { room: tc.data.room.id }, body: { player_id: trio[0].id }, expect: 201 })
    await ctx.refused(403, 'DELETE', '/admin/games/:game', { params: { game: started.data.game_id }, admin: true }, 'supprimer une partie sans le mot de passe de suppression')
    await ctx.refused(403, 'DELETE', '/admin/games/:game', { params: { game: started.data.game_id }, admin: true, headers: { 'X-Delete-Password': 'mauvais mot de passe' } }, 'supprimer une partie avec un mauvais mot de passe')
    const del = await api.delete('/admin/games/:game', { params: { game: started.data.game_id }, admin: true, deletion: true, expect: 200 })
    ctx.check(/supprimée/.test(del.data.message), 'admin : partie en cours supprimée')
    await ctx.refused(404, 'GET', '/games/:game', { params: { game: started.data.game_id } }, 'partie supprimée')
    await ctx.refused(422, 'POST', '/rooms', { body: { pseudo: 'x' } }, 'pseudo trop court')
    await ctx.refused(422, 'POST', '/rooms/join', { body: { pseudo: ctx.pseudo('zz'), code: 'ZZZZZZ' } }, 'code de salon inexistant')
    await ctx.refused(404, 'GET', '/rooms/:room', { params: { room: 999999999 } }, 'salon inexistant')

    // ── Chat du hall : visiteur anonyme sur le canal public « lobby » ────────
    const visitor = await ctx.connect('visiteur')
    await visitor.subscribe('lobby')
    const anonId = ctx.tag.toUpperCase().replace(/[^A-Z0-9]/g, '') || 'E2E'
    let since = visitor.mark()
    const anon = await api.post('/chat/messages', { body: { body: 'Bonjour le hall', anon_id: anonId }, expect: 201 })
    ctx.check(anon.data.message.author_name === `Anonyme#${anonId}` && anon.data.message.is_anonymous === true && anon.data.message.author_key === `a:${anonId}`, 'chat : auteur anonyme dérivé côté serveur')
    await visitor.waitFor((e) => e.channel === 'lobby' && e.event === 'chat.message' && e.data.message.id === anon.data.message.id, { since, what: 'chat.message anonyme' })

    since = visitor.mark()
    const msg = await api.post('/chat/messages', { body: { body: `Venez dans ${tc.data.room.code} ! COUCOU`, player_id: trio[0].id, anon_id: 'ignored' }, expect: 201 })
    ctx.check(msg.data.message.author_name === trio[0].pseudo && msg.data.message.author_key === `p:${trio[0].id}`, 'chat : pseudo du joueur, non usurpable')
    ctx.check(JSON.stringify(msg.data.message.codes) === JSON.stringify([tc.data.room.code]), 'chat : seuls les codes de salons réels sont reconnus')
    await visitor.waitFor((e) => e.event === 'chat.message' && e.data.message.id === msg.data.message.id, { since, what: 'chat.message joueur' })
    await ctx.refused(422, 'POST', '/chat/messages', { body: { body: 'salut', anon_id: 'pas valide !' } }, 'chat : anon_id invalide')
    await ctx.refused(422, 'POST', '/chat/messages', { body: { body: '', anon_id: anonId } }, 'chat : message vide')
    await ctx.refused(422, 'POST', '/chat/messages', { body: { body: 'x'.repeat(501), anon_id: anonId } }, 'chat : message trop long')
    // Anti-spam : 20 messages / minute par auteur (ici un anonyme dédié)
    const spammer = `S${ctx.tag}`.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)
    const statuses = []
    for (let i = 0; i < 21; i++) {
        statuses.push((await api.post('/chat/messages', { body: { body: `spam ${i}`, anon_id: spammer } })).status)
    }
    ctx.check(statuses.slice(0, 20).every((s) => s === 201) && statuses[20] === 429, 'chat : 21e message de la minute → 429', statuses)
    const other = await api.post('/chat/messages', { body: { body: 'je ne suis pas le spammeur', anon_id: `${spammer.slice(0, 10)}X` } })
    ctx.check(other.status === 201, 'chat : le quota est par auteur, pas global')

    const history = (await api.get('/chat/messages', { expect: 200 })).data.messages
    ctx.check(history.some((m) => m.id === msg.data.message.id) && history.length <= 50, 'chat : historique (50 max) contient les messages')
    visitor.close()

    // ── Emojis créés par un joueur (privés / publics, migration 12) ─────────
    const [author, neighbour] = trio
    const bar = async (b) => (await api.get('/reactions', { headers: b ? { 'X-Profile-Token': api.tokens.get(b.id) } : {}, expect: 200 })).data.reactions
    // Tout joueur crée un emoji, privé par défaut ; public : profil validé seulement
    await ctx.refused(403, 'POST', '/reactions', { body: { player_id: author.id, name: 'Refusé', image: jpegDataUri('square-64.jpg'), is_public: true } }, 'emoji public créé par un profil non validé')
    const r = await api.post('/reactions', { body: { player_id: author.id, name: 'Carré', image: jpegDataUri('square-64.jpg') }, expect: 201 })
    ctx.created.reactions.add(r.data.reaction.id)
    ctx.check(r.data.reaction.created_by === author.pseudo && r.data.reaction.emoji === null && r.data.reaction.url.startsWith('/binome/api/reactions/'), 'emoji joueur : URL d\'image versionnée')
    ctx.check(r.data.reaction.is_public === false, 'emoji joueur : privé à la création')
    await ctx.refused(422, 'POST', '/reactions', { body: { player_id: author.id, name: 'Trop grand', image: jpegDataUri('square-512.jpg') } }, 'emoji > 256 px')
    await ctx.refused(422, 'POST', '/reactions', { body: { player_id: author.id, name: 'Rectangle', image: jpegDataUri('rect-80x40.jpg') } }, 'emoji non carré')
    const list = await bar(author)
    ctx.check(list.some((x) => x.id === r.data.reaction.id), 'GET /reactions : l\'emoji privé est dans la barre de son créateur')
    ctx.check(!(await bar(neighbour)).some((x) => x.id === r.data.reaction.id), 'GET /reactions : emoji privé absent de la barre des autres')
    const anonymous = await bar(null)
    ctx.check(anonymous.every((x) => x.is_public === true), 'GET /reactions sans profil : emojis publics seulement')
    const mine = (await api.get('/profile/reactions', { headers: { 'X-Profile-Token': api.tokens.get(author.id) }, expect: 200 })).data.reactions
    ctx.check(mine.length === 1 && mine[0].id === r.data.reaction.id && mine[0].is_enabled === true, 'GET /profile/reactions : mes emojis')
    await ctx.refused(401, 'GET', '/profile/reactions', {}, 'mes emojis sans profil')

    // Rendre public : le créateur seul, et seulement une fois validé
    const visibility = (b, isPublic) => ({ params: { reaction: r.data.reaction.id }, body: { player_id: b.id, is_public: isPublic } })
    await ctx.refused(403, 'PATCH', '/reactions/:reaction', visibility(author, true), 'rendre public sans profil validé')
    await ctx.refused(403, 'PATCH', '/reactions/:reaction', visibility(neighbour, false), 'changer l\'emoji d\'un autre')
    await api.patch('/admin/players/:player/validation', { params: { player: author.id }, body: { validated: true }, admin: true, expect: 200 })
    const pub = await api.patch('/reactions/:reaction', { ...visibility(author, true), expect: 200 })
    ctx.check(pub.data.reaction.is_public === true, 'emoji rendu public par son créateur validé')
    ctx.check((await bar(neighbour)).some((x) => x.id === r.data.reaction.id), 'GET /reactions : emoji public dans la barre des autres')
    const back = await api.patch('/reactions/:reaction', { ...visibility(author, false), expect: 200 })
    ctx.check(back.data.reaction.is_public === false && !(await bar(neighbour)).some((x) => x.id === r.data.reaction.id), 'emoji redevenu privé : retiré de la barre des autres')
    const admin = await api.patch('/admin/reactions/:reaction', { params: { reaction: r.data.reaction.id }, body: { is_public: true }, admin: true, expect: 200 })
    ctx.check(admin.data.reaction.is_public === true, 'admin : rendre un emoji public')
    await ctx.refused(404, 'PATCH', '/reactions/:reaction', { params: { reaction: 999999999 }, body: { player_id: author.id, is_public: false } }, 'emoji inexistant')
    const firstImage = list.findIndex((x) => x.emoji === null)
    ctx.check(firstImage === -1 || list.slice(firstImage).every((x) => x.emoji === null), 'GET /reactions : Unicode d\'abord, puis images')
    const signed = Object.fromEntries(new URL(r.data.reaction.url, 'http://x').searchParams)
    const image = await api.get('/reactions/:reaction/image', { params: { reaction: r.data.reaction.id }, query: signed, raw: true, expect: 200 })
    ctx.check(image.data.contentType.startsWith('image/jpeg'), 'image d\'emoji servie en JPEG')
    await ctx.refused(404, 'GET', '/reactions/:reaction/image', { params: { reaction: r.data.reaction.id }, raw: true }, 'image d\'emoji sans signature')

    for (const b of trio) await api.delete('/rooms/:room/leave', { params: { room: tc.data.room.id }, body: { player_id: b.id }, expect: 200 })
}
