# Règles du jeu et comportements

> Repris du README de l'ancien backend Laravel (supprimé en phase 7 de la migration ; dernière
> version : étiquette git `laravel-final`). Le serveur Rust applique ces règles à l'identique,
> vérifiées par le banc `tests/e2e/`.

## Règles

### Objectif
Deviner le personnage secret des autres joueurs avant que son propre binome soit découvert.

### Mise en place
- Nombre de joueurs : **de 3 à 12**, pair ou impair (`MIN_PLAYERS` / `MAX_PLAYERS`,
  `server/src/services/common.rs`, repris par `frontend/src/services/roomService.js`). Un salon
  a de 3 à 12 places (`rooms.max_players`, 12 par défaut) ; la partie se lance dès 3 joueurs
  prêts **et connectés** (un absent bloquerait le vote des personnages : voir « Vote des
  personnages »). À 3, un binôme affronte l'orphelin.
- **Seuls les joueurs présents au lancement jouent** : une fois la partie en cours,
  `POST /rooms/join` est refusé à un nouveau venu (`409` « La partie a déjà commencé… »), même
  salon ouvert. Un membre du salon qui retape son code y retrouve sa place (voir « Revenir
  dans son salon »).
- Au début de chaque partie, chaque joueur reçoit un **personnage secret** tiré d'un univers (ex : Disney, Marvel…)
- Les joueurs sont regroupés en **binomes** de 2 personnes partageant le même univers, **à leur insu**
- Chaque personnage possède **3 mots interdits**

#### L'orphelin (nombre impair)

Si les joueurs sont en nombre impair, le joueur surnuméraire du tirage se retrouve
**seul dans son binome** : c'est l'**orphelin** (`binomes.is_orphan = true`, un seul
`binome_player`). Il reçoit un personnage et un univers comme les autres, dans un
univers qui aurait pu porter un vrai binome — rien ne le distingue.

- **L'orphelin ignore qu'il est orphelin** : aucune route ni aucun event ne le lui dit
  avant la fin. `GET /games/{game}` et l'event `GameStarted` exposent seulement
  `has_orphan: true` — un orphelin existe, sans dire qui.
- Il compte comme **une équipe à part entière** : tant qu'il est en vie son équipe est
  intacte, donc s'il est le dernier en jeu il gagne **et touche le bonus de +5**, comme
  un binome complet. C'est ce qui le distingue d'un rescapé (joueur dont le partenaire
  a été éliminé), qui gagne sans bonus.
- Il est révélé à la fin, dans `GameEnded.all_binomes[].is_orphan`.

### Modes de jeu

L'hôte choisit le mode dans le lobby (`PATCH /rooms/{room}/settings`) :

| Mode (`rooms.game_mode`) | Comportement |
|---|---|
| `random` (Aléatoire) | Chaque binome reçoit un **univers tiré au hasard** parmi les univers jouables des cosmos activés (ou sans cosmos). |
| `cosmos` (Cosmos imposé) | L'hôte fixe un **cosmos** (`rooms.cosmos_id`) : tous les binomes reçoivent un univers **de ce cosmos**. |

**Contrôles de l'administrateur** (onglet Parties de l'admin, migration 6) :

- **Modes proposés** (`app_settings.game_modes`, au moins un) : un salon naît dans le mode
  Aléatoire s'il est proposé, sinon dans le premier proposé. Choisir un mode désactivé est refusé
  (`422`) ; le garder tel quel reste permis (pour régler les autres options) mais le lancement
  le refuse.
- **Cosmos activés** (`cosmos.is_enabled`) : même règle pour le choix du cosmos. Un cosmos créé
  ensuite (admin ou import) **naît désactivé**, le temps de préparer ses données.
- **Binômes désactivés** (`disabled_binomes`, univers + niveau) : écartés du tirage et des
  compteurs `playable_universe_count`.
- Une partie déjà lancée n'est pas affectée (un retirage garde le cosmos du salon).

Dans les deux modes : **un univers distinct par binome**, et binome = 2 persos du même univers au
même `level_affectation`. Un univers est « jouable » s'il a ≥ 2 personnages `playable()` partageant
un niveau. Le nombre de personnages par niveau n'est **pas** limité en saisie manuelle (fiche /
édition) pour permettre toute correction d'affectation ; si un niveau en compte plus de 2, le
tirage en prend 2 au hasard et la liste `/admin/binomes` signale l'anomalie. L'orphelin consomme lui aussi un univers : le mode `cosmos` exige donc
**≥ ceil(nb de joueurs / 2) univers jouables** dans le cosmos, sinon le démarrage renvoie une
erreur `422` (message nommant le cosmos et les compteurs).
`GET /cosmos` expose `playable_universe_count` par cosmos pour l'affichage côté lobby.

