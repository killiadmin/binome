//! Salons : création, arrivée, prêt, réglages, départ.

use rand::RngExt;
use rusqlite::Transaction;
use serde_json::{json, Value};

use crate::clock::{self, now_db};
use crate::db::Q;
use crate::error::{AppError, AppResult};
use crate::http::input::{Input, V};
use crate::realtime::hub::Event;
use crate::services::common::*;
use crate::services::profile;
use crate::services::{Events, Followup, Out};

const PSEUDO_MESSAGES: &[(&str, &str)] = &[
    ("pseudo.required", "Le pseudo est requis."),
    ("pseudo.min", "Le pseudo doit faire au moins 2 caractères."),
    ("pseudo.max", "Le pseudo ne peut pas dépasser 20 caractères."),
];

pub(crate) fn room_channel(id: i64) -> String {
    format!("room.{id}")
}

/// Le joueur n'est plus membre du salon (exclu, parti, retiré par l'admin) : ses
/// connexions quittent le canal du salon et celui de sa partie en cours, ouvert aux
/// membres, après la diffusion des events. L'autorisation n'étant vérifiée qu'à
/// l'abonnement, il recevrait sinon la suite. Les appelants ont vérifié qu'il n'a
/// pas de place dans cette partie (il y garderait son accès de joueur).
pub(crate) fn evictions(room_id: i64, game_id: Option<i64>, player_id: i64) -> Vec<Followup> {
    let mut out = vec![Followup::Evict { channel: room_channel(room_id), player_id }];
    if let Some(g) = game_id {
        out.push(Followup::Evict { channel: crate::services::game::game_channel(g), player_id });
    }
    out
}

/// Joueur par pseudo (comparaison insensible casse / accents), créé au besoin.
/// L'hôte du salon, ou à sa place le délégué (audit QA-09) : quand aucune partie
/// n'est en cours et que l'hôte est absent du salon depuis HOST_GRACE_SECONDS, le
/// premier membre connecté dans l'ordre d'arrivée. Renvoie `true` pour le délégué.
/// Sinon 403 `not_host`.
pub(crate) fn assert_leader(c: &impl Q, env: &Env, room: &Room, actor: i64, not_host: &str) -> AppResult<bool> {
    if room.created_by == actor {
        return Ok(false);
    }
    if current_game_id(c, room.id)?.is_none() {
        let members: Vec<i64> = room_players(c, room.id)?.into_iter().map(|p| p.0).collect();
        if host_delegate(env, &room_channel(room.id), Some(room.created_by), &members) == Some(actor) {
            return Ok(true);
        }
    }
    Err(AppError::forbidden(not_host))
}

/// Délai d'absence d'un membre avant que le délégué puisse le retirer du salon.
fn away_long_enough(env: &Env, room_id: i64, player_id: i64) -> bool {
    env.hub
        .offline_for(&room_channel(room_id), player_id)
        .is_some_and(|d| d >= std::time::Duration::from_secs(HOST_GRACE_SECONDS))
}

/// Double envoi de « Créer » (audit QA-11, A6/H6) : délai pendant lequel une
/// création identique du même joueur renvoie le salon qu'il vient de créer.
const DUPLICATE_ROOM_SECONDS: i64 = 5;

fn first_or_create_player(tx: &Transaction, pseudo: &str) -> AppResult<Player> {
    if let Some(p) = tx.opt("SELECT id, pseudo FROM players WHERE pseudo = ?1", [pseudo], |r| Ok(Player { id: r.get(0)?, pseudo: r.get(1)? }))? {
        return Ok(p);
    }
    let now = now_db();
    let id = tx.insert("INSERT INTO players (pseudo, created_at, updated_at) VALUES (?1, ?2, ?2)", (pseudo, &now))?;
    Ok(Player { id, pseudo: pseudo.to_string() })
}

/// Un pseudo = un joueur : refusé s'il est connecté ailleurs (présence en mémoire).
pub(crate) fn pseudo_in_use(tx: &Transaction, env: &Env, pseudo: &str) -> AppResult<()> {
    let Some(p) = tx.opt("SELECT id, pseudo FROM players WHERE pseudo = ?1", [pseudo], |r| Ok(Player { id: r.get(0)?, pseudo: r.get(1)? }))? else {
        return Ok(());
    };
    let rooms = tx.all(
        "SELECT r.id, r.code, (SELECT g.id FROM games g WHERE g.room_id = r.id AND g.status = 'in_progress' ORDER BY g.id LIMIT 1)
         FROM rooms r JOIN room_player rp ON rp.room_id = r.id WHERE rp.player_id = ?1 ORDER BY rp.id",
        [p.id],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?)),
    )?;
    for (room_id, code, game_id) in rooms {
        let online = env.hub.is_online(&room_channel(room_id), p.id) || game_id.is_some_and(|g| env.hub.is_online(&format!("game.{g}"), p.id));
        if online {
            return Err(AppError::rule(format!(
                "Le pseudo « {} » est déjà connecté sur un autre appareil (salon {code}). Choisis un autre pseudo, ou quitte ce salon sur l'autre appareil.",
                p.pseudo
            )));
        }
    }
    Ok(())
}

