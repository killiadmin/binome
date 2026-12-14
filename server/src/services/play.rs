//! Déroulement d'une partie (ports d'ActionService, RoundService, BinomeService).
//!
//! Toutes les transitions sensibles sont des mises à jour conditionnelles
//! (`answer IS NULL`, `card_draw_status`, `current_player_id = from`…) : réponse,
//! passage de tour et expiration simultanés → un seul l'emporte, et le tour
//! n'avance jamais deux fois. Les écritures étant de toute façon sérialisées
//! (transactions IMMEDIATE), c'est une double sécurité.

use rand::seq::IndexedRandom;
use rusqlite::Transaction;
use serde_json::{json, Value};

use crate::clock::{self, now_db};
use crate::db::Q;
use crate::error::{AppError, AppResult};
use crate::http::input::{Input, V};
use crate::realtime::hub::Event;
use crate::services::common::*;
use crate::services::game::{game_channel, public_action};
use crate::services::score;
use crate::services::{Events, Followup, Out};
use crate::support::text::squish_ascii;

/// Délai pour tirer la carte ET décider de la montrer (ActionService::CARD_DRAW_SECONDS).
pub const CARD_DRAW_SECONDS: i64 = 30;
/// Durée d'affichage du mot montré (CardWordShared::REVEAL_SECONDS).
pub const REVEAL_SECONDS: i64 = 5;
/// Un joueur connecté que la partie attend depuis ce délai (téléphone posé, page
/// ouverte) peut être exclu par l'hôte (audit QA-10).
pub const INACTIVE_SECONDS: i64 = 180;

// ─── Modèles « à la Eloquent » (réponses brutes de quelques routes) ──────────

fn player_model(c: &impl Q, id: i64) -> AppResult<Value> {
    Ok(c.opt("SELECT id, pseudo, created_at, updated_at FROM players WHERE id = ?1", [id], |r| {
        Ok(json!({
            "id": r.get::<_, i64>(0)?,
            "pseudo": r.get::<_, String>(1)?,
            "created_at": clock::eloquent(r.get::<_, Option<String>>(2)?.as_deref()),
            "updated_at": clock::eloquent(r.get::<_, Option<String>>(3)?.as_deref()),
        }))
    })?
    .unwrap_or(Value::Null))
}

fn round_model(c: &impl Q, id: i64) -> AppResult<Value> {
    Ok(c.opt("SELECT id, game_id, number, current_player_id, is_finished, created_at, updated_at FROM rounds WHERE id = ?1", [id], |r| {
        Ok(json!({
            "id": r.get::<_, i64>(0)?,
            "game_id": r.get::<_, i64>(1)?,
            "number": r.get::<_, i64>(2)?,
            "current_player_id": r.get::<_, i64>(3)?,
            "is_finished": r.get::<_, i64>(4)?,
            "created_at": clock::eloquent(r.get::<_, Option<String>>(5)?.as_deref()),
            "updated_at": clock::eloquent(r.get::<_, Option<String>>(6)?.as_deref()),
        }))
    })?
    .unwrap_or(Value::Null))
}

/// Action sérialisée comme un modèle Eloquent. `fresh` : modèle juste créé
/// (seuls les attributs fournis à la création), sinon toutes les colonnes.
/// Le mot tiré (`drawn_word`) n'y figure jamais.
fn action_model(c: &impl Q, a: &Action, fresh: bool, round: Value) -> AppResult<Value> {
    let mut v = json!({
        "id": a.id,
        "round_id": a.round_id,
        "player_id": a.player_id,
        "target_player_id": a.target_player_id,
        "type": a.kind,
        "content": a.content,
        "is_valid": a.is_valid,
        "accusation_correct": a.accusation_correct,
        "created_at": clock::eloquent(a.created_at.as_deref()),
        "updated_at": clock::eloquent(a.updated_at.as_deref()),
        "player": player_model(c, a.player_id)?,
        "target_player": match a.target_player_id { Some(t) => player_model(c, t)?, None => Value::Null },
        "round": round,
    });
    let o = v.as_object_mut().expect("objet");
    if !fresh || a.character_name.is_some() {
        o.insert("character_name".into(), json!(a.character_name));
    }
    if !fresh {
        o.insert("accusation_confirmed".into(), json!(a.accusation_confirmed));
        o.insert("answer".into(), json!(a.answer));
        o.insert("answer_corrected_from".into(), json!(a.answer_corrected_from));
        o.insert("answer_corrected_at".into(), json!(clock::eloquent(a.answer_corrected_at.as_deref())));
        o.insert("card_draw_status".into(), json!(a.card_draw_status));
        o.insert("card_count".into(), json!(a.card_count));
        o.insert("card_draw_deadline".into(), json!(clock::eloquent(a.card_draw_deadline.as_deref())));
    }
    Ok(v)
}

// ─── Chargements et contrôles ───────────────────────────────────────────────

/// `/games/{game}/rounds/{round}[/actions/{action}]` : le round doit appartenir
/// à la partie, l'action au round (scopeBindings) — sinon 404.
pub fn scoped(c: &impl Q, game_id: i64, round_id: i64, action_id: Option<i64>) -> AppResult<(Game, Round, Option<Action>)> {
    let g = game_or_404(c, game_id)?;
    let r = round(c, round_id)?.filter(|r| r.game_id == g.id).ok_or(AppError::NotFound)?;
    let a = match action_id {
        Some(id) => Some(action(c, id)?.filter(|a| a.round_id == r.id).ok_or(AppError::NotFound)?),
        None => None,
    };
    Ok((g, r, a))
}

fn alive_ordered(c: &impl Q, game_id: i64) -> AppResult<Vec<Seat>> {
    let mut s: Vec<Seat> = seats(c, game_id)?.into_iter().filter(|s| !s.is_eliminated).collect();
    s.sort_by_key(|s| s.player_id);
    Ok(s)
}

/// Partie close (fin normale, exclusion, arrêt par l'administrateur) : plus
/// rien ne compte, pas même une réponse ou une confirmation restée en attente.
fn assert_in_progress(g: &Game) -> AppResult<()> {
    if !g.in_progress() {
        return Err(AppError::rule("La partie est terminée."));
    }
    Ok(())
}

fn validate_turn(g: &Game, r: &Round, player_id: i64) -> AppResult<()> {
    assert_in_progress(g)?;
    if r.current_player_id != player_id {
        return Err(AppError::rule("Ce n'est pas ton tour de jouer."));
    }
    if r.is_finished {
        return Err(AppError::rule("Ce round est déjà terminé."));
    }
    Ok(())
}

fn validate_not_played(c: &impl Q, r: &Round, player_id: i64) -> AppResult<()> {
    if c.exists("SELECT 1 FROM actions WHERE round_id = ?1 AND player_id = ?2 AND is_valid = 1", [r.id, player_id])? {
        return Err(AppError::rule("Tu as déjà joué ce round."));
    }
    Ok(())
}

fn validate_target(c: &impl Q, g: &Game, player: &Player, target: &Player) -> AppResult<()> {
    if target.id == player.id {
        return Err(AppError::rule("Tu ne peux pas te cibler toi-même."));
    }
    match seats(c, g.id)?.into_iter().find(|s| s.player_id == target.id) {
        None => Err(AppError::rule(format!("{} ne joue pas dans cette partie.", target.pseudo))),
        Some(s) if s.is_eliminated => Err(AppError::rule(format!("{} est déjà éliminé.", target.pseudo))),
        Some(_) => Ok(()),
    }
}

/// Personnage du joueur dans la partie.
fn character_in_game(c: &impl Q, game_id: i64, player_id: i64) -> AppResult<Option<Character>> {
    match seats(c, game_id)?.into_iter().find(|s| s.player_id == player_id) {
        Some(s) => character(c, s.character_id),
        None => Ok(None),
    }
}

// ─── Rounds ─────────────────────────────────────────────────────────────────

fn round_started(c: &impl Q, r: &Round, is_new: bool) -> AppResult<Event> {
    let p = player_or_404(c, r.current_player_id)?;
    Ok(Event::on(
        game_channel(r.game_id),
        "round.started",
        json!({ "round_id": r.id, "number": r.number, "is_new_round": is_new, "current_player": brief(&p) }),
    ))
}

/// Nouveau round : le premier joueur actif (ordre des ids) commence.
pub fn create_round(tx: &Transaction, game_id: i64, number: i64, events: &mut Events) -> AppResult<Round> {
    let first = alive_ordered(tx, game_id)?.into_iter().next().ok_or_else(|| AppError::Internal("aucun joueur actif".into()))?;
    let now = now_db();
    let id = tx.insert(
        "INSERT INTO rounds (game_id, number, current_player_id, is_finished, created_at, updated_at) VALUES (?1, ?2, ?3, 0, ?4, ?4)",
        (game_id, number, first.player_id, &now),
    )?;
    let r = Round { id, game_id, number, current_player_id: first.player_id, is_finished: false };
    events.push(round_started(tx, &r, true)?);
    Ok(r)
}

