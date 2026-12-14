//! Hub temps réel en mémoire : connexions, abonnements, présence, diffusion.
//!
//! Remplace Reverb. La présence est dédupliquée par joueur : plusieurs onglets
//! d'un même joueur = un membre ; `joining` à son premier abonnement,
//! `leaving` quand son dernier se termine (même comportement que Reverb/Pusher).
//! Les messages sont sérialisés une seule fois puis partagés (Arc) entre destinataires.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

/// Event métier à diffuser (après le commit de la transaction qui l'a produit).
#[derive(Debug, Clone)]
pub struct Event {
    pub channels: Vec<String>,
    pub name: &'static str,
    pub data: Value,
}

impl Event {
    pub fn new(channels: Vec<String>, name: &'static str, data: Value) -> Self {
        Self { channels, name, data }
    }
    pub fn on(channel: String, name: &'static str, data: Value) -> Self {
        Self::new(vec![channel], name, data)
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Member {
    pub id: i64,
    pub pseudo: String,
}

pub type ConnId = u64;

/// Code de fermeture envoyé aux connexions d'un joueur dont les jetons sont
/// révoqués (mot de passe posé, profil effacé) : voir [`Hub::disconnect`].
pub const CLOSE_REVOKED: u16 = 4001;

/// Message vers une connexion : texte JSON, ou fermeture décidée par le serveur.
#[derive(Debug, Clone)]
pub enum Outgoing {
    Text(Arc<str>),
    Close(u16, &'static str),
}

pub type Outbox = mpsc::UnboundedSender<Outgoing>;

struct Conn {
    player_id: Option<i64>,
    out: Outbox,
    channels: HashSet<String>,
}

struct State {
    conns: HashMap<ConnId, Conn>,
    /// canal → connexions abonnées
    subscribers: HashMap<String, HashSet<ConnId>>,
    /// canal de présence → joueur → (nombre de connexions, membre)
    presence: HashMap<String, HashMap<i64, (usize, Member)>>,
    /// (canal de présence, joueur) → instant de son départ (dernier `leaving`) ;
    /// retiré à son retour. Voir [`Hub::offline_for`].
    left_at: HashMap<(String, i64), Instant>,
    /// Démarrage du hub : un joueur jamais vu sur un canal est absent depuis là.
    started: Instant,
}

impl Default for State {
    fn default() -> Self {
        Self {
            conns: HashMap::new(),
            subscribers: HashMap::new(),
            presence: HashMap::new(),
            left_at: HashMap::new(),
            started: Instant::now(),
        }
    }
}

/// Au-delà, les départs anciens sont oubliés : `offline_for` retombe sur le
/// démarrage du hub, plus ancien encore, donc le résultat reste vrai (« au moins »).
const LEFT_AT_CAP: usize = 10_000;
const LEFT_AT_KEEP: Duration = Duration::from_secs(3600);

#[derive(Default)]
pub struct Hub {
    state: Mutex<State>,
    next_id: AtomicU64,
}

fn frame(v: Value) -> Arc<str> {
    Arc::from(v.to_string())
}

impl Hub {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn register(&self, player_id: Option<i64>, out: Outbox) -> ConnId {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        self.lock().conns.insert(id, Conn { player_id, out, channels: HashSet::new() });
        id
    }

    /// Abonne la connexion. `member` : Some pour un canal de présence.
    /// Renvoie la liste des membres présents (y compris soi) pour la présence.
    pub fn subscribe(&self, conn: ConnId, channel: &str, member: Option<Member>) -> Vec<Member> {
        let mut st = self.lock();
        let Some(c) = st.conns.get_mut(&conn) else { return vec![] };
        if !c.channels.insert(channel.to_string()) {
            // Déjà abonné : on renvoie simplement l'état courant
            return st.presence.get(channel).map(|m| m.values().map(|(_, mb)| mb.clone()).collect()).unwrap_or_default();
        }
        st.subscribers.entry(channel.to_string()).or_default().insert(conn);

        let Some(member) = member else { return vec![] };
        let entry = st.presence.entry(channel.to_string()).or_default();
        let first = match entry.get_mut(&member.id) {
            Some((n, _)) => {
                *n += 1;
                false
            }
            None => {
                entry.insert(member.id, (1, member.clone()));
                true
            }
        };
        let members: Vec<Member> = entry.values().map(|(_, m)| m.clone()).collect();
        if first {
            st.left_at.remove(&(channel.to_string(), member.id));
            let msg = frame(json!({ "op": "joining", "ch": channel, "member": member }));
            Self::send_to_channel(&st, channel, &msg, Some(conn), Some(member.id));
        }
        members
    }

    pub fn unsubscribe(&self, conn: ConnId, channel: &str) {
        let mut st = self.lock();
        let Some(c) = st.conns.get_mut(&conn) else { return };
        if !c.channels.remove(channel) {
            return;
        }
        let player = c.player_id;
        Self::detach(&mut st, conn, channel, player);
    }

    /// Fin de connexion : retire tous ses abonnements (et diffuse les `leaving`).
    pub fn unregister(&self, conn: ConnId) {
        let mut st = self.lock();
        Self::remove_conn(&mut st, conn);
    }

    fn remove_conn(st: &mut State, conn: ConnId) -> Option<Conn> {
        let c = st.conns.remove(&conn)?;
        for channel in &c.channels {
            Self::detach(st, conn, channel, c.player_id);
        }
        Some(c)
    }

    fn detach(st: &mut State, conn: ConnId, channel: &str, player: Option<i64>) {
        if let Some(set) = st.subscribers.get_mut(channel) {
            set.remove(&conn);
            if set.is_empty() {
                st.subscribers.remove(channel);
            }
        }
        let (Some(pid), Some(members)) = (player, st.presence.get_mut(channel)) else { return };
        let gone = match members.get_mut(&pid) {
            Some((n, _)) if *n > 1 => {
                *n -= 1;
                None
            }
            Some(_) => members.remove(&pid).map(|(_, m)| m),
            None => None,
        };
        if members.is_empty() {
            st.presence.remove(channel);
        }
        if let Some(member) = gone {
            if st.left_at.len() >= LEFT_AT_CAP {
                st.left_at.retain(|_, at| at.elapsed() < LEFT_AT_KEEP);
            }
            st.left_at.insert((channel.to_string(), member.id), Instant::now());
            let msg = frame(json!({ "op": "leaving", "ch": channel, "member": member }));
            Self::send_to_channel(st, channel, &msg, None, None);
        }
    }

    fn send_to_channel(st: &State, channel: &str, msg: &Arc<str>, skip_conn: Option<ConnId>, skip_player: Option<i64>) {
        let Some(subs) = st.subscribers.get(channel) else { return };
        for id in subs {
            if Some(*id) == skip_conn {
                continue;
            }
            if let Some(c) = st.conns.get(id) {
                if skip_player.is_some() && c.player_id == skip_player {
                    continue;
                }
                // Envoi non bloquant ; une connexion morte sera nettoyée par sa propre tâche.
                let _ = c.out.send(Outgoing::Text(msg.clone()));
            }
        }
    }

    /// Diffuse un event sur chacun de ses canaux.
    pub fn publish(&self, event: &Event) {
        let st = self.lock();
        for channel in &event.channels {
            let msg = frame(json!({ "op": "event", "ch": channel, "event": event.name, "data": event.data }));
            Self::send_to_channel(&st, channel, &msg, None, None);
        }
    }

    pub fn publish_all(&self, events: &[Event]) {
        for e in events {
            self.publish(e);
        }
    }

    /// Joueurs ayant au moins une connexion WebSocket ouverte.
    pub fn connected_players(&self) -> HashSet<i64> {
        self.lock().conns.values().filter_map(|c| c.player_id).collect()
    }

    pub fn is_online(&self, channel: &str, player_id: i64) -> bool {
        self.lock().presence.get(channel).is_some_and(|m| m.contains_key(&player_id))
    }

    /// Depuis combien de temps le joueur est absent du canal de présence : `None`
    /// s'il y est. Jamais vu depuis le démarrage du serveur : absent depuis le
    /// démarrage. Sert aux délais qui donnent un droit à un autre joueur (hôte
    /// absent, audit QA-04 / QA-09) : un simple rechargement de page ne suffit pas.
    pub fn offline_for(&self, channel: &str, player_id: i64) -> Option<Duration> {
        let st = self.lock();
        if st.presence.get(channel).is_some_and(|m| m.contains_key(&player_id)) {
            return None;
        }
        let since = st.left_at.get(&(channel.to_string(), player_id)).copied().unwrap_or(st.started);
        Some(since.elapsed())
    }

    /// Tests : fait comme si chaque départ (et le démarrage) datait de `by` plus tôt.
    #[cfg(test)]
    pub fn age(&self, by: Duration) {
        let mut st = self.lock();
        st.started = st.started.checked_sub(by).unwrap_or(st.started);
        for at in st.left_at.values_mut() {
            *at = at.checked_sub(by).unwrap_or(*at);
        }
    }

    /// Désabonne de force toutes les connexions d'un joueur d'un canal (joueur
    /// exclu d'un salon) : l'autorisation n'étant vérifiée qu'à l'abonnement, il
    /// recevrait sinon la suite des events. Diffuse son `leaving` de présence.
    pub fn evict(&self, channel: &str, player_id: i64) {
        let mut st = self.lock();
        let conns: Vec<ConnId> = st
            .subscribers
            .get(channel)
            .map(|subs| subs.iter().copied().filter(|id| st.conns.get(id).is_some_and(|c| c.player_id == Some(player_id))).collect())
            .unwrap_or_default();
        for id in conns {
            if let Some(c) = st.conns.get_mut(&id) {
                c.channels.remove(channel);
            }
            Self::detach(&mut st, id, channel, Some(player_id));
        }
    }

    /// Ferme toutes les connexions d'un joueur dont les jetons viennent d'être
    /// révoqués : le jeton n'étant vérifié qu'à l'ouverture et à l'abonnement, elles
    /// recevraient sinon la suite des events (salon, partie, canal privé). Leurs
    /// abonnements partent tout de suite (avec les `leaving`), puis le serveur ferme
    /// avec [`CLOSE_REVOKED`]. L'appareil qui a reçu le nouveau jeton se reconnecte
    /// avec ; un autre n'a plus qu'un accès visiteur (canal `lobby`).
    pub fn disconnect(&self, player_id: i64) {
        let mut st = self.lock();
        let ids: Vec<ConnId> = st.conns.iter().filter(|(_, c)| c.player_id == Some(player_id)).map(|(id, _)| *id).collect();
        for id in ids {
            if let Some(c) = Self::remove_conn(&mut st, id) {
                let _ = c.out.send(Outgoing::Close(CLOSE_REVOKED, "jeton révoqué"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(hub: &Hub, player: Option<i64>) -> (ConnId, mpsc::UnboundedReceiver<Outgoing>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (hub.register(player, tx), rx)
    }

    /// Messages reçus ; une fermeture apparaît comme `{"op": "close", "code": …}`.
    fn drain(rx: &mut mpsc::UnboundedReceiver<Outgoing>) -> Vec<Value> {
        let mut out = vec![];
        while let Ok(m) = rx.try_recv() {
            out.push(match m {
                Outgoing::Text(t) => serde_json::from_str(&t).unwrap(),
                Outgoing::Close(code, _) => json!({ "op": "close", "code": code }),
            });
        }
        out
    }

    fn m(id: i64) -> Option<Member> {
        Some(Member { id, pseudo: format!("p{id}") })
    }

    #[test]
    fn presence_is_deduplicated_per_player() {
        let hub = Hub::default();
        let (a, mut ra) = conn(&hub, Some(1));
        let (b1, _rb1) = conn(&hub, Some(2));
        let (b2, _rb2) = conn(&hub, Some(2));
        hub.subscribe(a, "game.1", m(1));
        assert_eq!(hub.subscribe(b1, "game.1", m(2)).len(), 2);
        assert_eq!(drain(&mut ra).iter().filter(|v| v["op"] == "joining").count(), 1);
        hub.subscribe(b2, "game.1", m(2)); // 2e onglet : pas de nouveau joining
        assert!(drain(&mut ra).is_empty());
        hub.unregister(b1); // il reste un onglet : pas de leaving
        assert!(drain(&mut ra).is_empty());
        assert!(hub.is_online("game.1", 2));
        hub.unregister(b2);
        let msgs = drain(&mut ra);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["op"], "leaving");
        assert_eq!(msgs[0]["member"]["id"], 2);
        assert!(hub.is_online("game.1", 1) && !hub.is_online("game.1", 2));
    }

    #[test]
    fn publish_reaches_only_subscribers() {
        let hub = Hub::default();
        let (a, mut ra) = conn(&hub, Some(1));
        let (_b, mut rb) = conn(&hub, Some(2));
        hub.subscribe(a, "player.1", None);
        hub.publish(&Event::on("player.1".into(), "card.word.shared", json!({ "word": "x" })));
        let got = drain(&mut ra);
        assert_eq!(got[0]["event"], "card.word.shared");
        assert_eq!(got[0]["ch"], "player.1");
        assert!(drain(&mut rb).is_empty());
    }

    #[test]
    fn evict_removes_every_tab_of_the_player_only() {
        let hub = Hub::default();
        let (a, mut ra) = conn(&hub, Some(1));
        let (b1, mut rb1) = conn(&hub, Some(2));
        let (b2, mut rb2) = conn(&hub, Some(2));
        hub.subscribe(a, "room.1", m(1));
        hub.subscribe(b1, "room.1", m(2));
        hub.subscribe(b2, "room.1", m(2));
        hub.subscribe(b1, "player.2", None);
        drain(&mut ra);
        hub.evict("room.1", 2);
        let msgs = drain(&mut ra);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["op"], "leaving");
        assert_eq!(msgs[0]["member"]["id"], 2);
        assert!(!hub.is_online("room.1", 2) && hub.is_online("room.1", 1));
        // Plus rien du salon pour les deux onglets ; le canal privé reste
        drain(&mut rb1);
        drain(&mut rb2);
        hub.publish(&Event::on("room.1".into(), "player.ready", json!({})));
        assert!(drain(&mut rb1).is_empty() && drain(&mut rb2).is_empty());
        assert_eq!(drain(&mut ra).len(), 1);
        hub.publish(&Event::on("player.2".into(), "x", json!({})));
        assert_eq!(drain(&mut rb1).len(), 1);
        // Réabonnement possible ensuite (s'il est de nouveau autorisé) : nouveau joining
        hub.subscribe(b1, "room.1", m(2));
        assert_eq!(drain(&mut ra)[0]["op"], "joining");
    }

    #[test]
    fn disconnect_closes_every_connection_of_the_player_only() {
        let hub = Hub::default();
        let (a, mut ra) = conn(&hub, Some(1));
        let (b1, mut rb1) = conn(&hub, Some(2));
        let (b2, mut rb2) = conn(&hub, Some(2));
        hub.subscribe(a, "game.1", m(1));
        hub.subscribe(b1, "game.1", m(2));
        hub.subscribe(b1, "player.2", None);
        hub.subscribe(b2, "room.1", m(2));
        drain(&mut ra);
        drain(&mut rb1);
        hub.disconnect(2);
        // Ses deux connexions reçoivent la fermeture, et plus rien ensuite
        for rx in [&mut rb1, &mut rb2] {
            let got = drain(rx);
            assert_eq!(got.len(), 1);
            assert_eq!(got[0]["op"], "close");
            assert_eq!(got[0]["code"], CLOSE_REVOKED);
        }
        // Les autres le voient partir ; sa présence et ses abonnements sont retirés
        let msgs = drain(&mut ra);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["op"], "leaving");
        assert!(!hub.is_online("game.1", 2) && !hub.is_online("room.1", 2) && hub.is_online("game.1", 1));
        assert!(!hub.connected_players().contains(&2));
        hub.publish(&Event::on("player.2".into(), "card.word.shared", json!({})));
        hub.publish(&Event::on("game.1".into(), "action.played", json!({})));
        assert!(drain(&mut rb1).is_empty() && drain(&mut rb2).is_empty());
        assert_eq!(drain(&mut ra).len(), 1);
        // La fin de session qui suit ne fait plus rien
        hub.unregister(b1);
        assert!(drain(&mut ra).is_empty());
    }

    #[test]
    fn offline_for_counts_from_the_last_departure() {
        let hub = Hub::default();
        let (a1, _ra1) = conn(&hub, Some(1));
        let (a2, _ra2) = conn(&hub, Some(1));
        // Jamais vu : absent depuis le démarrage
        hub.age(Duration::from_secs(100));
        assert!(hub.offline_for("room.1", 1).is_some_and(|d| d >= Duration::from_secs(100)));
        hub.subscribe(a1, "room.1", m(1));
        hub.subscribe(a2, "room.1", m(1));
        assert_eq!(hub.offline_for("room.1", 1), None);
        hub.unregister(a1); // un onglet reste : toujours là
        assert_eq!(hub.offline_for("room.1", 1), None);
        hub.unregister(a2); // vient de partir : le compteur repart de zéro
        assert!(hub.offline_for("room.1", 1).is_some_and(|d| d < Duration::from_secs(5)));
        hub.age(Duration::from_secs(31));
        assert!(hub.offline_for("room.1", 1).is_some_and(|d| d >= Duration::from_secs(31)));
        // Autre canal, jamais rejoint : depuis le démarrage
        assert!(hub.offline_for("game.9", 1).is_some_and(|d| d >= Duration::from_secs(131)));
    }
}