fn generate_code(tx: &Transaction) -> AppResult<String> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut rng = rand::rng();
    loop {
        let code: String = (0..6).map(|_| ALPHABET[rng.random_range(0..ALPHABET.len())] as char).collect();
        if !tx.exists("SELECT 1 FROM rooms WHERE code = ?1", [&code])? {
            return Ok(code);
        }
    }
}

fn player_json(tx: &Transaction, env: &Env, p: &Player) -> AppResult<Value> {
    let urls = avatar_urls(tx, env, std::iter::once(p.pseudo.as_str()))?;
    Ok(json!({ "id": p.id, "pseudo": p.pseudo, "avatar_url": urls.get(&crate::support::text::ci_key(&p.pseudo)) }))
}

/// Connexion automatique au profil après création / arrivée dans un salon.
fn with_profile(tx: &Transaction, env: &Env, mut body: Value, player_id: i64) -> AppResult<Value> {
    let p = profile::by_id(tx, player_id)?.expect("joueur");
    body["profile"] = profile::profile_json(tx, env, &p)?;
    body["profile_token"] = Value::String(profile::token(env, &p));
    Ok(body)
}

/// POST /rooms
pub fn store(tx: &Transaction, env: &Env, input: &Input, token: Option<&str>) -> AppResult<Out> {
    let mut v = V::new(input).messages(&[
        PSEUDO_MESSAGES[0],
        PSEUDO_MESSAGES[1],
        PSEUDO_MESSAGES[2],
        ("max_players.min", "Il faut au minimum 3 joueurs."),
        ("max_players.max", "Le salon ne peut pas dépasser 12 joueurs."),
    ]);
    let pseudo = v.pseudo();
    let is_private = v.opt_bool("is_private");
    let max = v.opt_int("max_players");
    v.min_int("max_players", max, MIN_PLAYERS);
    v.max_int("max_players", max, MAX_PLAYERS);
    v.finish()?;
    let pseudo = pseudo.expect("validé");

    profile::guard_pseudo(tx, env, &pseudo, token)?;
    pseudo_in_use(tx, env, &pseudo)?;
    let player = first_or_create_player(tx, &pseudo)?;
    let is_private = is_private.unwrap_or(false);
    let max = max.unwrap_or(MAX_PLAYERS);

    // Même demande reçue deux fois (double envoi) : le salon qu'il vient de créer,
    // où il est encore seul et sans partie, plutôt qu'un second salon. La règle
    // « membre de plusieurs salons » ne change pas au-delà de ce délai.
    let recent: Option<(i64, String)> = tx.opt(
        "SELECT r.id, r.code FROM rooms r
         WHERE r.created_by = ?1 AND r.created_at >= ?2 AND r.is_private = ?3 AND r.max_players = ?4
           AND (SELECT COUNT(*) FROM room_player rp WHERE rp.room_id = r.id) = 1
           AND EXISTS (SELECT 1 FROM room_player rp WHERE rp.room_id = r.id AND rp.player_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM games g WHERE g.room_id = r.id)
         ORDER BY r.id DESC LIMIT 1",
        (player.id, clock::in_seconds_db(-DUPLICATE_ROOM_SECONDS), is_private, max),
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if let Some((room_id, code)) = recent {
        let body = json!({
            "message": "Salon créé avec succès.",
            "room": { "id": room_id, "code": code, "is_private": is_private, "max_players": max },
            "player": player_json(tx, env, &player)?,
        });
        return Ok(Out::created(with_profile(tx, env, body, player.id)?));
    }

    let code = generate_code(tx)?;
    let now = now_db();
    let room_id = tx.insert(
        "INSERT INTO rooms (code, is_private, max_players, game_mode, created_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        (&code, is_private, max, crate::services::controls::default_mode(tx)?, player.id, &now),
    )?;
    tx.run("INSERT INTO room_player (room_id, player_id, is_ready, created_at, updated_at) VALUES (?1, ?2, 0, ?3, ?3)", (room_id, player.id, &now))?;

    let body = json!({
        "message": "Salon créé avec succès.",
        "room": { "id": room_id, "code": code, "is_private": is_private, "max_players": max },
        "player": player_json(tx, env, &player)?,
    });
    Ok(Out::created(with_profile(tx, env, body, player.id)?))
}

/// POST /rooms/join
pub fn join(tx: &Transaction, env: &Env, input: &Input, token: Option<&str>) -> AppResult<Out> {
    let mut v = V::new(input).messages(&[
        PSEUDO_MESSAGES[0],
        PSEUDO_MESSAGES[1],
        PSEUDO_MESSAGES[2],
        ("code.required", "Le code du salon est requis."),
        ("code.size", "Le code doit faire exactement 6 caractères."),
        ("code.exists", "Ce salon n'existe pas."),
    ]);
    let pseudo = v.pseudo();
    let code = v.req_str("code", None, None);
    v.size_str("code", code.as_ref(), 6);
    let room = match (&code, v.ok() || !input.0.contains_key("code")) {
        (Some(c), _) if c.chars().count() == 6 => room_by_code(tx, c)?,
        _ => None,
    };
    if code.as_ref().is_some_and(|c| c.chars().count() == 6) && room.is_none() {
        v.fail("code", "exists", "The selected code is invalid.".into());
    }
    v.finish()?;
    let (pseudo, room) = (pseudo.expect("validé"), room.expect("validé"));

    // Membre qui revient (session locale perdue, retour après une partie) : mêmes
    // contrôles d'identité qu'une arrivée, puis il retrouve sa place — salon
    // verrouillé, complet ou en partie compris, sans nouvel event `player.joined`.
    let member = tx.opt(
        "SELECT p.id, p.pseudo FROM players p JOIN room_player rp ON rp.player_id = p.id WHERE rp.room_id = ?1 AND p.pseudo = ?2",
        rusqlite::params![room.id, pseudo],
        |r| Ok(Player { id: r.get(0)?, pseudo: r.get(1)? }),
    )?;
    if let Some(back) = member {
        profile::guard_pseudo(tx, env, &pseudo, token)?;
        pseudo_in_use(tx, env, &pseudo)?;
        let body = join_body(tx, env, &room, &back, players_payload(tx, env, room.id)?, "Tu es de retour dans le salon.")?;
        return Ok(Out::ok(with_profile(tx, env, body, back.id)?));
    }

    if room.is_locked {
        return Err(AppError::forbidden("Ce salon est verrouillé : l'hôte n'accepte plus de nouveaux joueurs."));
    }
    // Pas de spectateurs : seuls les joueurs présents au lancement suivent la partie
    if current_game_id(tx, room.id)?.is_some() {
        return Err(AppError::rule("La partie a déjà commencé dans ce salon : attends la fin pour la rejoindre."));
    }
    let count: i64 = tx.one("SELECT COUNT(*) FROM room_player WHERE room_id = ?1", [room.id])?;
    if count >= room.max_players {
        return Err(AppError::rule("Ce salon est complet."));
    }
    profile::guard_pseudo(tx, env, &pseudo, token)?;
    pseudo_in_use(tx, env, &pseudo)?;
    let player = first_or_create_player(tx, &pseudo)?;
    let now = now_db();
    tx.run("INSERT INTO room_player (room_id, player_id, is_ready, created_at, updated_at) VALUES (?1, ?2, 0, ?3, ?3)", (room.id, player.id, &now))?;

    let players = players_payload(tx, env, room.id)?;
    let joined = Event::on(
        room_channel(room.id),
        "player.joined",
        json!({ "player": { "id": player.id, "pseudo": player.pseudo, "is_ready": false }, "players": players }),
    );
    let body = join_body(tx, env, &room, &player, players, "Tu as rejoint le salon.")?;
    Ok(Out::ok(with_profile(tx, env, body, player.id)?).event(joined))
}

/// Réponse de `POST /rooms/join` (arrivée ou retour d'un membre).
fn join_body(tx: &Transaction, env: &Env, room: &Room, player: &Player, players: Value, message: &str) -> AppResult<Value> {
    Ok(json!({
        "message": message,
        "room": {
            "id": room.id,
            "code": room.code,
            "max_players": room.max_players,
            "game_mode": room.game_mode,
            "cosmos_id": room.cosmos_id,
            "cosmos_name": cosmos_name(tx, room.cosmos_id)?,
            "reveal_to_eliminated": room.reveal_to_eliminated,
            "best_question_vote": room.best_question_vote,
            "show_universes": room.show_universes,
            "current_game_id": current_game_id(tx, room.id)?,
            "players": players,
        },
        "player": player_json(tx, env, player)?,
    }))
}

/// GET /rooms/{room}
pub fn show(c: &impl Q, env: &Env, room_id: i64) -> AppResult<Out> {
    let room = room_or_404(c, room_id)?;
    Ok(Out::ok(json!({
        "room": {
            "id": room.id,
            "code": room.code,
            "is_locked": room.is_locked,
            "max_players": room.max_players,
            "game_mode": room.game_mode,
            "cosmos_id": room.cosmos_id,
            "cosmos_name": cosmos_name(c, room.cosmos_id)?,
            "reveal_to_eliminated": room.reveal_to_eliminated,
            "best_question_vote": room.best_question_vote,
            "show_universes": room.show_universes,
            "created_by": room.created_by,
            "current_game_id": current_game_id(c, room.id)?,
            "players": players_payload(c, env, room.id)?,
        }
    })))
}

fn is_member(c: &impl Q, room_id: i64, player_id: i64) -> AppResult<bool> {
    c.exists("SELECT 1 FROM room_player WHERE room_id = ?1 AND player_id = ?2", [room_id, player_id])
}

/// PATCH /rooms/{room}/ready — `ready` (facultatif) : l'état voulu, qu'un envoi
/// répété ne change pas ; sans lui, bascule (comportement d'origine).
pub fn ready(tx: &Transaction, env: &Env, room_id: i64, input: &Input) -> AppResult<Out> {
    let room = room_or_404(tx, room_id)?;
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let wanted = v.opt_bool("ready");
    v.finish()?;
    let pid = pid.expect("validé");
    if !is_member(tx, room.id, pid)? {
        return Err(AppError::forbidden("Ce joueur n'est pas dans ce salon."));
    }
    let current: bool = tx.one("SELECT is_ready FROM room_player WHERE room_id = ?1 AND player_id = ?2", [room.id, pid])?;
    let ready = wanted.unwrap_or(!current);
    if ready != current {
        tx.run("UPDATE room_player SET is_ready = ?1, updated_at = ?2 WHERE room_id = ?3 AND player_id = ?4", (ready, now_db(), room.id, pid))?;
    }

    let players = players_payload(tx, env, room.id)?;
    let list = room_players(tx, room.id)?;
    let all_ready = list.iter().all(|p| p.2);
    let out = Out::ok(json!({
        "message": if ready { "Tu es prêt !" } else { "Tu n'es plus prêt." },
        "is_ready": ready,
        "all_ready": all_ready,
        "can_start": all_ready && list.len() as i64 >= MIN_PLAYERS,
        "players": players,
    }));
    // Rien n'a changé (envoi répété) : pas d'event
    if ready == current {
        return Ok(out);
    }
    Ok(out.event(Event::on(room_channel(room.id), "player.ready", json!({ "player_id": pid, "players": players, "can_start": all_ready }))))
}

/// PATCH /rooms/{room}/settings — hôte
pub fn settings(tx: &Transaction, env: &Env, room_id: i64, input: &Input) -> AppResult<Out> {
    let room = room_or_404(tx, room_id)?;
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let mode = v.req_str("game_mode", None, None);
    v.in_list("game_mode", mode.as_ref(), &["random", "cosmos"]);
    let cosmos_id = if mode.as_deref() == Some("cosmos") && input.get("cosmos_id").is_none() {
        v.fail("cosmos_id", "required_if", "The cosmos id field is required when game mode is cosmos.".into());
        None
    } else {
        let id = v.opt_int("cosmos_id");
        v.exists(tx, "cosmos_id", id, "SELECT 1 FROM cosmos WHERE id = ?1")?
    };
    let reveal = v.opt_bool("reveal_to_eliminated");
    let best = v.opt_bool("best_question_vote");
    let universes = v.opt_bool("show_universes");
    v.finish()?;
    let (pid, mode) = (pid.expect("validé"), mode.expect("validé"));

    assert_leader(tx, env, &room, pid, "Seul le créateur du salon peut configurer la partie.")?;
    let cosmos_id = if mode == "cosmos" { cosmos_id } else { None };
    crate::services::controls::check_settings_choice(tx, &room, &mode, cosmos_id)?;
    let reveal = reveal.unwrap_or(room.reveal_to_eliminated);
    let best = best.unwrap_or(room.best_question_vote);
    let universes = universes.unwrap_or(room.show_universes);
    tx.run(
        "UPDATE rooms SET game_mode = ?1, cosmos_id = ?2, reveal_to_eliminated = ?3, best_question_vote = ?4, show_universes = ?5, updated_at = ?6 WHERE id = ?7",
        (&mode, cosmos_id, reveal, best, universes, now_db(), room.id),
    )?;
    let body = json!({
        "game_mode": mode,
        "cosmos_id": cosmos_id,
        "cosmos_name": cosmos_name(tx, cosmos_id)?,
        "reveal_to_eliminated": reveal,
        "best_question_vote": best,
        "show_universes": universes,
    });
    let mut response = json!({ "message": "Configuration mise à jour." });
    response.as_object_mut().expect("objet").extend(body.as_object().expect("objet").clone());
    Ok(Out::ok(response).event(Event::on(room_channel(room.id), "room.settings.updated", body)))
}

/// PATCH /rooms/{room}/lock — hôte (ou son délégué) : verrouille / déverrouille
/// l'entrée du salon. Verrouillé, `POST /rooms/join` est refusé (403) ; les membres restent.
pub fn lock(tx: &Transaction, env: &Env, room_id: i64, input: &Input) -> AppResult<Out> {
    let room = room_or_404(tx, room_id)?;
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let locked = v.req_bool("is_locked");
    v.finish()?;
    let (pid, locked) = (pid.expect("validé"), locked.expect("validé"));
    assert_leader(tx, env, &room, pid, "Seul l'hôte peut verrouiller le salon.")?;
    if locked != room.is_locked {
        tx.run("UPDATE rooms SET is_locked = ?1, updated_at = ?2 WHERE id = ?3", (locked, now_db(), room.id))?;
    }
    Ok(Out::ok(json!({
        "message": if locked { "Salon verrouillé : plus personne ne peut entrer." } else { "Salon déverrouillé." },
        "is_locked": locked,
    }))
    .event(Event::on(room_channel(room.id), "room.lock.updated", json!({ "is_locked": locked }))))
}

/// POST /rooms/{room}/players/{player}/kick — hôte : retire un joueur du salon.
/// Il peut revenir avec le code, sauf si l'hôte verrouille le salon. Un joueur
/// qui a une place dans la partie en cours s'exclut depuis la partie
/// (`play::exclude`), pas d'ici.
///
/// Délégué (hôte absent, audit QA-09) : seulement un membre absent depuis
/// HOST_GRACE_SECONDS, l'hôte compris ; retirer l'hôte donne le titre au délégué
/// (`new_host_id` dans `player.kicked`), comme quand l'hôte quitte le salon.
pub fn kick(tx: &Transaction, env: &Env, room_id: i64, target_id: i64, input: &Input) -> AppResult<Out> {
    let room = room_or_404(tx, room_id)?;
    let target = player_or_404(tx, target_id)?;
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    v.finish()?;
    let host = player_or_404(tx, pid.expect("validé"))?;
    let delegate = assert_leader(tx, env, &room, host.id, "Seul l'hôte peut exclure un joueur du salon.")?;
    if delegate && !away_long_enough(env, room.id, target.id) {
        return Err(AppError::forbidden(format!(
            "{} est connecté : seul l'hôte peut le retirer du salon.",
            target.pseudo
        )));
    }
    if target.id == host.id {
        return Err(AppError::rule("Tu ne peux pas t'exclure toi-même."));
    }
    if !is_member(tx, room.id, target.id)? {
        return Err(AppError::rule(format!("{} n'est pas dans ce salon.", target.pseudo)));
    }
    let game_id = current_game_id(tx, room.id)?;
    if let Some(g) = game_id {
        if has_seat(tx, g, target.id)? {
            return Err(AppError::rule(format!(
                "{} joue la partie en cours : exclus-le depuis la partie s'il est déconnecté, ou attends la fin.",
                target.pseudo
            )));
        }
    }
    // Celui qui retire reste : le salon ne se vide pas. L'hôte ne change que si le
    // délégué retire l'hôte absent : le titre lui revient.
    tx.run("DELETE FROM room_player WHERE room_id = ?1 AND player_id = ?2", [room.id, target.id])?;
    let new_host = (target.id == room.created_by).then_some(host.id);
    if let Some(id) = new_host {
        tx.run("UPDATE rooms SET created_by = ?1, updated_at = ?2 WHERE id = ?3", (id, now_db(), room.id))?;
    }
    let players = players_payload(tx, env, room.id)?;
    let data = json!({ "player": brief(&target), "kicked_by": brief(&host), "players": players, "new_host_id": new_host });

    // Le salon l'apprend (l'exclu y est encore abonné à cet instant) ; son canal
    // privé prévient aussi la page de partie s'il regardait en spectateur.
    let mut out = Out::ok(json!({ "message": format!("{} a été exclu du salon.", target.pseudo), "players": players }))
        .event(Event::on(room_channel(room.id), "player.kicked", data.clone()))
        .event(Event::on(format!("player.{}", target.id), "room.kicked", json!({ "room_id": room.id, "kicked_by": brief(&host) })));
    out.followups.extend(evictions(room.id, game_id, target.id));
    Ok(out)
}

/// Retire un joueur du salon (`Room::removePlayer`) : salon supprimé s'il se
/// vide (ses parties partent avec lui, cascade identique à l'ancien schéma),
/// sinon l'hôte passe au plus ancien joueur restant, puis `player.left`.
pub fn remove_player(tx: &Transaction, env: &Env, room: &Room, player_id: i64, events: &mut Events) -> AppResult<()> {
    tx.run("DELETE FROM room_player WHERE room_id = ?1 AND player_id = ?2", [room.id, player_id])?;
    let left: i64 = tx.one("SELECT COUNT(*) FROM room_player WHERE room_id = ?1", [room.id])?;
    if left == 0 {
        tx.run("DELETE FROM rooms WHERE id = ?1", [room.id])?;
        return Ok(());
    }
    let mut new_host = None;
    if room.created_by == player_id {
        let id: i64 = tx.one("SELECT player_id FROM room_player WHERE room_id = ?1 ORDER BY id LIMIT 1", [room.id])?;
        tx.run("UPDATE rooms SET created_by = ?1, updated_at = ?2 WHERE id = ?3", (id, now_db(), room.id))?;
        new_host = Some(id);
    }
    events.push(Event::on(
        room_channel(room.id),
        "player.left",
        json!({ "players": players_payload(tx, env, room.id)?, "new_host_id": new_host }),
    ));
    Ok(())
}

/// DELETE /rooms/{room}/leave
pub fn leave(tx: &Transaction, env: &Env, room_id: i64, input: &Input) -> AppResult<Out> {
    let room = room_or_404(tx, room_id)?;
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    v.finish()?;
    let pid = pid.expect("validé");
    if !is_member(tx, room.id, pid)? {
        return Err(AppError::forbidden("Ce joueur n'est pas dans ce salon."));
    }
    let game_id = current_game_id(tx, room.id)?;
    if let Some(game_id) = game_id {
        if has_seat(tx, game_id, pid)? {
            return Err(AppError::rule(
                "Une partie est en cours : tu ne peux pas quitter le salon avant la fin. Si tu dois partir, l'hôte peut t'exclure.",
            ));
        }
    }
    let count: i64 = tx.one("SELECT COUNT(*) FROM room_player WHERE room_id = ?1", [room.id])?;
    let mut events = vec![];
    // Le joueur garde son profil (photo, mot de passe, historique) même sans avoir joué
    remove_player(tx, env, &room, pid, &mut events)?;
    let msg = if count == 1 { "Salon supprimé car vide." } else { "Tu as quitté le salon." };
    let mut out = Out::message(msg).with(events);
    out.followups.extend(evictions(room.id, game_id, pid));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::input::Caller;
    use crate::realtime::hub::{Hub, Member};
    use axum::http::StatusCode;
    use std::sync::Arc;

    /// Salon 7 (hôte 1, membre 2 « Bea »), verrouillé et complet (2 places).
    fn lobby(tag: &str) -> (std::path::PathBuf, crate::db::Db, Env) {
        let dir = std::env::temp_dir().join(format!("binome-rooms-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::db::Db::open(&dir.join("t.sqlite")).unwrap();
        db.with_writer(|c| {
            c.execute_batch(
                "INSERT INTO players (id, pseudo) VALUES (1, 'Hote'), (2, 'Bea');
                 INSERT INTO rooms (id, code, created_by, is_locked, max_players) VALUES (7, 'ABCDEF', 1, 1, 2);
                 INSERT INTO room_player (room_id, player_id, is_ready) VALUES (7, 1, 0), (7, 2, 0);",
            )?;
            Ok(())
        })
        .unwrap();
        let env = Env { prefix: String::new(), hub: Hub::new(), profile_secret: Arc::new(b"s".to_vec()), admin_pseudo: None };
        (dir, db, env)
    }

    fn input(caller: Caller, body: Value) -> Input {
        Input(body.as_object().expect("objet").clone(), caller)
    }

    fn status(r: AppResult<Out>) -> (StatusCode, String) {
        match r {
            Err(AppError::Status(code, msg)) => (code, msg),
            Err(AppError::Validation(errors)) => (StatusCode::UNPROCESSABLE_ENTITY, errors[0].1.clone()),
            Err(e) => panic!("refus attendu, obtenu {e:?}"),
            Ok(_) => panic!("refus attendu, requête acceptée"),
        }
    }

    /// QA-13 : un membre qui retape le code de son salon y retrouve sa place, même
    /// verrouillé et complet, sans second `player.joined` ; pas s'il est en ligne.
    #[test]
    fn a_member_who_comes_back_keeps_his_place() {
        let (dir, db, env) = lobby("retour");
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let back = join(&tx, &env, &input(Caller::Anonymous, json!({ "pseudo": "BÉA", "code": "ABCDEF" })), None)?;
            assert_eq!(back.status, StatusCode::OK);
            assert!(back.events.is_empty(), "pas de second player.joined");
            assert_eq!(back.body["player"]["id"], 2);
            assert_eq!(back.body["room"]["players"].as_array().unwrap().len(), 2);
            assert!(back.body["profile_token"].as_str().is_some_and(|t| t.starts_with("2.")));
            assert_eq!(tx.one::<i64>("SELECT COUNT(*) FROM room_player WHERE room_id = 7", [])?, 2);
            // Un nouveau venu, lui, trouve le salon verrouillé
            let (code, _) = status(join(&tx, &env, &input(Caller::Anonymous, json!({ "pseudo": "Zoe", "code": "ABCDEF" })), None));
            assert_eq!(code, StatusCode::FORBIDDEN);
            // Membre connecté ailleurs : le pseudo reste protégé
            let (out, _rx) = tokio::sync::mpsc::unbounded_channel();
            let conn = env.hub.register(Some(2), out);
            env.hub.subscribe(conn, "room.7", Some(Member { id: 2, pseudo: "Bea".into() }));
            let (code, msg) = status(join(&tx, &env, &input(Caller::Anonymous, json!({ "pseudo": "Bea", "code": "ABCDEF" })), None));
            assert_eq!(code, StatusCode::CONFLICT);
            assert!(msg.contains("déjà connecté"), "{msg}");
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-11 : `ready` reçoit l'état voulu ; un envoi répété ne le change pas.
    /// Sans le champ, la route bascule toujours.
    #[test]
    fn ready_takes_the_wanted_state() {
        let (dir, db, env) = lobby("pret");
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let ask = |body: Value| ready(&tx, &env, 7, &input(Caller::Player(2), body));
            let first = ask(json!({ "player_id": 2, "ready": true }))?;
            assert_eq!((first.body["is_ready"].clone(), first.events.len()), (json!(true), 1));
            let again = ask(json!({ "player_id": 2, "ready": true }))?;
            assert_eq!((again.body["is_ready"].clone(), again.events.len()), (json!(true), 0), "rien ne change, pas d'event");
            let toggled = ask(json!({ "player_id": 2 }))?;
            assert_eq!(toggled.body["is_ready"], json!(false));
            assert_eq!(tx.one::<bool>("SELECT is_ready FROM room_player WHERE room_id = 7 AND player_id = 2", [])?, false);
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-14 : quitter le salon retire aussi l'abonnement à son canal.
    #[test]
    fn leaving_unsubscribes_from_the_room() {
        let (dir, db, env) = lobby("depart");
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let out = leave(&tx, &env, 7, &input(Caller::Player(2), json!({ "player_id": 2 })))?;
            assert!(matches!(out.followups.as_slice(), [Followup::Evict { channel, player_id: 2 }] if channel == "room.7"));
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-16 : un pseudo avec un caractère invisible est refusé (422).
    #[test]
    fn invisible_characters_are_refused_in_pseudos() {
        let (dir, db, env) = lobby("invisible");
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let (code, msg) = status(store(&tx, &env, &input(Caller::Anonymous, json!({ "pseudo": "Ho\u{200B}te" })), None));
            assert_eq!(code, StatusCode::UNPROCESSABLE_ENTITY);
            assert!(msg.contains("invisible"), "{msg}");
            assert_eq!(store(&tx, &env, &input(Caller::Anonymous, json!({ "pseudo": "👩\u{200D}💻 Zoé" })), None)?.status, StatusCode::CREATED);
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ─── Lot 5 : salon sans hôte (QA-09), lancement (QA-02), double création ───

    use std::time::Duration;

    fn online(env: &Env, ids: &[i64]) -> Vec<tokio::sync::mpsc::UnboundedReceiver<crate::realtime::hub::Outgoing>> {
        ids.iter()
            .map(|&id| {
                let (out, rx) = tokio::sync::mpsc::unbounded_channel();
                let conn = env.hub.register(Some(id), out);
                env.hub.subscribe(conn, "room.7", Some(Member { id, pseudo: format!("p{id}") }));
                rx
            })
            .collect()
    }

    /// QA-09 : l'hôte absent depuis 30 s, le premier membre connecté (ordre
    /// d'arrivée) règle le verrou et retire les absents ; retirer l'hôte lui
    /// donne le titre. Il ne retire pas un membre connecté.
    #[test]
    fn the_delegate_leads_a_lobby_whose_host_is_away() {
        let (dir, db, env) = lobby("delegue");
        db.with_writer(|c| {
            c.execute_batch("INSERT INTO players (id, pseudo) VALUES (3, 'Cid'); INSERT INTO room_player (room_id, player_id) VALUES (7, 3);")?;
            Ok(())
        })
        .unwrap();
        let _rx = online(&env, &[2, 3]);
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let by = |who: i64, body: Value| input(Caller::Player(who), body);
            let unlock = |who: i64| lock(&tx, &env, 7, &by(who, json!({ "player_id": who, "is_locked": false })));
            assert_eq!(status(unlock(2)).0, StatusCode::FORBIDDEN, "l'hôte vient de partir");
            env.hub.age(Duration::from_secs(31));
            assert_eq!(status(unlock(3)).0, StatusCode::FORBIDDEN, "Cid n'est pas le premier arrivé");
            unlock(2)?;
            let (code, msg) = status(kick(&tx, &env, 7, 3, &by(2, json!({ "player_id": 2 }))));
            assert_eq!(code, StatusCode::FORBIDDEN);
            assert!(msg.contains("connecté"), "{msg}");
            let out = kick(&tx, &env, 7, 1, &by(2, json!({ "player_id": 2 })))?;
            assert_eq!(out.events[0].data["new_host_id"], 2);
            assert_eq!(tx.one::<i64>("SELECT created_by FROM rooms WHERE id = 7", [])?, 2);
            assert_eq!(tx.one::<i64>("SELECT COUNT(*) FROM room_player WHERE room_id = 7", [])?, 2);
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-02 : lancement refusé tant qu'un membre prêt est hors ligne.
    #[test]
    fn start_waits_for_everyone() {
        let (dir, db, env) = lobby("lancement");
        db.with_writer(|c| {
            c.execute_batch(
                "INSERT INTO players (id, pseudo) VALUES (3, 'Cid'); INSERT INTO room_player (room_id, player_id) VALUES (7, 3);
                 UPDATE room_player SET is_ready = 1;",
            )?;
            Ok(())
        })
        .unwrap();
        let _rx = online(&env, &[1, 2]);
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let (code, msg) = status(crate::services::game::start(&tx, &env, 7, &input(Caller::Player(1), json!({ "player_id": 1 }))));
            assert_eq!(code, StatusCode::CONFLICT);
            assert_eq!(msg, "Cid est hors ligne : attends son retour, ou retire-le du salon.");
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A6/H6 : la même création reçue deux fois donne un seul salon ; une
    /// création différente, ou celle d'un salon où quelqu'un est arrivé, en ouvre un autre.
    #[test]
    fn a_double_create_returns_the_same_room() {
        let (dir, db, env) = lobby("double");
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let create = |body: Value| store(&tx, &env, &input(Caller::Anonymous, body), None);
            let first = create(json!({ "pseudo": "Zed" }))?;
            let again = create(json!({ "pseudo": "zed" }))?;
            assert_eq!(again.status, StatusCode::CREATED);
            assert_eq!(again.body["room"], first.body["room"]);
            assert_eq!(again.body["player"]["id"], first.body["player"]["id"]);
            let other = create(json!({ "pseudo": "Zed", "max_players": 4 }))?;
            assert_ne!(other.body["room"]["id"], first.body["room"]["id"]);
            assert_eq!(tx.one::<i64>("SELECT COUNT(*) FROM rooms WHERE created_by = (SELECT id FROM players WHERE pseudo = 'Zed')", [])?, 2);
            // Un ami est entré dans le premier : ce n'est plus un doublon
            tx.execute("UPDATE rooms SET created_at = ?1", [clock::in_seconds_db(-2)])?;
            tx.execute("INSERT INTO room_player (room_id, player_id) VALUES (?1, 2)", [first.body["room"]["id"].as_i64().unwrap()])?;
            tx.execute("DELETE FROM rooms WHERE id = ?1", [other.body["room"]["id"].as_i64().unwrap()])?;
            let third = create(json!({ "pseudo": "Zed" }))?;
            assert_ne!(third.body["room"]["id"], first.body["room"]["id"]);
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