/// Joueur suivant ; `true` si le round vient de se terminer. Conditionnel : rien
/// ne bouge si le tour a déjà quitté `from`.
fn next_turn(tx: &Transaction, r: &Round, from: Option<i64>, events: &mut Events) -> AppResult<bool> {
    let from = from.unwrap_or(r.current_player_id);
    let next = alive_ordered(tx, r.game_id)?.into_iter().find(|s| s.player_id > from);
    let now = now_db();
    let moved = match &next {
        Some(n) => tx.run(
            "UPDATE rounds SET current_player_id = ?1, updated_at = ?2 WHERE id = ?3 AND is_finished = 0 AND current_player_id = ?4",
            (n.player_id, &now, r.id, from),
        )?,
        None => tx.run("UPDATE rounds SET is_finished = 1, updated_at = ?1 WHERE id = ?2 AND is_finished = 0 AND current_player_id = ?3", (&now, r.id, from))?,
    };
    if moved == 0 || next.is_none() {
        return Ok(moved > 0);
    }
    let fresh = round(tx, r.id)?.expect("round existant");
    events.push(round_started(tx, &fresh, false)?);
    Ok(false)
}

/// Fin de tour : joueur suivant, ou nouveau round. Rien après la fin de partie.
fn advance_round(tx: &Transaction, r: &Round, from: Option<i64>, events: &mut Events) -> AppResult<()> {
    let g = game_or_404(tx, r.game_id)?;
    if !g.in_progress() {
        return Ok(());
    }
    if next_turn(tx, r, from, events)? {
        create_round(tx, g.id, r.number + 1, events)?;
    }
    Ok(())
}

// ─── Fin de partie ──────────────────────────────────────────────────────────

/// Gagnants si la partie est finie (BinomeService::checkGameOver) :
/// une seule équipe intacte et aucun rescapé, ou aucune équipe intacte et un seul rescapé.
fn check_game_over(c: &impl Q, game_id: i64) -> AppResult<Option<Vec<Seat>>> {
    Ok(winners(seats(c, game_id)?))
}

/// Règle de fin de partie, sur les places de la partie (fonction pure).
pub fn winners(seated: Vec<Seat>) -> Option<Vec<Seat>> {
    let mut binomes: Vec<Vec<Seat>> = vec![];
    for s in seated {
        match binomes.iter_mut().find(|b| b[0].binome_id == s.binome_id) {
            Some(b) => b.push(s),
            None => binomes.push(vec![s]),
        }
    }
    let active: Vec<Seat> = binomes.iter().flatten().filter(|s| !s.is_eliminated).cloned().collect();
    if active.len() <= 1 {
        return Some(active);
    }
    let intact: Vec<&Vec<Seat>> = binomes.iter().filter(|b| b.iter().all(|s| !s.is_eliminated)).collect();
    let survivors: Vec<Seat> = binomes
        .iter()
        .filter(|b| !b.iter().all(|s| !s.is_eliminated))
        .flatten()
        .filter(|s| !s.is_eliminated)
        .cloned()
        .collect();
    if intact.len() == 1 && survivors.is_empty() {
        return Some(intact[0].clone());
    }
    if intact.is_empty() && survivors.len() == 1 {
        return Some(survivors);
    }
    None
}

/// Clôt la partie : stats enregistrées, rounds fermés, `game.ended` (tout est révélé).
/// `by_admin` : arrêt décidé depuis l'administration (aucun gagnant, migration 11).
/// Une partie ne se termine qu'une fois : sur une partie déjà close, rien ne
/// change (ni résultat, ni statistiques, ni mention « arrêtée par l'admin »).
pub(crate) fn end_game(tx: &Transaction, game_id: i64, winners: &[Seat], by_admin: bool, events: &mut Events) -> AppResult<()> {
    let now = now_db();
    let stamp = by_admin.then_some(&now);
    let ended = tx.run(
        "UPDATE games SET status = 'finished', ended_by_admin_at = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'in_progress'",
        (stamp, &now, game_id),
    )?;
    if ended == 0 {
        return Ok(());
    }
    tx.run("UPDATE rounds SET is_finished = 1, updated_at = ?1 WHERE game_id = ?2 AND is_finished = 0", (&now, game_id))?;
    let winner_ids: Vec<i64> = winners.iter().map(|w| w.player_id).collect();
    let mut stats = score::compute_and_store(tx, game_id, &winner_ids)?;
    stats.sort_by(|a, b| b.score.cmp(&a.score));

    let seated = seats(tx, game_id)?;
    let mut all_binomes: Vec<(i64, Vec<&Seat>)> = vec![];
    for s in &seated {
        match all_binomes.iter_mut().find(|(id, _)| *id == s.binome_id) {
            Some((_, l)) => l.push(s),
            None => all_binomes.push((s.binome_id, vec![s])),
        }
    }
    let mut binomes_json = vec![];
    for (id, members) in all_binomes {
        let universe: String = tx.one("SELECT name FROM universes WHERE id = ?1", [members[0].universe_id])?;
        let mut players = vec![];
        for s in &members {
            players.push(json!({ "pseudo": s.pseudo, "character": character(tx, s.character_id)?.map(|c| c.name) }));
        }
        binomes_json.push(json!({ "id": id, "universe": universe, "is_orphan": members[0].is_orphan, "players": players }));
    }

    events.push(Event::on(
        game_channel(game_id),
        "game.ended",
        json!({
            "game_id": game_id,
            "winners": winners.iter().map(|w| json!({ "id": w.player_id, "pseudo": w.pseudo })).collect::<Vec<_>>(),
            "stats": stats.iter().map(score::Stat::event_json).collect::<Vec<_>>(),
            "all_binomes": binomes_json,
            "ended_by_admin": by_admin,
        }),
    ));
    Ok(())
}

fn eliminate(tx: &Transaction, game_id: i64, target: &Player, by: &Player, events: &mut Events) -> AppResult<()> {
    let seat = seats(tx, game_id)?
        .into_iter()
        .find(|s| s.player_id == target.id)
        .ok_or_else(|| AppError::rule("Aucun binome trouvé pour ce joueur dans cette partie."))?;
    tx.run("UPDATE binome_player SET is_eliminated = 1, updated_at = ?1 WHERE binome_id = ?2 AND player_id = ?3", (now_db(), seat.binome_id, target.id))?;
    events.push(Event::on(
        game_channel(game_id),
        "player.eliminated",
        json!({ "eliminated_player": brief(target), "eliminated_by": brief(by) }),
    ));
    if let Some(winners) = check_game_over(tx, game_id)? {
        end_game(tx, game_id, &winners, false, events)?;
    }
    Ok(())
}

// ─── Question / accusation ──────────────────────────────────────────────────

fn store_action(tx: &Transaction, r: &Round, player: i64, kind: &str, content: &str, target: i64) -> AppResult<Action> {
    let now = now_db();
    let id = tx.insert(
        "INSERT INTO actions (round_id, player_id, type, content, is_valid, target_player_id, accusation_correct, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 1, ?5, NULL, ?6, ?6)",
        (r.id, player, kind, content, target, &now),
    )?;
    Ok(action(tx, id)?.expect("action créée"))
}

fn action_played(c: &impl Q, a: &Action, round_number: i64) -> AppResult<Event> {
    let names = pseudos(c, [Some(a.player_id), a.target_player_id].into_iter().flatten())?;
    let full = public_action(a, round_number, &names);
    let pick = |keys: &[&str]| -> Value { keys.iter().map(|k| (k.to_string(), full[*k].clone())).collect::<serde_json::Map<_, _>>().into() };
    let mut data = pick(&["action_id", "round_id", "round_number", "player", "type", "is_valid", "target_player"]);
    let o = data.as_object_mut().expect("objet");
    if a.is_question() {
        o.insert("question".into(), full["question"].clone());
        o.insert("refused_reason".into(), full["refused_reason"].clone());
    } else {
        o.insert("character_name".into(), json!(a.character_name));
        o.insert("accusation_confirmed".into(), Value::Null);
        o.insert("accusation_correct".into(), Value::Null);
    }
    let game_id: i64 = c.one("SELECT game_id FROM rounds WHERE id = ?1", [a.round_id])?;
    Ok(Event::on(game_channel(game_id), "action.played", data))
}

struct Play {
    g: Game,
    r: Round,
    player: Player,
    target: Player,
}

fn begin_play(tx: &Transaction, g: Game, r: Round, player_id: i64, target_id: i64) -> AppResult<Play> {
    let player = player_or_404(tx, player_id)?;
    let target = player_or_404(tx, target_id)?;
    // Relecture du round dans la transaction (équivalent du lockForUpdate)
    let r = round(tx, r.id)?.ok_or(AppError::NotFound)?;
    validate_turn(&g, &r, player.id)?;
    validate_not_played(tx, &r, player.id)?;
    validate_target(tx, &g, &player, &target)?;
    Ok(Play { g, r, player, target })
}