### Univers à investiguer
Option de l'hôte (`rooms.show_universes`, **active par défaut**, migration 14) : pendant la partie,
tous les joueurs voient les univers que le tirage pouvait donner, pour chercher au même endroit
sans avoir à deviner l'étendue du cosmos.

- La liste (`GET /games/{game}/universes`) contient **tous les univers jouables** du cosmos imposé
  (en mode Aléatoire : des cosmos activés et sans cosmos), **qu'un binôme en ait reçu un ou non**.
  Rien n'indique lesquels sont en jeu.
- Elle est **figée au tirage** (`games.universe_ids`, réécrite à chaque retirage) : un binôme
  (dés)activé par l'administrateur en cours de partie ne la change pas. Un personnage refusé au
  vote n'en retire jamais l'univers (ce serait un indice).
- À l'écran, entre le personnage et l'historique : des ronds sans texte (image de l'univers, ses
  initiales tant qu'il n'en a pas) ; un clic ouvre sa fiche — bannière, nom, description.
- Les fiches se remplissent dans `/admin/univers`, onglet « Univers » (tout est facultatif).
- Une partie lancée avant la migration 14 n'a pas de liste : la section n'apparaît pas.

### Vote des personnages
Avant le round 1, chaque joueur **accepte son personnage** ou **demande à en changer** : un joueur
qui ne connaît pas son personnage donnerait de fausses réponses. Les deux votes sont publics
(compteurs « Prêts : x / n » et « Demandes à changer : y / n ») et **rien ne se passe tant que
tous n'ont pas voté** (`binome_player.character_vote` : `null` | `accepted` | `change`). Ensuite :