/// POST /games/{game}/rounds/{round}/question
pub fn question(tx: &Transaction, game_id: i64, round_id: i64, input: &Input) -> AppResult<Out> {
    let (g, r, _) = scoped(tx, game_id, round_id, None)?;
    let mut v = V::new(input).messages(&[
        ("player_id.required", "Le joueur est requis."),
        ("player_id.exists", "Ce joueur n'existe pas."),
        ("question.required", "La question est requise."),
        ("question.min", "La question doit faire au moins 5 caractères."),
        ("question.max", "La question ne peut pas dépasser 500 caractères."),
    ]);
    let pid = v.player(tx, "player_id")?;
    let tid = v.player(tx, "target_player_id")?;
    let text = v.req_str("question", Some(5), Some(500));
    v.finish()?;

    // Les mots interdits ne sont volontairement PAS contrôlés : c'est la cible
    // qui juge, et le questionneur ne doit jamais apprendre qu'il a fauté.
    let p = begin_play(tx, g, r, pid.expect("validé"), tid.expect("validé"))?;
    let a = store_action(tx, &p.r, p.player.id, "question", &text.expect("validé"), p.target.id)?;
    let event = action_played(tx, &a, p.r.number)?;
    let round_json = round_model(tx, a.round_id)?;
    let _ = p.g;
    Ok(Out::ok(json!({
        "action": action_model(tx, &a, true, round_json)?,
        "is_valid": true,
        "message": "Question posée avec succès.",
    }))
    .event(event))
}

/// POST /games/{game}/rounds/{round}/accusation — en attente de confirmation par l'accusé.
pub fn accusation(tx: &Transaction, game_id: i64, round_id: i64, input: &Input) -> AppResult<Out> {
    let (g, r, _) = scoped(tx, game_id, round_id, None)?;
    let mut v = V::new(input).messages(&[
        ("player_id.required", "Le joueur est requis."),
        ("player_id.exists", "Ce joueur n'existe pas."),
        ("target_player_id.required", "La cible est requise."),
        ("target_player_id.exists", "Ce joueur cible n'existe pas."),
        ("target_player_id.different", "Tu ne peux pas t'accuser toi-même."),
        ("character_name.required", "Le nom du personnage est requis."),
        ("character_name.max", "Le nom du personnage est trop long."),
    ]);
    let pid = v.player(tx, "player_id")?;
    let tid = v.player(tx, "target_player_id")?;
    if pid.is_some() && pid == tid {
        v.fail("target_player_id", "different", "The target player id field and player id must be different.".into());
    }
    let name = v.req_str("character_name", None, Some(100));
    v.finish()?;
    let name = name.expect("validé");

    let p = begin_play(tx, g, r, pid.expect("validé"), tid.expect("validé"))?;
    let a = store_action(tx, &p.r, p.player.id, "accusation", &name, p.target.id)?;
    tx.run("UPDATE actions SET character_name = ?1 WHERE id = ?2", (&name, a.id))?;
    let a = action(tx, a.id)?.expect("action");
    let event = action_played(tx, &a, p.r.number)?;
    let round_json = round_model(tx, a.round_id)?;
    Ok(Out::ok(json!({
        "action": action_model(tx, &a, true, round_json)?,
        "message": "Accusation envoyée — en attente de confirmation.",
    }))
    .event(event))
}

// ─── Réponse et tirage de carte ─────────────────────────────────────────────

fn asker_target(c: &impl Q, a: &Action) -> AppResult<(Player, Player)> {
    Ok((player_or_404(c, a.player_id)?, player_or_404(c, a.target_player_id.unwrap_or_default())?))
}

/// POST …/actions/{action}/answer
pub fn answer(tx: &Transaction, game_id: i64, round_id: i64, action_id: i64, input: &Input) -> AppResult<Out> {
    let (g, r, a) = scoped(tx, game_id, round_id, Some(action_id))?;
    let a = a.expect("action");
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let value = v.req_str("answer", None, None);
    v.in_list("answer", value.as_ref(), &["yes", "no", "dont_know"]);
    v.finish()?;
    let (pid, value) = (pid.expect("validé"), value.expect("validé"));
    assert_in_progress(&g)?;

    if a.target_player_id != Some(pid) {
        return Err(AppError::rule("Tu n'es pas le joueur ciblé par cette question."));
    }
    if !a.is_question() {
        return Err(AppError::rule("Cette action n'est pas une question."));
    }
    // « Je ne sais pas » : le tour attend que le questionneur tire une carte
    let card_count = if value == "dont_know" {
        character_in_game(tx, r.game_id, pid)?.map_or(0, |c| c.forbidden_words.len() as i64)
    } else {
        0
    };
    let now = now_db();
    let deadline = clock::in_seconds_db(CARD_DRAW_SECONDS);
    let updated = if card_count > 0 {
        tx.run(
            "UPDATE actions SET answer = ?1, card_draw_status = 'pending', card_count = ?2, card_draw_deadline = ?3, updated_at = ?4
             WHERE id = ?5 AND answer IS NULL",
            (&value, card_count, &deadline, &now, a.id),
        )?
    } else {
        tx.run("UPDATE actions SET answer = ?1, updated_at = ?2 WHERE id = ?3 AND answer IS NULL", (&value, &now, a.id))?
    };
    if updated == 0 {
        return Err(AppError::rule("Cette question a déjà reçu une réponse."));
    }
    let a = action(tx, a.id)?.expect("action");
    let (asker, target) = asker_target(tx, &a)?;
    let mut events = vec![Event::on(
        game_channel(r.game_id),
        "answer.given",
        json!({ "action_id": a.id, "round_id": a.round_id, "answer": a.answer, "card_draw": a.public_card_draw(), "answerer": brief(&target), "asker": brief(&asker) }),
    )];
    let round_json = round_model(tx, a.round_id)?;
    let body = json!({ "action": action_model(tx, &a, false, round_json)?, "message": "Réponse enregistrée." });

    let mut out = Out::ok(body);
    if card_count > 0 {
        out.followups.push(Followup::ExpireCardDraw { action_id: a.id, deadline });
    } else {
        let r = round(tx, r.id)?.expect("round");
        advance_round(tx, &r, Some(a.player_id), &mut events)?;
    }
    Ok(out.with(events))
}

fn assert_card_draw_owner(c: &impl Q, a: &Action, player_id: i64) -> AppResult<()> {
    if a.player_id != player_id {
        let asker = player_or_404(c, a.player_id)?;
        return Err(AppError::rule(format!("Ce tirage revient à {}.", asker.pseudo)));
    }
    match a.card_draw_status.as_deref() {
        None => return Err(AppError::rule("Aucun tirage n'est prévu pour cette question.")),
        Some("shared" | "kept" | "expired") => return Err(AppError::rule("Ce tirage est déjà terminé.")),
        _ => {}
    }
    let game_id: i64 = c.one("SELECT game_id FROM rounds WHERE id = ?1", [a.round_id])?;
    if !game_or_404(c, game_id)?.in_progress() {
        return Err(AppError::rule("La partie est terminée."));
    }
    Ok(())
}

fn finish_card_draw(tx: &Transaction, a: &Action, events: &mut Events) -> AppResult<()> {
    let r = round(tx, a.round_id)?.expect("round");
    let asker = player_or_404(tx, a.player_id)?;
    events.push(Event::on(game_channel(r.game_id), "card.draw.finished", json!({ "action_id": a.id, "asker": brief(&asker) })));
    advance_round(tx, &r, Some(a.player_id), events)
}

/// Clôt un tirage dont le délai est dépassé (minuterie, ou l'hôte qui passe le
/// tour). Sans effet si le tirage est déjà clos.
pub fn expire_card_draw(tx: &Transaction, action_id: i64, events: &mut Events) -> AppResult<()> {
    let updated = tx.run(
        "UPDATE actions SET card_draw_status = 'expired', updated_at = ?1 WHERE id = ?2 AND card_draw_status IN ('pending', 'drawn')",
        (now_db(), action_id),
    )?;
    if updated == 0 {
        return Ok(());
    }
    let a = action(tx, action_id)?.expect("action");
    finish_card_draw(tx, &a, events)
}

/// POST …/actions/{action}/draw — le mot n'est renvoyé qu'ici, au seul questionneur.
pub fn draw(tx: &Transaction, game_id: i64, round_id: i64, action_id: i64, input: &Input) -> AppResult<Out> {
    let (g, _, a) = scoped(tx, game_id, round_id, Some(action_id))?;
    let a = a.expect("action");
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let card = v.req_int("card");
    v.min_int("card", card, 0);
    v.finish()?;
    let (pid, card) = (pid.expect("validé"), card.expect("validé"));

    assert_card_draw_owner(tx, &a, pid)?;
    if a.card_draw_status.as_deref() != Some("pending") {
        return Err(AppError::rule("Tu as déjà tiré ta carte."));
    }
    if card < 0 || card >= a.card_count.unwrap_or(0) {
        return Err(AppError::rule("Cette carte n'existe pas."));
    }
    if a.card_draw_deadline.as_deref().and_then(clock::parse).is_some_and(|d| d < clock::now()) {
        // Délai dépassé : le tirage est clos (et validé) puis la demande refusée
        let mut events = vec![];
        expire_card_draw(tx, a.id, &mut events)?;
        return Ok(Out::message("Temps écoulé : la carte est perdue.").status(axum::http::StatusCode::CONFLICT).with(events));
    }
    let target = player_or_404(tx, a.target_player_id.unwrap_or_default())?;
    let words = character_in_game(tx, g.id, target.id)?.map(|c| c.forbidden_words).unwrap_or_default();
    let Some(word) = words.choose(&mut rand::rng()).cloned() else {
        return Err(AppError::rule(format!("{} n'a aucun mot interdit.", target.pseudo)));
    };
    let updated = tx.run(
        "UPDATE actions SET card_draw_status = 'drawn', drawn_word = ?1, updated_at = ?2 WHERE id = ?3 AND card_draw_status = 'pending'",
        (&word, now_db(), a.id),
    )?;
    if updated == 0 {
        return Err(AppError::rule("Tu as déjà tiré ta carte."));
    }
    let asker = player_or_404(tx, pid)?;
    Ok(Out::ok(json!({ "word": word, "reveal_seconds": REVEAL_SECONDS }))
        .event(Event::on(game_channel(g.id), "card.drawn", json!({ "action_id": a.id, "card": card, "asker": brief(&asker) }))))
}

/// POST …/actions/{action}/draw/decision — montrer à tous sauf la cible, ou garder.
pub fn decide(tx: &Transaction, game_id: i64, round_id: i64, action_id: i64, input: &Input) -> AppResult<Out> {
    let (g, _, a) = scoped(tx, game_id, round_id, Some(action_id))?;
    let a = a.expect("action");
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let share = v.req_bool("share");
    v.finish()?;
    let (pid, share) = (pid.expect("validé"), share.expect("validé"));

    assert_card_draw_owner(tx, &a, pid)?;
    if a.card_draw_status.as_deref() == Some("pending") {
        return Err(AppError::rule("Tire d'abord une carte."));
    }
    let updated = tx.run(
        "UPDATE actions SET card_draw_status = ?1, updated_at = ?2 WHERE id = ?3 AND card_draw_status = 'drawn'",
        (if share { "shared" } else { "kept" }, now_db(), a.id),
    )?;
    if updated == 0 {
        return Err(AppError::rule("Ce tirage est déjà terminé."));
    }
    let a = action(tx, a.id)?.expect("action");
    let mut events = vec![];
    if share {
        let target_id = a.target_player_id.unwrap_or_default();
        let mut recipients: Vec<i64> = seats(tx, g.id)?.iter().map(|s| s.player_id).collect();
        let spectators = match g.room_id { Some(room_id) => room_players(tx, room_id)?, None => vec![] };
        for (id, _, _) in spectators {
            if !recipients.contains(&id) {
                recipients.push(id);
            }
        }
        recipients.retain(|id| *id != a.player_id && *id != target_id);
        if !recipients.is_empty() {
            let (asker, target) = asker_target(tx, &a)?;
            events.push(Event::new(
                recipients.iter().map(|id| format!("player.{id}")).collect(),
                "card.word.shared",
                json!({ "action_id": a.id, "word": a.drawn_word, "reveal_seconds": REVEAL_SECONDS, "asker": brief(&asker), "target": brief(&target) }),
            ));
        }
    }
    finish_card_draw(tx, &a, &mut events)?;
    Ok(Out::message(if share { "Mot montré aux autres joueurs." } else { "Mot gardé pour toi." }).with(events))
}

// ─── Confirmation d'accusation ──────────────────────────────────────────────

/// Tranche une accusation (par l'accusé, ou par le serveur s'il est hors ligne).
fn resolve_accusation(tx: &Transaction, a: &Action, correct: bool, events: &mut Events) -> AppResult<Action> {
    let updated = tx.run(
        "UPDATE actions SET accusation_confirmed = ?1, accusation_correct = ?1, updated_at = ?2 WHERE id = ?3 AND accusation_confirmed IS NULL",
        (correct, now_db(), a.id),
    )?;
    if updated == 0 {
        return Err(AppError::rule("Cette accusation a déjà été confirmée."));
    }
    let a = action(tx, a.id)?.expect("action");
    let r = round(tx, a.round_id)?.expect("round");
    let (accuser, accused) = asker_target(tx, &a)?;
    events.push(Event::on(
        game_channel(r.game_id),
        "accusation.confirmed",
        json!({
            "action_id": a.id,
            "round_id": a.round_id,
            "accusation_confirmed": a.accusation_confirmed,
            "accusation_correct": a.accusation_correct,
            "character_name": a.character_name,
            "accuser": brief(&accuser),
            "accused": brief(&accused),
        }),
    ));
    if correct {
        eliminate(tx, r.game_id, &accused, &accuser, events)?;
    }
    let r = round(tx, r.id)?.expect("round");
    advance_round(tx, &r, Some(a.player_id), events)?;
    Ok(a)
}

/// POST …/actions/{action}/confirm
pub fn confirm(tx: &Transaction, game_id: i64, round_id: i64, action_id: i64, input: &Input) -> AppResult<Out> {
    let (g, _, a) = scoped(tx, game_id, round_id, Some(action_id))?;
    let a = a.expect("action");
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let confirmed = v.req_bool("confirmed");
    v.finish()?;
    let (pid, confirmed) = (pid.expect("validé"), confirmed.expect("validé"));
    // Une exclusion ou l'administrateur a pu clore la partie pendant l'attente :
    // la confirmation ne doit ni éliminer ni rejouer la fin.
    assert_in_progress(&g)?;

    if a.target_player_id != Some(pid) {
        return Err(AppError::rule("Tu n'es pas le joueur accusé."));
    }
    if a.is_question() {
        return Err(AppError::rule("Cette action n'est pas une accusation."));
    }
    let mut events = vec![];
    let a = resolve_accusation(tx, &a, confirmed, &mut events)?;
    let round_json = round_model(tx, a.round_id)?;
    Ok(Out::ok(json!({
        "action": action_model(tx, &a, false, round_json)?,
        "message": if confirmed { "Accusation confirmée." } else { "Accusation niée." },
    }))
    .with(events))
}

// ─── Joueur déconnecté ou inactif : l'hôte (ou son délégué) décide ──────────

const NOT_HOST: &str = "Seul l'hôte peut décider pour un joueur déconnecté.";

fn assert_running(g: &Game) -> AppResult<()> {
    if !g.in_progress() {
        return Err(AppError::rule("La partie n'est pas en cours."));
    }
    Ok(())
}

/// Seul l'hôte du salon décide pour un joueur absent ; s'il est lui-même absent de
/// `game.{id}` depuis HOST_GRACE_SECONDS, le premier joueur connecté (non exclu,
/// dans l'ordre de passage) décide à sa place (audit QA-04).
fn assert_decider(c: &impl Q, env: &Env, g: &Game, player_id: i64) -> AppResult<()> {
    let host = game_room(c, g)?.map(|r| r.created_by);
    if host == Some(player_id) {
        return Ok(());
    }
    let mut candidates: Vec<i64> = seats(c, g.id)?.into_iter().filter(|s| !s.is_excluded).map(|s| s.player_id).collect();
    candidates.sort_unstable();
    match host_delegate(env, &game_channel(g.id), host, &candidates) {
        Some(d) if d == player_id => Ok(()),
        Some(d) => Err(AppError::rule(format!(
            "L'hôte est absent : c'est {} qui décide à sa place.",
            player_or_404(c, d)?.pseudo
        ))),
        None => Err(AppError::rule(NOT_HOST)),
    }
}

/// Présence en mémoire : le joueur doit être hors ligne.
/// Le joueur est hors ligne depuis au moins [`AFK_GRACE_SECONDS`] (O7).
fn assert_offline(env: &Env, game_id: i64, p: &Player) -> AppResult<()> {
    let Some(away) = env.hub.offline_for(&game_channel(game_id), p.id) else {
        return Err(AppError::rule(format!("{} est de nouveau connecté : laisse-lui le temps de jouer.", p.pseudo)));
    };
    let away = away.as_secs();
    if away < AFK_GRACE_SECONDS {
        return Err(AppError::rule(format!(
            "{} vient de se déconnecter : attends encore {} s, il revient peut-être.",
            p.pseudo,
            AFK_GRACE_SECONDS - away
        )));
    }
    Ok(())
}

/// Question ou accusation du joueur courant qui attend encore la cible.
fn pending_action_of(c: &impl Q, r: &Round) -> AppResult<Option<Action>> {
    let last = round_actions(c, r.id)?.into_iter().filter(|a| a.player_id == r.current_player_id).max_by_key(|a| a.id);
    Ok(last.filter(|a| if a.is_question() { a.is_valid && a.answer.is_none() } else { a.accusation_confirmed.is_none() }))
}

/// Qui la partie attend-elle ? (joueur, raison, action en attente)
fn find_blocker(c: &impl Q, r: &Round) -> AppResult<(Player, &'static str, Option<Action>)> {
    let pending = pending_action_of(c, r)?;
    if pending.is_none() {
        let draw = round_actions(c, r.id)?
            .into_iter()
            .filter(|a| a.player_id == r.current_player_id && matches!(a.card_draw_status.as_deref(), Some("pending" | "drawn")))
            .max_by_key(|a| a.id);
        if let Some(d) = draw {
            return Ok((player_or_404(c, d.player_id)?, "draw", Some(d)));
        }
        if c.exists("SELECT 1 FROM actions WHERE round_id = ?1 AND player_id = ?2", [r.id, r.current_player_id])? {
            return Err(AppError::rule("Personne ne bloque la partie pour l'instant."));
        }
        return Ok((player_or_404(c, r.current_player_id)?, "turn", None));
    }
    let p = pending.expect("action en attente");
    let target = player_or_404(c, p.target_player_id.unwrap_or_default())?;
    let reason = if p.is_question() { "answer" } else { "accusation" };
    Ok((target, reason, Some(p)))
}