- **Au moins une demande de changement** → binomes, univers et personnages sont **retirés pour
  tout le monde** (`games.draw_number` + 1) et chacun revote. Les personnages refusés sont notés
  dans `games.rejected_character_ids` et écartés des tirages suivants — sauf si le catalogue ne
  suffit plus sans eux, auquel cas on tire sur tous les personnages. **Si aucun tirage n'est
  possible** (l'administrateur a désactivé des binômes pendant le vote et il ne reste plus assez
  d'univers jouables), le vote se conclut quand même : chacun **garde son personnage**, le round 1
  démarre, la demande n'est pas décomptée et `character.vote.cast` porte `characters_kept: true`
  (le front l'annonce : « Plus assez de personnages disponibles pour un nouveau tirage : chacun
  garde le sien. »). Avant, le dernier vote était refusé (`422`) et la partie restait bloquée
  (audit QA-18, lot 8).
- **Tous ont accepté** → `games.characters_confirmed_at` est renseigné et le round 1 est créé.
- Un vote est définitif pour le tirage en cours.
- Chaque joueur dispose d'au plus **2 demandes de changement par partie**
  (`MAX_CHARACTER_CHANGES`, `server/src/services/common.rs`). Une demande n'est consommée
  qu'au retirage qu'elle déclenche (compteur `games.character_changes`, JSON
  `{"<player_id>": n}`, migration 5). Au-delà, le serveur refuse la demande (`409`) et le
  front n'affiche plus que « Je le connais » : le joueur garde son personnage… sauf si un
  autre joueur demande à changer, auquel cas il est retiré comme tout le monde. Le compteur
  restant est public : `players[].character_changes_left` (+ `max_character_changes`) dans
  `GET /games/{game}`, `character_changes_left[]` dans `characters.redrawn`.
- Tant que le vote dure, il n'existe aucun round : personne ne peut jouer, ni passer un tour
  (`409`). Pour qu'un absent ne bloque pas le vote (audit QA-02, lot 5, décision du
  propriétaire) :
  - **le lancement est refusé** (`409` « X est hors ligne : attends son retour, ou retire-le du
    salon. ») tant qu'un membre du salon n'est pas connecté à `room.{id}` ;
  - pendant le vote, l'hôte (ou son délégué, voir plus bas) peut **exclure un joueur hors ligne**
    (bandeau « Vote en attente », après 30 s d'absence vérifiées par le serveur, voir plus bas),
    avec la règle d'exclusion habituelle : son
    binôme est éliminé avec lui. Seuls les joueurs encore en jeu votent : si l'exclu était le
    dernier attendu, le vote se conclut aussitôt (`round.started` ou `characters.redrawn`).
    Un retirage ne concerne que les joueurs encore en jeu : le binôme exclu reste tel quel
    (exclu, 0 point) et son univers n'est pas redonné (`game::redraw`). Un joueur connecté qui ne
    vote pas, lui, n'est pas excluable pendant le vote.

### Déroulement
- Les joueurs jouent **chacun leur tour**, dans le même ordre à chaque round
- À son tour, un joueur peut effectuer **une seule action** parmi deux :
    1. **Poser une question** à n'importe quel autre joueur (réponse libre : oui/non)
    2. **Faire une accusation** : désigner un joueur et nommer précisément son personnage

#### « Je ne sais pas » → tirage de carte
- Si la cible répond **« Je ne sais pas »**, le questionneur (A) **tire une carte face cachée**
  parmi les mots interdits de la cible (B) : un mot tiré **au hasard** (le paquet est complet à
  chaque tirage, un mot peut retomber), que **lui seul** voit pendant **5 secondes**
- A décide ensuite de **montrer ce mot à tous les autres joueurs, sauf B** (eux aussi le voient
  5 s), ou de le **garder pour lui**
- B sait qu'une carte a été tirée, mais **jamais laquelle**, ni si elle a été montrée
- Le tour **attend** A : il a **30 s** (`CARD_DRAW_SECONDS` (`server/src/services/play.rs`)) pour tirer et décider,
  sinon la carte est perdue et le tour avance. Une cible sans mot interdit → pas de tirage

### Mots interdits
- Chaque joueur a **ses propres mots interdits** liés à **son personnage**, connus de lui seul
- Ce sont les mots interdits de la **cible** d'une question qui comptent ; le questionneur ne les connaît pas
- La question n'est **jamais refusée** côté serveur (`server/src/services/play.rs`) : le questionneur
  ne doit pas apprendre qu'il a fauté. La détection est faite **côté front, chez la cible uniquement**
  (`frontend/src/services/forbiddenWords.js`), dans la modale de réponse :
  - **exact (100 %)** — un mot de la question est le mot interdit, à la casse, aux accents et au
    pluriel (s/x) près → la cible **doit mentir** (répondre l'inverse de la vérité)
  - **proche (≥ 80 %)** — faute de frappe, conjugaison, dérivé (Levenshtein + racinisation légère)
    → le mensonge est **légal**, la cible juge
  - Exemple : Peter Pan (`costume`, `poudre`, `voler`) — « Peut-il voler ? » → exact ;
    « Est-ce que ton personnage vol ? » → proche
- Purement indicatif : aucun bouton n'est désactivé. La cible reste libre de répondre honnêtement
  pour une faute de frappe évidente du questionneur ou un cas exceptionnel.
- `server/src/support/forbidden.rs` est le port Rust du même algorithme (récap de fin de partie,
  trophée « Permis de mentir » : exact + proche) — garder les deux synchronisés.

### Victoire
- Quand une accusation est correcte, le **joueur ciblé est éliminé** (son binome n'est pas révélé)
- On appelle **équipe intacte** un binome dont aucun membre n'a été éliminé : une paire complète,
  ou l'orphelin encore en vie. Un **rescapé** est un joueur encore actif dont le partenaire est tombé.
- La partie se termine quand il ne reste **qu'une seule équipe intacte et aucun rescapé** → cette
  équipe gagne ; **ou** plus aucune équipe intacte et **un seul rescapé** → il gagne seul
- Bonus de score : **+5 pour une victoire avec l'équipe intacte** — donc pour un binome complet
  ou pour l'orphelin — et **+3 pour un rescapé** qui gagne seul (sinon il pouvait finir à égalité
  avec des perdants). Constantes `WIN_BONUS_INTACT` / `WIN_BONUS_SURVIVOR` (`server/src/services/score.rs`).
- **Écran de fin** : les joueurs sont classés par score et les **ex æquo partagent leur rang**
  (deux premiers à égalité → 🥇 🥇 🥉), dans le tableau comme dans le texte « Partager » — même
  règle que le classement général. « 1 pt », « 2 pts » (audit QA-19 et O9, lot 8 ; avant, le rang
  suivait la position dans la liste).

### Joueurs éliminés (options de l'hôte, actives par défaut)
Réglées dans le lobby (`PATCH /rooms/{room}/settings` : `reveal_to_eliminated`, `best_question_vote`) :
- **Vue omnisciente** — `GET /games/{game}/reveal?player_id=` : un joueur **éliminé** voit tous les
  binomes, personnages et mots interdits (`403` sinon). Seule exception à « personnages révélés
  seulement à la fin » : l'éliminé ne joue plus.
- **Meilleure question du round** — `POST /games/{game}/question-votes` (`player_id`, `action_id`) :
  un éliminé vote (et peut changer d'avis) pour une question du round en cours ou du précédent,
  ni la sienne ni celle de son binôme (sinon il voterait toujours pour son partenaire). Votes
  publics (`question_votes` dans `GET /games/{game}`, event `QuestionVoted`). À la fin, l'auteur
  de la question la plus votée de chaque round marque **+1** (ex æquo compris) →
  `game_stats.best_questions`, `recap.best_questions`. Voir `server/src/services/score.rs`.

## Comportements particuliers

### Joueur déconnecté : pause, l'hôte décide

La partie est **en pause** quand le joueur qu'elle attend est hors ligne (le joueur dont c'est le
tour, la cible d'une question ou d'une accusation en attente, ou le questionneur qui doit tirer sa
carte). Un autre joueur déconnecté ne bloque rien tant que ce n'est pas à lui. **Seul l'hôte**
(`rooms.created_by`), ou son délégué s'il est absent (ci-dessous), peut débloquer, et seulement
quand le joueur attendu est absent depuis au moins **30 s** (`common::AFK_GRACE_SECONDS`) : passer
son tour ou l'exclure avant renvoie `409` « X vient de se déconnecter : attends encore n s, il
revient peut-être. ». La durée est mesurée **par le serveur**, comme celle de l'hôte
(`Hub::offline_for`) ; après un redémarrage du serveur, elle part du redémarrage. Le front
n'affiche les boutons qu'une fois ce délai écoulé. Avant le lot 8 de l'audit (observation O7), le
délai n'existait que dans le front : un appel direct pouvait exclure un joueur dont la connexion
venait de sauter.

**Hôte absent : un délégué décide à sa place** (audit QA-04, lot 5). Si l'hôte est absent de
`game.{id}` depuis au moins 30 s (`common::HOST_GRACE_SECONDS`, durée mesurée **par le serveur** :
le hub retient l'instant de chaque départ, `Hub::offline_for`), le **premier joueur connecté, non
exclu, dans l'ordre de passage** (ids croissants, l'ordre de la liste des joueurs) peut passer un
tour et exclure exactement comme l'hôte (`play::assert_decider`). L'hôte garde son titre et
reprend la main dès son retour ; les autres joueurs reçoivent `409` « L'hôte est absent : c'est X
qui décide à sa place. ». Corriger une réponse (oui ⇄ non) reste réservé à l'hôte.
`turn.skipped.skipped_by` et `player.excluded.excluded_by` disent qui a décidé.

**Joueur connecté mais inactif** (audit QA-10, lot 5) : si la partie attend depuis **3 minutes**
(`play::INACTIVE_SECONDS`) un joueur pourtant connecté (téléphone posé, page ouverte), l'hôte ou
son délégué peut **l'exclure** (pas passer son tour). Le délai part de la question ou de
l'accusation en attente, ou du début de son tour (dernier mouvement du round). Avant, `409` avec
le temps restant ; un joueur connecté que la partie n'attend pas n'est jamais excluable. Le front
affiche alors le bandeau « Partie au ralenti ».

**Quitter la partie** (audit QA-08, lot 5) : un joueur peut s'exclure lui-même
(`POST /games/{game}/players/{moi}/exclude`, à tout moment, vote compris), avec les conséquences
d'une exclusion (binôme éliminé, 0 point). C'est ce que fait « Abandonner » dans la fenêtre
« Partie en cours », après confirmation ; avant, le bouton ne faisait qu'oublier la partie sur
l'appareil, et la partie attendait toujours le joueur.

**Passer son tour** (`POST /games/{game}/skip-turn`) :

| Ce qu'on attend | `reason` | Effet |
|---|---|---|
| Le joueur dont c'est le tour n'a rien joué | `turn` | Le tour passe, **aucune action** enregistrée |
| La cible d'une accusation n'a pas confirmé | `accusation` | Le **serveur tranche** : nom proposé == vrai personnage (insensible casse / accents / espaces) ; sinon un accusé n'aurait qu'à se déconnecter pour s'en tirer |
| La cible d'une question n'a pas répondu | — | **Refusé (`409`)** : une question attend toujours sa réponse. Attendre le retour du joueur, ou l'exclure (connecté : après 3 minutes) |
| Le questionneur doit tirer sa carte (« Je ne sais pas ») | `draw` | La carte est **perdue**, le tour avance (de toute façon automatique au bout de 30 s) |

**Exclure** (`POST /games/{game}/players/{player}/exclude`) :

- L'exclu **et son binôme** sont éliminés ; l'exclu est marqué `is_excluded` et marque **0 point**.
  `eliminated_round` sert à leurs rounds survécus. Un orphelin exclu n'entraîne personne. Révéler le
  partenaire est inhérent à la règle.
- Une question / accusation en attente impliquant un joueur éliminé est **supprimée** : si elle
  venait du joueur courant (toujours en jeu), il rejoue ; si le joueur courant est lui-même
  éliminé, le tour passe au premier joueur actif suivant.
- L'exclusion peut terminer la partie ; l'event `player.excluded` et `recap.exclusions` en rendent compte.

Dans les deux cas, le serveur vérifie dans sa table de présence (en mémoire) que le joueur visé
est bien hors ligne : connecté → `409` (sauf exclusion d'un joueur inactif depuis 3 minutes,
ci-dessus). Les mises à jour sont **conditionnelles** : si la cible
répond pile au moment où l'hôte passe son tour, un seul des deux l'emporte et le round n'avance
qu'une fois (implémentation : `server/src/services/play.rs`). Pour cela, « Passer » transmet ce
que l'hôte voyait : `expected_reason` (`turn` | `accusation` | `draw` | `answer`),
`expected_player_id` et `expected_action_id` (null pour `turn`). Si la partie attend autre chose au
moment du traitement (l'accusé vient de confirmer et c'est maintenant son tour…) → `409` « La
partie a changé entre-temps » : sans cette précaution, le passage frappait le blocage suivant et
le tour avançait deux fois (audit QA-05). Sans ces champs (ancien front), comportement d'avant.

**Fin de partie unique** : une fois la partie close (fin normale, exclusion, arrêt par
l'administrateur), une réponse ou une confirmation restée en attente est refusée (`409` « La
partie est terminée. »). La fin elle-même ne se produit qu'une fois (`play::end_game` ne touche
qu'une partie `in_progress`) et `game_stats` a un index unique (`game_id`, `player_pseudo`),
migration 13 : avant, une confirmation tardive pouvait terminer la partie une seconde fois
(second `game.ended`, scores comptés deux fois au classement, audit QA-03).

### Fin de partie décidée par l'administrateur

Quand une partie ne peut plus aboutir (joueurs partis, hôte absent…), un administrateur la
termine depuis l'onglet **Parties** (bouton « Fin de partie », `POST /admin/games/{game}/end`,
partie `in_progress` seulement, vote des personnages compris ; sinon `409`) :

- la partie se clôt **comme une fin normale** : rounds fermés, tirage de carte ouvert expiré,
  statistiques du moment enregistrées dans `game_stats`, `game.ended` diffusé (personnages
  révélés, récap disponible) — mais **sans gagnant**, donc sans bonus de victoire ;
- elle est marquée `games.ended_by_admin_at` (migration 11), exposé en `ended_by_admin` dans
  `game.ended`, le récap et les listes de parties : l'écran de fin affiche « Partie arrêtée »
  au lieu de victoire / défaite, l'historique « Arrêtée par un administrateur » ;
- **tous les membres du salon** (joueurs et spectateurs) en sont retirés et le salon est
  supprimé ; `player.left` avec une liste vide renvoie à l'accueil ceux qui étaient restés
  dans le salon. La partie, elle, reste dans l'historique (`room_id` à null, code gardé).

### Modération du salon par l'hôte : verrou et exclusion

Depuis le lobby, l'hôte (et lui seul, `403` sinon, sauf délégation ci-dessous) dispose de deux outils :

- **Verrouiller le salon** (`PATCH /rooms/{room}/lock`, `{ player_id, is_locked }`, colonne
  `rooms.is_locked` présente depuis le schéma initial) : tant qu'il est verrouillé,
  `POST /rooms/join` est refusé (`403` « Ce salon est verrouillé… »). Les membres restent, la
  partie peut être lancée ; un joueur qui recharge sa page, se reconnecte ou retape le code de
  son salon n'est pas concerné (il en est déjà membre). L'état est diffusé par `room.lock.updated` et renvoyé par
  `GET /rooms/{room}` (`is_locked`). Le verrou est gardé si l'hôte change.
- **Exclure un joueur** (`POST /rooms/{room}/players/{player}/kick`, `{ player_id }`) : il est
  retiré du salon (son profil, lui, est gardé). Tout le salon reçoit `player.kicked` (l'exclu
  compris, qui revient à l'accueil du hall), l'exclu reçoit aussi `room.kicked` sur son canal
  privé, puis **le serveur le désabonne** de `room.{id}` — et de `game.{id}` s'il regardait la
  partie en spectateur : l'autorisation n'étant vérifiée qu'à l'abonnement, il continuerait
  sinon à recevoir les events. Il peut **revenir avec le code** tant que le salon est ouvert :
  pour un joueur indésirable, l'hôte exclut **et** verrouille (bouton « Exclure et verrouiller »).
  Refusé (`409`) pour soi-même, pour un joueur absent du salon, et pour un joueur qui a une place
  dans la partie en cours : celui-là s'exclut depuis la partie s'il est déconnecté (ci-dessus).
  Un joueur qui **quitte** le salon, ou qu'un administrateur en retire, est désabonné de la même
  façon (audit QA, QA-14).

**Hôte absent du salon** (audit QA-09, lot 5) : hors partie, si l'hôte est absent de `room.{id}`
depuis au moins 30 s (mesuré par le serveur), le **premier membre connecté dans l'ordre
d'arrivée** mène le salon à sa place (`rooms::assert_leader`) : réglages, verrou, lancement, et
**retrait des absents** — seulement un membre hors ligne depuis 30 s, l'hôte compris (`403`
« X est connecté : seul l'hôte peut le retirer du salon. » sinon). Retirer l'hôte absent lui
donne le titre, comme quand l'hôte quitte le salon (`player.kicked.new_host_id`) ; l'absent peut
revenir avec le code, sauf si le salon est verrouillé. Le lancement exigeant tout le monde
connecté, c'est ainsi qu'un salon dont l'hôte est parti peut encore jouer. Le front affiche au
délégué « L'hôte (X) est hors ligne : tu peux régler la partie, verrouiller le salon, retirer les
absents et lancer à sa place. ».

**Double création** (audit QA-11, A6/H6, lot 5) : la même demande de création reçue deux fois en
5 s (même joueur, mêmes réglages, salon où il est encore seul, sans partie) renvoie le salon déjà
créé (`201`, même corps) au lieu d'en ouvrir un second. Au-delà, un joueur peut toujours être
membre de plusieurs salons.

### Pas de spectateurs (2026-11-21)

On ne peut plus rejoindre un salon dont la partie est lancée (`409` sur `POST /rooms/join`, sauf
pour un membre qui revient) : tous les membres du salon ont donc une place dans la partie, et un joueur assis ne peut pas
quitter le salon avant la fin. Les éliminés continuent de suivre la partie (ce sont des joueurs).
Le serveur garde le chemin « membre du salon sans place » (canal `game.{id}`, réactions, mots
montrés après un tirage, `room_game_id` de `/profile/current`, page de partie côté front) :
il ne sert plus, mais permettrait de rouvrir les spectateurs en levant ce seul refus.

Les réactions sont toutes en base (`custom_reactions`) : les emojis Unicode d'origine y ont été
repris, l'admin peut en ajouter ou en supprimer. Un emoji Unicode doit être **un seul graphème**.
Les **emojis personnalisés** (images créées par les joueurs, migration 12) sont **privés** ou
**publics** :

| | Dans la barre de | Peut l'envoyer | Le voit passer en partie |
|---|---|---|---|
| Privé (à la création) | son créateur | son créateur seul (`403` sinon) | tous les joueurs de la partie |
| Public | tous les joueurs | tous les joueurs | tous les joueurs de la partie |

- **Tout joueur** crée des emojis (bouton « + » de la barre, ou « Mes emojis » sur le profil),
  10 actifs au plus par pseudo, 5 créations par minute.
- **Rendre un emoji public** (case à la création, ou `PATCH /reactions/{id}` depuis le profil)
  est réservé aux profils **validés** par l'administrateur (`403`). Le créateur peut toujours
  le rendre privé à nouveau ; l'admin peut changer n'importe lequel (onglet Emojis).
- Un emoji redevenu privé reste dans la barre des autres jusqu'à sa prochaine ouverture, mais
  leur envoi est refusé tout de suite. La validation retirée à un profil ne change pas ses
  emojis déjà publics (l'admin les rend privés ou les masque).
- Les emojis Unicode, ceux de l'admin et ceux créés avant la migration 12 sont publics.

### Chat commun du hall (`lobby`)

Le chat de la page `/rooms` diffuse sur un **canal public** `lobby` : il doit rester lisible par
un visiteur qui n'a ni créé ni rejoint de salon.

- **Le nom d'auteur est toujours dérivé côté serveur.** `player_id` valide → pseudo du joueur ;
  sinon → `Anonyme#{anon_id}` (identifiant tiré au sort, gardé dans le `localStorage`). Un client
  ne peut donc pas usurper le pseudo d'un joueur.
- `author_name` est **dénormalisé** et `chat_messages.player_id` passe à null si le joueur est
  supprimé : le message garde son auteur d'origine. `is_anonymous` se déduit du préfixe immuable
  de `author_key` (`p:` / `a:`), qui sert aussi au front à reconnaître ses propres messages.
- Les codes de salon cités dans un message sont **confrontés à la table `rooms`** : sans cela,
  n'importe quel mot de 6 caractères (« COUCOU ») passerait pour un code copiable.
- **Durée de vie d'une heure** : purge à chaque lecture et à chaque écriture (aucune tâche
  planifiée), historique limité aux 50 derniers. `LobbyChat.vue` applique la même limite en local.
- **Anti-spam indexé sur l'auteur, pas sur l'IP** (20 messages par minute) : derrière un proxy,
  tous les joueurs du réseau local arrivent avec la même adresse.

### Historique et classement

**Réservé aux profils validés** (migration 6) : l'administrateur valide chaque profil à la main
(onglet Joueurs, `players.validated_at`), qu'il soit sécurisé par un mot de passe ou public.
Sans profil connecté → `401` ; profil non validé → `403`. Les administrateurs (propriétaire et
désignés) sont toujours validés. La page Profil (ses propres parties) reste ouverte à tous.

**Invariant de sécurité** : l'historique public n'expose que les parties **terminées** (liste,
détail en `404` sinon, classement et fiches joueurs filtrés sur le statut). Publier une partie en
cours révélerait les personnages à ses propres joueurs : il suffirait d'ouvrir un second onglet.
La vue admin, elle, voit tout.

**Clé d'identité du classement : le pseudo.** Les pseudos sont insensibles à la casse et aux
accents (« Killian », « killian » et « Killián » sont un seul joueur, à l'inscription comme au
classement). L'agrégation porte sur `game_stats.player_pseudo`, dénormalisé, qui survit à la
suppression du joueur. Les ex æquo partagent leur rang (1, 2, 2, 4).

**Les parties survivent à leur salon** : quand le dernier joueur quitte un salon, le salon est
supprimé mais ses parties restent dans l'historique et le classement, avec le code de leur
salon (mémorisé par la partie à son lancement). Seul un administrateur peut supprimer une partie, avec un mot de passe dédié
(voir ci-dessous).

### Boîte à idées (onglet Idées)

Migration 8, `services/ideas.rs`. **Lecture libre** ; poster, voter et supprimer sa propre idée
exigent un profil connecté (jeton de profil, `401` sinon), validé ou non.

- **Poster** : texte libre de 10 à 500 caractères, **5 idées par 24 h glissantes** et par joueur
  (une idée supprimée ne compte plus). Pas de commentaires.
- **Insultes** : refusées à l'envoi (`422` sur `body`, rien n'est enregistré) par
  `support/moderation.rs`. Le filtre lit `c0nn4rd`, `connnnard` ou `p u t e` comme les mots
  d'origine, mais compare au **mot entier** pour les termes courts (« contre », « réputation »,
  « habite » passent). Les jurons d'exclamation (« merde », « putain ») ne sont pas bloqués.
  Pour ajouter un terme : listes `EXACT` / `PREFIX` / `PHRASES`, avec un cas dans les tests.
  Un filtre se contourne : la suppression par un administrateur reste le recours.