/// POST /games/{game}/skip-turn — hôte
///
/// `expected_reason` / `expected_player_id` / `expected_action_id` (facultatifs,
/// envoyés par le front) : le blocage que l'hôte voyait en cliquant. S'il a
/// changé entre-temps (l'accusé vient de confirmer, le tour est passé à
/// quelqu'un d'autre…), refus : sinon le passage frapperait le blocage suivant
/// et le tour avancerait deux fois.
pub fn skip_turn(tx: &Transaction, env: &Env, game_id: i64, input: &Input) -> AppResult<Out> {
    let g = game_or_404(tx, game_id)?;
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let expected_reason = v.opt_str("expected_reason", None, None);
    v.in_list("expected_reason", expected_reason.as_ref(), &["turn", "answer", "accusation", "draw"]);
    let expected_player = v.opt_int("expected_player_id");
    let expected_action = v.opt_int("expected_action_id");
    v.finish()?;
    let host = player_or_404(tx, pid.expect("validé"))?;
    assert_running(&g)?;
    if g.voting() {
        return Err(AppError::rule("Les joueurs choisissent encore leurs personnages."));
    }
    assert_decider(tx, env, &g, host.id)?;
    let r = current_round(tx, g.id)?.ok_or_else(|| AppError::rule("Aucun tour en cours."))?;
    let (blocker, reason, pending) = find_blocker(tx, &r)?;
    if let Some(expected) = &expected_reason {
        let seen = (expected.as_str(), expected_player, expected_action);
        if seen != (reason, Some(blocker.id), pending.as_ref().map(|a| a.id)) {
            return Err(AppError::rule("La partie a changé entre-temps : vérifie qui elle attend avant de passer un tour."));
        }
    }
    if reason == "answer" {
        // Une question attend toujours sa réponse : seul recours, l'exclusion
        return Err(AppError::rule(if env.hub.is_online(&game_channel(g.id), blocker.id) {
            format!(
                "{} doit répondre à la question : laisse-lui le temps. S'il ne répond toujours pas, tu pourras l'exclure après {} minutes d'attente.",
                blocker.pseudo,
                INACTIVE_SECONDS / 60
            )
        } else {
            format!("{} doit répondre à la question : attends son retour, ou exclus-le de la partie.", blocker.pseudo)
        }));
    }
    if blocker.id == host.id {
        return Err(AppError::rule("C'est à toi de jouer : tu ne peux pas passer ton propre tour."));
    }
    assert_offline(env, g.id, &blocker)?;

    let mut events = vec![Event::on(
        game_channel(g.id),
        "turn.skipped",
        json!({ "reason": reason, "action_id": pending.as_ref().map(|a| a.id), "player": brief(&blocker), "skipped_by": brief(&host) }),
    )];
    match (reason, pending) {
        ("accusation", Some(a)) => {
            // Le serveur tranche : nom proposé == vrai personnage (casse, accents, espaces ignorés)
            let truth = character_in_game(tx, g.id, a.target_player_id.unwrap_or_default())?;
            let proposed = a.character_name.clone().or(a.content.clone()).unwrap_or_default();
            let correct = truth.is_some_and(|c| squish_ascii(&c.name) == squish_ascii(&proposed));
            resolve_accusation(tx, &a, correct, &mut events)?;
        }
        ("draw", Some(a)) => expire_card_draw(tx, a.id, &mut events)?,
        _ => advance_round(tx, &r, None, &mut events)?,
    }
    Ok(Out::ok(json!({ "message": format!("Tour de {} passé.", blocker.pseudo), "reason": reason })).with(events))
}

/// POST /games/{game}/actions/{action}/correct-answer — hôte, oui ⇄ non
pub fn correct_answer(tx: &Transaction, game_id: i64, action_id: i64, input: &Input) -> AppResult<Out> {
    let g = game_or_404(tx, game_id)?;
    let a = action(tx, action_id)?.ok_or(AppError::NotFound)?;
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    let value = v.req_str("answer", None, None);
    v.in_list("answer", value.as_ref(), &["yes", "no"]);
    v.finish()?;
    let (host, value) = (player_or_404(tx, pid.expect("validé"))?, value.expect("validé"));

    // Hôte seulement : corriger une réponse ne débloque rien, pas de délégation
    assert_running(&g)?;
    if g.voting() {
        return Err(AppError::rule("Les joueurs choisissent encore leurs personnages."));
    }
    if game_room(tx, &g)?.map(|r| r.created_by) != Some(host.id) {
        return Err(AppError::rule("Seul l'hôte peut corriger une réponse."));
    }
    if round(tx, a.round_id)?.map(|r| r.game_id) != Some(g.id) {
        return Err(AppError::rule("Cette question n'appartient pas à la partie."));
    }
    if !a.is_question() || !a.is_valid {
        return Err(AppError::rule("Seule une question valide peut être corrigée."));
    }
    let previous = a.answer.clone().unwrap_or_default();
    if !matches!(previous.as_str(), "yes" | "no") {
        return Err(AppError::rule("Seules les réponses oui / non peuvent être corrigées."));
    }
    let respond = |a: &Action| json!({ "action_id": a.id, "answer": a.answer, "answer_corrected_from": a.answer_corrected_from, "message": "Réponse corrigée." });
    if previous == value {
        return Ok(Out::ok(respond(&a)));
    }
    // On garde la réponse d'ORIGINE ; y revenir efface la trace.
    let original = a.answer_corrected_from.clone().unwrap_or_else(|| previous.clone());
    let now = now_db();
    if original == value {
        tx.run("UPDATE actions SET answer = ?1, answer_corrected_from = NULL, answer_corrected_at = NULL, updated_at = ?2 WHERE id = ?3", (&value, &now, a.id))?;
    } else {
        tx.run("UPDATE actions SET answer = ?1, answer_corrected_from = ?2, answer_corrected_at = ?3, updated_at = ?3 WHERE id = ?4", (&value, &original, &now, a.id))?;
    }
    let a = action(tx, a.id)?.expect("action");
    let answerer = player_or_404(tx, a.target_player_id.unwrap_or_default())?;
    let event = Event::on(
        game_channel(g.id),
        "answer.corrected",
        json!({
            "action_id": a.id,
            "round_id": a.round_id,
            "answer": a.answer,
            "previous_answer": previous,
            "answer_corrected_from": a.answer_corrected_from,
            "question": a.content,
            "answerer": brief(&answerer),
            "host": brief(&host),
        }),
    );
    Ok(Out::ok(respond(&a)).event(event))
}

/// Un joueur hors ligne peut être exclu après AFK_GRACE_SECONDS (mesurées par le
/// serveur, O7). Connecté, seulement
/// s'il est celui que la partie attend, depuis INACTIVE_SECONDS (audit QA-10) ;
/// jamais pendant le vote des personnages.
fn assert_excludable(c: &impl Q, env: &Env, g: &Game, target: &Player) -> AppResult<()> {
    if !env.hub.is_online(&game_channel(g.id), target.id) {
        return assert_offline(env, g.id, target);
    }
    let online = || AppError::rule(format!("{} est de nouveau connecté : laisse-lui le temps de jouer.", target.pseudo));
    if g.voting() {
        return Err(online());
    }
    let Some(r) = current_round(c, g.id)? else { return Err(online()) };
    let Ok((blocker, reason, pending)) = find_blocker(c, &r) else { return Err(online()) };
    if blocker.id != target.id {
        return Err(online());
    }
    // Depuis quand la partie l'attend : sa question / accusation en attente, ou
    // le début de son tour (dernier mouvement du round)
    let since: Option<String> = match (reason, &pending) {
        ("answer" | "accusation", Some(a)) => a.created_at.clone(),
        _ => c.one(
            "SELECT MAX(t) FROM (SELECT COALESCE(updated_at, created_at) AS t FROM rounds WHERE id = ?1
                                 UNION ALL SELECT updated_at FROM actions WHERE round_id = ?1)",
            [r.id],
        )?,
    };
    // Date inconnue (lignes anciennes) : rien ne permet d'attendre, on n'attend pas
    let idle = since.as_deref().and_then(clock::parse).map_or(INACTIVE_SECONDS, |t| (clock::now() - t).whole_seconds());
    if idle < INACTIVE_SECONDS {
        let left = INACTIVE_SECONDS - idle;
        return Err(AppError::rule(format!(
            "{} est connecté : s'il ne joue toujours pas, tu pourras l'exclure dans {} min {:02} s.",
            target.pseudo,
            left / 60,
            left % 60
        )));
    }
    Ok(())
}

/// POST /games/{game}/players/{player}/exclude — l'exclu et son binôme sont éliminés.
///
/// - L'hôte (ou son délégué) exclut un joueur absent, ou connecté mais inactif
///   (voir `assert_excludable`), y compris pendant le vote des personnages.
/// - Un joueur s'exclut lui-même (`player` = soi, audit QA-08) : il quitte la
///   partie, à tout moment, avec les mêmes conséquences.
pub fn exclude(tx: &Transaction, env: &Env, game_id: i64, target_id: i64, input: &Input) -> AppResult<Out> {
    let g = game_or_404(tx, game_id)?;
    let target = player_or_404(tx, target_id)?;
    let mut v = V::new(input);
    let pid = v.player(tx, "player_id")?;
    v.finish()?;
    let host = player_or_404(tx, pid.expect("validé"))?;
    let voluntary = target.id == host.id;

    assert_running(&g)?;
    if !voluntary {
        assert_decider(tx, env, &g, host.id)?;
    }
    let seated = seats(tx, g.id)?;
    let Some(seat) = seated.iter().find(|s| s.player_id == target.id) else {
        return Err(AppError::rule(if voluntary {
            "Tu ne joues pas dans cette partie.".to_string()
        } else {
            format!("{} ne joue pas dans cette partie.", target.pseudo)
        }));
    };
    if seat.is_eliminated {
        return Err(AppError::rule(if voluntary {
            "Tu es déjà éliminé : la partie ne t'attend plus.".to_string()
        } else {
            format!("{} est déjà éliminé.", target.pseudo)
        }));
    }
    if !voluntary {
        assert_excludable(tx, env, &g, &target)?;
    }
    let partner = seated.iter().find(|s| s.binome_id == seat.binome_id && s.player_id != target.id && !s.is_eliminated);

    let r = current_round(tx, g.id)?;
    let round_number = match &r {
        Some(r) => r.number,
        None => tx.one("SELECT COALESCE(MAX(number), 0) FROM rounds WHERE game_id = ?1", [g.id])?,
    };
    let now = now_db();
    tx.run(
        "UPDATE binome_player SET is_eliminated = 1, is_excluded = 1, eliminated_round = ?1, updated_at = ?2 WHERE binome_id = ?3 AND player_id = ?4",
        (round_number, &now, seat.binome_id, target.id),
    )?;
    if let Some(p) = partner {
        tx.run(
            "UPDATE binome_player SET is_eliminated = 1, eliminated_round = ?1, updated_at = ?2 WHERE binome_id = ?3 AND player_id = ?4",
            (round_number, &now, p.binome_id, p.player_id),
        )?;
    }

    // Question / accusation en attente impliquant un éliminé : supprimée
    let removed: Vec<i64> = std::iter::once(target.id).chain(partner.map(|p| p.player_id)).collect();
    let (mut cancelled, mut advance) = (None, false);
    if let Some(r) = &r {
        let pending = pending_action_of(tx, r)?;
        if removed.contains(&r.current_player_id) {
            cancelled = pending;
            advance = true;
        } else if pending.as_ref().is_some_and(|p| p.target_player_id.is_some_and(|t| removed.contains(&t))) {
            cancelled = pending;
        }
    }
    if let Some(a) = &cancelled {
        tx.run("DELETE FROM actions WHERE id = ?1", [a.id])?;
        if !advance {
            // Son auteur rejoue : son tour repart de maintenant (délai d'inactivité)
            if let Some(r) = &r {
                tx.run("UPDATE rounds SET updated_at = ?1 WHERE id = ?2", (&now, r.id))?;
            }
        }
    }

    let partner_player = partner.map(|p| Player { id: p.player_id, pseudo: p.pseudo.clone() });
    let mut events = vec![Event::on(
        game_channel(g.id),
        "player.excluded",
        json!({
            "player": brief(&target),
            "partner": partner_player.as_ref().map(brief),
            "excluded_by": brief(&host),
            "cancelled_action_id": cancelled.as_ref().map(|a| a.id),
        }),
    )];
    if let Some(winners) = check_game_over(tx, g.id)? {
        end_game(tx, g.id, &winners, false, &mut events)?;
    } else if g.voting() {
        // L'exclu était peut-être le dernier vote attendu
        crate::services::game::settle_votes(tx, &g, &mut events)?;
    } else if advance {
        if let Some(r) = &r {
            let fresh = round(tx, r.id)?.expect("round");
            advance_round(tx, &fresh, Some(fresh.current_player_id), &mut events)?;
        }
    }
    let msg = match (&partner_player, voluntary) {
        (Some(p), true) => format!("Tu as quitté la partie : ton binôme {} est éliminé avec toi.", p.pseudo),
        (None, true) => "Tu as quitté la partie.".to_string(),
        (Some(p), false) => format!("{} est exclu, son binôme {} est éliminé.", target.pseudo, p.pseudo),
        (None, false) => format!("{} est exclu.", target.pseudo),
    };
    Ok(Out::message(&msg).with(events))
}


#[cfg(test)]
mod tests {
    use super::*;

    fn seat(binome: i64, player: i64, eliminated: bool) -> Seat {
        Seat {
            binome_id: binome,
            is_orphan: false,
            universe_id: 1,
            player_id: player,
            pseudo: format!("p{player}"),
            character_id: player,
            character_vote: None,
            score: 0,
            is_eliminated: eliminated,
            is_excluded: false,
            eliminated_round: None,
        }
    }

    fn over(seated: Vec<Seat>) -> Option<Vec<i64>> {
        winners(seated).map(|w| w.iter().map(|s| s.player_id).collect())
    }

    #[test]
    fn game_over_rules() {
        // Deux paires intactes : la partie continue
        assert_eq!(over(vec![seat(1, 1, false), seat(1, 2, false), seat(2, 3, false), seat(2, 4, false)]), None);
        // Une paire intacte, l'autre tombée : la paire gagne
        assert_eq!(over(vec![seat(1, 1, false), seat(1, 2, false), seat(2, 3, true), seat(2, 4, true)]), Some(vec![1, 2]));
        // Une paire intacte + un rescapé : continue
        assert_eq!(over(vec![seat(1, 1, false), seat(1, 2, false), seat(2, 3, false), seat(2, 4, true)]), None);
        // À 3 joueurs (un binôme + l'orphelin) : tout le monde en vie, la partie continue
        assert_eq!(over(vec![seat(1, 1, false), seat(1, 2, false), seat(3, 5, false)]), None);
        // À 3 : l'orphelin tombe, le binôme intact gagne
        assert_eq!(over(vec![seat(1, 1, false), seat(1, 2, false), seat(3, 5, true)]), Some(vec![1, 2]));
        // À 3 : un membre du binôme tombe, rescapé + orphelin intact : continue
        assert_eq!(over(vec![seat(1, 1, false), seat(1, 2, true), seat(3, 5, false)]), None);
        // Orphelin en vie seul face à des rescapés éliminés : il gagne
        assert_eq!(over(vec![seat(1, 1, true), seat(1, 2, true), seat(3, 5, false)]), Some(vec![5]));
        // Aucune équipe intacte, un seul rescapé : il gagne seul
        assert_eq!(over(vec![seat(1, 1, false), seat(1, 2, true), seat(2, 3, true), seat(2, 4, true)]), Some(vec![1]));
    }

    // ─── Partie en base (audit QA : QA-03 fin de partie, QA-05 passage de tour) ──

    use crate::http::input::Caller;
    use axum::http::StatusCode;
    use std::sync::Arc;