- **Votes** : un +1 par joueur et par idée (clé primaire `idea_votes`), retirable, **jamais sur
  sa propre idée** (`409`). Ajouter / retirer sont idempotents (`PUT` / `DELETE …/vote`).
- **Ordre** : favoris d'abord (le plus récemment épinglé en tête), puis les plus votées, puis
  les plus récentes.
- **Administration** (propriétaire avec le cadenas déverrouillé, ou administrateur désigné),
  directement sur la page : mettre en favori / retirer (`PATCH /admin/ideas/{id}`) et supprimer
  n'importe quelle idée. L'auteur supprime aussi la sienne.
- Joueur supprimé : ses votes partent, ses idées restent signées de son dernier pseudo.

### Profils et connexion

Chaque pseudo est un **profil** : photo, parties jouées, statistiques. On s'y connecte par
l'onglet **Connexion** avec son pseudo (un pseudo inconnu crée le profil), plus son mot de passe
s'il est protégé. L'onglet **Profil** n'apparaît qu'une fois connecté.

- **Public ou protégé** : un profil est public par défaut (n'importe qui peut s'y connecter
  avec le pseudo seul). Son propriétaire peut le protéger par un mot de passe (6 caractères
  minimum) depuis l'onglet Profil, le changer ou le retirer (l'actuel est alors exigé). Poser ou
  changer le mot de passe déconnecte les autres appareils connectés à ce profil : leurs requêtes
  sont refusées (`401`) et le serveur ferme leurs connexions temps réel (code `4001`) ; l'appareil
  qui l'a posé se reconnecte aussitôt avec son nouveau jeton. Un profil effacé est déconnecté de
  la même façon.