    /// Partie de 4 en cours, vote terminé : binômes {1 (hôte), 2} et {3, 4} ;
    /// round 1 au tour de 2. Personne n'est connecté (hub vide).
    fn table(tag: &str) -> (std::path::PathBuf, crate::db::Db, Env) {
        let dir = std::env::temp_dir().join(format!("binome-play-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::db::Db::open(&dir.join("t.sqlite")).unwrap();
        db.with_writer(|c| {
            c.execute_batch(
                "INSERT INTO universes (id, name, slug) VALUES (1, 'U1', 'u1'), (2, 'U2', 'u2');
                 INSERT INTO characters (id, universe_id, name, slug, forbidden_words) VALUES
                   (1, 1, 'Alpha', 'alpha', '[]'), (2, 1, 'Beta', 'beta', '[]'), (3, 2, 'Gamma', 'gamma', '[]'), (4, 2, 'Delta', 'delta', '[]');
                 INSERT INTO players (id, pseudo) VALUES (1, 'Hote'), (2, 'Bea'), (3, 'Cid'), (4, 'Dan');
                 INSERT INTO rooms (id, code, created_by) VALUES (7, 'ABCDEF', 1);
                 INSERT INTO games (id, room_id, status, characters_confirmed_at) VALUES (50, 7, 'in_progress', '2026-12-13 10:00:00');
                 INSERT INTO binomes (id, game_id, universe_id) VALUES (1, 50, 1), (2, 50, 2);
                 INSERT INTO binome_player (binome_id, player_id, character_id) VALUES (1, 1, 1), (1, 2, 2), (2, 3, 3), (2, 4, 4);
                 INSERT INTO rounds (id, game_id, number, current_player_id) VALUES (60, 50, 1, 2);",
            )?;
            Ok(())
        })
        .unwrap();
        let env = Env { prefix: String::new(), hub: crate::realtime::hub::Hub::new(), profile_secret: Arc::new(b"s".to_vec()), admin_pseudo: None };
        (dir, db, env)
    }

    /// Requête faite par `caller` (jeton valide de ce joueur).
    fn by(caller: i64, body: Value) -> Input {
        Input(body.as_object().expect("objet").clone(), Caller::Player(caller))
    }

    fn refused(r: AppResult<Out>) -> String {
        match r {
            Err(AppError::Status(code, msg)) if code == StatusCode::CONFLICT => msg,
            Err(e) => panic!("409 attendu, obtenu {e:?}"),
            Ok(_) => panic!("409 attendu, requête acceptée"),
        }
    }

    /// QA-03 : une fois la partie close, réponse et confirmation restées en
    /// attente sont refusées, et une seconde fin ne change rien.
    #[test]
    fn nothing_moves_after_the_end() {
        let (dir, db, _) = table("fin");
        db.with_writer(|c| {
            let tx = c.transaction()?;
            tx.execute_batch(
                "INSERT INTO actions (id, round_id, player_id, target_player_id, type, content, character_name, is_valid) VALUES
                   (70, 60, 2, 3, 'accusation', 'Gamma', 'Gamma', 1),
                   (71, 60, 2, 4, 'question', 'Est-ce un humain ?', NULL, 1);",
            )?;
            let stats = || tx.one::<i64>("SELECT COUNT(*) FROM game_stats WHERE game_id = 50", []);
            let mut events = vec![];
            end_game(&tx, 50, &[], true, &mut events)?;
            assert_eq!((events.len(), stats()?), (1, 4), "arrêt par l'admin : game.ended, 4 lignes de score");

            assert!(refused(confirm(&tx, 50, 60, 70, &by(3, json!({ "player_id": 3, "confirmed": true })))).contains("terminée"));
            assert!(refused(answer(&tx, 50, 60, 71, &by(4, json!({ "player_id": 4, "answer": "yes" })))).contains("terminée"));
            assert_eq!(tx.one::<i64>("SELECT is_eliminated FROM binome_player WHERE player_id = 3", [])?, 0);
            assert_eq!(tx.one::<Option<String>>("SELECT answer FROM actions WHERE id = 71", [])?, None);

            // Seconde fin par un autre chemin (gagnants désignés) : ignorée
            let winners: Vec<Seat> = seats(&tx, 50)?.into_iter().filter(|s| s.binome_id == 1).collect();
            let mut again = vec![];
            end_game(&tx, 50, &winners, false, &mut again)?;
            assert!(again.is_empty(), "aucun second game.ended");
            assert_eq!(stats()?, 4, "aucune ligne de score en double");
            assert!(tx.one::<Option<String>>("SELECT ended_by_admin_at FROM games WHERE id = 50", [])?.is_some(), "toujours « arrêtée »");
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-05 : l'hôte passe le tour de l'accusé déconnecté pendant que celui-ci,
    /// revenu, nie l'accusation. Le passage visait l'accusation : il ne doit pas
    /// frapper le tour suivant (celui de l'accusé lui-même).
    #[test]
    fn skip_turn_checks_what_the_host_saw() {
        let (dir, db, env) = table("passe");
        env.hub.age(Duration::from_secs(31)); // tous hors ligne depuis plus de 30 s (O7)
        db.with_writer(|c| {
            let tx = c.transaction()?;
            tx.execute(
                "INSERT INTO actions (id, round_id, player_id, target_player_id, type, content, character_name, is_valid) VALUES (70, 60, 2, 3, 'accusation', 'Delta', 'Delta', 1)",
                [],
            )?;
            let turn = || tx.one::<i64>("SELECT current_player_id FROM rounds WHERE id = 60", []);
            let seen_accusation = json!({ "player_id": 1, "expected_reason": "accusation", "expected_player_id": 3, "expected_action_id": 70 });

            // L'accusé nie : le tour passe à lui (3)
            confirm(&tx, 50, 60, 70, &by(3, json!({ "player_id": 3, "confirmed": false })))?;
            assert_eq!(turn()?, 3);

            // Le passage de l'hôte arrive ensuite : refusé, le tour de 3 n'est pas sauté
            assert!(refused(skip_turn(&tx, &env, 50, &by(1, seen_accusation))).contains("a changé"));
            assert_eq!(turn()?, 3);

            // Ce que l'hôte voit maintenant (3 doit jouer, hors ligne) : accepté
            let seen_turn = json!({ "player_id": 1, "expected_reason": "turn", "expected_player_id": 3, "expected_action_id": null });
            skip_turn(&tx, &env, 50, &by(1, seen_turn))?;
            assert_eq!(turn()?, 4);

            // Ancien front (sans blocage attendu) : comportement d'avant, accepté
            skip_turn(&tx, &env, 50, &by(1, json!({ "player_id": 1 })))?;
            assert_eq!(tx.one::<i64>("SELECT COUNT(*) FROM rounds WHERE game_id = 50", [])?, 2, "round suivant ouvert");
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ─── Lot 5 : recours en cas d'absence (QA-02, QA-04, QA-08, QA-10) ──────────

    use crate::realtime::hub::{Member, Outgoing};
    use std::time::Duration;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

    /// Connecte ces joueurs au canal de présence (garder les récepteurs en vie).
    fn online(env: &Env, channel: &str, ids: &[i64]) -> Vec<UnboundedReceiver<Outgoing>> {
        ids.iter()
            .map(|&id| {
                let (out, rx) = unbounded_channel();
                let conn = env.hub.register(Some(id), out);
                env.hub.subscribe(conn, channel, Some(Member { id, pseudo: format!("p{id}") }));
                rx
            })
            .collect()
    }

    fn names(out: &Out) -> Vec<&'static str> {
        out.events.iter().map(|e| e.name).collect()
    }

    /// QA-08 : « Abandonner » = le joueur s'exclut lui-même, sans l'hôte ni délai,
    /// avec les conséquences d'une exclusion (ici la fin de la partie).
    #[test]
    fn a_player_can_leave_the_game() {
        let (dir, db, env) = table("abandon");
        let _rx = online(&env, "game.50", &[1, 2, 3, 4]);
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let out = exclude(&tx, &env, 50, 3, &by(3, json!({ "player_id": 3 })))?;
            assert_eq!(out.body["message"], "Tu as quitté la partie : ton binôme Dan est éliminé avec toi.");
            assert_eq!(names(&out), ["player.excluded", "game.ended"]);
            assert_eq!(out.events[0].data["excluded_by"]["id"], 3);
            assert_eq!(tx.one::<i64>("SELECT is_excluded FROM binome_player WHERE player_id = 3", [])?, 1);
            assert_eq!(tx.one::<String>("SELECT status FROM games WHERE id = 50", [])?, "finished");
            // Une seconde fois (double clic, autre onglet) : rien ne bouge
            assert!(refused(exclude(&tx, &env, 50, 3, &by(3, json!({ "player_id": 3 })))).contains("n'est pas en cours"));
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-04 : l'hôte absent depuis 30 s, le premier joueur connecté (ordre de
    /// passage) décide à sa place ; plus personne dès que l'hôte revient.
    #[test]
    fn the_delegate_decides_when_the_host_is_away() {
        let (dir, db, env) = table("delegue");
        let _rx = online(&env, "game.50", &[2, 3]);
        db.with_writer(|c| {
            let tx = c.transaction()?;
            tx.execute("UPDATE rounds SET current_player_id = 4 WHERE id = 60", [])?;
            let skip = |who: i64| skip_turn(&tx, &env, 50, &by(who, json!({ "player_id": who })));
            // L'hôte vient de partir : personne ne décide encore
            assert!(refused(skip(2)).contains("Seul l'hôte"));
            env.hub.age(Duration::from_secs(31));
            // Bea (2) est la déléguée ; Cid (3), connecté lui aussi, ne l'est pas
            assert!(refused(skip(3)).contains("c'est Bea qui décide"));
            skip(2)?;
            assert_eq!(tx.one::<i64>("SELECT COUNT(*) FROM rounds WHERE game_id = 50", [])?, 2, "tour de Dan passé, round suivant");
            // L'hôte revient : il reprend la main
            let _host = online(&env, "game.50", &[1]);
            assert!(refused(exclude(&tx, &env, 50, 4, &by(2, json!({ "player_id": 2 })))).contains("Seul l'hôte"));
            exclude(&tx, &env, 50, 4, &by(1, json!({ "player_id": 1 })))?;
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-10 : un joueur connecté que la partie attend depuis 3 min peut être
    /// exclu ; pas avant, et jamais un joueur connecté qu'elle n'attend pas.
    #[test]
    fn an_idle_player_can_be_excluded_after_three_minutes() {
        let (dir, db, env) = table("inactif");
        let _rx = online(&env, "game.50", &[1, 2, 3, 4]);
        db.with_writer(|c| {
            let tx = c.transaction()?;
            tx.execute(
                "INSERT INTO actions (id, round_id, player_id, target_player_id, type, content, is_valid, created_at, updated_at)
                 VALUES (70, 60, 2, 3, 'question', 'Est-ce un humain ?', 1, ?1, ?1)",
                [clock::in_seconds_db(-60)],
            )?;
            let host = |target: i64| exclude(&tx, &env, 50, target, &by(1, json!({ "player_id": 1 })));
            assert!(refused(host(4)).contains("de nouveau connecté"), "Dan n'est pas attendu");
            let early = refused(host(3));
            assert!(early.contains("dans 2 min 00 s") || early.contains("dans 1 min 59 s"), "{early}");
            // « Passer » renvoie vers l'exclusion, avec le bon délai
            let skip = refused(skip_turn(&tx, &env, 50, &by(1, json!({ "player_id": 1 }))));
            assert!(skip.contains("après 3 minutes"), "{skip}");
            tx.execute("UPDATE actions SET created_at = ?1 WHERE id = 70", [clock::in_seconds_db(-INACTIVE_SECONDS - 5)])?;
            let out = host(3)?;
            assert_eq!(out.events[0].name, "player.excluded");
            assert_eq!(out.events[0].data["cancelled_action_id"], 70);
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Partie de 5 au vote des personnages : binômes {1 (hôte), 2} (univers 1),
    /// {3, 4} (univers 2), orphelin 5 (univers 3). Univers 4 libre pour un retirage.
    fn vote_table(tag: &str) -> (std::path::PathBuf, crate::db::Db, Env) {
        let (dir, db, env) = table(tag);
        db.with_writer(|c| {
            c.execute_batch(
                "DELETE FROM rounds; DELETE FROM binomes;
                 UPDATE characters SET verif_manual = 1;
                 INSERT INTO universes (id, name, slug) VALUES (3, 'U3', 'u3'), (4, 'U4', 'u4');
                 INSERT INTO characters (id, universe_id, name, slug, forbidden_words, verif_manual) VALUES
                   (5, 3, 'Eta', 'eta', '[]', 1), (6, 3, 'Theta', 'theta', '[]', 1),
                   (7, 4, 'Iota', 'iota', '[]', 1), (8, 4, 'Kappa', 'kappa', '[]', 1);
                 INSERT INTO players (id, pseudo) VALUES (5, 'Eve');
                 UPDATE games SET characters_confirmed_at = NULL, draw_number = 1 WHERE id = 50;
                 INSERT INTO binomes (id, game_id, universe_id, is_orphan) VALUES (1, 50, 1, 0), (2, 50, 2, 0), (3, 50, 3, 1);
                 INSERT INTO binome_player (binome_id, player_id, character_id) VALUES (1, 1, 1), (1, 2, 2), (2, 3, 3), (2, 4, 4), (3, 5, 5);",
            )?;
            Ok(())
        })
        .unwrap();
        (dir, db, env)
    }

    /// QA-02 : pendant le vote, l'hôte exclut un joueur hors ligne ; s'il était le
    /// dernier vote attendu, le vote se conclut et le premier round commence.
    #[test]
    fn excluding_the_last_voter_closes_the_vote() {
        let (dir, db, env) = vote_table("vote");
        let _rx = online(&env, "game.50", &[1, 2, 3, 4]);
        env.hub.age(Duration::from_secs(31)); // Eve (5) hors ligne depuis plus de 30 s
        db.with_writer(|c| {
            let tx = c.transaction()?;
            tx.execute("UPDATE binome_player SET character_vote = 'accepted' WHERE player_id IN (1, 2, 3, 4)", [])?;
            // Passer le tour reste impossible pendant le vote ; exclure un connecté aussi
            assert!(refused(skip_turn(&tx, &env, 50, &by(1, json!({ "player_id": 1 })))).contains("choisissent encore"));
            assert!(refused(exclude(&tx, &env, 50, 4, &by(1, json!({ "player_id": 1 })))).contains("de nouveau connecté"));
            let out = exclude(&tx, &env, 50, 5, &by(1, json!({ "player_id": 1 })))?;
            assert_eq!(names(&out), ["player.excluded", "round.started", "character.vote.cast"]);
            assert!(tx.one::<Option<String>>("SELECT characters_confirmed_at FROM games WHERE id = 50", [])?.is_some());
            assert_eq!(tx.one::<i64>("SELECT current_player_id FROM rounds WHERE game_id = 50", [])?, 1);
            // L'exclu revenu ne peut plus voter
            let vote = crate::services::game::vote_character(&tx, &env, 50, &by(5, json!({ "player_id": 5, "character_id": 5, "accepted": true })));
            assert!(refused(vote).contains("terminé"));
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-02 : exclusion pendant le vote puis demande de changement : le retirage
    /// ne concerne que les joueurs encore en jeu. Le binôme exclu reste tel quel
    /// (exclu, 0 point) et son univers n'est pas redonné.
    #[test]
    fn a_redraw_after_an_exclusion_keeps_the_excluded_pair() {
        let (dir, db, env) = vote_table("retirage");
        let _rx = online(&env, "game.50", &[1, 2, 5]);
        env.hub.age(Duration::from_secs(31)); // Cid (3) hors ligne depuis plus de 30 s
        db.with_writer(|c| {
            let tx = c.transaction()?;
            let out = exclude(&tx, &env, 50, 3, &by(1, json!({ "player_id": 1 })))?;
            assert_eq!(names(&out), ["player.excluded"], "vote toujours en cours : 3 joueurs attendus");
            for (who, character, accepted) in [(1, 1, true), (2, 2, true), (5, 5, false)] {
                let body = json!({ "player_id": who, "character_id": character, "accepted": accepted });
                crate::services::game::vote_character(&tx, &env, 50, &by(who, body))?;
            }
            assert_eq!(tx.one::<i64>("SELECT draw_number FROM games WHERE id = 50", [])?, 2, "retirage");
            let seated = seats(&tx, 50)?;
            let kept: Vec<(i64, bool, bool, i64)> =
                seated.iter().filter(|s| s.is_eliminated).map(|s| (s.player_id, s.is_excluded, s.is_eliminated, s.universe_id)).collect();
            assert_eq!(kept, [(3, true, true, 2), (4, false, true, 2)]);
            let alive: Vec<&Seat> = seated.iter().filter(|s| !s.is_eliminated).collect();
            assert_eq!(alive.len(), 3);
            assert!(alive.iter().all(|s| s.universe_id != 2 && s.character_vote.is_none()), "univers 2 pris, votes remis à zéro");
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ─── Lot 8 (O7, QA-18) ───────────────────────────────────────────────────────

    /// O7 : passer le tour d'un absent ou l'exclure attend 30 s d'absence, mesurées
    /// par le serveur : un rechargement de page ou une micro-coupure ne suffit pas.
    #[test]
    fn an_absent_player_is_given_thirty_seconds() {
        let (dir, db, env) = table("absent");
        let _rx = online(&env, "game.50", &[1, 3, 4]);
        db.with_writer(|c| {
            let tx = c.transaction()?;
            // Bea (2) doit jouer et vient de perdre sa connexion
            let early = refused(skip_turn(&tx, &env, 50, &by(1, json!({ "player_id": 1 }))));
            assert!(early.contains("Bea vient de se déconnecter : attends encore"), "{early}");
            assert!(refused(exclude(&tx, &env, 50, 2, &by(1, json!({ "player_id": 1 })))).contains("vient de se déconnecter"));
            env.hub.age(Duration::from_secs(31));
            skip_turn(&tx, &env, 50, &by(1, json!({ "player_id": 1 })))?;
            assert_eq!(tx.one::<i64>("SELECT current_player_id FROM rounds WHERE id = 60", [])?, 3, "tour de Bea passé");
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QA-18 : pendant le vote, l'admin a désactivé des binômes et il ne reste plus
    /// assez d'univers pour un nouveau tirage. Le dernier vote conclut quand même :
    /// chacun garde son personnage, aucune demande de changement n'est décomptée.
    #[test]
    fn the_vote_ends_when_no_redraw_is_possible() {
        let (dir, db, env) = vote_table("sans-retirage");
        let _rx = online(&env, "game.50", &[1, 2, 3, 4, 5]);
        db.with_writer(|c| {
            let tx = c.transaction()?;
            // Un seul univers jouable pour 3 équipes
            tx.execute("UPDATE characters SET hidden = 1 WHERE universe_id <> 1", [])?;
            let vote = |who: i64, character: i64, accepted: bool| {
                let body = json!({ "player_id": who, "character_id": character, "accepted": accepted });
                crate::services::game::vote_character(&tx, &env, 50, &by(who, body))
            };
            for (who, character, accepted) in [(1, 1, true), (2, 2, true), (3, 3, false), (4, 4, true)] {
                vote(who, character, accepted)?;
            }
            let out = vote(5, 5, true)?;
            assert_eq!(names(&out), ["round.started", "character.vote.cast"]);
            assert_eq!(out.events[1].data["characters_kept"], true);
            assert_eq!(out.events[1].data["change_player_ids"], json!([3]));
            assert!(tx.one::<Option<String>>("SELECT characters_confirmed_at FROM games WHERE id = 50", [])?.is_some(), "vote clos");
            assert_eq!(tx.one::<i64>("SELECT draw_number FROM games WHERE id = 50", [])?, 1, "pas de nouveau tirage");
            assert_eq!(tx.one::<i64>("SELECT character_id FROM binome_player WHERE player_id = 3", [])?, 3, "personnage gardé");
            let g = game_or_404(&tx, 50)?;
            assert_eq!(g.character_changes_left(3), crate::services::common::MAX_CHARACTER_CHANGES, "demande non décomptée");
            Ok(())
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