- **Connexion automatique** : créer ou rejoindre un salon en tapant un pseudo connecte à ce
  profil. Si le profil n'est pas protégé et que la question n'a jamais été posée, on propose
  **une seule fois** de le protéger (le refus est mémorisé en base).
- **Connecté** : le pseudo des modales Créer / Rejoindre est celui du profil, non modifiable ;
  « Créer une partie » crée directement le salon, et un lien d'invitation (`?code=`) fait entrer
  directement dans le salon.
- **Pseudo protégé** : créer ou rejoindre un salon sous le pseudo d'un profil protégé exige
  d'être connecté à ce profil (sinon refus, avec un lien vers la connexion). Sa photo aussi.
- **Reprise sur un autre appareil** : se connecter à son profil ramène dans son salon, ou
  directement dans sa partie en cours. La page Profil propose aussi « Rejoindre la partie ».
  Un salon ne compte comme « en cours » que s'il a une partie en cours, ou s'il attend une
  partie : aucune partie terminée depuis l'arrivée du joueur et de l'activité (création,
  arrivée, « prêt ») depuis moins de 12 h. En fin de partie on revient à l'accueil sans quitter
  le salon : sans cette règle, le profil renverrait vers le salon d'une partie finie.
  Un profil **public** déjà connecté sur un autre appareil est refusé (pas de prise de contrôle
  d'un joueur en pleine partie) ; un profil protégé, ouvert avec son mot de passe, est accepté.
- **Pseudo** : 2 à 20 caractères, **sans caractère invisible** (espace sans chasse, marque de
  direction, caractère de remplissage…) : refusé (`422`) à la création, à l'arrivée, à la
  connexion et au renommage, sinon deux joueurs s'afficheraient à l'identique. Les emojis
  composés (👩‍💻, ❤️) restent admis (audit QA, QA-16).
- **Un seul profil par navigateur** : les onglets d'un même navigateur partagent la session
  (`localStorage`). Si un autre onglet ouvre un autre profil, ou se déconnecte, une page de salon
  ou de partie ouverte sous l'ancien profil le détecte (`profileSwitch`, événement `storage`) :
  elle ferme sa connexion temps réel (l'ancien profil apparaît **hors ligne** aux autres au lieu
  d'y rester connecté sans pouvoir jouer) et affiche « Autre profil ouvert » avec deux choix :
  « Reprendre en tant que X » (déconnecte le profil courant de ce navigateur et ouvre la
  connexion avec le pseudo X prérempli) ou « Retour à l'accueil » (audit QA-20, lot 8).
- **Revenir dans sa partie** : un joueur qui se retrouve à l'accueil pendant sa partie (passage
  par une autre application, réseau coupé) se la voit proposer dès que le serveur répond, et au
  plus tard en touchant « Rejoindre une partie » ou « Créer une partie », sans recharger la page.
  Une partie abandonnée, ou dont il a été exclu, n'est plus proposée.
- **Revenir dans son salon** : un membre qui retape le code de son salon (session locale perdue,
  retour à l'accueil après une partie) y retrouve sa place — `200` « Tu es de retour dans le
  salon. », sans nouvel event `player.joined` —, même salon verrouillé, complet ou en partie
  (la page l'emmène alors dans la partie). Mêmes contrôles qu'une arrivée : pseudo protégé,
  pseudo déjà connecté ailleurs (audit QA, QA-13).
- **« Prêt »** : le front envoie l'état voulu (`ready: true | false`) ; un envoi répété (double
  appui) ne défait donc pas le premier. Sans ce champ, la route bascule l'état (audit QA, QA-11).
- **Changer de pseudo** : depuis l'onglet Profil, hors de tout salon. Photo, statistiques,
  classement et emojis créés suivent le profil. Refusé si le pseudo est pris ou a déjà un
  historique de parties.
- **Profil conservé** : quitter un salon ne supprime plus le joueur, même sans avoir joué
  (seul un administrateur peut supprimer un joueur).
- **Profil administrateur** : le pseudo `BINOME_ADMIN_PSEUDO` est réservé ; son profil ne s'ouvre
  qu'avec le mot de passe d'administration (2 essais par minute), et seul ce profil voit le
  cadenas d'administration de la barre de navigation. Son pseudo et son mot de passe se changent
  dans la configuration du serveur.
- **Administrateurs désignés** (migration 7) : depuis l'onglet Joueurs, le propriétaire (profil
  administrateur ci-dessus) peut désigner d'autres administrateurs, et lui seul :
  - seul un profil **sécurisé par un mot de passe** peut être désigné, et un administrateur ne peut
    pas retirer son mot de passe (sinon son profil, et l'administration, s'ouvriraient avec le seul
    pseudo) ;
  - le désigné accède à toute l'administration par son profil, sans le mot de passe
    d'administration (lien direct dans la barre de navigation et la page Profil) ; il est validé
    d'office ;
  - il ne peut ni désigner ou retirer un administrateur, ni supprimer un administrateur ;
    supprimer des parties exige toujours le mot de passe de suppression ;
  - le retrait par le propriétaire coupe l'accès dès la requête suivante.
- **Limites** : 5 mots de passe faux par minute et par profil, 30 tous profils confondus.

Le jeton du profil (reçu en créant ou en rejoignant un salon, ou en se connectant) prouve aussi
l'identité pour **toutes les actions de jeu** et le WebSocket : envoyer le numéro d'un autre joueur
ne suffit plus (refus 403 ; 401 sans jeton valide, le front renvoie alors vers la Connexion).
Limite : un profil **sans** mot de passe s'ouvre encore par son seul pseudo quand son joueur est
hors ligne ; seul un mot de passe le protège complètement.

### Suppression de parties (administration)

Supprimer une partie (ou un joueur **avec** ses parties) exige, en plus de l'accès admin, un
**mot de passe de suppression** distinct, dont le serveur ne connaît que l'empreinte
(`BINOME_DELETE_PASSWORD_HASH`, PBKDF2-SHA256). Sans empreinte configurée, la suppression de
parties est désactivée. Après 5 mots de passe faux en une minute, les essais sont refusés
(`429`) jusqu'à la fin de la minute.
